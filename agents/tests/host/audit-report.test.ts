/**
 * agents/tests/host/audit-report.test.ts
 *
 * Tests for summarizing an audit trail by agent.
 */

import { describe, expect, it } from 'vitest';

import type { AuditEvent, AuditEventType, AuditResult } from '../../src/hooks/audit-logger.js';
import { formatSummary, summarizeAudit } from '../../src/host/audit-report.js';
import type { ModelCall } from '../../src/host/token-usage.js';

let nextId = 0;
function event(
  agent: string,
  eventType: AuditEventType,
  result: AuditResult,
  details: Record<string, unknown> = {},
  extra: Partial<AuditEvent> = {},
): AuditEvent {
  nextId += 1;
  return {
    id: `event-${nextId}`,
    timestamp: '2026-12-14T12:00:00.000Z',
    projectId: 'sample',
    agentId: `agent:${agent}`,
    agentRole: agent,
    delegationChain: ['human:local', `agent:${agent}`],
    eventType,
    action: typeof details['tool'] === 'string' ? details['tool'] : eventType,
    details,
    sessionId: 'session-1',
    result,
    issueRef: '#87',
    ...extra,
  };
}

let nextCall = 0;
/** A model call that used `input` tokens, by a sub-agent's run or, with none named, the main session. */
function modelCall(input: number, hostAgentId?: string, extra: Partial<ModelCall> = {}): ModelCall {
  nextCall += 1;
  return {
    id: `call-${nextCall}`,
    timestamp: '2026-12-14T12:00:00.000Z',
    sessionId: 'session-1',
    issueRef: '#87',
    ...(hostAgentId !== undefined ? { hostAgentId } : {}),
    input,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
    ...extra,
  };
}

