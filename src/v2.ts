// opencode-roundtable — OpenCode 2.x plugin entry point
//
// Exports `setup(ctx)` registering the roundtable/chorus tools and their
// subagents through the V2 plugin context transforms.

import type { Plugin } from "@opencode/plugin";
import { loadConfig } from "./types.js";
import { handleRoundtable } from "./roundtable.js";
import { loadChorusConfig } from "./chorus/types.js";
import { handleChorus } from "./chorus/chorus.js";
import { createV2SessionClient } from "./v2-adapter.js";
import { buildAgentDefinitions } from "./agents.js";
import { mergePermissions, researchPermissions } from "./permissions.js";
import { toV2SystemPrompt } from "./prompts.js";
import type { SessionClient } from "./session-client.js";
import {
  roundtableDescription,
  chorusDescription,
  roundtableInputSchema,
  chorusInputSchema,
} from "./tool-definitions.js";

type PluginContext = Plugin.Context;

interface ToolArgs {
  query: string;
  maxRounds?: number | null;
  hideLimit?: boolean | null;
  debug?: boolean | null;
}

function validMaxRounds(maxRounds: number | null | undefined): boolean {
  return (
    maxRounds === undefined ||
    maxRounds === null ||
    (Number.isInteger(maxRounds) && maxRounds >= 1)
  );
}

function timeoutFallback<T>(
  start: (signal: AbortSignal) => Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const controller = new AbortController();
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (value: T | undefined, cancel = false) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (cancel) controller.abort();
      resolve(value);
    };
    let promise: Promise<T>;
    try {
      promise = start(controller.signal);
    } catch {
      finish(undefined);
      return;
    }
    promise.then(
      (value) => finish(value),
      () => finish(undefined),
    );
    if (signal?.aborted) {
      finish(undefined, true);
      return;
    }
    if (signal) {
      onAbort = () => finish(undefined, true);
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => finish(undefined, true), ms);
  });
}

export function updateBackgroundCounts(
  backgroundCounts: Map<string, number>,
  event: { sessionID: string; background: readonly { sessionID: string }[] },
): void {
  const owned = event.background.filter((item) => item.sessionID === event.sessionID);
  if (owned.length > 0) {
    backgroundCounts.set(event.sessionID, owned.length);
  } else {
    backgroundCounts.delete(event.sessionID);
  }
}

