# Project Conventions

What is specific to this repository: its commands, paths, commit scopes, tests and people. The general rules are in [standards/](../standards/README.md), which is written to fit any project because parts of it are installed into other projects ([ADR-014](adr/014-host-harness-strategy.md)). Each section here adds to the standard it names. Where the two differ, this document wins for work in this repository.

## Git workflow

Adds to [git-workflow.md](../standards/process-standards/git-workflow.md).

- **The project owner is Kevin.** Kevin reviews every PR, resolves the review comments, and merges.
- **Issues** may be created without asking for tasks within the current scope (see "Scope" in [CLAUDE.md](../CLAUDE.md)).
- **PRs** follow [pr-format.md](../standards/documentation-standards/pr-format.md).
- **Ask before modifying** the [architecture document](architecture/sdlc-agent-architecture-research-v4.md) or the core design principles in [CLAUDE.md](../CLAUDE.md).
- **Ask before changing scope**: adding or removing Phase 1 deliverables, or starting Phase 2 work before Phase 1 is complete.
- **Ask before adding a dependency** the architecture does not imply: a Cargo dependency other than `rusqlite`, `thiserror`, `anyhow` or Tauri; an npm package other than `@anthropic-ai/claude-agent-sdk` or `zod`.
- **ADR status**: the merge is what makes a decision accepted. See [docs/adr/README.md](adr/README.md).
- **`.sdlc/`** (runtime data: memory database, audit logs) is git-ignored and must never be committed.
- Branch name examples: `12/sqlite-memory-store`, `15/jsonl-audit-writer`, `18/code-agent-identity`.

## Commit and issue scopes

Adds to [commit-conventions.md](../standards/documentation-standards/commit-conventions.md) and [issue-format.md](../standards/documentation-standards/issue-format.md), which use the same scopes.

| Scope | What it covers |
|-------|---------------|
| `tauri` | Rust backend (`src-tauri/`) |
| `frontend` | Svelte frontend (`src/`) |
| `agents` | TypeScript agent layer (`agents/`) |
| `memory` | Memory store module |
| `audit` | Audit store module |
| `mcp` | MCP server definitions |
| `standards` | Standards files (`standards/`) |

Use the most specific applicable scope. If a commit genuinely touches multiple scopes at the same level, use the higher-level scope (`tauri` instead of `memory` if you touched both memory and audit).

`build` covers `Cargo.toml`, `package.json` and GitHub Actions.

**Commit examples:**

```
feat(memory): implement FTS5 keyword search with BM25 ranking
```
```
fix(tauri): handle missing project directory in memory store initialize
```
```
docs(standards): add rust coding conventions
```
```
refactor(agents): extract scope validation into separate function
```
```
test(audit): add tests for JSONL append and read-back ordering
```
```
chore(agents): initialize agents package with package.json and tsconfig
```
```
build(tauri): add thiserror and anyhow dependencies to Cargo.toml
```
```
feat(agents): add code agent identity definition

Implements the AgentIdentity schema for the Code Agent, including scope
restrictions (src/** file glob, Write/Edit/Bash/Read tools only) and
references to the applicable coding and testing standards.

Closes #18
```

**Issue example** (trace every issue to at least an architecture document section):

```markdown
**Title**: Implement SQLite memory store with FTS5

## Problem Statement

Phase 1 requires a local-first memory layer so agents can share learnings and project
context across sessions. The memory store must support keyword search from day one —
FTS5 is the chosen mechanism per the architecture document.

## Acceptance Criteria

- [ ] `memory_entries` and `agent_sessions` tables created on first open
- [ ] `memory_fts` FTS5 virtual table created and kept in sync with `memory_entries`
- [ ] `write_entry(entry)` persists a memory entry and updates the FTS index
- [ ] `keyword_search(query, limit)` returns entries ranked by BM25 relevance
- [ ] Schema migrations run idempotently — running twice has no effect
- [ ] All operations tested with an in-memory SQLite database (not mocks)

## Definition of Done

- [ ] Implementation complete per acceptance criteria
- [ ] Tests written and passing
- [ ] `memory/mod.rs` doc comment references architecture doc Section 6
- [ ] PR follows pr-format standard

## References

- Architecture doc: Section 6 — Memory Architecture
- Related ADRs: *(ADR for memory backend, once written)*

## Labels

- Type: `feat`
- Scope: `memory`
```

