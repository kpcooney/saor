/**
 * agents/tests/acceptance/issue-088-handoff-staging.acceptance.test.ts
 *
 * Acceptance: issue #88 — the reference handoff format and the staging
 * directory (ADR-014).
 *
 * Definition of done: the format and the rule are documented where the agent
 * definitions reference them; a staging directory is created, used and
 * cleared in a sample task; nothing database-backed is built.
 *
 * The sample task here runs on a real project with the layer installed. The
 * tool calls are the hook inputs a host sends; the scope check and the audit
 * hook are run on each as a host runs them, and the files are really written.
 * Whether a model writes its briefs in the format is not something this can
 * show; the live check (src/verify-host-handoff.ts) reports it.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runAuditHook } from '../../src/host/audit-hook-runner.js';
import { formatHandoffs, formatSummary, readAuditTrail, summarizeProject } from '../../src/host/audit-report.js';
import { installHostLayer } from '../../src/host/install.js';
import { runScopeCheck } from '../../src/host/scope-check-runner.js';
import { closeStaging, listStaging, openStaging } from '../../src/host/staging.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'host');
const HANDOFF_STANDARD = '.saor/standards/process-standards/handoff-format.md';
const ISSUE = '88';

const BRIEF = [
  '## Task',
  'Change the answer to 42. Issue #88.',
  '## Boundaries',
  'In: src/app.ts. Out: the tests.',
  '## Done when',
  '- src/app.ts exports 42.',
  '## Pointers',
  '- `.staging/88/design.md` — the design to implement',
  '- `src/app.ts` — the file to change',
].join('\n');

const REPLY = '## Status\ndone\n\n## Pointers\n- `src/app.ts` — the change';

describe('#88 handoff format and staging directory', () => {
  let project: HostProject;
  let toolUse = 0;

  beforeEach(() => {
    project = createHostProject({ ignoreLayerState: true });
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

  /**
   * One tool call as a host reports it. A write the scope check allows is
   * really made. Returns whether the call ran.
   */
  async function call(agent: string, toolName: string, toolInput: Record<string, unknown>, response: unknown = { ok: true }): Promise<boolean> {
    toolUse += 1;
    const input = {
      hook_event_name: 'PreToolUse',
      session_id: 'session-1',
      cwd: project.root,
      agent_type: agent,
      ...(agent === 'coordinator' ? {} : { agent_id: `run-${agent}` }),
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: `toolu_${toolUse}`,
    };
    const stdin = JSON.stringify(input);
    await runAuditHook({ argv: ['tool-invoked'], stdin, environment: project.environment });
    const scope = await runScopeCheck({ argv: ['pre-tool'], stdin, environment: project.environment });
    if (scope.stdout.includes('"permissionDecision":"deny"')) {
      return false;
    }
    if (toolName === 'Write') {
      project.write(String(toolInput['relative']), String(toolInput['content']));
    }
    await runAuditHook({
      argv: ['tool-completed'],
      stdin: JSON.stringify({ ...input, hook_event_name: 'PostToolUse', tool_response: response }),
      environment: project.environment,
    });
    return true;
  }

  /** A specialist stops, and the host reports its final message. */
  async function stop(agent: string, message: string): Promise<void> {
    const input = { hook_event_name: 'SubagentStop', session_id: 'session-1', cwd: project.root, agent_type: agent, agent_id: `run-${agent}`, last_assistant_message: message };
    await runAuditHook({ argv: ['agent-stopped'], stdin: JSON.stringify(input), environment: project.environment });
  }

  /** A whole hand-off: the brief, and the specialist's reply when it stops. */
  async function handOff(to: string, brief: string, reply: string): Promise<void> {
    await call('coordinator', 'Agent', { subagent_type: to, prompt: brief }, { status: 'async_launched', agentId: `run-${to}`, prompt: brief });
    await stop(to, reply);
  }

  const write = (agent: string, relative: string, content = 'x'): Promise<boolean> =>
    call(agent, 'Write', { file_path: project.pathOf(relative), relative, content });
  const read = (agent: string, relative: string): Promise<boolean> => call(agent, 'Read', { file_path: project.pathOf(relative) });

  it('documents the format and the rule in a standard every agent definition points to', () => {
    const standard = project.read(HANDOFF_STANDARD);

    expect(standard).toContain('Briefs carry direction and pointers. Documents carry content. Nothing is stated in both places.');
    for (const heading of ['## Task', '## Boundaries', '## Done when', '## Pointers', '## Status']) {
      expect(standard).toContain(heading);
    }
    expect(standard).toContain('.staging/<issue-number>/');
    for (const name of ['coordinator', 'architect', 'coder', 'tester']) {
      expect(project.read(`.claude/agents/${name}.md`)).toContain(`\`${HANDOFF_STANDARD}\``);
    }
  });

  it('tells every agent where a task working material goes', () => {
    for (const name of ['coordinator', 'architect', 'coder', 'tester']) {
      expect(project.read(`.claude/agents/${name}.md`)).toContain('`.staging/<issue-number>/`');
    }
  });

  it('creates, uses and clears a staging directory in a sample task', async () => {
    // Created.
    expect(openStaging(project.root, ISSUE)).toBe('.staging/88');

    // Used: the architect writes its design there, the coder reads it and
    // implements, and the hand-offs between them point to it.
    await call('coordinator', 'Agent', { subagent_type: 'architect', prompt: BRIEF });
    expect(await write('architect', '.staging/88/design.md', '# Design\nReturn 42.\n')).toBe(true);
    await call('coordinator', 'Agent', { subagent_type: 'coder', prompt: BRIEF }, { content: [{ type: 'text', text: REPLY }] });
    expect(await read('coder', '.staging/88/design.md')).toBe(true);
    expect(await write('coder', 'src/app.ts', 'export const answer = 42;\n')).toBe(true);
    expect(await write('coder', '.staging/88/notes.md', 'Tried a constant first.\n')).toBe(true);

    const summary = summarizeProject(project.root, { under: '.staging/88' });
    const activity = Object.fromEntries(summary.agents.map((agent) => [agent.agentId, agent]));
    expect(activity['agent:architect']).toMatchObject({ filesWritten: ['.staging/88/design.md'] });
    expect(activity['agent:coder']).toMatchObject({ filesRead: ['.staging/88/design.md'], filesWritten: ['.staging/88/notes.md'] });
    expect(listStaging(project.root, ISSUE)).toEqual(['design.md', 'notes.md']);

    // Cleared, and the work it supported is still there.
    expect(closeStaging(project.root, ISSUE)).toEqual(['design.md', 'notes.md']);
    expect(existsSync(project.pathOf('.staging/88'))).toBe(false);
    expect(project.read('src/app.ts')).toBe('export const answer = 42;\n');
  });

  it('keeps the staging directory out of git', () => {
    openStaging(project.root, ISSUE);
    project.write('.staging/88/design.md', '# Design\n');

    expect(project.read('.gitignore').split('\n')).toContain('.staging/');
    expect(project.git('status', '--porcelain', '--', '.staging')).toBe('');
  });

  it('lets every specialist write to staging and the coordinator only read it', async () => {
    openStaging(project.root, ISSUE);

    for (const agent of ['architect', 'coder', 'tester']) {
      expect(await write(agent, `.staging/88/by-${agent}.md`)).toBe(true);
    }
    expect(await write('coordinator', '.staging/88/by-coordinator.md')).toBe(false);
    expect(await read('coordinator', '.staging/88/by-coder.md')).toBe(true);
    // Staging does not widen a lane: the architect still cannot write code.
    expect(await write('architect', 'src/app.ts')).toBe(false);
  });

  it('records, for each hand-off, whether the brief and the reply carried pointers', async () => {
    await handOff('coder', BRIEF, REPLY);
    await handOff('tester', 'Please test what the coder did, it changed the answer.', 'All good, I wrote some tests.');

    const [first, firstStarted, second] = project.readAudit().filter((event) => event.action === 'Agent');
    const [firstDone, secondDone] = project.readAudit().filter((event) => event.eventType === 'agent.completed');

    expect(first?.details).toMatchObject({ handoffTo: 'coder', brief: { missingSections: [], pointers: 2, pointersWithReason: 2 } });
    expect(firstDone).toMatchObject({ agentId: 'agent:coder', details: { reply: { status: 'done', pointers: 1 } } });
    // What joins the brief to the reply.
    expect(firstStarted?.details['handoffRun']).toBe(firstDone?.details['hostAgentId']);
    expect(second?.details).toMatchObject({ handoffTo: 'tester', brief: { missingSections: ['Task', 'Boundaries', 'Done when', 'Pointers'], pointers: 0 } });
    expect(secondDone?.details['reply']).toMatchObject({ pointers: 0 });
    expect((secondDone?.details['reply'] as { status?: string }).status).toBeUndefined();

    expect(summarizeProject(project.root).handoffs).toMatchObject({
      briefs: 2,
      completeBriefs: 1,
      briefPointers: 2,
      briefPointersWithReason: 2,
      replies: 2,
      repliesWithStatus: 1,
      replyPointers: 1,
    });
  });

  it('measures a brief and a reply whole, before either is cut short for the trail', async () => {
    const longBrief = `${BRIEF}\n\n${'The design says a great deal. '.repeat(40)}`;
    const longReply = `${REPLY}\n\n${'I did a great many things. '.repeat(40)}`;
    expect(longBrief.length).toBeGreaterThan(1000);

    await handOff('coder', longBrief, longReply);
    await handOff('tester', BRIEF, REPLY);

    const invoked = project.readAudit().find((event) => event.action === 'Agent');
    const completed = project.readAudit().find((event) => event.eventType === 'agent.completed');
    expect((invoked?.details['brief'] as { length: number }).length).toBe(longBrief.length);
    expect((completed?.details['reply'] as { length: number }).length).toBe(longReply.length);
    // The trail itself holds the cut text; the measure is what tells a long brief from a short one.
    expect(String((invoked?.details['parameters'] as { prompt: string }).prompt).length).toBeLessThan(longBrief.length);

    const summary = summarizeProject(project.root);
    expect(summary.handoffs).toMatchObject({
      briefCharacters: longBrief.length + BRIEF.length,
      replyCharacters: longReply.length + REPLY.length,
    });
    const text = formatSummary(summary);
    expect(text).toContain(`handoffs: 2 briefs (2 with every part; 4 pointers, 4 with a reason; ${longBrief.length + BRIEF.length} characters)`);
    expect(text).toContain(`2 replies (2 with a status; 2 pointers; ${longReply.length + REPLY.length} characters)`);
  });

  it('counts a reply once when the hand-off returned it too, as a foreground run does', async () => {
    await call('coordinator', 'Agent', { subagent_type: 'coder', prompt: BRIEF }, { status: 'completed', agentId: 'run-coder', content: [{ type: 'text', text: REPLY }] });
    await stop('coder', REPLY);

    expect(summarizeProject(project.root).handoffs).toMatchObject({ briefs: 1, replies: 1 });
  });

  it('keeps the text of a brief and a reply, so the exchange can be read without a transcript', async () => {
    project.git('symbolic-ref', 'HEAD', 'refs/heads/88/handoffs');
    const secret = `${'ghp'}_${'a1B2c3D4'.repeat(5)}`;
    const reply = `${REPLY}\n\n## Open\n- Blocked: ${'the tool file is outside my lane. '.repeat(30)}\n- I used ${secret} for it.`;
    const brief = `${BRIEF}\n- The token is ${secret}.`;
    await handOff('coder', brief, reply);

    const exchange = formatHandoffs(readAuditTrail(project.root), '#88');
    expect(exchange).toContain('product-owner to coder');
    expect(exchange).toContain(brief.replace(secret, '[redacted]'));
    expect(exchange.indexOf('coder replies')).toBeGreaterThan(exchange.indexOf('product-owner to coder'));
    expect(exchange).toContain(reply.replace(secret, '[redacted]'));
    expect(JSON.stringify(project.readAudit())).not.toContain(secret);
    expect(formatHandoffs(readAuditTrail(project.root), '#1')).toContain('No briefs or replies');
  });

  it('prints nothing a terminal would act on', async () => {
    await handOff('coder', BRIEF, 'before\u001b[2J\u001b]52;c;eA==\u0007\u009b1A\r\tafter\nend');

    const exchange = formatHandoffs(readAuditTrail(project.root));
    expect(exchange).toContain('before[2J]52;c;eA==1A\tafter\nend');
  });

  it('cuts a text past the most that is masked in one go, and says how long it was', async () => {
    const reply = `## Status\ndone\n${'word '.repeat(6000)}`;
    await handOff('coder', BRIEF, reply);

    const kept = formatHandoffs(readAuditTrail(project.root));
    expect(kept).toContain(`[${reply.length} characters in all]`);
    expect(kept.length).toBeLessThan(reply.length);
    expect(summarizeProject(project.root).handoffs.replyCharacters).toBe(reply.length);
  });

  it("does not count the main session's last message as a reply", async () => {
    const input = { hook_event_name: 'Stop', session_id: 'session-1', cwd: project.root, agent_type: 'coordinator', last_assistant_message: REPLY };
    expect((await runAuditHook({ argv: ['agent-stopped'], stdin: JSON.stringify(input), environment: project.environment })).exitCode).toBe(0);

    expect(project.readAudit()).toHaveLength(1);
    expect(summarizeProject(project.root).handoffs).toMatchObject({ replies: 0 });
  });

  it('records that a specialist finished when it left no message', async () => {
    const input = { hook_event_name: 'SubagentStop', session_id: 'session-1', cwd: project.root, agent_type: 'coder', agent_id: 'run-coder', last_assistant_message: null };
    expect((await runAuditHook({ argv: ['agent-stopped'], stdin: JSON.stringify(input), environment: project.environment })).exitCode).toBe(0);

    expect(project.readAudit()).toEqual([expect.objectContaining({ eventType: 'agent.completed' })]);
    expect(summarizeProject(project.root).handoffs).toMatchObject({ replies: 0 });
  });

  it('shows a brief that has had no reply yet', async () => {
    await call('coordinator', 'Agent', { subagent_type: 'coder', prompt: BRIEF }, { status: 'async_launched', agentId: 'run-coder' });

    expect(summarizeProject(project.root).handoffs).toMatchObject({ briefs: 1, replies: 0 });
  });

  it('leaves the handoffs lines out of a report with no hand-off in it', async () => {
    await read('coder', 'src/app.ts');

    expect(formatSummary(summarizeProject(project.root))).not.toContain('handoffs:');
  });

  it('builds nothing database-backed: staging is files and directories only', () => {
    openStaging(project.root, ISSUE);
    project.write('.staging/88/design.md', '# Design\n');

    expect(listStaging(project.root, ISSUE)).toEqual(['design.md']);
    expect(project.read('.staging/88/design.md')).toBe('# Design\n');
  });
});
