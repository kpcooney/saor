/**
 * agents/src/host/audit-hook.ts
 *
 * The audit hook as a program a host runs (issue #87):
 *
 *     node dist/host/audit-hook.js tool-invoked | tool-completed | agent-stopped
 *
 * The hook input is read from standard input. Nothing is written to standard
 * output. See ./audit-hook-runner.ts for what each mode records.
 */

import { EXIT_NOT_RECORDED, runAuditHook } from './audit-hook-runner.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

try {
  const outcome = await runAuditHook({
    argv: process.argv.slice(2),
    stdin: await readStdin(),
    environment: process.env,
  });
  process.stderr.write(outcome.stderr);
  process.exitCode = outcome.exitCode;
} catch (error) {
  process.stderr.write(`audit-hook: not recorded — ${String(error)}\n`);
  process.exitCode = EXIT_NOT_RECORDED;
}
