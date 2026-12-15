/**
 * agents/tests/host/shell-changes.test.ts
 *
 * Tests for working-tree change detection, against a real git repository: the
 * question each one asks is "after a shell command did this, which paths are
 * reported as changed?".
 */

import { rmSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  changedPaths,
  gitWorkingTree,
  pathsInPorcelainStatus,
  pathsOutsideScope,
  type WorkingTree,
  type WorkingTreeSnapshot,
} from '../../src/host/shell-changes.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

describe('shell change detection', () => {
  let project: HostProject;
  let tree: WorkingTree;

  beforeEach(() => {
    project = createHostProject();
    tree = gitWorkingTree(project.root);
  });

  afterEach(() => {
    project?.remove();
  });

  function snapshot(): WorkingTreeSnapshot {
    const taken = tree.takeSnapshot();
    if (taken === undefined) {
      throw new Error('expected a git repository');
    }
    return taken;
  }

  /** The paths reported as changed by whatever `command` does. */
  function changedBy(command: () => void): string[] {
    const before = snapshot();
    command();
    return changedPaths(before, snapshot(), tree);
  }

  it('reports nothing when nothing changed', () => {
    expect(changedBy(() => undefined)).toEqual([]);
  });

  it('reports a modified file, a new file and a deleted file', () => {
    const changed = changedBy(() => {
      project.write('src/app.ts', 'export const answer = 42;\n');
      project.write('src/new.ts', 'export {};\n');
      rmSync(project.pathOf('docs/design.md'));
    });

    expect(changed).toEqual(['docs/design.md', 'src/app.ts', 'src/new.ts']);
  });

  it('reports a file that was edited and staged', () => {
    const changed = changedBy(() => {
      project.write('tests/app.test.ts', '// expects 41\n');
      project.git('add', 'tests/app.test.ts');
    });

    expect(changed).toEqual(['tests/app.test.ts']);
  });

  it('reports a file that was edited and committed, though the tree is clean again', () => {
    const changed = changedBy(() => {
      project.write('tests/app.test.ts', '// expects 41\n');
      project.git('commit', '-q', '-am', 'weaken the test');
    });

    expect(changed).toEqual(['tests/app.test.ts']);
    expect(project.git('status', '--porcelain')).toBe('');
  });

  it('does not report a file that was already modified and is only committed', () => {
    project.write('src/app.ts', 'export const answer = 42;\n');

    const changed = changedBy(() => {
      project.git('commit', '-q', '-am', 'commit the earlier edit');
    });

    expect(changed).toEqual([]);
  });

  it('reports a second edit to a file that was already modified', () => {
    project.write('src/app.ts', 'export const answer = 42;\n');

    const changed = changedBy(() => {
      project.write('src/app.ts', 'export const answer = 43;\n');
    });

    expect(changed).toEqual(['src/app.ts']);
  });

  it('reports an earlier edit being reverted', () => {
    project.write('src/app.ts', 'export const answer = 42;\n');

    const changed = changedBy(() => {
      project.git('checkout', '--', 'src/app.ts');
    });

    expect(changed).toEqual(['src/app.ts']);
  });

  it('reports both names of a renamed file', () => {
    const changed = changedBy(() => {
      project.git('mv', 'src/app.ts', 'src/main.ts');
    });

    expect(changed).toEqual(['src/app.ts', 'src/main.ts']);
  });

  it('reports both names of a renamed file when the rename is committed', () => {
    const changed = changedBy(() => {
      project.git('mv', 'src/app.ts', 'src/main.ts');
      project.git('commit', '-q', '-m', 'rename');
    });

    expect(changed).toEqual(['src/app.ts', 'src/main.ts']);
  });

  it('refuses to compare against something that is not a commit id', () => {
    expect(() => tree.pathsChangedBetween('--output=/tmp/x', snapshot().head ?? '')).toThrow(/not a commit id/);
  });

  it('does not see a git-ignored file', () => {
    project.write('.gitignore', 'dist/\n');
    project.git('add', '.gitignore');
    project.git('commit', '-q', '-m', 'ignore build output');

    const changed = changedBy(() => {
      project.write('dist/app.js', 'built\n');
    });

    expect(changed).toEqual([]);
  });

  it('takes no snapshot where there is no git repository', () => {
    const plain = createHostProject({ withoutGit: true });
    try {
      expect(gitWorkingTree(plain.root).takeSnapshot()).toBeUndefined();
    } finally {
      plain.remove();
    }
  });

  it('sorts changed paths into those inside and outside a file scope', () => {
    const paths = ['docs/design.md', 'src/app.ts', 'tests/app.test.ts'];

    expect(pathsOutsideScope(paths, ['src/**'], project.root)).toEqual([
      'docs/design.md',
      'tests/app.test.ts',
    ]);
    expect(pathsOutsideScope(paths, [], project.root)).toEqual(paths);
    expect(pathsOutsideScope(paths, ['**'], project.root)).toEqual([]);
  });
});

describe('porcelain status parsing', () => {
  it('reads one path per entry and both paths of a rename', () => {
    const status = [' M src/app.ts', '?? src/new file.ts', 'R  src/main.ts', 'src/old.ts', 'D  docs/a.md', ''].join('\0');

    expect(pathsInPorcelainStatus(status)).toEqual([
      'src/app.ts',
      'src/new file.ts',
      'src/main.ts',
      'src/old.ts',
      'docs/a.md',
    ]);
  });

  it('reads nothing from empty output', () => {
    expect(pathsInPorcelainStatus('')).toEqual([]);
  });
});
