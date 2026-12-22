// opencode-roundtable — Session client contract shared by OpenCode 1.x and 2.x

export interface SessionTokenUsage {
  input?: number;
  output?: number;
}

export interface SessionError {
  name: string;
  message: string;
}

export interface SessionPromptResult {
  text: string;
  tokens?: SessionTokenUsage;
  error: SessionError | null;
}

export interface SessionPromptInput {
  sessionId: string;
  agent: string;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SessionClient {
  createSession(agent?: string): Promise<string>;
  deleteSession(sessionId: string): Promise<void>;
  abortSession(sessionId: string): Promise<void>;
  promptAgent(input: SessionPromptInput): Promise<SessionPromptResult>;
}

export function sessionError(name: string, message: string): SessionError {
  return { name: name || "error", message };
}

export function formatSessionError(error: SessionError): string {
  return error.message ? `${error.name}: ${error.message}` : error.name;
}

export function isAbortError(message: string, name?: string): boolean {
  return (
    /abort|cancel|interrupt/i.test(message) ||
    (name !== undefined && /abort|cancel|interrupt/i.test(name))
  );
}

export function isContextOverflowError(error: SessionError): boolean {
  return error.name === "context_overflow" || /context[_ ]overflow/i.test(error.message);
}

const inFlightPrompts = new WeakMap<SessionClient, Map<string, Promise<SessionPromptResult>>>();
const sessionQueues = new WeakMap<SessionClient, Map<string, Promise<void>>>();

function inFlightFor(client: SessionClient): Map<string, Promise<SessionPromptResult>> {
  let map = inFlightPrompts.get(client);
  if (!map) {
    map = new Map();
    inFlightPrompts.set(client, map);
  }
  return map;
}

function queueFor(client: SessionClient): Map<string, Promise<void>> {
  let map = sessionQueues.get(client);
  if (!map) {
    map = new Map();
    sessionQueues.set(client, map);
  }
  return map;
}

const SETTLE_GRACE_MS = 250;
const ABORT_RPC_GRACE_MS = 500;

type WaitResult = "settled" | "timeout" | "aborted";

function waitForEvent(
  promise: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<WaitResult> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (result: WaitResult) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    promise.then(
      () => finish("settled"),
      () => finish("settled"),
    );
    if (signal?.aborted) {
      finish("aborted");
      return;
    }
    if (ms <= 0) {
      finish("timeout");
      return;
    }
    if (signal) {
      onAbort = () => finish("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => finish("timeout"), ms);
  });
}

export async function promptWithTimeout(
  client: SessionClient,
  input: SessionPromptInput,
  ms: number,
  what: string,
): Promise<SessionPromptResult> {
  const aborted = (): SessionPromptResult => ({
    text: "",
    error: sessionError("aborted", `${what} aborted`),
  });
  const abortSessionBounded = async (): Promise<void> => {
    try {
      await waitForEvent(client.abortSession(input.sessionId), ABORT_RPC_GRACE_MS);
    } catch {
      /* best-effort */
    }
  };
  if (input.signal?.aborted) return aborted();

  const deadline = Date.now() + ms;
  const queue = queueFor(client);
  const previous = queue.get(input.sessionId) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const tail = previous.then(() => gate);
  queue.set(input.sessionId, tail);
  void tail.then(() => {
    if (queue.get(input.sessionId) === tail) {
      queue.delete(input.sessionId);
    }
  });
  let released = false;
  const releaseSlot = () => {
    if (released) return;
    released = true;
    releaseGate();
  };

  try {
    const slotResult = await waitForEvent(previous, deadline - Date.now(), input.signal);
    if (slotResult === "aborted") return aborted();
    if (slotResult === "timeout") {
      throw new Error(`${what} timed out after ${ms}ms waiting for session slot`);
    }
    if (input.signal?.aborted) return aborted();

    const inFlight = inFlightFor(client);
    const prior = inFlight.get(input.sessionId);
    if (prior) {
      const priorResult = await waitForEvent(prior, deadline - Date.now(), input.signal);
      if (priorResult === "aborted") return aborted();
      if (priorResult === "timeout") {
        throw new Error(`${what} timed out after ${ms}ms waiting for previous prompt`);
      }
    }
    if (input.signal?.aborted) return aborted();

    const remaining = Math.max(1, deadline - Date.now());
    const controller = new AbortController();
    const externalSignal = input.signal;
    let resolveAbort!: () => void;
    const abortPromise = new Promise<{ kind: "aborted" }>((resolve) => {
      resolveAbort = () => resolve({ kind: "aborted" });
    });
    const abortFromExternal = () => {
      controller.abort(externalSignal?.reason);
      resolveAbort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) abortFromExternal();
      else externalSignal.addEventListener("abort", abortFromExternal, { once: true });
    }

    const timeoutError = new Error(`${what} timed out after ${ms}ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(timeoutError);
        reject(timeoutError);
      }, remaining);
    });
    let promptPromise: Promise<SessionPromptResult>;
    try {
      promptPromise = client.promptAgent({
        ...input,
        signal: controller.signal,
        timeoutMs: remaining,
      });
    } catch (error) {
      promptPromise = Promise.reject(error);
    }
    inFlight.set(input.sessionId, promptPromise);
    const clearInFlight = () => {
      if (inFlight.get(input.sessionId) === promptPromise) {
        inFlight.delete(input.sessionId);
      }
    };
    void promptPromise.then(clearInFlight, clearInFlight);

    try {
      const raced = await Promise.race([
        promptPromise.then((result) => ({ kind: "result" as const, result })),
        abortPromise,
        timeoutPromise,
      ]);
      if (timedOut) throw timeoutError;
      if (raced.kind === "aborted") {
        if (inFlight.get(input.sessionId) === promptPromise) {
          await abortSessionBounded();
          await waitForEvent(promptPromise, Math.min(ms, SETTLE_GRACE_MS));
        }
        return aborted();
      }
      return raced.result;
    } catch (error) {
      if ((timedOut || controller.signal.aborted) && inFlight.get(input.sessionId) === promptPromise) {
        await abortSessionBounded();
        await waitForEvent(promptPromise, Math.min(ms, SETTLE_GRACE_MS));
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", abortFromExternal);
    }
  } finally {
    releaseSlot();
  }
}

/**
 * Delete a session robustly. On abort the session store may still be flushing
 * the interrupted generation — the first delete can fail with the session
 * still listed. Retry a few times with backoff and log the final failure so
 * broken leftover sessions stop happening silently.
 */
export async function deleteSessionSafely(
  client: SessionClient,
  sessionId: string,
  logPrefix = "roundtable",
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await client.deleteSession(sessionId);
      return;
    } catch (e) {
      if (attempt === 3) {
        console.error(
          `[${logPrefix}] FAILED to delete session ${sessionId} after 3 attempts: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
  }
}
