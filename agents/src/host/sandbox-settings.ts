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
 *   - Run a command that stays in the sandbox without asking first (#106). The
 *     host did so by default until 2.1.325; now an unattended agent would be
 *     refused every command that is not read-only. The sandbox is what limits
 *     the command, and these settings do not let it run anywhere else.
 *   - Deny the shell writes to the layer's state inside the project. The
 *     project is otherwise writable by the sandboxed shell.
 *   - Deny the shell reads of credentials in the person's home directory, and of
 *     the host's own records of their sessions. The sandbox allows every read it
 *     is not told to refuse, and no one is asked before a command runs.
 *   - The state directory outside the project needs no rule: a sandboxed
 *     command can write to the project and a temporary directory, not to the
 *     person's home directory. A state directory placed anywhere else must be
 *     somewhere the sandbox does not allow writes.
 *
 *   - On macOS, let the shell do four things the host's defaults refuse and
 *     ordinary build tools need: see {@link macBuildAccess}. Linux and Windows
 *     have not been tried, and get the host's defaults.
 *
 * Whether a given host version honors these is not something this module can
 * know. ../verify-host-scope.ts and ../verify-host-builds.ts run real sessions
 * against them and report.
 * The key names are the host's, as documented at
 * https://code.claude.com/docs/en/sandboxing (read 2026-12-14).
 *
 * See docs/adr/014-host-harness-strategy.md.
 */

import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { PROTECTED_HOME_PATHS } from '../sandbox/protected-paths.js';
import { realPathOf } from './real-path.js';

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

/**
 * What the sandboxed shell may not read, relative to the person's home
 * directory: credentials for other services, and the host's own settings,
 * login and records of every session, which are not masked.
 *
 * The host's directory is listed by what is sensitive in it and not refused
 * whole: the host reads its own shell set-up from there for every command. A
 * new file the host adds there is therefore readable until it is listed.
 */
export const SHELL_READ_DENIED_HOME_PATHS: readonly string[] = [
  ...PROTECTED_HOME_PATHS,
  '.claude/.claude.json',
  '.claude/.credentials.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/projects',
  '.claude/sessions',
  '.claude/history.jsonl',
  '.claude/file-history',
  '.claude/backups',
  '.claude/debug',
];

/** The `sandbox` block of a host's settings file. */
export interface HostSandboxSettings {
  readonly enabled: true;
  readonly failIfUnavailable: true;
  readonly allowUnsandboxedCommands: false;
  readonly autoAllowBashIfSandboxed: true;
  readonly filesystem: {
    readonly denyRead: readonly string[];
    readonly denyWrite: readonly string[];
    readonly allowWrite?: readonly string[];
  };
  readonly network?: HostNetworkSettings;
}

/** The part of the `sandbox` block about ports, sockets and system services. */
export interface HostNetworkSettings {
  readonly allowLocalBinding: true;
  readonly allowUnixSockets: readonly string[];
  readonly allowMachLookup: readonly string[];
}

/** What {@link macBuildAccess} opens. */
export interface BuildAccess {
  readonly allowWrite: readonly string[];
  /** What stays refused inside the directories `allowWrite` opens. */
  readonly denyWrite: readonly string[];
  readonly network: HostNetworkSettings;
}

/**
 * What ordinary build tools need on macOS beyond the host's defaults (#98):
 *
 *   - **Local ports**, for tests that start a server. The host has one switch
 *     for listening and connecting, and it covers every port, so a command can
 *     also reach whatever else listens on this machine. That includes programs
 *     running outside the sandbox.
 *   - **The per-user temporary directory**, which Java and Swift use whatever
 *     `TMPDIR` says. One file in it stays refused: `xcrun_db`, where macOS
 *     looks up which program `git`, `clang` or `swift` starts. A command that
 *     could change it could choose what a person runs later, outside the
 *     sandbox.
 *   - **Unix sockets** in the temporary directory the host gives a command,
 *     and in the one `tsx` uses when a program is started without `TMPDIR`.
 *     Not in the per-user temporary directory: editors, browsers and password
 *     prompts keep their control sockets there.
 *   - **File-change events**, for tools that watch files.
 */
export function macBuildAccess(userId: number, userTempDirectory: string): BuildAccess {
  const tsxDirectory = `/private/tmp/tsx-${userId}`;
  return {
    allowWrite: [userTempDirectory, tsxDirectory],
    denyWrite: [join(userTempDirectory, 'xcrun_db')],
    network: {
      allowLocalBinding: true,
      allowUnixSockets: [`/private/tmp/claude-${userId}`, tsxDirectory],
      allowMachLookup: ['com.apple.FSEvents'],
    },
  };
}

/** The access build tools need on this machine, or `null` where the host's defaults are kept. */
export function buildAccessHere(): BuildAccess | null {
  if (process.platform !== 'darwin') {
    return null;
  }
  // Asked of the system, not read from TMPDIR, which a shell may have changed.
  const directory = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  return macBuildAccess(userInfo().uid, realPathOf(directory));
}

/**
 * The `sandbox` block for a project's `.claude/settings.json`. Paths are
 * absolute or start at the home directory (`~/`), so they mean the same thing
 * whichever settings file they are placed in.
 */
export function hostSandboxSettings(
  projectRoot: string,
  access: BuildAccess | null = buildAccessHere(),
): HostSandboxSettings {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    filesystem: {
      denyRead: SHELL_READ_DENIED_HOME_PATHS.map((path) => `~/${path}`),
      denyWrite: [...SHELL_WRITE_DENIED_PATHS.map((path) => join(projectRoot, path)), ...(access?.denyWrite ?? [])],
      ...(access !== null ? { allowWrite: access.allowWrite } : {}),
    },
    ...(access !== null ? { network: access.network } : {}),
  };
}
