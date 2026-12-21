import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const v2Bin = process.env.OPENCODE_V2_BIN;
if (!v2Bin) {
  console.error("Set OPENCODE_V2_BIN to an OpenCode V2 binary");
  process.exit(2);
}

const distFile = path.join(repoRoot, "dist", "index.js");
if (!fs.existsSync(distFile)) {
  console.error("Run `bun run build` before the smoke test");
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-roundtable-v2-smoke-"));
const home = path.join(root, "home");
const project = path.join(root, "project");
const pluginDir = path.join(project, "plugin");
const pluginDist = path.join(pluginDir, "dist");
const probeDir = path.join(project, "probe");
const probeDist = path.join(probeDir, "dist");
const toolsFile = path.join(root, "tools.json");

fs.mkdirSync(pluginDist, { recursive: true });
fs.mkdirSync(probeDist, { recursive: true });
fs.mkdirSync(home, { recursive: true });
fs.copyFileSync(distFile, path.join(pluginDist, "index.js"));
fs.copyFileSync(
  path.join(repoRoot, "package.json"),
  path.join(pluginDir, "package.json"),
);
fs.writeFileSync(
  path.join(probeDir, "package.json"),
  JSON.stringify(
    {
      name: "v2-smoke-probe",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./dist/index.js" },
    },
    null,
    2,
  ),
);
fs.writeFileSync(
  path.join(probeDist, "index.js"),
  `import fs from "node:fs";
export default {
  id: "v2-smoke-probe",
  async setup(ctx) {
    const tools = await ctx.tool.list();
    fs.writeFileSync(${JSON.stringify(toolsFile)}, JSON.stringify(tools.map((tool) => tool.name ?? tool.id)));
  },
};
`,
);
fs.writeFileSync(
  path.join(project, "package.json"),
  JSON.stringify({ name: "v2-smoke", private: true, type: "module" }, null, 2),
);
fs.writeFileSync(
  path.join(project, "opencode.jsonc"),
  JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      plugins: [
        { package: "./plugin", options: {} },
        { package: "./probe", options: {} },
      ],
      agents: {
        "roundtable-skeptic": {
          permissions: [
            { action: "shell", resource: "*", effect: "deny" },
          ],
        },
      },
    },
    null,
    2,
  ),
);

const childEnv = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
};
for (const key of Object.keys(childEnv)) {
  if (key.startsWith("OPENCODE")) delete childEnv[key];
}

const logs = [];
let spawnError;
const child = spawn(
  v2Bin,
  ["serve", "--hostname", "127.0.0.1", "--port", "0"],
  {
    cwd: project,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
child.on("error", (error) => {
  spawnError = error;
});
child.stdout.on("data", (chunk) => logs.push(String(chunk)));
child.stderr.on("data", (chunk) => logs.push(String(chunk)));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  let serverUrl;
  let password;
  for (let attempt = 0; attempt < 100; attempt++) {
    const text = logs.join("");
    serverUrl ??= text.match(/server listening on (http:\/\/[^\s]+)/)?.[1];
    password ??= text.match(/^server password (\S+)/m)?.[1];
    if (serverUrl && password) break;
    if (spawnError || child.exitCode !== null) break;
    await sleep(100);
  }
  if (spawnError) {
    throw new Error(`Failed to start V2 server: ${spawnError.message}`);
  }
  if (!serverUrl || !password) {
    throw new Error(`V2 server did not start.\n${logs.join("")}`);
  }

  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const getAgents = async () => {
    const response = await fetch(`${serverUrl}/api/agent`, {
      headers: { Authorization: auth },
    });
    if (!response.ok) {
      throw new Error(`GET /api/agent returned ${response.status}`);
    }
    const body = await response.json();
    return body.data ?? [];
  };

  const expected = [
    "roundtable-skeptic",
    "roundtable-pragmatist",
    "roundtable-architect",
    "roundtable-critic",
    "chorus-visionary",
    "chorus-experiencer",
    "chorus-integrator",
    "chorus-curator",
  ];
  const validateAgents = (agents) => {
    const ids = agents.map((agent) => agent.id);
    const missing = expected.filter((id) => !ids.includes(id));
    if (missing.length > 0) {
      return `Missing agents: ${missing.join(", ")}\nGot: ${ids.join(", ")}`;
    }
    const skeptic = agents.find((agent) => agent.id === "roundtable-skeptic");
    if (skeptic?.mode !== "subagent") {
      return `roundtable-skeptic mode is ${skeptic?.mode}`;
    }
    if (!String(skeptic?.system ?? "").includes("`subagent`")) {
      return "V2 system prompt was not adapted for the subagent tool";
    }
    const hasRule = (action, effect) =>
      (skeptic?.permissions ?? []).some(
        (rule) => rule.action === action && rule.resource === "*" && rule.effect === effect,
      );
    if (!hasRule("shell", "allow") || !hasRule("subagent", "allow") || !hasRule("external_directory", "allow")) {
      return "Default V2 research/shell permissions missing";
    }
    if (hasRule("edit", "allow")) {
      return "edit should be opt-in by default";
    }
    const shellRules = skeptic.permissions.filter(
      (rule) => rule.action === "shell" && rule.resource === "*",
    );
    const lastShellRule = shellRules.at(-1);
    if (lastShellRule?.effect !== "deny") {
      return `User shell permission override did not win: ${JSON.stringify(lastShellRule)}`;
    }
    if (skeptic.permissions.some((rule) => rule.action === "*" && rule.effect === "allow")) {
      return "V2 base policy was not stripped";
    }
    return null;
  };

  let agents = [];
  let lastValidation = "No agents reported";
  let lastFetchError;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      agents = await getAgents();
      lastFetchError = undefined;
      const validation = validateAgents(agents);
      if (validation === null) break;
      lastValidation = validation;
    } catch (error) {
      lastFetchError = error;
    }
    if (spawnError || child.exitCode !== null) break;
    await sleep(200);
  }
  if (spawnError) {
    throw new Error(`V2 server failed: ${spawnError.message}`);
  }
  if (lastFetchError) {
    throw new Error(`Failed to read V2 agents: ${lastFetchError.message}\n${logs.join("")}`);
  }
  const validation = validateAgents(agents);
  if (validation !== null) {
    throw new Error(validation || lastValidation);
  }
  const ids = agents.map((agent) => agent.id);

  let tools;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (fs.existsSync(toolsFile)) {
      try {
        tools = JSON.parse(fs.readFileSync(toolsFile, "utf8"));
        break;
      } catch {
        /* wait for a complete write */
      }
    }
    if (spawnError || child.exitCode !== null) break;
    await sleep(100);
  }
  if (!tools) {
    throw new Error(`Probe did not report tools.\n${logs.join("")}`);
  }
  for (const name of ["roundtable", "chorus"]) {
    if (!tools.includes(name)) {
      throw new Error(`Missing tool ${name}; got ${tools.join(", ")}`);
    }
  }

  console.log(`V2 smoke passed: ${ids.length} agents and tools [${tools.join(", ")}] loaded`);
} finally {
  try {
    if (child.pid && child.exitCode === null && child.signalCode === null && !spawnError) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const stopped = await Promise.race([
        exited.then(() => true),
        sleep(3000).then(() => false),
      ]);
      if (!stopped && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await Promise.race([exited, sleep(1000)]);
      }
    }
  } catch {
    /* best-effort */
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* best-effort */
    }
  }
}
