/**
 * agents/tests/support/host-project.ts
 *
 * A throwaway project on the real filesystem, laid out the way the host layer
 * expects one: a real git repository with a first commit, an identity registry
 * at `.sdlc/identities.json`, and an audit trail the tests read back from
 * `.sdlc/audit/`. Nothing here is a mock.
 *
 * The registry defines the four agents of ADR-014: a coordinator with no edit
 * tools, an architect that can write documents but not code, a coder confined
 * to `src/`, and a tester confined to `tests/`.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AuditEvent } from '../../src/hooks/audit-logger.js';
import { IDENTITY_REGISTRY_PATH } from '../../src/host/identity-registry.js';
import { AUDIT_DIRECTORY } from '../../src/host/jsonl-audit-logger.js';

/** The branch a new host project has checked out. Matches every agent's branch scope. */
export const FEATURE_BRANCH = '86/host-scope-check';

const SPECIALIST_TOOLS = ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash'];

/** The registry the host project is created with. Tests may write their own over it. */
export const HOST_REGISTRY = {
  projectId: 'host-project',
  human: 'human:local',
  isBashSandboxed: true,
  agents: {
    coordinator: {
      type: 'coordinator',
      role: 'product-owner',
      delegatedBy: 'human:local',
      purpose: 'Decide what happens next and brief the specialists',
      scope: { files: [], branches: ['*/*'], tools: ['Read', 'Grep', 'Glob', 'Agent'] },
    },
    architect: {
      type: 'specialist',
      role: 'architect',
      delegatedBy: 'coordinator',
      purpose: 'Design the change and record the decisions',
      scope: { files: ['docs/**'], branches: ['*/*'], tools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'] },
    },
    coder: {
      type: 'specialist',
      role: 'coder',
      delegatedBy: 'coordinator',
      purpose: 'Implement the change',
      scope: { files: ['src/**'], branches: ['*/*'], tools: SPECIALIST_TOOLS },
    },
    tester: {
      type: 'specialist',
      role: 'tester',
      delegatedBy: 'coordinator',
      purpose: 'Test the change',
      scope: { files: ['tests/**'], branches: ['*/*'], tools: SPECIALIST_TOOLS },
    },
  },
} as const;

/** Git ignores the developer's own configuration and any inherited repository. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Host Project',
    GIT_AUTHOR_EMAIL: 'host-project@example.invalid',
    GIT_COMMITTER_NAME: 'Host Project',
    GIT_COMMITTER_EMAIL: 'host-project@example.invalid',
  };
  for (const name of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
  ]) {
    delete environment[name];
  }
  return environment;
}

export interface HostProject {
  /** Absolute, symlink-resolved project root. */
  readonly root: string;
  /** A directory outside the project for the scope check's shell records. */
  readonly stateDir: string;
  /** The environment a host would run the scope check in for this project. */
  readonly environment: Readonly<Record<string, string>>;
  /** Absolute path of a project-relative file. */
  readonly pathOf: (relativePath: string) => string;
  /** Write a project-relative file, creating its directory. */
  readonly write: (relativePath: string, content: string) => void;
  /** Read a project-relative file. */
  readonly read: (relativePath: string) => string;
  /** Run git in the project, as a shell command an agent ran would. */
  readonly git: (...args: string[]) => string;
  /** Replace the identity registry. */
  readonly writeRegistry: (registry: unknown) => void;
  /** Every audit event persisted so far, read back from disk in order. */
  readonly readAudit: () => AuditEvent[];
  /** Delete the project directory. */
  readonly remove: () => void;
}

export interface HostProjectOptions {
  /** Leave the directory without a git repository. */
  readonly withoutGit?: boolean;
  /**
   * Git-ignore `.sdlc/`, as a real project does, instead of committing the
   * registry. Git then reports nothing that happens under it.
   */
  readonly ignoreLayerState?: boolean;
}

/**
 * Create a host project. Unless `withoutGit` is set it is a git repository on
 * {@link FEATURE_BRANCH} with one commit holding `src/app.ts`, `tests/app.test.ts`
 * and `docs/design.md`, and a clean working tree. Unless `ignoreLayerState` is
 * set, `.sdlc/` is deliberately *not* git-ignored, so the layer's own files
 * are visible to git.
 */
export function createHostProject(options: HostProjectOptions = {}): HostProject {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-host-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'saor-host-state-')));
  const remove = (): void => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  };
  const environment = gitEnvironment();

  const pathOf = (relativePath: string): string => join(root, relativePath);
  const write = (relativePath: string, content: string): void => {
    mkdirSync(dirname(pathOf(relativePath)), { recursive: true });
    writeFileSync(pathOf(relativePath), content, 'utf8');
  };
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, env: environment, encoding: 'utf8', stdio: 'pipe' });
  const writeRegistry = (registry: unknown): void =>
    write(IDENTITY_REGISTRY_PATH, JSON.stringify(registry, null, 2));

  try {
    write('src/app.ts', 'export const answer = 41;\n');
    write('tests/app.test.ts', '// expects 42\n');
    write('docs/design.md', '# Design\n');
    if (options.withoutGit !== true) {
      git('init', '-q');
      git('symbolic-ref', 'HEAD', `refs/heads/${FEATURE_BRANCH}`);
      git('add', 'src', 'tests', 'docs');
      git('commit', '-q', '-m', 'initial');
    }
    writeRegistry(HOST_REGISTRY);
    if (options.withoutGit !== true && options.ignoreLayerState === true) {
      write('.gitignore', '.sdlc/\n');
      git('add', '.gitignore');
      git('commit', '-q', '-m', 'ignore layer state');
    } else if (options.withoutGit !== true) {
      // Commit the registry too, so the working tree starts clean.
      git('add', '-f', IDENTITY_REGISTRY_PATH);
      git('commit', '-q', '-m', 'registry');
    }
  } catch (error) {
    remove();
    throw new Error(`could not create a host project in ${root}`, { cause: error });
  }

  return {
    root,
    stateDir,
    environment: { CLAUDE_PROJECT_DIR: root, SAOR_STATE_DIR: stateDir },
    pathOf,
    write,
    read: (relativePath) => readFileSync(pathOf(relativePath), 'utf8'),
    git,
    writeRegistry,
    readAudit: () => readAuditDirectory(pathOf(AUDIT_DIRECTORY)),
    remove,
  };
}

function readAuditDirectory(auditDir: string): AuditEvent[] {
  let files: string[];
  try {
    files = readdirSync(auditDir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
  return files.flatMap((name) =>
    readFileSync(join(auditDir, name), 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as AuditEvent),
  );
}
