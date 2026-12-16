# Git Workflow Standard

All development work follows a branch-and-PR model. Work happens on feature branches, reviewed via GitHub pull requests, merged by the project owner. The project owner is the person the work is done for, never an agent, whatever an agent's role is called. This is the primary autonomy model — implement independently on a branch, open a PR for review rather than seeking prompt-by-prompt approval.

## The Full Cycle

1. **Issue exists** — every branch corresponds to a GitHub issue. If no issue exists for the task, create one first using the issue-format standard. The issue defines scope and acceptance criteria.

2. **Create a branch** from `main`:
   ```
   git checkout main && git pull origin main
   git checkout -b {issue-number}/{short-description}
   ```
   Branch naming: `{issue-number}/{short-description}`. Examples:
   - `12/password-reset`
   - `15/export-to-csv`
   - `18/fix-login-redirect`

3. **Implement on the branch.** Commit early and often using Conventional Commits. Each commit should be a coherent, self-contained unit — not one massive commit at the end.

4. **Write tests alongside the code** — not as a separate step after. Tests are part of the implementation, not an afterthought.

5. **Open a PR** when implementation is complete and tests pass. Say what changed, why, and how it was tested, and link the issue. Mark as **draft** if it's not yet ready for review; mark as **ready for review** when it is.

6. **Wait for review.** The project owner will leave comments on the PR. Do not merge while waiting.

7. **Address review comments** by pushing additional commits to the same branch. Do not force-push or squash during review — the reviewer needs to see what changed in response to their feedback. See [Responding to Review Comments](#responding-to-review-comments) for how to handle each comment.

8. **The project owner merges.** Do not merge your own PRs.

## Responding to Review Comments

Review is a conversation, not a rubber stamp. For each comment the project owner leaves, you have three options:

- **Justify** — if you believe the current approach is correct, reply on the thread explaining your reasoning. Be specific: reference architecture decisions, trade-offs, or constraints that informed the choice. They may accept the justification or push back.
- **Adjust** — if the feedback is valid, make the change. Push a new commit to the branch (do **not** force-push or squash — the history should show what changed in response to which feedback). Reply on the thread noting what you changed and in which commit.
- **Clarify** — if the comment is ambiguous or you need more context to act on it, ask a clarifying question on the thread.

After you've responded to all comments, the project owner re-reviews. This may produce another round; the loop continues until they are satisfied, then they approve and merge.

**Do not resolve the project owner's review comments.** Only they mark conversations as resolved, after reviewing your response. Do not merge your own PRs.

## ADR Status on Merge

If a PR implements or finalizes an ADR, flip that ADR's status from `proposed` to `accepted` in the same PR. The merge is what makes the decision accepted; updating the status field is part of landing the change, not a separate follow-up.

## What Can Be Done Autonomously

No approval needed before doing these:

- Creating feature branches and pushing commits
- Creating GitHub issues for tasks within the agreed scope
- Opening pull requests
- Responding to review comments with code changes
- Creating ADRs for design decisions (they still go through PR review)

## What Requires Discussion First

Stop and ask before doing these:

- **Architecture changes** — anything that modifies the project's architecture document or core design principles
- **Scope changes** — adding or removing deliverables, or starting work that was set aside for later
- **New dependencies** — adding any package the project does not already use, unless its architecture document names it
- **Design questions the project's documents do not cover** — if in doubt about direction, ask rather than guess. It is better to ask than to build on the wrong assumption.

## If You're Unsure

If you encounter a decision that could go multiple ways and the project's documents don't clearly resolve it, stop and ask. The threshold for "write an ADR vs. just ask": if the decision would be hard to reverse, or if a future reader would wonder "why did they do it this way?", it warrants an ADR. If it's a minor implementation detail, make a call and leave a comment explaining why.

## Keeping Branches Clean

- Rebase onto `main` before opening a PR if the branch has diverged significantly.
- Do not commit `.env` files, secrets, generated files that belong in `.gitignore`, or IDE-specific files.
- Runtime data, such as databases and logs, stays git-ignored and is never committed.
