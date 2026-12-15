/**
 * agents/src/host/audit-hook-runner.ts
 *
 * The audit hook for a host harness (issue #87, ADR-014): what a host runs so
 * that the audit trail can say which agent did what, and what it cost,
 * without anyone reading a transcript.
 *
 * It is a separate program from the scope check (./scope-check-runner.ts) on
 * purpose. The scope check decides and must fail closed. This one only
 * records, and a failure to record must not stop the work: it exits 1, which a
 * host reports and does not act on. It never writes to standard output, so it
 * can never be read as a permission decision.
 *
 * Modes, and the host events each is wired to (./project-layer.ts):
 *
 *   - `tool-invoked`   — PreToolUse. Writes `tool.invoked`.
 *   - `tool-completed` — PostToolUse and PostToolUseFailure. Writes
 *     `tool.completed`, joined to its `tool.invoked` on the tool-use id
 *     (ADR-006).
 *   - `usage`          — SubagentStop, Stop and SessionEnd. Writes
 *     `agent.completed` with the agent's token totals so far, read from the
 *     host's transcript (./token-usage.ts).
 *
 * What an event carries beyond the standalone application's:
 *
 *   - `hostAgentId`: the host's id for this run of the agent, absent for the
 *     main session. Two runs of the coder in one session are told apart by it.
 *   - `filePath` and `access` on a file tool: the project-relative path and
 *     whether it was read or written. This is how "which staging files did
 *     each agent read and write" is answered (./audit-report.ts).
 *   - `issueRef`: the issue the checked-out branch names (`87/…` → `#87`),
 *     which is the task the totals are kept per.
 *   - `brief` and `reply` on a hand-off to a specialist: whether each has the
 *     parts the handoff format asks for, how many pointers it carries, and how
 *     long it is (./handoff.ts, issue #88).
 *
 * A `usage` event is cumulative for one run of one agent, and a main session
 * writes one at the end of every turn. A reader takes the last one for each
 * session and host agent id; ./audit-report.ts does.
 *
 * A host fires SubagentStop before it has written the sub-agent's last reply
 * to the transcript (observed on 2.1.159: the totals at that moment were a
 * quarter short). So each time the main session stops, the totals of every
 * sub-agent it ran are read and written again. The figure from SubagentStop
 * is what remains if the session never reaches a stop of its own.
 *
 * Long strings in a tool's input (a file's content) are cut short: the trail
 * records what was done, and the file itself holds what was written.
 *
 * A call the scope check denies still has a `tool.invoked` here: both hooks
 * run before the tool. It has no `tool.completed`, and it has the scope
 * check's own `scope.violation` or `tool.blocked` beside it.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { z } from 'zod/v4';

import { readBranchState } from '../git/branch-state.js';
import { readTextFileOrUndefined } from '../git/system-git.js';
import type { AuditEvent, AuditResult } from '../hooks/audit-logger.js';

import { describeBrief, describeReply } from './handoff.js';
import { IDENTITY_REGISTRY_PATH, parseIdentityRegistry, type IdentityRegistry } from './identity-registry.js';
import { AUDIT_DIRECTORY, createJsonlAuditLogger } from './jsonl-audit-logger.js';
import { listSubAgentRuns, subAgentTranscriptPath, sumTranscriptUsage } from './token-usage.js';
import { UNIDENTIFIED_AGENT } from './tool-scope.js';

export const AUDIT_HOOK_MODES = ['tool-invoked', 'tool-completed', 'usage'] as const;
export type AuditHookMode = (typeof AUDIT_HOOK_MODES)[number];

/** The exit code for "could not record". A host reports it and carries on. */
export const EXIT_NOT_RECORDED = 1;

/** Strings in a tool's input longer than this are cut to it. */
export const MAX_PARAMETER_LENGTH = 300;

const PROJECT_DIR_VARIABLE = 'CLAUDE_PROJECT_DIR';
const UNKNOWN_PROJECT = 'unknown';

