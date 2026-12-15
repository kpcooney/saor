/**
 * agents/tests/host/install.test.ts
 *
 * Tests for how the installer reads its command line. What an install writes
 * is covered by tests/acceptance/issue-085-agent-definitions.acceptance.test.ts.
 */

import { describe, expect, it } from 'vitest';

import { parseInstallArguments } from '../../src/host/install.js';

describe('parseInstallArguments', () => {
  it('reads a project root on its own, leaving every lane to its default', () => {
    expect(parseInstallArguments(['/project'])).toEqual({ projectRoot: '/project', lanes: {} });
  });

  it('collects each lane option, which may repeat, wherever the project root appears', () => {
    const options = parseInstallArguments([
      '--source', 'lib/**', '/project', '--source', 'bin/**', '--tests', 'spec/**', '--docs', 'notes/**',
    ]);

    expect(options).toEqual({
      projectRoot: '/project',
      lanes: { source: ['lib/**', 'bin/**'], tests: ['spec/**'], docs: ['notes/**'] },
    });
  });

  it('reads the branches and the project id', () => {
    expect(parseInstallArguments(['/project', '--branch', 'release/*', '--branch', '*/*', '--project-id', 'sample'])).toEqual({
      projectRoot: '/project',
      lanes: {},
      branches: ['release/*', '*/*'],
      projectId: 'sample',
    });
  });

  it.each([
    [[], /expected a project root/],
    [['/one', '/two'], /expected one project root/],
    [['/project', '--source'], /--source needs a value/],
    [['/project', '--source', '--tests', 'spec/**'], /--source needs a value/],
    [['/project', '--lane', 'lib/**'], /unknown option --lane/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseInstallArguments(argv)).toThrow(message);
  });
});
