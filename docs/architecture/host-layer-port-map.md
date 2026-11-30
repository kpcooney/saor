# Host-Layer Port Map

What carries over from the standalone application to the host layer that [ADR-014](../adr/014-host-harness-strategy.md) decides on, and what the host (Claude Code) provides in place of the mechanisms the earlier ADRs chose. Written for issue #84; the other issues in the "Host-layer test (ADR-014)" milestone build on it.

**How this was produced.** The code findings come from reading `agents/src/` and `src-tauri/src/` at the `harness-v0` tag. The host findings come from the Claude Code documentation as read on 2026-11-29; several pages were only partly readable, so a host claim here is *documented*, not *observed*. When this map was written nothing had been run on the host; Section 4 now records what the first live check observed and what is still unconfirmed.

## 1. Summary

- **The enforcement and audit logic carries over.** Each module is already split into a pure core and a thin Agent SDK adapter. The cores are reused as they are; the adapters are replaced by host command hooks.
- **The stores do not carry over.** Memory, audit and reference resolution are implemented in Rust behind the storage bridge. `agents/` holds only their interfaces. The host layer needs its own backend for each one it uses.
- **Per-agent shell confinement is not available on the host.** The host's sandbox is configured once for the whole session and shared by every sub-agent. This is the largest gap against ADR-010. Section 5 records how the first test handles it.
- **Per-agent token totals are not handed to hooks.** ADR-014 asks the audit hook to record them. Section 5 records how the first test handles it.

## 2. `agents/` — module by module

| Module | Disposition | What changes |
|---|---|---|
| `identity/types.ts` | Carries over unchanged | — |
| `identity/factory.ts` | Rework | Builds one identity per launched run, with an expiry. On the host an identity is looked up by the sub-agent's name, which the host passes to hooks as `agent_type`. Needs a registry of identities keyed by agent name, and the delegation chain built as human → coordinator → specialist. |
| `hooks/scope-enforcement.ts` — `evaluateToolCall` and its helpers | Carries over unchanged | The pure decision already takes an identity, a tool call, the working directory and the branch state. |
| `hooks/scope-enforcement.ts` — `createScopeEnforcementHook` | Replace | SDK callback becomes a command hook: read the tool call as JSON on stdin, look up the identity, return deny or nothing. It must stop returning `allow`: on the host an explicit allow from a hook would stand in for the user's own permission decision. |
| `hooks/audit-logger.ts` — event types and builders | Carries over unchanged | `agentId` and `agentRole` are filled from the registry; the host's `agent_id` and `session_id` go in as well. |
| `hooks/audit-logger.ts` — hook factories | Replace | Same command-hook adapter as above, for `PreToolUse`, `PostToolUse` and `PostToolUseFailure`. |
| `hooks/sandbox-violation-audit.ts` | Detection carries over; adapter replaced | It works from the text of a command's result, which the host also passes to `PostToolUse`. The host documents no sandbox-violation event, so this after-the-fact detection is still the only audit of a blocked shell operation. |
| `git/branch-state.ts`, `git/system-git.ts` | Carries over unchanged | — |
| `sandbox/protected-paths.ts` | Carries over unchanged | The lists are the same for every agent. `.sdlc/` stays protected if the audit log stays there. |
| `sandbox/bash-sandbox.ts`, `sandbox/git-access.ts`, `sandbox/system-environment.ts` | Rework | They compute SDK sandbox settings *per agent* from its file scope. The deny-list computation is reusable; the output has to become one session-wide host sandbox configuration. See Section 5, decision 1. |
| `mcp/memory-server.ts`, `mcp/reference-resolver.ts` — handlers | Carries over unchanged | — |
| `mcp/memory-server.ts`, `mcp/reference-resolver.ts` — server construction | Replace | The host cannot load an in-process SDK server. Each becomes a stdio server. A sub-agent can be given its own server instance, which is how per-agent memory namespaces would be kept. Both need a backend (Section 3). |
| `definitions/code-agent.ts` — scope, tool, standards and namespace constants | Carries over as data | They move into the agent definition files and the identity registry. |
| `definitions/code-agent.ts` — query wiring and `runCodeAgent` | Stays with the standalone application | The host launches sub-agents itself. |
| `bridge/`, `sidecar.ts`, `sidecar-runner.ts`, `transcript/` | Stays with the standalone application | The host keeps its own transcripts. |
| `verify-bash-sandbox.ts`, `verify-mcp-pattern.ts` | Stays with the standalone application | They check SDK behaviour. The host needs its own live check. |

