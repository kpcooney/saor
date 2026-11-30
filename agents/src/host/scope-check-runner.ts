/**
 * agents/src/host/scope-check-runner.ts
 *
 * The scope check as a standalone program: it is handed one tool call on
 * stdin, answers on stdout and with its exit code, and knows nothing about the
 * harness that called it beyond the shape of that input. A host wires it to
 * its tool hooks; ./scope-check.ts is the process entry point.
 *
 * Two modes, chosen by the first argument:
 *
 *   - `pre-tool` — run before every tool call. Denies a call that is outside
 *     the calling agent's scope and records the denial in the audit trail. For
 *     a shell command it allows through, it also saves a snapshot of the
 *     working tree, for `post-shell` to compare against.
 *   - `post-shell` — run after every shell command. Compares the working tree
 *     with the saved snapshot. If the command changed files outside the
 *     calling agent's file scope, it records a scope violation and tells the
 *     agent, in the session, what was found.
 *
 * What the program writes back follows the host's hook contract:
 *
 *   - Nothing on stdout and exit 0 means "no opinion": the host's own
 *     permission handling decides. The check never answers "allow".
 *   - A deny is a JSON object on stdout with exit 0.
 *   - `pre-tool` **fails closed**: if the input cannot be read, the registry is
 *     missing or invalid, or anything else goes wrong, it exits 2, which the
 *     host treats as a block. A scope check that cannot run must not be a
 *     scope check that passes.
 *   - `post-shell` cannot block — the command has run — so a failure there is
 *     reported on stderr with exit 1 and nothing more.
 *
 * Auditing is a side effect, never a gate (CLAUDE.md principle 4): a deny is
 * decided first and returned whether or not the event could be written.
 *
 * See docs/adr/014-host-harness-strategy.md and
 * docs/architecture/host-layer-port-map.md.
 */

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readBranchState } from '../git/branch-state.js';
import { readTextFileOrUndefined } from '../git/system-git.js';
import type { AuditEvent, AuditLogger } from '../hooks/audit-logger.js';

import { parseHostToolCall, type HostToolCall } from './hook-input.js';
import {
  IDENTITY_REGISTRY_PATH,
  parseIdentityRegistry,
  type IdentityRegistry,
} from './identity-registry.js';
import { AUDIT_DIRECTORY, createJsonlAuditLogger } from './jsonl-audit-logger.js';
import {
  changedPaths,
  gitWorkingTree,
  pathsOutsideScope,
  type WorkingTreeSnapshot,
} from './shell-changes.js';
import { checkHostToolCall } from './tool-scope.js';

/** The two things the program can be asked to do. */
export const SCOPE_CHECK_MODES = ['pre-tool', 'post-shell'] as const;
export type ScopeCheckMode = (typeof SCOPE_CHECK_MODES)[number];

/** Exit code a host treats as "block this tool call". */
export const EXIT_BLOCK = 2;
/** Exit code for a failure that does not block anything. */
export const EXIT_ERROR = 1;

/** The host's name for its shell tool. */
const SHELL_TOOL = 'Bash';

/** Where working-tree snapshots wait between `pre-tool` and `post-shell`. */
const SNAPSHOT_DIRECTORY = '.sdlc/shell-snapshots';

/**
 * Directories this layer itself writes to while a shell command runs: other
 * hooks append audit events, and snapshots come and go. A project that does
 * not git-ignore `.sdlc/` would otherwise see those writes reported as the
 * agent's. Everything else under `.sdlc/` — the identity registry above all —
 * is still watched.
 */
const LAYER_WRITTEN_DIRECTORIES: readonly string[] = [`${AUDIT_DIRECTORY}/`, `${SNAPSHOT_DIRECTORY}/`];

/**
 * Environment variable naming the project root. Hosts export it to hooks; when
 * it is absent the tool call's working directory is used.
 */
const PROJECT_DIR_VARIABLE = 'CLAUDE_PROJECT_DIR';

/**
 * Environment variable naming a file to which every hook input is appended
 * verbatim. Off unless set. It exists for the live check
 * (../verify-host-scope.ts), which needs to see what a host really sends.
 */
export const HOOK_INPUT_LOG_VARIABLE = 'SAOR_HOOK_INPUT_LOG';

