# opencode-roundtable

**Multi-agent debate AND brainstorming plugin for OpenCode 1.x and 2.x.**

Two tools, one battle-tested engine:

- **`roundtable`** — adversarial multi-perspective debate. Three debaters (Skeptic, Pragmatist, Architect) cross-examine each other across rounds; a Critic scores consensus and synthesizes a council report with dissents.
- **`chorus`** — constructive multi-model brainstorming. Three creative lenses (Visionary, Experiencer, Integrator) BUILD on each other's ideas; a Curator dedupes, groups themes, spots gems, and detects when idea generation plateaus. Turns a vague vision into a harvest of concrete feature options.

## What is it?

When you ask a hard architectural question, you usually want **multiple perspectives** and **a real discussion** — not a single model's confident-sounding answer. OpenCode's stock agents each call one model once. This plugin runs a proper debate:

- Round 1: each debater states their position independently
- Round 2+: each debater sees the others' positions, attacks the weakest point in each, revises their own
- After every round, the Critic scores consensus + quality, writes a running brief, decides whether to stop
- When the debate stops, the Critic synthesizes the final report with explicit dissents

The result is a council decision that **says plainly where it disagrees with itself** — not a flattened consensus.

## Installation

The plugin is published at https://www.npmjs.com/package/opencode-roundtable and
supports both OpenCode 1.x and OpenCode 2.x from one package.

### OpenCode 2.x

Add the package to the `plugins` array in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    "opencode-roundtable"                  // zero-config
    // OR with options:
    // { "package": "opencode-roundtable", "options": { "mode": "light" } }
  ]
}
```

### OpenCode 1.x

Add the package to the `plugin` array in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugin": [
    "opencode-roundtable"                  // zero-config
    // OR with options:
    // ["opencode-roundtable", { "mode": "light" }]
  ]
}
```

OpenCode 1.x needs to be 1.18.29 or newer for the shared object entrypoint; use
an older plugin release on older 1.x versions.

Then assign models per agent in OpenChamber settings (or let them inherit your session default). In OpenCode 2.x, set `agents.<id>.model` in `opencode.jsonc`.

## Usage

The `roundtable` **tool** is the single entry point (the standalone `roundtable`
primary agent was removed in v0.1.9 — the tool is invoked by the orchestrator
agent of your orchestration plugin, or by any agent with the tool granted).

```javascript
await tool.roundtable({
  query: "Should we replace Docker Compose with Kubernetes?",
  maxRounds: 5,        // optional; null = unbounded (hidden safety cap)
  hideLimit: true,     // optional — hide the round limit from agents
  debug: false,        // optional
});
```

## Chorus — creative brainstorming

Use `chorus` when you have a vague seed ("a custom assistant UI... I don't know what else") and want the feature space EXPANDED, not decided. It is the constructive counterpart to the debate tool: no opposing roles, no consensus — ideas build on ideas until genuinely new ones stop appearing.

```javascript
await tool.chorus({
  query: "A personal assistant app: what features beyond chat/voice/memory?",
  maxRounds: 4,        // optional; null = unbounded (hidden safety cap)
  hideLimit: true,     // optional — hide the round limit from participants
});
```

### Participants

| Agent | Role |
|-------|------|
| `chorus-visionary` | Dreams what it could BECOME — moonshots, what-if directions, 2-3 year horizons |
| `chorus-experiencer` | Lives in the user's daily moments — ideas as felt experience |
| `chorus-integrator` | Knows what today's stack enables — buildable directions with effort tags (now/soon/later) |
| `chorus-curator` | Chair — dedupes, groups themes, spots gems, detects plateau, writes the harvest |

### How it stops

Not by consensus — by **plateau**: the curator counts genuinely-new ideas per round, and the machine stops when fewer than `minNewIdeas` (default 2) appear. Also: max rounds, hidden safety cap, quorum, context guard, or user abort.

### Output — Idea Harvest

Themes (grouped, with who proposed + who built on each), Top Gems (clustered across lenses), Buildable-now vs Moonshot, Open Questions, and the Curator's recommendation. A menu for YOU to choose from — not a verdict.

## Configuration

All configuration is optional. Without arguments, the plugin uses sensible defaults inherited from the `standard` mode.

Pass options as the second tuple element in the OpenCode 1.x plugin array, or as
`options` on the OpenCode 2.x plugin object:

```jsonc
// OpenCode 1.x
"plugin": [
  ["opencode-roundtable", {
    "mode": "heavy",
    "maxRounds": 7,
    "consensusThreshold": 0.90
  }]
]

// OpenCode 2.x
"plugins": [
  {
    "package": "opencode-roundtable",
    "options": {
      "mode": "heavy",
      "maxRounds": 7,
      "consensusThreshold": 0.90
    }
  }
]
```