/** The tools that name one file, and what they do to it. */
const FILE_ACCESS: Readonly<Record<string, 'read' | 'write'>> = {
  Read: 'read',
  Write: 'write',
  Edit: 'write',
  MultiEdit: 'write',
  NotebookEdit: 'write',
};

/** Everything the program is given, so a test can run it without a process. */
export interface AuditHookInvocation {
  readonly argv: readonly string[];
  readonly stdin: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  readonly generateEventId?: () => string;
}

export interface AuditHookOutcome {
  readonly exitCode: number;
  readonly stderr: string;
}

/** What any host hook sends that this program uses. Unknown fields are ignored. */
const hookInputSchema = z.object({
  hook_event_name: z.string(),
  session_id: z.string(),
  cwd: z.string(),
  transcript_path: z.string().optional(),
  agent_transcript_path: z.string().optional(),
  agent_type: z.string().optional(),
  agent_id: z.string().optional(),
  tool_name: z.string().optional(),
  tool_input: z.unknown().optional(),
  tool_response: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  error: z.unknown().optional(),
});
type HookInput = z.infer<typeof hookInputSchema>;

/** Run the audit hook once. Never throws. */
export async function runAuditHook(invocation: AuditHookInvocation): Promise<AuditHookOutcome> {
  const mode = invocation.argv[0];
  if (!(AUDIT_HOOK_MODES as readonly string[]).includes(mode ?? '')) {
    return notRecorded(`expected a mode (${AUDIT_HOOK_MODES.join(' | ')}), got ${mode === undefined ? 'none' : `"${mode}"`}`);
  }

  try {
    const input = hookInputSchema.parse(JSON.parse(invocation.stdin));
    const projectRoot = realpathSync(resolve(invocation.environment[PROJECT_DIR_VARIABLE] ?? input.cwd));
    const now = invocation.now ?? (() => new Date());
    const generateEventId = invocation.generateEventId ?? randomUUID;
    const context = { projectRoot, registry: readRegistry(projectRoot), timestamp: now().toISOString() };
    const inputs = mode === 'usage' ? [input, ...subAgentStopsOf(input)] : [input];
    const logger = createJsonlAuditLogger(join(projectRoot, AUDIT_DIRECTORY), now);
    for (const each of inputs) {
      await logger.log(buildEvent(mode as AuditHookMode, each, { ...context, eventId: generateEventId() }));
    }
    return { exitCode: 0, stderr: '' };
  } catch (error) {
    return notRecorded(error instanceof Error ? error.message : String(error));
  }
}

function notRecorded(why: string): AuditHookOutcome {
  return { exitCode: EXIT_NOT_RECORDED, stderr: `audit-hook: not recorded — ${why}\n` };
}

interface EventContext {
  readonly projectRoot: string;
  /** `undefined` when the project has no registry, or one that cannot be read. */
  readonly registry: IdentityRegistry | undefined;
  readonly timestamp: string;
  readonly eventId: string;
}

