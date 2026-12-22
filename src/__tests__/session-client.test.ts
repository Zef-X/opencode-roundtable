import { describe, expect, test } from "bun:test";
import {
  isAbortError,
  promptWithTimeout,
  type SessionClient,
} from "../session-client.js";

function clientWithPrompt(
  handler: SessionClient["promptAgent"],
): { client: SessionClient; aborted: string[] } {
  const aborted: string[] = [];
  const client: SessionClient = {
    createSession: async () => "s-1",
    deleteSession: async () => {},
    abortSession: async (sessionId) => {
      aborted.push(sessionId);
    },
    promptAgent: handler,
  };
  return { client, aborted };
}

describe("session client helpers", () => {
  test("recognizes abort errors by name as well as message", () => {
    expect(isAbortError("", "AbortError")).toBe(true);
    expect(isAbortError("", "interrupted")).toBe(true);
    expect(isAbortError("provider failed", "ProviderError")).toBe(false);
  });

  test("aborts the prompt signal and forwards timeoutMs on timeout", async () => {
    let abortedSignal = false;
    let forwardedTimeout: number | undefined;
    const { client } = clientWithPrompt(({ signal, timeoutMs }) => {
      forwardedTimeout = timeoutMs;
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          abortedSignal = true;
          resolve({
            text: "",
            error: { name: "aborted", message: "aborted by timeout" },
          });
        });
      });
    });

    await expect(
      promptWithTimeout(
        client,
        { sessionId: "s-1", agent: "a", prompt: "p" },
        10,
        "test prompt",
      ),
    ).rejects.toThrow("test prompt timed out after 10ms");
    expect(abortedSignal).toBe(true);
    expect(forwardedTimeout).toBeGreaterThan(0);
    expect(forwardedTimeout).toBeLessThanOrEqual(10);
  });

  test("rejects a new prompt while the prior prompt for the session is unsettled", async () => {
    const { client, aborted } = clientWithPrompt(() => new Promise(() => {}));
    const input = { sessionId: "s-1", agent: "a", prompt: "p" };
    await expect(
      promptWithTimeout(client, input, 10, "first"),
    ).rejects.toThrow("first timed out after 10ms");
    await expect(
      promptWithTimeout(client, input, 20, "second"),
    ).rejects.toThrow("second timed out after 20ms waiting for previous prompt");
    expect(aborted).toEqual(["s-1"]);
  });

  test("returns aborted promptly for a queued call without aborting the active prompt", async () => {
    const { client, aborted } = clientWithPrompt(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { text: "ok", error: null };
    });
    const input = { sessionId: "s-1", agent: "a", prompt: "p" };
    const first = promptWithTimeout(client, input, 1_000, "first");
    const controller = new AbortController();
    const second = promptWithTimeout(
      client,
      { ...input, signal: controller.signal },
      1_000,
      "second",
    );
    const started = Date.now();
    setTimeout(() => controller.abort(), 10);
    const result = await second;
    expect(result.error?.name).toBe("aborted");
    expect(Date.now() - started).toBeLessThan(100);
    await first;
    expect(aborted).toEqual([]);
  });

  test("forwards an external abort signal to the adapter", async () => {
    const controller = new AbortController();
    const { client } = clientWithPrompt(({ signal }) => {
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          resolve({
            text: "",
            error: { name: "aborted", message: "aborted by parent" },
          });
        });
      });
    });

    const pending = promptWithTimeout(
      client,
      {
        sessionId: "s-1",
        agent: "a",
        prompt: "p",
        signal: controller.signal,
      },
      1_000,
      "test prompt",
    );
    controller.abort();
    const result = await pending;
    expect(result.error?.name).toBe("aborted");
  });

  test("returns aborted promptly when an active prompt ignores abort", async () => {
    const { client, aborted } = clientWithPrompt(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = promptWithTimeout(
      client,
      {
        sessionId: "s-1",
        agent: "a",
        prompt: "p",
        signal: controller.signal,
      },
      1_000,
      "slow",
    );
    const started = Date.now();
    setTimeout(() => controller.abort(), 10);
    const result = await pending;
    expect(result.error?.name).toBe("aborted");
    expect(Date.now() - started).toBeLessThan(500);
    expect(aborted).toEqual(["s-1"]);
  });

  test("handles promptAgent throwing synchronously", async () => {
    const client: SessionClient = {
      createSession: async () => "s-1",
      deleteSession: async () => {},
      abortSession: async () => {},
      promptAgent: () => {
        throw new Error("sync boom");
      },
    };
    await expect(
      promptWithTimeout(
        client,
        { sessionId: "s-1", agent: "a", prompt: "p" },
        1_000,
        "sync",
      ),
    ).rejects.toThrow("sync boom");
  });

  test("serializes prompts for the same session", async () => {
    let active = 0;
    let maxActive = 0;
    const { client } = clientWithPrompt(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return { text: "ok", error: null };
    });
    const input = { sessionId: "s-1", agent: "a", prompt: "p" };
    await Promise.all([
      promptWithTimeout(client, input, 1_000, "first"),
      promptWithTimeout(client, input, 1_000, "second"),
      promptWithTimeout(client, input, 1_000, "third"),
    ]);
    expect(maxActive).toBe(1);
  });
});