User-explicit values override mode-preset values, which override defaults.

### Operating modes

| Mode | maxRounds | consensus | quality | timeout | retries | use when |
|------|-----------|-----------|---------|---------|---------|----------|
| `light` | 3 | 0.75 | 0.70 | 60s | 1 | quick gut-check, cheap |
| `standard` (default) | 5 | 0.85 | 0.80 | 120s | 2 | most questions |
| `heavy` | 7 | 0.90 | 0.85 | 180s | 3 | architectural decisions |
| `free` | hidden (null) | 0.85 | 0.80 | 120s | 2 | debate runs as long as it needs — no announced limit |

### All parameters

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `mode` | `"light" \| "standard" \| "heavy" \| "free"` | `"standard"` | Operating mode preset |
| `maxRounds` | number \| null | 5 / 3 / 7 / null | Machine-side round cap. `null` = unbounded (hidden safety cap 12). Never rendered into prompts when hidden. |
| `hideRoundLimit` | boolean | `false` | Hide the round limit from ALL agents (anti-deadline-pacing). The machine still enforces `maxRounds`. |
| `consensusThreshold` | number 0–1 | 0.85 / 0.75 / 0.90 | STOP when consensus ≥ threshold |
| `qualityThreshold` | number 0–1 | 0.80 / 0.70 / 0.85 | STOP when quality ≥ threshold AND consensus not improving |
| `minImprovementDelta` | number 0–1 | 0.05 | Required consensus delta to avoid "quality sufficient" STOP |
| `stalenessFloor` | number 0–1 | 0.02 | Consensus delta below this counts as "no progress" |
| `stalenessRounds` | number | 2 | Consecutive no-progress rounds → STOP |
| `divergenceThreshold` | number 0–1 | 0.10 | Consensus drop ≥ threshold → STOP (positions diverging) |
| `perAgentTimeout` | number (ms) | 120000 / 60000 / 180000 | Per-agent (debater or critic) timeout |
| `debaterMaxWords` | number | 500 / 350 / 700 | Max words per debater response |
| `debaterMinTokens` | number | 50 | Min token count for valid debater response (else retry) |
| `criticModel` | string \| null | `null` | Override critic's model (else inherits session default) |
| `debaterModel` | string \| null | `null` | Override debaters' model (else inherits session default) |
| `debaterRetries` | number | 2 / 1 / 3 | Retry count for failed debater invocations |
| `criticRetries` | number | 1 / 0 / 2 | Retry count for failed critic invocations |
| `enableDebaterTools` | boolean | `true` | Give debaters research tools (read/glob/grep/webfetch/websearch/task or subagent) |
| `enableCriticTools` | boolean | `true` | Give critic research tools (same) |
| `enableChorusTools` | boolean | `true` | Give Chorus agents research tools (same) |
| `enableBash` | boolean | `true` | Allow shell commands via bash/shell in addition to research tools |
| `enableWrite` | boolean | `false` | Allow writing files via write/edit |
| `enableEdit` | boolean | `false` | Allow editing files |
| `debug` | boolean | false | Include per-round scores + full state JSON in output |

### Per-call overrides (tool args)

When calling the `roundtable` tool, you can override these parameters at runtime:

```javascript
roundtable({
  query: "...",        // required
  maxRounds: 7,        // overrides config.maxRounds for this call
  hideLimit: true,     // overrides config.hideRoundLimit for this call
  debug: true,         // overrides config.debug for this call
});
```

All other parameters inherit from plugin config.

## The roundtable agents

| Agent | Mode | Role | Default model |
|-------|------|------|---------------|
| `roundtable-skeptic` | subagent | **Adversarial critic** — finds logic holes, unstated assumptions, worst-case | inherits |
| `roundtable-pragmatist` | subagent | **Ship-now stance** — flags over-engineering, defends the boring choice | inherits |
| `roundtable-architect` | subagent | **Long-term shape** — checks coupling, blast radius, 3-year horizons | inherits |
| `roundtable-critic` | subagent | **Judge + synthesizer** — scores consensus, decides continue/stop, writes final report | inherits |

Each subagent has a detailed system prompt in the agent config explaining their epistemic position, what state they represent, and behavioral rules. Models are assignable per agent via OpenChamber settings.

The `chorus` brainstorming tool adds four more agents: `chorus-visionary`, `chorus-experiencer`, `chorus-integrator` (creative lenses) and `chorus-curator` (chair + harvest writer). Same research-tool surface, assign models the same way.

### Tool access (research-by-default)