/** A registry that is missing or broken is the scope check's to refuse; here the action is still recorded. */
function readRegistry(projectRoot: string): IdentityRegistry | undefined {
  try {
    return parseIdentityRegistry(readFileSync(join(projectRoot, IDENTITY_REGISTRY_PATH), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * When the main session stops: one more input per sub-agent it ran, shaped as
 * the host's own SubagentStop, so each sub-agent's totals are read again now
 * that its transcript is complete. Empty for a sub-agent's own stop.
 */
function subAgentStopsOf(input: HookInput): HookInput[] {
  if (input.agent_id !== undefined || input.transcript_path === undefined) {
    return [];
  }
  return listSubAgentRuns(input.transcript_path, input.session_id).map((run) => ({
    hook_event_name: input.hook_event_name,
    session_id: input.session_id,
    cwd: input.cwd,
    agent_type: run.agentType,
    agent_id: run.agentId,
    agent_transcript_path: run.transcriptPath,
  }));
}

function buildEvent(mode: AuditHookMode, input: HookInput, context: EventContext): AuditEvent {
  if (mode === 'usage') {
    return buildUsageEvent(input, context);
  }
  if (input.tool_name === undefined) {
    throw new Error(`a ${input.hook_event_name} input with no tool_name`);
  }
  const failure = mode === 'tool-completed' ? failureOf(input) : undefined;
  const result: AuditResult = mode === 'tool-invoked' ? 'pending' : failure === undefined ? 'success' : 'failure';

  return {
    ...eventBase(input, context),
    eventType: mode === 'tool-invoked' ? 'tool.invoked' : 'tool.completed',
    action: input.tool_name,
    details: {
      tool: input.tool_name,
      parameters: shortened(input.tool_input),
      ...(input.tool_use_id !== undefined ? { toolUseId: input.tool_use_id } : {}),
      ...fileAccessOf(input.tool_name, input.tool_input, input.cwd, context.projectRoot),
      ...handoffOf(mode, input),
      ...hostDetails(input),
    },
    result,
    ...(failure !== undefined ? { reason: failure } : {}),
  };
}

/** The fields every event of this hook shares: who, where, when, for which task. */
function eventBase(
  input: HookInput,
  context: EventContext,
): Pick<AuditEvent, 'id' | 'timestamp' | 'projectId' | 'agentId' | 'agentRole' | 'delegationChain' | 'sessionId' | 'issueRef'> {
  const { registry } = context;
  const identity =
    registry === undefined || input.agent_type === undefined
      ? undefined
      : registry.identityOf(input.agent_type, new Date(context.timestamp));
  const issueRef = issueOfBranch(context.projectRoot);

  return {
    id: context.eventId,
    timestamp: context.timestamp,
    projectId: registry?.projectId ?? UNKNOWN_PROJECT,
    agentId: identity?.id ?? UNIDENTIFIED_AGENT,
    agentRole: identity?.role ?? UNIDENTIFIED_AGENT,
    delegationChain: identity?.delegationChain ?? (registry !== undefined ? [registry.human] : []),
    sessionId: input.session_id,
    ...(issueRef !== undefined ? { issueRef } : {}),
  };
}

function hostDetails(input: HookInput): Record<string, unknown> {
  return {
    ...(input.agent_id !== undefined ? { hostAgentId: input.agent_id } : {}),
    ...(input.agent_type !== undefined ? { hostAgentType: input.agent_type } : {}),
  };
}

/** `#87` for a branch named `87/audit-hook`; `undefined` for any other. */
function issueOfBranch(projectRoot: string): string | undefined {
  const branch = readBranchState(projectRoot, readTextFileOrUndefined);
  const issue = branch.kind === 'branch' ? /^(\d+)\//.exec(branch.name)?.[1] : undefined;
  return issue !== undefined ? `#${issue}` : undefined;
}

/** The file a file tool names, relative to the project, and what the tool does to it. */
function fileAccessOf(
  toolName: string,
  toolInput: unknown,
  cwd: string,
  projectRoot: string,
): { filePath?: string; access?: 'read' | 'write' } {
  const access = FILE_ACCESS[toolName];
  const record = typeof toolInput === 'object' && toolInput !== null ? (toolInput as Record<string, unknown>) : {};
  const named = record['file_path'] ?? record['notebook_path'];
  if (access === undefined || typeof named !== 'string' || named.length === 0) {
    return {};
  }
  const absolute = isAbsolute(named) ? named : resolve(cwd, named);
  const inProject = relative(projectRoot, absolute);
  // A path outside the project is kept as given: it is still what was touched.
  const filePath = inProject.startsWith('..') || isAbsolute(inProject) ? absolute : inProject.split('\\').join('/');
  return { filePath, access };
}

/** The tools a coordinator hands work to a specialist with. Hosts have used both names. */
const HANDOFF_TOOLS: readonly string[] = ['Agent', 'Task'];

/**
 * For a hand-off to a specialist: how the brief, and afterwards the reply,
 * measure up against the handoff format (./handoff.ts). Described from the
 * whole text, before it is cut short for the trail.
 */
function handoffOf(mode: AuditHookMode, input: HookInput): Record<string, unknown> {
  if (input.tool_name === undefined || !HANDOFF_TOOLS.includes(input.tool_name)) {
    return {};
  }
  const record = typeof input.tool_input === 'object' && input.tool_input !== null ? (input.tool_input as Record<string, unknown>) : {};
  const to = typeof record['subagent_type'] === 'string' ? { handoffTo: record['subagent_type'] } : {};
  if (mode === 'tool-invoked') {
    return typeof record['prompt'] === 'string' ? { ...to, brief: describeBrief(record['prompt']) } : to;
  }
  const reply = textOf(input.tool_response);
  return reply.length > 0 ? { ...to, reply: describeReply(reply) } : to;
}

/** The text in a tool's response, whatever shape the host gives it. */
function textOf(response: unknown): string {
  if (typeof response === 'string') {
    return response;
  }
  if (Array.isArray(response)) {
    return response.map(textOf).filter((text) => text.length > 0).join('\n');
  }
  if (typeof response === 'object' && response !== null) {
    const record = response as Record<string, unknown>;
    return textOf(record['text'] ?? record['content'] ?? record['result'] ?? '');
  }
  return '';
}

/** Why a completed tool call failed, or `undefined` when it did not. */
function failureOf(input: HookInput): string | undefined {
  if (input.hook_event_name === 'PostToolUseFailure') {
    return typeof input.error === 'string' && input.error.length > 0 ? cut(input.error) : 'The tool call failed';
  }
  const response = input.tool_response;
  if (typeof response === 'object' && response !== null) {
    const record = response as Record<string, unknown>;
    if (record['is_error'] === true || record['isError'] === true) {
      const message = record['error'] ?? record['message'];
      return typeof message === 'string' && message.length > 0 ? cut(message) : 'Tool reported an error';
    }
  }
  return undefined;
}

/** A tool's input with every long string cut short, as an object. */
function shortened(toolInput: unknown): Record<string, unknown> {
  const value = shortenValue(toolInput);
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function shortenValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return cut(value);
  }
  if (Array.isArray(value)) {
    return value.map(shortenValue);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shortenValue(inner)]));
  }
  return value;
}

