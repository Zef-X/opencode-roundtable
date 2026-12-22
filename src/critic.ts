// opencode-roundtable — Critic agent: scoring, consensus, synthesis
//
// The critic's system prompt (CRITIC_SYSTEM) is set in the agent config.
// We only send the per-round / per-final task as a user message.

import type { RoundtableConfig, DebaterResponse, CriticOutput } from "./types.js";
import {
  deleteSessionSafely,
  formatSessionError,
  isAbortError,
  promptWithTimeout,
  type SessionClient,
} from "./session-client.js";
import {
  CRITIC_SCORING_PROMPT,
  CRITIC_SYNTHESIS_PROMPT,
  modelFooter,
  roundHorizonParts,
  criticMaxRoundsRule,
} from "./prompts.js";

// ── Scoring round ───────────────────────────────────────────────────────────

interface ScoreContext {
  query: string;
  round: number;
  maxRounds: number;
  consensusHistory: number[];
  responses: DebaterResponse[];
}

let callCriticFailure: string | null = null;

export async function scoreRound(
  client: SessionClient,
  config: RoundtableConfig,
  ctx: ScoreContext,
  poolSessionId?: string,
  abortSignal?: AbortSignal,
): Promise<CriticOutput> {
  const { query, round, maxRounds, consensusHistory, responses } = ctx;
  callCriticFailure = null;
  if (abortSignal?.aborted) return heuristicScore(ctx);

  const transcript = responses
    .map(r => `### ${r.label} (${r.error ? `⚠️ FAILED: ${r.error}` : "responded"})\n${r.text}`)
    .join("\n\n");

  const { roundSuffix, noLimitNote } = roundHorizonParts(config);
  const hidden = config.hideRoundLimit === true || config.maxRounds === null;

  const prompt = CRITIC_SCORING_PROMPT
    .replaceAll("{{query}}", query)
    .replaceAll("{{round}}", String(round))
    .replaceAll("{{roundSuffix}}", roundSuffix)
    .replaceAll("{{noLimitNote}}", noLimitNote)
    .replaceAll("{{maxRounds}}", hidden ? "" : String(config.maxRounds))
    .replaceAll("{{maxRoundsRule}}", criticMaxRoundsRule(hidden))
    .replaceAll("{{consensusHistory}}", JSON.stringify(consensusHistory))
    .replaceAll("{{roundTranscript}}", transcript);

  // Attempt 1: call critic normally
  let failure: string | null = null;
  let output = await callCritic(client, config, prompt, poolSessionId, abortSignal);
  if (output) return output;
  if (abortSignal?.aborted) return heuristicScore(ctx);

  // Attempt 2: retry with explicit format reminder (low-friction formatting hint)
  const retryPrompt = `${prompt}\n\n---\nREMINDER: Respond with VALID JSON ONLY. No markdown fences, no prose. Schema: { "consensusScore": number, "qualityScore": number, "continueDecision": "STOP" | "CONTINUE", "reasonIfStop": string | null, "runningBrief": string }`;
  output = await callCritic(client, config, retryPrompt, poolSessionId, abortSignal);
  if (output) return output;
  if (abortSignal?.aborted) return heuristicScore(ctx);

  // Fall back to heuristic — log WHY so a broken critic model is diagnosable
  // instantly instead of the debate silently continuing on heuristic scores.
  failure = callCriticFailure ?? "unknown (no error surfaced)";
  console.error(
    `[roundtable] CRITIC FAILED for round ${round} — heuristic fallback used. Reason: ${failure}. Model: ${config.criticModel ?? "(session default)"}`,
  );
  return heuristicScore(ctx);
}

// ── Call the critic session ─────────────────────────────────────────────────

async function callCritic(
  client: SessionClient,
  config: RoundtableConfig,
  prompt: string,
  poolSessionId?: string,
  abortSignal?: AbortSignal,
): Promise<CriticOutput | null> {
  try {
    // Persistent critic session: reuse the pool session when available.
    // Its history accumulates every scoring round, so the final synthesis
    // can reference the debate without a full transcript re-injection.
    let sessionId: string | undefined = poolSessionId;
    let createdHere = false;
    if (!sessionId) {
      try {
        sessionId = await client.createSession("roundtable-critic");
        createdHere = true;
      } catch (e) {
        callCriticFailure = `create: ${e instanceof Error ? e.message : String(e)}`;
        return null;
      }
    }

    try {
      const promptResult = await promptWithTimeout(
        client,
        {
          sessionId,
          agent: "roundtable-critic",  // OpenCode uses the agent's prompt as system message
          prompt,
          signal: abortSignal,
        },
        config.perAgentTimeout,
        "critic scoring",
      );

      if (promptResult.error) {
        callCriticFailure = formatSessionError(promptResult.error).slice(0, 300);
        return null;
      }

      const text = promptResult.text;

      if (!text.trim()) {
        callCriticFailure = "empty response (model returned no text)";
        return null;
      }

      const json = extractJSON(text);
      if (!json) {
        callCriticFailure = `unparseable response: ${text.slice(0, 200)}`;
        return null;
      }

      return {
        consensusScore: clamp(Number(json.consensusScore) || 0, 0, 1),
        qualityScore: clamp(Number(json.qualityScore) || 0, 0, 1),
        continueDecision: json.continueDecision === "STOP" ? "STOP" : "CONTINUE",
        reasonIfStop: typeof json.reasonIfStop === "string" ? json.reasonIfStop : null,
        runningBrief: typeof json.runningBrief === "string" ? json.runningBrief : "No summary available.",
        heuristicFallback: false,
      };
    } finally {
      if (createdHere) {
        await deleteSessionSafely(client, sessionId, "roundtable");
      }
    }
  } catch {
    return null;
  }
}

