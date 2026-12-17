/**
 * agents/tests/host/project-layer.test.ts
 *
 * Tests for the description of the host layer in one project: that the
 * registry and the settings built from it are what the scope check and a host
 * need, and that the definition templates agree with it.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { REPLY_STATUSES } from '../../src/host/handoff.js';
import { parseIdentityRegistry } from '../../src/host/identity-registry.js';
import {
  buildHostRegistry,
  buildHostSettings,
  DEFAULT_BRANCHES,
  DEFAULT_LANES,
  definitionNameOf,
  definitionToolsOf,
  HOST_AGENTS,
  mergeHostSettings,
  readDenyRules,
  renderAgentDefinition,
  type ProjectLayerOptions,
} from '../../src/host/project-layer.js';
import { hostSandboxSettings, macBuildAccess } from '../../src/host/sandbox-settings.js';

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'host-layer', 'agents');
const NOW = new Date('2026-12-14T12:00:00.000Z');

const OPTIONS: ProjectLayerOptions = {
  projectRoot: '/project',
  projectId: 'sample',
  lanes: { ...DEFAULT_LANES, source: ['src/**', 'lib/**'] },
  branches: DEFAULT_BRANCHES,
  scopeCheckProgram: "/opt/saor's/scope-check.js",
  auditHookProgram: '/opt/saor/audit-hook.js',
};

const template = (name: string): string => readFileSync(join(TEMPLATES, `${name}.md`), 'utf8');

describe('host registry', () => {
  const registry = parseIdentityRegistry(JSON.stringify(buildHostRegistry(OPTIONS)));
  const identity = (name: string) => {
    const found = registry.identityOf(name, NOW);
    if (found === undefined) {
      throw new Error(`no identity for ${name}`);
    }
    return found;
  };

  it('is one the scope check accepts, and defines the four agents', () => {
    expect(registry.agentNames).toEqual(['coordinator', 'architect', 'coder', 'tester']);
    expect(registry.projectId).toBe('sample');
    expect(registry.isBashSandboxed).toBe(true);
  });

  it('gives the coordinator no file scope, no edit tool and no shell', () => {
    const coordinator = identity('coordinator');

    expect(coordinator.scope.files).toEqual([]);
    expect(coordinator.scope.tools).toEqual(['Read', 'Grep', 'Glob', 'Agent', 'Task']);
  });

  it('gives each specialist its own lane, and the shell to the coder and tester only', () => {
    expect(identity('architect').scope).toMatchObject({ files: ['docs/**', '.staging/**'], tools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'] });
    expect(identity('coder').scope.files).toEqual(['src/**', 'lib/**', '.staging/**']);
    expect(identity('tester').scope.files).toEqual(['tests/**', '.staging/**']);
    expect(identity('coder').scope.tools).toContain('Bash');
    expect(identity('tester').scope.tools).toContain('Bash');
  });

  it('chains every specialist back to the human through the coordinator', () => {
    expect(identity('coordinator').delegationChain).toEqual(['human:local', 'agent:coordinator']);
    for (const name of ['architect', 'coder', 'tester']) {
      expect(identity(name).delegationChain).toEqual(['human:local', 'agent:coordinator', `agent:${name}`]);
    }
  });

  it('lists each agent standards by the path they are installed at', () => {
    expect(identity('tester').standards).toEqual([
      '.saor/standards/process-standards/handoff-format.md',
      '.saor/standards/process-standards/testing-requirements.md',
      '.saor/standards/coding-standards/code-clarity.md',
    ]);
  });
});

describe('read-deny rules', () => {
  it('refuse the files in .sdlc/ on macOS and not a listing of it, so a tool can walk the project', () => {
    const rules = readDenyRules('darwin');

    expect(rules).toContain('Read(./.sdlc/**/*.*)');
    expect(rules).not.toContain('Read(./.sdlc)');
    expect(rules).not.toContain('Read(./.sdlc/**)');
    expect(rules).toContain('Read(./.env)');
  });

  it('refuse .sdlc/ whole on a system where the narrower rule has not been tried', () => {
    expect(readDenyRules('linux')).toEqual(expect.arrayContaining(['Read(./.sdlc)', 'Read(./.sdlc/**)']));
  });

  it.each([
    ['replace', 'darwin', false],
    ['keep', 'linux', true],
  ] as const)('%s the rules of an earlier install on %s', (_verb, platform, isKept) => {
    const layer = { ...buildHostSettings(OPTIONS), permissions: { deny: readDenyRules(platform) } };
    const merged = mergeHostSettings({ permissions: { deny: ['Read(./secrets/**)', 'Read(./.sdlc)', 'Read(./.sdlc/**)'] } }, layer);
    const { deny } = merged['permissions'] as { deny: string[] };

    expect(deny).toContain('Read(./secrets/**)');
    expect(deny.includes('Read(./.sdlc)')).toBe(isKept);
    expect(deny.includes('Read(./.sdlc/**)')).toBe(isKept);
  });
});

