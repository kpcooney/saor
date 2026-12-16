/**
 * agents/src/sandbox/protected-paths.ts
 *
 * The paths an agent may never read, and the paths it may never write,
 * whatever its file scope says. The read lists are shared by the two layers
 * that confine reads (issue #56, ADR-010):
 *
 *   - the scope-enforcement hook, which checks the explicit target of every
 *     `Read` / `Grep` / `Glob` call against these, and
 *   - the Bash sandbox, which denies them to any command the agent runs.
 *
 * Keeping the lists here means the two layers cannot drift apart.
 */

/**
 * Project-relative globs for files inside the project that hold secrets or
 * system state rather than project content:
 *
 *   - `.env` files — credentials.
 *   - `.claude/settings.local.json` — the developer's local permission
 *     allowlist.
 *   - `.sdlc/` — the memory database and audit trail. An agent reaches those
 *     only through the memory tools, which enforce its memory namespaces;
 *     reading the files directly would bypass that.
 */
export const PROTECTED_PROJECT_GLOBS: readonly string[] = [
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '.claude/settings.local.json',
  '.sdlc',
  '.sdlc/**',
];

/**
 * Project-relative globs for what the layer's enforcement is made of. No agent
 * may change these through a file tool, whatever its file scope says, a scope
 * of `**` included:
 *
 *   - `.sdlc/` — the identity registry every scope check is decided against,
 *     and the audit trail.
 *   - `.claude/settings.json`, `.claude/settings.local.json` — where a host
 *     is told to run the hooks, and what its sandbox denies.
 *   - `.claude/agents/` — the host's definitions of the agents, their tools
 *     included.
 *   - `.saor/` — the standards the agents are held to.
 *
 * This is a write rule, and not the same list as
 * {@link PROTECTED_PROJECT_GLOBS}: `.env` files stay writable by an agent
 * whose scope includes them, and agent definitions stay readable. Written in
 * lower case; they are matched without regard to case.
 */
export const LAYER_STATE_GLOBS: readonly string[] = [
  '.sdlc',
  '.sdlc/**',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/agents',
  '.claude/agents/**',
  '.saor',
  '.saor/**',
];

/**
 * Home-relative paths holding credentials for other services. Reads outside
 * the project are already refused for `Read` / `Grep` / `Glob`; this list is
 * what closes the same door for Bash, whose reads the sandbox confines by deny
 * list only.
 */
export const PROTECTED_HOME_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.netrc',
  '.npmrc',
  '.docker',
  '.kube',
  '.config/gh',
  '.config/gcloud',
  '.claude.json',
];

/**
 * The Claude CLI's own state directory under the home directory: settings
 * (which can hold tokens), credentials, and the transcripts of every other
 * session. Everything in it is protected except {@link CLAUDE_HOME_READABLE}.
 */
export const CLAUDE_HOME_DIR = '.claude';

/**
 * Entries of `~/.claude` that sandboxed commands must be able to read.
 *
 * `shell-snapshots` holds the snapshot of the user's shell setup that the CLI
 * sources at the start of every Bash command. Denying it does not stop the
 * command, but every command then prints an "operation not permitted" error
 * for the snapshot and runs without the user's shell configuration. A live run
 * showed exactly that when the whole directory was denied.
 */
export const CLAUDE_HOME_READABLE: readonly string[] = ['shell-snapshots'];
