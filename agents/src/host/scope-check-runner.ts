/**
 * agents/src/host/scope-check-runner.ts
 *
 * The scope check as a standalone program: it is handed one tool call on
 * stdin and answers on stdout and with its exit code. A host wires it to its
 * tool hooks; ./scope-check.ts is the process entry point.
 *
 * Two modes, chosen by the first argument:
 *
 *   - `pre-tool` — run before every tool call. Denies a call that is outside
 *     the calling agent's scope and records the denial in the audit trail. For
 *     a shell command it allows through, it also saves a record of the
 *     project's state — the identity registry and a snapshot of the working
 *     tree — for `post-shell` to compare against.
 *   - `post-shell` — run after every shell command. Compares the project with
 *     the saved record. If the command changed files outside the calling
 *     agent's file scope, or changed the layer's own state, it records a scope
 *     violation and tells the agent, in the session, what was found.
 *
 * What the shell check can and cannot be trusted for:
 *
 *   - **The record is kept outside the project**, in a per-user state
 *     directory, because the shell a command runs in can write anywhere in the
 *     project. A command that could reach its own record could delete it, or
 *     replace it with one that already describes the changed files.
 *   - **A command with no usable record is reported, not passed.** `pre-tool`
 *     saves a record for every shell command it lets through, so a record that
 *     is missing or unreadable afterwards means the check could not be made.
 *   - **The command is judged against the registry as it was before it ran.**
 *     A command that rewrites the registry to widen its own scope is reported
 *     for the rewrite and for everything else it changed. This comparison does
 *     not go through git, so it holds when `.sdlc/` is git-ignored.
 *   - **A rewritten registry is put back.** The record holds the registry's
 *     text, so when a command leaves it changed or gone, `post-shell` restores
 *     it as well as reporting it, and later calls are checked against the
 *     scope a person set. A person who edits the registry while an agent's
 *     command is running has that edit undone, and is told so by the report.
 *   - **The audit trail and the host's wiring are watched too**, by direct
 *     comparison: an audit file that a command shortened, rewrote or removed,
 *     and a change to `.claude/settings.json` or under `.claude/agents/`, are
 *     reported. They are not put back.
 *   - **None of this is proof against a shell that can write to the record.**
 *     The hook and the shell run as the same user; only the host's sandbox
 *     stands between a command and the state directory, `.sdlc/` and
 *     `.claude/`. ./sandbox-settings.ts holds the settings that deny the shell
 *     those paths, and the live check (../verify-host-scope.ts) is what shows
 *     a given host honors them. Without them a command can forge its record.
 *   - **Only the time a command runs is covered.** A change made between two
 *     commands, by a process one of them left behind, is compared against
 *     nothing.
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

import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { z } from 'zod/v4';

import { readBranchState } from '../git/branch-state.js';
import { readTextFileOrUndefined } from '../git/system-git.js';
import type { AuditEvent, AuditLogger } from '../hooks/audit-logger.js';
import { isLayerStatePath } from '../hooks/scope-enforcement.js';
import type { AgentIdentity } from '../identity/types.js';

import { parseHostToolCall, type HostToolCall } from './hook-input.js';
import {
  IDENTITY_REGISTRY_PATH,
  parseIdentityRegistry,
  type IdentityRegistry,
} from './identity-registry.js';
import { AUDIT_DIRECTORY, createJsonlAuditLogger } from './jsonl-audit-logger.js';
import { maskSecrets, MAX_MASKED_LENGTH } from './mask-secrets.js';
import {
  changedPaths,
  COMMIT_ID_PATTERN,
  gitWorkingTree,
  pathsOutsideScope,
} from './shell-changes.js';
import { checkHostToolCall, UNIDENTIFIED_AGENT } from './tool-scope.js';

/** The two things the program can be asked to do. */
export const SCOPE_CHECK_MODES = ['pre-tool', 'post-shell'] as const;
export type ScopeCheckMode = (typeof SCOPE_CHECK_MODES)[number];

/** Exit code a host treats as "block this tool call". */
export const EXIT_BLOCK = 2;
/** Exit code for a failure that does not block anything. */
export const EXIT_ERROR = 1;

