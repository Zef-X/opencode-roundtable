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
type AssistantToolPart = Extract<AssistantMessage["content"][number], { type: "tool" }>;

export interface V2SessionClientOptions {
  directory?: string;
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  return assistant?.finish !== undefined && assistant.finish !== "tool-calls";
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

function toolText(part: AssistantToolPart): string {
  if (part.state.status !== "completed") return "";
  return part.state.content
    .flatMap((content) => (content.type === "text" ? [content.text] : []))
    .join("");
}

function hasPendingSubagent(messages: readonly SessionMessage[]): boolean {
  for (const message of messages) {
    if (!isAssistant(message)) continue;
    for (const part of message.content) {
      if (part.type !== "tool" || part.name !== "subagent") continue;
      if (part.state.status === "streaming" || part.state.status === "running") {
        return true;
      }
      if (
        part.state.status === "completed" &&
        /state=["']running["']/.test(toolText(part))
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasSubagentCall(messages: readonly SessionMessage[]): boolean {
  for (const message of messages) {
    if (!isAssistant(message)) continue;
    for (const part of message.content) {
      if (part.type === "tool" && part.name === "subagent") return true;
    }
  }
  return false;
}

function lastMessageId(messages: readonly SessionMessage[]): string | null {
  return messages.length > 0 ? messages[messages.length - 1].id : null;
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
      }
    },

    async abortSession(sessionId) {
      await ctx.session.interrupt({ sessionID: sessionId, resume: false });
    },

    async promptAgent({
      sessionId,
      agent,
      prompt,
      signal,
    }: SessionPromptInput): Promise<SessionPromptResult> {
      let abortListener: (() => void) | undefined;
      try {
        if (signal?.aborted) {
          return {
            text: "",
            error: sessionError("aborted", "prompt aborted before start"),
          };
        }

        if (sessionAgents.get(sessionId) !== agent) {
          await ctx.session.switchAgent({ sessionID: sessionId, agent });
          sessionAgents.set(sessionId, agent);
        }

        if (signal) {
          abortListener = () => {
            void ctx.session
              .interrupt({ sessionID: sessionId, resume: false })
              .catch(() => {});
          };
          signal.addEventListener("abort", abortListener, { once: true });
        }

        const before = await ctx.session.context({ sessionID: sessionId });
        const anchorId = before.length > 0 ? before[before.length - 1].id : null;
        const inbox = await ctx.session.prompt({
          sessionID: sessionId,
          text: prompt,
          delivery: "queue",
        });

        let tail: SessionMessage[] | null = null;
        let emptyIdleRetries = 0;
        for (let iteration = 0; iteration < 1200; iteration++) {
          await ctx.session.wait({ sessionID: sessionId });
          const messages = await ctx.session.context({ sessionID: sessionId });
          tail = resolveTail(messages, inbox.id, anchorId);
          if (tail === null) {
            return {
              text: "",
              error: sessionError(
                "correlation_failed",
                "prompt message not found in session context",
              ),
            };
          }
          const complete = isTailComplete(tail);
          const pending = hasPendingSubagent(tail);
          if (signal?.aborted) {
            if (!complete || pending) {
              return { text: "", error: sessionError("aborted", "prompt aborted") };
            }
            break;
          }
          if (complete && !pending) {
            if (!hasSubagentCall(tail)) break;
            let sawFollowUp = false;
            for (let grace = 0; grace < 3; grace++) {
              await delay(150);
              const nextMessages = await ctx.session.context({ sessionID: sessionId });
              const nextTail = resolveTail(nextMessages, inbox.id, anchorId);
              if (
                nextTail !== null &&
                lastMessageId(nextTail) !== lastMessageId(tail)
              ) {
                tail = nextTail;
                sawFollowUp = true;
                break;
              }
            }
            if (sawFollowUp) {
              emptyIdleRetries = 0;
              continue;
            }
            break;
          }
          if (pending) {
            emptyIdleRetries = 0;
            await delay(100);
            continue;
          }
          emptyIdleRetries++;
          if (emptyIdleRetries > 20) break;
          await delay(50);
        }

        if (tail === null) {
          return {
            text: "",
            error: sessionError(
              "correlation_failed",
              "prompt message not found in session context",
            ),
          };
        }
        return resultFromTail(tail);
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
