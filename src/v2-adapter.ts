// opencode-roundtable — OpenCode 2.x SessionClient adapter

import type { Plugin } from "@opencode/plugin";
import {
  sessionError,
  type SessionClient,
  type SessionError,
  type SessionPromptInput,
  type SessionPromptResult,
} from "./session-client.js";

type PluginContext = Plugin.Context;
type SessionMessage = Awaited<ReturnType<PluginContext["session"]["context"]>>[number];
type AssistantMessage = Extract<SessionMessage, { type: "assistant" }>;
type IdleMessage = Extract<SessionMessage, { type: "idle" }>;

export interface BackgroundTracker {
  hasPending(sessionId: string): boolean;
  waitForChange?(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  clear?(sessionId: string): void;
}

export interface V2SessionClientOptions {
  directory?: string;
  background?: BackgroundTracker;
}

function unknownError(error: unknown): SessionError {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const name =
      typeof record.name === "string"
        ? record.name
        : typeof record.type === "string"
          ? record.type
          : "error";
    const message =
      typeof record.message === "string" ? record.message : JSON.stringify(error);
    return sessionError(name, message);
  }
  return sessionError("error", String(error));
}

function structuredError(
  error: { type?: string; message?: string } | undefined,
  fallbackName: string,
  fallbackMessage: string,
): SessionError {
  return sessionError(
    error?.type ?? fallbackName,
    error?.message ?? fallbackMessage,
  );
}

const INTERRUPT_GRACE_MS = 500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<"elapsed" | "aborted"> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (result: "elapsed" | "aborted") => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    if (signal?.aborted) {
      finish("aborted");
      return;
    }
    if (ms <= 0) {
      finish("elapsed");
      return;
    }
    if (signal) {
      onAbort = () => finish("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => finish("elapsed"), ms);
  });
}

function raceWithAbort(
  promise: Promise<unknown>,
  signal?: AbortSignal,
): Promise<"done" | "aborted"> {
  return new Promise((resolve) => {
    let done = false;
    let onAbort: (() => void) | undefined;
    const finish = (result: "done" | "aborted") => {
      if (done) return;
      done = true;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    promise.then(
      () => finish("done"),
      () => finish("done"),
    );
    if (signal?.aborted) {
      finish("aborted");
      return;
    }
    if (signal) {
      onAbort = () => finish("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

type WaitDeadlineResult<T> =
  | { status: "settled"; value: T }
  | { status: "timeout" }
  | { status: "aborted" }
  | { status: "rejected"; error: unknown };

function waitWithDeadline<T>(
  promise: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<WaitDeadlineResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (result: WaitDeadlineResult<T>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    promise.then(
      (value) => finish({ status: "settled", value }),
      (error) => finish({ status: "rejected", error }),
    );
    if (signal?.aborted) {
      finish({ status: "aborted" });
      return;
    }
    if (signal) {
      onAbort = () => finish({ status: "aborted" });
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => finish({ status: "timeout" }), ms);
  });
}

class V2RpcAbortError extends Error {
  constructor() {
    super("prompt aborted");
    this.name = "aborted";
  }
}

class V2RpcTimeoutError extends Error {
  constructor() {
    super("prompt RPC timed out");
    this.name = "timeout";
  }
}

function isAssistant(message: SessionMessage): message is AssistantMessage {
  return message.type === "assistant";
}

function isIdle(message: SessionMessage): message is IdleMessage {
  return message.type === "idle";
}

function resolveTail(
  messages: readonly SessionMessage[],
  inboxId: string,
  anchorId: string | null,
): SessionMessage[] | null {
  const inboxIndex = messages.findIndex((message) => message.id === inboxId);
  if (inboxIndex >= 0) return messages.slice(inboxIndex + 1);
  if (anchorId === null) return [...messages];
  const anchorIndex = messages.findIndex((message) => message.id === anchorId);
  if (anchorIndex >= 0) return messages.slice(anchorIndex + 1);
  return null;
}

function lastIdle(messages: readonly SessionMessage[]): IdleMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isIdle(message)) return message;
  }
  return undefined;
}

function lastAssistant(messages: readonly SessionMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isAssistant(message)) return message;
  }
  return undefined;
}

function isTailComplete(messages: readonly SessionMessage[]): boolean {
  if (lastIdle(messages)) return true;
  const assistant = lastAssistant(messages);
  if (!assistant) return false;
  if (assistant.error) return true;
  return assistant.finish !== undefined && assistant.finish !== "tool-calls";
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}

function selectAssistantText(assistants: readonly AssistantMessage[]): string {
  const last = assistants[assistants.length - 1];
  const lastText = last ? assistantText(last) : "";
  if (lastText.trim()) return lastText;
  return assistants
    .map(assistantText)
    .filter((text) => text.trim())
    .join("\n\n");
}