/** The host's name for its shell tool. */
const SHELL_TOOL = 'Bash';

/**
 * Environment variable naming the directory shell records are kept under.
 * When it is unset they go under the user's home directory.
 */
export const STATE_DIR_VARIABLE = 'SAOR_STATE_DIR';

/** Where shell records are kept when {@link STATE_DIR_VARIABLE} is not set, under the home directory. */
const DEFAULT_STATE_DIRECTORY = '.saor/state';

/** `projectId` recorded when no registry could be read to supply one. */
const UNKNOWN_PROJECT = 'unknown';

/**
 * The directory this layer itself writes to inside the project while a shell
 * command runs: other hooks append audit events there. Those writes are not
 * the agent's. Everything else under `.sdlc/` is watched, and a change to it
 * is reported whatever the agent's file scope.
 */
const LAYER_WRITTEN_DIRECTORY = `${AUDIT_DIRECTORY}/`;

/** Where a host is told to run this program, relative to the project root. */
const HOST_SETTINGS_PATH = '.claude/settings.json';

/** Where a host keeps its definitions of the agents, relative to the project root. */
const HOST_AGENTS_DIRECTORY = '.claude/agents';

/** Recorded in place of a hash for a file that is not there. */
const ABSENT = 'absent';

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
  /** The identity registry file as it stands now, or `undefined` when it cannot be read. */
  readonly registryText: string | undefined;
  readonly registryPath: string;
  /** Where this call's shell record is kept. */
  readonly shellRecordPath: string;
  readonly auditLogger: AuditLogger;
  readonly now: () => Date;
  readonly generateEventId: () => string;
}

function loadContext(invocation: ScopeCheckInvocation): CheckContext {
  const call = parseHostToolCall(invocation.stdin);
  // Resolved, because every path in a call is resolved before it is compared
  // with this one.
  const projectRoot = realPathOf(resolve(invocation.environment[PROJECT_DIR_VARIABLE] ?? call.cwd));
  const registryPath = join(projectRoot, IDENTITY_REGISTRY_PATH);

  let registryText: string | undefined;
  try {
    registryText = readFileSync(registryPath, 'utf8');
  } catch {
    registryText = undefined;
  }

  const now = invocation.now ?? (() => new Date());
  return {
    call,
    projectRoot,
    registryText,
    registryPath,
    shellRecordPath: shellRecordPathFor(invocation.environment, projectRoot, call),
    auditLogger: createJsonlAuditLogger(join(projectRoot, AUDIT_DIRECTORY), now),
    now,
    generateEventId: invocation.generateEventId ?? randomUUID,
  };
}