By default, all three debaters and the critic get research tools plus shell access:

| Tool | Purpose | Default |
|------|---------|:-------:|
| `read` | read project files (verify claims against actual code) | allowed |
| `glob` | find files by pattern | allowed |
| `grep` | search code text | allowed |
| `webfetch` | fetch any URL (external docs, pricing pages, prior incidents) | allowed |
| `websearch` | run web search (no-op if not installed) | allowed |
| `task` / `subagent` | delegate to other installed subagents for deeper research | allowed |
| `bash` / `shell` | run shell commands for verification | allowed via `enableBash` |
| `write` | write files | opt-in via `enableWrite` |
| `edit` | edit files | opt-in via `enableEdit` |
| `external_directory` | read outside the project directory | allowed |

In OpenCode 2.x, the same policy is expressed as ordered `permissions` rules on
the generated agents: `read`, `glob`, `grep`, `webfetch`, `websearch`, `subagent`,
`external_directory`, and `shell` (when `enableBash` is true) are allowed; `edit` is
allowed when `enableWrite` or `enableEdit` is true. In OpenCode 2.x, write/edit/patch
share that single `edit` action, so either flag enables all three; in OpenCode 1.x
the flags remain separate. `.env` reads still ask.
The same `enableDebaterTools`, `enableCriticTools`, and `enableChorusTools` options
deny all research actions for the relevant agents when set to `false`.
User-configured per-agent permissions are preserved, with the V2 base policy stripped
so it cannot re-enable denied actions, and are appended after the plugin's rules.

**The permission-prompt tradeoff:** shell access is enabled by default because agents
need it to verify claims, run tests, and inspect repository state. `write` and `edit`
remain opt-in via `enableWrite` / `enableEdit` so debates do not modify files unless
you ask for it. In OpenCode 2.x, the explicit allow rules avoid permission prompts
for the fire-and-forget debate UX; in OpenCode 1.x, shell access remains subject to
your session permission policy. Upgrading from 0.3.x: `enableBash` existed but was
ignored there, so V1 agents previously had `bash` disabled; it is now honored and
defaults to `true` — set `enableBash: false` to restore read-only behavior.

System prompts explicitly tell each agent to use these tools early ("a skeptical position backed by file paths and citations is unanswerable"). Disable per agent by setting `enableDebaterTools: false`, `enableCriticTools: false`, or `enableChorusTools: false` in plugin options.

## How a debate runs

```
Round 1: parallel initial positions (independent)
  ↓
Critic scores consensus + quality + writes running brief
  ↓
STOP if any:
  - consensus ≥ threshold
  - quality ≥ threshold AND consensus not improving (≥0.05 delta needed)
  - consensus dropped ≥ threshold (positions diverging)
  - 2+ rounds of no progress
  - max rounds hit
  - <2 debaters active (failed)
  ↓
CONTINUE otherwise → Round 2: each debater sees others' positions + brief
  ↓
Critic scores again → loop until STOP
  ↓
Critic synthesizes final report (5 sections)
```

## Output format

```
[roundtable] Running multi-agent debate on: "<query>"
[roundtable] Complete — N round(s) in Xs

## Council Decision
(The agreed recommendation. If no consensus, say so plainly.)

## Dissent
(Where disagreement persisted, who held out, and why. Honest disagreement
 is the product — do not flatten it.)

## Debate Summary
- Rounds run: N
- Stop reason: <reason>
- Final consensus: <0.0–1.0>
- Final quality: <0.0–1.0>

## Open Questions
(What the debate did NOT resolve.)

## Models Used
| Role | Model |
|------|-------|
| Skeptic | <model> |
| Pragmatist | <model> |
| Architect | <model> |
| Critic | <model> |

---
*Debate ran N round(s) in Xs.*
```

## Stop reasons decoded

The "Stop reason" in Debate Summary can be any of:

| Reason | Means |
|--------|-------|
| `consensus_reached` | consensus ≥ threshold |
| `quality_sufficient` | quality ≥ threshold AND consensus not improving |
| `diverging` | consensus dropped by ≥ divergenceThreshold |
| `no_improvement` | 2+ rounds of negligible delta |
| `max_rounds` | hit maxRounds (or the hidden safety cap for unbounded debates) |
| `insufficient_participants` | <2 debaters active (failed/retry-exhausted) |
| `context_pressure` | a debate session exceeded the 60K-token per-session context estimate |
| `aborted_by_user` | the invoking session was cancelled — all debate sessions aborted + cleaned up |

## Failure handling

