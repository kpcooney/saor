/**
 * agents/src/host/token-usage.ts
 *
 * Token totals for one agent, read from the transcript the host keeps of it
 * (issue #87, ADR-014).
 *
 * A host does not hand a hook an agent's token total (port map, decision 2).
 * It does keep a transcript: one JSON object per line, and on each line that
 * holds a model reply, the usage the model reported for that reply. The main
 * session has one transcript, whose path every hook is given. Each sub-agent
 * has its own, beside it:
 *
 *     <dir>/<session-id>.jsonl                          the main session
 *     <dir>/<session-id>/subagents/agent-<agent-id>.jsonl   one sub-agent
 *
 * **This layout is observed, not documented.** It was read off host version
 * 2.1.159 on 2026-12-14. A host that changes it makes the totals come back
 * empty, which the audit hook records as "no transcript" and does not guess
 * around.
 *
 * One reply can span several lines of a transcript, one per block of content,
 * each repeating the reply's id and its usage. Replies are therefore counted
 * once per id, taking the last usage seen for it.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** What one agent used, summed over the replies in its transcript. */
export interface TokenTotals {
  /** Input tokens that were neither read from nor written to the cache. */
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  /** The four above, added. */
  readonly total: number;
  /** How many model replies the totals cover. */
  readonly replies: number;
}

export const NO_TOKENS: TokenTotals = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0, replies: 0 };

/** A sub-agent a host kept a transcript of in one session. */
export interface SubAgentRun {
  /** The host's id for the run. */
  readonly agentId: string;
  /** The agent's name, from the note the host keeps beside the transcript. */
  readonly agentType: string;
  readonly transcriptPath: string;
}

/**
 * The sub-agents a session ran, read from the directory their transcripts are
 * kept in. Beside each `agent-<id>.jsonl` the host keeps `agent-<id>.meta.json`
 * naming the agent; a transcript without one is left out, since there is no
 * telling whose it is. Observed layout, like the rest of this module.
 */
export function listSubAgentRuns(mainTranscriptPath: string, sessionId: string): SubAgentRun[] {
  const directory = join(dirname(mainTranscriptPath), sessionId, 'subagents');
  let names: string[];
  try {
    names = readdirSync(directory).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const agentId = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
    if (agentId === undefined) {
      return [];
    }
    try {
      const meta: unknown = JSON.parse(readFileSync(join(directory, `agent-${agentId}.meta.json`), 'utf8'));
      const agentType = typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>)['agentType'] : undefined;
      return typeof agentType === 'string' ? [{ agentId, agentType, transcriptPath: join(directory, name) }] : [];
    } catch {
      return [];
    }
  });
}

/** Where a host keeps a sub-agent's transcript, given the main session's. */
export function subAgentTranscriptPath(mainTranscriptPath: string, sessionId: string, agentId: string): string {
  return join(dirname(mainTranscriptPath), sessionId, 'subagents', `agent-${agentId}.jsonl`);
}

/**
 * Sum the usage in a transcript. Lines that are not JSON, or hold no usage,
 * are skipped: a transcript is written by the host while it is read here, so
 * its last line may be half-written.
 */
export function sumTranscriptUsage(transcript: string): TokenTotals {
  const usageByReply = new Map<string, Record<string, unknown>>();
  let anonymous = 0;

  for (const line of transcript.split('\n')) {
    const message = messageOf(line);
    const usage = message?.['usage'];
    if (message === undefined || typeof usage !== 'object' || usage === null) {
      continue;
    }
    const id = typeof message['id'] === 'string' ? message['id'] : `anonymous-${(anonymous += 1)}`;
    usageByReply.set(id, usage as Record<string, unknown>);
  }

  let totals = NO_TOKENS;
  for (const usage of usageByReply.values()) {
    totals = addTokens(totals, {
      input: count(usage['input_tokens']),
      output: count(usage['output_tokens']),
      cacheCreation: count(usage['cache_creation_input_tokens']),
      cacheRead: count(usage['cache_read_input_tokens']),
      total: 0,
      replies: 1,
    });
  }
  return totals;
}

/** Add two totals. `total` is recomputed, not trusted. */
export function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  const input = a.input + b.input;
  const output = a.output + b.output;
  const cacheCreation = a.cacheCreation + b.cacheCreation;
  const cacheRead = a.cacheRead + b.cacheRead;
  return { input, output, cacheCreation, cacheRead, total: input + output + cacheCreation + cacheRead, replies: a.replies + b.replies };
}

function messageOf(line: string): Record<string, unknown> | undefined {
  if (line.trim().length === 0) {
    return undefined;
  }
  try {
    const entry: unknown = JSON.parse(line);
    const message = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>)['message'] : undefined;
    return typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
