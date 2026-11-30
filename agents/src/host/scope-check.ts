/**
 * agents/src/host/scope-check.ts
 *
 * Process entry point for the host-layer scope check. A host harness runs this
 * from its tool hooks:
 *
 *     node dist/host/scope-check.js pre-tool      # before every tool call
 *     node dist/host/scope-check.js post-shell    # after every shell command
 *
 * It reads the hook's input from stdin, hands it to ./scope-check-runner.ts,
 * and passes the answer back on stdout, stderr and the exit code. All the
 * behavior is in the runner; this file only connects it to the process.
 */

import { runScopeCheck, EXIT_BLOCK } from './scope-check-runner.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

try {
  const outcome = await runScopeCheck({
    argv: process.argv.slice(2),
    stdin: await readStdin(),
    environment: process.env,
  });
  process.stdout.write(outcome.stdout);
  process.stderr.write(outcome.stderr);
  process.exitCode = outcome.exitCode;
} catch (error) {
  // Nothing above is expected to throw; if it does, block rather than allow.
  process.stderr.write(`scope-check: failing closed — ${String(error)}\n`);
  process.exitCode = EXIT_BLOCK;
}
