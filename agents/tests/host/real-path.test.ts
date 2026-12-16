/**
 * agents/tests/host/real-path.test.ts
 *
 * Tests for finding what a path really names, on a real directory tree.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { linkOnTheWayTo, realPathOf } from '../../src/host/real-path.js';

const AGENTS_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('real paths', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-real-path-')));
    mkdirSync(join(root, 'real/inner'), { recursive: true });
    symlinkSync(join(root, 'real'), join(root, 'link'));
    symlinkSync(join(root, 'gone'), join(root, 'dangling'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('follows links, also for a file that does not exist yet', () => {
    expect(realPathOf(join(root, 'link/inner'))).toBe(join(root, 'real/inner'));
    expect(realPathOf(join(root, 'link/new/file.ts'))).toBe(join(root, 'real/new/file.ts'));
  });

  it('refuses a link that leads nowhere', () => {
    expect(() => realPathOf(join(root, 'dangling/file.ts'))).toThrow('symbolic link that cannot be followed');
  });

  it('names the first link on the way to a path, the path itself included', () => {
    expect(linkOnTheWayTo(root, 'link/inner/file.ts')).toBe('link');
    expect(linkOnTheWayTo(root, 'dangling')).toBe('dangling');
    expect(linkOnTheWayTo(root, 'real/inner/new.ts')).toBeUndefined();
  });

  it('knows a started program by its real path, when it or a directory above it is a link, with and without its ending', () => {
    const module = pathToFileURL(join(AGENTS_PACKAGE, 'src/host/real-path.ts')).href;
    const program = join(root, 'real/program.js');
    writeFileSync(program, `import { isStartedProgram } from ${JSON.stringify(module)};\nconsole.log(isStartedProgram(import.meta.url), isStartedProgram(${JSON.stringify(module)}));\n`);
    symlinkSync(program, join(root, 'program-link.js'));
    writeFileSync(join(root, 'real/package.json'), '{"type":"module"}');

    for (const started of [program, join(root, 'link/program.js'), join(root, 'program-link.js'), join(root, 'real/program'), join(root, 'link/program')]) {
      expect(execFileSync(process.execPath, [started], { encoding: 'utf8' }).trim()).toBe('true false');
    }
  });
});