describe('agent definition templates', () => {
  it('has exactly one template per agent, named for it', () => {
    expect(readdirSync(TEMPLATES).sort()).toEqual(HOST_AGENTS.map((agent) => `${agent.name}.md`).sort());
    for (const agent of HOST_AGENTS) {
      expect(definitionNameOf(template(agent.name))).toBe(agent.name);
    }
  });

  it.each(HOST_AGENTS.map((agent) => [agent.name, agent] as const))(
    'gives %s the tools its description says, and no tool the scope check would refuse',
    (_name, agent) => {
      const tools = definitionToolsOf(template(agent.name));

      expect(tools).toEqual([...agent.definitionTools]);
      for (const tool of tools) {
        expect(agent.scopeTools).toContain(tool.replace(/\(.*\)$/, ''));
      }
    },
  );

  it('lets the coordinator call the three specialists and nothing else', () => {
    expect(definitionToolsOf(template('coordinator'))[0]).toBe('Agent(architect, coder, tester)');
  });

  it.each(HOST_AGENTS.map((agent) => agent.name))('fills in every placeholder of %s for a project', (name) => {
    const rendered = renderAgentDefinition(template(name), OPTIONS);

    expect(rendered).not.toMatch(/\{\{|\}\}/);
  });

  it('names each specialist lane in its own definition', () => {
    expect(renderAgentDefinition(template('coder'), OPTIONS)).toContain('`src/**`, `lib/**`');
    expect(renderAgentDefinition(template('tester'), OPTIONS)).toContain('`tests/**`');
    expect(renderAgentDefinition(template('architect'), OPTIONS)).toContain('`docs/**`');
  });

  it.each(HOST_AGENTS.map((agent) => [agent.name, agent] as const))(
    'points %s at each of its standards',
    (_name, agent) => {
      const rendered = renderAgentDefinition(template(agent.name), OPTIONS);

      for (const standard of agent.standards) {
        expect(rendered).toContain(`.saor/standards/${standard}`);
      }
    },
  );

  it.each(['architect', 'coder', 'tester'])('tells %s to return pointers and to stop when refused', (name) => {
    const definition = template(name);

    expect(definition).toContain('A status and pointers, not a prose account');
    expect(definition).toContain('Do not attempt it another way');
  });

  it.each(['architect', 'coder', 'tester'])('gives %s the reply format of the handoff standard, and no other', (name) => {
    const definition = template(name);
    const returns = definition.slice(definition.indexOf('## What you return'), definition.indexOf('## If a tool call is refused'));

    for (const heading of ['`## Status`', '`## Pointers`', '`## Open`']) {
      expect(returns).toContain(heading);
    }
    // The labels the definitions used before the standard existed.
    expect(returns).not.toMatch(/\*\*(Status|Wrote|Changed|Decisions|Objection|Failures|Not done|Not covered|Open questions)\*\*/);
  });

  it.each([
    ['architect', ['done', 'blocked']],
    ['coder', ['done', 'objection', 'blocked']],
    ['tester', ['passing', 'failing', 'blocked']],
  ] as const)('offers %s only statuses the handoff reader knows', (name, statuses) => {
    const line = template(name).split('\n').find((each) => each.startsWith('- `## Status`')) ?? '';

    expect([...line.matchAll(/`([a-z]+)`/g)].map((match) => match[1])).toEqual([...statuses]);
    for (const status of statuses) {
      expect(REPLY_STATUSES).toContain(status);
    }
  });

  it('has the coder check the design first and return an objection instead of working around it', () => {
    const coder = template('coder');

    expect(coder.indexOf('First, check the design')).toBeLessThan(coder.indexOf('Then implement'));
    expect(coder).toContain('do not implement it and do not work around it');
  });

  it('refuses a placeholder it does not know', () => {
    expect(() => renderAgentDefinition('lane: {{unknownLane}}', OPTIONS)).toThrow(/unknown placeholder/);
  });
});

