/**
 * agents/src/host/shell-changes.ts
 *
 * Finds out which files a shell command changed, so a change outside the
 * calling agent's file scope can be audited and reported.
 *
 * Why this exists. In the standalone application each agent's shell ran in an
 * OS sandbox built from that agent's own file scope (ADR-010). A host harness
 * has one sandbox for the whole session, shared by every sub-agent, so its
 * writable area is the union of their scopes: through the shell, one agent can
 * write where only another is meant to. The host layer therefore checks after
 * the fact. This is **detection, not prevention** — the write has already
 * happened when it is noticed. See docs/architecture/host-layer-port-map.md,
 * Section 5, decision 1.
 *
 * How. A snapshot of the working tree is taken before the command and another
 * after it, and the two are compared:
 *
 *   - Every path git reports as modified, staged, deleted or untracked is
 *     recorded with a hash of its content.
 *   - The commit HEAD points at is recorded too. A command that edits a file
 *     and commits it leaves the file clean, so the paths that differ between
 *     the two commits are compared as well. A committed rename counts as two
 *     paths, the one that went and the one that came.
 *
 * A path counts as changed when its content differs between the snapshots. A
 * file that was already modified before the command and is committed unchanged
 * by it has not changed.
 *
 * Limits:
 *
 *   - **Ignored files are not seen.** Build output and dependencies are
 *     ignored by git on purpose, and that is what keeps a build from being
 *     reported. A write to any other ignored path is missed.
 *   - **Not a git repository, no detection.** `takeSnapshot` returns
 *     `undefined` and the command goes unchecked.
 *   - **Overlapping commands are not told apart.** If two agents' commands run
 *     at the same time, a change made by one can be attributed to the other.
 *   - **A change that is undone within the same command leaves no trace.**
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fileIsInScope } from '../hooks/scope-enforcement.js';

/** A full commit id: 40 hex characters, or 64 in a SHA-256 repository. */
export const COMMIT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Recorded in place of a hash for a path that does not exist as a file. */
const ABSENT = 'absent';

/** The state of a project's working tree at one moment. */
export interface WorkingTreeSnapshot {
  /** The commit HEAD points at, or `undefined` before the first commit. */
  readonly head?: string;
  /**
   * Content hash of every path git reports as not clean, keyed by
   * project-relative path. A deleted path is recorded as absent.
   */
  readonly files: Readonly<Record<string, string>>;
}

/** Reads what the comparison needs from a project. Injected for tests. */
export interface WorkingTree {
  /** Take a snapshot, or `undefined` when the project is not a git repository. */
  takeSnapshot(): WorkingTreeSnapshot | undefined;
  /** Hash of a path's current content, or the absent marker. */
  hashOf(relativePath: string): string;
  /** Paths that differ between two commits. `from` is `undefined` before the first commit. */
  pathsChangedBetween(from: string | undefined, to: string): readonly string[];
}

/**
 * The paths whose content differs between two snapshots of the same project.
 * Sorted, project-relative.
 */
export function changedPaths(
  before: WorkingTreeSnapshot,
  after: WorkingTreeSnapshot,
  tree: Pick<WorkingTree, 'hashOf' | 'pathsChangedBetween'>,
): string[] {
  const committed =
    after.head !== undefined && after.head !== before.head
      ? tree.pathsChangedBetween(before.head, after.head)
      : [];

  const candidates = new Set([
    ...Object.keys(before.files),
    ...Object.keys(after.files),
    ...committed,
  ]);

  const changed: string[] = [];
  for (const path of candidates) {
    const hashBefore = before.files[path];
    if (hashBefore === undefined) {
      // Clean before the command, and now either not clean or different in the
      // new commit: its content changed.
      changed.push(path);
      continue;
    }
    // Not clean before. It changed only if its content is different now —
    // being committed, or staged, does not change a file.
    const hashAfter = after.files[path] ?? tree.hashOf(path);
    if (hashAfter !== hashBefore) {
      changed.push(path);
    }
  }
  return changed.sort();
}

/**
 * The changed paths that fall outside an agent's file scope. `fileGlobs` are
 * the agent's `scope.files`; an empty list means every change is outside it.
 */
export function pathsOutsideScope(
  paths: readonly string[],
  fileGlobs: readonly string[],
  projectRoot: string,
): string[] {
  return paths.filter((path) => !fileIsInScope(path, fileGlobs, projectRoot));
}

/**
 * The environment git runs in: every variable that tells git *which
 * repository* to act on is removed, so the commands below act on the project
 * they are pointed at even when the hook is started from inside a git
 * operation that exported them.
 */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
  ]) {
    delete environment[name];
  }
  return environment;
}

/** A {@link WorkingTree} that reads a real project through git. */
export function gitWorkingTree(projectRoot: string): WorkingTree {
  const environment = gitEnvironment();
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: projectRoot,
      env: environment,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
  const gitOrUndefined = (...args: string[]): string | undefined => {
    try {
      return git(...args);
    } catch {
      return undefined;
    }
  };

  const hashOf = (relativePath: string): string => {
    try {
      return createHash('sha256').update(readFileSync(join(projectRoot, relativePath))).digest('hex');
    } catch {
      // Missing, or a directory (a nested repository shows up as one path).
      return ABSENT;
    }
  };

  return {
    hashOf,

    takeSnapshot(): WorkingTreeSnapshot | undefined {
      if (gitOrUndefined('rev-parse', '--is-inside-work-tree')?.trim() !== 'true') {
        return undefined;
      }
      const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
      const files: Record<string, string> = {};
      for (const path of pathsInPorcelainStatus(status)) {
        files[path] = hashOf(path);
      }
      const head = gitOrUndefined('rev-parse', '--verify', '--quiet', 'HEAD')?.trim();
      return { files, ...(head !== undefined && head.length > 0 ? { head } : {}) };
    },

    pathsChangedBetween(from: string | undefined, to: string): readonly string[] {
      // Both ids become git arguments. One that is not a commit id could be
      // read by git as an option, so it is refused here, whatever its source.
      for (const id of [from, to]) {
        if (id !== undefined && !COMMIT_ID_PATTERN.test(id)) {
          throw new Error('a snapshot names something that is not a commit id');
        }
      }
      // `--no-renames`: git otherwise reports a renamed file under its new
      // path only, which would hide that the old path is gone.
      const listing =
        from === undefined
          ? git('ls-tree', '-r', '--name-only', '-z', to)
          : git('diff', '--name-only', '--no-renames', '-z', from, to, '--');
      return listing.split('\0').filter((path) => path.length > 0);
    },
  };
}

/**
 * Every path named in `git status --porcelain=v1 -z` output. Each entry is two
 * status characters, a space, and a path; a rename or copy is followed by a
 * second entry holding the path it came from, and both are returned.
 */
export function pathsInPorcelainStatus(status: string): string[] {
  const fields = status.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field === undefined || field.length < 4) {
      continue;
    }
    paths.push(field.slice(3));
    const indexStatus = field[0];
    if (indexStatus === 'R' || indexStatus === 'C') {
      const origin = fields[index + 1];
      if (origin !== undefined && origin.length > 0) {
        paths.push(origin);
      }
      index += 1;
    }
  }
  return paths;
}
