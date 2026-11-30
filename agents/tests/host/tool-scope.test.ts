/**
 * agents/tests/host/tool-scope.test.ts
 *
 * Unit tests for the host pre-tool decision: who is denied, what the denial
 * records, and that an in-scope call gets no opinion instead of an allow.
 * The scope rules themselves are covered in ../hooks/scope-enforcement.test.ts.
 */

import { describe, expect, it } from 'vitest';

import type { BranchState } from '../../src/git/branch-state.js';
import type { HostToolCall } from '../../src/host/hook-input.js';
import { parseIdentityRegistry } from '../../src/host/identity-registry.js';
import { checkHostToolCall, UNIDENTIFIED_AGENT } from '../../src/host/tool-scope.js';
import { HOST_REGISTRY } from '../support/host-project.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const PROJECT_ROOT = '/project';
const ON_FEATURE_BRANCH: BranchState = { kind: 'branch', name: '86/host-scope-check' };
const registry = parseIdentityRegistry(JSON.stringify(HOST_REGISTRY));

function call(overrides: Partial<HostToolCall>): HostToolCall {
  return {
    hookEventName: 'PreToolUse',
    sessionId: 'session-1',
    cwd: PROJECT_ROOT,
    toolName: 'Write',
    toolInput: { file_path: `${PROJECT_ROOT}/src/app.ts` },
    toolUseId: 'toolu_1',
    agentType: 'coder',
    agentId: 'host-agent-7',
    ...overrides,
  };
}

function check(overrides: Partial<HostToolCall>, registryOverride = registry) {
  return checkHostToolCall({
    call: call(overrides),
    registry: registryOverride,
    projectRoot: PROJECT_ROOT,
    currentBranch: ON_FEATURE_BRANCH,
    now: NOW,
    eventId: 'event-1',
  });
}

describe('host tool scope', () => {
  it('has no opinion on a call inside the agent scope', () => {
    expect(check({})).toEqual({ kind: 'no-opinion' });
  });

  it('denies a write outside the agent file scope and records who tried', () => {
    const decision = check({ toolInput: { file_path: `${PROJECT_ROOT}/tests/app.test.ts` } });

    expect(decision.kind).toBe('deny');
    if (decision.kind !== 'deny') return;
    expect(decision.event).toMatchObject({
      id: 'event-1',
      projectId: 'host-project',
      agentId: 'agent:coder',
      agentRole: 'coder',
      delegationChain: ['human:local', 'agent:coordinator', 'agent:coder'],
      eventType: 'scope.violation',
      result: 'blocked',
      sessionId: 'session-1',
    });
    expect(decision.event.details).toMatchObject({
      toolUseId: 'toolu_1',
      hostAgentId: 'host-agent-7',
      filePath: `${PROJECT_ROOT}/tests/app.test.ts`,
    });
  });

  it('tells the agent to report the block, not to find another way', () => {
    const decision = check({ toolInput: { file_path: `${PROJECT_ROOT}/tests/app.test.ts` } });

    expect(decision.kind === 'deny' && decision.reason).toMatch(
      /outside the scope of the coder agent.*Do not attempt it another way/,
    );
  });

  it('denies a tool that is not on the agent allowlist', () => {
    const decision = check({ agentType: 'coordinator', toolName: 'Write' });

    expect(decision.kind === 'deny' && decision.event.eventType).toBe('scope.violation');
    // The coordinator has no file scope at all, so the write is refused on
    // that first; a tool with no path shows the allowlist itself.
    const shell = check({ agentType: 'coordinator', toolName: 'Bash', toolInput: { command: 'ls' } });
    expect(shell.kind === 'deny' && shell.event.eventType).toBe('tool.blocked');
    expect(check({ agentType: 'coordinator', toolName: 'Agent', toolInput: {} }).kind).toBe(
      'no-opinion',
    );
  });

  it('denies a caller with no agent name', () => {
    const { agentType: _none, ...unnamed } = call({});

    const decision = checkHostToolCall({
      call: unnamed,
      registry,
      projectRoot: PROJECT_ROOT,
      currentBranch: ON_FEATURE_BRANCH,
      now: NOW,
      eventId: 'event-1',
    });

    expect(decision.kind).toBe('deny');
    if (decision.kind !== 'deny') return;
    expect(decision.reason).toMatch(/no agent identity/);
    expect(decision.event).toMatchObject({
      agentId: UNIDENTIFIED_AGENT,
      eventType: 'tool.blocked',
      result: 'blocked',
      delegationChain: ['human:local'],
    });
  });

  it('denies a caller whose name the registry does not define, and records the name', () => {
    const decision = check({ agentType: 'Explore', toolName: 'Read' });

    expect(decision.kind).toBe('deny');
    if (decision.kind !== 'deny') return;
    expect(decision.reason).toMatch(/"Explore" is not an agent this project defines/);
    expect(decision.event.details).toMatchObject({ hostAgentType: 'Explore' });
  });

  it('denies the shell when the registry does not attest a sandbox', () => {
    const unsandboxed = parseIdentityRegistry(
      JSON.stringify({ ...HOST_REGISTRY, isBashSandboxed: false }),
    );
    const shellCall = { toolName: 'Bash', toolInput: { command: 'npm test' } };

    expect(check(shellCall, unsandboxed).kind).toBe('deny');
    expect(check(shellCall).kind).toBe('no-opinion');
  });

  it('denies a write when the branch could not be read', () => {
    const decision = checkHostToolCall({
      call: call({}),
      registry,
      projectRoot: PROJECT_ROOT,
      now: NOW,
      eventId: 'event-1',
    });

    expect(decision.kind).toBe('deny');
  });

  it('denies a read of a protected path for every agent', () => {
    const decision = check({
      toolName: 'Read',
      toolInput: { file_path: `${PROJECT_ROOT}/.sdlc/identities.json` },
    });

    expect(decision.kind).toBe('deny');
    expect(check({ toolName: 'Read', toolInput: { file_path: `${PROJECT_ROOT}/docs/design.md` } }).kind).toBe(
      'no-opinion',
    );
  });
});