**Tests.** The unit tests of the pure cores carry over with them: scope enforcement, audit builders, sandbox-violation detection, identity, branch state, git access, the sandbox deny-list computation, and the memory and resolver handlers. So do the acceptance tests for issues #7, #10 and #58, which run that logic against real files. Tests for the bridge, the sidecar, the transcript and the Code Agent's SDK wiring stay with the standalone application.

## 3. `src-tauri/` and `src/`

All of it is parked. One thing is worth recording for later: the audit store, memory store, reference resolver, JSONL append and bridge host do not depend on Tauri. Only the commands, the process spawner and the app entry point do. If the Rust stores are wanted on the host, they could be built as a headless program that serves the existing bridge protocol (ADR-009) over stdio, without the desktop shell.

What each store means for the host layer:

| Store | In the standalone application | On the host |
|---|---|---|
| Audit | Rust JSONL store, reached over the bridge | A JSONL logger in Node satisfies the `AuditLogger` interface. One exists as test support (`agents/tests/support/jsonl-audit-logger.ts`). It needs the torn-line handling the Rust store has (issue #74) before it is relied on. |
| Memory | Rust SQLite store with FTS5 | No backend exists outside Rust. See Section 5, decision 3. |
| Reference resolver | Rust: `file://`, `standards://` (project override, then system default), `memory://` | `file://` is what the host's own file reading already does. `standards://` and `memory://` have no backend outside Rust. See Section 5, decision 3. |
| Transcript | Rust JSONL store (ADR-013) | Not needed. |

## 4. Host mechanisms for the earlier enforcement ADRs

| ADR | Mechanism chosen | On the host |
|---|---|---|
| [006](../adr/006-tool-audit-hook-split.md) | `tool.invoked` from `PreToolUse`, `tool.completed` from `PostToolUse` / `PostToolUseFailure`, joined on the tool-use id | **Available.** All three events exist and carry `tool_use_id`. Hooks defined in settings also fire for calls made inside sub-agents. |
| [010](../adr/010-bash-and-read-confinement.md) | Scope hook checks writes and reads by path | **Available.** Sub-agent definitions cannot scope a tool to a path, and the documented way to do it is a `PreToolUse` hook, which is what the scope check is. |
| 010 | `Read(...)` deny rules keep protected files out of directory sweeps | **Available**, session-wide, through permission rules in settings. Session-wide is enough because the protected paths are the same for every agent. |
| 010 | OS sandbox confines each agent's shell to its own file scope | **Not available per agent.** The host sandbox has write allow and deny lists, read deny lists and network rules, on macOS, Linux and WSL2. Sub-agents "use the same sandbox configuration" as the session. One configuration covers every agent. |
| 010 | Shell withheld where there is no OS sandbox | **Available.** A sub-agent's tool list can leave out the shell. |
| [011](../adr/011-branch-scope-enforcement.md) | Scope hook reads the checked-out branch before every write | **Available.** It reads `.git` files directly. |
| 011 | Sandbox makes `.git` writable except the files that switching or altering a branch must write | **Available session-wide**, which is enough when every agent in a task works on the same branch. The host's worktree isolation for sub-agents branches from the default branch and cannot be pinned to a named one, so it is not a substitute and should not be used with branch scope. |

**Observed on 2026-11-29** with the live check from issue #86 (`agents/src/verify-host-scope.ts`), against host version 2.1.159:

1. **A hook deny holds in the most permissive mode.** With the session in `bypassPermissions`, an out-of-scope write was refused by the hook and the file was not created. This held for a session started as a named agent and inside a sub-agent.
2. **An unnamed main session reports no caller name.** `agent_type` was absent, and the scope check denied the call. A session started as a named agent reported that name, with no `agent_id`. So the coordinator has to be started as a named agent.
3. **Project hooks fire inside a sub-agent and name it.** Calls made by a sub-agent carried its name in `agent_type` and an `agent_id` for that instance.
4. **A shell write outside the agent's lane is detected afterwards.** The command ran, the file was written, and the scope violation was recorded and reported back in the session.

The host sent these fields to tool hooks: `agent_id`, `agent_type`, `cwd`, `duration_ms`, `hook_event_name`, `permission_mode`, `session_id`, `tool_input`, `tool_name`, `tool_response`, `tool_use_id`, `transcript_path`. No token count was among them.

Still to be confirmed by running it:

1. That the host reports a sandbox-blocked operation in the command result in a form the existing detection recognises. This needs the session-wide sandbox to be configured, which is part of issue #85.
2. That hooks and permission mode set in a sub-agent's own definition are honoured for project-level agents. They are documented as ignored for agents shipped in a plugin. The scope check does not depend on this, since it is wired through project settings.

## 5. Decisions for the first test

Decided on 2026-11-29 in review of this map. Each applies to the first test only and is revisited with its results.

**1. Shell confinement per agent.** ADR-010 chose the OS sandbox because a hook cannot soundly parse a shell command. On the host that sandbox is shared.

- **(a) One sandbox for the session, shell withheld from agents that do not need it.** The coordinator and architect get no shell. The coder and tester share a sandbox whose writable area is the union of their scopes. `Write` and `Edit` stay exact per agent through the hook. *Gap:* through the shell, the coder can change tests and the tester can change source.
- **(b) Shell for the tester only.** Tight, and matches ADR-010's fallback. *Cost:* the coder cannot build or run anything to check its own work.
- **(c) Each specialist as its own host process with its own sandbox**, driven by a script. Real per-agent confinement. *Cost:* it is no longer a coordinator calling sub-agents, which is what ADR-014 sets out to test.

*Decided:* (a), with detection added: after each shell command, compare the files that changed with the calling agent's scope, audit anything outside it as a scope violation, and report it back in the session so it is seen at once, not only found later in the log. That is detection, not prevention, and the answer to ADR-014's first test question has to say so. Option (c) remains the way to restore per-agent confinement later: it is how the standalone application launched its agent, and hosts can run an agent as a separate process from a script.

**2. Token totals per agent.** Hooks are not given a sub-agent's total. The documented sources are usage metrics, which label every custom sub-agent the same, and usage events and traces, which carry the agent's id but need a collector. *Decided:* settle it in issue #87 with a short spike. The fallback that still answers ADR-014's fourth question is a session total for the multi-agent run against a session total for the single-session run, without a per-agent breakdown.

**3. Memory and `resolve_ref` in the first test.** Neither has a backend outside Rust. The first test hands context over through repository documents and the staging directory, both of which agents read as plain files. *Decided:* leave both out of the first test and use files. Briefs point to paths. Standards are referenced by path, with an agent's own standards listed in its definition. This means the first test needs no MCP servers. Both tools can be added beside a host later as stdio MCP servers, which is the host's supported way to add tools; the handlers already exist and the choice left is the backend, between a Node one and the headless Rust program described in Section 3.

## 6. `standards/`

Everything carries over as content. The coding, documentation, process and etiquette standards are plain files an agent definition can point to. The review-assistance prompts already run on the host through `/review-branch`.

One thing changes: the override chain. In the standalone application the Rust resolver looks for a project override before the system default, and the agent-specific tier lives in the agent definition. With `resolve_ref` left out of the first test (decision 3), there is no project-override lookup. An agent's definition lists the standards that apply to it, by path.

## 7. Open issues

| Issue | Disposition |
|---|---|
| #38 stricter TypeScript settings in `agents/` | **Keep.** The pure cores in `agents/` carry over. |
| #57 bound `memory_write` input | **Parked** with the memory tool (decision 3). |

## 8. What the other milestone issues take from this

- **#85 (agent definitions):** project-level definitions, not a plugin. The coordinator is started as a named agent. The coder's and tester's shell access follows decision 1.
- **#86 (scope check):** reuse `evaluateToolCall` behind a command-hook entry point with an identity registry. Do not return `allow`.
- **#87 (audit hook):** reuse the event builders with a Node JSONL logger. Add the host's agent id. Token totals follow decision 2.
- **#88 (handoffs and staging):** no resolver in the first test; references are paths.
- **#89 (the test):** the answer to the first question must distinguish what was prevented from what was only detected.