| What can fail | What happens |
|---------------|---------------|
| Debater returns < 50 tokens | Retry once with explicit reminder |
| Debater API error/timeout | Retry up to `debaterRetries`, then mark failed |
| All 3 debaters fail | STOP — `< 2 active` triggers |
| Critic returns unparseable JSON | Retry once with format reminder |
| Critic API error/timeout/empty response | Logged to console with the exact reason, heuristic fallback (keyword overlap + round count), marked "⚠️ (heuristic fallback)" in the report |

## Debug mode

Pass `debug: true` to the tool (or set `debug: true` in plugin config) to see:

- Per-round scores (consensus + quality + decision + reasonIfStop)
- Each debater's token count and short preview
- Full debate state JSON at the end

Useful for tuning thresholds and understanding why a debate stopped early.

## Architecture

```
src/
├── index.ts             # dual entry: default exports { id, server, setup }
├── v1.ts                # OpenCode 1.x server hooks: tools, agents, config
├── v2.ts                # OpenCode 2.x setup: tool + agent transforms
├── v1-adapter.ts        # @opencode-ai/sdk → SessionClient
├── v2-adapter.ts        # OpenCode 2.x ctx.session → SessionClient
├── session-client.ts    # shared session contract, errors, safe delete
├── agents.ts            # shared agent definitions (roles + system prompts)
├── permissions.ts       # OpenCode 2.x ordered permission rules
├── tool-definitions.ts  # shared tool descriptions + V2 JSON Schema inputs
├── types.ts             # shared types, debate state, config, stopping conditions
├── prompts.ts           # roundtable system prompts + round/synthesis instructions
├── round.ts             # spawn debaters via SessionClient, retry on failure
├── critic.ts            # JSON scoring + heuristic fallback + final synthesis
├── loop.ts              # debate state machine
├── roundtable.ts        # tool handler + result formatting
└── chorus/              # Chorus brainstorming engine, types, prompts
```

One default export supports both plugin APIs. OpenCode 1.x calls `server(input, options)` and receives the hooks object with `{ tool, agent, config }`; the `config` hook merges the subagents and each agent's full system prompt is set as its `prompt`. OpenCode 2.x calls `setup(ctx)`, registers tools via `ctx.tool.transform` and subagents via `ctx.agent.transform`, and sets each agent's `system` prompt and merged `permissions`. The V2 adapter creates each debate session at the invoking session's location, binds the agent at creation, correlates the prompt inbox item strictly, checks terminal execution outcomes, and extracts multi-step assistant text. The engine itself is shared: both entries adapt their session API to the same typed `SessionClient`, and runtime spawning only sends round-specific user messages.

State is **in-memory only** — no disk persistence. Debates are scoped to the calling session's location. Each debate uses a **persistent session pool** (one session per debater + critic, reused across rounds so participants remember their own arguments); all sessions are deleted in a `finally` block when the debate ends, is cancelled, or throws.

## Abort handling

If you cancel the session that invoked the roundtable tool, the runtime fires
the tool's `AbortSignal`. The plugin listens for it and immediately:

1. Calls `session.abort()` / `session.interrupt()` on every pool session (kills in-flight generations — no token burn)
2. Stops the loop — no critic scoring, no next round, no synthesis
3. Deletes all sessions in the `finally` block

Debater/critic retries are abort-aware (never re-prompt after an abort). Timeouts
interrupt the V2 session before any retry so a second prompt cannot queue behind a
live one. If the debate ends early this way, the tool returns a short
`## Debate Aborted` note. Session cleanup retries 3× with backoff and logs failures,
so broken leftover sessions don't linger.

## Hidden round limit (anti-deadline-pacing)

When `hideRoundLimit: true` (or `maxRounds: null`), the debaters and critic are
**never told** the round horizon ("Round X of Y" is dropped from prompts and the
critic's max-round trigger is removed). LLMs pace their scoring against an
announced schedule; hiding it makes the debate length emerge from content. The
machine still enforces the cap deterministically.

## Persistent sessions

Each debate creates ONE session per debater + one for the critic, reused across
all rounds. Debaters retain their own full argumentation history (no re-injection,
no spawn/delete churn); the critic's session accumulates every scoring round, so
the final synthesis runs without re-injecting the full transcript. All sessions
are deleted when the debate finishes, is aborted, or throws.

## Development

```bash
git clone https://github.com/Darthph0enix7/opencode-roundtable.git
cd opencode-roundtable
bun install
bun run build         # → dist/index.js (single file)
bun run typecheck
bun test               # config, engine, V1/V2 adapters, dual entry
OPENCODE_V2_BIN=/path/to/opencode-v2 node scripts/v2-smoke.mjs

# Versioning + publishing:
npm version patch
npm publish --access public
```

## License

MIT.
