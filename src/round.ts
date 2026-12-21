// opencode-roundtable — Debate round: spawn debaters, validate, retry
//
// System prompts are NOT inlined into the user message. Each debater agent
// has its own `prompt` in opencode.jsonc → OpenCode prepends it as the system
// message at inference time. We only send the round-specific user message.

import type { RoundtableConfig, DebaterResponse, DebaterDef } from "./types.js";
import { DEBATERS, estimateTokens } from "./types.js";
import {
  deleteSessionSafely,
  formatSessionError,
  isAbortError,
  isContextOverflowError,
  promptWithTimeout,
  type SessionClient,
} from "./session-client.js";
import {
  ROUND_1_DEBATER_INSTRUCTION,
  ROUND_N_DEBATER_INSTRUCTION,
  roundHorizonParts,
} from "./prompts.js";

// ── Round context builder ───────────────────────────────────────────────────

interface RoundContext {
  query: string;
  round: number;
  config: RoundtableConfig;
  runningBrief: string;
  lastRoundResponses: DebaterResponse[] | null;
}

export function buildDebaterPrompt(def: DebaterDef, ctx: RoundContext): string {
  const { query, round, config, runningBrief, lastRoundResponses } = ctx;

  // Round 1: just the question + initial-position instructions.
  if (round === 1 || !lastRoundResponses || lastRoundResponses.length === 0) {
    return ROUND_1_DEBATER_INSTRUCTION.replaceAll("{{query}}", query);
  }

  // Round N: randomize order of other debaters' positions (prevents recency bias).
  const others = lastRoundResponses.filter(r => r.agentName !== def.name);
  const shuffled = [...others];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const transcript = shuffled
    .map(r => `### ${r.label} (${r.error ? `⚠️ FAILED: ${r.error}` : "responded"})\n${r.text}`)
    .join("\n\n");

  const { roundSuffix, noLimitNote } = roundHorizonParts(config);
  const hidden = config.hideRoundLimit === true || config.maxRounds === null;

  return ROUND_N_DEBATER_INSTRUCTION
    .replaceAll("{{query}}", query)
    .replaceAll("{{roundSuffix}}", roundSuffix)
    .replaceAll("{{noLimitNote}}", noLimitNote)
    .replaceAll("{{runningBrief}}", runningBrief || "(none yet — this is the first cross-examination round)")
    .replaceAll("{{roundTranscript}}", transcript)
    .replaceAll("{{round}}", String(round))
    .replaceAll("{{maxRounds}}", hidden ? "" : String(config.maxRounds));
}

// ── Spawn a single debater ──────────────────────────────────────────────────

export async function spawnDebater(
  client: SessionClient,
  def: DebaterDef,
  prompt: string,
  config: RoundtableConfig,
  poolSessionId?: string,
  abortSignal?: AbortSignal,
): Promise<DebaterResponse> {
  let lastError: string | null = null;

  for (let attempt = 0; attempt <= config.debaterRetries; attempt++) {
    if (abortSignal?.aborted) break;  // user aborted — no more retries
    const effectivePrompt = attempt > 0
      ? `Previous response was invalid. ${prompt}\n\nReminder: respond in 50–500 words of plain prose.`
      : prompt;

    try {
      // Persistent-session mode: the pool owns the session, we just prompt it.
      // The debater's own previous statements live in the session history, so
      // it genuinely remembers and revises its own argumentation across rounds.
      let sessionId: string | undefined = poolSessionId;
      let createdHere = false;
      if (!sessionId) {
        try {
          sessionId = await client.createSession(def.name);
          createdHere = true;
        } catch (e) {
          lastError = `create: ${e instanceof Error ? e.message : String(e)}`;
          continue;
        }
      }

      try {
        const promptResult = await promptWithTimeout(
          client,
          {
            sessionId,
            agent: def.name,  // OpenCode uses def.name's agent prompt as system message
            prompt: effectivePrompt,
            signal: abortSignal,
          },
          config.perAgentTimeout,
          "debater prompt",
        );

        if (promptResult.error) {
          lastError = formatSessionError(promptResult.error);
          if (isContextOverflowError(promptResult.error)) break;
          if (isAbortError(lastError, promptResult.error.name)) break;  // never retry after an abort
          continue;
        }

        const text = promptResult.text;
        const tokens = {
          input:  promptResult.tokens?.input  ?? estimateTokens(effectivePrompt),
          output: promptResult.tokens?.output ?? estimateTokens(text),
        };

        if (tokens.output < config.debaterMinTokens) {
          lastError = `response too short (${tokens.output} tokens)`;
          continue;
        }

        return {
          agentName: def.name,
          label: def.label,
          text,
          tokens,
          error: null,
        };
      } finally {
        // Delete only sessions WE created. Pool sessions are owned by the
        // loop (deleted there in a finally block after the debate ends).
        if (createdHere) {
          await deleteSessionSafely(client, sessionId, "roundtable");
        }
      }
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e);
      if (attempt === config.debaterRetries) break;
    }
  }

  return {
    agentName: def.name,
    label: def.label,
    text: "",
    tokens: { input: 0, output: 0 },
    error: lastError ?? "unknown error",
  };
}

// ── Run one full round ──────────────────────────────────────────────────────

export async function runRound(
  client: SessionClient,
  config: RoundtableConfig,
  ctx: RoundContext,
  sessionPool?: Record<string, string>,
  abortSignal?: AbortSignal,
): Promise<DebaterResponse[]> {
  const prompts = DEBATERS.map(def => ({
    def,
    prompt: buildDebaterPrompt(def, ctx),
  }));

  return await Promise.all(
    prompts.map(({ def, prompt }) =>
      spawnDebater(client, def, prompt, config, sessionPool?.[def.name], abortSignal)
    )
  );
}
