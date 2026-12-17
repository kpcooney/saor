/**
 * agents/tests/host/started-programs.test.ts
 *
 * The layer's programs do their work when they are started through a symbolic
 * link. One that fails to see it was started exits quietly having done
 * nothing, which no test of its functions can notice. They are compiled to a
 * temporary directory, so this does not depend on a build.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const AGENTS_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('a program started through a symbolic link', () => {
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

  it.each([
    ['install', 'expected a project root'],
    ['session', 'expected a project root'],
    ['audit-report', 'expected a project root'],
    ['staging', 'usage: staging'],
    ['prune-audit', 'usage: prune-audit'],
  ])('%s runs, and says what it needs', (program, message) => {
    for (const through of ['dist', 'link']) {
      const result = spawnSync(process.execPath, [join(directory, through, 'host', `${program}.js`)], { encoding: 'utf8' });

      expect(result.stderr).toContain(message);
      expect(result.status).toBe(1);
    }
  });
});
