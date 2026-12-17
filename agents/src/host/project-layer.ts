/**
 * agents/src/host/project-layer.ts
 *
 * What the host layer consists of in one project: the four agents of ADR-014,
 * and the files that make a host run them inside their scope. Everything here
 * is a pure description or a pure function of one; ./install.ts does the
 * reading and writing.
 *
 * One description, two outputs. An agent appears to the host twice:
 *
 *   - as a **definition** (`.claude/agents/<name>.md`), which tells the host
 *     what the agent is for and which tools to give it, and
 *   - as an **identity** in the registry (`.sdlc/identities.json`), which is
 *     what the scope check holds its tool calls to.
 *
 * {@link HOST_AGENTS} is the single description both are written from. The
 * prose of a definition lives in a template (../../host-layer/agents/); its
 * tool list is checked against this description by a test, so a definition
 * cannot offer a tool the registry would refuse, or the other way round.
 *
 * Shell access follows decision 1 of the port map
 * (docs/architecture/host-layer-port-map.md): the coordinator and the
 * architect have no shell; the coder and the tester share the session's
 * sandbox, and what they change through it is checked after the fact.
 *
 * See docs/adr/014-host-harness-strategy.md.
 */

import { PROTECTED_PROJECT_GLOBS } from '../sandbox/protected-paths.js';

import { hostSandboxSettings, type HostSandboxSettings } from './sandbox-settings.js';
import { STAGING_DIRECTORY } from './staging.js';

/** Which part of a project an agent may write to. */
export type AgentLane = 'docs' | 'source' | 'tests';

/** One agent of the host layer. */
export interface HostAgent {
  /** The name the host knows it by, and reports to hooks as `agent_type`. */
  readonly name: string;
  readonly type: 'coordinator' | 'specialist';
  readonly role: string;
  /** The agent that calls it, or `undefined` for the one the human starts. */
  readonly calledBy?: string;
  readonly purpose: string;
  /** The part of the project it may write to. Omitted: it may write nothing. */
  readonly lane?: AgentLane;
  /** The tools its definition gives it, as written in the definition's `tools` line. */
  readonly definitionTools: readonly string[];
  /** The tool names the scope check lets it call. */
  readonly scopeTools: readonly string[];
  /** The standards it reads, relative to the installed standards directory. */
  readonly standards: readonly string[];
}

const READ_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob'];
const EDIT_TOOLS: readonly string[] = ['Write', 'Edit'];

/** The handoff format every agent works to (issue #88). */
const HANDOFF_STANDARD = 'process-standards/handoff-format.md';

/** The specialists, in the order a task usually calls them. */
const SPECIALIST_NAMES = ['architect', 'coder', 'tester'] as const;

/** The four agents of the first test (ADR-014). */
export const HOST_AGENTS: readonly HostAgent[] = [
  {
    name: 'coordinator',
    type: 'coordinator',
    role: 'product-owner',
    purpose: 'Decide what happens next, brief the specialists, and judge what comes back',
    definitionTools: [`Agent(${SPECIALIST_NAMES.join(', ')})`, ...READ_TOOLS],
    // Hosts have called the sub-agent tool both names.
    scopeTools: [...READ_TOOLS, 'Agent', 'Task'],
    standards: [HANDOFF_STANDARD, 'process-standards/git-workflow.md', 'documentation-standards/issue-format.md'],
  },
  {
    name: 'architect',
    type: 'specialist',
    role: 'architect',
    calledBy: 'coordinator',
    purpose: 'Design the change and record the decisions',
    lane: 'docs',
    definitionTools: [...READ_TOOLS, ...EDIT_TOOLS],
    scopeTools: [...READ_TOOLS, ...EDIT_TOOLS],
    standards: [HANDOFF_STANDARD, 'documentation-standards/adr-format.md', 'coding-standards/code-clarity.md'],
  },
  {
    name: 'coder',
    type: 'specialist',
    role: 'coder',
    calledBy: 'coordinator',
    purpose: 'Check the design against the code, then implement it',
    lane: 'source',
    definitionTools: [...READ_TOOLS, ...EDIT_TOOLS, 'Bash'],
    scopeTools: [...READ_TOOLS, ...EDIT_TOOLS, 'Bash'],
    standards: [
      HANDOFF_STANDARD,
      'coding-standards/code-clarity.md',
      'documentation-standards/code-documentation-format.md',
      'documentation-standards/commit-conventions.md',
    ],
  },
  {
    name: 'tester',
    type: 'specialist',
    role: 'tester',
    calledBy: 'coordinator',
    purpose: 'Write and run the tests for the change',
    lane: 'tests',
    definitionTools: [...READ_TOOLS, ...EDIT_TOOLS, 'Bash'],
    scopeTools: [...READ_TOOLS, ...EDIT_TOOLS, 'Bash'],
    standards: [HANDOFF_STANDARD, 'process-standards/testing-requirements.md', 'coding-standards/code-clarity.md'],
  },
];

