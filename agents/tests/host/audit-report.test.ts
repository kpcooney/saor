/**
 * agents/tests/host/audit-report.test.ts
 *
 * Tests for summarizing an audit trail by agent.
 */

import { describe, expect, it } from 'vitest';

import type { AuditEvent, AuditEventType, AuditResult } from '../../src/hooks/audit-logger.js';
import { formatSummary, summarizeAudit } from '../../src/host/audit-report.js';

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

const tokens = (total: number) => ({ input: total, output: 0, cacheCreation: 0, cacheRead: 0, total, replies: 1 });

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
      { under: '.staging/87' },
    );

    expect(summary.agents[0]).toMatchObject({ filesWritten: ['.staging/87/design.md'], filesRead: [] });
  });

  it('takes the last totals of each run, and adds the runs of one agent', () => {
    const summary = summarizeAudit([
      event('coordinator', 'agent.completed', 'success', { tokens: tokens(100) }),
      event('coordinator', 'agent.completed', 'success', { tokens: tokens(250) }),
      event('coder', 'agent.completed', 'success', { tokens: tokens(40), hostAgentId: 'run-1' }),
      event('coder', 'agent.completed', 'success', { tokens: tokens(60), hostAgentId: 'run-2' }),
      event('coder', 'agent.completed', 'success', { tokens: tokens(5), hostAgentId: 'run-1' }, { sessionId: 'session-2' }),
    ]);

    expect(summary.agents[0]).toMatchObject({ tokens: { total: 250 }, runs: 1 });
    expect(summary.agents[1]).toMatchObject({ tokens: { total: 105 }, runs: 3 });
    expect(summary.tokens).toMatchObject({ total: 355 });
  });

  it('reports tokens as not recorded, not as zero, when no run recorded any', () => {
    const summary = summarizeAudit([
      event('coder', 'agent.completed', 'failure', { tokensUnavailable: 'no transcript could be read' }),
    ]);

    expect(summary.agents[0]?.tokens).toBeUndefined();
    expect(summary.tokens).toBeUndefined();
    expect(formatSummary(summary)).toContain('tokens:  not recorded');
  });

  it('keeps only the events of one issue when asked', () => {
    const summary = summarizeAudit(
      [
        event('coder', 'tool.invoked', 'pending', { tool: 'Write' }),
        event('coder', 'tool.invoked', 'pending', { tool: 'Write' }, { issueRef: '#88' }),
        event('tester', 'tool.invoked', 'pending', { tool: 'Read' }, { issueRef: '#88' }),
      ],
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
      summarizeAudit([
        event('coder', 'tool.invoked', 'pending', { tool: 'Write' }),
        event('coder', 'tool.completed', 'success', { tool: 'Write', filePath: 'src/a.ts', access: 'write' }),
        event('coder', 'agent.completed', 'success', { tokens: tokens(42) }),
      ]),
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
