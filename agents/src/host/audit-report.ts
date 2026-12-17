/**
 * agents/src/host/audit-report.ts
 *
 * Reads a project's audit trail and says, by agent, who did what and what it
 * cost (issue #87, ADR-014). It is the proof that the trail answers those
 * questions on its own: this module is given the events and the model calls
 * recorded beside them, and nothing else — no transcript, no registry.
 *
 * A model call names a run and not an agent (./token-usage.ts). The events of
 * that run name the agent, so a call is counted under the agent whose events
 * carry the same session and host agent id.
 *
 * A total that is known to be too low says so: when a run has events and no
 * model call (a session started without the launcher), and when the launcher
 * noted that it lost some.
 *
 * As a program:
 *
 *     node dist/host/audit-report.js <project-root> [--issue <number>] [--under <path-prefix>] [--json | --handoffs]
 *
 * `--issue` keeps the events of one task. `--under` keeps, in the lists of
 * files read and written, the paths under one directory; it is how the files
 * of a task's staging directory are picked out. `--handoffs` prints what the
 * agents said to each other, in order, in place of the summary.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { AuditEvent } from '../hooks/audit-logger.js';

import { AUDIT_DIRECTORY } from './jsonl-audit-logger.js';
import { removedDaysOf } from './prune-audit.js';
import { isStartedProgram } from './real-path.js';
import { addModelCall, addTokens, NO_TOKENS, readUsage, type TokenTotals, type UsageRecord } from './token-usage.js';
import { UNIDENTIFIED_AGENT } from './tool-scope.js';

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
  /** Every model call of the agent, added. `undefined` when none was recorded. */
  readonly tokens: TokenTotals | undefined;
  /** Runs of the agent that made a recorded model call. */
  readonly runs: number;
  /** Runs of the agent with events and no recorded model call. Above zero, `tokens` is too low. */
  readonly runsNotRecorded: number;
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
  /** Reports of model calls the launcher could not keep. Above zero, the figures are too low. */
  readonly reportsLost: number;
}

export interface SummaryFilter {
  /** Keep only events and model calls for this issue, e.g. `#87`. */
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
  tokens: TokenTotals | undefined;
  /** The runs `tokens` covers, as {@link runOf} names them. */
  runs: Set<string>;
  /** The runs its events belong to. */
  runsSeen: Set<string>;
}

/** One run of one agent: a session, and within it a sub-agent's run or the main session. */
function runOf(sessionId: string, hostAgentId: unknown): string {
  return `${sessionId}/${typeof hostAgentId === 'string' ? hostAgentId : 'main'}`;
}

