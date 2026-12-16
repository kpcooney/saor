/**
 * agents/src/host/token-usage.ts
 *
 * What agents used, as records of single model calls (issue #87, ADR-014,
 * ADR-015).
 *
 * A host reports each model call in its telemetry. ./telemetry-receiver.ts
 * turns those reports into {@link ModelCall} records, and this module keeps
 * them: one JSON line each, in a file per UTC day beside the audit events, at
 * `.sdlc/audit/usage/YYYY-MM-DD.jsonl`.
 *
 * A record names the run it belongs to, not the agent: telemetry carries the
 * host's id for a sub-agent's run, and nothing for the main session. Which
 * agent that run was is in the audit events, which carry the same id.
 * ./audit-report.ts joins the two.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { appendJsonLine, AUDIT_DIRECTORY, auditFileFor } from './jsonl-audit-logger.js';

/** Where model calls are recorded, relative to the project root. */
export const USAGE_DIRECTORY = `${AUDIT_DIRECTORY}/usage`;

/** Tokens, summed over some number of model calls. */
export interface TokenTotals {
  /** Input tokens that were neither read from nor written to the cache. */
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  /** The four above, added. */
  readonly total: number;
  /** How many model calls the totals cover. */
  readonly calls: number;
}

export const NO_TOKENS: TokenTotals = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0, calls: 0 };

/** One model call, as the host reported it. */
export interface ModelCall {
  /** The host's id for the report. The same call reported twice has the same one. */
  readonly id: string;
  readonly timestamp: string;
  readonly sessionId: string;
  /** The host's id for the sub-agent's run. Absent for the main session. */
  readonly hostAgentId?: string;
  readonly model?: string;
  /** The issue named by the branch checked out when the report arrived, e.g. `#87`. */
  readonly issueRef?: string;
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
}

/** Add one model call to a total. */
export function addModelCall(totals: TokenTotals, call: ModelCall): TokenTotals {
  return addTokens(totals, { ...call, total: 0, calls: 1 });
}

/** Add two totals. `total` is recomputed, not trusted. */
export function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  const input = a.input + b.input;
  const output = a.output + b.output;
  const cacheCreation = a.cacheCreation + b.cacheCreation;
  const cacheRead = a.cacheRead + b.cacheRead;
  return { input, output, cacheCreation, cacheRead, total: input + output + cacheCreation + cacheRead, calls: a.calls + b.calls };
}

/** Append one model call to a project's record. */
export function recordModelCall(projectRoot: string, call: ModelCall, now: Date): void {
  const directory = join(projectRoot, USAGE_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  appendJsonLine(auditFileFor(directory, now), JSON.stringify(call));
}

/** Every model call recorded in a project, each once. A line that is not a record is skipped. */
export function readModelCalls(projectRoot: string): ModelCall[] {
  const directory = join(projectRoot, USAGE_DIRECTORY);
  if (!existsSync(directory)) {
    return [];
  }
  const calls = new Map<string, ModelCall>();
  for (const name of readdirSync(directory).filter((each) => each.endsWith('.jsonl')).sort()) {
    for (const line of readFileSync(join(directory, name), 'utf8').split('\n')) {
      const call = parseModelCall(line);
      if (call !== undefined) {
        calls.set(call.id, call);
      }
    }
  }
  return [...calls.values()];
}

function parseModelCall(line: string): ModelCall | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const isRecord =
      typeof record['id'] === 'string' &&
      typeof record['sessionId'] === 'string' &&
      ['input', 'output', 'cacheCreation', 'cacheRead'].every((key) => typeof record[key] === 'number');
    return isRecord ? (value as ModelCall) : undefined;
  } catch {
    return undefined;
  }
}
