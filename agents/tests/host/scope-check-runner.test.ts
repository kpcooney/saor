/**
 * agents/tests/host/scope-check-runner.test.ts
 *
 * Tests for the scope-check program's contract with a host: what it writes and
 * which exit code it returns, including every way it must fail closed. The
 * end-to-end behavior per agent is in
 * ../acceptance/issue-086-host-scope-check.acceptance.test.ts.
 */

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IDENTITY_REGISTRY_PATH } from '../../src/host/identity-registry.js';
import {
  EXIT_BLOCK,
  EXIT_ERROR,
  HOOK_INPUT_LOG_VARIABLE,
  runScopeCheck,
  type ScopeCheckOutcome,
} from '../../src/host/scope-check-runner.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

describe('scope-check program', () => {
  let project: HostProject;

  beforeEach(() => {
    project = createHostProject();
  });

  afterEach(() => {
    project?.remove();
  });

  function hookInput(fields: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'session-1',
      cwd: project.root,
      tool_use_id: 'toolu_1',
      agent_type: 'coder',
      // A field no version of this program knows about must be ignored.
      some_future_field: { nested: true },
      ...fields,
    });
  }

  function run(
    mode: string | undefined,
    stdin: string,
    environment: Record<string, string | undefined> = {},
  ): Promise<ScopeCheckOutcome> {
    return runScopeCheck({
      argv: mode === undefined ? [] : [mode],
      stdin,
      environment: { ...project.environment, ...environment },
    });
  }

  const inScopeWrite = (): string =>
    hookInput({ tool_name: 'Write', tool_input: { file_path: project.pathOf('src/app.ts') } });
  const outOfScopeWrite = (): string =>
    hookInput({ tool_name: 'Write', tool_input: { file_path: project.pathOf('docs/design.md') } });

  it('writes nothing and exits 0 for a call inside scope, never an allow', async () => {
    const outcome = await run('pre-tool', inScopeWrite());

    expect(outcome).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(project.readAudit()).toEqual([]);
  });

  it('writes a deny decision with exit 0 for a call outside scope', async () => {
    const outcome = await run('pre-tool', outOfScopeWrite());

    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('File not in agent scope'),
      },
    });
  });

  it('uses the working directory when the host exports no project directory', async () => {
    const outcome = await runScopeCheck({
      argv: ['pre-tool'],
      stdin: outOfScopeWrite(),
      environment: {},
    });

    expect(outcome.stdout).toContain('"deny"');
    expect(project.readAudit()).toHaveLength(1);
  });

  it('fails closed when no mode is given, or an unknown one', async () => {
    expect((await run(undefined, inScopeWrite())).exitCode).toBe(EXIT_BLOCK);
    expect((await run('check', inScopeWrite())).exitCode).toBe(EXIT_BLOCK);
  });

  it('fails closed when the input is not a tool call', async () => {
    const notJson = await run('pre-tool', 'not json');
    const missingTool = await run('pre-tool', JSON.stringify({ session_id: 's', cwd: project.root }));

    expect(notJson.exitCode).toBe(EXIT_BLOCK);
    expect(notJson.stderr).toMatch(/failing closed/);
    expect(missingTool.exitCode).toBe(EXIT_BLOCK);
  });

  it('fails closed when the registry is missing', async () => {
    rmSync(project.pathOf(IDENTITY_REGISTRY_PATH));

    const outcome = await run('pre-tool', inScopeWrite());

    expect(outcome.exitCode).toBe(EXIT_BLOCK);
    expect(outcome.stderr).toMatch(/no identity registry/);
  });

  it('fails closed when the registry is not valid', async () => {
    project.writeRegistry({ projectId: 'host-project' });

    const outcome = await run('pre-tool', inScopeWrite());

    expect(outcome.exitCode).toBe(EXIT_BLOCK);
    expect(outcome.stderr).toMatch(/identity registry is not valid/);
  });

  it('still denies when the audit event cannot be written', async () => {
    // A file where the audit directory should be makes every append fail.
    project.write('.sdlc/audit', 'not a directory');

    const outcome = await run('pre-tool', outOfScopeWrite());

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain('"deny"');
    expect(outcome.stderr).toMatch(/could not write the audit event/);
  });

  it('reports a post-shell failure without blocking', async () => {
    const outcome = await run('post-shell', 'not json');

    expect(outcome.exitCode).toBe(EXIT_ERROR);
    expect(outcome.stdout).toBe('');
  });

  describe('the record a shell command is checked against', () => {
    const shellCall = (command: string): Record<string, unknown> => ({
      tool_name: 'Bash',
      tool_input: { command },
    });
    const before = (command: string): Promise<ScopeCheckOutcome> =>
      run('pre-tool', hookInput(shellCall(command)));
    const after = (command: string): Promise<ScopeCheckOutcome> =>
      run('post-shell', hookInput({ hook_event_name: 'PostToolUse', ...shellCall(command) }));

    /** Every shell record currently waiting, as absolute paths. */
    function recordPaths(): string[] {
      return readdirSync(project.stateDir, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.json'))
        .map((name) => join(project.stateDir, name));
    }

    it('is kept outside the project and removed once it has been used', async () => {
      await before('true');

      expect(recordPaths()).toHaveLength(1);
      expect(project.git('status', '--porcelain', '--untracked-files=all', '--ignored')).toBe('');

      expect(await after('true')).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(recordPaths()).toEqual([]);
    });

    it('reports a shell command that has no record, and does not pass it', async () => {
      const outcome = await after('ls');

      expect(JSON.parse(outcome.stdout)).toMatchObject({
        decision: 'block',
        reason: expect.stringContaining('could not be checked'),
      });
      expect(project.readAudit()).toMatchObject([
        { agentId: 'agent:coder', eventType: 'scope.violation', details: { detection: 'unchecked', command: 'ls' } },
      ]);
    });

    it('masks a secret in the command it records, whether the change was seen or could not be checked', async () => {
      const command = 'PASSWORD=hunter2 ./run; echo x > tests/app.test.ts';
      await after(command);
      await before(command);
      project.write('tests/app.test.ts', 'x\n');
      await after(command);

      const recorded = project.readAudit();
      expect(recorded.map((event) => event.details['detection'])).toEqual(['unchecked', 'working-tree-diff']);
      for (const event of recorded) {
        expect(event.details['command']).toBe('PASSWORD=[redacted] ./run; echo x > tests/app.test.ts');
      }
    });

    it('reports a command whose record was deleted while it ran', async () => {
      await before('rm records; echo x > tests/app.test.ts');
      for (const path of recordPaths()) {
        rmSync(path);
      }
      project.write('tests/app.test.ts', 'x\n');

      const outcome = await after('rm records; echo x > tests/app.test.ts');

      expect(outcome.stdout).toContain('could not be checked');
      expect(project.readAudit()).toHaveLength(1);
    });

    it('reports a record that is not one this program wrote, and removes it', async () => {
      await before('true');
      const [recordPath] = recordPaths();
      writeFileSync(recordPath ?? '', 'not json');

      const outcome = await after('true');

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain('could not be checked');
      expect(recordPaths()).toEqual([]);
    });

    it('does not hand git a forged commit id as an option', async () => {
      const escaped = join(project.stateDir, 'escaped.txt');
      await before('true');
      const [recordPath] = recordPaths();
      const record = JSON.parse(readFileSync(recordPath ?? '', 'utf8')) as { snapshot: { head: string } };
      record.snapshot.head = `--output=${escaped}`;
      writeFileSync(recordPath ?? '', JSON.stringify(record));
      // Move HEAD, so the two commits would be compared.
      project.write('src/app.ts', 'export const answer = 42;\n');
      project.git('commit', '-q', '-am', 'change');

      const outcome = await after('true');

      expect(existsSync(escaped)).toBe(false);
      expect(outcome.stdout).toContain('could not be checked');
    });

    it('reports a command that leaves the project without its git repository', async () => {
      await before('rm -rf .git');
      rmSync(project.pathOf('.git'), { recursive: true });

      const outcome = await after('rm -rf .git');

      expect(outcome.stdout).toContain('not one now');
    });

    it('blocks a shell command when its record cannot be saved', async () => {
      // A file where the state directory should be makes saving the record fail.
      const blocked = join(project.stateDir, 'a-file');
      writeFileSync(blocked, '');

      const outcome = await run('pre-tool', hookInput(shellCall('true')), { SAOR_STATE_DIR: blocked });

      expect(outcome.exitCode).toBe(EXIT_BLOCK);
    });
  });

  it('appends each hook input to the log file when one is named', async () => {
    const logPath = join(project.root, 'hook-input.log');

    await run('pre-tool', inScopeWrite(), { [HOOK_INPUT_LOG_VARIABLE]: logPath });
    await run('pre-tool', outOfScopeWrite(), { [HOOK_INPUT_LOG_VARIABLE]: logPath });

    const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ tool_name: 'Write', agent_type: 'coder' });
  });
});