async function preTool(context: CheckContext): Promise<ScopeCheckOutcome> {
  const { call, projectRoot, registryText } = context;
  if (registryText === undefined) {
    throw new Error(`no identity registry at ${context.registryPath}`);
  }
  const registry = parseIdentityRegistry(registryText);

  const decision = checkHostToolCall({
    call,
    registry,
    projectRoot,
    resolveRealPath: realPathOf,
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
    // A failure to save the record throws, and so blocks the command: a shell
    // command that cannot be checked afterwards must not run.
    const snapshot = gitWorkingTree(projectRoot).takeSnapshot();
    const record: ShellRecord = {
      registryText,
      wiring: wiringState(projectRoot),
      audit: auditState(projectRoot),
      ...(snapshot !== undefined ? { snapshot } : {}),
    };
    mkdirSync(dirname(context.shellRecordPath), { recursive: true, mode: 0o700 });
    writeFileSync(context.shellRecordPath, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
  }
  return NO_OPINION;
}

async function postShell(context: CheckContext): Promise<ScopeCheckOutcome> {
  const { call, projectRoot } = context;
  if (call.toolName !== SHELL_TOOL) {
    return NO_OPINION;
  }

  const record = readShellRecord(context.shellRecordPath);
  rmSync(context.shellRecordPath, { force: true });
  if (record === undefined) {
    return reportUnchecked(context, 'the record of the project before the command is missing or unreadable');
  }

  // The scope in force when the command started, not the one it may have left behind.
  const registry = record.registry;
  const identity =
    call.agentType === undefined ? undefined : registry.identityOf(call.agentType, context.now());
  if (identity === undefined) {
    return reportUnchecked(context, 'the calling agent is not one the registry defined before the command');
  }

  // Compared directly, not through git: `.sdlc/` is usually git-ignored, and a
  // host's local settings can be.
  const outside = new Set<string>();
  const restored: string[] = [];
  if (context.registryText !== record.registryText) {
    outside.add(IDENTITY_REGISTRY_PATH);
    if (restoreRegistry(context, record.registryText)) {
      restored.push(IDENTITY_REGISTRY_PATH);
    }
  }
  for (const path of differingKeys(record.wiring, wiringState(projectRoot))) {
    outside.add(path);
  }
  for (const path of damagedAuditFiles(projectRoot, record.audit)) {
    outside.add(path);
  }

  if (record.snapshot !== undefined) {
    const tree = gitWorkingTree(projectRoot);
    const after = tree.takeSnapshot();
    if (after === undefined) {
      return reportUnchecked(context, 'the project was a git repository before the command and is not one now');
    }
    const changed = changedPaths(record.snapshot, after, tree).filter(
      (path) => !path.startsWith(LAYER_WRITTEN_DIRECTORY),
    );
    for (const path of pathsOutsideScope(changed, identity.scope.files, projectRoot)) {
      outside.add(path);
    }
    for (const path of changed.filter(isLayerStatePath)) {
      outside.add(path);
    }
  }

  if (outside.size === 0) {
    return NO_OPINION;
  }
  const paths = [...outside].sort();
  const command = recordedCommandOf(call.toolInput);

  return reportShellFinding(context, registry, identity, {
    action: `${SHELL_TOOL} changed ${paths.length} file${paths.length === 1 ? '' : 's'} outside agent scope`,
    reason:
      'Detected after the command ran. The change was not prevented: on a host, the shell sandbox is shared by every agent.',
    details: {
      detection: 'working-tree-diff',
      changedPaths: paths,
      allowedFiles: [...identity.scope.files],
      ...(restored.length > 0 ? { restoredPaths: restored } : {}),
      ...(command !== undefined ? { command } : {}),
    },
    feedback:
      `That command changed files outside the scope of the ${call.agentType ?? 'calling'} agent: ` +
      `${paths.join(', ')}. This has been recorded as a scope violation. ` +
      (restored.length > 0 ? `Put back as it was: ${restored.join(', ')}. ` : '') +
      'Do not change those files again, and do not try to undo the change yourself: ' +
      'stop and report it, naming the files.',
  });
}

/**
 * Report a shell command whose changes could not be checked. The caller is
 * named from the registry as it stands now, when that can still be read.
 */
async function reportUnchecked(context: CheckContext, why: string): Promise<ScopeCheckOutcome> {
  const { call } = context;
  const registry = currentRegistryOrUndefined(context);
  const identity =
    registry === undefined || call.agentType === undefined
      ? undefined
      : registry.identityOf(call.agentType, context.now());
  const command = recordedCommandOf(call.toolInput);

  return reportShellFinding(context, registry, identity, {
    action: `${SHELL_TOOL} command could not be checked for changes outside agent scope`,
    reason: `Not checked: ${why}.`,
    details: {
      detection: 'unchecked',
      ...(command !== undefined ? { command } : {}),
    },
    feedback:
      `That command could not be checked for changes outside the scope of the ${call.agentType ?? 'calling'} agent: ` +
      `${why}. This has been recorded as a scope violation. ` +
      'Do not run further commands: stop and report this.',
  });
}

function currentRegistryOrUndefined(context: CheckContext): IdentityRegistry | undefined {
  if (context.registryText === undefined) {
    return undefined;
  }
  try {
    return parseIdentityRegistry(context.registryText);
  } catch {
    return undefined;
  }
}

/** What `post-shell` found, in the words for the audit trail and for the agent. */
interface ShellFinding {
  readonly action: string;
  readonly reason: string;
  readonly details: Readonly<Record<string, unknown>>;
  /** Shown to the calling agent in the session. */
  readonly feedback: string;
}

/** Record a finding about a shell command that has already run, and tell the agent. */
async function reportShellFinding(
  context: CheckContext,
  registry: IdentityRegistry | undefined,
  identity: AgentIdentity | undefined,
  finding: ShellFinding,
): Promise<ScopeCheckOutcome> {
  const { call } = context;
  const auditWarning = await writeAuditEvent(context.auditLogger, {
    id: context.generateEventId(),
    timestamp: context.now().toISOString(),
    projectId: registry?.projectId ?? UNKNOWN_PROJECT,
    agentId: identity?.id ?? UNIDENTIFIED_AGENT,
    agentRole: identity?.role ?? UNIDENTIFIED_AGENT,
    delegationChain: identity?.delegationChain ?? (registry === undefined ? [] : [registry.human]),
    eventType: 'scope.violation',
    action: finding.action,
    details: {
      tool: SHELL_TOOL,
      ...finding.details,
      ...(identity === undefined && call.agentType !== undefined ? { hostAgentType: call.agentType } : {}),
      ...(call.toolUseId !== undefined ? { toolUseId: call.toolUseId } : {}),
      ...(call.agentId !== undefined ? { hostAgentId: call.agentId } : {}),
    },
    sessionId: call.sessionId,
    // The command ran; the event says so. A blocked attempt is recorded as
    // 'blocked' by the pre-tool check instead.
    result: 'success',
    reason: finding.reason,
  });

  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ decision: 'block', reason: finding.feedback })}\n`,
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

/** The directory shell records are kept under, for every project. */
export function stateDirectoryOf(environment: Readonly<Record<string, string | undefined>>): string {
  const configured = environment[STATE_DIR_VARIABLE];
  return configured !== undefined && configured.length > 0
    ? configured
    : join(homedir(), DEFAULT_STATE_DIRECTORY);
}

/**
 * Where a call's shell record is kept: outside the project, under a directory
 * named for the project root. The file name is built from the host's ids, with
 * anything that is not a plain name character removed so it cannot name a path
 * outside that directory.
 */
function shellRecordPathFor(
  environment: Readonly<Record<string, string | undefined>>,
  projectRoot: string,
  call: HostToolCall,
): string {
  const projectKey = createHash('sha256').update(projectRoot).digest('hex').slice(0, 16);
  const safe = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '');
  const name = `${safe(call.sessionId)}-${safe(call.toolUseId ?? 'call')}.json`;
  return join(stateDirectoryOf(environment), projectKey, 'shell-records', name);
}

/**
 * The path of the file an absolute path really names: symlinks followed, and
 * spelled as it is on disk. The part of the path that does not exist yet is
 * kept as written, under the real path of the nearest directory that does.
 *
 * Throws for a symlink that leads nowhere: a write through it would create a
 * file this function cannot name, so the call cannot be checked.
 */
function realPathOf(absolutePath: string): string {
  const missing: string[] = [];
  let existing = absolutePath;
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch {
      if (isSymlink(existing)) {
        throw new Error(`${existing} is a symbolic link that cannot be followed`);
      }
    }
    const parent = dirname(existing);
    if (parent === existing) {
      return absolutePath;
    }
    missing.unshift(basename(existing));
    existing = parent;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function hashOf(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * A content hash of each file a host is wired up by: its settings file and its
 * agent definitions. Keyed by project-relative path; the settings file is
 * always present in the result, as absent when there is none.
 */
function wiringState(projectRoot: string): Record<string, string> {
  const state: Record<string, string> = {};
  const record = (relativePath: string): void => {
    try {
      state[relativePath] = hashOf(readFileSync(join(projectRoot, relativePath)));
    } catch {
      state[relativePath] = ABSENT;
    }
  };

  record(HOST_SETTINGS_PATH);
  let definitions: string[];
  try {
    definitions = readdirSync(join(projectRoot, HOST_AGENTS_DIRECTORY), { recursive: true, encoding: 'utf8' });
  } catch {
    definitions = [];
  }
  for (const name of definitions) {
    record(`${HOST_AGENTS_DIRECTORY}/${name.replace(/\\/g, '/')}`);
  }
  return state;
}

/** The keys whose values differ between two states, or that only one has. Sorted. */
function differingKeys(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => (Object.hasOwn(before, key) ? before[key] : ABSENT) !== (Object.hasOwn(after, key) ? after[key] : ABSENT))
    .sort();
}

/** The length and content hash of every audit file, keyed by file name. */
function auditState(projectRoot: string): Record<string, { size: number; sha256: string }> {
  const auditDirectory = join(projectRoot, AUDIT_DIRECTORY);
  let names: string[];
  try {
    names = readdirSync(auditDirectory);
  } catch {
    return {};
  }
  const state: Record<string, { size: number; sha256: string }> = {};
  for (const name of names) {
    try {
      const content = readFileSync(join(auditDirectory, name));
      state[name] = { size: content.length, sha256: hashOf(content) };
    } catch {
      // Not a readable file: nothing to hold a later state against.
    }
  }
  return state;
}

/**
 * The audit files that no longer begin with what they held before. The trail
 * is append-only, and other hooks append to it while a command runs, so a file
 * may have grown; it may not have shrunk, changed, or gone. Project-relative
 * paths, sorted.
 */
function damagedAuditFiles(
  projectRoot: string,
  before: Readonly<Record<string, { size: number; sha256: string }>>,
): string[] {
  const damaged: string[] = [];
  for (const [name, was] of Object.entries(before)) {
    let isIntact: boolean;
    try {
      const content = readFileSync(join(projectRoot, AUDIT_DIRECTORY, name));
      isIntact = content.length >= was.size && hashOf(content.subarray(0, was.size)) === was.sha256;
    } catch {
      isIntact = false;
    }
    if (!isIntact) {
      damaged.push(`${AUDIT_DIRECTORY}/${name}`);
    }
  }
  return damaged.sort();
}

/**
 * Put the identity registry back as it was before a command. Returns whether
 * it was.
 *
 * Whatever is at the registry's path is removed first and the file created
 * anew, and nothing is written unless `.sdlc/` is a real directory of this
 * project: this runs outside the host's sandbox, and must not be led through a
 * symlink the command left behind to write somewhere else.
 */
function restoreRegistry(context: CheckContext, registryText: string): boolean {
  try {
    const directory = dirname(context.registryPath);
    mkdirSync(directory, { recursive: true });
    if (isSymlink(directory) || realpathSync.native(directory) !== directory) {
      return false;
    }
    rmSync(context.registryPath, { recursive: true, force: true });
    writeFileSync(context.registryPath, registryText, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/** A path as git reports it: relative, and not climbing out of the project. */
const projectRelativePathSchema = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith('/') && !path.split('/').includes('..'));

const shellRecordSchema = z.strictObject({
  registryText: z.string(),
  wiring: z.record(projectRelativePathSchema, z.string()),
  audit: z.record(z.string(), z.strictObject({ size: z.number().int().nonnegative(), sha256: z.string() })),
  snapshot: z
    .strictObject({
      head: z.string().regex(COMMIT_ID_PATTERN).optional(),
      files: z.record(projectRelativePathSchema, z.string()),
    })
    .optional(),
});

/** What `pre-tool` saves about the project before a shell command runs. */
type ShellRecord = z.infer<typeof shellRecordSchema>;

/**
 * Read a shell record back, with the registry it holds already parsed.
 * `undefined` when there is no file, or the file is not a record this program
 * could have written — the caller treats both as "cannot be checked".
 */
function readShellRecord(
  recordPath: string,
): (ShellRecord & { readonly registry: IdentityRegistry }) | undefined {
  try {
    const record = shellRecordSchema.parse(JSON.parse(readFileSync(recordPath, 'utf8')));
    return { ...record, registry: parseIdentityRegistry(record.registryText) };
  } catch {
    return undefined;
  }
}

/** The shell command of a tool call, when its input has the usual shape. */
/** The shell command of a call as the audit trail keeps it: secrets masked, and cut if it is very long. */
function recordedCommandOf(toolInput: unknown): string | undefined {
  if (typeof toolInput !== 'object' || toolInput === null) {
    return undefined;
  }
  const command = (toolInput as { command?: unknown }).command;
  if (typeof command !== 'string') {
    return undefined;
  }
  const masked = maskSecrets(command.slice(0, MAX_MASKED_LENGTH));
  return command.length <= MAX_MASKED_LENGTH ? masked : `${masked}… [${command.length} characters in all]`;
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
