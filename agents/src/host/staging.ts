/**
 * agents/src/host/staging.ts
 *
 * The staging directory of a task (issue #88, ADR-014): a git-ignored place
 * for working material that is neither a permanent document nor a message.
 * One directory per task, keyed by issue number: `.staging/<issue>/`.
 *
 * It is plain files on purpose. ADR-014 leaves a database-backed staging area
 * out of the first test.
 *
 * As a program:
 *
 *     node dist/host/staging.js open  <project-root> <issue>
 *     node dist/host/staging.js list  <project-root> <issue>
 *     node dist/host/staging.js close <project-root> <issue>
 *
 * `close` removes the directory and prints what was in it. Promoting anything
 * that should outlive the task is settled before it: agents move decisions to
 * an ADR, and the person decides which proposed follow-ups become issues. This
 * program cannot tell whether that was done, which is why it says what it
 * removed.
 *
 * See standards/process-standards/handoff-format.md.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { isStartedProgram, linkOnTheWayTo } from './real-path.js';

/** Where staging directories are kept, relative to the project root. */
export const STAGING_DIRECTORY = '.staging';

/** The staging directory of an issue, relative to the project root. */
export function stagingPathFor(issue: string): string {
  if (!/^\d+$/.test(issue)) {
    throw new Error(`an issue number is digits only, got "${issue}"`);
  }
  return `${STAGING_DIRECTORY}/${issue}`;
}

/**
 * Create the staging directory of an issue and make sure git ignores it.
 * Returns its project-relative path. Does nothing to one that already exists.
 */
export function openStaging(projectRoot: string, issue: string): string {
  const relativePath = stagingPathFor(issue);
  const root = realpathSync(resolve(projectRoot));
  refuseLink(root, relativePath);
  ignoreStaging(root);
  mkdirSync(join(root, relativePath), { recursive: true });
  return relativePath;
}

/**
 * The files in an issue's staging directory, relative to it, sorted. Empty
 * when there is none. A symbolic link is listed as itself and not followed:
 * what it leads to is not in the directory.
 */
export function listStaging(projectRoot: string, issue: string): string[] {
  const root = realpathSync(resolve(projectRoot));
  const relativePath = stagingPathFor(issue);
  refuseLink(root, relativePath);
  const directory = join(root, relativePath);
  if (!existsSync(directory)) {
    return [];
  }
  return filesIn(directory).sort();
}

/** Every file under a directory. Walked here because Node's own recursive listing follows links. */
function filesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesIn(join(directory, entry.name)).map((path) => `${entry.name}/${path}`) : [entry.name],
  );
}

/**
 * Remove an issue's staging directory. Returns the files that were in it.
 * Other issues' directories are left alone.
 */
export function closeStaging(projectRoot: string, issue: string): string[] {
  const root = realpathSync(resolve(projectRoot));
  const removed = listStaging(root, issue);
  rmSync(join(root, stagingPathFor(issue)), { recursive: true, force: true });
  return removed;
}

/** Make sure git ignores `.staging/`. Returns whether `.gitignore` was changed. */
export function ignoreStaging(projectRoot: string): boolean {
  refuseLink(projectRoot, '.gitignore');
  const path = join(projectRoot, '.gitignore');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const entry = `${STAGING_DIRECTORY}/`;
  if (current.split('\n').some((line) => line.trim() === entry || line.trim() === STAGING_DIRECTORY)) {
    return false;
  }
  writeFileSync(path, `${current}${current.length === 0 || current.endsWith('\n') ? '' : '\n'}${entry}\n`, 'utf8');
  return true;
}

/** A path that goes through a link could send a create, a write or a remove somewhere else. */
function refuseLink(root: string, relativePath: string): void {
  const link = linkOnTheWayTo(root, relativePath);
  if (link !== undefined) {
    throw new Error(`${link} is a symbolic link; refusing to go through it`);
  }
}

function main(argv: readonly string[]): void {
  const [command, projectRoot, issue] = argv;
  try {
    if (projectRoot === undefined || issue === undefined) {
      throw new Error('usage: staging open|list|close <project-root> <issue>');
    }
    if (command === 'open') {
      console.log(`opened ${openStaging(projectRoot, issue)}/`);
    } else if (command === 'list') {
      console.log(listStaging(projectRoot, issue).join('\n') || '(empty)');
    } else if (command === 'close') {
      const removed = closeStaging(projectRoot, issue);
      console.log(removed.length > 0 ? `removed ${stagingPathFor(issue)}/ with:\n${removed.join('\n')}` : `nothing to remove at ${stagingPathFor(issue)}/`);
    } else {
      throw new Error(`unknown command "${String(command)}"; expected open, list or close`);
    }
  } catch (error) {
    console.error(`staging: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (isStartedProgram(import.meta.url)) {
  main(process.argv.slice(2));
}
