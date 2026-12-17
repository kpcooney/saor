/**
 * agents/src/host/audit-hook-runner.ts
 *
 * The audit hook for a host harness (issue #87, ADR-014): what a host runs so
 * that the audit trail can say which agent did what without anyone reading a
 * transcript. What each agent cost is recorded beside it by ./session.ts.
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
 *   - `agent-stopped`  — SubagentStop and Stop. Writes `agent.completed`. It
 *     is the only event of a run that called no tool, so it is what ties that
 *     run's token use to its agent (./token-usage.ts).
 *
 * What an event carries beyond the standalone application's:
 *
 *   - `hostAgentId`: the host's id for this run of the agent, absent for the
 *     main session. Two runs of the coder in one session are told apart by it.
 *   - `filePath` and `access` on a file tool: the project-relative path and
 *     whether it was read or written. This is how "which staging files did
 *     each agent read and write" is answered (./audit-report.ts).
 *   - `issueRef`: the issue the checked-out branch names (`87/…` → `#87`),
 *     which is the task the event belongs to.
 *   - `brief` on the call that hands work to a specialist, and `reply` on that
 *     specialist's `agent.completed`: whether each has the parts the handoff
 *     format asks for, how many pointers it carries, how long it is
 *     (./handoff.ts, issue #88), and its text. The reply is not taken from the result of the
 *     call: a specialist may run in the background, and the call then returns
 *     before there is a reply (#107).
 *   - `handoffRun` on a completed hand-off: the `hostAgentId` of the run it
 *     started, which joins the brief to the reply.
 *
 * Long strings in a tool's input (a file's content) are cut short: the trail
 * records what was done, and the file itself holds what was written. The text
 * of a brief or a reply is kept, because nothing else holds it but the host's
 * transcript (#110).
 *
 * What looks like a password, token or key is masked first (./mask-secrets.ts).
 *
 * A call the scope check denies still has a `tool.invoked` here: both hooks
 * run before the tool. It has no `tool.completed`, and it has the scope
 * check's own `scope.violation` or `tool.blocked` beside it.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { z } from 'zod/v4';

import type { AuditEvent, AuditResult } from '../hooks/audit-logger.js';

import { describeBrief, describeReply, type ReplyDescription } from './handoff.js';
import { IDENTITY_REGISTRY_PATH, parseIdentityRegistry, type IdentityRegistry } from './identity-registry.js';
import { issueOfBranch } from './issue-branch.js';
import { AUDIT_DIRECTORY, createJsonlAuditLogger } from './jsonl-audit-logger.js';
import { isSecretName, MASK, maskAndCut, MAX_MASKED_LENGTH } from './mask-secrets.js';
import { realPathOf } from './real-path.js';
import { UNIDENTIFIED_AGENT } from './tool-scope.js';

export const AUDIT_HOOK_MODES = ['tool-invoked', 'tool-completed', 'agent-stopped'] as const;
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
  agent_type: z.string().optional(),
  agent_id: z.string().optional(),
  tool_name: z.string().optional(),
  tool_input: z.unknown().optional(),
  tool_response: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  error: z.unknown().optional(),
  // Not checked here: an event is worth recording whatever the host put in it.
  last_assistant_message: z.unknown(),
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
    const logger = createJsonlAuditLogger(join(projectRoot, AUDIT_DIRECTORY), now);
    await logger.log(buildEvent(mode as AuditHookMode, input, { ...context, eventId: generateEventId() }));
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

function buildEvent(mode: AuditHookMode, input: HookInput, context: EventContext): AuditEvent {
  if (mode === 'agent-stopped') {
    return {
      ...eventBase(input, context),
      eventType: 'agent.completed',
      action: `Stopped at ${input.hook_event_name}`,
      details: { hostEvent: input.hook_event_name, ...replyOf(input), ...hostDetails(input) },
      result: 'success',
    };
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

/**
 * The file a file tool names, relative to the project, and what the tool does
 * to it. It is the file the path really names, as in the scope check: the
 * project may be open under a path that goes through a symbolic link.
 */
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
  const absolute = whereItReallyIs(resolve(cwd, named));
  const inProject = relative(projectRoot, absolute);
  // A path outside the project is kept whole: it is still what was touched.
  const filePath = inProject.startsWith('..') || isAbsolute(inProject) ? absolute : inProject.split('\\').join('/');
  return { filePath, access };
}

/** The tools a coordinator hands work to a specialist with. Hosts have used both names. */
const HANDOFF_TOOLS: readonly string[] = ['Agent', 'Task'];

/**
 * For a hand-off to a specialist: who it went to, how the brief measures up
 * against the handoff format (./handoff.ts), and afterwards which run it
 * started. The brief is described whole, before it is cut short for the trail.
 */
function handoffOf(mode: AuditHookMode, input: HookInput): Record<string, unknown> {
  if (input.tool_name === undefined || !HANDOFF_TOOLS.includes(input.tool_name)) {
    return {};
  }
  const toolInput = asRecord(input.tool_input);
  const to = typeof toolInput['subagent_type'] === 'string' ? { handoffTo: toolInput['subagent_type'] } : {};
  if (mode === 'tool-invoked') {
    return typeof toolInput['prompt'] === 'string' ? { ...to, brief: { ...describeBrief(toolInput['prompt']), text: keepText(toolInput['prompt']) } } : to;
  }
  const run = asRecord(input.tool_response)['agentId'];
  return typeof run === 'string' ? { ...to, handoffRun: run } : to;
}

/**
 * How a specialist's final message measures up against the handoff format.
 * The main session's last message is for the person, not a reply to a brief.
 */
function replyOf(input: HookInput): { reply?: ReplyDescription & { readonly text: string } } {
  const message = input.last_assistant_message;
  return input.hook_event_name === 'SubagentStop' && typeof message === 'string' && message.length > 0 ? { reply: { ...describeReply(message), text: keepText(message) } } : {};
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** The real path, or the path as given for a link that leads nowhere: that is still worth recording. */
function whereItReallyIs(absolutePath: string): string {
  try {
    return realPathOf(absolutePath);
  } catch {
    return absolutePath;
  }
}

/** Why a completed tool call failed, or `undefined` when it did not. */
function failureOf(input: HookInput): string | undefined {
  if (input.hook_event_name === 'PostToolUseFailure') {
    return typeof input.error === 'string' && input.error.length > 0 ? keep(input.error) : 'The tool call failed';
  }
  const response = input.tool_response;
  if (typeof response === 'object' && response !== null) {
    const record = response as Record<string, unknown>;
    if (record['is_error'] === true || record['isError'] === true) {
      const message = record['error'] ?? record['message'];
      return typeof message === 'string' && message.length > 0 ? keep(message) : 'Tool reported an error';
    }
  }
  return undefined;
}

/** A tool's input with secrets masked and every long string cut short, as an object. */
function shortened(toolInput: unknown): Record<string, unknown> {
  const value = shortenValue(toolInput);
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function shortenValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return keep(value);
  }
  if (Array.isArray(value)) {
    return value.map(shortenValue);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, typeof inner === 'string' && isSecretName(key) ? MASK : shortenValue(inner)]));
  }
  return value;
}

function keep(text: string): string {
  return maskAndCut(text, MAX_PARAMETER_LENGTH);
}

/** The text of a brief or a reply, with secrets masked. Cut only past the most that is masked in one go. */
function keepText(text: string): string {
  return maskAndCut(text, MAX_MASKED_LENGTH);
}