/** Summarize a trail by agent, in the order each agent first appears. */
export function summarizeAudit(
  events: readonly AuditEvent[],
  usage: UsageRecord = { calls: [], gaps: [] },
  filter: SummaryFilter = {},
): AuditSummary {
  const tallies = new Map<string, Tally>();
  const tallyFor = (agent: Pick<AuditEvent, 'agentId' | 'agentRole'>): Tally => {
    let tally = tallies.get(agent.agentId);
    if (tally === undefined) {
      tally = {
        agentRole: agent.agentRole,
        toolCalls: {},
        failedCalls: 0,
        violations: 0,
        filesRead: new Set(),
        filesWritten: new Set(),
        tokens: undefined,
        runs: new Set(),
        runsSeen: new Set(),
      };
      tallies.set(agent.agentId, tally);
    }
    return tally;
  };

  const handoffs = { briefs: 0, completeBriefs: 0, briefPointers: 0, briefPointersWithReason: 0, briefCharacters: 0, replies: 0, repliesWithStatus: 0, replyPointers: 0, replyCharacters: 0 };

  // From every event, filtered or not: a run's agent does not depend on the task.
  const agentOfRun = new Map<string, Pick<AuditEvent, 'agentId' | 'agentRole'>>();
  for (const event of events) {
    const run = runOf(event.sessionId, event.details['hostAgentId']);
    if (event.agentId !== UNIDENTIFIED_AGENT && !agentOfRun.has(run)) {
      agentOfRun.set(run, event);
    }
    if (filter.issueRef !== undefined && event.issueRef !== filter.issueRef) {
      continue;
    }
    const tally = tallyFor(event);
    tally.runsSeen.add(run);
    const { details } = event;

    const brief = event.eventType === 'tool.invoked' ? asRecord(details['brief']) : undefined;
    if (brief !== undefined) {
      handoffs.briefs += 1;
      handoffs.completeBriefs += Array.isArray(brief['missingSections']) && brief['missingSections'].length === 0 ? 1 : 0;
      handoffs.briefPointers += numberOf(brief['pointers']);
      handoffs.briefPointersWithReason += numberOf(brief['pointersWithReason']);
      handoffs.briefCharacters += numberOf(brief['length']);
    }
    // On `agent.completed`. Trails written before #107 have it on the hand-off's `tool.completed`; no hand-off has both.
    const reply = asRecord(details['reply']);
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
    }
  }

  for (const call of usage.calls) {
    if (filter.issueRef !== undefined && call.issueRef !== filter.issueRef) {
      continue;
    }
    const run = runOf(call.sessionId, call.hostAgentId);
    const tally = tallyFor(agentOfRun.get(run) ?? { agentId: UNIDENTIFIED_AGENT, agentRole: UNIDENTIFIED_AGENT });
    tally.tokens = addModelCall(tally.tokens ?? NO_TOKENS, call);
    tally.runs.add(run);
  }

  // Filtered or not: a run whose calls went to another issue was still recorded.
  const recordedRuns = new Set(usage.calls.map((call) => runOf(call.sessionId, call.hostAgentId)));
  const agents: AgentActivity[] = [...tallies.entries()].map(([agentId, tally]) => ({
    agentId,
    agentRole: tally.agentRole,
    toolCalls: tally.toolCalls,
    failedCalls: tally.failedCalls,
    violations: tally.violations,
    filesRead: [...tally.filesRead].sort(),
    filesWritten: [...tally.filesWritten].sort(),
    tokens: tally.tokens,
    runs: tally.runs.size,
    runsNotRecorded: [...tally.runsSeen].filter((run) => !recordedRuns.has(run)).length,
  }));
  const counted = agents.flatMap((agent) => (agent.tokens !== undefined ? [agent.tokens] : []));
  const reportsLost = usage.gaps
    // A gap that names no issue could belong to any of them.
    .filter((gap) => filter.issueRef === undefined || gap.issueRef === undefined || gap.issueRef === filter.issueRef)
    .reduce((sum, gap) => sum + gap.missing, 0);
  return { agents, handoffs, reportsLost, tokens: counted.length === 0 ? undefined : counted.reduce(addTokens, NO_TOKENS) };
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

