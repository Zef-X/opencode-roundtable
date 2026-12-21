// opencode-roundtable — Shared tool descriptions and JSON Schema inputs

import { DEBATERS, type RoundtableConfig } from "./types.js";
import { CHORUS_ROLES, type ChorusConfig } from "./chorus/types.js";

export const ROUNDTABLE_QUERY_DESCRIPTION = "The question or topic to debate";
export const ROUNDTABLE_HIDE_LIMIT_DESCRIPTION =
  "Hide the round limit from all agents (anti-deadline-pacing); the machine still enforces maxRounds";
export const ROUNDTABLE_DEBUG_DESCRIPTION = "Include full debate state in output";

export const CHORUS_QUERY_DESCRIPTION =
  "The topic or seed idea to brainstorm. A vague vision is fine — that is the point.";
export const CHORUS_HIDE_LIMIT_DESCRIPTION =
  "Hide the round limit from all participants";
export const CHORUS_DEBUG_DESCRIPTION = "Include full session state in output";

export function roundtableDescription(): string {
  return `Run a multi-agent roundtable debate on a question. Spawns ${DEBATERS.length} debaters (${DEBATERS.map((d) => d.label).join(", ")}) across multiple rounds with cross-examination and consensus scoring. Returns a synthesized council report with dissents and a model-usage footer.`;
}

export function chorusDescription(): string {
  return `Run a constructive BRAINSTORMING session (Chorus) on a topic. ${CHORUS_ROLES.length} creative lenses (${CHORUS_ROLES.map((r) => r.label).join(", ")}) build on each other's ideas across rounds; a Curator dedupes, groups themes, spots gems, and detects when idea generation plateaus. Returns an idea harvest (themes, gems, buildable-now vs moonshot, open questions) — use when the user wants to EXPAND a vague vision into concrete feature options, not to decide between options.`;
}

export function roundtableMaxRoundsDescription(config: RoundtableConfig): string {
  return `Maximum debate rounds; null = unbounded (hidden safety cap). Default: ${config.maxRounds === null ? "null (unbounded)" : config.maxRounds}`;
}

export function chorusMaxRoundsDescription(config: ChorusConfig): string {
  return `Maximum rounds; null = unbounded (hidden safety cap). Default: ${config.maxRounds === null ? "null (unbounded)" : config.maxRounds}`;
}

export function roundtableInputSchema(
  config: RoundtableConfig,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      query: { type: "string", description: ROUNDTABLE_QUERY_DESCRIPTION },
      maxRounds: {
        anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }],
        description: roundtableMaxRoundsDescription(config),
      },
      hideLimit: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
        description: ROUNDTABLE_HIDE_LIMIT_DESCRIPTION,
      },
      debug: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
        description: ROUNDTABLE_DEBUG_DESCRIPTION,
      },
    },
    required: ["query"],
    additionalProperties: false,
  };
}

export function chorusInputSchema(
  config: ChorusConfig,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      query: { type: "string", description: CHORUS_QUERY_DESCRIPTION },
      maxRounds: {
        anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }],
        description: chorusMaxRoundsDescription(config),
      },
      hideLimit: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
        description: CHORUS_HIDE_LIMIT_DESCRIPTION,
      },
      debug: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
        description: CHORUS_DEBUG_DESCRIPTION,
      },
    },
    required: ["query"],
    additionalProperties: false,
  };
}
