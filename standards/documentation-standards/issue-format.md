# Issue Format Standard

Well-written issues are the input to the agent work hierarchy. A clear issue means an agent can start work immediately without asking clarifying questions. Use this format for every issue.

## Title

Imperative mood, describes the outcome, not the activity. Short enough to read in a list.

- `Let a user export their orders as CSV` ✓
- `Working on export` ✗
- `CSV` ✗ (too vague)

## Template

```markdown
## Problem Statement

What needs to happen and why. One to three sentences. If this is a bug, describe the
observed vs. expected behavior. If it's a feature, describe the gap being filled.

## Acceptance Criteria

Testable, specific conditions for "done". Each item should be independently verifiable.

- [ ] (what a user can now do, and how you would see it)
- [ ] (what happens at the edges: empty, invalid, already done)
- [ ] Tests pass: (the command that runs them)

## Definition of Done

- [ ] Implementation complete per acceptance criteria
- [ ] Tests written and passing (unit + integration as applicable)
- [ ] Module-level documentation updated
- [ ] PR description says what changed, why, and how it was tested
- [ ] PR reviewed and approved

## References

- Initiative: *(tracker reference, e.g., PROJ-100)*
- Epic: *(tracker reference, e.g., PROJ-142)*
- Related ADRs: *(links to relevant ADRs)*
- Design or architecture document: *(link to the relevant section)*

## Labels

- Type: `feat` | `fix` | `chore` | `docs`
- Scope: one of the project's commit scopes
```

## Example

```markdown
**Title**: Let a user export their orders as CSV

## Problem Statement

Users who reconcile orders in a spreadsheet copy them by hand today. They need a file
they can open directly.

## Acceptance Criteria

- [ ] The orders page has an export action that downloads a CSV file
- [ ] The file has one row per order, with the same columns and order as the page
- [ ] A value containing a comma or a quote opens correctly in a spreadsheet
- [ ] A user with no orders gets a file with only the header row

## Definition of Done

- [ ] Implementation complete per acceptance criteria
- [ ] Tests written and passing
- [ ] The export format is described in the user documentation

## References

- Design: *(link to the design document section)*
- Related ADRs: *(ADR for the export format, if one is written)*

## Labels

- Type: `feat`
- Scope: `orders`
```

## Rules

- Every issue must have a Problem Statement and Acceptance Criteria before work starts.
- Acceptance criteria must be checkboxes — if you can't write a checkbox for it, the requirement is not concrete enough.
- The References section is required. Trace every issue to the document or decision it comes from.
- Do not assign an issue to yourself until you are actively working on it.
- If the scope changes during implementation, update the issue — don't let it drift from reality.
