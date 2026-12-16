# Commit Conventions

Commits follow [Conventional Commits](https://www.conventionalcommits.org/). Every commit message must follow this format. Commits that do not follow the format will be flagged in review.

## Format

```
type(scope): description

[optional body]

[optional footer]
```

- **type**: what kind of change this is (see below)
- **scope**: what part of the codebase is affected (see below)
- **description**: imperative mood, lowercase, no trailing period, ≤72 characters
- **body**: optional; use to explain *why*, not *what* — the diff shows what changed
- **footer**: optional; use for `BREAKING CHANGE:` notes or issue references (`Closes #NNN`)

## Allowed Types

| Type | When to use |
|------|-------------|
| `feat` | A new feature or capability |
| `fix` | A bug fix |
| `docs` | Documentation changes only (README, standards, ADRs, comments) |
| `refactor` | Code restructuring that neither adds a feature nor fixes a bug |
| `test` | Adding or correcting tests |
| `chore` | Tooling, dependency updates, configuration, scaffolding |
| `build` | Changes to the build system or CI |

## Scopes

A scope is a short name for one part of the codebase: a package, a module or a layer. Use the scopes the project lists. If it lists none, use the ones already in `git log`, and where there are none, the name of the top-level directory or package the change is in.

Use the most specific scope that fits. If a commit genuinely touches several parts at the same level, use the one above them.

## Breaking Changes

For changes that break the existing API or behavior:

```
feat(api)!: return search results with their rank

BREAKING CHANGE: search now returns objects with "entry" and "rank" instead
of bare entries. Update callers to read "entry".
```

The `!` after the scope signals a breaking change. The `BREAKING CHANGE:` footer provides migration notes.

## Examples

```
feat(orders): export the order list as CSV
```
```
fix(auth): keep the return address after a failed login
```
```
docs(api): describe the rate limits
```
```
refactor(orders): extract the column list into its own function
```
```
test(auth): cover an expired session
```
```
build(api): update the HTTP client to 4.2
```
```
feat(orders): let an administrator export any user's orders

Support staff were asking users to send their own exports, which delayed
refunds by a day.

Closes #18
```

## Rules

- Write the description in imperative mood: "add", "fix", "implement", not "added", "fixes", "implementing".
- Keep the first line (type + scope + description) under 72 characters so it reads cleanly in `git log --oneline`.
- Do not end the description with a period.
- One logical change per commit. If you did three things, make three commits.
- Reference the issue in the footer (`Closes #NNN`) rather than in the description.
