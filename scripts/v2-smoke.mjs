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

fs.mkdirSync(pluginDist, { recursive: true });
fs.mkdirSync(home, { recursive: true });
fs.copyFileSync(distFile, path.join(pluginDist, "index.js"));
fs.copyFileSync(
  path.join(repoRoot, "package.json"),
  path.join(pluginDir, "package.json"),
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
      plugins: [{ package: "./plugin", options: {} }],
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

const logs = [];
const child = spawn(
  v2Bin,
  ["serve", "--hostname", "127.0.0.1", "--port", "0"],
  {
    cwd: project,
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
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
    if (child.exitCode !== null) break;
    await sleep(100);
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
  let agents = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    agents = await getAgents();
    if (expected.every((id) => agents.some((agent) => agent.id === id))) break;
    if (child.exitCode !== null) break;
    await sleep(200);
  }
  const ids = agents.map((agent) => agent.id);
  const missing = expected.filter((id) => !ids.includes(id));
  if (missing.length > 0) {
    throw new Error(`Missing agents: ${missing.join(", ")}\nGot: ${ids.join(", ")}`);
  }

  const skeptic = agents.find((agent) => agent.id === "roundtable-skeptic");
  if (skeptic?.mode !== "subagent") {
    throw new Error(`roundtable-skeptic mode is ${skeptic?.mode}`);
  }
  if (!String(skeptic?.system ?? "").includes("`subagent`")) {
    throw new Error("V2 system prompt was not adapted for the subagent tool");
  }
  const hasRule = (action, effect) =>
    (skeptic?.permissions ?? []).some(
      (rule) => rule.action === action && rule.resource === "*" && rule.effect === effect,
    );
  if (!hasRule("shell", "allow") || !hasRule("subagent", "allow") || !hasRule("external_directory", "allow")) {
    throw new Error("Default V2 research/shell permissions missing");
  }
  if (hasRule("edit", "allow")) {
    throw new Error("edit should be opt-in by default");
  }
  const shellRules = skeptic.permissions.filter(
    (rule) => rule.action === "shell" && rule.resource === "*",
  );
  const lastShellRule = shellRules.at(-1);
  if (lastShellRule?.effect !== "deny") {
    throw new Error(
      `User shell permission override did not win: ${JSON.stringify(lastShellRule)}`,
    );
  }
  if (skeptic.permissions.some((rule) => rule.action === "*" && rule.effect === "allow")) {
    throw new Error("V2 base policy was not stripped");
  }
  console.log(`V2 smoke passed: ${ids.length} agents loaded (${ids.join(", ")})`);
} finally {
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(3000),
  ]);
  fs.rmSync(root, { recursive: true, force: true });
}
