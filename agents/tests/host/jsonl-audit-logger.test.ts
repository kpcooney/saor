/**
 * agents/tests/host/jsonl-audit-logger.test.ts
 *
 * Tests for the host layer's audit store, against real files: events are read
 * back from disk, in the layout the Rust store uses.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AuditEvent } from '../../src/hooks/audit-logger.js';
import {
  appendJsonLine,
  auditFileFor,
  createJsonlAuditLogger,
} from '../../src/host/jsonl-audit-logger.js';

function event(id: string): AuditEvent {
  return {
    id,
    timestamp: '2026-11-29T12:00:00.000Z',
    projectId: 'host-project',
    agentId: 'agent:coder',
    agentRole: 'coder',
    delegationChain: ['human:local', 'agent:coordinator', 'agent:coder'],
    eventType: 'tool.blocked',
    action: 'Attempted use of Bash',
    details: {},
    sessionId: 'session-1',
    result: 'blocked',
  };
}

function linesOf(filePath: string): string[] {
  return readFileSync(filePath, 'utf8').split('\n').filter((line) => line.length > 0);
}

describe('host JSONL audit logger', () => {
  let directory: string;
  let auditDir: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'saor-host-audit-'));
    auditDir = join(directory, '.sdlc', 'audit');
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('creates the audit directory and appends events in order', async () => {
    const now = new Date('2026-11-29T23:59:00.000Z');
    const logger = createJsonlAuditLogger(auditDir, () => now);

    await logger.log(event('first'));
    await logger.log(event('second'));

    const lines = linesOf(join(auditDir, '2026-11-29.jsonl'));
    expect(lines.map((line) => (JSON.parse(line) as AuditEvent).id)).toEqual(['first', 'second']);
    expect(JSON.parse(lines[0] ?? '')).toEqual(event('first'));
  });

  it('starts a new file when the UTC day changes', async () => {
    let now = new Date('2026-11-29T23:59:59.000Z');
    const logger = createJsonlAuditLogger(auditDir, () => now);

    await logger.log(event('before-midnight'));
    now = new Date('2026-11-30T00:00:01.000Z');
    await logger.log(event('after-midnight'));

    expect(readdirSync(auditDir).sort()).toEqual(['2026-11-29.jsonl', '2026-11-30.jsonl']);
    expect(linesOf(auditFileFor(auditDir, now))).toHaveLength(1);
  });

  it('does not glue an event onto a line torn by an interrupted write', () => {
    const filePath = join(directory, 'torn.jsonl');
    writeFileSync(filePath, '{"id":"whole"}\n{"id":"to', 'utf8');

    appendJsonLine(filePath, '{"id":"next"}');

    expect(readFileSync(filePath, 'utf8')).toBe('{"id":"whole"}\n{"id":"to\n{"id":"next"}\n');
  });

  it('adds no blank line when the file already ends in a newline', () => {
    const filePath = join(directory, 'whole.jsonl');
    writeFileSync(filePath, '{"id":"whole"}\n', 'utf8');

    appendJsonLine(filePath, '{"id":"next"}');

    expect(readFileSync(filePath, 'utf8')).toBe('{"id":"whole"}\n{"id":"next"}\n');
  });
});
