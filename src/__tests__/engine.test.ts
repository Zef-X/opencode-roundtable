import { describe, expect, test } from "bun:test";
import { handleRoundtable } from "../roundtable.js";
import { handleChorus } from "../chorus/chorus.js";
import { DEFAULT_CONFIG, loadConfig } from "../types.js";
import { DEFAULT_CHORUS_CONFIG, loadChorusConfig } from "../chorus/types.js";
import { FakeSessionClient, type PromptCall } from "./helpers.js";

const CRITIC_STOP = JSON.stringify({
  consensusScore: 0.95,
  qualityScore: 0.9,
  continueDecision: "STOP",
  reasonIfStop: "consensus_reached",
  runningBrief: "The council agrees.",
});

function roundtableClient(): FakeSessionClient {
  let criticCalls = 0;
  return new FakeSessionClient((call: PromptCall) => {
    if (call.agent === "roundtable-critic") {
      criticCalls++;
      if (criticCalls === 1) {
        return { text: CRITIC_STOP, tokens: { input: 20, output: 40 }, error: null };
      }
      return { text: "## Council Decision\n\nSynthesized decision.", error: null };
    }
    return {
      text: `${call.agent} argument with enough detail for validation.`,
      tokens: { input: 10, output: 100 },
      error: null,
    };
  });
}

describe("roundtable engine", () => {
  test("runs a debate, scores it, synthesizes, and cleans up the pool", async () => {
    const client = roundtableClient();
    const config = loadConfig({ mode: "standard", maxRounds: 3 });

    const output = await handleRoundtable(client, config, { query: "Should we ship?" });

    expect(output).toContain("[roundtable] Running multi-agent debate");
    expect(output).toContain("Synthesized decision.");
    expect(client.created).toHaveLength(4);
    expect(client.deleted).toEqual(client.created);
    expect(client.prompts.filter((p) => p.agent === "roundtable-skeptic")).toHaveLength(1);
    expect(client.prompts.filter((p) => p.agent === "roundtable-pragmatist")).toHaveLength(1);
    expect(client.prompts.filter((p) => p.agent === "roundtable-architect")).toHaveLength(1);
    expect(client.prompts.filter((p) => p.agent === "roundtable-critic")).toHaveLength(2);
    expect(client.prompts.every((p) => p.sessionId.startsWith("session-"))).toBe(true);
  });

  test("retries a short debater response", async () => {
    let skepticAttempts = 0;
    const client = new FakeSessionClient((call) => {
      if (call.agent === "roundtable-skeptic") {
        skepticAttempts++;
        if (skepticAttempts === 1) {
          return { text: "too short", tokens: { input: 5, output: 2 }, error: null };
        }
      }
      if (call.agent === "roundtable-critic") {
        return { text: CRITIC_STOP, error: null };
      }
      return { text: "valid argument", tokens: { input: 10, output: 100 }, error: null };
    });
    const config = loadConfig({ mode: "standard", maxRounds: 1, debaterRetries: 1 });

    const output = await handleRoundtable(client, config, { query: "Question?" });

    expect(output).toContain("Complete");
    expect(skepticAttempts).toBe(2);
    expect(client.deleted).toEqual(client.created);
  });

  test("skips synthesis and aborts in-flight sessions on abort", async () => {
    const controller = new AbortController();
    const client = new FakeSessionClient(async (call) => {
      if (call.agent === "roundtable-critic") {
        return { text: CRITIC_STOP, error: null };
      }
      controller.abort();
      return { text: "", error: { name: "MessageAbortedError", message: "aborted" } };
    });
    const config = loadConfig({ mode: "standard", maxRounds: 3 });

    const output = await handleRoundtable(
      client,
      config,
      { query: "Question?" },
      controller.signal,
    );

    expect(output).toContain("Debate Aborted");
    expect(output).not.toContain("Council Decision");
    expect(client.aborted.length).toBeGreaterThan(0);
    expect(client.deleted).toEqual(client.created);
  });

  test("returns an aborted report when synthesis is cancelled", async () => {
    const controller = new AbortController();
    let criticCalls = 0;
    const client = new FakeSessionClient((call) => {
      if (call.agent === "roundtable-critic") {
        criticCalls++;
        if (criticCalls === 1) return { text: CRITIC_STOP, error: null };
        controller.abort();
        return { text: "", error: { name: "aborted", message: "synthesis aborted" } };
      }
      return { text: "valid argument", tokens: { input: 10, output: 100 }, error: null };
    });
    const output = await handleRoundtable(
      client,
      loadConfig({ mode: "standard", maxRounds: 1 }),
      { query: "Question?" },
      controller.signal,
    );
    expect(output).toContain("Debate Aborted");
    expect(output).not.toContain("Critic synthesis failed");
  });

  test("degrades gracefully when every agent fails", async () => {
    const client = new FakeSessionClient(() => {
      throw new Error("provider unavailable");
    });
    const output = await handleRoundtable(client, DEFAULT_CONFIG, { query: "Question?" });
    expect(output).toContain("FAILED: provider unavailable");
    expect(output).toContain("heuristic fallback");
    expect(client.deleted).toEqual(client.created);
  });
});

