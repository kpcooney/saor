/**
 * agents/src/host/identity-registry.ts
 *
 * The identities of the agents that run on a host harness, read from one file
 * in the project.
 *
 * In the standalone application an identity was built for each launched run
 * and handed to that run's hooks in memory. On a host there is no launcher of
 * ours: the host starts the sub-agents, and a hook is a fresh process that is
 * told only the calling agent's name. So the scope of every agent is declared
 * up front in a registry file, and a hook looks the caller up by name.
 *
 * The registry lives under `.sdlc/`. What keeps an agent from widening its own
 * scope by editing it:
 *
 *   - **Through a file tool, it cannot.** `.sdlc/` is refused for reads and
 *     for writes whatever the agent's file scope says, a scope of `**`
 *     included (see ../sandbox/protected-paths.ts).
 *   - **Through the shell, it is detected, not prevented.** The post-shell
 *     check compares the registry with its text from before the command and
 *     reports a difference (./scope-check-runner.ts). Keeping the shell from
 *     writing to `.sdlc/` at all is the host sandbox's job (#85).
 *
 * An agent's delegation chain is derived, not declared: each entry names who
 * delegates to it, and the chain is followed back to the human. An entry that
 * names an unknown delegator, or a cycle, makes the whole registry invalid —
 * a chain that does not reach the human is not a chain of accountability.
 *
 * See docs/adr/014-host-harness-strategy.md for why Saor runs on a host, and
 * docs/architecture/host-layer-port-map.md for what this replaces.
 */

import { z } from 'zod/v4';

import type { AgentIdentity } from '../identity/types.js';

/** Where the registry is read from, relative to the project root. */
export const IDENTITY_REGISTRY_PATH = '.sdlc/identities.json';

/** How an identity id is formed from an agent's name. */
const AGENT_ID_PREFIX = 'agent:';

/**
 * How long a registry identity stays valid when its entry sets no `expiresAt`.
 * Registry identities are standing definitions, not per-run grants, so the
 * default is to stay valid for the life of the hook process that reads them.
 */
const STANDING_IDENTITY_TTL_MS = 24 * 60 * 60 * 1000;

const memoryNamespacesSchema = z.strictObject({
  read: z.array(z.string()),
  write: z.array(z.string()),
});

const scopeSchema = z.strictObject({
  issues: z.array(z.string()).default([]),
  files: z.array(z.string()),
  branches: z.array(z.string()),
  tools: z.array(z.string()),
  memoryNamespaces: memoryNamespacesSchema.default({ read: [], write: [] }),
});

const agentEntrySchema = z.strictObject({
  type: z.enum(['coordinator', 'specialist', 'reviewer']),
  role: z.string().min(1),
  delegatedBy: z.string().min(1),
  purpose: z.string().min(1),
  scope: scopeSchema,
  standards: z.array(z.string()).default([]),
  expiresAt: z.iso.datetime().optional(),
});

const registryFileSchema = z.strictObject({
  projectId: z.string().min(1),
  human: z.string().min(1),
  isBashSandboxed: z.boolean().default(false),
  agents: z.record(z.string().min(1), agentEntrySchema),
});

type AgentEntry = z.infer<typeof agentEntrySchema>;

/** The registry as loaded from disk and validated. */
export interface IdentityRegistry {
  /** Project id stamped onto audit events. */
  readonly projectId: string;
  /** The human at the root of every delegation chain, e.g. `human:local`. */
  readonly human: string;
  /**
   * Whether the host session runs shell commands inside its OS sandbox. This
   * is an attestation by whoever configured the project: a hook cannot observe
   * the host's sandbox, so it is told. The shell is denied unless this is
   * `true` (ADR-010).
   */
  readonly isBashSandboxed: boolean;
  /** Names of the agents the registry defines. */
  readonly agentNames: readonly string[];
  /**
   * The identity of the agent with this name, or `undefined` when the registry
   * does not define one. `now` sets `createdAt` and, for an entry without its
   * own `expiresAt`, the expiry.
   */
  identityOf(agentName: string, now: Date): AgentIdentity | undefined;
}

/** Thrown when a registry file is not valid. The message says what is wrong. */
export class InvalidIdentityRegistryError extends Error {
  constructor(message: string) {
    super(`identity registry is not valid: ${message}`);
    this.name = 'InvalidIdentityRegistryError';
  }
}

/**
 * Parse and validate the text of a registry file.
 *
 * Unknown fields are rejected, not ignored: a misspelled `files` would
 * otherwise read as "no file scope declared" and silently change what an agent
 * may do.
 */
export function parseIdentityRegistry(text: string): IdentityRegistry {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new InvalidIdentityRegistryError(
      `not JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const parsed = registryFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new InvalidIdentityRegistryError(z.prettifyError(parsed.error));
  }
  const file = parsed.data;

  const chains = new Map<string, readonly string[]>();
  for (const name of Object.keys(file.agents)) {
    chains.set(name, delegationChainOf(name, file.agents, file.human));
  }

  return {
    projectId: file.projectId,
    human: file.human,
    isBashSandboxed: file.isBashSandboxed,
    agentNames: Object.keys(file.agents),
    identityOf(agentName: string, now: Date): AgentIdentity | undefined {
      // `Object.hasOwn`, not a plain lookup: a caller named `constructor` or
      // `toString` must not resolve to something inherited from Object.
      if (!Object.hasOwn(file.agents, agentName)) {
        return undefined;
      }
      const entry = file.agents[agentName];
      const chain = chains.get(agentName);
      if (entry === undefined || chain === undefined) {
        return undefined;
      }
      return identityFromEntry(agentName, entry, chain, file.human, now);
    },
  };
}

function agentId(agentName: string): string {
  return `${AGENT_ID_PREFIX}${agentName}`;
}

/**
 * Follow `delegatedBy` from an agent back to the human. Returns the chain
 * human-first, ending with the agent's own id.
 */
function delegationChainOf(
  agentName: string,
  agents: Readonly<Record<string, AgentEntry>>,
  human: string,
): readonly string[] {
  const chain: string[] = [];
  const visited = new Set<string>();
  let current = agentName;

  for (;;) {
    if (visited.has(current)) {
      throw new InvalidIdentityRegistryError(
        `the delegation chain of "${agentName}" loops back to "${current}"`,
      );
    }
    visited.add(current);
    chain.unshift(agentId(current));

    const entry = Object.hasOwn(agents, current) ? agents[current] : undefined;
    if (entry === undefined) {
      throw new InvalidIdentityRegistryError(
        `"${current}" is named as a delegator of "${agentName}" but is not defined`,
      );
    }
    if (entry.delegatedBy === human) {
      chain.unshift(human);
      return chain;
    }
    current = entry.delegatedBy;
  }
}

function identityFromEntry(
  agentName: string,
  entry: AgentEntry,
  delegationChain: readonly string[],
  human: string,
  now: Date,
): AgentIdentity {
  const expiresAt =
    entry.expiresAt ?? new Date(now.getTime() + STANDING_IDENTITY_TTL_MS).toISOString();
  return {
    id: agentId(agentName),
    type: entry.type,
    role: entry.role,
    delegatedBy: entry.delegatedBy === human ? human : agentId(entry.delegatedBy),
    delegationChain,
    purpose: entry.purpose,
    scope: {
      issues: entry.scope.issues,
      files: entry.scope.files,
      branches: entry.scope.branches,
      tools: entry.scope.tools,
      memoryNamespaces: entry.scope.memoryNamespaces,
    },
    standards: entry.standards,
    createdAt: now.toISOString(),
    expiresAt,
  };
}