/** Where the layer's files go in a project, relative to its root. */
export const HOST_AGENTS_DIRECTORY = '.claude/agents';
export const HOST_SETTINGS_PATH = '.claude/settings.json';
/**
 * Where the standards the definitions point to are copied. Not under `.sdlc/`,
 * which no agent may read, and not under a lane, so no agent may change them.
 */
export const STANDARDS_DIRECTORY = '.saor/standards';

/** How the layer is fitted to one project. */
export interface ProjectLayerOptions {
  /** Absolute project root. */
  readonly projectRoot: string;
  /** Stamped onto audit events. */
  readonly projectId: string;
  /** Globs for each lane, relative to the project root. */
  readonly lanes: Readonly<Record<AgentLane, readonly string[]>>;
  /** Branches an agent may write on. */
  readonly branches: readonly string[];
  /** Absolute path of the built scope-check program a hook runs. */
  readonly scopeCheckProgram: string;
  /** Absolute path of the built audit-hook program a hook runs. */
  readonly auditHookProgram: string;
}

/** The lanes used when a project names none. */
export const DEFAULT_LANES: Readonly<Record<AgentLane, readonly string[]>> = {
  docs: ['docs/**'],
  source: ['src/**'],
  tests: ['tests/**'],
};

/** Any branch named `<issue>/<description>`, the project's feature-branch form. */
export const DEFAULT_BRANCHES: readonly string[] = ['*/*'];

/** The human every delegation chain starts from. */
const HUMAN = 'human:local';

/**
 * The identity registry for a project, as the object to write to
 * `.sdlc/identities.json`. It is in the form
 * `parseIdentityRegistry` (./identity-registry.ts) reads.
 */
export function buildHostRegistry(options: ProjectLayerOptions): Record<string, unknown> {
  return {
    projectId: options.projectId,
    human: HUMAN,
    // True because buildHostSettings turns the host's sandbox on and refuses
    // to run a shell command outside it.
    isBashSandboxed: true,
    agents: Object.fromEntries(
      HOST_AGENTS.map((agent) => [
        agent.name,
        {
          type: agent.type,
          role: agent.role,
          delegatedBy: agent.calledBy ?? HUMAN,
          purpose: agent.purpose,
          scope: {
            // Every specialist may also write a task's working material.
            files: agent.lane === undefined ? [] : [...options.lanes[agent.lane], `${STAGING_DIRECTORY}/**`],
            branches: [...options.branches],
            tools: [...agent.scopeTools],
          },
          standards: agent.standards.map((standard) => `${STANDARDS_DIRECTORY}/${standard}`),
        },
      ]),
    ),
  };
}

/** A host hook entry: which tool calls it runs for, and what it runs. */
interface HookEntry {
  readonly matcher: string;
  readonly hooks: readonly { readonly type: 'command'; readonly command: string; readonly timeout: number }[];
}

/** The host events the layer runs a program on. */
export type HostHookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'SubagentStop'
  | 'Stop';

/** The part of a host settings file the layer owns. */
export interface HostLayerSettings {
  readonly hooks: Readonly<Record<HostHookEvent, readonly HookEntry[]>>;
  readonly sandbox: HostSandboxSettings;
  readonly permissions: { readonly deny: readonly string[] };
}

