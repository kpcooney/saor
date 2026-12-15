/**
 * agents/tests/host/token-usage.test.ts
 *
 * Tests for reading an agent's token totals out of a host transcript.
 */

import { describe, expect, it } from 'vitest';

import { addTokens, NO_TOKENS, subAgentTranscriptPath, sumTranscriptUsage } from '../../src/host/token-usage.js';

const reply = (id: string | undefined, usage: Record<string, unknown>): string =>
  JSON.stringify({ type: 'assistant', message: { ...(id !== undefined ? { id } : {}), role: 'assistant', usage } });

describe('sumTranscriptUsage', () => {
  it('adds the usage of each reply', () => {
    const transcript = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
      reply('msg_1', { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000 }),
      reply('msg_2', { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 }),
    ].join('\n');

    expect(sumTranscriptUsage(transcript)).toEqual({
      input: 11,
      output: 22,
      cacheCreation: 303,
      cacheRead: 4004,
      total: 4340,
      replies: 2,
    });
  });

  it('counts a reply written over several lines once, by its last usage', () => {
    const transcript = [
      reply('msg_1', { input_tokens: 10, output_tokens: 1 }),
      reply('msg_1', { input_tokens: 10, output_tokens: 50 }),
    ].join('\n');

    expect(sumTranscriptUsage(transcript)).toMatchObject({ input: 10, output: 50, replies: 1 });
  });

  it('counts replies without an id separately', () => {
    const transcript = [reply(undefined, { output_tokens: 5 }), reply(undefined, { output_tokens: 7 })].join('\n');

    expect(sumTranscriptUsage(transcript)).toMatchObject({ output: 12, replies: 2 });
  });

  it('skips a half-written last line, lines with no usage, and counts that are not numbers', () => {
    const transcript = [
      reply('msg_1', { input_tokens: 'many', output_tokens: -3, cache_read_input_tokens: 8 }),
      JSON.stringify({ type: 'summary' }),
      '{"type":"assistant","message":{"id":"msg_2","usage":{"output_to',
    ].join('\n');

    expect(sumTranscriptUsage(transcript)).toEqual({ input: 0, output: 0, cacheCreation: 0, cacheRead: 8, total: 8, replies: 1 });
  });

  it('is zero for an empty transcript', () => {
    expect(sumTranscriptUsage('')).toEqual(NO_TOKENS);
  });
});

describe('addTokens', () => {
  it('adds each count and recomputes the total', () => {
    const a = { input: 1, output: 2, cacheCreation: 3, cacheRead: 4, total: 999, replies: 1 };

    expect(addTokens(a, a)).toEqual({ input: 2, output: 4, cacheCreation: 6, cacheRead: 8, total: 20, replies: 2 });
  });
});

describe('subAgentTranscriptPath', () => {
  it('is beside the main transcript, under the session and the agent id', () => {
    expect(subAgentTranscriptPath('/host/projects/p/session-1.jsonl', 'session-1', 'a1b2')).toBe(
      '/host/projects/p/session-1/subagents/agent-a1b2.jsonl',
    );
  });
});