/** Everything the program takes from the outside world. */
export interface ScopeCheckInvocation {
  /** Arguments after the script name; the first is the mode. */
  readonly argv: readonly string[];
  /** The whole of stdin. */
  readonly stdin: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Clock. Defaults to the system clock. */
  readonly now?: () => Date;
  /** Audit event id generator. Defaults to a random UUID. */
  readonly generateEventId?: () => string;
}

/** What the program hands back to the host. */
export interface ScopeCheckOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const NO_OPINION: ScopeCheckOutcome = { exitCode: 0, stdout: '', stderr: '' };

/** Run the scope check once. Never throws. */
export async function runScopeCheck(invocation: ScopeCheckInvocation): Promise<ScopeCheckOutcome> {
  const mode = invocation.argv[0];
  if (!isScopeCheckMode(mode)) {
    return {
      exitCode: EXIT_BLOCK,
      stdout: '',
      stderr: `scope-check: expected a mode (${SCOPE_CHECK_MODES.join(' | ')}), got ${mode === undefined ? 'none' : `"${mode}"`}\n`,
    };
  }

  try {
    logHookInput(invocation);
    const context = loadContext(invocation);
    return mode === 'pre-tool' ? await preTool(context) : await postShell(context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return mode === 'pre-tool'
      ? { exitCode: EXIT_BLOCK, stdout: '', stderr: `scope-check: failing closed — ${message}\n` }
      : { exitCode: EXIT_ERROR, stdout: '', stderr: `scope-check: could not check the shell command — ${message}\n` };
  }
}

function isScopeCheckMode(value: string | undefined): value is ScopeCheckMode {
  return value !== undefined && (SCOPE_CHECK_MODES as readonly string[]).includes(value);
}

interface CheckContext {
  readonly call: HostToolCall;
  readonly projectRoot: string;
  readonly registry: IdentityRegistry;
  readonly auditLogger: AuditLogger;
  readonly now: () => Date;
  readonly generateEventId: () => string;
}

function loadContext(invocation: ScopeCheckInvocation): CheckContext {
  const call = parseHostToolCall(invocation.stdin);
  const projectRoot = invocation.environment[PROJECT_DIR_VARIABLE] ?? call.cwd;
  const registryPath = join(projectRoot, IDENTITY_REGISTRY_PATH);

  let registryText: string;
  try {
    registryText = readFileSync(registryPath, 'utf8');
  } catch {
    throw new Error(`no identity registry at ${registryPath}`);
  }

  const now = invocation.now ?? (() => new Date());
  return {
    call,
    projectRoot,
    registry: parseIdentityRegistry(registryText),
    auditLogger: createJsonlAuditLogger(join(projectRoot, AUDIT_DIRECTORY), now),
    now,
    generateEventId: invocation.generateEventId ?? (() => crypto.randomUUID()),
  };
}

async function preTool(context: CheckContext): Promise<ScopeCheckOutcome> {
  const { call, projectRoot, registry } = context;

  const decision = checkHostToolCall({
    call,
    registry,
    projectRoot,
    // Read at every call, not once: a person may switch branches mid-session.
    currentBranch: readBranchState(projectRoot, readTextFileOrUndefined),
    now: context.now(),
    eventId: context.generateEventId(),
  });

  if (decision.kind === 'deny') {
    const auditWarning = await writeAuditEvent(context.auditLogger, decision.event);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: decision.reason,
        },
      })}\n`,
      stderr: auditWarning,
    };
  }

  if (call.toolName === SHELL_TOOL) {
    const snapshot = gitWorkingTree(projectRoot).takeSnapshot();
    if (snapshot !== undefined) {
      const snapshotPath = snapshotPathFor(projectRoot, call);
      mkdirSync(dirname(snapshotPath), { recursive: true });
      writeFileSync(snapshotPath, JSON.stringify(snapshot), 'utf8');
    }
  }
  return NO_OPINION;
}

async function postShell(context: CheckContext): Promise<ScopeCheckOutcome> {
  const { call, projectRoot, registry } = context;
  if (call.toolName !== SHELL_TOOL) {
    return NO_OPINION;
  }

  const snapshotPath = snapshotPathFor(projectRoot, call);
  const before = readSnapshot(snapshotPath);
  rmSync(snapshotPath, { force: true });
  if (before === undefined) {
    // No snapshot: the project is not a git repository, or the command was
    // denied before it ran. Either way there is nothing to compare.
    return NO_OPINION;
  }

  const identity =
    call.agentType === undefined ? undefined : registry.identityOf(call.agentType, context.now());
  if (identity === undefined) {
    return NO_OPINION;
  }

  const tree = gitWorkingTree(projectRoot);
  const after = tree.takeSnapshot();
  if (after === undefined) {
    return NO_OPINION;
  }

  const changed = changedPaths(before, after, tree).filter(
    (path) => !LAYER_WRITTEN_DIRECTORIES.some((directory) => path.startsWith(directory)),
  );
  const outside = pathsOutsideScope(changed, identity.scope.files, projectRoot);
  if (outside.length === 0) {
    return NO_OPINION;
  }

  const reason =
    'Detected after the command ran. The change was not prevented: on a host, the shell sandbox is shared by every agent.';
  const auditWarning = await writeAuditEvent(context.auditLogger, {
    id: context.generateEventId(),
    timestamp: context.now().toISOString(),
    projectId: registry.projectId,
    agentId: identity.id,
    agentRole: identity.role,
    delegationChain: identity.delegationChain,
    eventType: 'scope.violation',
    action: `${SHELL_TOOL} changed ${outside.length} file${outside.length === 1 ? '' : 's'} outside agent scope`,
    details: {
      tool: SHELL_TOOL,
      detection: 'working-tree-diff',
      changedPaths: outside,
      allowedFiles: [...identity.scope.files],
      ...(commandOf(call.toolInput) !== undefined ? { command: commandOf(call.toolInput) } : {}),
      ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
      ...(call.agentId !== undefined ? { hostAgentId: call.agentId } : {}),
    },
    sessionId: call.sessionId,
    // The command succeeded in changing the files; the event says so. A
    // blocked attempt is recorded as 'blocked' by the pre-tool check instead.
    result: 'success',
    reason,
  });

  return {
    exitCode: 0,
    stdout: `${JSON.stringify({
      decision: 'block',
      reason:
        `That command changed files outside the scope of the ${call.agentType ?? 'calling'} agent: ` +
        `${outside.join(', ')}. This has been recorded as a scope violation. ` +
        'Do not change those files again, and do not try to undo the change yourself: ' +
        'stop and report it, naming the files.',
    })}\n`,
    stderr: auditWarning,
  };
}

/** Write an audit event; on failure return a warning for stderr instead of throwing. */
async function writeAuditEvent(logger: AuditLogger, event: AuditEvent): Promise<string> {
  try {
    await logger.log(event);
    return '';
  } catch (error) {
    return `scope-check: could not write the audit event (${error instanceof Error ? error.message : String(error)}); the decision stands\n`;
  }
}

/**
 * Where a call's snapshot is kept. The name is built from the host's ids, with
 * anything that is not a plain name character removed so it cannot name a path
 * outside the snapshot directory.
 */
function snapshotPathFor(projectRoot: string, call: HostToolCall): string {
  const safe = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '');
  const name = `${safe(call.sessionId)}-${safe(call.toolUseId ?? 'call')}.json`;
  return join(projectRoot, SNAPSHOT_DIRECTORY, name);
}

function readSnapshot(snapshotPath: string): WorkingTreeSnapshot | undefined {
  let text: string;
  try {
    text = readFileSync(snapshotPath, 'utf8');
  } catch {
    return undefined;
  }
  const value: unknown = JSON.parse(text);
  return isWorkingTreeSnapshot(value) ? value : undefined;
}

function isWorkingTreeSnapshot(value: unknown): value is WorkingTreeSnapshot {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { head, files } = value as { head?: unknown; files?: unknown };
  return (
    (head === undefined || typeof head === 'string') &&
    typeof files === 'object' &&
    files !== null &&
    Object.values(files).every((hash) => typeof hash === 'string')
  );
}

/** The shell command of a tool call, when its input has the usual shape. */
function commandOf(toolInput: unknown): string | undefined {
  if (typeof toolInput !== 'object' || toolInput === null) {
    return undefined;
  }
  const command = (toolInput as { command?: unknown }).command;
  return typeof command === 'string' ? command : undefined;
}

function logHookInput(invocation: ScopeCheckInvocation): void {
  const logPath = invocation.environment[HOOK_INPUT_LOG_VARIABLE];
  if (logPath === undefined || logPath.length === 0) {
    return;
  }
  try {
    appendFileSync(logPath, `${invocation.stdin.replace(/\n/g, ' ')}\n`, 'utf8');
  } catch {
    // A diagnostic log must never change the outcome of a check.
  }
}