describe('summarizeAudit', () => {
  it('counts each agent tool calls, failures and refusals', () => {
    const summary = summarizeAudit([
      event('coder', 'tool.invoked', 'pending', { tool: 'Write' }),
      event('coder', 'tool.completed', 'success', { tool: 'Write' }),
      event('coder', 'tool.invoked', 'pending', { tool: 'Write' }),
      event('coder', 'scope.violation', 'blocked', { tool: 'Write' }),
      event('coder', 'tool.invoked', 'pending', { tool: 'Bash' }),
      event('coder', 'tool.completed', 'failure', { tool: 'Bash' }),
      event('tester', 'tool.invoked', 'pending', { tool: 'Read' }),
    ]);

    expect(summary.agents.map((agent) => agent.agentId)).toEqual(['agent:coder', 'agent:tester']);
    expect(summary.agents[0]).toMatchObject({ toolCalls: { Write: 2, Bash: 1 }, failedCalls: 1, violations: 1 });
    expect(summary.agents[1]).toMatchObject({ toolCalls: { Read: 1 }, failedCalls: 0, violations: 0 });
  });

  it('lists a file as read or written only when the call completed', () => {
    const summary = summarizeAudit([
      event('coder', 'tool.invoked', 'pending', { tool: 'Write', filePath: 'tests/refused.ts', access: 'write' }),
      event('coder', 'tool.completed', 'success', { tool: 'Write', filePath: 'src/b.ts', access: 'write' }),
      event('coder', 'tool.completed', 'success', { tool: 'Edit', filePath: 'src/a.ts', access: 'write' }),
      event('coder', 'tool.completed', 'success', { tool: 'Edit', filePath: 'src/a.ts', access: 'write' }),
      event('coder', 'tool.completed', 'success', { tool: 'Read', filePath: 'docs/design.md', access: 'read' }),
      event('coder', 'tool.completed', 'failure', { tool: 'Read', filePath: 'docs/missing.md', access: 'read' }),
    ]);

    expect(summary.agents[0]).toMatchObject({ filesWritten: ['src/a.ts', 'src/b.ts'], filesRead: ['docs/design.md'] });
  });

  it('keeps only the files under a directory when asked, such as a staging directory', () => {
    const summary = summarizeAudit(
      [
        event('architect', 'tool.completed', 'success', { tool: 'Write', filePath: '.staging/87/design.md', access: 'write' }),
        event('architect', 'tool.completed', 'success', { tool: 'Write', filePath: '.staging/870/other.md', access: 'write' }),
        event('architect', 'tool.completed', 'success', { tool: 'Read', filePath: 'docs/adr/014.md', access: 'read' }),
      ],
      [],
      { under: '.staging/87' },
    );

    expect(summary.agents[0]).toMatchObject({ filesWritten: ['.staging/87/design.md'], filesRead: [] });
  });

  it('counts each model call under the agent whose run made it, adding the runs of one agent', () => {
    const summary = summarizeAudit(
      [
        event('coordinator', 'agent.completed', 'success'),
        event('coder', 'agent.completed', 'success', { hostAgentId: 'run-1' }),
        event('coder', 'agent.completed', 'success', { hostAgentId: 'run-2' }),
        event('tester', 'agent.completed', 'success', { hostAgentId: 'run-1' }, { sessionId: 'session-2' }),
      ],
      [
        modelCall(100),
        modelCall(150),
        modelCall(40, 'run-1'),
        modelCall(60, 'run-2'),
        modelCall(5, 'run-1', { sessionId: 'session-2' }),
      ],
    );

    expect(summary.agents.map((agent) => [agent.agentId, agent.tokens?.total, agent.tokens?.calls, agent.runs])).toEqual([
      ['agent:coordinator', 250, 2, 1],
      ['agent:coder', 100, 2, 2],
      ['agent:tester', 5, 1, 1],
    ]);
    expect(summary.tokens).toMatchObject({ total: 355, calls: 5 });
  });

  it('counts a call from a run no event names as unidentified, so the total is still whole', () => {
    const summary = summarizeAudit([event('coder', 'agent.completed', 'success', { hostAgentId: 'run-1' })], [modelCall(7, 'run-9')]);

    expect(summary.agents.map((agent) => [agent.agentId, agent.tokens?.total])).toEqual([
      ['agent:coder', undefined],
      ['unidentified', 7],
    ]);
    expect(summary.tokens?.total).toBe(7);
  });

  it('reports tokens as not recorded, not as zero, when no model call was', () => {
    const summary = summarizeAudit([event('coder', 'agent.completed', 'success')]);

    expect(summary.agents[0]?.tokens).toBeUndefined();
    expect(summary.tokens).toBeUndefined();
    expect(formatSummary(summary)).toContain('tokens:  not recorded');
  });

  it('keeps only the model calls of one issue when asked, even when one session worked on two', () => {
    const summary = summarizeAudit(
      [event('coordinator', 'agent.completed', 'success')],
      [modelCall(10), modelCall(3, undefined, { issueRef: '#88' })],
      { issueRef: '#88' },
    );

    expect(summary.agents.map((agent) => [agent.agentId, agent.tokens?.total])).toEqual([['agent:coordinator', 3]]);
  });

  it('keeps only the events of one issue when asked', () => {
    const summary = summarizeAudit(
      [
        event('coder', 'tool.invoked', 'pending', { tool: 'Write' }),
        event('coder', 'tool.invoked', 'pending', { tool: 'Write' }, { issueRef: '#88' }),
        event('tester', 'tool.invoked', 'pending', { tool: 'Read' }, { issueRef: '#88' }),
      ],
      [],
      { issueRef: '#88' },
    );

    expect(summary.agents.map((agent) => [agent.agentId, agent.toolCalls])).toEqual([
      ['agent:coder', { Write: 1 }],
      ['agent:tester', { Read: 1 }],
    ]);
  });
});

describe('formatSummary', () => {
  it('names each agent with what it called, touched and used', () => {
    const text = formatSummary(
      summarizeAudit(
        [
          event('coder', 'tool.invoked', 'pending', { tool: 'Write' }),
          event('coder', 'tool.completed', 'success', { tool: 'Write', filePath: 'src/a.ts', access: 'write' }),
        ],
        [modelCall(42)],
      ),
    );

    expect(text).toContain('agent:coder (coder)');
    expect(text).toContain('tool calls: Write 1');
    expect(text).toContain('written: src/a.ts');
    expect(text).toContain('tokens:  42 (input 42');
    expect(text).toContain('all agents: 42');
  });

  it('says so when there is nothing', () => {
    expect(formatSummary(summarizeAudit([]))).toBe('No audit events.\n');
  });
});
