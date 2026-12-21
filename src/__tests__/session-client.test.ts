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

  test("aborts the prompt signal and waits for settlement on timeout", async () => {
    let abortedSignal = false;
    const { client } = clientWithPrompt(({ signal }) => {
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
    ]);
    expect(maxActive).toBe(1);
  });
});
