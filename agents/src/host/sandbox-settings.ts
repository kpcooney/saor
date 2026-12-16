/**
 * agents/src/host/sandbox-settings.ts
 *
 * The sandbox settings a host project needs for the scope check to mean
 * anything through the shell.
 *
 * The scope check is a hook: it runs outside the host's sandbox, as the
 * person, and so does everything it relies on. A shell command runs as the
 * same person. The only thing that keeps a command from rewriting the identity
 * registry, the audit trail, the hook wiring, or the record the post-shell
 * check compares against (./scope-check-runner.ts) is the host's sandbox. The
 * check detects some of those after the fact; these settings are what
 * prevents them.
 *
 * What they do:
 *
 *   - Turn the sandbox on, and refuse to run a shell command without it:
 *     not when the sandbox is unavailable, and not as a retry outside it.
 *   - Deny the shell writes to the layer's state inside the project. The
 *     project is otherwise writable by the sandboxed shell.
 *   - The state directory outside the project needs no rule: a sandboxed
 *     command can write to the project and a temporary directory, not to the
 *     person's home directory. A state directory placed anywhere else must be
 *     somewhere the sandbox does not allow writes.
 *
 * Whether a given host version honors these is not something this module can
 * know. ../verify-host-scope.ts runs a real session against them and reports.
 * The key names are the host's, as documented at
 * https://code.claude.com/docs/en/sandboxing (read 2026-12-14).
 *
 * See docs/adr/014-host-harness-strategy.md.
 */

import { join } from 'node:path';

/**
 * What the sandboxed shell may not write inside a project, relative to its
 * root: the registry and audit trail, the host's settings, its agent
 * definitions, and the standards the agents are held to. The same paths no agent may change through a file tool
 * (../sandbox/protected-paths.ts, `LAYER_STATE_GLOBS`).
 */
export const SHELL_WRITE_DENIED_PATHS: readonly string[] = [
  '.sdlc',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/agents',
  '.saor',
];

/** The `sandbox` block of a host's settings file. */
export interface HostSandboxSettings {
  readonly enabled: true;
  readonly failIfUnavailable: true;
  readonly allowUnsandboxedCommands: false;
  readonly filesystem: { readonly denyWrite: readonly string[] };
}

/**
 * The `sandbox` block for a project's `.claude/settings.json`. Paths are
 * absolute, so they mean the same thing whichever settings file they are
 * placed in.
 */
export function hostSandboxSettings(projectRoot: string): HostSandboxSettings {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      denyWrite: SHELL_WRITE_DENIED_PATHS.map((path) => join(projectRoot, path)),
    },
  };
}
