/**
 * agents/src/host/install.ts
 *
 * Installs the host layer into a project: the four agent definitions, the
 * identity registry, the host settings that run the scope check and confine
 * the shell, and the standards the definitions point to. ./project-layer.ts
 * decides what each file holds; this module reads the templates and writes.
 *
 * Run as a program:
 *
 *     node dist/host/install.js <project-root>
 *         [--source <glob>]... [--tests <glob>]... [--docs <glob>]...
 *         [--branch <glob>]... [--project-id <id>]
 *
 * What it overwrites and what it leaves:
 *
 *   - Agent definitions and the registry are the layer's and are overwritten.
 *     The registry decides what every agent may do, so a stale one is worse
 *     than a replaced one.
 *   - The host settings file is merged into, not replaced. A setting already
 *     there that would switch the layer's protection off stops the install
 *     before anything is written (./conflicting-settings.ts).
 *   - A symbolic link on the way to any file the layer writes or relies on
 *     stops the install before anything is written.
 *   - A standards file that already exists is left alone: that is how a
 *     project overrides a system default.
 *
 * See ../../host-layer/README.md and docs/adr/014-host-harness-strategy.md.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { contains, findConflictingSettings, HOST_LOCAL_SETTINGS_PATH } from './conflicting-settings.js';
import { IDENTITY_REGISTRY_PATH, parseIdentityRegistry } from './identity-registry.js';
import {
  buildHostRegistry,
  buildHostSettings,
  DEFAULT_BRANCHES,
  DEFAULT_LANES,
  HOST_AGENTS,
  HOST_AGENTS_DIRECTORY,
  HOST_SETTINGS_PATH,
  mergeHostSettings,
  renderAgentDefinition,
  STANDARDS_DIRECTORY,
  type AgentLane,
  type ProjectLayerOptions,
} from './project-layer.js';
import { isStartedProgram, linkOnTheWayTo, realPathOf } from './real-path.js';
import { ignoreStaging } from './staging.js';
import { buildAccessHere } from './sandbox-settings.js';
import { stateDirectoryOf } from './scope-check-runner.js';
import { USAGE_DIRECTORY } from './token-usage.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The definition templates. Two levels up from `src/host` and from `dist/host` alike. */
const TEMPLATES_DIRECTORY = join(HERE, '..', '..', 'host-layer', 'agents');
/** The system default standards, at the repository root. */
const SYSTEM_STANDARDS_DIRECTORY = join(HERE, '..', '..', '..', 'standards');
/** The built scope-check program the hooks run. */
const BUILT_SCOPE_CHECK_PROGRAM = join(HERE, '..', '..', 'dist', 'host', 'scope-check.js');
/** The built audit-hook program the hooks run. */
const BUILT_AUDIT_HOOK_PROGRAM = join(HERE, '..', '..', 'dist', 'host', 'audit-hook.js');

/** Files the layer relies on that an install does not write, relative to the project root. */
const PATHS_KEPT_FROM_AGENTS: readonly string[] = [HOST_LOCAL_SETTINGS_PATH, USAGE_DIRECTORY];

/** What to install, and where. */
export interface InstallOptions {
  readonly projectRoot: string;
  readonly projectId?: string;
  readonly lanes?: Partial<Readonly<Record<AgentLane, readonly string[]>>>;
  readonly branches?: readonly string[];
  /** Overrides the path of the scope-check program. Defaults to this package's build. */
  readonly scopeCheckProgram?: string;
  /** Overrides the path of the audit-hook program. Defaults to this package's build. */
  readonly auditHookProgram?: string;
}

/** What an install did. Paths other than the root are project-relative. */
export interface InstallResult {
  readonly projectRoot: string;
  readonly written: readonly string[];
  /** Standards files that were already there and were left alone. */
  readonly kept: readonly string[];
}

/**
 * Install the host layer into a project. Throws, having written nothing, if
 * the project root does not exist, the scope-check program is not built,
 * the project has a setting that would switch the layer's protection off, or a
 * symbolic link is on the way to a file the layer writes or relies on.
 */