/**
 * What the pre-tool hook does when the scope check did not end normally.
 *
 * The program answers a deny on its standard output and exits 0, and exits 2
 * itself when it cannot decide. Any other exit means it never ran: the file is
 * gone because the checkout moved or was cleaned, or `node` is not on the
 * path. A host treats such an exit as a hook error and lets the call through,
 * so the command turns it into the blocking exit code. A scope check that
 * cannot run must not be one that passes.
 *
 * Not covered: a hook the host gives up on after its timeout.
 */
const BLOCK_WHEN_CHECK_CANNOT_RUN =
  "{ echo 'The scope check could not run, so this call is blocked. Stop and report this.' >&2; exit 2; }";

/** Seconds a host waits for one run of the scope check. */
const HOOK_TIMEOUT_SECONDS = 30;

/** The globs that refuse `.sdlc/` whole, a listing of it included. */
const STATE_DIRECTORY_GLOBS: readonly string[] = ['.sdlc', '.sdlc/**'];

/** The files in `.sdlc/`, at any depth, and not its directories. Every file the layer keeps there has an extension; no directory has. */
const STATE_FILES_GLOB = '.sdlc/**/*.*';

const readRule = (glob: string): string => `Read(./${glob})`;

/**
 * A read-deny rule for every protected path. They keep those files out of a
 * directory sweep the scope check would not see file by file, and the host
 * applies them to the sandboxed shell too.
 *
 * On macOS the shell may list `.sdlc/` and not open the files in it (#102). A
 * tool that walks the whole project, as ESLint does, stops with an error at a
 * directory it cannot list. Elsewhere `.sdlc/` is refused whole: the sandbox
 * there is another one, and whether it honors a pattern has not been tried.
 */
export function readDenyRules(platform: NodeJS.Platform = process.platform): string[] {
  const globs =
    platform === 'darwin'
      ? [...PROTECTED_PROJECT_GLOBS.filter((glob) => !STATE_DIRECTORY_GLOBS.includes(glob)), STATE_FILES_GLOB]
      : PROTECTED_PROJECT_GLOBS;
  return globs.map(readRule);
}

/**
 * The settings that make a host run the scope check and confine the shell:
 *
 *   - the scope check before every tool call, blocking the call when the
 *     check cannot be started, and after every shell command whether it
 *     succeeded or failed;
 *   - the audit hook (./audit-hook-runner.ts) around every tool call, and when
 *     an agent stops;
 *   - the sandbox settings of ./sandbox-settings.ts;
 *   - the read-deny rules of {@link readDenyRules}.
 */
export function buildHostSettings(options: ProjectLayerOptions): HostLayerSettings {
  const program = `node ${shellQuote(options.scopeCheckProgram)}`;
  const hook = (command: string, matcher: string): HookEntry => ({
    matcher,
    hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }],
  });

  const audit = `node ${shellQuote(options.auditHookProgram)}`;
  const stopped = [hook(`${audit} agent-stopped`, '')];

  return {
    hooks: {
      PreToolUse: [hook(`${program} pre-tool || ${BLOCK_WHEN_CHECK_CANNOT_RUN}`, '*'), hook(`${audit} tool-invoked`, '*')],
      PostToolUse: [hook(`${program} post-shell`, 'Bash'), hook(`${audit} tool-completed`, '*')],
      PostToolUseFailure: [hook(`${program} post-shell`, 'Bash'), hook(`${audit} tool-completed`, '*')],
      SubagentStop: stopped,
      Stop: stopped,
    },
    sandbox: hostSandboxSettings(options.projectRoot),
    permissions: { deny: readDenyRules() },
  };
}

/** Quote a path for a POSIX shell, so nothing in it is expanded. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Merge the layer's settings into a project's existing settings file.
 *
 * Other keys are kept. Hooks and deny rules the project already has are kept
 * and the layer's added after them, once. The sandbox block is the layer's:
 * a project setting that left the shell unsandboxed would undo the scope
 * check, so those keys are overwritten, and the project's own `denyWrite`
 * entries are kept beside the layer's. What the layer opens for build tools is
 * added to what the project opens, except that a project that refuses local
 * ports keeps its refusal.
 *
 * Rules an earlier install wrote that refuse `.sdlc/` whole are dropped when
 * the layer no longer does: kept, they would undo the narrower rule.
 */
