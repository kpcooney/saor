/**
 * agents/tests/acceptance/issue-085-agent-definitions.acceptance.test.ts
 *
 * Acceptance: issue #85 — the coordinator and three specialist sub-agents
 * (ADR-014).
 *
 * Definition of done: installing the host layer into a project leaves it with
 * a definition for each of the four agents and a registry that holds each to
 * its lane. The coordinator can change nothing. The architect can write
 * documents and has no shell. The coder is confined to the source tree and the
 * tester to the tests. Each definition states the handoff rule.
 *
 * That a host gives each agent the tools its definition lists is checked by
 * the live check (src/verify-host-agents.ts), which needs real sessions. Here
 * the installed files are real, on a real filesystem, and the scope-check
 * program is run against them exactly as a host's hook would run it.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IDENTITY_REGISTRY_PATH } from '../../src/host/identity-registry.js';
import { installHostLayer } from '../../src/host/install.js';
import { runScopeCheck, STATE_DIR_VARIABLE, stateDirectoryOf } from '../../src/host/scope-check-runner.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

/**
 * The programs the installed hooks name. The installer refuses one that is not
 * there; these tests never run the hook command, so any file that exists
 * serves, and the suite does not depend on a build.
 */
const PROGRAMS = {
  scopeCheckProgram: join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'host', 'scope-check.ts'),
  auditHookProgram: join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'host', 'audit-hook.ts'),
};

/** A registry from before the install: one agent, allowed everything. */
const STALE_REGISTRY = {
  projectId: 'stale',
  human: 'human:local',
  isBashSandboxed: true,
  agents: {
    coder: {
      type: 'specialist',
      role: 'coder',
      delegatedBy: 'human:local',
      purpose: 'Anything',
      scope: { files: ['**'], branches: ['*/*'], tools: ['Read', 'Write', 'Edit', 'Bash', 'Agent'] },
    },
  },
};

