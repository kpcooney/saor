/**
 * agents/tests/host/project-layer.test.ts
 *
 * Tests for the description of the host layer in one project: that the
 * registry and the settings built from it are what the scope check and a host
 * need, and that the definition templates agree with it.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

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
  renderAgentDefinition,
  type ProjectLayerOptions,
} from '../../src/host/project-layer.js';

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'host-layer', 'agents');
const NOW = new Date('2026-12-14T12:00:00.000Z');

const OPTIONS: ProjectLayerOptions = {
  projectRoot: '/project',
  projectId: 'sample',
  lanes: { ...DEFAULT_LANES, source: ['src/**', 'lib/**'] },
  branches: DEFAULT_BRANCHES,
  scopeCheckProgram: "/opt/saor's/scope-check.js",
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
    expect(identity('architect').scope).toMatchObject({ files: ['docs/**'], tools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'] });
    expect(identity('coder').scope.files).toEqual(['src/**', 'lib/**']);
    expect(identity('tester').scope.files).toEqual(['tests/**']);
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
      '.saor/standards/process-standards/testing-requirements.md',
      '.saor/standards/coding-standards/code-clarity.md',
    ]);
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
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: '*', hooks: [{ type: 'command', command: `node '/opt/saor'\\''s/scope-check.js' pre-tool`, timeout: 30 }] },
    ]);
    expect(settings.hooks.PostToolUse[0]).toMatchObject({ matcher: 'Bash' });
    expect(settings.hooks.PostToolUseFailure[0]?.hooks[0]?.command).toMatch(/post-shell$/);
  });

  it('turns the sandbox on and denies reads of protected paths', () => {
    expect(settings.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
    expect(settings.permissions.deny).toContain('Read(./.sdlc/**)');
    expect(settings.permissions.deny).toContain('Read(./.env)');
  });

  it('keeps what a project already has when merged, and adds itself once', () => {
    const existing = {
      model: 'opus',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo own' }] }], Stop: ['kept'] },
      permissions: { allow: ['Bash(npm test)'], deny: ['Read(./secrets/**)'] },
      sandbox: { enabled: false, network: { allowedDomains: ['example.com'] }, filesystem: { denyWrite: ['/elsewhere'] } },
    };

    const once = mergeHostSettings(existing, settings);
    const twice = mergeHostSettings(once, settings);

    expect(twice).toEqual(once);
    expect(once).toMatchObject({
      model: 'opus',
      hooks: { Stop: ['kept'] },
      permissions: { allow: ['Bash(npm test)'] },
      sandbox: { enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: ['example.com'] } },
    });
    const merged = once as {
      hooks: { PreToolUse: unknown[] };
      permissions: { deny: string[] };
      sandbox: { filesystem: { denyWrite: string[] } };
    };
    expect(merged.hooks.PreToolUse).toHaveLength(2);
    expect(merged.permissions.deny[0]).toBe('Read(./secrets/**)');
    expect(merged.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(['/elsewhere', '/project/.sdlc']));
  });
});
