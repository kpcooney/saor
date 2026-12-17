/**
 * agents/src/host/prune-audit.ts
 *
 * Removes old days from a project's audit trail and token record
 * (issue #112, ADR-016). The trail holds what agents say to each other, and
 * masking does not catch every secret, so it is not kept forever.
 *
 * Both are one file per day, and whole files are removed: nothing in the trail
 * is ever rewritten. What was removed is noted beside it, so that a gap is
 * explained.
 *
 * The session launcher (./session.ts) prunes when it starts. As a program:
 *
 *     node dist/host/prune-audit.js <project-root> [--older-than <days> | --all]
 *
 * With neither flag it applies the project's own setting.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { appendJsonLine, AUDIT_DIRECTORY } from './jsonl-audit-logger.js';
import { isStartedProgram, linkOnTheWayTo } from './real-path.js';
import { USAGE_DIRECTORY } from './token-usage.js';

/** How long the trail is kept when a project does not say. */
export const DEFAULT_RETENTION_DAYS = 30;

/** Where a project sets its own limit. Under `.saor/`, which no agent can write to. */
export const LAYER_CONFIG_PATH = '.saor/config.json';

/** The note of what was removed. Outside the trail's directory, so it is neither read as events nor pruned. */
export const REMOVED_DAYS_PATH = '.sdlc/audit-removed.jsonl';

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One pruning: when it was, the days it removed, and why. */
export interface RemovedDays {
  readonly timestamp: string;
  /** `YYYY-MM-DD`, oldest first. */
  readonly days: readonly string[];
  readonly reason: string;
}

/**
 * How many days a project keeps its trail, or `"never"` to keep it all.
 * Throws when the setting cannot be understood: a guess could remove something
 * the project meant to keep.
 */
export function retentionOf(projectRoot: string): number | 'never' {
  const path = join(projectRoot, LAYER_CONFIG_PATH);
  if (!existsSync(path)) {
    return DEFAULT_RETENTION_DAYS;
  }
  const config: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error(`${LAYER_CONFIG_PATH} has to hold an object`);
  }
  const value = (config as Record<string, unknown>)['auditRetentionDays'] ?? DEFAULT_RETENTION_DAYS;
  if (value === 'never' || isDayCount(value)) {
    return value;
  }
  throw new Error(`"auditRetentionDays" in ${LAYER_CONFIG_PATH} has to be a whole number of days, 1 or more, or "never"`);
}

function isDayCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Remove the days older than a number of days. Returns the days removed, oldest first. */
export function pruneAudit(projectRoot: string, olderThanDays: number, now: Date = new Date()): string[] {
  if (!isDayCount(olderThanDays)) {
    throw new Error('the number of days has to be a whole number, 1 or more');
  }
  // Compared as text: a file is named for its day in UTC, and so is this.
  const limit = new Date(Math.max(0, now.getTime() - olderThanDays * DAY_MS)).toISOString().slice(0, 10);
  return removeDays(projectRoot, (day) => day < limit, `older than ${olderThanDays} days`, now);
}

/** Remove the whole trail, today included. Returns the days removed, oldest first. */
export function clearAudit(projectRoot: string, now: Date = new Date()): string[] {
  return removeDays(projectRoot, () => true, 'cleared on request', now);
}

/** Apply a project's own setting. Returns the days removed, oldest first. */
export function pruneBySetting(projectRoot: string, now: Date = new Date()): string[] {
  const retention = retentionOf(projectRoot);
  return retention === 'never' ? [] : pruneAudit(projectRoot, retention, now);
}

function removeDays(projectRoot: string, isRemoved: (day: string) => boolean, reason: string, now: Date): string[] {
  const removed = new Set<string>();
  try {
    for (const directory of [AUDIT_DIRECTORY, USAGE_DIRECTORY]) {
      // Through a link, these could be another project's files.
      const link = linkOnTheWayTo(projectRoot, directory);
      if (link !== undefined) {
        throw new Error(`${link} is a symbolic link, so nothing was removed through it`);
      }
      for (const { name, day } of dayFilesIn(join(projectRoot, directory))) {
        if (isRemoved(day)) {
          rmSync(join(projectRoot, directory, name));
          removed.add(day);
        }
      }
    }
  } finally {
    // Also when a later file could not be removed: these are gone.
    if (removed.size > 0) {
      noteRemoved(projectRoot, { timestamp: now.toISOString(), days: [...removed].sort(), reason });
    }
  }
  return [...removed].sort();
}

/** The files in a directory that are named for a day. Anything else there is left alone. */
function dayFilesIn(directory: string): { name: string; day: string }[] {
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory).flatMap((name) => {
    const day = DAY_FILE.exec(name)?.[1];
    return day !== undefined ? [{ name, day }] : [];
  });
}

function noteRemoved(projectRoot: string, note: RemovedDays): void {
  const path = join(projectRoot, REMOVED_DAYS_PATH);
  mkdirSync(dirname(path), { recursive: true });
  appendJsonLine(path, JSON.stringify(note));
}

/** Every day ever removed from a project's trail, oldest first. A line that cannot be read is skipped. */
export function removedDaysOf(projectRoot: string): string[] {
  const path = join(projectRoot, REMOVED_DAYS_PATH);
  if (!existsSync(path)) {
    return [];
  }
  const days = readFileSync(path, 'utf8').split('\n').flatMap((line) => {
    try {
      return line.length > 0 ? (JSON.parse(line) as RemovedDays).days : [];
    } catch {
      return [];
    }
  });
  return [...new Set(days)].sort();
}

const USAGE = 'usage: prune-audit <project-root> [--older-than <days> | --all]';

function main(argv: readonly string[]): void {
  const [projectRoot, flag, value, ...rest] = argv;
  if (projectRoot === undefined || projectRoot.startsWith('-') || rest.length > 0) {
    throw new Error(USAGE);
  }
  const root = resolve(projectRoot);
  const removed = removeAsAsked(root, flag, value);
  console.log(removed.length > 0 ? `removed ${removed.length} day(s) of the audit trail: ${removed.join(', ')}` : 'nothing to remove');
}

/** Anything not understood is refused: a mistyped flag must not remove more than was meant. */
function removeAsAsked(root: string, flag: string | undefined, value: string | undefined): string[] {
  if (flag === undefined) {
    return pruneBySetting(root);
  }
  if (flag === '--all' && value === undefined) {
    return clearAudit(root);
  }
  if (flag === '--older-than' && value !== undefined && /^\d+$/.test(value)) {
    return pruneAudit(root, Number(value));
  }
  throw new Error(USAGE);
}

if (isStartedProgram(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`prune-audit: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
