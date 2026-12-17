/**
 * agents/tests/host/prune-audit.test.ts
 *
 * Tests for removing old days of a project's audit trail, against real files.
 */

import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { formatRemovedDays } from '../../src/host/audit-report.js';
import { AUDIT_DIRECTORY } from '../../src/host/jsonl-audit-logger.js';
import { clearAudit, LAYER_CONFIG_PATH, pruneAudit, pruneBySetting, removedDaysOf, REMOVED_DAYS_PATH, retentionOf } from '../../src/host/prune-audit.js';
import { USAGE_DIRECTORY } from '../../src/host/token-usage.js';
import { isLayerStatePath } from '../../src/hooks/scope-enforcement.js';
import { createHostProject, type HostProject } from '../support/host-project.js';

const NOW = new Date('2026-12-16T12:00:00.000Z');

describe('pruning the audit trail', () => {
  let project: HostProject;

  beforeEach(() => {
    project = createHostProject({ ignoreLayerState: true });
    for (const directory of [AUDIT_DIRECTORY, USAGE_DIRECTORY]) {
      for (const day of ['2026-10-01', '2026-11-15', '2026-11-16', '2026-12-16']) {
        project.write(`${directory}/${day}.jsonl`, '{}\n');
      }
    }
  });

  afterEach(() => {
    project?.remove();
  });

  const daysIn = (directory: string): string[] => readdirSync(project.pathOf(directory)).filter((name) => name.endsWith('.jsonl')).sort();

  it('removes the days past the limit from the trail and the token record, and keeps the day at the limit', () => {
    expect(pruneAudit(project.root, 30, NOW)).toEqual(['2026-10-01', '2026-11-15']);

    expect(daysIn(AUDIT_DIRECTORY)).toEqual(['2026-11-16.jsonl', '2026-12-16.jsonl']);
    expect(daysIn(USAGE_DIRECTORY)).toEqual(['2026-11-16.jsonl', '2026-12-16.jsonl']);
  });

  it('notes what it removed, once, and keeps the note through a full clear', () => {
    pruneAudit(project.root, 30, NOW);
    pruneAudit(project.root, 30, NOW);
    expect(project.read(REMOVED_DAYS_PATH).trim().split('\n').map((line) => JSON.parse(line) as unknown)).toEqual([
      { timestamp: NOW.toISOString(), days: ['2026-10-01', '2026-11-15'], reason: 'older than 30 days' },
    ]);

    expect(clearAudit(project.root, NOW)).toEqual(['2026-11-16', '2026-12-16']);
    expect(daysIn(AUDIT_DIRECTORY)).toEqual([]);
    expect(removedDaysOf(project.root)).toEqual(['2026-10-01', '2026-11-15', '2026-11-16', '2026-12-16']);
    expect(formatRemovedDays(removedDaysOf(project.root))).toContain('4 day(s), from 2026-10-01 to 2026-12-16');
  });

  it('leaves alone anything not named for a day', () => {
    project.write(`${AUDIT_DIRECTORY}/notes-2026-01-01.jsonl`, 'mine');
    project.write(`${AUDIT_DIRECTORY}/2026-01-01.txt`, 'mine');
    clearAudit(project.root, NOW);

    expect(existsSync(project.pathOf(`${AUDIT_DIRECTORY}/notes-2026-01-01.jsonl`))).toBe(true);
    expect(existsSync(project.pathOf(`${AUDIT_DIRECTORY}/2026-01-01.txt`))).toBe(true);
    expect(existsSync(project.pathOf('.sdlc/identities.json'))).toBe(true);
  });

  it('keeps 30 days unless the project says otherwise, in a file no agent can change', () => {
    expect(retentionOf(project.root)).toBe(30);
    project.write(LAYER_CONFIG_PATH, '{"auditRetentionDays": 60}');
    expect(pruneBySetting(project.root, NOW)).toEqual(['2026-10-01']);
    project.write(LAYER_CONFIG_PATH, '{"auditRetentionDays": "never"}');
    expect(pruneBySetting(project.root, new Date('2036-01-01'))).toEqual([]);
    expect(isLayerStatePath(LAYER_CONFIG_PATH)).toBe(true);
  });

  it.each(['0', '-5', '1.5', '"30"', 'true', 'null', '1e999'])('removes nothing when the setting is %s', (value) => {
    project.write(LAYER_CONFIG_PATH, `{"auditRetentionDays": ${value}}`);

    expect(() => pruneBySetting(project.root, NOW)).toThrow('auditRetentionDays');
    expect(daysIn(AUDIT_DIRECTORY)).toHaveLength(4);
  });

  it('removes nothing when the setting is misspelt', () => {
    project.write(LAYER_CONFIG_PATH, '{"auditRetentiondays": "never"}');

    expect(() => pruneBySetting(project.root, NOW)).toThrow('not known: auditRetentiondays');
    expect(daysIn(AUDIT_DIRECTORY)).toHaveLength(4);
  });

  it('removes the other days when one cannot be removed, and says which went and which did not', () => {
    mkdirSync(project.pathOf(`${AUDIT_DIRECTORY}/2026-09-30.jsonl`));

    expect(() => pruneAudit(project.root, 30, NOW)).toThrow(/2026-09-30\.jsonl could not be removed.*Removed: 2026-10-01, 2026-11-15$/);
    expect(daysIn(AUDIT_DIRECTORY)).toEqual(['2026-09-30.jsonl', '2026-11-16.jsonl', '2026-12-16.jsonl']);
    expect(daysIn(USAGE_DIRECTORY)).toEqual(['2026-11-16.jsonl', '2026-12-16.jsonl']);
    expect(removedDaysOf(project.root)).toEqual(['2026-10-01', '2026-11-15']);
  });

  it.each(['not json', '[]', 'null'])('removes nothing when the settings file holds %s', (content) => {
    project.write(LAYER_CONFIG_PATH, content);

    expect(() => pruneBySetting(project.root, NOW)).toThrow();
    expect(daysIn(AUDIT_DIRECTORY)).toHaveLength(4);
  });

  it('removes nothing through a symbolic link', () => {
    const other = createHostProject({ ignoreLayerState: true });
    try {
      mkdirSync(other.pathOf('.sdlc'), { recursive: true });
      symlinkSync(project.pathOf(AUDIT_DIRECTORY), other.pathOf(AUDIT_DIRECTORY));

      expect(() => pruneAudit(other.root, 30, NOW)).toThrow('symbolic link');
      expect(daysIn(AUDIT_DIRECTORY)).toHaveLength(4);
    } finally {
      other.remove();
    }
  });

  it('does nothing in a project with no trail', () => {
    const empty = createHostProject({ ignoreLayerState: true });
    try {
      writeFileSync(empty.pathOf('README.md'), 'x');
      expect(clearAudit(empty.root, NOW)).toEqual([]);
      expect(existsSync(empty.pathOf(REMOVED_DAYS_PATH))).toBe(false);
    } finally {
      empty.remove();
    }
  });
});
