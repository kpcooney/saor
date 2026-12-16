/**
 * agents/src/host/issue-branch.ts
 *
 * The issue a project's checked-out branch names. A branch is named
 * `{issue-number}/{short-description}`, and one branch is one task, so this is
 * what audit events and token use are kept per (issue #87).
 */

import { readBranchState } from '../git/branch-state.js';
import { readTextFileOrUndefined } from '../git/system-git.js';

/** `#87` for a branch named `87/audit-hook`; `undefined` for any other. */
export function issueOfBranch(projectRoot: string): string | undefined {
  const branch = readBranchState(projectRoot, readTextFileOrUndefined);
  const issue = branch.kind === 'branch' ? /^(\d+)\//.exec(branch.name)?.[1] : undefined;
  return issue !== undefined ? `#${issue}` : undefined;
}
