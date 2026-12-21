// opencode-roundtable — OpenCode 1.x SessionClient adapter

import type { OpencodeClient } from "@opencode-ai/sdk";
import {
  sessionError,
  type SessionClient,
  type SessionError,
  type SessionPromptResult,
} from "./session-client.js";

function unknownError(error: unknown): SessionError {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "error";
    const message =
      typeof record.message === "string" ? record.message : JSON.stringify(error);
    return sessionError(name, message);
  }
  return sessionError("error", String(error));
}

export function createV1SessionClient(
  client: OpencodeClient,
  directory: string,
): SessionClient {
  return {
    async createSession(_agent) {
      const result = await client.session.create({ query: { directory } });
      if (result.error) throw new Error(JSON.stringify(result.error));
      if (!result.data?.id) throw new Error("session creation returned no id");
      return result.data.id;
    },

    async deleteSession(sessionId) {
      const result = await client.session.delete({ path: { id: sessionId } });
      if (result.error) throw new Error(JSON.stringify(result.error));
    },

    async abortSession(sessionId) {
      const result = await client.session.abort({ path: { id: sessionId } });
      if (result.error) throw new Error(JSON.stringify(result.error));
    },

    async promptAgent({ sessionId, agent, prompt, signal }): Promise<SessionPromptResult> {
      let abortListener: (() => void) | undefined;
      try {
        if (signal?.aborted) {
          return {
            text: "",
            error: sessionError("aborted", "prompt aborted before start"),
          };
        }
        if (signal) {
          abortListener = () => {
            void client.session
              .abort({ path: { id: sessionId } })
              .catch(() => {});
          };
          signal.addEventListener("abort", abortListener, { once: true });
        }

        const result = await client.session.prompt({
          path: { id: sessionId },
          body: {
            agent,
            parts: [{ type: "text", text: prompt }],
          },
          ...(signal ? { signal } : {}),
        });
        if (result.error) {
          return { text: "", error: unknownError(result.error) };
        }

        const { info, parts } = result.data;
        if (info.error) {
          const raw = info.error as {
            name?: string;
            data?: { message?: string };
          };
          return {
            text: "",
            error: sessionError(raw.name ?? "message_error", raw.data?.message ?? ""),
          };
        }

        const text = parts
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("");

        return { text, tokens: info.tokens, error: null };
      } catch (e) {
        return { text: "", error: unknownError(e) };
      } finally {
        if (signal && abortListener) {
          signal.removeEventListener("abort", abortListener);
        }
      }
    },
  };
}