function cut(text: string): string {
  return text.length <= MAX_PARAMETER_LENGTH
    ? text
    : `${text.slice(0, MAX_PARAMETER_LENGTH)}… [${text.length} characters in all]`;
}

/**
 * The token totals of the agent that just stopped. For a sub-agent the host's
 * own path to its transcript is used when it sends one, and the observed
 * layout otherwise. When no transcript can be read the event says so and
 * carries no totals: an absent number, not a zero.
 */
function buildUsageEvent(input: HookInput, context: EventContext): AuditEvent {
  const transcriptPath =
    input.agent_id === undefined
      ? input.transcript_path
      : (input.agent_transcript_path ??
        (input.transcript_path !== undefined
          ? subAgentTranscriptPath(input.transcript_path, input.session_id, input.agent_id)
          : undefined));
  const transcript = transcriptPath === undefined ? undefined : readTextFileOrUndefined(transcriptPath);

  return {
    ...eventBase(input, context),
    eventType: 'agent.completed',
    action: `Token use at ${input.hook_event_name}`,
    details: {
      hostEvent: input.hook_event_name,
      ...(transcript !== undefined ? { tokens: sumTranscriptUsage(transcript) } : { tokensUnavailable: 'no transcript could be read' }),
      ...hostDetails(input),
    },
    result: transcript !== undefined ? 'success' : 'failure',
    ...(transcript === undefined ? { reason: 'No transcript could be read, so no token totals were recorded' } : {}),
  };
}
