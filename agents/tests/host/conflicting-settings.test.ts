/**
 * agents/tests/host/conflicting-settings.test.ts
 *
 * Tests for which of a project's settings count as switching the layer's
 * protection off. That the installer refuses on them is covered by
 * tests/acceptance/issue-085-agent-definitions.acceptance.test.ts.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { findConflictingSettings, HOST_LOCAL_SETTINGS_PATH } from '../../src/host/conflicting-settings.js';
import { DEFAULT_BRANCHES, DEFAULT_LANES, buildHostSettings, HOST_SETTINGS_PATH, mergeHostSettings } from '../../src/host/project-layer.js';

const CONTEXT = {
  projectRoot: '/work/project',
  reliedOnPaths: [join(homedir(), '.saor/state'), '/tools/saor/dist/host/scope-check.js'],
};

const find = (settings: Record<string, unknown>, path = HOST_SETTINGS_PATH): string[] =>
  findConflictingSettings(path, settings, CONTEXT);
const allowWrite = (...entries: string[]): Record<string, unknown> => ({ sandbox: { filesystem: { allowWrite: entries } } });

describe('findConflictingSettings', () => {
  it.each([
    ['disableAllHooks', { disableAllHooks: true }],
    ['sandbox.excludedCommands', { sandbox: { excludedCommands: ['docker *'] } }],
  ])('finds %s in either file, and names the file and the key', (key, settings) => {
    for (const path of [HOST_SETTINGS_PATH, HOST_LOCAL_SETTINGS_PATH]) {
      expect(find(settings, path)).toEqual([expect.stringContaining(`${path}: "${key}"`)]);
    }
  });

  it.each(['/', '//', '~', '~/', '~/**', '~/.saor', '~/.saor/state', '~/.saor/state/one', '../../tools', '/tools/saor/**', '//tools/saor/dist'])(
    'finds an allowWrite of %j, which reaches what the scope check relies on',
    (entry) => {
      expect(find(allowWrite('/tmp/build', entry))).toEqual([expect.stringContaining(`("${entry}")`)]);
    },
  );

  it.each(['/tmp/build', '~/.npm', './dist', '.', '~/.saor-other', '/tools/saor-other'])(
    'accepts an allowWrite of %j, which does not',
    (entry) => {
      expect(find(allowWrite(entry))).toEqual([]);
    },
  );

  it.each([
    ['sandbox.enabled', { enabled: false }],
    ['sandbox.failIfUnavailable', { failIfUnavailable: false }],
    ['sandbox.allowUnsandboxedCommands', { allowUnsandboxedCommands: true }],
  ])('finds %s in the local file, which wins, and not in the shared one, where the merge overwrites it', (key, sandbox) => {
    expect(find({ sandbox }, HOST_LOCAL_SETTINGS_PATH)).toEqual([expect.stringContaining(`"${key}"`)]);
    expect(find({ sandbox })).toEqual([]);
  });

  it('accepts settings that do not weaken anything, and ones of the wrong shape', () => {
    expect(find({ model: 'opus', disableAllHooks: false, sandbox: { excludedCommands: [] } })).toEqual([]);
    expect(find({ sandbox: 'on' })).toEqual([]);
    expect(find({ sandbox: { excludedCommands: 'docker', filesystem: [] } })).toEqual([]);
  });

  it('accepts what the installer itself writes, so a project can be installed into again', () => {
    const installed = mergeHostSettings(
      {},
      buildHostSettings({
        projectRoot: CONTEXT.projectRoot,
        projectId: 'sample',
        lanes: DEFAULT_LANES,
        branches: DEFAULT_BRANCHES,
        scopeCheckProgram: '/tools/saor/dist/host/scope-check.js',
        auditHookProgram: '/tools/saor/dist/host/audit-hook.js',
      }),
    );

    expect(find(installed)).toEqual([]);
    expect(find(installed, HOST_LOCAL_SETTINGS_PATH)).toEqual([]);
  });
});