function sumTokens(assistants: readonly AssistantMessage[]): { input?: number; output?: number } | undefined {
  let input = 0;
  let output = 0;
  let seen = false;
  for (const assistant of assistants) {
    if (!assistant.tokens) continue;
    seen = true;
    input += assistant.tokens.input ?? 0;
    output += assistant.tokens.output ?? 0;
  }
  return seen ? { input, output } : undefined;
}

function resultFromTail(tail: readonly SessionMessage[]): SessionPromptResult {
  const idle = lastIdle(tail);
  const assistants = tail.filter(isAssistant);
  const last = assistants[assistants.length - 1];

  if (idle) {
    if (idle.outcome === "failed") {
      return {
        text: "",
        error: structuredError(
          idle.error ?? last?.error,
          "execution_failed",
          "session execution failed",
        ),
      };
    }
    if (idle.outcome === "interrupted") {
      return {
        text: "",
        error: sessionError(
          "interrupted",
          idle.error?.message ?? "session execution interrupted",
        ),
      };
    }
  }

  if (last?.error) {
    return {
      text: "",
      error: structuredError(last.error, "message_error", "message error"),
    };
  }
  if (last?.finish === "error") {
    return {
      text: "",
      error: sessionError("message_error", "assistant message failed"),
    };
  }
  if (last?.finish === "length") {
    return {
      text: "",
      error: sessionError("truncated", "assistant response was truncated (finish=length)"),
    };
  }
  if (last?.finish === "content-filter") {
    return {
      text: "",
      error: sessionError(
        "content_filtered",
        "assistant response was filtered (finish=content-filter)",
      ),
    };
  }

  if (assistants.length === 0) {
    return {
      text: "",
      error: sessionError("no_response", "session returned no assistant message"),
    };
  }

  const text = selectAssistantText(assistants);
  const tokens = sumTokens(assistants);
  return { text, ...(tokens ? { tokens } : {}), error: null };
}

