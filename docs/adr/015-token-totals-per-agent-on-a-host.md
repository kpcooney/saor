# 015 — Where Per-Agent Token Totals Come From on a Host

**Status**: proposed

## Context

[ADR-014](014-host-harness-strategy.md) asks the audit hook to record token use per agent, so that the cost of a coordinator with sub-agents can be compared with a single session doing the same task (its fourth test question).

A host does not hand a hook an agent's token total. The [port map](../architecture/host-layer-port-map.md) (Section 5, decision 2) left the source to be settled in issue #87 by a short spike, with a fallback: a session total for each run, with no breakdown by agent.

The spike found three possible sources on the host used for the first test.

- **Usage metrics.** Documented. They label every custom sub-agent the same, so they cannot tell the coder from the tester.
- **Usage events and traces.** Documented, and they carry the agent's id. They are emitted to a collector, which the first test does not run.
- **The transcripts the host keeps on disk.** One file for the main session, whose path every hook is given, and one per sub-agent beside it, with a small note naming the agent. Each model reply in a transcript carries the usage reported for it. **This layout is not documented.** It was read off host version 2.1.159 on 2026-12-14.

A live run also showed that the host fires its sub-agent stop hook before the sub-agent's last reply is in its transcript: totals read at that moment were about a quarter short of what the file held once the session ended.

## Decision

**Options considered:**

- **Transcripts** — a per-agent figure today, with no extra process. Rests on a file layout the host does not promise.
- **Usage events with a collector** — a documented source. Adds a long-running process to a layer that otherwise has none, and something for the first test to set up and keep alive.
- **Session totals only** — the port map's fallback. Answers ADR-014's fourth question, but cannot say which agent the cost came from.

**Chosen approach**: transcripts, for the first test — it is the only source that gives a per-agent figure without adding a process, and its weakness is contained by the rules below.

The rules that contain it:

1. **No guessing.** When a transcript cannot be read, the audit event says so and carries no number. A report shows "not recorded", never zero.
2. **A sub-agent's totals are read twice**: when it stops, and again each time the main session stops, by which time its transcript is complete. A reader takes the last figure for a run.
3. **A live check compares** the totals in the audit trail with the transcripts after a session and fails if they differ. It is to be run against each new host version before that version's figures are trusted. Nothing yet records which host version produced an event or which versions have been checked; the PR that runs the check says so by hand.
4. **The reader is one module** (`agents/src/host/token-usage.ts`) with the layout stated at its head, so a change of source touches one file.

## Consequences

**Positive:**
- The audit trail holds token totals per agent and per run, and a report can be built from the trail alone. They are per task only while one session works on one task's branch: totals are cumulative for a session and carry the issue of the branch checked out when they were last written.
- No collector, no network, no extra process: consistent with local-first.

**Negative / trade-offs:**
- A host update can silently move the files. The effect is "not recorded", which is visible, but the figure is lost for runs made before anyone notices.
- Not every loss is visible. If the hook is cut off by the host's timeout while re-reading transcripts, nothing is written, and a sub-agent keeps the short figure from its own stop with nothing to mark it as short.
- A session that moves between two issues' branches, or is forked or resumed, can have its totals attributed to the wrong task or counted twice.
- A session killed mid-turn leaves each sub-agent with the short figure, and the main session with its totals as of the last turn that ended, or none if no turn had.
- The totals are what the host wrote down. They are not checked against a bill.

**Neutral / notable:**
- This applies to the first test. If the layer is carried to a second host, or the first host documents a per-agent source that needs no collector, this is revisited.
- Cache reads are counted in the total beside fresh input. A comparison with a single session should look at the parts, not only the sum, since the two shapes of run cache differently.

## References

- Issue: #87
- Related ADRs: [006 — tool audit hook split](006-tool-audit-hook-split.md), [014 — host harness strategy](014-host-harness-strategy.md)
- Port map: [Section 5, decision 2](../architecture/host-layer-port-map.md)
