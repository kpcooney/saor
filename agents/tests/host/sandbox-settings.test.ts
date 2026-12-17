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
import { hostSandboxSettings, macBuildAccess, SHELL_READ_DENIED_HOME_PATHS, SHELL_WRITE_DENIED_PATHS } from '../../src/host/sandbox-settings.js';

describe('host sandbox settings', () => {
  it('refuses to run the shell outside the sandbox', () => {
    expect(hostSandboxSettings('/project')).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
    });
  });

  it('denies the shell the registry, the audit trail, the host settings, the agent definitions and the standards', () => {
    const denied = hostSandboxSettings('/project', null).filesystem.denyWrite;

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

  it('denies the shell credentials in the home directory and the records of other sessions, on every system', () => {
    const denied = hostSandboxSettings('/project', null).filesystem.denyRead;

    expect(denied).toEqual(
      expect.arrayContaining(['~/.ssh', '~/.aws', '~/.config/gh', '~/.claude.json', '~/.claude/.credentials.json', '~/.claude/projects']),
    );
    // The host sources this for every command.
    expect(denied.filter((path) => '~/.claude/shell-snapshots'.startsWith(path))).toEqual([]);
  });

  it('opens on macOS what build tools need, and no more', () => {
    expect(hostSandboxSettings('/project', macBuildAccess(501, '/private/var/folders/ab/T'))).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        denyRead: SHELL_READ_DENIED_HOME_PATHS.map((path) => `~/${path}`),
        denyWrite: [...SHELL_WRITE_DENIED_PATHS.map((path) => `/project/${path}`), '/private/var/folders/ab/T/xcrun_db'],
        allowWrite: ['/private/var/folders/ab/T', '/private/tmp/tsx-501'],
      },
      network: {
        allowLocalBinding: true,
        // Not the per-user temporary directory: other programs keep their control sockets there.
        allowUnixSockets: ['/private/tmp/claude-501', '/private/tmp/tsx-501'],
        allowMachLookup: ['com.apple.FSEvents'],
      },
    });
  });

  it('opens nothing where that has not been tried', () => {
    const settings = hostSandboxSettings('/project', null);

    expect(Object.keys(settings.filesystem)).toEqual(['denyRead', 'denyWrite']);
    expect(settings).not.toHaveProperty('network');
  });

  it('denies the shell nothing a file tool is allowed to write', () => {
    for (const path of SHELL_WRITE_DENIED_PATHS) {
      expect(isLayerStatePath(path)).toBe(true);
    }
  });
});
