/**
 * agents/src/host/conflicting-settings.ts
 *
 * Finds the settings a project already has that would switch the host layer's
 * protection off. The installer (./install.ts) refuses when there are any: it
 * merges into a project's settings, so keeping one of these would leave a
 * project that looks protected and is not.
 *
 * Only the project's own two settings files are read. A setting in the
 * person's own settings (`~/.claude/settings.json`) or an organization's has
 * the same effect and is not looked for, and neither is an `Edit(...)` allow
 * rule, which also widens what the sandboxed shell may write.
 *
 * The key names are the host's, as documented at
 * https://code.claude.com/docs/en/settings-reference (read 2026-12-16).
 */

import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';

import { HOST_SETTINGS_PATH } from './project-layer.js';
import { realPathOf } from './real-path.js';
import { HOOK_INPUT_LOG_VARIABLE, STATE_DIR_VARIABLE } from './scope-check-runner.js';

/** The host's per-person settings file for a project. It takes precedence over the shared one. */
export const HOST_LOCAL_SETTINGS_PATH = '.claude/settings.local.json';

/** What the check needs to know about the project and the layer. */
export interface ConflictContext {
  readonly projectRoot: string;
  /**
   * Absolute paths outside the project that the scope check and the audit hook rely on. No
   * sandbox rule denies the shell writes to them, so nothing may allow it.
   */
  readonly reliedOnPaths: readonly string[];
}

/**
 * The settings in one file that would switch protection off, each as a line
 * that names the key and says what it does. Empty when there are none.
 */
export function findConflictingSettings(
  settingsPath: string,
  settings: Readonly<Record<string, unknown>>,
  context: ConflictContext,
): string[] {
  const conflicts: string[] = [];
  const report = (key: string, effect: string): void => {
    conflicts.push(`${settingsPath}: "${key}" ${effect}`);
  };

  if (settings['disableAllHooks'] === true) {
    report('disableAllHooks', 'stops every hook, so nothing would be checked or recorded');
  }

  const sandbox = asRecord(settings['sandbox']);
  if (asStrings(sandbox['excludedCommands']).length > 0) {
    report('sandbox.excludedCommands', 'runs the commands it lists outside the sandbox');
  }
  for (const entry of asStrings(asRecord(sandbox['filesystem'])['allowWrite'])) {
    const allowed = spellingsOf(resolveSandboxPath(entry, context.projectRoot));
    const reliedOn = context.reliedOnPaths.flatMap(spellingsOf);
    if (allowed.some((one) => reliedOn.some((path) => contains(one, path) || contains(path, one)))) {
      report('sandbox.filesystem.allowWrite', `lets the shell write to files the scope check or the audit hook relies on ("${entry}")`);
    }
  }

  const environment = asRecord(settings['env']);
  if (environment[STATE_DIR_VARIABLE] !== undefined) {
    report(`env.${STATE_DIR_VARIABLE}`, 'moves the records the scope check compares against, which the shell must not be able to write');
  }
  if (environment[HOOK_INPUT_LOG_VARIABLE] !== undefined) {
    report(`env.${HOOK_INPUT_LOG_VARIABLE}`, 'copies every tool call, secrets included, to a file');
  }

  // The merge overwrites these three in the shared file. The local file is
  // not merged into, and wins over the shared one.
  if (settingsPath !== HOST_SETTINGS_PATH) {
    if (sandbox['enabled'] === false) {
      report('sandbox.enabled', 'turns the sandbox off');
    }
    if (sandbox['failIfUnavailable'] === false) {
      report('sandbox.failIfUnavailable', 'runs commands without the sandbox when it cannot start');
    }
    if (sandbox['allowUnsandboxedCommands'] === true) {
      report('sandbox.allowUnsandboxedCommands', 'lets a command be retried outside the sandbox');
    }
  }
  return conflicts;
}

/**
 * A path as written, and the path it really names where that can be found.
 * Both count: a write to either can replace what is there.
 */
function spellingsOf(path: string): string[] {
  try {
    return [path, realPathOf(path)];
  } catch {
    return [path];
  }
}

/**
 * A sandbox path as the host reads it in a project's settings. From the first
 * part with a wildcard on it is left out, so the directory the pattern starts
 * in stands for everything it could match.
 */
function resolveSandboxPath(entry: string, projectRoot: string): string {
  const parts = entry.split('/');
  const wildcard = parts.findIndex((part) => /[*?[{]/.test(part));
  const path = wildcard < 0 ? entry : `${parts.slice(0, wildcard).join('/')}${wildcard === 0 ? '' : '/'}`;
  if (path === '~' || path.startsWith('~/')) {
    return resolve(homedir(), `.${path.slice(1)}`);
  }
  return resolve(projectRoot, path.replace(/^\/+/, '/'));
}

/** Whether `inner` is `outer` or somewhere below it. */
export function contains(outer: string, inner: string): boolean {
  const path = relative(outer, inner);
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
