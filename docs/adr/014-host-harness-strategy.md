# 014 — Where Saor Runs: Standalone Harness or a Layer on a Host

**Status**: accepted

## Context

Saor was designed as a standalone desktop application: a Tauri shell, Rust-owned stores, and a TypeScript agent layer on the Claude Agent SDK (architecture Sections 1 and 2). Phase 1 built that foundation for a single Code Agent. By 2026-11-29, some 35 issues were closed and a launched agent could run, be confined, be audited, and be read back in a session view.

A review of the project on that date found three things.

- **The effort had gone into the commodity layer.** Process management, the storage bridge, the project registry, the session view and the transcript store are what any agent harness has. Existing harnesses already ship them, along with tools, skills and orchestration that one person cannot keep pace with.
- **The parts specific to Saor were still unbuilt and unproven.** Reference-based handoff (Section 5), which the architecture calls its novel core, was scheduled for Phase 2. So were specialist agents. Nothing built so far could show whether the central idea works.
- **The goal was narrower than the build.** The project's goal is a reliable, SDLC-like workflow of agents, grounded in references, that can be used to build real projects, and to learn the space along the way. That goal does not require owning a harness.

What the project wants from specialist agents was restated as four properties:

1. **Focus** — an agent whose whole context is one role.
2. **Enforcement** — limits on what an agent can do and touch that it cannot talk its way around.
3. **Audit by agent** — knowing which agent did what without reading one long session.
4. **Clean context** — a coordinator whose context stays small because specialists do the detailed reading, while it still holds enough to choose the right specialist and brief it well. Key decisions are written down, not left in a session.

A survey of current tools (2026-11-29, mostly secondary sources) found:

- Spec-driven tools (BMAD Method, GitHub Spec Kit, OpenSpec) separate roles by instruction and by documents. Their roles run largely as personas or commands in one session. None was found to enforce scope per role or to audit by agent.
- Claude Code's documentation describes sub-agents with their own allowed and denied tools, hooks scoped to a sub-agent, a `PreToolUse` deny that holds in every permission mode, and hook input that identifies the calling sub-agent.
- OpenCode is open source, works across model providers, and has per-agent permissions and blocking plugin hooks. Enforcement across sub-agents has a history of reported bugs whose current state was not verified.
- No controlled comparison of reference-based and summary-based handoffs was found. Practitioner writing favors references.

Multi-model support was a long-term goal for Saor. It was weighed against the risk of losing focus by starting on two hosts at once.

## Decision

**Options considered:**

- **Option A: Continue the standalone harness** — keep building toward Phase 2 inside the Tauri app. Full control of every layer. Trade-off: the central idea stays untested behind more shell work, and the shell competes with tools maintained by whole teams.
- **Option B: Adopt an existing spec-driven tool as it is** — use BMAD or Spec Kit and build nothing. Fastest route to a staged workflow. Trade-off: gives up enforcement, audit by agent and reference handoffs, which are the properties that motivated Saor.
- **Option C: Build Saor as a layer on one host harness, then a second** — keep the ideas, drop the shell. Sub-agent definitions, scope and audit hooks, the memory and reference tools, and a handoff format, running inside Claude Code; add a harness-neutral core and an OpenCode adapter only after the first has been tested. Trade-off: Saor depends on a host it does not control, and enforcement is only as strong as the host's hooks.
- **Option D: Build on OpenCode first** — same layer, starting on the open, multi-model host. Trade-off: starts on the host whose sub-agent enforcement is least certain, and none of the existing hooks or review protocol run there today.

**Chosen approach**: Option C — it tests the ideas Saor exists for at the lowest cost, on the host where the needed enforcement is documented and where this project's hooks and review protocol already run.

### What the layer consists of

