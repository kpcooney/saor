# 015 — Where Per-Agent Token Totals Come From on a Host

**Status**: accepted

## Context

[ADR-014](014-host-harness-strategy.md) asks for token use per agent, so that the cost of a coordinator with sub-agents can be compared with a single session doing the same task (its fourth test question).

A host does not hand a hook an agent's token total. The [port map](../architecture/host-layer-port-map.md) (Section 5, decision 2) left the source to be settled in issue #87, with a fallback: a session total for each run, with no breakdown by agent.

The first version of #87 read the transcripts the host keeps on disk. It worked, but their layout is not documented, and a sub-agent's transcript was still incomplete when the host said the sub-agent had stopped. The project owner chose the host's telemetry instead.

What the host's telemetry offers was checked against its [documentation](https://code.claude.com/docs/en/monitoring-usage) on 2026-12-16 and against a real session on version 2.1.159:

- **Usage metrics** label every custom sub-agent "custom", so they cannot tell the coder from the tester.
- **Usage events** did the same on 2.1.159. The documentation says they carry the run's id from 2.1.310.
- **Traces** carry the run's id on every model call, and it is the same id the host gives its hooks. The host documents traces as beta, behind a switch of their own.

Telemetry has to be sent to something that is listening, and the host ignores the settings that turn it on when they come from a project.

## Decision

**Options considered:**

- **Transcripts** — nothing extra to run. Rests on a file layout the host does not promise.
- **Telemetry, with a collector the person runs** — a documented source. Something to install, start and keep alive, and runs are lost when it is not.
- **Telemetry, with a receiver that lives as long as the session** — the same source. Sessions have to be started through a program of ours.
- **Session totals only** — the port map's fallback. Cannot say which agent the cost came from.

**Chosen approach**: telemetry traces, with a receiver that lives as long as the session — a documented source, and nothing to keep running between sessions.

How it works:

1. **A launcher starts the session** (`agents/src/host/session.ts`). It starts a receiver on the loopback address, starts the host with its traces pointed at it, and stops it when the host exits.
2. **Each model call is kept as one record** in `.sdlc/audit/usage/`: the run's id, the model, the four token counts, and the issue the checked-out branch names. The account's email and ids, which the traces also carry, are never written.
3. **The report joins cost to agents by run id.** Audit events already carry the id, and the hook records every agent's stop, so a run that called no tool can be named too. A call whose run no event names is shown as unidentified, not dropped.
4. **No guessing.** A session started without the launcher has no token use recorded, and the report says "not recorded", never zero. A model call that arrives without one of its four counts is not taken as zero either. Whatever was reported and could not be kept is noted in the record, and the report marks its totals as too low; it does the same when an agent has a run with no recorded call.
5. **A live check compares** the totals with the ones the host reports in its own result for the session, and fails if they differ. It is to be run against each new host version before that version's figures are trusted.

## Consequences

**Positive:**
- Token use per agent and per task, from a documented source. Because each call is recorded with its issue, a session that works on two branches is split between them. The branch is read when a call is reported, about a second after it was made, so a call made just before a switch can land on the new issue.
- A killed session keeps everything exported up to about a second before it ended.
- Nothing leaves the machine, and no new dependency is added.

**Negative / trade-offs:**
- Sessions have to be started with the launcher for their cost to be recorded. The scope check and the rest of the audit trail do not depend on it.
- Traces are beta, so their names may change. The report would then say "not recorded" or mark its totals as too low, and the live check would fail. If only the run id were renamed, every call would be counted under the coordinator, and the specialists' runs would show as not recorded.
- The person's own traces export, if they have one, is replaced for that session. Their metrics and logs export stays as it was, on or off.
- The launcher passes its telemetry settings with the host's `--settings`, because a person's own settings file otherwise wins over them. The host takes only one `--settings`, so a session started with the launcher cannot be given another.
- Any program on the machine can send to the receiver while it runs. The figures are a measurement, not a control.

**Neutral / notable:**
- Once the host in use is 2.1.310 or later, its usage events carry the run's id and are not beta. Moving to them changes one module (`agents/src/host/telemetry-receiver.ts`).
- Cache reads are counted in the total beside fresh input. A comparison with a single session should look at the parts, not only the sum, since the two shapes of run cache differently.

## References

- Issue: #87
- Related ADRs: [006 — tool audit hook split](006-tool-audit-hook-split.md), [014 — host harness strategy](014-host-harness-strategy.md)
- Port map: [Section 5, decision 2](../architecture/host-layer-port-map.md)
