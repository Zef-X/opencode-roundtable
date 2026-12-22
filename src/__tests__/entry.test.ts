import { describe, expect, test } from "bun:test";
import type { PluginInput } from "@opencode-ai/plugin";
import plugin from "../index.js";
import { SKEPTIC_SYSTEM, toV2SystemPrompt } from "../prompts.js";
import { updateBackgroundCounts } from "../v2.js";

const CRITIC_STOP = JSON.stringify({
  consensusScore: 0.95,
  qualityScore: 0.9,
  continueDecision: "STOP",
  reasonIfStop: "consensus_reached",
  runningBrief: "The council agrees.",
});

const CURATION_PLATEAU = JSON.stringify({
  newIdeaCount: 1,
  themes: ["theme"],
  gems: [],
  continueDecision: "CONTINUE",
  reasonIfStop: null,
  runningBrief: "Only one new idea.",
});

function makeV2Ctx(
  options: Record<string, unknown> = {},
  existingAgents: Record<string, any> = {},
) {
  const tools = new Map<string, any>();
  const agents = new Map<string, any>(Object.entries(existingAgents));
  const calls: Array<{ method: string; input: any }> = [];
  const messages = new Map<string, any[]>();
  const currentAgent = new Map<string, string>();
  const pending = new Map<string, { inboxId: string; agent: string; prompt: string }>();
  let sessionCounter = 0;
  let messageCounter = 0;
  let criticPrompts = 0;
  let curatorPrompts = 0;

  const session = {
    create: async (input: any) => {
      calls.push({ method: "create", input });
      const id = `session-${++sessionCounter}`;
      messages.set(id, []);
      if (input.agent) currentAgent.set(id, input.agent);
      return { id };
    },
    get: async (input: any) => {
      calls.push({ method: "get", input });
      return { id: input.sessionID, location: { directory: "/repo" } };
    },
    remove: async (input: any) => {
      calls.push({ method: "remove", input });
    },
    interrupt: async (input: any) => {
      calls.push({ method: "interrupt", input });
      return { interrupted: true };
    },
    switchAgent: async (input: any) => {
      calls.push({ method: "switchAgent", input });
      currentAgent.set(input.sessionID, input.agent);
    },
    hook: async () => ({ dispose: async () => {} }),
    prompt: async (input: any) => {
      calls.push({ method: "prompt", input });
      const inboxId = `m-${++messageCounter}`;
      const agent = currentAgent.get(input.sessionID) ?? "unknown";
      messages.get(input.sessionID)!.push({ id: inboxId, type: "user" });
      pending.set(input.sessionID, { inboxId, agent, prompt: input.text });
      return { id: inboxId };
    },
    wait: async (input: any) => {
      calls.push({ method: "wait", input });
      const waiting = pending.get(input.sessionID);
      if (!waiting) return;
      const list = messages.get(input.sessionID)!;
      let text = `${waiting.agent} response`;
      if (waiting.agent === "roundtable-critic") {
        criticPrompts++;
        text = criticPrompts === 1 ? CRITIC_STOP : "## Council Decision\n\nSynthesized decision.";
      } else if (waiting.agent === "chorus-curator") {
        curatorPrompts++;
        text = curatorPrompts === 1 ? CURATION_PLATEAU : "## Idea Harvest\n\nFinal harvest.";
      }
      list.push({
        id: `m-${++messageCounter}`,
        type: "assistant",
        content: [{ type: "text", text }],
        tokens: { input: 5, output: 100 },
      });
      list.push({ id: `m-${++messageCounter}`, type: "idle", outcome: "succeeded" });
      pending.delete(input.sessionID);
    },
    context: async (input: any) => {
      calls.push({ method: "context", input });
      return messages.get(input.sessionID) ?? [];
    },
  };

  const ctx = {
    location: { directory: "/plugin-dir" },
    options,
    session,
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    agent: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          get: (id: string) => agents.get(id),
          update: (id: string, update: (agent: any) => void) => {
            const existing = agents.get(id);
            const agent = existing ?? { id, mode: "primary", permissions: [] };
            update(agent);
            agents.set(id, agent);
          },
        });
      },
    },
  };

  return { ctx, tools, agents, calls };
}

function makeV1Client() {
  const calls: Array<{ method: string; input: any }> = [];
  let sessionCounter = 0;
  let criticPrompts = 0;
  const client = {
    session: {
      create: async (input: any) => {
        calls.push({ method: "create", input });
        return { data: { id: `session-${++sessionCounter}` } };
      },
      delete: async (input: any) => {
        calls.push({ method: "delete", input });
        return { data: true };
      },
      abort: async (input: any) => {
        calls.push({ method: "abort", input });
        return { data: true };
      },
      prompt: async (input: any) => {
        calls.push({ method: "prompt", input });
        const agent = input.body.agent;
        let text = `${agent} response`;
        if (agent === "roundtable-critic") {
          criticPrompts++;
          text = criticPrompts === 1 ? CRITIC_STOP : "## Council Decision\n\nV1 synthesized decision.";
        }
        return {
          data: {
            info: { error: null, tokens: { input: 5, output: 100 } },
            parts: [{ type: "text", text }],
          },
        };
      },
    },
  };
  return { client, calls };
}

