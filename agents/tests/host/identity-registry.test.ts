/**
 * agents/tests/host/identity-registry.test.ts
 *
 * Unit tests for the host identity registry: what a valid file yields, and
 * which malformed files are refused.
 */

import { describe, expect, it } from 'vitest';

import {
  InvalidIdentityRegistryError,
  parseIdentityRegistry,
} from '../../src/host/identity-registry.js';
import { HOST_REGISTRY } from '../support/host-project.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');

function registryText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...HOST_REGISTRY, ...overrides });
}

describe('host identity registry', () => {
  it('builds an identity from an entry, with its scope and standing fields', () => {
    const registry = parseIdentityRegistry(registryText());

    const coder = registry.identityOf('coder', NOW);

    expect(coder).toMatchObject({
      id: 'agent:coder',
      type: 'specialist',
      role: 'coder',
      delegatedBy: 'agent:coordinator',
      scope: { files: ['src/**'], branches: ['*/*'], issues: [] },
      createdAt: NOW.toISOString(),
    });
    expect(coder?.scope.tools).toContain('Bash');
    expect(registry.projectId).toBe('host-project');
    expect(registry.isBashSandboxed).toBe(true);
    expect(registry.agentNames).toEqual(['coordinator', 'architect', 'coder', 'tester']);
  });

  it('derives the delegation chain back to the human', () => {
    const registry = parseIdentityRegistry(registryText());

    expect(registry.identityOf('coder', NOW)?.delegationChain).toEqual([
      'human:local',
      'agent:coordinator',
      'agent:coder',
    ]);
    expect(registry.identityOf('coordinator', NOW)?.delegationChain).toEqual([
      'human:local',
      'agent:coordinator',
    ]);
  });

  it('returns nothing for a name it does not define, including inherited property names', () => {
    const registry = parseIdentityRegistry(registryText());

    expect(registry.identityOf('reviewer', NOW)).toBeUndefined();
    expect(registry.identityOf('constructor', NOW)).toBeUndefined();
    expect(registry.identityOf('toString', NOW)).toBeUndefined();
  });

  it('gives an entry without an expiry one that is still in the future', () => {
    const registry = parseIdentityRegistry(registryText());

    const expiresAt = registry.identityOf('coder', NOW)?.expiresAt ?? '';

    expect(new Date(expiresAt).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it('keeps an expiry the entry declares', () => {
    const agents = {
      ...HOST_REGISTRY.agents,
      coder: { ...HOST_REGISTRY.agents.coder, expiresAt: '2026-01-01T00:00:00.000Z' },
    };
    const registry = parseIdentityRegistry(registryText({ agents }));

    expect(registry.identityOf('coder', NOW)?.expiresAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('treats the shell as unsandboxed unless the file says otherwise', () => {
    const { isBashSandboxed: _omitted, ...withoutAttestation } = HOST_REGISTRY;

    expect(parseIdentityRegistry(JSON.stringify(withoutAttestation)).isBashSandboxed).toBe(false);
  });

  it('refuses text that is not JSON', () => {
    expect(() => parseIdentityRegistry('{ not json')).toThrow(InvalidIdentityRegistryError);
  });

  it('refuses an unknown field instead of ignoring it', () => {
    const agents = {
      ...HOST_REGISTRY.agents,
      coder: {
        ...HOST_REGISTRY.agents.coder,
        // A misspelling of `files` must not read as "no file scope declared".
        scope: { fils: ['src/**'], branches: ['*/*'], tools: ['Read'] },
      },
    };

    expect(() => parseIdentityRegistry(registryText({ agents }))).toThrow(
      InvalidIdentityRegistryError,
    );
  });

  it('refuses an entry delegated by an agent that is not defined', () => {
    const agents = {
      coder: { ...HOST_REGISTRY.agents.coder, delegatedBy: 'nobody' },
    };

    expect(() => parseIdentityRegistry(registryText({ agents }))).toThrow(/"nobody".*not defined/);
  });

  it('refuses a delegation chain that loops', () => {
    const agents = {
      coder: { ...HOST_REGISTRY.agents.coder, delegatedBy: 'tester' },
      tester: { ...HOST_REGISTRY.agents.tester, delegatedBy: 'coder' },
    };

    expect(() => parseIdentityRegistry(registryText({ agents }))).toThrow(/loops back/);
  });
});
