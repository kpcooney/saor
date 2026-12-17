/**
 * agents/tests/host/started-programs.test.ts
 *
 * The layer's programs do their work when they are started through a symbolic
 * link. One that fails to see it was started exits quietly having done
 * nothing, which no test of its functions can notice. They are compiled to a
 * temporary directory, so this does not depend on a build.
 *
 * The arguments of `prune-audit` are tested here too, because it deletes what
 * it is told to.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createHostProject, type HostProject } from '../support/host-project.js';

const AGENTS_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('the programs of the layer', () => {
  let directory: string;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'saor-programs-'));
    const compiler = join(AGENTS_PACKAGE, 'node_modules/typescript/bin/tsc');
    execFileSync(process.execPath, [compiler, '-p', AGENTS_PACKAGE, '--outDir', join(directory, 'dist')]);
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    symlinkSync(join(AGENTS_PACKAGE, 'node_modules'), join(directory, 'node_modules'));
    symlinkSync(join(directory, 'dist'), join(directory, 'link'));
  }, 60_000);

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  describe('prune-audit', () => {
    const TODAY = new Date().toISOString().slice(0, 10);
    const ALL_DAYS = ['2020-01-01.jsonl', `${TODAY}.jsonl`];
    let project: HostProject;

    beforeEach(() => {
      project = createHostProject({ ignoreLayerState: true });
      ALL_DAYS.forEach((name) => project.write(`.sdlc/audit/${name}`, '{}\n'));
    });

    afterEach(() => {
      project?.remove();
    });

    const prune = (...args: string[]) => spawnSync(process.execPath, [join(directory, 'dist/host/prune-audit.js'), ...args], { encoding: 'utf8' });
    const daysLeft = (): string[] => readdirSync(project.pathOf('.sdlc/audit')).sort();

    it.each([['--al'], ['--ALL'], ['--older-than'], ['--older-than', 'x'], ['--older-than', '0'], ['--older-than', '-1'], ['--all', 'now'], ['--older-than', '5', '--all']])(
      'refuses %s %s %s, and removes nothing',
      (...flags) => {
        expect(prune(project.root, ...flags).status).toBe(1);
        expect(daysLeft()).toEqual(ALL_DAYS);
      },
    );

    it('applies the setting without a flag, and the limit it is given with one', () => {
      project.write('.saor/config.json', '{"auditRetentionDays": "never"}');
      expect(prune(project.root).stdout).toContain('nothing to remove');
      expect(daysLeft()).toEqual(ALL_DAYS);

      expect(prune(project.root, '--older-than', '5').stdout).toContain('2020-01-01');
      expect(daysLeft()).toEqual([`${TODAY}.jsonl`]);
    });

    it('clears everything with --all', () => {
      expect(prune(project.root, '--all').status).toBe(0);
      expect(daysLeft()).toEqual([]);
    });

    it('refuses a directory that holds no audit trail', () => {
      const result = prune(`${project.root}-mistyped`, '--all');

      expect(result.stderr).toContain('not a project with an audit trail');
      expect(result.status).toBe(1);
    });
  });

  it.each([
    ['install', 'expected a project root'],
    ['session', 'expected a project root'],
    ['audit-report', 'expected a project root'],
    ['staging', 'usage: staging'],
    ['prune-audit', 'usage: prune-audit'],
  ])('%s runs when started through a symbolic link, and says what it needs', (program, message) => {
    for (const through of ['dist', 'link']) {
      const result = spawnSync(process.execPath, [join(directory, through, 'host', `${program}.js`)], { encoding: 'utf8' });

      expect(result.stderr).toContain(message);
      expect(result.status).toBe(1);
    }
  });
});
