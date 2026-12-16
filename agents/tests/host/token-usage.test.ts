/**
 * agents/tests/host/token-usage.test.ts
 *
 * Tests for keeping model calls on disk and adding them up.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { addModelCall, NO_TOKENS, readUsage, recordModelCall, recordUsageGap, USAGE_DIRECTORY, type ModelCall } from '../../src/host/token-usage.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

const call = (id: string, output = 1): ModelCall => ({
  id,
  timestamp: '2026-12-16T12:00:00.000Z',
  sessionId: 'session-1',
  input: 2,
  output,
  cacheCreation: 30,
  cacheRead: 400,
});

describe('model call records', () => {
  let project: HostProject;

  beforeEach(() => {
    project = createHostProject({ ignoreLayerState: true });
  });

  afterEach(() => {
    project?.remove();
  });

  it('reads back what was recorded, across days', () => {
    recordModelCall(project.root, call('a'), new Date('2026-12-16T23:59:59Z'));
    recordModelCall(project.root, call('b'), new Date('2026-12-17T00:00:01Z'));

    expect(readUsage(project.root).calls).toEqual([call('a'), call('b')]);
    expect(project.read(`${USAGE_DIRECTORY}/2026-12-17.jsonl`)).toContain('"id":"b"');
  });

  it('gives each call once, as last recorded', () => {
    recordModelCall(project.root, call('a', 1), new Date());
    recordModelCall(project.root, call('a', 5), new Date());

    expect(readUsage(project.root).calls).toEqual([call('a', 5)]);
  });

  it('keeps a gap beside the calls', () => {
    const gap = { missing: 2, timestamp: '2026-12-16T12:00:00.000Z', issueRef: '#87' };
    recordModelCall(project.root, call('a'), new Date());
    recordUsageGap(project.root, gap, new Date());

    expect(readUsage(project.root)).toEqual({ calls: [call('a')], gaps: [gap] });
  });

  it('skips a line that is cut off or is not a record', () => {
    project.write(`${USAGE_DIRECTORY}/2026-12-16.jsonl`, `${JSON.stringify(call('a'))}\n{"id":"b"}\n7\nnull\n{"id":"c","sess`);

    expect(readUsage(project.root).calls).toEqual([call('a')]);
  });

  it('finds none in a project that has no record', () => {
    expect(readUsage(project.root)).toEqual({ calls: [], gaps: [] });
  });

  it('adds the four kinds of token and counts the calls', () => {
    expect([call('a', 1), call('b', 9)].reduce(addModelCall, NO_TOKENS)).toEqual({
      input: 4, output: 10, cacheCreation: 60, cacheRead: 800, total: 874, calls: 2,
    });
  });
});
