/**
 * agents/src/host/tool-scope.ts
 *
 * Decides, before a tool runs on a host harness, whether the calling agent may
 * make that call. This is the host's counterpart of the SDK adapter in
 * ../hooks/scope-enforcement.ts: the rules are the same function,
 * `evaluateToolCall`, and only the way the call arrives and the answer leaves
 * is different.
 *
 * Three things differ from the standalone application:
 *
 *   - **The caller is looked up, not given.** The host reports the calling
 *     agent's name; its identity comes from the registry
 *     (./identity-registry.ts). A caller with no name, or a name the registry
 *     does not define, is denied. Fail closed: a session that is not one of
 *     the defined agents has no scope to check against.
 *   - **There is no "allow".** The check either denies or has no opinion. On a
 *     host, a hook that answers "allow" replaces the person's own permission
 *     decision; this check is a limit on agents, not a grant.
 *   - **Blocked calls carry their tool-use id.** The denial event records it
 *     in `details.toolUseId`, so it can be joined to the call's `tool.invoked`
 *     event exactly (ADR-006) instead of by tool name and time.
 *
 * Like the SDK adapter, this module does no I/O. The caller reads the registry
 * and the branch, supplies the function that resolves real paths, and writes
 * the audit event.
 *
 * See docs/adr/014-host-harness-strategy.md, and docs/adr/010 and 011 for the
 * read, shell and branch rules `evaluateToolCall` applies.
 */

import type { BranchState } from '../git/branch-state.js';
import type { AuditEvent } from '../hooks/audit-logger.js';
import { buildScopeViolationEvent, evaluateToolCall } from '../hooks/scope-enforcement.js';

import type { HostToolCall } from './hook-input.js';
import type { IdentityRegistry } from './identity-registry.js';

/** `agentId` and `agentRole` recorded for a caller that has no identity. */
export const UNIDENTIFIED_AGENT = 'unidentified';

/** What the pre-tool check concluded. */
export type HostScopeDecision =
  | { readonly kind: 'no-opinion' }
  | {
      readonly kind: 'deny';
      /** Shown to the calling agent as the reason the call was refused. */
      readonly reason: string;
      /** The audit event recording the denial. */
      readonly event: AuditEvent;
    };

/** Everything the pre-tool check needs. */
export interface HostScopeCheckInput {
  readonly call: HostToolCall;
  readonly registry: IdentityRegistry;
  /** Absolute project root, used to make file paths project-relative. */
  readonly projectRoot: string;
  /**
   * Resolves a path to the file it really names, so a symlink or a different
   * letter case cannot stand in for a path the agent may not touch. When
   * given, `projectRoot` must be resolved the same way. Omit to compare paths
   * as written.
   */
  readonly resolveRealPath?: (absolutePath: string) => string;
  /** What the project has checked out. Omit when it could not be read. */
  readonly currentBranch?: BranchState;
  readonly now: Date;
  /** Id for the audit event, if one is produced. */
  readonly eventId: string;
}

const NO_OPINION: HostScopeDecision = { kind: 'no-opinion' };

/**
 * Check one tool call against the calling agent's scope.
 *
 * Returns `no-opinion` when the call is within scope, leaving the host's own
 * permission handling to decide. Returns `deny`, with the audit event to
 * record, when the caller is not a defined agent or the call is outside its
 * scope.
 */
export function checkHostToolCall(input: HostScopeCheckInput): HostScopeDecision {
  const { call, registry, now } = input;

  const identity =
    call.agentType === undefined ? undefined : registry.identityOf(call.agentType, now);
  if (identity === undefined) {
    return denyUnidentifiedCaller(input);
  }

  const decision = evaluateToolCall({
    identity,
    toolName: call.toolName,
    toolInput: call.toolInput,
    now,
    cwd: input.projectRoot,
    // A relative path in the call is relative to where the call runs, which
    // need not be the project root.
    workingDirectory: call.cwd,
    ...(input.resolveRealPath !== undefined ? { resolveRealPath: input.resolveRealPath } : {}),
    isBashSandboxed: registry.isBashSandboxed,
    ...(input.currentBranch !== undefined ? { currentBranch: input.currentBranch } : {}),
  });
  if (decision.action === 'allow') {
    return NO_OPINION;
  }

  const event = buildScopeViolationEvent({
    violation: {
      ...decision.violation,
      details: { ...decision.violation.details, ...hostDetails(call) },
    },
    identity,
    projectId: registry.projectId,
    sessionId: call.sessionId,
    id: input.eventId,
    timestamp: now.toISOString(),
  });

  return {
    kind: 'deny',
    reason: refusalFor(call.agentType ?? UNIDENTIFIED_AGENT, decision.violation.reason),
    event,
  };
}

function denyUnidentifiedCaller(input: HostScopeCheckInput): HostScopeDecision {
  const { call, registry, now } = input;
  const reason =
    call.agentType === undefined
      ? 'The caller has no agent identity. The session must be started as one of the defined agents.'
      : `"${call.agentType}" is not an agent this project defines.`;

  return {
    kind: 'deny',
    reason,
    event: {
      id: input.eventId,
      timestamp: now.toISOString(),
      projectId: registry.projectId,
      agentId: UNIDENTIFIED_AGENT,
      agentRole: UNIDENTIFIED_AGENT,
      delegationChain: [registry.human],
      eventType: 'tool.blocked',
      action: `Attempted use of ${call.toolName}`,
      details: {
        tool: call.toolName,
        definedAgents: [...registry.agentNames],
        ...(call.agentType !== undefined ? { hostAgentType: call.agentType } : {}),
        ...hostDetails(call),
      },
      sessionId: call.sessionId,
      result: 'blocked',
      reason,
    },
  };
}

/** The host's own identifiers for the call, kept beside the tool details. */
function hostDetails(call: HostToolCall): Record<string, unknown> {
  return {
    ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
    ...(call.agentId !== undefined ? { hostAgentId: call.agentId } : {}),
  };
}

/**
 * The text an agent is shown when a call is refused. It names the limit and
 * tells the agent what to do about it, because the failure this check exists
 * to prevent is an agent treating a refusal as an obstacle to route around.
 */
function refusalFor(agentName: string, violationReason: string): string {
  return (
    `${violationReason}. This is outside the scope of the ${agentName} agent. ` +
    'Do not attempt it another way: stop and report that you were blocked, and by what.'
  );
}
