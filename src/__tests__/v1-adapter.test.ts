import { describe, expect, test } from "bun:test";
import type { OpencodeClient } from "@opencode-ai/sdk";
import { createV1SessionClient } from "../v1-adapter.js";

type FakeClient = {
  session: {
    create(input: unknown): Promise<unknown>;
    delete(input: unknown): Promise<unknown>;
    abort(input: unknown): Promise<unknown>;
    prompt(input: unknown): Promise<unknown>;
  };
};

function clientWith(overrides: Partial<FakeClient["session"]>): {
  client: OpencodeClient;
  calls: Array<{ method: string; input: unknown }>;
} {
  const calls: Array<{ method: string; input: unknown }> = [];
  const session = {
    create: async (input: unknown) => {
      calls.push({ method: "create", input });
      return { data: { id: "s-1" } };
    },
    delete: async (input: unknown) => {
      calls.push({ method: "delete", input });
      return { data: true };
    },
    abort: async (input: unknown) => {
      calls.push({ method: "abort", input });
      return { data: true };
    },
    prompt: async (input: unknown) => {
      calls.push({ method: "prompt", input });
      return {
        data: {
          info: {
            error: null,
            tokens: { input: 12, output: 34 },
          },
          parts: [
            { type: "text", text: "hello " },
            { type: "reasoning", text: "hidden" },
            { type: "text", text: "world" },
          ],
        },
      };
    },
    ...overrides,
  };
  return { client: { session } as unknown as OpencodeClient, calls };
}

describe("V1 session client adapter", () => {
  test("creates sessions in the plugin directory", async () => {
    const { client, calls } = clientWith({});
    const adapter = createV1SessionClient(client, "/repo");
    await expect(adapter.createSession()).resolves.toBe("s-1");
    expect(calls[0]).toEqual({
      method: "create",
      input: { query: { directory: "/repo" } },
    });
  });

  test("surfaces create errors", async () => {
    const { client } = clientWith({
      create: async () => ({ error: { name: "Boom" } }),
    });
    const adapter = createV1SessionClient(client, "/repo");
    await expect(adapter.createSession()).rejects.toThrow("Boom");
  });

  test("deletes and aborts by session id", async () => {
    const { client, calls } = clientWith({});
    const adapter = createV1SessionClient(client, "/repo");
    await adapter.deleteSession("s-9");
    await adapter.abortSession("s-9");
    expect(calls).toEqual([
      { method: "delete", input: { path: { id: "s-9" } } },
      { method: "abort", input: { path: { id: "s-9" } } },
    ]);
  });

  test("throws delete and abort errors for safe retry handling", async () => {
    const { client } = clientWith({
      delete: async () => ({ error: { name: "DeleteFailed" } }),
      abort: async () => ({ error: { name: "AbortFailed" } }),
    });
    const adapter = createV1SessionClient(client, "/repo");
    await expect(adapter.deleteSession("s-1")).rejects.toThrow("DeleteFailed");
    await expect(adapter.abortSession("s-1")).rejects.toThrow("AbortFailed");
  });

  test("maps prompts, text parts, tokens, and transport errors", async () => {
    const { client, calls } = clientWith({});
    const adapter = createV1SessionClient(client, "/repo");

    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });

    expect(result).toEqual({
      text: "hello world",
      tokens: { input: 12, output: 34 },
      error: null,
    });
    expect(calls[0]).toEqual({
      method: "prompt",
      input: {
        path: { id: "s-1" },
        body: {
          agent: "roundtable-skeptic",
          parts: [{ type: "text", text: "argue" }],
        },
      },
    });
  });

  test("maps message errors including structured data message", async () => {
    const { client } = clientWith({
      prompt: async () => ({
        data: {
          info: {
            error: { name: "MessageAbortedError", data: { message: "cancelled by user" } },
          },
          parts: [],
        },
      }),
    });
    const adapter = createV1SessionClient(client, "/repo");
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.error).toEqual({
      name: "MessageAbortedError",
      message: "cancelled by user",
    });
  });

  test("short-circuits and aborts the session on signal abort", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const { client: preClient, calls } = clientWith({});
    const preResult = await createV1SessionClient(preClient, "/repo").promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
      signal: preAborted.signal,
    });
    expect(preResult.error?.name).toBe("aborted");
    expect(calls.filter((c) => c.method === "prompt")).toEqual([]);

    let abortCalled = false;
    const controller = new AbortController();
    const { client } = clientWith({
      abort: async () => {
        abortCalled = true;
        return { data: true };
      },
      prompt: (input: unknown) =>
        new Promise((_, reject) => {
          const signal = (input as { signal?: AbortSignal }).signal;
          signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    });
    const pending = createV1SessionClient(client, "/repo").promptAgent({
      sessionId: "s-1",
      agent: "a",
      prompt: "p",
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);
    const result = await pending;
    expect(abortCalled).toBe(true);
    expect(result.error?.name).toBe("AbortError");
  });

  test("maps thrown prompt errors", async () => {
    const { client } = clientWith({
      prompt: async () => {
        throw new Error("network down");
      },
    });
    const adapter = createV1SessionClient(client, "/repo");
    const result = await adapter.promptAgent({
      sessionId: "s-1",
      agent: "roundtable-skeptic",
      prompt: "argue",
    });
    expect(result.error).toEqual({ name: "Error", message: "network down" });
  });
});