describe('host settings', () => {
  const settings = buildHostSettings(OPTIONS);

  it('runs the scope check before every tool call and after every shell command', () => {
    const program = `node '/opt/saor'\\''s/scope-check.js'`;
    const postShell = [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${program} post-shell`, timeout: 30 }] }];

    expect(settings.hooks.PreToolUse[0]).toMatchObject({ matcher: '*' });
    expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command.startsWith(`${program} pre-tool || `)).toBe(true);
    expect(settings.hooks.PostToolUse[0]).toEqual(postShell[0]);
    expect(settings.hooks.PostToolUseFailure[0]).toEqual(postShell[0]);
  });

  it('runs the audit hook around every tool call and when an agent stops', () => {
    const audit = (mode: string, matcher: string) => ({
      matcher,
      hooks: [{ type: 'command', command: `node '/opt/saor/audit-hook.js' ${mode}`, timeout: 30 }],
    });

    expect(settings.hooks.PreToolUse).toEqual([settings.hooks.PreToolUse[0], audit('tool-invoked', '*')]);
    expect(settings.hooks.PostToolUse).toEqual([settings.hooks.PostToolUse[0], audit('tool-completed', '*')]);
    expect(settings.hooks.PostToolUseFailure).toEqual([settings.hooks.PostToolUseFailure[0], audit('tool-completed', '*')]);
    expect(settings.hooks.SubagentStop).toEqual([audit('agent-stopped', '')]);
    expect(settings.hooks.Stop).toEqual([audit('agent-stopped', '')]);
  });

  describe('the pre-tool hook command, run by a shell', () => {
    const run = (programSource: string | undefined) => {
      const directory = mkdtempSync(join(tmpdir(), 'saor-hook-command-'));
      const programPath = join(directory, 'scope-check.js');
      if (programSource !== undefined) {
        writeFileSync(programPath, programSource);
      }
      const command = buildHostSettings({ ...OPTIONS, scopeCheckProgram: programPath }).hooks.PreToolUse[0]?.hooks[0]?.command ?? '';
      const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
      rmSync(directory, { recursive: true, force: true });
      return result;
    };

    it('blocks the call when the scope-check program is not there', () => {
      const result = run(undefined);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('could not run');
    });

    it('blocks the call when the program dies before deciding', () => {
      expect(run('process.exit(1);').status).toBe(2);
    });

    it('passes the answer through untouched when the program ran', () => {
      const result = run(`process.stdout.write('{"deny":true}');`);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe('{"deny":true}');
    });
  });

  it('turns the sandbox on and denies reads of protected paths', () => {
    expect(settings.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
    expect(settings.permissions.deny).toEqual(readDenyRules());
    expect(settings.permissions.deny).toContain('Read(./.env)');
  });

  it('keeps what a project already has when merged, and adds itself once', () => {
    const existing = {
      model: 'opus',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo own' }] }], Notification: ['kept'] },
      permissions: { allow: ['Bash(npm test)'], deny: ['Read(./secrets/**)'] },
      sandbox: { enabled: false, network: { allowedDomains: ['example.com'] }, filesystem: { denyWrite: ['/elsewhere'] } },
    };

    const once = mergeHostSettings(existing, settings);
    const twice = mergeHostSettings(once, settings);

    expect(twice).toEqual(once);
    expect(once).toMatchObject({
      model: 'opus',
      hooks: { Notification: ['kept'] },
      permissions: { allow: ['Bash(npm test)'] },
      sandbox: { enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: ['example.com'] } },
    });
    const merged = once as {
      hooks: { PreToolUse: unknown[] };
      permissions: { deny: string[] };
      sandbox: { filesystem: { denyWrite: string[] } };
    };
    expect(merged.hooks.PreToolUse).toHaveLength(3);
    expect(merged.permissions.deny[0]).toBe('Read(./secrets/**)');
    expect(merged.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(['/elsewhere', '/project/.sdlc']));
  });

  it('adds what build tools need to what the project opens, and keeps a refusal of local ports', () => {
    const layer = { ...settings, sandbox: hostSandboxSettings('/project', macBuildAccess(501, '/temp')) };
    const existing = {
      sandbox: {
        filesystem: { allowWrite: ['/cache'] },
        network: { allowedDomains: ['example.com'], allowLocalBinding: false, allowUnixSockets: ['/own.sock'] },
      },
    };
    const once = mergeHostSettings(existing, layer);

    expect(mergeHostSettings(once, layer)).toEqual(once);
    expect(once).toMatchObject({
      sandbox: {
        filesystem: { allowWrite: ['/cache', '/temp', '/private/tmp/tsx-501'] },
        network: {
          allowedDomains: ['example.com'],
          allowLocalBinding: false,
          allowUnixSockets: ['/own.sock', '/private/tmp/claude-501', '/private/tmp/tsx-501'],
          allowMachLookup: ['com.apple.FSEvents'],
        },
      },
    });
    expect(mergeHostSettings({}, layer)).toMatchObject({ sandbox: { network: { allowLocalBinding: true } } });
  });
});
