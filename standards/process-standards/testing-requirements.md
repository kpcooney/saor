# Testing Requirements

Tests are required for all non-trivial functionality and go through PR review alongside the implementation. This document defines what to test, how to test it, and how to name tests.

A project may have its own conventions for commands, locations and tools; where it does, they add to this document.

## Acceptance Tests

An acceptance test is the executable definition of done for one issue. Keep them apart from the unit suite, one file per issue, so the tier can be run on its own and read as a list of what works.

**What each acceptance test must do:**

- State the issue's definition of done in the file header, in terms of behavior a user of the capability would recognise.
- Drive the capability through its public interface, against real stores: real files or a real database in a temp directory, on disk so they can be reopened, and a real git repository where the branch matters. No store, hook or collaborator is mocked or replaced by a recording double, and nothing reaches into private state. The one permitted double is a spy on process output when the behavior being pinned is that a failure is reported there.
- Verify side effects by reading them back — through a reopened store or the raw file where that is possible, not only through the handle that wrote them.
- Carry a negative control: an assertion that fails if the capability is replaced by something degenerate. A test that a write is blocked also shows the matching in-scope write is allowed; a test that a query finds an entry also shows a non-matching query finds nothing.

When work on an issue changes a covered capability, its acceptance file changes in the same PR. A new capability gets a new file.

**Acceptance or unit?** An acceptance test answers "does the capability the issue promised work, end to end, from the outside?". A unit test answers "does this function handle this case?". Edge cases, error-message wording and internal helpers belong in the unit suite; the acceptance tier stays small enough to read as a statement of what done means.

A summary of the work, written by whoever did it, is orientation for the reviewer. It is not evidence that the issue is done.

## What to Test Directly (No Mocks)

Anything deterministic that can run against a real backend in a temp directory: storage, parsing, resolution, validation. Use the real implementation. For each, cover:

- The round trip: write it, read it back, and check every field.
- Repetition: running a migration or an install twice changes nothing the second time.
- Both sides of a rule: the case it allows and the case it refuses.
- Precedence: when one source overrides another, that the right one wins, and what happens when neither exists.
- Damaged input: a corrupt or missing file gives a clear error and loses nothing already written.

## What to Test With Mocks

Logic that depends on something external or non-deterministic: a subprocess, a network service, a model. Mock that dependency and test what your code does around it, including when it fails.

## What NOT to Unit Test

- **What a model says.** Responses are non-deterministic. Test the code around the model, not its answers.
- **A framework's own plumbing.** Test the logic in your handlers, not the transport that calls them.

## Test Naming

Name tests to describe the behavior being verified, not the function being called:

- `blocks a write outside the allowed paths` ✓
- `test_enforce` ✗
- `returns results ranked by relevance` ✓
- `test_search` ✗
- `uses the project's override before the default` ✓
- `test_override` ✗

## Test Location and Tools

- Follow the project's existing layout. Where there is none, mirror the source structure, so the test for a module is where a reader would look for it.
- Use the project's existing test runner. Do not add a second one.
- Give each test its own temp directory and remove it afterwards.