## Code

Adds to [code-clarity.md](../standards/coding-standards/code-clarity.md) and [code-documentation-format.md](../standards/documentation-standards/code-documentation-format.md).

- Language style: [typescript.md](../standards/coding-standards/typescript.md), [rust.md](../standards/coding-standards/rust.md), [python.md](../standards/coding-standards/python.md).
- The architecture already has enough abstraction layers; the code within each layer should be straightforward.
- Link a module to the architecture document section it implements, for example `// See docs/architecture/...v4.md Section 6 for memory architecture`.

## Testing: what counts as done

Kevin cannot fluently line-by-line review across Rust, Svelte, and TypeScript. The intended authoritative signal that an issue is done is therefore machine-checked behavior plus mutation score — not Kevin reading the diff, and not the agent's own summary of its work. This is the "review-truth" model adopted in [ADR-007](adr/007-review-truth-model.md).

**Today's actual gate** (current reality): the unit suite (below) and the acceptance tier, both run locally by the author, plus human review, optionally assisted by `/review-branch`. Nothing runs automatically — there is no CI on PRs — and there is **no mutation gate yet**.

**What ADR-007 adopts, and where each part stands:**

- A tagged **acceptance tier**, separate from the unit suite — **built** (#50). Each acceptance test maps to a GitHub issue and is the executable definition of done for it. Acceptance tests use **real stores** (files and SQLite databases in a temp directory) and verify side effects by reading them back — no mocks at this tier. Each includes a **negative control**, so a green result can't be green for the wrong reason. How to run and extend it is below.
- **Mutation testing** on the load-bearing modules (identity/scope, audit, reference resolver, memory store, standards resolution) — **not yet built**, tracked by #51. Mutation score — not coverage — measures whether the tests would actually catch a regression. Until it lands, treat the mutation language as the target, not the current process.
- The PR summary and any agent self-review are **orientation only** — they tell Kevin where to look; they do not close the issue.

## Testing: running and adding acceptance tests

Adds to [testing-requirements.md](../standards/process-standards/testing-requirements.md), which says what an acceptance test must do. The mechanics are decided in [ADR-012](adr/012-acceptance-tier-mechanics.md).

**Running the tier:**

```bash
npm run test:acceptance                               # repository root: the whole tier, both languages
(cd agents && npm run test:acceptance)                # TypeScript half
(cd src-tauri && cargo test --test acceptance)        # Rust half
(cd src-tauri && cargo test --test acceptance issue_004)             # one issue (Rust)
(cd agents && npx vitest run --project acceptance issue-007)         # one issue (TypeScript)
```

`npm test` and `cargo test` run the acceptance tier along with the unit suite; `npm run test:unit` (in `agents/`) runs the unit suite alone.

**Where they live:** one file per issue, in the layer that owns the capability.

- TypeScript: `agents/tests/acceptance/issue-NNN-<capability>.acceptance.test.ts`, with the `describe` title starting `#N`.
- Rust: `src-tauri/tests/acceptance/issue_NNN_<capability>.rs`, declared as a module in `tests/acceptance/main.rs`.

A file that is in the directory but not wired in would never run, so each half has a test that fails on one: a Rust file missing its `mod` line, or a TypeScript file not named `issue-NNN-<capability>.acceptance.test.ts`. An issue that extends an earlier capability (branch scope, #58, extending scope enforcement, #7) gets its own file.

"On disk" here means files and SQLite databases in a temp directory, not in-memory, so they can be reopened. The one permitted double is a spy on `console.error`, and only when the behavior being pinned is that a failure is reported there. A test whose behavior depends on the branch uses a real git repository.

**Which issues are covered:** the files in the two acceptance directories are the list — it is not repeated here, so it cannot drift. When work on an issue changes a covered capability, its acceptance file changes in the same PR; a new capability gets a new file. Not every Phase 1 issue has an acceptance file yet; those without one have unit and integration coverage only.

## Testing: what to test directly, by component

These components have deterministic, side-effect-free behavior that can be tested with real backends. Do not mock them — use real implementations.

**Memory store** (Rust)
- Write an entry, read it back by ID — verify all fields round-trip correctly
- Write multiple entries, run a keyword search — verify results are returned and ranked by relevance
- Run schema migration twice — verify idempotency (no errors, same schema)
- Test the FTS5 sync trigger — write an entry, verify it appears in the FTS index

**Audit store** (Rust)
- Append events, read them back — verify ordering (insertion order) and all fields
- Append events across a simulated day boundary — verify they land in the correct JSONL file
- Verify that a corrupt or missing JSONL file does not lose previously written events

**Reference resolver** (TypeScript / Rust)
- Given `standards://coding-standards/typescript`, verify it resolves to the system default when no project override exists
- Given `standards://coding-standards/typescript` with a project override present, verify the override wins
- Given `file:///docs/adr/001-foo.md`, verify it reads the correct file content
- Given an unknown URI scheme, verify an appropriate error is returned

**Identity and scope validation** (TypeScript)
- Agent with `files: ["src/**"]` — writing to `src/foo.ts` passes, writing to `docs/bar.md` is blocked
- Agent with `tools: ["Read", "Write"]` — invoking `Bash` is blocked
- Agent with `expiresAt` in the past — all tool calls are blocked
- Agent with `expiresAt` in the future — tool calls are allowed (all other checks passing)

**Standards resolution** (TypeScript or Rust)
- System default exists, no project override — returns system default
- System default exists, project override exists — returns project override
- Neither exists — returns an appropriate "not found" error

## Testing: what to test with mocks, by component

These components depend on external I/O or non-deterministic behavior. Test the logic by mocking the dependency.

**Scope enforcement hook**
- Mock the tool call input and agent identity; verify the hook returns `{ action: 'block' }` for out-of-scope writes
- Mock a scope violation; verify an `AuditEvent` with `eventType: 'scope.violation'` is written to the audit store

**Audit logger hook**
- Mock a successful tool call; verify a `tool.invoked` + `tool.completed` event pair is written
- Mock a failed tool call; verify a `tool.invoked` + `tool.completed` event with `result: 'failure'` is written

**MCP server tools**
- Mock the memory store; call `memory_read` tool; verify the query is forwarded correctly and the response is formatted as expected
- Mock the reference resolver; call `resolve_ref` tool with a `standards://` URI; verify the URI is passed to the resolver and the content is returned

**Agent process manager**
- Mock subprocess spawn; verify the manager records the agent session and emits a `agent.created` audit event
- Mock process exit with code 1; verify the manager emits an `agent.failed` audit event and updates session status

## Testing: what not to unit-test here

- **LLM responses** — Claude Agent SDK calls are non-deterministic and require real API access. Test the harness (hooks, MCP tools, identity), not what the agent produces.
- **Tauri IPC bridge** — The IPC plumbing is Tauri's responsibility. Test the logic in command handlers, but not the `invoke()` transport itself.
- **Frontend components in Phase 1** — The UI is minimal and exploratory. Invest testing effort in the backend and agent infrastructure.

## Testing: location

- **Rust**: unit tests in `#[cfg(test)] mod tests { ... }` blocks in the same file as the code they test. Integration tests that span multiple modules in `src-tauri/tests/`. Acceptance tests in `src-tauri/tests/acceptance/`.
- **TypeScript**: test files in `agents/tests/`, mirroring the source structure. A test for `agents/src/hooks/scope-enforcement.ts` lives at `agents/tests/hooks/scope-enforcement.test.ts`. Acceptance tests in `agents/tests/acceptance/`.

## Testing: infrastructure

- **Rust storage tests**: unit tests use `rusqlite::Connection::open_in_memory()` — fast, no file system setup, no cleanup needed. Acceptance tests use a database file in a `tempfile::tempdir()` instead, so the store can be closed and reopened.
- **TypeScript tests**: use `vitest`. No jest, no mocha.
- **Temp directories**: for file system tests in TypeScript, use `node:os` `tmpdir()` + a unique subdirectory, and clean up in `afterEach`.
