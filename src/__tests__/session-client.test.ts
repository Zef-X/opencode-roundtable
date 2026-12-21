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

  test("interrupts the session and waits for settlement on timeout", async () => {
    const { client, aborted } = clientWithPrompt(({ signal }) => {
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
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
    expect(aborted).toEqual(["s-1"]);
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
});