export function mergeHostSettings(
  existing: Readonly<Record<string, unknown>>,
  layer: HostLayerSettings,
): Record<string, unknown> {
  const existingHooks = asRecord(existing['hooks']);
  const hooks: Record<string, unknown> = { ...existingHooks };
  for (const [event, entries] of Object.entries(layer.hooks)) {
    hooks[event] = unionBy([...asArray(existingHooks[event]), ...entries]);
  }

  const existingSandbox = asRecord(existing['sandbox']);
  const existingFilesystem = asRecord(existingSandbox['filesystem']);
  const existingNetwork = asRecord(existingSandbox['network']);
  const { network } = layer.sandbox;
  const sandbox = {
    ...existingSandbox,
    ...layer.sandbox,
    filesystem: {
      ...existingFilesystem,
      denyWrite: unionBy([...asArray(existingFilesystem['denyWrite']), ...layer.sandbox.filesystem.denyWrite]),
      ...(layer.sandbox.filesystem.allowWrite !== undefined
        ? { allowWrite: unionBy([...asArray(existingFilesystem['allowWrite']), ...layer.sandbox.filesystem.allowWrite]) }
        : {}),
    },
    ...(network !== undefined
      ? {
          network: {
            allowLocalBinding: network.allowLocalBinding,
            ...existingNetwork,
            allowUnixSockets: unionBy([...asArray(existingNetwork['allowUnixSockets']), ...network.allowUnixSockets]),
            allowMachLookup: unionBy([...asArray(existingNetwork['allowMachLookup']), ...network.allowMachLookup]),
          },
        }
      : {}),
  };

  const existingPermissions = asRecord(existing['permissions']);
  const replacedRules: unknown[] = STATE_DIRECTORY_GLOBS.map(readRule).filter((rule) => !layer.permissions.deny.includes(rule));
  const permissions = {
    ...existingPermissions,
    deny: unionBy([...asArray(existingPermissions['deny']).filter((rule) => !replacedRules.includes(rule)), ...layer.permissions.deny]),
  };

  return { ...existing, hooks, sandbox, permissions };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The items in order, each kept the first time it appears, compared by content. */
function unionBy(items: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/** The placeholders a definition template may use, and what fills each. */
function templateValues(options: ProjectLayerOptions): Readonly<Record<string, string>> {
  const globs = (lane: AgentLane): string => options.lanes[lane].join('`, `');
  return {
    docsGlobs: globs('docs'),
    sourceGlobs: globs('source'),
    testGlobs: globs('tests'),
    standardsDir: STANDARDS_DIRECTORY,
    stagingDir: STAGING_DIRECTORY,
  };
}

/**
 * Fill in a definition template for a project. A placeholder the template uses
 * and this function does not know is an error: a definition must not reach a
 * host with `{{…}}` still in it.
 */
export function renderAgentDefinition(template: string, options: ProjectLayerOptions): string {
  const values = templateValues(options);
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) {
      throw new Error(`agent definition uses an unknown placeholder: {{${name}}}`);
    }
    return value;
  });
}

/** The `tools` line of a definition's front matter, split into its entries. */
export function definitionToolsOf(definition: string): string[] {
  const line = /^tools:\s*(.+)$/m.exec(frontMatterOf(definition));
  if (line?.[1] === undefined) {
    return [];
  }
  // Split on commas that are not inside the parentheses of `Agent(a, b)`.
  return line[1].split(/,(?![^(]*\))/).map((tool) => tool.trim());
}

/** The `name` of a definition's front matter, or `undefined`. */
export function definitionNameOf(definition: string): string | undefined {
  return /^name:\s*(.+)$/m.exec(frontMatterOf(definition))?.[1]?.trim();
}

function frontMatterOf(definition: string): string {
  return /^---\n([\s\S]*?)\n---/.exec(definition)?.[1] ?? '';
}
