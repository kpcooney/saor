/**
 * agents/tests/host/sandbox-settings.test.ts
 *
 * Tests for the sandbox settings a host project is given. Whether a host
 * honors them is settled by the live check, not here.
 */

import { describe, expect, it } from 'vitest';

import { isLayerStatePath } from '../../src/hooks/scope-enforcement.js';
import { IDENTITY_REGISTRY_PATH } from '../../src/host/identity-registry.js';
import { AUDIT_DIRECTORY } from '../../src/host/jsonl-audit-logger.js';
import { hostSandboxSettings, SHELL_WRITE_DENIED_PATHS } from '../../src/host/sandbox-settings.js';

describe('host sandbox settings', () => {
  it('refuses to run the shell outside the sandbox', () => {
    expect(hostSandboxSettings('/project')).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
    });
  });

  it('denies the shell the registry, the audit trail, the host settings, the agent definitions and the standards', () => {
    const denied = hostSandboxSettings('/project').filesystem.denyWrite;

    expect(denied).toEqual([
      '/project/.sdlc',
      '/project/.claude/settings.json',
      '/project/.claude/settings.local.json',
      '/project/.claude/agents',
      '/project/.saor',
    ]);
    expect(IDENTITY_REGISTRY_PATH.startsWith('.sdlc/')).toBe(true);
    expect(AUDIT_DIRECTORY.startsWith('.sdlc/')).toBe(true);
  });

  it('denies the shell nothing a file tool is allowed to write', () => {
    for (const path of SHELL_WRITE_DENIED_PATHS) {
      expect(isLayerStatePath(path)).toBe(true);
    }
  });
});