// ── Heuristic fallback scoring ──────────────────────────────────────────────

function heuristicScore(ctx: ScoreContext): CriticOutput {
  const { round, maxRounds, responses } = ctx;
  const active = responses.filter(r => !r.error);
  const activeCount = active.length;

  let consensus = 0.5;
  if (activeCount >= 2) {
    const texts = active.map(r => r.text.toLowerCase());
    // Strip common stop-words so English filler doesn't fake agreement.
    const stopWords = new Set(
      "the a an and or but of to in on for with as at by is are was were be been being it its this that these those i you he she we they my your our their not no so if then than from into over under".split(" "),
    );
    const wordSets = texts.map(t =>
      new Set(
        t.split(/\s+/)
          .filter(w => w.length > 2 && !stopWords.has(w))
          .slice(0, 100),
      ),
    );
    // Average Jaccard overlap across ALL pairs (not just [0] vs [1]).
    let total = 0;
    let pairs = 0;
    for (let i = 0; i < wordSets.length; i++) {
      for (let j = i + 1; j < wordSets.length; j++) {
        const a = wordSets[i];
        const b = wordSets[j];
        const inter = [...a].filter(w => b.has(w)).length;
        total += inter / Math.max(a.size + b.size - inter, 1);
        pairs++;
      }
    }
    consensus = pairs > 0 ? total / pairs : 0.5;
    consensus = clamp(consensus, 0, 1);
  }

  const adjustedConsensus = consensus * (1 - (round / maxRounds) * 0.3);

  return {
    consensusScore: Math.round(adjustedConsensus * 100) / 100,
    qualityScore: 0.5,
    continueDecision: round < maxRounds ? "CONTINUE" : "STOP",
    reasonIfStop: round >= maxRounds ? "max_rounds" : null,
    runningBrief: "Unable to produce summary (critic unavailable — heuristics used).",
    heuristicFallback: true,
  };
}

// ── Final synthesis ─────────────────────────────────────────────────────────

interface SynthesisContext {
  query: string;
  stopReason: string;
  roundsRun: number;
  finalConsensus: number;
  finalQuality: number;
  fullTranscript: string;
  debaterModels: Record<string, string>;
  criticModel: string;
}

export async function synthesize(
  client: SessionClient,
  config: RoundtableConfig,
  ctx: SynthesisContext,
  poolSessionId?: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  const prompt = CRITIC_SYNTHESIS_PROMPT
    .replaceAll("{{stopReason}}", ctx.stopReason)
    .replaceAll("{{roundsRun}}", String(ctx.roundsRun))
    .replaceAll("{{finalConsensus}}", String(ctx.finalConsensus))
    .replaceAll("{{finalQuality}}", String(ctx.finalQuality))
    .replaceAll("{{modelFooter}}", modelFooter(ctx.debaterModels, ctx.criticModel))
    .replaceAll("{{fullTranscript}}", ctx.fullTranscript);

  try {
    let sessionId: string | undefined = poolSessionId;
    let createdHere = false;
    if (!sessionId) {
      try {
        sessionId = await client.createSession("roundtable-critic");
        createdHere = true;
      } catch (e) {
        return `## Council Decision\n\nCritic synthesis failed: session creation error: ${e instanceof Error ? e.message : String(e)}.\n\n${ctx.fullTranscript}`;
      }
    }

    try {
      const promptResult = await promptWithTimeout(
        client,
        {
          sessionId,
          agent: "roundtable-critic",
          prompt,
          signal: abortSignal,
        },
        config.perAgentTimeout,
        "critic synthesis",
      );

      if (promptResult.error) {
        if (
          abortSignal?.aborted ||
          promptResult.error.name === "aborted" ||
          isAbortError(
            formatSessionError(promptResult.error),
            promptResult.error.name,
          )
        ) {
          return `## Debate Aborted\n\nThe debate was aborted by the user after ${ctx.roundsRun} round(s). All debate sessions were cleaned up.`;
        }
        return `## Council Decision\n\nCritic synthesis failed: ${formatSessionError(promptResult.error)}.\n\n${ctx.fullTranscript}`;
      }

      return promptResult.text;
    } finally {
      if (createdHere) {
        await deleteSessionSafely(client, sessionId, "roundtable");
      }
    }
  } catch (e) {
    if (abortSignal?.aborted) {
      return `## Debate Aborted\n\nThe debate was aborted by the user after ${ctx.roundsRun} round(s). All debate sessions were cleaned up.`;
    }
    return `## Council Decision\n\nCritic synthesis failed: ${e instanceof Error ? e.message : String(e)}.\n\n${ctx.fullTranscript}`;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function extractJSON(text: string): Record<string, unknown> | null {
  try { return JSON.parse(text) as Record<string, unknown>; } catch {}
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (match) {
    try { return JSON.parse(match[1]) as Record<string, unknown>; } catch {}
  }
  // Non-greedy block-by-block extraction: try each {...} region in turn.
  // (A greedy [\s\S]* match spans multiple brace pairs and fails to parse.)
  const blocks = text.match(/\{[\s\S]*?\}/g);
  if (blocks) {
    for (const block of blocks) {
      try { return JSON.parse(block) as Record<string, unknown>; } catch {}
    }
  }
  return null;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}