function chorusClient(): FakeSessionClient {
  let curatorCalls = 0;
  return new FakeSessionClient((call) => {
    if (call.agent === "chorus-curator") {
      curatorCalls++;
      if (curatorCalls === 1) {
        return {
          text: JSON.stringify({
            newIdeaCount: 1,
            themes: ["theme"],
            gems: [],
            continueDecision: "CONTINUE",
            reasonIfStop: null,
            runningBrief: "Only one new idea.",
          }),
          error: null,
        };
      }
      return { text: "## Idea Harvest\n\nFinal harvest.", error: null };
    }
    return { text: "A concrete idea from this lens.", tokens: { input: 10, output: 100 }, error: null };
  });
}

describe("chorus engine", () => {
  test("stops at plateau, harvests, and cleans up the pool", async () => {
    const client = chorusClient();
    const config = loadChorusConfig({ mode: "standard" });

    const output = await handleChorus(client, config, { query: "Brainstorm features" });

    expect(output).toContain("Idea Harvest");
    expect(output).toContain("plateau");
    expect(client.created).toHaveLength(4);
    expect(client.deleted).toEqual(client.created);
    expect(client.prompts.filter((p) => p.agent === "chorus-curator")).toHaveLength(2);
  });

  test("returns an aborted harvest when the curator harvest is cancelled", async () => {
    const controller = new AbortController();
    let curatorCalls = 0;
    const client = new FakeSessionClient((call) => {
      if (call.agent === "chorus-curator") {
        curatorCalls++;
        if (curatorCalls === 1) {
          return {
            text: JSON.stringify({
              newIdeaCount: 0,
              themes: ["theme"],
              gems: [],
              continueDecision: "STOP",
              reasonIfStop: "plateau",
              runningBrief: "Done.",
            }),
            error: null,
          };
        }
        controller.abort();
        return { text: "", error: { name: "aborted", message: "harvest aborted" } };
      }
      return { text: "A concrete idea from this lens.", tokens: { input: 10, output: 100 }, error: null };
    });
    const output = await handleChorus(
      client,
      DEFAULT_CHORUS_CONFIG,
      { query: "Brainstorm features" },
      controller.signal,
    );
    expect(output).toContain("Brainstorm Aborted");
    expect(output).not.toContain("Idea Harvest");
  });

  test("aborts chorus without harvesting", async () => {
    const controller = new AbortController();
    const client = new FakeSessionClient(() => {
      controller.abort();
      return { text: "", error: { name: "aborted", message: "cancelled" } };
    });
    const output = await handleChorus(
      client,
      DEFAULT_CHORUS_CONFIG,
      { query: "Brainstorm features" },
      controller.signal,
    );
    expect(output).toContain("Brainstorm Aborted");
    expect(client.deleted).toEqual(client.created);
  });
});