export function installHostLayer(options: InstallOptions): InstallResult {
  const projectRoot = realpathSync(resolve(options.projectRoot));
  const layer: ProjectLayerOptions = {
    projectRoot,
    projectId: options.projectId ?? basename(projectRoot),
    lanes: { ...DEFAULT_LANES, ...options.lanes },
    branches: options.branches ?? DEFAULT_BRANCHES,
    scopeCheckProgram: options.scopeCheckProgram ?? BUILT_SCOPE_CHECK_PROGRAM,
    auditHookProgram: options.auditHookProgram ?? BUILT_AUDIT_HOOK_PROGRAM,
  };

  for (const [what, program] of [['scope-check', layer.scopeCheckProgram], ['audit-hook', layer.auditHookProgram]] as const) {
    if (!existsSync(program)) {
      // A missing scope check blocks every tool call; a missing audit hook leaves no trail.
      throw new Error(`the ${what} program is not built: ${program} (run "npm run build" in agents/)`);
    }
  }

  // Before the settings are read: a link could lead to something that is not a file.
  refuseLinks(projectRoot, [HOST_SETTINGS_PATH, ...PATHS_KEPT_FROM_AGENTS, '.gitignore']);
  const existingSettings = readJsonObject(join(projectRoot, HOST_SETTINGS_PATH));
  refuseConflictingSettings(layer, {
    [HOST_SETTINGS_PATH]: existingSettings,
    [HOST_LOCAL_SETTINGS_PATH]: readJsonObject(join(projectRoot, HOST_LOCAL_SETTINGS_PATH)),
  });

  // Everything is decided before anything is written, so a refusal leaves the project as it was.
  const files = new Map<string, string>();
  const kept: string[] = [];

  for (const agent of HOST_AGENTS) {
    const template = readFileSync(join(TEMPLATES_DIRECTORY, `${agent.name}.md`), 'utf8');
    files.set(`${HOST_AGENTS_DIRECTORY}/${agent.name}.md`, renderAgentDefinition(template, layer));
  }

  const registryText = `${JSON.stringify(buildHostRegistry(layer), null, 2)}\n`;
  // Parsed before it is written: a registry the scope check would reject
  // blocks every tool call in the project.
  parseIdentityRegistry(registryText);
  files.set(IDENTITY_REGISTRY_PATH, registryText);

  const settings = mergeHostSettings(existingSettings, buildHostSettings(layer));
  files.set(HOST_SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`);

  for (const standard of new Set(HOST_AGENTS.flatMap((agent) => agent.standards))) {
    const relativePath = `${STANDARDS_DIRECTORY}/${standard}`;
    if (existsSync(join(projectRoot, relativePath))) {
      kept.push(relativePath);
    } else {
      files.set(relativePath, readFileSync(join(SYSTEM_STANDARDS_DIRECTORY, standard), 'utf8'));
    }
  }

  refuseLinks(projectRoot, [...files.keys(), ...kept]);

  for (const [relativePath, content] of files) {
    const absolutePath = join(projectRoot, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, 'utf8');
  }
  const written = [...files.keys()];
  const isLayerStateNewlyIgnored = ignoreLayerState(projectRoot);
  const isStagingNewlyIgnored = ignoreStaging(projectRoot);
  if (isLayerStateNewlyIgnored || isStagingNewlyIgnored) {
    written.push('.gitignore');
  }
  return { projectRoot, written, kept };
}

/** Throw, naming every one, if a symbolic link is on the way to a file the layer writes or relies on. */
function refuseLinks(projectRoot: string, relativePaths: readonly string[]): void {
  const links = new Set(relativePaths.flatMap((path) => linkOnTheWayTo(projectRoot, path) ?? []));
  if (links.size > 0) {
    throw new Error(
      [
        'the layer would use a file through a symbolic link, where an agent may be able to change it. Nothing was installed.',
        ...[...links].map((link) => `  - ${link}`),
        'Replace it with a real file or directory and install again.',
      ].join('\n'),
    );
  }
}

/** Throw, naming every one, if the project's settings files hold a setting that would switch protection off. */
function refuseConflictingSettings(
  layer: ProjectLayerOptions,
  settingsFiles: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): void {
  const context = {
    projectRoot: layer.projectRoot,
    reliedOnPaths: [resolve(stateDirectoryOf(process.env)), ...new Set([...packageOf(layer.scopeCheckProgram), ...packageOf(layer.auditHookProgram)])],
  };
  const insideProject = context.reliedOnPaths.filter((path) => contains(layer.projectRoot, realPathOf(path)));
  if (insideProject.length > 0) {
    throw new Error(
      [
        "the layer's own files are inside this project, where the shell can write to them. Nothing was installed.",
        ...insideProject.map((path) => `  - ${path}`),
        'Keep the programs and the state directory somewhere else and install again.',
      ].join('\n'),
    );
  }
  const opened = buildAccessHere()?.allowWrite ?? [];
  const inOpened = context.reliedOnPaths.filter((path) => opened.some((directory) => contains(directory, realPathOf(path))));
  if (inOpened.length > 0) {
    throw new Error(
      [
        "the layer's own files are in a temporary directory, where the shell can write to them. Nothing was installed.",
        ...inOpened.map((path) => `  - ${path}`),
        'Keep the programs and the state directory somewhere else and install again.',
      ].join('\n'),
    );
  }
  const conflicts = Object.entries(settingsFiles).flatMap(([path, settings]) =>
    findConflictingSettings(path, settings, context),
  );
  if (conflicts.length > 0) {
    throw new Error(
      [
        'this project has settings that would switch the protection off. Nothing was installed.',
        ...conflicts.map((conflict) => `  - ${conflict}`),
        'Remove them and install again.',
      ].join('\n'),
    );
  }
}

/**
 * The package a program belongs to, and its dependencies where those are kept
 * elsewhere. The program file only starts the work: a change to any module it
 * loads changes what it does.
 */
function packageOf(program: string): string[] {
  const packageDirectory = resolve(dirname(program), '..', '..');
  return [packageDirectory, realPathOf(join(packageDirectory, 'node_modules'))];
}

/** A JSON object read from a file, or `{}` when there is no file. Throws when the file is not a JSON object. */
function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

/** Make sure git ignores `.sdlc/`. Returns whether `.gitignore` was changed. */
function ignoreLayerState(projectRoot: string): boolean {
  const path = join(projectRoot, '.gitignore');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current.split('\n').some((line) => line.trim() === '.sdlc/' || line.trim() === '.sdlc')) {
    return false;
  }
  const separator = current.length === 0 || current.endsWith('\n') ? '' : '\n';
  writeFileSync(path, `${current}${separator}.sdlc/\n`, 'utf8');
  return true;
}

const LANE_FLAGS: Readonly<Record<string, AgentLane>> = {
  '--source': 'source',
  '--tests': 'tests',
  '--docs': 'docs',
};

/** Read the program's arguments. Throws, with what is wrong, when they cannot be read. */
export function parseInstallArguments(argv: readonly string[]): InstallOptions {
  let projectRoot: string | undefined;
  let projectId: string | undefined;
  const lanes: Partial<Record<AgentLane, string[]>> = {};
  const branches: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    if (!argument.startsWith('--')) {
      if (projectRoot !== undefined) {
        throw new Error(`expected one project root, got "${projectRoot}" and "${argument}"`);
      }
      projectRoot = argument;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${argument} needs a value`);
    }
    index += 1;
    const lane = LANE_FLAGS[argument];
    if (lane !== undefined) {
      (lanes[lane] ??= []).push(value);
    } else if (argument === '--branch') {
      branches.push(value);
    } else if (argument === '--project-id') {
      projectId = value;
    } else {
      throw new Error(`unknown option ${argument}`);
    }
  }

  if (projectRoot === undefined) {
    throw new Error('expected a project root');
  }
  return {
    projectRoot,
    lanes,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(branches.length > 0 ? { branches } : {}),
  };
}

function main(): void {
  try {
    const result = installHostLayer(parseInstallArguments(process.argv.slice(2)));
    for (const path of result.written) {
      console.log(`wrote  ${path}`);
    }
    for (const path of result.kept) {
      console.log(`kept   ${path}`);
    }
    console.log(`\nStart a session as the coordinator: node ${join(HERE, 'session.js')} ${result.projectRoot}`);
  } catch (error) {
    console.error(`install: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (isStartedProgram(import.meta.url)) {
  main();
}
