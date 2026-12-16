/**
 * agents/tests/host/staging.test.ts
 *
 * Tests for a task's staging directory, on a real filesystem.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeStaging, listStaging, openStaging, stagingPathFor } from '../../src/host/staging.js';

describe('staging directory', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-staging-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const put = (relativePath: string, content = 'x'): void => {
    mkdirSync(join(root, relativePath, '..'), { recursive: true });
    writeFileSync(join(root, relativePath), content);
  };

  it('is keyed by issue number', () => {
    expect(stagingPathFor('88')).toBe('.staging/88');
  });

  it.each(['', '88/..', '../88', 'abc', '8 8', '#88'])('refuses %j as an issue number', (issue) => {
    expect(() => stagingPathFor(issue)).toThrow(/digits only/);
    expect(() => openStaging(root, issue)).toThrow(/digits only/);
    expect(() => closeStaging(root, issue)).toThrow(/digits only/);
  });

  it('opens a directory for the issue and has git ignore it', () => {
    expect(openStaging(root, '88')).toBe('.staging/88');

    expect(existsSync(join(root, '.staging/88'))).toBe(true);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('.staging/\n');
  });

  it('adds to an existing .gitignore once, keeping what is there', () => {
    writeFileSync(join(root, '.gitignore'), 'node_modules/');

    openStaging(root, '88');
    openStaging(root, '89');

    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('node_modules/\n.staging/\n');
  });

  it('leaves what is already in the directory when opened again', () => {
    openStaging(root, '88');
    put('.staging/88/notes.md', 'kept');

    openStaging(root, '88');

    expect(readFileSync(join(root, '.staging/88/notes.md'), 'utf8')).toBe('kept');
  });

  it('lists the files of one issue, nested ones included', () => {
    put('.staging/88/notes.md');
    put('.staging/88/tried/first.md');
    put('.staging/89/other.md');

    expect(listStaging(root, '88')).toEqual(['notes.md', 'tried/first.md']);
    expect(listStaging(root, '90')).toEqual([]);
  });

  it('clears one issue on close, says what it removed, and leaves the others', () => {
    put('.staging/88/notes.md');
    put('.staging/88/tried/first.md');
    put('.staging/89/other.md');

    expect(closeStaging(root, '88')).toEqual(['notes.md', 'tried/first.md']);

    expect(existsSync(join(root, '.staging/88'))).toBe(false);
    expect(existsSync(join(root, '.staging/89/other.md'))).toBe(true);
    expect(closeStaging(root, '88')).toEqual([]);
  });

  it('refuses a staging directory that is a link, and removes nothing through it', () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'saor-staging-outside-')));
    writeFileSync(join(outside, 'precious.md'), 'keep');
    mkdirSync(join(root, '.staging'));
    symlinkSync(outside, join(root, '.staging/88'));

    expect(() => closeStaging(root, '88')).toThrow(/symbolic link/);
    expect(existsSync(join(outside, 'precious.md'))).toBe(true);

    rmSync(join(root, '.staging'), { recursive: true });
    symlinkSync(outside, join(root, '.staging'));
    expect(() => openStaging(root, '88')).toThrow(/symbolic link/);
    expect(existsSync(join(outside, '88'))).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });

  it('refuses to open or list an issue directory that is a link', () => {
    mkdirSync(join(root, 'elsewhere'));
    mkdirSync(join(root, '.staging'));
    symlinkSync(join(root, 'elsewhere'), join(root, '.staging/88'));

    expect(() => openStaging(root, '88')).toThrow('.staging/88 is a symbolic link');
    expect(() => listStaging(root, '88')).toThrow('.staging/88 is a symbolic link');
  });

  it('lists a link in the directory as itself, and removes it without touching what it leads to', () => {
    openStaging(root, '88');
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'elsewhere/precious.md'), 'keep');
    symlinkSync(join(root, 'elsewhere'), join(root, '.staging/88/out'));
    symlinkSync('.', join(root, '.staging/88/loop'));

    expect(listStaging(root, '88')).toEqual(['loop', 'out']);
    expect(closeStaging(root, '88')).toEqual(['loop', 'out']);
    expect(existsSync(join(root, '.staging/88'))).toBe(false);
    expect(readFileSync(join(root, 'elsewhere/precious.md'), 'utf8')).toBe('keep');
  });

  it('does not write .gitignore through a link, and creates nothing', () => {
    writeFileSync(join(root, 'shared-ignore'), 'node_modules/\n');
    rmSync(join(root, '.gitignore'), { force: true });
    symlinkSync('shared-ignore', join(root, '.gitignore'));

    expect(() => openStaging(root, '88')).toThrow('.gitignore is a symbolic link');
    expect(readFileSync(join(root, 'shared-ignore'), 'utf8')).toBe('node_modules/\n');
    expect(existsSync(join(root, '.staging'))).toBe(false);
  });
});
