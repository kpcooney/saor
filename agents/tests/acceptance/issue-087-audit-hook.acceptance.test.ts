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
 * a host would run it, beside the scope check. The transcripts the token
 * totals come from are files in the layout a host keeps them in. The summary
 * is then built from `.sdlc/audit/` and nothing else.
 *
 * That a host sends these inputs, and keeps its transcripts where the hook
 * looks, is checked by the live check (src/verify-host-audit.ts).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT_NOT_RECORDED, runAuditHook } from '../../src/host/audit-hook-runner.js';
import { readAuditTrail, summarizeAudit } from '../../src/host/audit-report.js';
import { installHostLayer } from '../../src/host/install.js';
import { runScopeCheck } from '../../src/host/scope-check-runner.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

const SESSION = 'session-1';
const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'host');

describe('#87 audit hook', () => {
  let project: HostProject;
  let hostDir: string;
  let mainTranscript: string;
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
    hostDir = mkdtempSync(join(tmpdir(), 'saor-host-transcripts-'));
    mainTranscript = join(hostDir, `${SESSION}.jsonl`);
    toolUse = 0;
  });

  afterEach(() => {
    project?.remove();
    rmSync(hostDir, { recursive: true, force: true });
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
    transcript_path: mainTranscript,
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

  /** Write a transcript holding one reply with the given output-token count. */
  function writeTranscript(path: string, outputTokens: number, inputTokens = 10): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({ type: 'assistant', message: { id: `msg_${outputTokens}`, usage: { input_tokens: inputTokens, output_tokens: outputTokens } } })}\n`,
    );
  }

  const subAgentTranscript = (run: string): string => join(hostDir, SESSION, 'subagents', `agent-${run}.jsonl`);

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
    writeTranscript(subAgentTranscript('run-architect'), 300);
    await audit('usage', baseInput(ARCHITECT, 'SubagentStop'));

    await call(COORDINATOR, 'Agent', { subagent_type: 'coder', prompt: 'brief' });
    await call(CODER, 'Read', { file_path: 'docs/staging/design-notes.md' });
    await call(CODER, 'Edit', { file_path: project.pathOf('src/app.ts'), old_string: '41', new_string: '42' });
    await call(CODER, 'Bash', { command: 'npm test' }, 'exit code 1');
    writeTranscript(subAgentTranscript('run-coder'), 700);
    await audit('usage', baseInput(CODER, 'SubagentStop'));

    writeTranscript(mainTranscript, 50);
    await audit('usage', baseInput(COORDINATOR, 'Stop'));
    writeTranscript(mainTranscript, 120);
    await audit('usage', baseInput(COORDINATOR, 'SessionEnd'));
  }

  const agentIn = (summary: ReturnType<typeof summarizeAudit>, name: string) => {
    const found = summary.agents.find((agent) => agent.agentId === `agent:${name}`);
    if (found === undefined) {
      throw new Error(`no activity recorded for ${name}`);
    }
    return found;
  };

  it('answers who did what, by agent, from the audit trail alone', async () => {
    await runTask();

    const summary = summarizeAudit(readAuditTrail(project.root));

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

  it('gives token totals per agent, taking a session last totals and not their sum', async () => {
    await runTask();

    const summary = summarizeAudit(readAuditTrail(project.root));

    expect(agentIn(summary, 'architect').tokens).toMatchObject({ input: 10, output: 300, total: 310 });
    expect(agentIn(summary, 'coder').tokens).toMatchObject({ output: 700, total: 710 });
    expect(agentIn(summary, 'coordinator').tokens).toMatchObject({ output: 120, total: 130 });
    expect(summary.tokens).toMatchObject({ total: 1150 });
  });

  it('corrects a sub-agent totals when the session ends, since a host writes its last reply after it stops', async () => {
    writeTranscript(subAgentTranscript('run-coder'), 700);
    await audit('usage', baseInput(CODER, 'SubagentStop'));
    // The last reply reaches the transcript only now, with the note naming the agent.
    writeFileSync(
      subAgentTranscript('run-coder'),
      [100, 700, 900].map((output) => JSON.stringify({ message: { id: `msg_${output}`, usage: { output_tokens: output } } })).join('\n'),
    );
    writeFileSync(join(hostDir, SESSION, 'subagents', 'agent-run-coder.meta.json'), JSON.stringify({ agentType: 'coder' }));
    writeTranscript(mainTranscript, 50);
    await audit('usage', baseInput(COORDINATOR, 'SessionEnd'));

    const summary = summarizeAudit(readAuditTrail(project.root));

    expect(agentIn(summary, 'coder')).toMatchObject({ tokens: { output: 1700, replies: 3 }, runs: 1 });
    expect(agentIn(summary, 'coordinator').tokens).toMatchObject({ output: 50 });
    expect(project.readAudit().filter((event) => event.agentId === 'agent:coder')).toHaveLength(2);
  });

  it('leaves a sub-agent totals as they were recorded when the host kept no note of whose transcript it is', async () => {
    writeTranscript(subAgentTranscript('run-coder'), 700);
    await audit('usage', baseInput(CODER, 'SubagentStop'));
    writeTranscript(mainTranscript, 50);
    await audit('usage', baseInput(COORDINATOR, 'SessionEnd'));

    expect(project.readAudit().filter((event) => event.agentId === 'agent:coder')).toHaveLength(1);
  });

  it('picks out the staging files each agent read and wrote', async () => {
    await runTask();

    const summary = summarizeAudit(readAuditTrail(project.root), { under: 'docs/staging' });

    expect(agentIn(summary, 'architect')).toMatchObject({ filesRead: [], filesWritten: ['docs/staging/design-notes.md'] });
    expect(agentIn(summary, 'coder')).toMatchObject({ filesRead: ['docs/staging/design-notes.md'], filesWritten: [] });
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

  it('says the totals are unavailable, and records no number, when the transcript cannot be read', async () => {
    const outcome = await audit('usage', baseInput(CODER, 'SubagentStop'));

    expect(outcome.exitCode).toBe(0);
    expect(project.readAudit()[0]).toMatchObject({ eventType: 'agent.completed', result: 'failure', agentId: 'agent:coder' });
    expect(project.readAudit()[0]?.details).not.toHaveProperty('tokens');
    expect(summarizeAudit(readAuditTrail(project.root)).tokens).toBeUndefined();
  });

  it('uses the transcript path the host names for a sub-agent when it sends one', async () => {
    const elsewhere = join(hostDir, 'elsewhere.jsonl');
    writeTranscript(elsewhere, 900);

    await audit('usage', { ...baseInput(CODER, 'SubagentStop'), agent_transcript_path: elsewhere });

    expect(project.readAudit()[0]?.details['tokens']).toMatchObject({ output: 900 });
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