- **A coordinator in the role of a technical product owner.** It decides what happens next, writes the brief, and judges whether what came back meets the bar. It holds the issue, its acceptance criteria, the order of work, and a map of which ADRs and standards exist. It does not read code in depth and has no edit tools. The architect is a specialist the coordinator calls, not the coordinator itself: an architect has to do the detailed reading the coordinator is meant to avoid, and one agent would otherwise design the work, direct it, and judge it.
- **Specialist sub-agents** with restricted tools, starting with three: an architect that cannot edit code, a coder scoped to the source tree, and a tester scoped to tests.
- **A design check before implementation.** A product-owner coordinator cannot be relied on to notice a weak design, so the coder acts as the senior developer who validates it: its first step is to check the architect's output against the code it is about to change, and it may return an objection instead of an implementation. An objection goes back through the coordinator to the architect. The coder does not work around a design it disagrees with.
- **A scope check** that denies a tool call outside the calling agent's lane, written as a standalone program that takes a tool call and returns allow or deny. The host's hook mechanism calls it.
- **An audit hook** that records each action with the agent that made it and the tokens it used.
- **Reference handoffs** in both directions, under one rule: *briefs carry direction and pointers, documents carry content, and nothing is stated in both places.* A brief may state the task, its boundaries, what done looks like, and which ADRs, issues and files apply. It does not restate what those documents say. An agent returns pointers to what it wrote, not a prose account of it. A decision made mid-task is written to an issue or ADR before it is referenced.
- **A staging area for working material.** Findings, draft plans, test output and notes from one specialist to another are neither permanent documents nor messages. They are written as files in a git-ignored directory per task, keyed by issue number, and referenced by path like any other document. Such a note is original content, not a copy of something else, so it does not conflict with the handoff rule. Anything that should outlive the task is promoted to an issue or an ADR before the task closes, and the directory is cleared when it does. The audit log records which staging files each agent read and wrote, so the trail survives the cleanup. A SQLite-backed store was considered for this and is left for later; files are the simplest thing every agent can already read.

### How it is tested

The layer is run on one small real project from start to finish. The test is complete when four questions can be answered from the evidence:

1. Did the denies hold when an agent tried to act outside its scope?
2. Can the audit log say who did what, without a transcript?
3. Did a reference handoff lose anything the next agent needed?
4. What did it cost in tokens against the same work in one session?

### What is deferred

- A second host and the abstraction it needs. Nothing is abstracted until the Claude Code version has been tested. The only concession made now is that the scope check is a standalone program.
- The Tauri application and its user interface.
- More than three specialists, and parallel execution. A separate design reviewer is added only if the test shows weak designs getting past the coder's check.
- A SQLite-backed staging store.

## Consequences

**Positive:**
- The central idea is tested within weeks instead of after another phase of infrastructure.
- Tools, skills and orchestration come from the host and improve without work here.
- The four properties map onto documented host features, so the layer is small.
- The four test questions give the project a way to conclude that the idea does not work.

**Negative / trade-offs:**
- Enforcement moves from a layer this project owns to the host's hooks. ADR-010 and ADR-011 each chose a layer the agent cannot argue its way past; whether host hooks meet that bar is the first test question, not an assumption.
- Rust-owned storage, the storage bridge, the project registry and the session view are not used by the layer. The work in ADR-002, ADR-008, ADR-009 and ADR-013 is parked.
- Saor is single-vendor and single-model until the second host is added.
- A sub-agent starts with no context, and its report to the coordinator is prose by default. The handoff rule has to be enforced by the agent definitions, because the host does not enforce it.
- The design check is done by the agent that then implements the design, so it is not fully independent. That is accepted to keep the first test at three specialists.
- Staging notes are deleted when a task closes. Anything not promoted by then is gone, apart from the audit record that it existed.
- Multi-agent runs are reported to use several times the tokens of a single agent. The fourth test question measures this.

**Neutral / notable:**
- The standalone application stays in the repository. `main` at the merge of PR #79 is the last commit of that line of work and is the point to return to.
- Earlier ADRs are not superseded. Their decisions stand for the standalone application. Which parts of `agents/` carry over unchanged and which need rework is settled by a separate port-mapping issue.
- The design principles are unchanged. This decision changes where they are implemented. It brings multi-agent work forward from Phase 2, so `CLAUDE.md`'s Phase 1 scope and the architecture document's roadmap (Section 10) need to be brought in line; that is done separately, and `CLAUDE.md` changes need explicit approval.
- If the test shows the host cannot provide enforcement or audit by agent, Option A and Option D are reconsidered with that evidence.

## References

- Issue: #80
- Related ADRs: [ADR-002](002-agent-process-strategy.md), [ADR-008](008-project-registry.md), [ADR-009](009-agent-storage-bridge-transport.md), [ADR-013](013-session-transcript-store.md) (parked with the application); [ADR-006](006-tool-audit-hook-split.md), [ADR-010](010-bash-and-read-confinement.md), [ADR-011](011-branch-scope-enforcement.md) (enforcement and audit, to be re-examined on the host)
- Architecture doc: [Section 3 — Agent Architecture](../architecture/sdlc-agent-architecture-research-v4.md), [Section 5 — Reference-Based Handoff Protocol](../architecture/sdlc-agent-architecture-research-v4.md), [Section 10 — Implementation Roadmap](../architecture/sdlc-agent-architecture-research-v4.md)
- External (read 2026-11-29): [Claude Code sub-agents](https://code.claude.com/docs/en/sub-agents), [Claude Code hooks](https://code.claude.com/docs/en/hooks), [OpenCode agents](https://opencode.ai/docs/en/agents/), [Anthropic on its multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
