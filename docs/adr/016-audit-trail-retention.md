# 016 — How Long a Project's Audit Trail Is Kept

**Status**: accepted

## Context

This changes an earlier decision. The [architecture document](../architecture/sdlc-agent-architecture-research-v4.md) (Section 8.4) says to keep audit logs indefinitely, and nothing has ever removed an entry.

That was written when the trail held what an agent did. Since issue #110 the host layer's trail also holds what the agents say to each other, in full. Secrets are masked by their usual shapes, so one that looks like ordinary text stays in the trail for as long as the trail is kept. The trail also grows without limit: one small task with four agents came to about 300 KB.

## Decision

**Options considered:**

- **Keep everything** — the full history, and no limit on how long something sensitive stays.
- **Remove only the conversations, keep the rest** — keeps who did what and what it cost. Old files have to be rewritten, and an append-only trail would no longer be one.
- **Remove whole days** — the trail is already one file per day ([ADR-001](001-audit-store-scoping.md)), so no file is ever rewritten. The facts go with the conversations.

**Chosen approach**: remove whole days, after 30 days by default — it is the simplest rule that limits both size and exposure, and it leaves the trail append-only.

How it works:

1. **The session launcher prunes when it starts.** It runs as the person, outside the sandbox. There is nothing to schedule. If pruning fails, the session starts anyway and says so.
2. **The token record goes with the trail**, day for day, because a cost with no events to explain it answers nothing.
3. **The number of days is set in `.saor/config.json`**, as `auditRetentionDays`: a whole number, or `"never"`. No agent can write there. A value that cannot be understood removes nothing.
4. **What was removed is noted** in `.sdlc/audit-removed.jsonl`: when, which days, and why. That file is not pruned. It holds no content.
5. **A command clears the trail on request**, for when something sensitive got in.

## Consequences

**Positive:**
- Something sensitive that passes the masking does not stay forever.
- A gap in the trail is explained by the note beside it.

**Negative / trade-offs:**
- After the limit, who did what and what it cost is gone. Anything worth keeping has to be copied out first.
- A project nobody opens is not pruned until somebody does. Nor is one whose sessions are started without the launcher.
- The host keeps transcripts of the same conversations, unmasked, under its own cleanup setting. This decision does not reach them.

**Neutral / notable:**
- Task notes in `.staging/` are not pruned. They may hold unfinished work, and closing the task removes them.
- The parked standalone application keeps its trail indefinitely, as before.

## References

- Issue: #112
- Related ADRs: [ADR-001](001-audit-store-scoping.md), [ADR-014](014-host-harness-strategy.md), [ADR-015](015-token-totals-per-agent-on-a-host.md)
- Architecture doc: [Section 8.4](../architecture/sdlc-agent-architecture-research-v4.md)