/** A summary as text a person reads. */
export function formatSummary(summary: AuditSummary): string {
  const lines: string[] = summary.agents.length === 0 ? ['No audit events.'] : [];
  for (const agent of summary.agents) {
    const calls = Object.entries(agent.toolCalls).map(([tool, count]) => `${tool} ${count}`);
    lines.push(`${agent.agentId} (${agent.agentRole})`);
    lines.push(`  tool calls: ${calls.length > 0 ? calls.join(', ') : 'none'}`);
    lines.push(`  failed: ${agent.failedCalls}   refused or reported: ${agent.violations}`);
    lines.push(`  read:    ${agent.filesRead.length > 0 ? agent.filesRead.join(', ') : 'nothing'}`);
    lines.push(`  written: ${agent.filesWritten.length > 0 ? agent.filesWritten.join(', ') : 'nothing'}`);
    const missing = agent.tokens !== undefined && agent.runsNotRecorded > 0 ? `; ${agent.runsNotRecorded} more not recorded` : '';
    lines.push(`  tokens:  ${formatTokens(agent.tokens)}${agent.runs > 1 || missing !== '' ? ` over ${agent.runs} run${agent.runs === 1 ? '' : 's'}` : ''}${missing}`);
  }
  const { handoffs } = summary;
  if (handoffs.briefs > 0 || handoffs.replies > 0) {
    lines.push(
      `handoffs: ${handoffs.briefs} briefs (${handoffs.completeBriefs} with every part; ${handoffs.briefPointers} pointers, ${handoffs.briefPointersWithReason} with a reason; ${handoffs.briefCharacters} characters)`,
      `          ${handoffs.replies} replies (${handoffs.repliesWithStatus} with a status; ${handoffs.replyPointers} pointers; ${handoffs.replyCharacters} characters)`,
    );
  }
  if (summary.agents.length > 0) {
    lines.push(`all agents: ${formatTokens(summary.tokens)}`);
  }
  const runsNotRecorded = summary.agents.reduce((sum, agent) => sum + agent.runsNotRecorded, 0);
  const reasons = [
    ...(summary.tokens !== undefined && runsNotRecorded > 0 ? [`agent runs with no token use recorded: ${runsNotRecorded}`] : []),
    ...(summary.reportsLost > 0 ? [`reports of token use that could not be kept: ${summary.reportsLost}`] : []),
  ];
  if (reasons.length > 0) {
    lines.push(`INCOMPLETE, the figures above are too low: ${reasons.join('; ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatTokens(tokens: TokenTotals | undefined): string {
  return tokens === undefined
    ? 'not recorded'
    : `${tokens.total} (input ${tokens.input}, output ${tokens.output}, cache write ${tokens.cacheCreation}, cache read ${tokens.cacheRead}; ${tokens.calls} model calls)`;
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

/** Every brief and reply in the events, in order, as text a person reads. */
export function formatHandoffs(events: readonly AuditEvent[], issueRef?: string): string {
  const messages = events
    .filter((event) => issueRef === undefined || event.issueRef === issueRef)
    .flatMap((event) => {
      const { details } = event;
      const text = asRecord(details['brief'])?.['text'] ?? asRecord(details['reply'])?.['text'];
      if (typeof text !== 'string') {
        return [];
      }
      const heading = details['brief'] !== undefined ? `${event.agentRole} to ${String(details['handoffTo'] ?? 'unknown')}` : `${event.agentRole} replies`;
      return [`=== ${event.timestamp}  ${heading}\n\n${text.trim()}\n`];
    });
  return messages.length > 0 ? printable(messages.join('\n')) : 'No briefs or replies with their text in the trail.\n';
}

/**
 * Text without the characters a terminal acts on, newlines and tabs aside.
 * Agents quote files and output they did not write, and an escape sequence in
 * one could hide part of what is printed here or set the clipboard.
 */
function printable(text: string): string {
  return text.replace(/(?![\n\t])\p{Cc}/gu, '');
}

/** What is missing because it was removed on purpose (./prune-audit.ts), or nothing. */
export function formatRemovedDays(days: readonly string[]): string {
  const [first] = days;
  const last = days[days.length - 1];
  return first === undefined ? '' : `removed from the trail: ${days.length} day(s), from ${first} to ${String(last)}. What was recorded before that is not in the figures above.\n`;
}

/** Summarize everything recorded in a project's `.sdlc/audit/`. */
export function summarizeProject(projectRoot: string, filter: SummaryFilter = {}): AuditSummary {
  return summarizeAudit(readAuditTrail(projectRoot), readUsage(projectRoot), filter);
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
  const issueRef = issue !== undefined ? `#${issue.replace(/^#/, '')}` : undefined;
  const removedDays = removedDaysOf(resolve(projectRoot));
  if (argv.includes('--handoffs')) {
    process.stdout.write(formatHandoffs(readAuditTrail(resolve(projectRoot)), issueRef) + formatRemovedDays(removedDays));
    return;
  }
  const under = valueOf('--under');
  const summary = summarizeProject(resolve(projectRoot), {
    ...(issueRef !== undefined ? { issueRef } : {}),
    ...(under !== undefined ? { under } : {}),
  });
  process.stdout.write(
    argv.includes('--json') ? `${JSON.stringify({ ...summary, removedDays }, null, 2)}\n` : formatSummary(summary) + formatRemovedDays(removedDays),
  );
}

if (isStartedProgram(import.meta.url)) {
  main(process.argv.slice(2));
}
