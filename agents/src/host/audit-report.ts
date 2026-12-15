/**
 * agents/src/host/audit-report.ts
 *
 * Reads a project's audit trail and says, by agent, who did what and what it
 * cost (issue #87, ADR-014). It is the proof that the trail answers those
 * questions on its own: this module is given the events and nothing else — no
 * transcript, no registry.
 *
 * As a program:
 *
 *     node dist/host/audit-report.js <project-root> [--issue <number>] [--under <path-prefix>] [--json]
 *
 * `--issue` keeps the events of one task. `--under` keeps, in the lists of
 * files read and written, the paths under one directory; it is how the files
 * of a task's staging directory are picked out.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AuditEvent } from '../hooks/audit-logger.js';

import { AUDIT_DIRECTORY } from './jsonl-audit-logger.js';
import { addTokens, NO_TOKENS, type TokenTotals } from './token-usage.js';

/** What one agent did in the events summarized. */
export interface AgentActivity {
  readonly agentId: string;
  readonly agentRole: string;
  /** Tool calls attempted, by tool name. */
  readonly toolCalls: Readonly<Record<string, number>>;
  /** Tool calls that completed and reported a failure. */
  readonly failedCalls: number;
  /** Calls the scope check refused, and shell changes it reported. */
  readonly violations: number;
  readonly filesRead: readonly string[];
  readonly filesWritten: readonly string[];
  /** Summed over each run of the agent. `undefined` when no run recorded totals. */
  readonly tokens: TokenTotals | undefined;
  /** Runs of the agent that ended with token totals recorded. */
  readonly runs: number;
}

/** How the hand-offs in the events summarized measured up against the handoff format. */
export interface HandoffTally {
  readonly briefs: number;
  /** Briefs with every part the format asks for. */
  readonly completeBriefs: number;
  readonly briefPointers: number;
  /** Pointers in briefs that say why they are relevant. */
  readonly briefPointersWithReason: number;
  readonly briefCharacters: number;
  readonly replies: number;
  /** Replies that gave one of the statuses the format names. */
  readonly repliesWithStatus: number;
  readonly replyPointers: number;
  readonly replyCharacters: number;
}

export interface AuditSummary {
  readonly agents: readonly AgentActivity[];
  readonly handoffs: HandoffTally;
  /** Every agent's tokens added. `undefined` when none were recorded. */
  readonly tokens: TokenTotals | undefined;
}

export interface SummaryFilter {
  /** Keep only events for this issue, e.g. `#87`. */
  readonly issueRef?: string;
  /** Keep, in the file lists, only paths that start with this prefix. */
  readonly under?: string;
}

interface Tally {
  agentRole: string;
  toolCalls: Record<string, number>;
  failedCalls: number;
  violations: number;
  filesRead: Set<string>;
  filesWritten: Set<string>;
  /** The last totals seen for each run, keyed by session and host agent id. */
  tokensByRun: Map<string, TokenTotals>;
}

