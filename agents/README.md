# agents/

> **Status: partly carried over.** [ADR-014](../docs/adr/014-host-harness-strategy.md) moves Saor to a layer on a host harness. The pure logic here (scope enforcement, audit event building, identity, branch state, the memory and resolver handlers) carries over; the SDK wiring, the storage bridge, the sidecar and the transcript code stay with the parked standalone application. The [host-layer port map](../docs/architecture/host-layer-port-map.md) lists each module. The text below describes the package as built for the standalone application.

This is the TypeScript agent layer — a standalone Node.js package separate from `src/` (the Svelte frontend). It does **not** run in the browser. It runs in its own process space via Tauri's sidecar mechanism, which bundles and manages external processes alongside the Tauri app.

The separation from `src/` is required by the Claude Agent SDK's architecture: the SDK works by spawning Claude CLI subprocesses and communicating over stdio. That process-management model cannot run inside a browser context, so the agent layer must be a standalone Node.js package that Tauri launches as a sidecar.

This package contains:
- **`src/definitions/`** — Agent identity definitions (system prompts, tool allowlists, scope, standards references) for each SDLC agent role
- **`src/identity/`** — TypeScript types for the `AgentIdentity` schema and a factory for constructing agent instances
- **`src/hooks/`** — Lifecycle hooks: scope enforcement (PreToolUse, blocks out-of-scope actions) and audit logging (PostToolUse, records every action)
- **`src/mcp/`** — In-process MCP server definitions: memory access tools and the reference resolver (dereferences `file://`, `standards://`, `memory://`, `audit://` URIs)

- **`src/sandbox/`** — OS-sandbox configuration for the `Bash` tool: confines an agent's shell commands to its file scope and away from protected paths. The scope hook cannot path-check a shell command, so the operating system does; see [ADR-010](../docs/adr/010-bash-and-read-confinement.md)
- **`src/git/`** — Reads a repository's checked-out branch and branch list from its files, for branch-scope enforcement: the scope hook blocks writes on an out-of-scope branch, and the sandbox lets Bash commit to the scoped branch without being able to switch or alter another; see [ADR-011](../docs/adr/011-branch-scope-enforcement.md)
- **`src/bridge/`** — The storage bridge: a client that exchanges line-delimited JSON with the Rust backend over this process's stdio, and the adapters that implement the memory, audit, reference, and transcript ports on top of it. This is how a launched agent reaches the Rust-owned stores; see [ADR-009](../docs/adr/009-agent-storage-bridge-transport.md)
- **`src/transcript/`** — Turns the SDK's message stream into session-transcript entries: the task, what the agent said each turn (with the ids of the tool calls it made), and the outcome. The sidecar sends them to the Rust transcript store so the UI can show a run; see [ADR-013](../docs/adr/013-session-transcript-store.md)
- **`host-layer/`** — What is installed into a project so the layer runs there: the definitions of the coordinator and the three specialists, as templates. `src/host/install.ts` fills them in and writes them, with the identity registry and the host settings, into a project (`node dist/host/install.js <project-root>`). See [host-layer/README.md](host-layer/README.md).
- **`src/host/`** — The scope check for a host harness ([ADR-014](../docs/adr/014-host-harness-strategy.md)): a standalone program a host runs from its tool hooks (`node dist/host/scope-check.js pre-tool | post-shell`). It looks the calling agent up by name in the identity registry at `.sdlc/identities.json`, denies a call outside that agent's scope using the same rules as `src/hooks/scope-enforcement.ts`, records the denial in `.sdlc/audit/`, and after a shell command detects and reports changes outside the agent's file scope. It never answers "allow", and it fails closed. The same directory holds the audit hook (`node dist/host/audit-hook.js tool-invoked | tool-completed | agent-stopped`), which records every tool call with the agent that made it; the session launcher (`node dist/host/session.js <project-root>`), which starts the host with each model call's token use recorded ([ADR-015](../docs/adr/015-token-totals-per-agent-on-a-host.md)); and `audit-report.js`, which summarizes the trail by agent.
- **`src/sidecar.ts`** / **`src/sidecar-runner.ts`** — The process entrypoint Rust launches (`node dist/sidecar.js …`) and the run logic behind it: build the Code Agent over the bridge, run it on the launch task, record its transcript, report the outcome

## Build & Test

All commands run from this directory (`agents/`).

