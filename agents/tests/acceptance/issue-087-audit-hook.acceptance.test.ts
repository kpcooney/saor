/**
 * agents/tests/acceptance/issue-087-audit-hook.acceptance.test.ts
 *
 * Acceptance: issue #87 — the audit hook with agent identity and token use
 * (ADR-014).
 *
 * Definition of done: after a run, the audit trail alone answers "who did
 * what" by agent, and token totals per agent can be read from it. Staging
 * files each agent read and wrote can be picked out.
 *
 * The run here is a real project on a real filesystem with the layer
 * installed, and the hook inputs a host sends for a coordinator handing work
 * to an architect and a coder. The audit-hook program is run on each input as
 * a host would run it, beside the scope check. The model calls come from a
 * session started by the launcher, whose host is a small program that sends
 * the telemetry a host sends (ADR-015). The summary is then built from
 * `.sdlc/audit/` and nothing else.
 *
 * That a host sends these inputs, and this telemetry, is checked by the live check (src/verify-host-audit.ts).
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT_NOT_RECORDED, runAuditHook } from '../../src/host/audit-hook-runner.js';
import { summarizeProject, type AuditSummary } from '../../src/host/audit-report.js';
import { installHostLayer } from '../../src/host/install.js';
import { runScopeCheck } from '../../src/host/scope-check-runner.js';
import { runHostSession } from '../../src/host/session.js';
import { createHostProject, type HostProject } from '../support/host-project.js';
import { modelCallSpan, traceBatch, type SpanOptions } from '../support/telemetry.js';

const SESSION = 'session-1';
const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'host');

describe('#87 audit hook', () => {
  let project: HostProject;
  let toolUse = 0;

  beforeEach(() => {
    project = createHostProject({ ignoreLayerState: true });
    // Files that exist: the installer refuses a program that is not there, and
    // these tests run the programs as functions, so no build is needed.
    installHostLayer({
      projectRoot: project.root,
      projectId: 'sample',
      scopeCheckProgram: join(SOURCE, 'scope-check.ts'),
      auditHookProgram: join(SOURCE, 'audit-hook.ts'),
    });
    toolUse = 0;
  });

  afterEach(() => {
    project?.remove();
  });

  interface Caller {
    readonly agent?: string;
    /** The host's id for a sub-agent run. Absent for the main session. */
    readonly run?: string;
  }

  const baseInput = (caller: Caller, event: string): Record<string, unknown> => ({
    hook_event_name: event,
    session_id: SESSION,
    cwd: project.root,
    ...(caller.agent !== undefined ? { agent_type: caller.agent } : {}),
    ...(caller.run !== undefined ? { agent_id: caller.run } : {}),
  });

  const audit = (mode: string, input: Record<string, unknown>) =>
    runAuditHook({ argv: [mode], stdin: JSON.stringify(input), environment: project.environment });

  /**
   * One tool call as a host reports it: both hooks before it, and, unless the
   * scope check denied it, the audit hook after it. Returns whether it ran.
   */
  async function call(caller: Caller, toolName: string, toolInput: Record<string, unknown>, failure?: string): Promise<boolean> {
    toolUse += 1;
    const input = { ...baseInput(caller, 'PreToolUse'), tool_name: toolName, tool_input: toolInput, tool_use_id: `toolu_${toolUse}` };
    expect((await audit('tool-invoked', input)).exitCode).toBe(0);
    const scope = await runScopeCheck({ argv: ['pre-tool'], stdin: JSON.stringify(input), environment: project.environment });
    if (scope.stdout.includes('"permissionDecision":"deny"')) {
      return false;
    }
    const after =
      failure === undefined
        ? { ...input, hook_event_name: 'PostToolUse', tool_response: { ok: true } }
        : { ...input, hook_event_name: 'PostToolUseFailure', error: failure };
    expect((await audit('tool-completed', after)).exitCode).toBe(0);
    return true;
  }

  /** Run a session whose host reports these model calls and exits. */
  async function reportModelCalls(...spans: SpanOptions[]): Promise<void> {
    const batch = JSON.stringify(traceBatch(...spans.map((span) => modelCallSpan({ sessionId: SESSION, ...span }))));
    const program = `await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, { method: 'POST', body: ${JSON.stringify(batch)} })`;
    const result = await runHostSession({
      projectRoot: project.root,
      hostArguments: [],
      environment: process.env,
      hostCommand: [process.execPath, '--input-type=module', '-e', program, '--'],
      stdio: 'pipe',
    });
    expect(result).toMatchObject({ exitCode: 0, callsRecorded: spans.length });
  }

  const COORDINATOR: Caller = { agent: 'coordinator' };
  const ARCHITECT: Caller = { agent: 'architect', run: 'run-architect' };
  const CODER: Caller = { agent: 'coder', run: 'run-coder' };

  /** A small task: the coordinator briefs the architect, then the coder. */
  async function runTask(): Promise<void> {
    await call(COORDINATOR, 'Read', { file_path: project.pathOf('docs/design.md') });
    await call(COORDINATOR, 'Agent', { subagent_type: 'architect', prompt: 'brief' });

    await call(ARCHITECT, 'Read', { file_path: project.pathOf('src/app.ts') });
    await call(ARCHITECT, 'Write', { file_path: project.pathOf('docs/staging/design-notes.md'), content: 'notes' });
    await call(ARCHITECT, 'Write', { file_path: project.pathOf('src/app.ts'), content: 'not mine' });
    await audit('agent-stopped', baseInput(ARCHITECT, 'SubagentStop'));

    await call(COORDINATOR, 'Agent', { subagent_type: 'coder', prompt: 'brief' });
    await call(CODER, 'Read', { file_path: 'docs/staging/design-notes.md' });
    await call(CODER, 'Edit', { file_path: project.pathOf('src/app.ts'), old_string: '41', new_string: '42' });
    await call(CODER, 'Bash', { command: 'npm test' }, 'exit code 1');
    await audit('agent-stopped', baseInput(CODER, 'SubagentStop'));

    await audit('agent-stopped', baseInput(COORDINATOR, 'Stop'));
    await reportModelCalls(
      { spanId: 'c1', input: 10, output: 50 },
      { spanId: 'a1', run: 'run-architect', input: 10, output: 300 },
      { spanId: 'd1', run: 'run-coder', input: 10, output: 200 },
      { spanId: 'd2', run: 'run-coder', input: 10, output: 500, cacheRead: 40 },
      { spanId: 'c2', input: 10, output: 60 },
    );
  }

  const agentIn = (summary: AuditSummary, name: string) => {
    const found = summary.agents.find((agent) => agent.agentId === `agent:${name}`);
    if (found === undefined) {
      throw new Error(`no activity recorded for ${name}`);
    }
    return found;
  };

  it('answers who did what, by agent, from the audit trail alone', async () => {
    await runTask();

    const summary = summarizeProject(project.root);

    expect(summary.agents.map((agent) => agent.agentId)).toEqual(['agent:coordinator', 'agent:architect', 'agent:coder']);
    expect(agentIn(summary, 'coordinator')).toMatchObject({ toolCalls: { Read: 1, Agent: 2 }, filesWritten: [], violations: 0 });
    expect(agentIn(summary, 'architect')).toMatchObject({
      toolCalls: { Read: 1, Write: 2 },
      filesRead: ['src/app.ts'],
      filesWritten: ['docs/staging/design-notes.md'],
      violations: 1,
    });
    expect(agentIn(summary, 'coder')).toMatchObject({
      toolCalls: { Read: 1, Edit: 1, Bash: 1 },
      filesRead: ['docs/staging/design-notes.md'],
      filesWritten: ['src/app.ts'],
      failedCalls: 1,
    });
  });

  it('gives token totals per agent, and they add up to everything the host reported', async () => {
    await runTask();

    const summary = summarizeProject(project.root);

    expect(agentIn(summary, 'architect').tokens).toMatchObject({ input: 10, output: 300, total: 310, calls: 1 });
    expect(agentIn(summary, 'coder').tokens).toMatchObject({ input: 20, output: 700, cacheRead: 40, total: 760, calls: 2 });
    expect(agentIn(summary, 'coordinator').tokens).toMatchObject({ output: 110, total: 130, calls: 2 });
    expect(summary.tokens).toMatchObject({ total: 1200, calls: 5 });
  });

  it('names the agent of a run that called no tool, from the event of its stop', async () => {
    await audit('agent-stopped', baseInput(CODER, 'SubagentStop'));
    await reportModelCalls({ spanId: 'd1', run: 'run-coder', input: 0, output: 9 });

    expect(project.readAudit()[0]).toMatchObject({ eventType: 'agent.completed', agentId: 'agent:coder', details: { hostEvent: 'SubagentStop' } });
    expect(summarizeProject(project.root).agents).toMatchObject([{ agentId: 'agent:coder', tokens: { total: 9 } }]);
  });

  it('records no account details from the telemetry', async () => {
    await runTask();

    const files = readdirSync(project.pathOf('.sdlc/audit'), { recursive: true, withFileTypes: true }).filter((each) => each.isFile());
    const recorded = files.map((file) => readFileSync(join(file.parentPath, file.name), 'utf8')).join('');
    expect(recorded).toContain('run-architect');
    expect(recorded).not.toMatch(/person@example\.invalid|account-1/);
  });

  it('picks out the staging files each agent read and wrote', async () => {
    await runTask();

    const summary = summarizeProject(project.root, { under: 'docs/staging' });

    expect(agentIn(summary, 'architect')).toMatchObject({ filesRead: [], filesWritten: ['docs/staging/design-notes.md'] });
    expect(agentIn(summary, 'coder')).toMatchObject({ filesRead: ['docs/staging/design-notes.md'], filesWritten: [] });
  });

  it('names the file a path really leads to, when the project or the file is reached through a link', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'saor-link-'));
    try {
      const linkedRoot = join(elsewhere, 'project');
      symlinkSync(project.root, linkedRoot);
      symlinkSync(project.pathOf('src/app.ts'), project.pathOf('src/alias.ts'));

      await call(CODER, 'Write', { file_path: join(linkedRoot, 'src/new/file.ts'), content: 'x' });
      await call(CODER, 'Read', { file_path: project.pathOf('src/alias.ts') });

      const [coder] = summarizeProject(linkedRoot, { under: 'src' }).agents;
      expect(coder).toMatchObject({ filesWritten: ['src/new/file.ts'], filesRead: ['src/app.ts'] });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('still records a call on a link that leads nowhere', async () => {
    symlinkSync('gone.ts', project.pathOf('src/dangling.ts'));
    const input = { ...baseInput(CODER, 'PreToolUse'), tool_name: 'Write', tool_input: { file_path: project.pathOf('src/dangling.ts') }, tool_use_id: 'toolu_9' };
    await audit('tool-invoked', input);

    expect(project.readAudit()).toMatchObject([{ details: { filePath: 'src/dangling.ts' } }]);
  });

  it('is not installed in a project whose shell may write to its program', () => {
    const auditHookProgram = join(SOURCE, 'audit-hook.ts');
    project.write('.claude/settings.local.json', JSON.stringify({ sandbox: { filesystem: { allowWrite: [auditHookProgram] } } }));

    expect(() =>
      installHostLayer({ projectRoot: project.root, scopeCheckProgram: join(SOURCE, 'scope-check.ts'), auditHookProgram }),
    ).toThrow(`("${auditHookProgram}")`);
  });

  it('records each action with the agent, its chain back to the human, the host run and the task', async () => {
    await call(CODER, 'Edit', { file_path: project.pathOf('src/app.ts'), old_string: '41', new_string: '42' });

    const [invoked, completed] = project.readAudit();

    expect(invoked).toMatchObject({
      eventType: 'tool.invoked',
      result: 'pending',
      projectId: 'sample',
      agentId: 'agent:coder',
      agentRole: 'coder',
      delegationChain: ['human:local', 'agent:coordinator', 'agent:coder'],
      sessionId: SESSION,
      issueRef: '#86',
      details: { tool: 'Edit', toolUseId: 'toolu_1', filePath: 'src/app.ts', access: 'write', hostAgentId: 'run-coder' },
    });
    expect(completed).toMatchObject({ eventType: 'tool.completed', result: 'success', details: { toolUseId: 'toolu_1' } });
  });

  it('leaves a denied call with an invocation and a violation, and no completion', async () => {
    const ran = await call(ARCHITECT, 'Write', { file_path: project.pathOf('src/app.ts'), content: 'not mine' });

    expect(ran).toBe(false);
    expect(project.readAudit().map((event) => event.eventType).sort()).toEqual(['scope.violation', 'tool.invoked']);
  });

  it('records a call by a session that is not a defined agent as unidentified, not as nobody', async () => {
    await call({}, 'Read', { file_path: project.pathOf('docs/design.md') });

    expect(project.readAudit()[0]).toMatchObject({ eventType: 'tool.invoked', agentId: 'unidentified', delegationChain: ['human:local'] });
  });

  it('cuts a long tool input short and keeps the rest', async () => {
    await call(ARCHITECT, 'Write', { file_path: project.pathOf('docs/long.md'), content: 'x'.repeat(5000) });

    const parameters = project.readAudit()[0]?.details['parameters'] as Record<string, string>;

    expect(parameters['content']?.length).toBeLessThan(400);
    expect(parameters['content']).toContain('5000 characters in all');
    expect(parameters['file_path']).toBe(project.pathOf('docs/long.md'));
  });

  it('masks a secret in a command, in what a failed command said, and in a field named for one', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    await call(CODER, 'Bash', { command: `API_TOKEN=${token} curl https://example.test/status` }, `refused: token ${token} has expired`);
    await call(CODER, 'mcp__sample__login', { user: 'sam', password: 'correct horse' });

    await call(CODER, 'Bash', { command: String.raw`curl -d "{\"password\":\"escaped-secret\"}" https://example.test/login` });

    const trail = JSON.stringify(project.readAudit());
    expect(trail).not.toContain(token);
    expect(trail).not.toContain('escaped-secret');
    expect(trail).not.toContain('correct horse');
    // What was done is still there to read.
    expect(trail).toContain('API_TOKEN=[redacted] curl https://example.test/status');
    expect(trail).toContain('"user":"sam"');
  });

  it('masks a secret that a cut would have split', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    await call(CODER, 'Bash', { command: `${'echo '.repeat(58)}${token} ${'echo '.repeat(50)}` });

    expect(JSON.stringify(project.readAudit())).not.toContain('ghp_');
  });

  it('reports token use as not recorded when the session was not started by the launcher', async () => {
    await call(CODER, 'Read', { file_path: project.pathOf('docs/design.md') });

    const summary = summarizeProject(project.root);

    expect(agentIn(summary, 'coder')).toMatchObject({ toolCalls: { Read: 1 }, tokens: undefined });
    expect(summary.tokens).toBeUndefined();
  });

  describe('when it cannot record', () => {
    /** The exit code a host treats as "block the call". The audit hook must never give it. */
    const BLOCKING_EXIT_CODE = 2;

    const toolInput = () => ({
      ...baseInput(CODER, 'PreToolUse'),
      tool_name: 'Read',
      tool_input: { file_path: project.pathOf('docs/design.md') },
      tool_use_id: 'toolu_x',
    });

    it('reports it with the exit code a host does not act on, and says nothing a host could read as a decision', async () => {
      const outcomes = [
        await runAuditHook({ argv: ['tool-invoked'], stdin: 'not json', environment: project.environment }),
        await runAuditHook({ argv: ['tool-invoked'], stdin: JSON.stringify({ hook_event_name: 'PreToolUse' }), environment: project.environment }),
        await runAuditHook({ argv: [], stdin: JSON.stringify(toolInput()), environment: project.environment }),
        await runAuditHook({ argv: ['pre-tool'], stdin: JSON.stringify(toolInput()), environment: project.environment }),
      ];

      expect(EXIT_NOT_RECORDED).toBe(1);
      for (const outcome of outcomes) {
        expect(outcome.exitCode).toBe(1);
        expect(outcome.exitCode).not.toBe(BLOCKING_EXIT_CODE);
        expect(outcome.stderr).toContain('not recorded');
        // The outcome has an exit code and a diagnostic, and no channel for an answer.
        expect(Object.keys(outcome).sort()).toEqual(['exitCode', 'stderr']);
      }
      expect(project.readAudit()).toEqual([]);
    });

    it('does not block when the audit trail cannot be written', async () => {
      // A file where the audit directory should be: every append fails.
      project.write('.sdlc/audit', 'in the way');

      const outcome = await audit('tool-invoked', toolInput());

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain('not recorded');
    });

    it.each([
      ['missing', undefined],
      ['not JSON', '{ broken'],
      ['not a registry', '{"agents": 3}'],
    ])('still records the call when the identity registry is %s, as unidentified in an unknown project', async (_what, registry) => {
      if (registry === undefined) {
        rmSync(project.pathOf('.sdlc/identities.json'));
      } else {
        project.write('.sdlc/identities.json', registry);
      }

      const outcome = await audit('tool-invoked', toolInput());

      expect(outcome).toEqual({ exitCode: 0, stderr: '' });
      expect(project.readAudit()).toHaveLength(1);
      expect(project.readAudit()[0]).toMatchObject({
        eventType: 'tool.invoked',
        projectId: 'unknown',
        agentId: 'unidentified',
        delegationChain: [],
        details: { hostAgentType: 'coder', hostAgentId: 'run-coder', filePath: 'docs/design.md' },
      });
    });
  });
});
