/**
 * agents/src/host/jsonl-audit-logger.ts
 *
 * The audit trail for the host layer: an {@link AuditLogger} that appends each
 * event as one JSON line to a file per calendar day.
 *
 * In the standalone application the audit store is Rust
 * (src-tauri/src/audit/store.rs) and the agent layer reaches it over the
 * storage bridge. A host hook has no bridge, so this is the same store written
 * in Node. It keeps the same layout and the same append rule, so a file
 * written by either can be read by the other:
 *
 *   - **Layout** — `{auditDir}/YYYY-MM-DD.jsonl`, the date in UTC (ADR-001).
 *   - **Torn lines** — a crash mid-write can leave a file ending in a partial
 *     line. Appending onto it would glue the new event to the fragment and
 *     lose both, so when the file does not end in a newline the write starts
 *     with one (issue #74, src-tauri/src/jsonl.rs).
 *
 * Concurrency: hooks for several tool calls can run at once. Each event goes
 * out as a single write to a file opened for appending, which the operating
 * system keeps whole for small writes; a very large event written at the same
 * moment as another could still interleave. The standalone store has the same
 * limit and the same reasoning.
 */

import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import type { AuditEvent, AuditLogger } from '../hooks/audit-logger.js';

/** Where the audit trail is kept, relative to the project root. */
export const AUDIT_DIRECTORY = '.sdlc/audit';

const NEWLINE = 0x0a;

/** The audit file an event written at `now` goes to. */
export function auditFileFor(auditDir: string, now: Date): string {
  return join(auditDir, `${now.toISOString().slice(0, 10)}.jsonl`);
}

/**
 * Append one line to a JSONL file, creating the file and its directory if
 * needed. `json` must be a single line.
 */
export function appendJsonLine(filePath: string, json: string): void {
  // 'a+' appends every write to the end of the file and allows the read that
  // inspects its last byte.
  const descriptor = openSync(filePath, 'a+');
  try {
    const size = fstatSync(descriptor).size;
    let endsInPartialLine = false;
    if (size > 0) {
      const lastByte = Buffer.alloc(1);
      readSync(descriptor, lastByte, 0, 1, size - 1);
      endsInPartialLine = lastByte[0] !== NEWLINE;
    }
    writeSync(descriptor, `${endsInPartialLine ? '\n' : ''}${json}\n`);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Build the audit logger for a project. `now` picks the day's file and is
 * injected so tests can cross a day boundary.
 */
export function createJsonlAuditLogger(
  auditDir: string,
  now: () => Date = () => new Date(),
): AuditLogger {
  return {
    async log(event: AuditEvent): Promise<void> {
      mkdirSync(auditDir, { recursive: true });
      appendJsonLine(auditFileFor(auditDir, now()), JSON.stringify(event));
    },
  };
}