describe("dual plugin entry", () => {
  test("exposes both V1 server and V2 setup", () => {
    expect(plugin.id).toBe("opencode-roundtable");
    expect(typeof plugin.server).toBe("function");
    expect(typeof plugin.setup).toBe("function");
  });

  test("V2 setup registers tools and agents and runs a roundtable", async () => {
    const { ctx, tools, agents, calls } = makeV2Ctx({ mode: "standard" });
    await plugin.setup(ctx as any);

    expect([...tools.keys()]).toEqual(["roundtable", "chorus"]);
    const roundtable = tools.get("roundtable");
    expect(roundtable.input.required).toEqual(["query"]);
    expect(roundtable.input.additionalProperties).toBe(false);
    expect(roundtable.input.properties.maxRounds.anyOf).toEqual([
      { type: "integer", minimum: 1 },
      { type: "null" },
    ]);
    expect(roundtable.input.properties.hideLimit.anyOf).toEqual([
      { type: "boolean" },
      { type: "null" },
    ]);

    expect(agents.size).toBe(8);
    const skeptic = agents.get("roundtable-skeptic");
    expect(skeptic.mode).toBe("subagent");
    expect(skeptic.system).toBe(toV2SystemPrompt(SKEPTIC_SYSTEM));
    expect(skeptic.system).toContain("`subagent`");
    expect(skeptic.system).not.toContain("`task`");
    expect(skeptic.permissions[0]).toEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    });
    expect(skeptic.permissions).toContainEqual({
      action: "subagent",
      resource: "*",
      effect: "allow",
    });
    expect(skeptic.permissions).toContainEqual({
      action: "read",
      resource: "*.env",
      effect: "ask",
    });
    expect(skeptic.permissions).toContainEqual({
      action: "external_directory",
      resource: "*",
      effect: "allow",
    });
    expect(skeptic.permissions).toContainEqual({
      action: "shell",
      resource: "*",
      effect: "allow",
    });
    expect(skeptic.permissions).not.toContainEqual({
      action: "edit",
      resource: "*",
      effect: "allow",
    });

    const controller = new AbortController();
    const result = await roundtable.execute(
      { query: "Should we ship?", hideLimit: null, debug: null },
      { signal: controller.signal, sessionID: "parent-session" },
    );
    expect(result.content).toContain("Synthesized decision.");
    const creates = calls.filter((c) => c.method === "create");
    expect(creates).toHaveLength(4);
    expect(creates.map((c) => c.input.agent)).toEqual([
      "roundtable-skeptic",
      "roundtable-pragmatist",
      "roundtable-architect",
      "roundtable-critic",
    ]);
    expect(creates.every((c) => c.input.location.directory === "/repo")).toBe(true);
    expect(calls.filter((c) => c.method === "remove")).toHaveLength(4);
    expect(calls.filter((c) => c.method === "switchAgent")).toEqual([]);

    const chorusResult = await tools.get("chorus").execute(
      { query: "Brainstorm features" },
      { signal: controller.signal, sessionID: "parent-session" },
    );
    expect(chorusResult.content).toContain("Idea Harvest");
    expect(calls.filter((c) => c.method === "create")).toHaveLength(8);
    expect(calls.filter((c) => c.method === "remove")).toHaveLength(8);
  });

  test("V2 tools short-circuit when invoked with an already aborted signal", async () => {
    const { ctx, tools, calls } = makeV2Ctx();
    await plugin.setup(ctx as any);
    const controller = new AbortController();
    controller.abort();
    const roundtableResult = await tools.get("roundtable").execute(
      { query: "Should we ship?" },
      { signal: controller.signal, sessionID: "parent-session" },
    );
    expect(roundtableResult.content).toContain("Debate Aborted");
    const chorusResult = await tools.get("chorus").execute(
      { query: "Brainstorm features" },
      { signal: controller.signal, sessionID: "parent-session" },
    );
    expect(chorusResult.content).toContain("Brainstorm Aborted");
    expect(calls.filter((c) => c.method === "create")).toEqual([]);
  });

  test("V2 setup disables research tools and preserves existing agent config", async () => {
    const existing = {
      "roundtable-skeptic": {
        id: "roundtable-skeptic",
        mode: "primary",
        description: "User description",
        system: "User system",
        permissions: [{ action: "read", resource: "*", effect: "deny" }],
      },
    };
    const { ctx, agents } = makeV2Ctx(
      {
        enableDebaterTools: false,
        enableCriticTools: false,
        enableChorusTools: false,
      },
      existing,
    );
    await plugin.setup(ctx as any);

    const skeptic = agents.get("roundtable-skeptic");
    expect(skeptic.mode).toBe("primary");
    expect(skeptic.description).toBe("User description");
    expect(skeptic.system).toBe("User system");
    expect(skeptic.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "deny" },
    ]);

    const critic = agents.get("roundtable-critic");
    expect(critic.mode).toBe("subagent");
    expect(critic.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
    ]);
    const curator = agents.get("chorus-curator");
    expect(curator.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
    ]);
  });

  test("V2 setup strips the base policy and keeps user permission overrides last", async () => {
    const existing = {
      "roundtable-skeptic": {
        id: "roundtable-skeptic",
        mode: "subagent",
        description: "d",
        system: "s",
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      },
    };
    const { ctx, agents } = makeV2Ctx({}, existing);
    await plugin.setup(ctx as any);
    const skeptic = agents.get("roundtable-skeptic");
    expect(skeptic.permissions).toContainEqual({
      action: "shell",
      resource: "*",
      effect: "allow",
    });
    expect(skeptic.permissions.at(-1)).toEqual({
      action: "shell",
      resource: "*",
      effect: "deny",
    });
    expect(skeptic.permissions).not.toContainEqual({
      action: "*",
      resource: "*",
      effect: "allow",
    });
  });

  test("V2 background tracking only counts jobs owned by the idle session", () => {
    const counts = new Map<string, number>();
    updateBackgroundCounts(counts, {
      sessionID: "parent",
      background: [{ sessionID: "child" }],
    });
    expect(counts.has("parent")).toBe(false);

    updateBackgroundCounts(counts, {
      sessionID: "parent",
      background: [{ sessionID: "parent" }, { sessionID: "child" }],
    });
    expect(counts.get("parent")).toBe(1);

    updateBackgroundCounts(counts, { sessionID: "parent", background: [] });
    expect(counts.has("parent")).toBe(false);
  });

  test("V2 setup wires write/edit opt-in flags", async () => {
    for (const options of [
      { enableWrite: true, enableEdit: false },
      { enableWrite: false, enableEdit: true },
    ]) {
      const { ctx, agents } = makeV2Ctx(options);
      await plugin.setup(ctx as any);
      expect(agents.get("roundtable-skeptic").permissions).toContainEqual({
        action: "edit",
        resource: "*",
        effect: "allow",
      });
    }
  });

  test("V1 server returns hooks, merges config, and runs a roundtable", async () => {
    const { client, calls } = makeV1Client();
    const hooks = (await plugin.server(
      { client, directory: "/repo" } as unknown as PluginInput,
      { mode: "light" },
    )) as unknown as Record<string, any>;

    expect(hooks.name).toBe("opencode-roundtable");
    expect(Object.keys(hooks.agent ?? {})).toHaveLength(8);
    expect(hooks.agent?.["roundtable-skeptic"]?.prompt).toBe(SKEPTIC_SYSTEM);
    expect(hooks.agent?.["roundtable-skeptic"]?.tools).toMatchObject({
      read: true,
      task: true,
      bash: true,
      write: false,
      edit: false,
    });

    const cfg: Record<string, any> = {
      agent: { "roundtable-skeptic": { model: "custom/model" } },
    };
    await hooks.config?.(cfg as any);
    expect(cfg.agent["roundtable-skeptic"].model).toBe("custom/model");
    expect(cfg.agent["roundtable-skeptic"].mode).toBe("subagent");
    expect(cfg.agent["roundtable-skeptic"].prompt).toBe(SKEPTIC_SYSTEM);

    const controller = new AbortController();
    const output = await hooks.tool!.roundtable.execute(
      { query: "Should we ship?" },
      { abort: controller.signal, sessionID: "parent" } as any,
    );
    expect(output).toContain("V1 synthesized decision.");
    expect(calls.filter((c) => c.method === "create")).toHaveLength(4);
    expect(calls.filter((c) => c.method === "delete")).toHaveLength(4);
    expect(calls.filter((c) => c.method === "prompt")[0].input).toMatchObject({
      body: {
        agent: "roundtable-skeptic",
        parts: [{ type: "text", text: expect.any(String) }],
      },
    });
  });

  test("V1 server disables all research tools and wires shell/write flags", async () => {
    const { client } = makeV1Client();
    const disabled = (await plugin.server(
      { client, directory: "/repo" } as unknown as PluginInput,
      {
        enableDebaterTools: false,
        enableCriticTools: false,
        enableChorusTools: false,
      },
    )) as unknown as Record<string, any>;
    expect(disabled.agent["roundtable-skeptic"].tools).toMatchObject({
      read: false,
      glob: false,
      grep: false,
      webfetch: false,
      websearch: false,
      task: false,
      bash: false,
      write: false,
      edit: false,
    });

    const noShell = (await plugin.server(
      { client, directory: "/repo" } as unknown as PluginInput,
      { enableBash: false, enableWrite: true, enableEdit: true },
    )) as unknown as Record<string, any>;
    expect(noShell.agent["roundtable-skeptic"].tools).toMatchObject({
      bash: false,
      write: true,
      edit: true,
    });
  });
});
