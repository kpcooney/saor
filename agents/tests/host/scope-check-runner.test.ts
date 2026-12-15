/**
 * agents/tests/host/scope-check-runner.test.ts
 *
 * Tests for the scope-check program's contract with a host: what it writes and
 * which exit code it returns, including every way it must fail closed. The
 * end-to-end behavior per agent is in
 * ../acceptance/issue-086-host-scope-check.acceptance.test.ts.
 */

import { readFileSync, rmSync } from 'node:fs';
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
      environment: { CLAUDE_PROJECT_DIR: project.root, ...environment },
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

  it('has nothing to say after a shell command it took no snapshot for', async () => {
    const outcome = await run(
      'post-shell',
      hookInput({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }),
    );

    expect(outcome).toEqual({ exitCode: 0, stdout: '', stderr: '' });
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