```bash
npm install           # install dependencies
npm run build         # compile TypeScript (tsc)
npm test              # run all tests (vitest): unit suite and acceptance tier
npm run test:unit     # unit suite only
npm run test:acceptance   # acceptance tier only
npm run test:watch    # run tests in watch mode
```

The acceptance tier (`tests/acceptance/`) holds one file per GitHub issue — the executable definition of done for that issue, run against real files with no mocks. See [tests/acceptance/README.md](tests/acceptance/README.md).

### Live sandbox check

The unit suite verifies the sandbox settings Saor builds, not that the OS enforces them. To check enforcement, run a real agent session against a throwaway project (makes a few Claude API calls on the small model):

```bash
npm run build && node dist/verify-bash-sandbox.js
```

Run it from an ordinary terminal — the Claude CLI refuses to start inside another Claude Code session. Re-run it after upgrading the SDK.

### Live host check

The suite verifies the answer the scope-check program gives for a tool call it is handed, not that a host hands it every call and honors a deny. To check that, run real host sessions against a throwaway project (a few short sessions on the small model):

```bash
npm run build && node dist/verify-host-scope.js
```

Run it from an ordinary terminal, for the same reason as the sandbox check. The sessions are started in the host's `bypassPermissions` mode on purpose: the check is whether the hook's deny holds when nothing else stands in the way. They act only inside the throwaway project. `--setup-only` creates that project and stops without starting a session.

A second live check covers the four agents of the host layer (issue #85). It installs the layer into a throwaway project with the real installer, starts three sessions as the coordinator, and checks that each specialist can be called, can write inside its lane, and is refused outside it:

```bash
npm run build && node dist/verify-host-agents.js
```

A third covers the audit hook (issue #87): one session in which the coordinator hands a small job to the coder, after which the audit trail must name the agent for each call and hold token totals that equal the host's transcripts:

```bash
npm run build && node dist/verify-host-audit.js
```

A fourth runs a sample task for the handoff format and the staging directory (issue #88): the coordinator is given a small real task, the architect writes a design into the task's staging directory, the coder implements it, and the directory is cleared. How the briefs measure up against the format is reported, not enforced:

```bash
npm run build && node dist/verify-host-handoff.js
```

A fifth covers build tools (issue #98), on macOS: the tester runs one program that tries what they need — local ports, sockets, file watching, the temporary directory — and what must stay refused:

```bash
npm run build && node dist/verify-host-builds.js
```

All five need the `claude` command to be logged in (`claude auth login`).

### A task's staging directory

`node dist/host/staging.js open|list|close <project-root> <issue>` creates, lists and clears `.staging/<issue>/`, the git-ignored place for a task's working material. The format of a brief and a reply, and what staging is for, are in [`standards/process-standards/handoff-format.md`](../standards/process-standards/handoff-format.md).

### Reading the audit trail

`node dist/host/audit-report.js <project-root> [--issue <number>] [--under <path-prefix>] [--json] [--handoffs]` prints, for each agent, the tools it called, the files it read and wrote, the calls that were refused, and the tokens it used. With `--handoffs` it prints what the agents said to each other instead. It reads `.sdlc/audit/`, and the note of which days were removed from it.

`node dist/host/prune-audit.js <project-root> [--older-than <days> | --all]` removes old days of the trail, or all of it. The session launcher does the same at every start, after 30 days unless the project says otherwise. See [`host-layer/README.md`](host-layer/README.md).

## Dependencies

- **`@anthropic-ai/claude-agent-sdk`** — agent harness (spawns Claude CLI, provides hooks, MCP, subagents)
- **`zod`** v4 — schema validation. **Important**: import as `import { z } from "zod/v4"` (not `"zod"`). The SDK requires Zod v4. See `docs/verification/002-mcp-pattern-verification.md` for details.

## Key Notes

- **Stdout is a protocol channel.** In the sidecar process, stdout carries bridge requests and status lines to Rust. Never `console.log` from code that runs there — use `console.error` for diagnostics. Stray stdout lines are dropped by the Rust side, so they are lost rather than harmful.
- In-process MCP tools use `const myTool = tool(...)` — do not annotate with an explicit `SdkMcpToolDefinition` type (the generic resolves to `never`).
- SDK version verified against: `@anthropic-ai/claude-agent-sdk@0.2.58`
