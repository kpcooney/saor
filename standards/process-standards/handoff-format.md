# Handoff Format

How work passes between the coordinator and a specialist, in both directions, and where working material for a task is kept.

## The rule

**Briefs carry direction and pointers. Documents carry content. Nothing is stated in both places.**

If the next agent needs to know something, it is in a file, and the handoff points to the file. A handoff that retells what a file says has two faults: the retelling drifts from the file, and the next agent cannot tell which to trust.

## A brief

What the coordinator gives a specialist. Four parts, under these headings, in this order:

```
## Task
One or two sentences: what to do, and the issue it belongs to (`#88`).

## Boundaries
What is in. What is out.

## Done when
- A check the specialist can make itself.

## Pointers
- `docs/adr/004-session-storage.md` — sets where sessions are kept, which this task depends on
- `.staging/88/design.md` — the architect's design for this task
```

Rules for a brief:

- **Every pointer is a path or an issue number, followed by why it is relevant.** A pointer with no reason makes the specialist read the file to find out whether it mattered.
- **A brief does not say what a pointed-to file says.** If it has to be said and is written nowhere, a specialist writes it down first, and the brief points to that.
- **A brief is short.** If it runs past a screen, content has leaked into it.

## A reply

What a specialist returns. Two parts, and a third when needed:

```
## Status
done

## Pointers
- `src/handoff.ts` — the change
- `.staging/88/notes.md` — what was tried and dropped

## Open
- Anything the coordinator has to decide, and follow-up work. Leave the heading out when there is nothing.
```

Rules for a reply:

- **Status is one word**: `done`, `objection`, `blocked`, `passing` or `failing`.
- **Every file written or changed is a pointer.** Nothing else about the work is said: it is in the files.
- **Follow-up work goes under Open**, one line each with a pointer: work the task turned up and did not do, and anything in the staging directory that should be kept and is not in the specialist's lane.
- **An objection or a block is a pointer too**: to the file and lines that show the problem, or to a note in the staging directory that sets it out.

## The staging directory

Working material that is neither a permanent document nor a message: design notes for the task, an objection written out, a list of what was tried.

- **Where**: `.staging/<issue-number>/` at the project root, for example `.staging/88/`. One directory per task.
- **Not committed**: `.staging/` is git-ignored.
- **Who writes**: every specialist may write there. The coordinator reads it.
- **Before the task closes**, anything that should outlive it is promoted. Then the directory is cleared.
  - **A decision** goes into an ADR, written by a specialist.
  - **Follow-up work** is collected by the coordinator from the **Open** part of every reply and listed in its final message, each item with a title, a reason and a pointer. The person it works for decides which become issues. Agents do not file them.

The staging directory is not memory. Nothing in it is expected to exist after the task.