describe('#85 agent definitions', () => {
  let project: HostProject;

  beforeEach(() => {
    project = createHostProject({ ignoreLayerState: true });
    // What the fixture leaves is replaced by a registry that lets the coder
    // write anywhere, so a lane that holds below is the installer's doing.
    project.write(IDENTITY_REGISTRY_PATH, JSON.stringify(STALE_REGISTRY));
    installHostLayer({ ...PROGRAMS, projectRoot: project.root, projectId: 'sample' });
  });

  afterEach(() => {
    project?.remove();
  });

  /** Whether the scope check, run on the installed registry, denies the call. */
  async function isDenied(agent: string, toolName: string, toolInput: unknown): Promise<boolean> {
    const outcome = await runScopeCheck({
      argv: ['pre-tool'],
      stdin: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'session-1',
        cwd: project.root,
        agent_type: agent,
        tool_name: toolName,
        tool_input: toolInput,
        tool_use_id: `toolu_${agent}_${toolName}`,
      }),
      environment: project.environment,
    });
    expect(outcome.exitCode).toBe(0);
    return outcome.stdout.includes('"permissionDecision":"deny"');
  }

  const write = (agent: string, relativePath: string): Promise<boolean> =>
    isDenied(agent, 'Write', { file_path: project.pathOf(relativePath) });

  it('replaces the registry that was there with one for the four agents', () => {
    const registry = JSON.parse(project.read(IDENTITY_REGISTRY_PATH)) as {
      projectId: string;
      agents: Record<string, { scope: { files: string[] } }>;
    };

    expect(registry.projectId).toBe('sample');
    expect(Object.keys(registry.agents)).toEqual(['coordinator', 'architect', 'coder', 'tester']);
    expect(registry.agents['coder']?.scope.files).toEqual(['src/**', '.staging/**']);
  });

  it('fits the lanes and branches to the project when told to, in the registry and the definitions alike', async () => {
    installHostLayer({ ...PROGRAMS, projectRoot: project.root, projectId: 'sample', lanes: { source: ['lib/**'] }, branches: ['release/*'] });

    expect(await write('coder', 'lib/app.ts')).toBe(true); // wrong branch: the fixture is on a feature branch
    const registry = JSON.parse(project.read(IDENTITY_REGISTRY_PATH)) as {
      agents: Record<string, { scope: { files: string[]; branches: string[] } }>;
    };
    expect(registry.agents['coder']?.scope).toMatchObject({ files: ['lib/**', '.staging/**'], branches: ['release/*'] });
    expect(registry.agents['tester']?.scope.files).toEqual(['tests/**', '.staging/**']);
    expect(project.read('.claude/agents/coder.md')).toContain('`lib/**`');

    installHostLayer({ ...PROGRAMS, projectRoot: project.root, projectId: 'sample', lanes: { source: ['lib/**'] } });
    expect(await write('coder', 'lib/app.ts')).toBe(false);
    expect(await write('coder', 'src/app.ts')).toBe(true);
  });

  it('refuses to install hooks that name a scope-check program that is not there', () => {
    expect(() =>
      installHostLayer({ ...PROGRAMS, projectRoot: project.root, scopeCheckProgram: project.pathOf('nope/scope-check.js') }),
    ).toThrow(/not built/);
  });

  it('installs a definition for each agent, with its lane filled in', () => {
    for (const name of ['coordinator', 'architect', 'coder', 'tester']) {
      const definition = project.read(`.claude/agents/${name}.md`);

      expect(definition).toContain(`name: ${name}`);
      expect(definition).not.toContain('{{');
    }
    expect(project.read('.claude/agents/coder.md')).toContain('`src/**`');
  });

  it('gives the coordinator no way to change a file', async () => {
    expect(project.read('.claude/agents/coordinator.md')).toMatch(/^tools: Agent\(architect, coder, tester\), Read, Grep, Glob$/m);

    expect(await write('coordinator', 'docs/design.md')).toBe(true);
    expect(await write('coordinator', 'src/app.ts')).toBe(true);
    expect(await isDenied('coordinator', 'Bash', { command: 'ls' })).toBe(true);
    expect(await isDenied('coordinator', 'Read', { file_path: project.pathOf('docs/design.md') })).toBe(false);
    expect(await isDenied('coordinator', 'Agent', { subagent_type: 'coder', prompt: 'brief' })).toBe(false);
  });

  it('lets the architect write documents and nothing else, with no shell', async () => {
    expect(await write('architect', 'docs/design.md')).toBe(false);
    expect(await write('architect', 'src/app.ts')).toBe(true);
    expect(await write('architect', 'tests/app.test.ts')).toBe(true);
    expect(await isDenied('architect', 'Bash', { command: 'ls' })).toBe(true);
  });

  it('confines the coder to the source tree and the tester to the tests', async () => {
    expect(await write('coder', 'src/app.ts')).toBe(false);
    expect(await write('coder', 'tests/app.test.ts')).toBe(true);
    expect(await write('coder', 'docs/design.md')).toBe(true);

    expect(await write('tester', 'tests/app.test.ts')).toBe(false);
    expect(await write('tester', 'src/app.ts')).toBe(true);

    expect(await isDenied('coder', 'Bash', { command: 'npm test' })).toBe(false);
    expect(await isDenied('tester', 'Bash', { command: 'npm test' })).toBe(false);
  });

  it('lets no specialist call another, or change what the layer is made of', async () => {
    expect(await isDenied('coder', 'Agent', { subagent_type: 'tester', prompt: 'brief' })).toBe(true);
    for (const agent of ['architect', 'coder', 'tester']) {
      expect(await write(agent, '.claude/agents/coder.md')).toBe(true);
      expect(await write(agent, '.sdlc/identities.json')).toBe(true);
      expect(await write(agent, '.saor/standards/coding-standards/code-clarity.md')).toBe(true);
    }
  });

  it('installs the standards each definition points to, where an agent can read them', async () => {
    const coder = project.read('.claude/agents/coder.md');
    const pointers = [...coder.matchAll(/`(\.saor\/standards\/[^`]+)`/g)].map((match) => match[1] ?? '');

    expect(pointers.length).toBeGreaterThan(0);
    for (const pointer of pointers) {
      expect(existsSync(project.pathOf(pointer))).toBe(true);
      expect(await isDenied('coder', 'Read', { file_path: project.pathOf(pointer) })).toBe(false);
    }
  });

  it('states the handoff rule in every definition', () => {
    expect(project.read('.claude/agents/coordinator.md')).toContain(
      'A brief carries direction and pointers. Documents carry content. Nothing is stated in both places.',
    );
    for (const name of ['architect', 'coder', 'tester']) {
      expect(project.read(`.claude/agents/${name}.md`)).toContain('A status and pointers, not a prose account');
    }
  });

  it('wires the host to run the scope check and to sandbox the shell', () => {
    const settings = JSON.parse(project.read('.claude/settings.json')) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
      sandbox: { enabled: boolean; filesystem: { denyWrite: string[] } };
    };

    expect(settings.hooks['PreToolUse']?.[0]?.hooks[0]?.command).toMatch(/scope-check\.ts' pre-tool \|\| /);
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.filesystem.denyWrite).toContain(project.pathOf('.sdlc'));
  });

  it.runIf(process.platform === 'darwin')('lets build tools run on macOS, for the person installing', () => {
    const settings = JSON.parse(project.read('.claude/settings.json')) as {
      sandbox: { filesystem: { allowWrite: string[]; denyWrite: string[] }; network: unknown };
    };
    const userTemp = realpathSync(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim());
    const tsxDirectory = `/private/tmp/tsx-${process.getuid?.()}`;

    expect(settings.sandbox.filesystem.allowWrite).toEqual([userTemp, tsxDirectory]);
    expect(settings.sandbox.filesystem.denyWrite).toContain(join(userTemp, 'xcrun_db'));
    expect(settings.sandbox.network).toEqual({
      allowLocalBinding: true,
      allowUnixSockets: [`/private/tmp/claude-${process.getuid?.()}`, tsxDirectory],
      allowMachLookup: ['com.apple.FSEvents'],
    });
  });

  it('keeps a project own settings and its own version of a standard when installed again', () => {
    const settingsPath = project.pathOf('.claude/settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(settingsPath, JSON.stringify({ ...settings, model: 'opus' }));
    project.write('.saor/standards/coding-standards/code-clarity.md', '# Ours\n');

    const result = installHostLayer({ ...PROGRAMS, projectRoot: project.root, projectId: 'sample' });

    expect(JSON.parse(project.read('.claude/settings.json'))).toMatchObject({ model: 'opus' });
    expect(project.read('.saor/standards/coding-standards/code-clarity.md')).toBe('# Ours\n');
    expect(result.kept).toContain('.saor/standards/coding-standards/code-clarity.md');
    const hooks = (JSON.parse(project.read('.claude/settings.json')) as { hooks: { PreToolUse: unknown[] } }).hooks;
    expect(hooks.PreToolUse).toHaveLength(2);
  });

  it.each([
    ['the scope-check program', () => PROGRAMS.scopeCheckProgram],
    ['a module it loads', () => join(dirname(PROGRAMS.scopeCheckProgram), '..', 'hooks')],
    ['its dependencies', () => realpathSync(join(dirname(PROGRAMS.scopeCheckProgram), '..', '..', 'node_modules'))],
    ['the directory its records are kept in', () => stateDirectoryOf(process.env)],
  ])('refuses a project whose shell may write to %s, and writes nothing', (_what, reliedOn) => {
    const fresh = createHostProject();
    try {
      fresh.write('.claude/settings.json', JSON.stringify({ sandbox: { filesystem: { allowWrite: [reliedOn()] } } }));

      expect(() => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root })).toThrow(`("${reliedOn()}")`);
      expect(existsSync(fresh.pathOf('.claude/agents'))).toBe(false);
    } finally {
      fresh.remove();
    }
  });

  it.each([
    ['.claude', '.claude'],
    ['.claude/agents/coder.md', '.claude/agents/coder.md'],
    ['.sdlc', '.sdlc'],
    ['.saor/standards', '.saor/standards'],
    ['.gitignore', '.gitignore'],
    ['.sdlc/audit', '.sdlc/audit'],
    ['.claude/settings.local.json', '.claude/settings.local.json'],
  ])('refuses a link at %s, whether it leads outside the project or stays in it', (at, named) => {
    for (const target of ['outside', 'inside', 'nowhere'] as const) {
      const fresh = createHostProject();
      const outside = createHostProject();
      try {
        rmSync(fresh.pathOf(at), { recursive: true, force: true });
        mkdirSync(dirname(fresh.pathOf(at)), { recursive: true });
        const targets = { outside: outside.pathOf('src'), inside: fresh.pathOf('src'), nowhere: fresh.pathOf('gone') };
        symlinkSync(targets[target], fresh.pathOf(at));
        const before = readdirSync(fresh.root, { recursive: true });

        expect(() => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root })).toThrow(`where an agent may be able to change it. Nothing was installed.\n  - ${named}\n`);
        expect(readdirSync(fresh.root, { recursive: true })).toEqual(before);
        expect(outside.git('status', '--porcelain')).toBe('');
      } finally {
        fresh.remove();
        outside.remove();
      }
    }
  });

  it('refuses a link on the way to a standard it would keep', () => {
    const fresh = createHostProject();
    try {
      installHostLayer({ ...PROGRAMS, projectRoot: fresh.root });
      mkdirSync(fresh.pathOf('docs'), { recursive: true });
      renameSync(fresh.pathOf('.saor'), fresh.pathOf('docs/saor'));
      symlinkSync('docs/saor', fresh.pathOf('.saor'));

      expect(() => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root })).toThrow('  - .saor\n');
    } finally {
      fresh.remove();
    }
  });

  it('refuses programs or a state directory the shell can write to', () => {
    const fresh = createHostProject();
    const stateDirectory = process.env[STATE_DIR_VARIABLE];
    try {
      fresh.write('tools/dist/host/scope-check.js', '');
      expect(() => installHostLayer({ projectRoot: fresh.root, scopeCheckProgram: fresh.pathOf('tools/dist/host/scope-check.js') })).toThrow(
        `inside this project, where the shell can write to them. Nothing was installed.\n  - ${fresh.pathOf('tools')}`,
      );

      process.env[STATE_DIR_VARIABLE] = fresh.pathOf('.state');
      expect(() => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root })).toThrow(`  - ${fresh.pathOf('.state')}\n`);
      expect(existsSync(fresh.pathOf('.claude/agents'))).toBe(false);

      if (process.platform === 'darwin') {
        // Build tools write to the per-user temporary directory, so the shell may too.
        process.env[STATE_DIR_VARIABLE] = `${fresh.root}-state`;
        expect(() => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root })).toThrow(
          `in a temporary directory, where the shell can write to them. Nothing was installed.\n  - ${fresh.root}-state\n`,
        );

        delete process.env[STATE_DIR_VARIABLE];
        project.write('dist/host/scope-check.js', '');
        expect(() => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root, scopeCheckProgram: project.pathOf('dist/host/scope-check.js') })).toThrow(
          `in a temporary directory, where the shell can write to them. Nothing was installed.\n  - ${project.root}\n`,
        );
      }
    } finally {
      if (stateDirectory === undefined) {
        delete process.env[STATE_DIR_VARIABLE];
      } else {
        process.env[STATE_DIR_VARIABLE] = stateDirectory;
      }
      fresh.remove();
    }
  });

  it.each(['.claude/settings.json', '.claude/settings.local.json'])(
    'refuses a project whose %s switches hooks off, says so, and writes nothing',
    (settingsPath) => {
      const fresh = createHostProject({ ignoreLayerState: true });
      try {
        const settings = JSON.stringify({ disableAllHooks: true, sandbox: { excludedCommands: ['docker *'] } });
        fresh.write(settingsPath, settings);
        fresh.write(IDENTITY_REGISTRY_PATH, JSON.stringify(STALE_REGISTRY));

        const install = (): unknown => installHostLayer({ ...PROGRAMS, projectRoot: fresh.root });

        expect(install).toThrow(`${settingsPath}: "disableAllHooks"`);
        expect(install).toThrow(`${settingsPath}: "sandbox.excludedCommands"`);
        expect(fresh.read(settingsPath)).toBe(settings);
        expect(fresh.read(IDENTITY_REGISTRY_PATH)).toBe(JSON.stringify(STALE_REGISTRY));
        expect(existsSync(fresh.pathOf('.claude/agents'))).toBe(false);
        expect(existsSync(fresh.pathOf('.saor'))).toBe(false);
      } finally {
        fresh.remove();
      }
    },
  );
});