/** Summarize audit events by agent, in the order each agent first appears. */
export function summarizeAudit(events: readonly AuditEvent[], filter: SummaryFilter = {}): AuditSummary {
  const tallies = new Map<string, Tally>();
  const tallyFor = (event: AuditEvent): Tally => {
    let tally = tallies.get(event.agentId);
    if (tally === undefined) {
      tally = {
        agentRole: event.agentRole,
        toolCalls: {},
        failedCalls: 0,
        violations: 0,
        filesRead: new Set(),
        filesWritten: new Set(),
        tokensByRun: new Map(),
      };
      tallies.set(event.agentId, tally);
    }
    return tally;
  };

  const handoffs = { briefs: 0, completeBriefs: 0, briefPointers: 0, briefPointersWithReason: 0, briefCharacters: 0, replies: 0, repliesWithStatus: 0, replyPointers: 0, replyCharacters: 0 };

  for (const event of events) {
    if (filter.issueRef !== undefined && event.issueRef !== filter.issueRef) {
      continue;
    }
    const tally = tallyFor(event);
    const { details } = event;

    const brief = event.eventType === 'tool.invoked' ? asRecord(details['brief']) : undefined;
    if (brief !== undefined) {
      handoffs.briefs += 1;
      handoffs.completeBriefs += Array.isArray(brief['missingSections']) && brief['missingSections'].length === 0 ? 1 : 0;
      handoffs.briefPointers += numberOf(brief['pointers']);
      handoffs.briefPointersWithReason += numberOf(brief['pointersWithReason']);
      handoffs.briefCharacters += numberOf(brief['length']);
    }
    const reply = event.eventType === 'tool.completed' ? asRecord(details['reply']) : undefined;
    if (reply !== undefined) {
      handoffs.replies += 1;
      handoffs.repliesWithStatus += typeof reply['status'] === 'string' ? 1 : 0;
      handoffs.replyPointers += numberOf(reply['pointers']);
      handoffs.replyCharacters += numberOf(reply['length']);
    }

    if (event.eventType === 'tool.invoked') {
      tally.toolCalls[event.action] = (tally.toolCalls[event.action] ?? 0) + 1;
    } else if (event.eventType === 'tool.completed') {
      if (event.result === 'failure') {
        tally.failedCalls += 1;
      }
      // A file counts once the call completed without failing: an attempt the
      // scope check refused read and wrote nothing.
      const filePath = details['filePath'];
      if (event.result === 'success' && typeof filePath === 'string' && isUnder(filePath, filter.under)) {
        (details['access'] === 'write' ? tally.filesWritten : tally.filesRead).add(filePath);
      }
    } else if (event.eventType === 'scope.violation' || event.eventType === 'tool.blocked') {
      tally.violations += 1;
    } else if (event.eventType === 'agent.completed' && isTokenTotals(details['tokens'])) {
      // Cumulative for a run, so a later event replaces an earlier one.
      tally.tokensByRun.set(`${event.sessionId}/${String(details['hostAgentId'] ?? 'main')}`, details['tokens']);
    }
  }

  const agents: AgentActivity[] = [...tallies.entries()].map(([agentId, tally]) => ({
    agentId,
    agentRole: tally.agentRole,
    toolCalls: tally.toolCalls,
    failedCalls: tally.failedCalls,
    violations: tally.violations,
    filesRead: [...tally.filesRead].sort(),
    filesWritten: [...tally.filesWritten].sort(),
    tokens: tally.tokensByRun.size === 0 ? undefined : [...tally.tokensByRun.values()].reduce(addTokens, NO_TOKENS),
    runs: tally.tokensByRun.size,
  }));
  const counted = agents.flatMap((agent) => (agent.tokens !== undefined ? [agent.tokens] : []));
  return { agents, handoffs, tokens: counted.length === 0 ? undefined : counted.reduce(addTokens, NO_TOKENS) };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isUnder(filePath: string, prefix: string | undefined): boolean {
  if (prefix === undefined) {
    return true;
  }
  const directory = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return filePath === prefix || filePath.startsWith(directory);
}

function isTokenTotals(value: unknown): value is TokenTotals {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return ['input', 'output', 'cacheCreation', 'cacheRead', 'total', 'replies'].every(
    (key) => typeof record[key] === 'number',
  );
}

/** A summary as text a person reads. */
export function formatSummary(summary: AuditSummary): string {
  if (summary.agents.length === 0) {
    return 'No audit events.\n';
  }
  const lines: string[] = [];
  for (const agent of summary.agents) {
    const calls = Object.entries(agent.toolCalls).map(([tool, count]) => `${tool} ${count}`);
    lines.push(`${agent.agentId} (${agent.agentRole})`);
    lines.push(`  tool calls: ${calls.length > 0 ? calls.join(', ') : 'none'}`);
    lines.push(`  failed: ${agent.failedCalls}   refused or reported: ${agent.violations}`);
    lines.push(`  read:    ${agent.filesRead.length > 0 ? agent.filesRead.join(', ') : 'nothing'}`);
    lines.push(`  written: ${agent.filesWritten.length > 0 ? agent.filesWritten.join(', ') : 'nothing'}`);
    lines.push(`  tokens:  ${formatTokens(agent.tokens)}${agent.runs > 1 ? ` over ${agent.runs} runs` : ''}`);
  }
  const { handoffs } = summary;
  if (handoffs.briefs > 0 || handoffs.replies > 0) {
    lines.push(
      `handoffs: ${handoffs.briefs} briefs (${handoffs.completeBriefs} with every part; ${handoffs.briefPointers} pointers, ${handoffs.briefPointersWithReason} with a reason; ${handoffs.briefCharacters} characters)`,
      `          ${handoffs.replies} replies (${handoffs.repliesWithStatus} with a status; ${handoffs.replyPointers} pointers; ${handoffs.replyCharacters} characters)`,
    );
  }
  lines.push(`all agents: ${formatTokens(summary.tokens)}`);
  return `${lines.join('\n')}\n`;
}

function formatTokens(tokens: TokenTotals | undefined): string {
  return tokens === undefined
    ? 'not recorded'
    : `${tokens.total} (input ${tokens.input}, output ${tokens.output}, cache write ${tokens.cacheCreation}, cache read ${tokens.cacheRead}; ${tokens.replies} replies)`;
}

/** Every event in a project's audit trail, oldest file first. A line that is not JSON is skipped. */
export function readAuditTrail(projectRoot: string): AuditEvent[] {
  const auditDir = join(projectRoot, AUDIT_DIRECTORY);
  if (!existsSync(auditDir)) {
    return [];
  }
  return readdirSync(auditDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) => readFileSync(join(auditDir, name), 'utf8').split('\n'))
    .flatMap((line) => {
      try {
        return line.length > 0 ? [JSON.parse(line) as AuditEvent] : [];
      } catch {
        return [];
      }
    });
}

function main(argv: readonly string[]): void {
  const valueOf = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const projectRoot = argv[0];
  if (projectRoot === undefined || projectRoot.startsWith('--')) {
    console.error('audit-report: expected a project root');
    process.exitCode = 1;
    return;
  }
  const issue = valueOf('--issue');
  const under = valueOf('--under');
  const summary = summarizeAudit(readAuditTrail(resolve(projectRoot)), {
    ...(issue !== undefined ? { issueRef: `#${issue.replace(/^#/, '')}` } : {}),
    ...(under !== undefined ? { under } : {}),
  });
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(summary, null, 2)}\n` : formatSummary(summary));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
