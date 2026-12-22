import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { createV2SessionClient } from "../v2-adapter.js";
import { isAbortError } from "../session-client.js";

type AnyRecord = Record<string, any>;
type PluginContext = Plugin.Context;
type MockMessage = Record<string, any>;

interface MockControls {
  appendMessage(sessionID: string, message: MockMessage): void;
  appendReply(sessionID: string): void;
  setMessages(sessionID: string, messages: MockMessage[]): void;
}

interface MockBehavior {
  initialMessages?: MockMessage[];
  promptId?: string;
  skipPromptMessage?: boolean;
  promptMessage?: (inboxId: string, input: AnyRecord) => MockMessage | null;
  replyMessages?: (inboxId: string, input: AnyRecord) => MockMessage[];
  promptOverride?: (input: AnyRecord) => unknown;
  waitOverride?: (input: AnyRecord, controls: MockControls) => Promise<void> | void;
  contextOverride?: (callIndex: number, sessionID: string) => MockMessage[] | null;
  interruptOverride?: (input: AnyRecord) => unknown;
  switchAgentOverride?: (input: AnyRecord) => unknown;
}

function assistant(
  id: string,
  text: string,
  extra: AnyRecord = {},
): MockMessage {
  return {
    id,
    type: "assistant",
    content: [{ type: "text", text }],
    tokens: { input: 11, output: 22, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
  };
}

function idle(id: string, outcome = "succeeded", extra: AnyRecord = {}): MockMessage {
  return { id, type: "idle", outcome, ...extra };
}

function ctxWith(behavior: MockBehavior = {}): {
  ctx: PluginContext;
  calls: Array<{ method: string; input: AnyRecord }>;
  controls: MockControls;
} {
  const calls: Array<{ method: string; input: AnyRecord }> = [];
  const sessions = new Map<string, MockMessage[]>();
  const pending = new Map<string, { inboxId: string; input: AnyRecord }>();
  let sessionCounter = 0;
  let messageCounter = 0;
  let contextCalls = 0;

  const record = (method: string, input: unknown) => {
    calls.push({ method, input: input as AnyRecord });
  };
  const ensure = (sessionID: string): MockMessage[] => {
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, [...(behavior.initialMessages ?? [])]);
    }
    return sessions.get(sessionID)!;
  };
  const replyFor = (inboxId: string, input: AnyRecord): MockMessage[] => {
    if (behavior.replyMessages) return behavior.replyMessages(inboxId, input);
    return [
      assistant(`m-assistant-${++messageCounter}`, "new answer"),
      idle(`m-idle-${++messageCounter}`),
    ];
  };
  const controls: MockControls = {
    appendMessage(sessionID, message) {
      ensure(sessionID).push(message);
    },
    appendReply(sessionID) {
      const waiting = pending.get(sessionID);
      if (!waiting) return;
      ensure(sessionID).push(...replyFor(waiting.inboxId, waiting.input));
      pending.delete(sessionID);
    },
    setMessages(sessionID, messages) {
      sessions.set(sessionID, [...messages]);
    },
  };

  const session: AnyRecord = {
    create: async (input: AnyRecord) => {
      record("create", input);
      const id = `s-${++sessionCounter}`;
      sessions.set(id, [...(behavior.initialMessages ?? [])]);
      return { id };
    },
    remove: async (input: AnyRecord) => {
      record("remove", input);
    },
    interrupt: async (input: AnyRecord) => {
      record("interrupt", input);
      if (behavior.interruptOverride) {
        return await behavior.interruptOverride(input);
      }
      return { interrupted: true };
    },
    switchAgent: async (input: AnyRecord) => {
      record("switchAgent", input);
      if (behavior.switchAgentOverride) {
        return await behavior.switchAgentOverride(input);
      }
    },
    prompt: async (input: AnyRecord) => {
      record("prompt", input);
      if (behavior.promptOverride) return await behavior.promptOverride(input);
      const id = behavior.promptId ?? `m-user-${++messageCounter}`;
      if (!behavior.skipPromptMessage) {
        const message = behavior.promptMessage
          ? behavior.promptMessage(id, input)
          : { id, type: "user", text: input.text };
        if (message) ensure(input.sessionID).push(message);
      }
      pending.set(input.sessionID, { inboxId: id, input });
      return { id };
    },
    wait: async (input: AnyRecord) => {
      record("wait", input);
      if (behavior.waitOverride) {
        await behavior.waitOverride(input, controls);
        return;
      }
      controls.appendReply(input.sessionID);
    },
    context: async (input: AnyRecord) => {
      record("context", input);
      contextCalls++;
      if (behavior.contextOverride) {
        const custom = behavior.contextOverride(contextCalls, input.sessionID);
        if (custom !== null) return custom;
      }
      return [...ensure(input.sessionID)];
    },
  };

  return {
    ctx: { location: { directory: "/repo" }, session } as unknown as PluginContext,
    calls,
    controls,
  };
}