export function createV2SessionClient(
  ctx: PluginContext,
  options: V2SessionClientOptions = {},
): SessionClient {
  const directory = options.directory ?? ctx.location.directory;
  const sessionAgents = new Map<string, string>();
  const interruptSessionBounded = async (sessionId: string): Promise<void> => {
    const controller = new AbortController();
    try {
      const result = await waitWithDeadline(
        ctx.session.interrupt(
          { sessionID: sessionId, resume: false },
          { signal: controller.signal },
        ),
        INTERRUPT_GRACE_MS,
      );
      if (result.status === "timeout") controller.abort();
    } catch {
      controller.abort();
    }
  };

  return {
    async createSession(agent) {
      const session = await ctx.session.create({
        location: { directory },
        ...(agent ? { agent } : {}),
      });
      if (agent) sessionAgents.set(session.id, agent);
      return session.id;
    },

    async deleteSession(sessionId) {
      try {
        await ctx.session.remove({ sessionID: sessionId });
      } finally {
        sessionAgents.delete(sessionId);
        options.background?.clear?.(sessionId);
      }
    },

    async abortSession(sessionId) {
      await interruptSessionBounded(sessionId);
    },

    async promptAgent({
      sessionId,
      agent,
      prompt,
      signal,
      timeoutMs,
    }: SessionPromptInput): Promise<SessionPromptResult> {
      const deadline = Date.now() + (timeoutMs ?? 300_000);
      const rpcController = new AbortController();
      let abortListener: (() => void) | undefined;
      let interruptPromise: Promise<unknown> | undefined;
      const callRpc = async <T>(promise: Promise<T>): Promise<T> => {
        const result = await waitWithDeadline(
          promise,
          Math.max(1, deadline - Date.now()),
          signal,
        );
        if (result.status === "settled") return result.value;
        if (result.status === "aborted") {
          rpcController.abort();
          throw new V2RpcAbortError();
        }
        if (result.status === "timeout") {
          rpcController.abort();
          throw new V2RpcTimeoutError();
        }
        if (signal?.aborted) throw new V2RpcAbortError();
        throw result.error;
      };
      const interruptSession = (): Promise<void> =>
        interruptSessionBounded(sessionId);
      const abortNow = () => {
        interruptPromise = interruptSession();
      };
      const settleInterrupt = async (): Promise<void> => {
        if (!interruptPromise) return;
        const pending = interruptPromise;
        interruptPromise = undefined;
        await pending;
      };
      const interruptNow = async (): Promise<void> => {
        await settleInterrupt();
        interruptPromise = interruptSession();
        await settleInterrupt();
      };
      let promptAdmitted = false;
      try {
        if (signal?.aborted) {
          return {
            text: "",
            error: sessionError("aborted", "prompt aborted before start"),
          };
        }
        if (signal) {
          abortListener = () => {
            abortNow();
            rpcController.abort(signal.reason);
          };
          signal.addEventListener("abort", abortListener, { once: true });
        }

        if (sessionAgents.get(sessionId) !== agent) {
          await callRpc(
            ctx.session.switchAgent(
              { sessionID: sessionId, agent },
              { signal: rpcController.signal },
            ),
          );
          sessionAgents.set(sessionId, agent);
        }
        if (signal?.aborted) {
          await settleInterrupt();
          return { text: "", error: sessionError("aborted", "prompt aborted") };
        }

        const before = await callRpc(
          ctx.session.context(
            { sessionID: sessionId },
            { signal: rpcController.signal },
          ),
        );
        if (signal?.aborted) {
          await settleInterrupt();
          return { text: "", error: sessionError("aborted", "prompt aborted") };
        }
        const anchorId = before.length > 0 ? before[before.length - 1].id : null;
        promptAdmitted = true;
        const inbox = await callRpc(
          ctx.session.prompt(
            {
              sessionID: sessionId,
              text: prompt,
              delivery: "queue",
            },
            { signal: rpcController.signal },
          ),
        );
        if (signal?.aborted) {
          await interruptNow();
          return { text: "", error: sessionError("aborted", "prompt aborted") };
        }

        let tail: SessionMessage[] | null = null;
        let completed = false;
        let deadlineHit = false;
        let pendingBackoff = 100;
        for (;;) {
          if (signal?.aborted) {
            await settleInterrupt();
            return { text: "", error: sessionError("aborted", "prompt aborted") };
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            deadlineHit = true;
            break;
          }
          const waitResult = await waitWithDeadline(
            ctx.session.wait(
              { sessionID: sessionId },
              { signal: rpcController.signal },
            ),
            remaining,
            signal,
          );
          if (waitResult.status === "aborted") {
            rpcController.abort();
            await settleInterrupt();
            return { text: "", error: sessionError("aborted", "prompt aborted") };
          }
          if (waitResult.status === "timeout") {
            rpcController.abort();
            deadlineHit = true;
            break;
          }
          if (waitResult.status === "rejected") {
            rpcController.abort();
            await interruptNow();
            return { text: "", error: unknownError(waitResult.error) };
          }
          const messages = await callRpc(
            ctx.session.context(
              { sessionID: sessionId },
              { signal: rpcController.signal },
            ),
          );
          tail = resolveTail(messages, inbox.id, anchorId);
          if (tail === null) {
            await interruptNow();
            return {
              text: "",
              error: sessionError(
                "correlation_failed",
                "prompt message not found in session context",
              ),
            };
          }
          const complete = isTailComplete(tail);
          const lastIdleMessage = lastIdle(tail);
          const lastAssistantMessage = lastAssistant(tail);
          const terminalFailure =
            lastIdleMessage?.outcome === "failed" ||
            lastIdleMessage?.outcome === "interrupted" ||
            Boolean(lastAssistantMessage?.error) ||
            lastAssistantMessage?.finish === "error" ||
            lastAssistantMessage?.finish === "length" ||
            lastAssistantMessage?.finish === "content-filter";
          const pending = terminalFailure
            ? false
            : (options.background?.hasPending(sessionId) ?? false);
          if (signal?.aborted) {
            if (!complete || pending) {
              await settleInterrupt();
              return { text: "", error: sessionError("aborted", "prompt aborted") };
            }
            completed = true;
            break;
          }
          if (complete && !pending) {
            completed = true;
            break;
          }
          if (Date.now() >= deadline) {
            deadlineHit = true;
            break;
          }
          if (pending) {
            const waitMs = Math.max(1, deadline - Date.now());
            if (options.background?.waitForChange) {
              const changed = await raceWithAbort(
                options.background.waitForChange(sessionId, waitMs, signal),
                signal,
              );
              if (changed === "aborted") {
                await settleInterrupt();
                return { text: "", error: sessionError("aborted", "prompt aborted") };
              }
            } else {
              const delayed = await delayWithSignal(
                Math.min(pendingBackoff, waitMs),
                signal,
              );
              if (delayed === "aborted") {
                await settleInterrupt();
                return { text: "", error: sessionError("aborted", "prompt aborted") };
              }
              pendingBackoff = Math.min(pendingBackoff * 2, 1000);
            }
            continue;
          }
          pendingBackoff = 100;
          await delay(50);
        }

        if (!completed) {
          await interruptNow();
          if (deadlineHit || tail === null || tail.length > 0) {
            return {
              text: "",
              error: sessionError(
                "timeout",
                "prompt did not complete before wait loop exhausted",
              ),
            };
          }
          return {
            text: "",
            error: sessionError("no_response", "session returned no assistant message"),
          };
        }
        if (tail === null) {
          await interruptNow();
          return {
            text: "",
            error: sessionError(
              "correlation_failed",
              "prompt message not found in session context",
            ),
          };
        }
        const result = resultFromTail(tail);
        if (result.error === null) {
          options.background?.clear?.(sessionId);
        }
        return result;
      } catch (e) {
        if (promptAdmitted) await interruptNow();
        else await settleInterrupt();
        return { text: "", error: unknownError(e) };
      } finally {
        if (signal && abortListener) {
          signal.removeEventListener("abort", abortListener);
        }
        await settleInterrupt();
      }
    },
  };
}