export async function setup(ctx: PluginContext): Promise<void> {
  const config = loadConfig(ctx.options);
  const chorusConfig = loadChorusConfig(ctx.options);

  const debaterPermissions = researchPermissions({
    enabled: config.enableDebaterTools,
    enableBash: config.enableBash,
    enableWrite: config.enableWrite,
    enableEdit: config.enableEdit,
  });
  const criticPermissions = researchPermissions({
    enabled: config.enableCriticTools,
    enableBash: config.enableBash,
    enableWrite: config.enableWrite,
    enableEdit: config.enableEdit,
  });
  const chorusPermissions = researchPermissions({
    enabled: chorusConfig.enableChorusTools,
    enableBash: chorusConfig.enableBash,
    enableWrite: chorusConfig.enableWrite,
    enableEdit: chorusConfig.enableEdit,
  });

  const backgroundCounts = new Map<string, number>();
  const backgroundWaiters = new Map<string, Set<() => void>>();
  const notifyBackgroundChange = (sessionID: string) => {
    const waiters = backgroundWaiters.get(sessionID);
    if (!waiters) return;
    backgroundWaiters.delete(sessionID);
    for (const notify of [...waiters]) notify();
  };
  try {
    await ctx.session.hook("experimental.idle", (event) => {
      updateBackgroundCounts(backgroundCounts, event);
      notifyBackgroundChange(event.sessionID);
    });
  } catch {
    /* hook unavailable */
  }
  const backgroundTracker = {
    hasPending: (sessionID: string) => (backgroundCounts.get(sessionID) ?? 0) > 0,
    waitForChange: (sessionID: string, timeoutMs: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          const waiters = backgroundWaiters.get(sessionID);
          if (waiters) {
            waiters.delete(finish);
            if (waiters.size === 0) backgroundWaiters.delete(sessionID);
          }
          resolve();
        };
        if (signal?.aborted) {
          finish();
          return;
        }
        timer = setTimeout(finish, timeoutMs);
        if (signal) {
          onAbort = finish;
          signal.addEventListener("abort", onAbort, { once: true });
        }
        let waiters = backgroundWaiters.get(sessionID);
        if (!waiters) {
          waiters = new Set();
          backgroundWaiters.set(sessionID, waiters);
        }
        waiters.add(finish);
      }),
    clear: (sessionID: string) => {
      backgroundCounts.delete(sessionID);
      notifyBackgroundChange(sessionID);
    },
  };

  const clientFor = async (
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<SessionClient> => {
    let directory: string = ctx.location.directory;
    if (!signal?.aborted) {
      try {
        const parent = await timeoutFallback(
          (requestSignal) =>
            ctx.session.get({ sessionID }, { signal: requestSignal }),
          1_000,
          signal,
        );
        if (parent) directory = parent.location.directory;
      } catch {
        /* fall back to plugin location */
      }
    }
    return createV2SessionClient(ctx, { directory, background: backgroundTracker });
  };

  await ctx.tool.transform((editor) => {
    editor.add({
      name: "roundtable",
      description: roundtableDescription(),
      input: roundtableInputSchema(config),
      execute: async (input, context) => {
        const args = input as ToolArgs;
        if (!validMaxRounds(args.maxRounds)) {
          return { content: "Invalid maxRounds: must be a positive integer or null." };
        }
        if (context.signal.aborted) {
          return { content: "## Debate Aborted\n\nThe debate was aborted before it started." };
        }
        const client = await clientFor(context.sessionID, context.signal);
        if (context.signal.aborted) {
          return { content: "## Debate Aborted\n\nThe debate was aborted before it started." };
        }
        const result = await handleRoundtable(
          client,
          config,
          {
            query: args.query,
            maxRounds: args.maxRounds,
            hideLimit: args.hideLimit ?? undefined,
            debug: args.debug ?? undefined,
          },
          context.signal,
        );
        return { content: result };
      },
    });
    editor.add({
      name: "chorus",
      description: chorusDescription(),
      input: chorusInputSchema(chorusConfig),
      execute: async (input, context) => {
        const args = input as ToolArgs;
        if (!validMaxRounds(args.maxRounds)) {
          return { content: "Invalid maxRounds: must be a positive integer or null." };
        }
        if (context.signal.aborted) {
          return { content: "## Brainstorm Aborted\n\nThe brainstorming session was aborted before it started." };
        }
        const client = await clientFor(context.sessionID, context.signal);
        if (context.signal.aborted) {
          return { content: "## Brainstorm Aborted\n\nThe brainstorming session was aborted before it started." };
        }
        const result = await handleChorus(
          client,
          chorusConfig,
          {
            query: args.query,
            maxRounds: args.maxRounds,
            hideLimit: args.hideLimit ?? undefined,
            debug: args.debug ?? undefined,
          },
          context.signal,
        );
        return { content: result };
      },
    });
  });

  await ctx.agent.transform((editor) => {
    for (const def of buildAgentDefinitions()) {
      const existing = editor.get(def.name);
      const permissions =
        def.kind === "debater"
          ? debaterPermissions
          : def.kind === "critic"
            ? criticPermissions
            : chorusPermissions;
      editor.update(def.name, (agent) => {
        if (!existing) agent.mode = "subagent";
        agent.description = existing?.description ?? def.description;
        agent.system = existing?.system ?? toV2SystemPrompt(def.system);
        agent.permissions = mergePermissions(permissions, existing?.permissions);
      });
    }
  });
}
