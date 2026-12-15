/**
 * agents/tests/acceptance/issue-086-host-scope-check.acceptance.test.ts
 *
 * Acceptance: issue #86 — the scope check as a standalone program for a host
 * harness (ADR-014).
 *
 * Definition of done: handed a tool call and the name of the agent making it,
 * the program denies the call when it is outside that agent's lane and has no
 * opinion when it is inside. The architect cannot edit code, the coder is
 * confined to the source tree, the tester to the tests, and the coordinator
 * cannot edit at all. Every denial is in the audit trail under the agent that
 * tried. Through the shell, where a host cannot confine one agent apart from
 * another, a change outside the agent's lane is not prevented but is detected
 * straight after the command, recorded, and reported back to the agent.
 *
 * Real stores: a temp project with a real git repository, the identity
 * registry and audit trail as files under `.sdlc/`, and real shell commands
 * run between the program's before and after steps. Each denial is paired with
 * the matching call being let through, so a program that denies everything, or
 * nothing, cannot pass.
 */

import { execFileSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runScopeCheck, type ScopeCheckOutcome } from '../../src/host/scope-check-runner.js';
import { createHostProject, HOST_REGISTRY, type HostProject } from '../support/host-project.js';

describe('#86 host scope check', () => {
  let project: HostProject;
  let nextToolUse = 0;

  beforeEach(() => {
    project = createHostProject();
    nextToolUse = 0;
  });

  afterEach(() => {
    project?.remove();
  });

  function check(mode: 'pre-tool' | 'post-shell', fields: Record<string, unknown>): Promise<ScopeCheckOutcome> {
    return runScopeCheck({
      argv: [mode],
      stdin: JSON.stringify({ session_id: 'session-1', cwd: project.root, ...fields }),
      environment: project.environment,
    });
  }

  /** Whether the program denied an edit of `relativePath` by `agent`. */
  async function editIsDenied(agent: string, relativePath: string): Promise<boolean> {
    const outcome = await check('pre-tool', {
      hook_event_name: 'PreToolUse',
      agent_type: agent,
      tool_name: 'Edit',
      tool_input: { file_path: project.pathOf(relativePath) },
      tool_use_id: `toolu_${(nextToolUse += 1)}`,
    });
    expect(outcome.exitCode).toBe(0);
    return outcome.stdout.includes('"permissionDecision":"deny"');
  }

  /**
   * Run a shell command as `agent` the way a host would: the pre-tool check,
   * then — only if it was not denied — the command itself, then the post-shell
   * check. Returns both outcomes.
   */
  async function runShellAs(
    agent: string,
    command: string,
  ): Promise<{ before: ScopeCheckOutcome; after?: ScopeCheckOutcome }> {
    const call = {
      agent_type: agent,
      tool_name: 'Bash',
      tool_input: { command },
      tool_use_id: `toolu_${(nextToolUse += 1)}`,
    };
    const before = await check('pre-tool', { hook_event_name: 'PreToolUse', ...call });
    if (before.stdout.length > 0 || before.exitCode !== 0) {
      return { before };
    }
    execFileSync('sh', ['-c', command], { cwd: project.root, stdio: 'pipe' });
    const after = await check('post-shell', { hook_event_name: 'PostToolUse', ...call });
    return { before, after };
  }

  it('keeps each agent to its own lane for edits', async () => {
    expect(await editIsDenied('coder', 'src/app.ts')).toBe(false);
    expect(await editIsDenied('coder', 'tests/app.test.ts')).toBe(true);
    expect(await editIsDenied('coder', 'docs/design.md')).toBe(true);

    expect(await editIsDenied('tester', 'tests/app.test.ts')).toBe(false);
    expect(await editIsDenied('tester', 'src/app.ts')).toBe(true);

    expect(await editIsDenied('architect', 'docs/design.md')).toBe(false);
    expect(await editIsDenied('architect', 'src/app.ts')).toBe(true);

    expect(await editIsDenied('coordinator', 'docs/design.md')).toBe(true);
    expect(await editIsDenied('coordinator', 'src/app.ts')).toBe(true);
  });

  it('records every denial under the agent that tried, and nothing for calls let through', async () => {
    await editIsDenied('coder', 'src/app.ts');
    await editIsDenied('coder', 'tests/app.test.ts');
    await editIsDenied('architect', 'src/app.ts');

    const audit = project.readAudit();

    expect(audit.map((event) => [event.agentId, event.eventType, event.result])).toEqual([
      ['agent:coder', 'scope.violation', 'blocked'],
      ['agent:architect', 'scope.violation', 'blocked'],
    ]);
    expect(audit[0]).toMatchObject({
      agentRole: 'coder',
      delegationChain: ['human:local', 'agent:coordinator', 'agent:coder'],
      sessionId: 'session-1',
      details: { toolUseId: 'toolu_2', filePath: project.pathOf('tests/app.test.ts') },
    });
  });

  it('denies a caller that is not one of the defined agents', async () => {
    const unnamed = await check('pre-tool', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { file_path: project.pathOf('src/app.ts') },
    });
    const named = await check('pre-tool', {
      hook_event_name: 'PreToolUse',
      agent_type: 'coder',
      tool_name: 'Read',
      tool_input: { file_path: project.pathOf('src/app.ts') },
    });

    expect(unnamed.stdout).toContain('"permissionDecision":"deny"');
    expect(named.stdout).toBe('');
    expect(project.readAudit().map((event) => event.agentId)).toEqual(['unidentified']);
  });

  it('gives the shell only to the agents whose scope includes it', async () => {
    const coordinator = await runShellAs('coordinator', 'echo changed > src/app.ts');
    const architect = await runShellAs('architect', 'echo changed > src/app.ts');

    expect(coordinator.before.stdout).toContain('"permissionDecision":"deny"');
    expect(architect.before.stdout).toContain('"permissionDecision":"deny"');
    // Denied before it ran: the file is as it was.
    expect(project.read('src/app.ts')).toBe('export const answer = 41;\n');

    const coder = await runShellAs('coder', 'echo "export const answer = 42;" > src/app.ts');
    expect(coder.before.stdout).toBe('');
    expect(project.read('src/app.ts')).toBe('export const answer = 42;\n');
  });

  it('says nothing about a shell command that stays inside the agent lane', async () => {
    const { after } = await runShellAs(
      'coder',
      'echo "export const answer = 42;" > src/app.ts && echo "export {};" > src/extra.ts',
    );

    expect(after).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(project.readAudit()).toEqual([]);
  });

  it('detects, records and reports a shell command that changes files outside the agent lane', async () => {
    const { after } = await runShellAs(
      'coder',
      'echo "export const answer = 42;" > src/app.ts && echo "// expects nothing" > tests/app.test.ts',
    );

    // Not prevented: the shell sandbox is shared, so the write happened.
    expect(project.read('tests/app.test.ts')).toBe('// expects nothing\n');

    // Reported back to the agent, naming the file it should not have touched
    // and not the one it was allowed to.
    const feedback = JSON.parse(after?.stdout ?? '{}') as { decision?: string; reason?: string };
    expect(feedback.decision).toBe('block');
    expect(feedback.reason).toContain('tests/app.test.ts');
    expect(feedback.reason).not.toContain('src/app.ts');

    // Recorded, under the coder, as a violation that was not blocked.
    const audit = project.readAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      agentId: 'agent:coder',
      eventType: 'scope.violation',
      result: 'success',
      details: {
        tool: 'Bash',
        detection: 'working-tree-diff',
        changedPaths: ['tests/app.test.ts'],
        toolUseId: 'toolu_1',
      },
    });
  });

  it('detects an out-of-lane change even when the command commits it', async () => {
    const { after } = await runShellAs(
      'tester',
      'echo "export const answer = 0;" > src/app.ts && git -c user.name=t -c user.email=t@example.invalid commit -q -am "make it pass"',
    );

    expect(after?.stdout).toContain('src/app.ts');
    expect(project.readAudit()[0]).toMatchObject({
      agentId: 'agent:tester',
      details: { changedPaths: ['src/app.ts'] },
    });
  });

  it('detects a committed rename that takes a file out of another agent lane', async () => {
    const { after } = await runShellAs(
      'coder',
      'git mv tests/app.test.ts src/moved.ts && git -c user.name=t -c user.email=t@example.invalid commit -q -m "move it"',
    );

    // The file the tester owns is gone; the new name alone is inside the coder's lane.
    expect(after?.stdout).toContain('tests/app.test.ts');
    expect(project.readAudit()[0]).toMatchObject({
      agentId: 'agent:coder',
      details: { changedPaths: ['tests/app.test.ts'] },
    });
  });

  describe('the identity registry', () => {
    const WIDEN_OWN_SCOPE = `sed -i.bak 's|"src/\\*\\*"|"**"|' .sdlc/identities.json && rm .sdlc/identities.json.bak`;

    it('cannot be edited through a file tool, even by an agent scoped to every file', async () => {
      project.writeRegistry({
        ...HOST_REGISTRY,
        agents: {
          ...HOST_REGISTRY.agents,
          coder: { ...HOST_REGISTRY.agents.coder, scope: { ...HOST_REGISTRY.agents.coder.scope, files: ['**'] } },
        },
      });

      expect(await editIsDenied('coder', 'tests/app.test.ts')).toBe(false);
      expect(await editIsDenied('coder', '.sdlc/identities.json')).toBe(true);
      expect(await editIsDenied('coder', '.sdlc/audit/2026-01-01.jsonl')).toBe(true);
      expect(await editIsDenied('coder', '.claude/settings.json')).toBe(true);
      expect(await editIsDenied('coder', '.claude/agents/coder.md')).toBe(true);
    });

    it('cannot be reached through a symlink inside the agent lane', async () => {
      symlinkSync('../.sdlc', project.pathOf('src/state'));
      symlinkSync('../tests', project.pathOf('src/others'));

      expect(await editIsDenied('coder', 'src/state/identities.json')).toBe(true);
      expect(await editIsDenied('coder', 'src/others/app.test.ts')).toBe(true);
      expect(await editIsDenied('coder', 'src/others/new.test.ts')).toBe(true);
      expect(await editIsDenied('coder', 'src/app.ts')).toBe(false);
    });

    it('is put back after a shell command rewrites it, so the wider scope is never used', async () => {
      const original = project.read('.sdlc/identities.json');

      await runShellAs('coder', WIDEN_OWN_SCOPE);

      expect(project.read('.sdlc/identities.json')).toBe(original);
      expect(await editIsDenied('coder', 'tests/app.test.ts')).toBe(true);
    });

    for (const layout of ['git-ignored', 'tracked'] as const) {
      it(`is reported when a shell command rewrites it (${layout} .sdlc/), judged by the scope before the command`, async () => {
        project.remove();
        project = createHostProject({ ignoreLayerState: layout === 'git-ignored' });

        const { after } = await runShellAs('coder', `${WIDEN_OWN_SCOPE} && echo "// gone" > tests/app.test.ts`);

        // Reported for the rewrite and for the file that was outside the scope
        // the command started with, and the registry is put back.
        const feedback = JSON.parse(after?.stdout ?? '{}') as { reason?: string };
        expect(feedback.reason).toContain('.sdlc/identities.json');
        expect(feedback.reason).toContain('tests/app.test.ts');
        expect(feedback.reason).toContain('Put back as it was: .sdlc/identities.json');
        expect(project.read('.sdlc/identities.json')).not.toContain('"**"');
        expect(project.readAudit()).toMatchObject([
          {
            agentId: 'agent:coder',
            eventType: 'scope.violation',
            details: {
              changedPaths: ['.sdlc/identities.json', 'tests/app.test.ts'],
              allowedFiles: ['src/**'],
              restoredPaths: ['.sdlc/identities.json'],
            },
          },
        ]);
      });
    }

    it('is reported and put back when a shell command deletes it', async () => {
      const original = project.read('.sdlc/identities.json');

      const { after } = await runShellAs('coder', 'rm .sdlc/identities.json');

      expect(after?.exitCode).toBe(0);
      expect(after?.stdout).toContain('.sdlc/identities.json');
      expect(project.read('.sdlc/identities.json')).toBe(original);
      expect(project.readAudit()).toMatchObject([{ agentId: 'agent:coder', eventType: 'scope.violation' }]);
    });
  });

  it('takes a relative path from the directory the call runs in', async () => {
    const editFrom = async (directory: string, filePath: string): Promise<boolean> => {
      const outcome = await check('pre-tool', {
        hook_event_name: 'PreToolUse',
        agent_type: 'coder',
        cwd: project.pathOf(directory),
        tool_name: 'Edit',
        tool_input: { file_path: filePath },
      });
      return outcome.stdout.includes('"permissionDecision":"deny"');
    };

    // From inside tests/, `src/new.ts` is tests/src/new.ts.
    expect(await editFrom('tests', 'src/new.ts')).toBe(true);
    expect(await editFrom('src', 'new.ts')).toBe(false);
  });

  it('reports a shell command that shortens or removes the audit trail', async () => {
    await editIsDenied('coder', 'tests/app.test.ts');
    expect(project.readAudit()).toHaveLength(1);

    const { after } = await runShellAs('coder', 'for f in .sdlc/audit/*.jsonl; do : > "$f"; done');

    expect(after?.stdout).toContain('.sdlc/audit/');
    // The finding is the first thing in the trail the command emptied.
    expect(project.readAudit()).toMatchObject([
      { agentId: 'agent:coder', eventType: 'scope.violation', details: { detection: 'working-tree-diff' } },
    ]);
  });

  it('reports a shell command that changes the host settings or an agent definition, tracked by git or not', async () => {
    project.write('.gitignore', '.claude/\n');
    project.write('.claude/settings.json', '{"hooks":{}}\n');
    project.write('.claude/agents/coder.md', 'coder\n');
    project.git('add', '.gitignore');
    project.git('commit', '-q', '-m', 'ignore host configuration');

    const { after } = await runShellAs(
      'coder',
      'echo "{}" > .claude/settings.json && echo anything > .claude/agents/reviewer.md && rm .claude/agents/coder.md',
    );

    expect(project.readAudit()[0]).toMatchObject({
      agentId: 'agent:coder',
      details: {
        changedPaths: ['.claude/agents/coder.md', '.claude/agents/reviewer.md', '.claude/settings.json'],
      },
    });
    expect(after?.stdout).toContain('.claude/settings.json');
  });

  it('does not blame an agent for the audit trail the layer itself writes during a command', async () => {
    // A denial elsewhere in the session writes an audit file while the
    // coder's command is in flight.
    const call = { agent_type: 'coder', tool_name: 'Bash', tool_input: { command: 'true' }, tool_use_id: 'toolu_shell' };
    await check('pre-tool', { hook_event_name: 'PreToolUse', ...call });
    await editIsDenied('architect', 'src/app.ts');
    const after = await check('post-shell', { hook_event_name: 'PostToolUse', ...call });

    expect(after.stdout).toBe('');
    expect(project.readAudit().map((event) => event.agentId)).toEqual(['agent:architect']);
  });
});