describe("V2 session client adapter", () => {
  test("creates sessions at the plugin location with the bound agent", async () => {
    const { ctx, calls } = ctxWith();
    const adapter = createV2SessionClient(ctx);
    await expect(adapter.createSession("roundtable-skeptic")).resolves.toBe("s-1");
    expect(calls[0]).toEqual({
      method: "create",
      input: {
        location: { directory: "/repo" },
        agent: "roundtable-skeptic",
      },
    });
  });

  test("removes and interrupts by session id", async () => {
    const { ctx, calls } = ctxWith();
    const adapter = createV2SessionClient(ctx);
    await adapter.deleteSession("s-1");
    await adapter.abortSession("s-1");
    expect(calls).toEqual([
      { method: "remove", input: { sessionID: "s-1" } },
      { method: "interrupt", input: { sessionID: "s-1", resume: false } },
    ]);
  });

  test("binds agent at creation and does not switchAgent on prompt", async () => {
    const { ctx, calls } = ctxWith({
      initialMessages: [
        { id: "m-old-user", type: "user" },
        assistant("m-old-assistant", "old"),
      ],
    });
    const adapter = createV2SessionClient(ctx);
    const sessionId = await adapter.createSession("roundtable-skeptic");

    const first = await adapter.promptAgent({
      sessionId,
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    const second = await adapter.promptAgent({
      sessionId,
      agent: "roundtable-skeptic",
      prompt: "revise",
    });

    expect(first.text).toBe("new answer");
    expect(first.tokens).toEqual({ input: 11, output: 22 });
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();
    expect(calls.filter((c) => c.method === "switchAgent")).toEqual([]);
    expect(calls.filter((c) => c.method === "prompt")).toEqual([
      {
        method: "prompt",
        input: { sessionID: "s-1", text: "argue", delivery: "queue" },
      },
      {
        method: "prompt",
        input: { sessionID: "s-1", text: "revise", delivery: "queue" },
      },
    ]);
    expect(calls.filter((c) => c.method === "wait")).toHaveLength(2);
    expect(calls.filter((c) => c.method === "context")).toHaveLength(4);
  });

  test("falls back to switchAgent when the session was created without an agent", async () => {
    const { ctx, calls } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
    });
    const adapter = createV2SessionClient(ctx);
    const sessionId = await adapter.createSession();

    await adapter.promptAgent({
      sessionId,
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    await adapter.promptAgent({
      sessionId,
      agent: "roundtable-skeptic",
      prompt: "revise",
    });

    expect(calls.filter((c) => c.method === "switchAgent")).toEqual([
      {
        method: "switchAgent",
        input: { sessionID: "s-1", agent: "roundtable-skeptic" },
      },
    ]);
  });

  test("sums tokens and prefers the final non-empty assistant message", async () => {
    let messageCounter = 0;
    const { ctx } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-step-1", "intermediate ", {
          content: [
            { type: "text", text: "intermediate " },
            { type: "tool", id: "t-1", name: "read", state: { status: "completed", content: [] } },
          ],
          tokens: { input: 5, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        assistant(`m-step-2-${++messageCounter}`, "final answer", {
          tokens: { input: 6, output: 12, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        idle("m-idle-1"),
      ],
    });
    const adapter = createV2SessionClient(ctx);
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.text).toBe("final answer");
    expect(result.tokens).toEqual({ input: 11, output: 22 });
    expect(result.error).toBeNull();
  });

  test("falls back to earlier assistant text when the final step has no text", async () => {
    const { ctx } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-step-1", "partial answer"),
        {
          id: "m-step-2",
          type: "assistant",
          content: [{ type: "reasoning", text: "hidden" }],
          finish: "stop",
          tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        idle("m-idle-1"),
      ],
    });
    const adapter = createV2SessionClient(ctx);
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.text).toBe("partial answer");
    expect(result.error).toBeNull();
  });

  test("never returns stale text when the prompt id is absent from context", async () => {
    const { ctx } = ctxWith({
      initialMessages: [
        { id: "m-old-user", type: "user" },
        assistant("m-old-assistant", "stale answer"),
      ],
      promptId: "m-missing",
      skipPromptMessage: true,
      waitOverride: () => {},
    });
    const adapter = createV2SessionClient(ctx);
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      timeoutMs: 100,
    });
    expect(result.text).toBe("");
    expect(result.error?.name).toBe("timeout");
  });

  test("returns correlation_failed when the pre-prompt anchor disappears", async () => {
    const { ctx, calls } = ctxWith({
      initialMessages: [
        { id: "m-old-user", type: "user" },
        assistant("m-old-assistant", "old"),
      ],
      promptId: "m-missing",
      skipPromptMessage: true,
      waitOverride: () => {},
      contextOverride: (callIndex) => {
        if (callIndex === 1) return null;
        return [{ id: "m-other", type: "user" }];
      },
    });
    const adapter = createV2SessionClient(ctx);
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.text).toBe("");
    expect(result.error?.name).toBe("correlation_failed");
    expect(calls.filter((c) => c.method === "interrupt")).toHaveLength(1);
  });

  test("retries when wait resolves before the queued prompt is admitted", async () => {
    let waits = 0;
    const { ctx } = ctxWith({
      initialMessages: [
        { id: "m-old-user", type: "user" },
        assistant("m-old-assistant", "old"),
      ],
      waitOverride: (input, controls) => {
        waits++;
        if (waits > 1) controls.appendReply(input.sessionID);
      },
    });
    const adapter = createV2SessionClient(ctx);
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.text).toBe("new answer");
    expect(result.error).toBeNull();
    expect(waits).toBeGreaterThan(1);
  });

  test("waits while background work is pending before returning", async () => {
    let waits = 0;
    let pending = true;
    const { ctx, controls } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      waitOverride: (input) => {
        waits++;
        if (waits === 1) {
          controls.setMessages(input.sessionID, [
            { id: "m-old-user", type: "user" },
            assistant("m-step-1", "waiting for background work", { finish: "stop" }),
            idle("m-idle-1"),
          ]);
          return;
        }
        pending = false;
        controls.setMessages(input.sessionID, [
          { id: "m-old-user", type: "user" },
          assistant("m-step-1", "waiting for background work", { finish: "stop" }),
          idle("m-idle-1"),
          assistant("m-step-2", "final answer", { finish: "stop" }),
          idle("m-idle-2"),
        ]);
      },
    });
    const adapter = createV2SessionClient(ctx, {
      background: { hasPending: () => pending },
    });
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.text).toBe("final answer");
    expect(result.error).toBeNull();
    expect(waits).toBeGreaterThan(1);
  });

  test("aborts promptly while waiting for background change", async () => {
    const controller = new AbortController();
    const { ctx, calls } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      waitOverride: (input, controls) => {
        controls.setMessages(input.sessionID, [
          { id: "m-old-user", type: "user" },
          assistant("m-assistant", "waiting", { finish: "stop" }),
          idle("m-idle"),
        ]);
      },
    });
    const pending = createV2SessionClient(ctx, {
      background: {
        hasPending: () => true,
        waitForChange: () => new Promise(() => {}),
      },
    }).promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      signal: controller.signal,
      timeoutMs: 1_000,
    });
    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    expect(result.error?.name).toBe("aborted");
    expect(Date.now() - started).toBeLessThan(300);
    expect(calls.filter((c) => c.method === "interrupt").length).toBeGreaterThan(0);
  });

  test("returns a timeout error instead of partial text when the wait loop is exhausted", async () => {
    const { ctx, calls } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      waitOverride: (input, controls) => {
        controls.setMessages(input.sessionID, [
          { id: "m-old-user", type: "user" },
          assistant("m-step-1", "partial answer", { finish: "tool-calls" }),
        ]);
      },
    });
    const adapter = createV2SessionClient(ctx);
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      timeoutMs: 100,
    });
    expect(result.text).toBe("");
    expect(result.error?.name).toBe("timeout");
    expect(calls.filter((c) => c.method === "interrupt")).toHaveLength(1);
  });

  test("bounds a direct adapter wait with timeoutMs", async () => {
    const { ctx, calls } = ctxWith({
      waitOverride: () => new Promise(() => {}),
    });
    const result = await createV2SessionClient(ctx).promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      timeoutMs: 50,
    });
    expect(result.text).toBe("");
    expect(result.error?.name).toBe("timeout");
    expect(calls.filter((c) => c.method === "interrupt")).toHaveLength(1);
  });

  test("bounds a stalled prompt RPC with timeoutMs", async () => {
    const { ctx, calls } = ctxWith({
      promptOverride: () => new Promise(() => {}),
    });
    const result = await createV2SessionClient(ctx).promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      timeoutMs: 50,
    });
    expect(result.text).toBe("");
    expect(result.error?.name).toBe("timeout");
    expect(calls.filter((c) => c.method === "interrupt")).toHaveLength(1);
  });

  test("surfaces wait errors instead of treating them as idle", async () => {
    const { ctx, calls } = ctxWith({
      waitOverride: () => Promise.reject(new Error("wait failed")),
    });
    const result = await createV2SessionClient(ctx).promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      timeoutMs: 100,
    });
    expect(result.text).toBe("");
    expect(result.error).toEqual({ name: "Error", message: "wait failed" });
    expect(calls.filter((c) => c.method === "interrupt")).toHaveLength(1);
  });

  test("returns a terminal failure even while background work is pending", async () => {
    const { ctx } = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-assistant", "partial answer"),
        idle("m-idle", "failed", { error: { type: "provider_error", message: "boom" } }),
      ],
    });
    const result = await createV2SessionClient(ctx, {
      background: { hasPending: () => true },
    }).promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
      timeoutMs: 100,
    });
    expect(result.text).toBe("");
    expect(result.error).toEqual({ name: "provider_error", message: "boom" });
  });

  test("maps assistant errors, idle errors, interrupted outcomes, and missing responses", async () => {
    const errorCtx = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        {
          id: "m-assistant",
          type: "assistant",
          content: [],
          error: { type: "context_overflow", message: "too big" },
        },
      ],
    });
    const errorResult = await createV2SessionClient(errorCtx.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(errorResult.error).toEqual({ name: "context_overflow", message: "too big" });

    const idleErrorCtx = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-assistant", "partial answer"),
        idle("m-idle", "failed", { error: { type: "provider_error", message: "boom" } }),
      ],
    });
    const idleErrorResult = await createV2SessionClient(idleErrorCtx.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(idleErrorResult.text).toBe("");
    expect(idleErrorResult.error).toEqual({ name: "provider_error", message: "boom" });

    const interruptedCtx = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-assistant", "partial answer"),
        idle("m-idle", "interrupted"),
      ],
    });
    const interruptedResult = await createV2SessionClient(interruptedCtx.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(interruptedResult.text).toBe("");
    expect(interruptedResult.error?.name).toBe("interrupted");
    expect(isAbortError(interruptedResult.error?.message ?? "", interruptedResult.error?.name)).toBe(true);

    const lengthCtx = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-assistant", "cut off", { finish: "length" }),
        idle("m-idle"),
      ],
    });
    const lengthResult = await createV2SessionClient(lengthCtx.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(lengthResult.error?.name).toBe("truncated");

    const filteredCtx = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [
        assistant("m-assistant", "filtered", { finish: "content-filter" }),
        idle("m-idle"),
      ],
    });
    const filteredResult = await createV2SessionClient(filteredCtx.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(filteredResult.error?.name).toBe("content_filtered");

    const emptyCtx = ctxWith({
      initialMessages: [{ id: "m-old-user", type: "user" }],
      replyMessages: () => [idle("m-idle")],
    });
    const emptyResult = await createV2SessionClient(emptyCtx.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(emptyResult.error?.name).toBe("no_response");
  });

  test("returns aborted before prompting when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { ctx, calls } = ctxWith();
    const result = await createV2SessionClient(ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
      signal: controller.signal,
    });
    expect(result.error?.name).toBe("aborted");
    expect(calls.filter((c) => c.method === "prompt")).toEqual([]);
  });

  test("stops when aborted during switchAgent or prompt admission", async () => {
    const switchController = new AbortController();
    const switchCase = ctxWith({
      switchAgentOverride: () => {
        switchController.abort();
      },
    });
    const switchResult = await createV2SessionClient(switchCase.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
      signal: switchController.signal,
    });
    expect(switchResult.error?.name).toBe("aborted");
    expect(switchCase.calls.filter((c) => c.method === "prompt")).toEqual([]);

    const promptController = new AbortController();
    const promptCase = ctxWith({
      promptOverride: () => {
        promptController.abort();
        return { id: "m-user-1" };
      },
    });
    const promptResult = await createV2SessionClient(promptCase.ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
      signal: promptController.signal,
    });
    expect(promptResult.error?.name).toBe("aborted");
    expect(promptCase.calls.filter((c) => c.method === "interrupt")).toHaveLength(2);
  });

  test("maps thrown errors", async () => {
    const { ctx } = ctxWith({
      promptOverride: async () => {
        throw new Error("connection lost");
      },
    });
    const result = await createV2SessionClient(ctx).promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
    });
    expect(result.error).toEqual({ name: "Error", message: "connection lost" });
  });
});
