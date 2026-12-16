/**
 * agents/src/host/session.ts
 *
 * Starts a host session as the coordinator, with its token use recorded
 * (issue #87, ADR-015):
 *
 *     node dist/host/session.js <project-root> [<argument for claude>]...
 *
 * A host sends its telemetry to a receiver that has to be running, and it
 * ignores the settings that turn telemetry on when they come from a project.
 * This program does both for one session: it starts the receiver, starts the
 * host with telemetry pointed at it, and stops it when the host exits. There
 * is nothing to keep running between sessions.
 *
 * Only traces are pointed here. A person's own metrics and logs export is
 * left as it is; their own traces export is replaced for this session.
 *
 * A session started with plain `claude --agent coordinator` is checked and
 * audited the same. Its token use is not recorded, and the report says so.
 */

import { spawn, type StdioOptions } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { issueOfBranch } from './issue-branch.js';
import { startTelemetryReceiver } from './telemetry-receiver.js';
import { recordModelCall } from './token-usage.js';

/** How often the host sends its traces. Short, so a killed session loses little. */
const EXPORT_INTERVAL_MS = 1000;

export interface HostSessionOptions {
  readonly projectRoot: string;
  /** Arguments for the host. `--agent coordinator` is added when no agent is named. */
  readonly hostArguments: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The host program and any arguments that come before the others. Defaults to `claude`. */
  readonly hostCommand?: readonly [string, ...string[]];
  /** Where the host's input and output go. Defaults to this process's own. */
  readonly stdio?: StdioOptions;
  readonly timeoutMs?: number;
}

export interface HostSessionResult {
  /** `undefined` when a signal ended the host. */
  readonly exitCode: number | undefined;
  /** What the host wrote, when `stdio` pipes it. */
  readonly output: string;
  /** Model calls recorded during the session. */
  readonly callsRecorded: number;
  /** Why a reported call could not be written down, if one could not. */
  readonly recordingError?: string;
}

/** The environment that makes a host send its traces to a receiver. */
export function telemetryEnvironment(tracesEndpoint: string): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: tracesEndpoint,
    OTEL_TRACES_EXPORT_INTERVAL: String(EXPORT_INTERVAL_MS),
  };
}

/** Run one host session with its model calls recorded. Throws if the host cannot be started. */
export async function runHostSession(options: HostSessionOptions): Promise<HostSessionResult> {
  const projectRoot = realpathSync(resolve(options.projectRoot));
  const recorded = new Set<string>();
  let recordingError: string | undefined;

  const receiver = await startTelemetryReceiver((call) => {
    try {
      const issueRef = issueOfBranch(projectRoot);
      recordModelCall(projectRoot, { ...call, ...(issueRef !== undefined ? { issueRef } : {}) }, new Date());
      recorded.add(call.id);
    } catch (error) {
      recordingError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  });

  try {
    const { exitCode, output } = await runHost(options, projectRoot, telemetryEnvironment(receiver.tracesEndpoint));
    await receiver.close();
    return { exitCode, output, callsRecorded: recorded.size, ...(recordingError !== undefined ? { recordingError } : {}) };
  } finally {
    await receiver.close();
  }
}

function runHost(
  options: HostSessionOptions,
  cwd: string,
  telemetry: Readonly<Record<string, string>>,
): Promise<{ exitCode: number | undefined; output: string }> {
  const [command, ...leading] = options.hostCommand ?? ['claude'];
  const namesAgent = options.hostArguments.some((each) => each === '--agent' || each.startsWith('--agent='));
  const agent = namesAgent ? [] : ['--agent', 'coordinator'];

  return new Promise((resolvePromise, reject) => {
    const host = spawn(command, [...leading, ...agent, ...options.hostArguments], {
      cwd,
      env: { ...options.environment, ...telemetry },
      stdio: options.stdio ?? 'inherit',
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    });
    let output = '';
    host.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    host.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));

    // Ctrl-C reaches the host too, which decides what it means. This process
    // has to outlive it, to take the last of its telemetry.
    const ignore = (): void => undefined;
    const passOn = (): void => void host.kill('SIGTERM');
    process.on('SIGINT', ignore);
    process.on('SIGTERM', passOn);
    const settle = (): void => {
      process.off('SIGINT', ignore);
      process.off('SIGTERM', passOn);
    };

    host.once('error', (error) => {
      settle();
      reject(new Error(`could not run ${command}: ${error.message}`));
    });
    host.once('close', (code) => {
      settle();
      resolvePromise({ exitCode: code ?? undefined, output });
    });
  });
}

async function main(argv: readonly string[]): Promise<void> {
  const [projectRoot, ...hostArguments] = argv;
  if (projectRoot === undefined || projectRoot.startsWith('-')) {
    throw new Error('expected a project root, then any arguments for claude');
  }
  const result = await runHostSession({ projectRoot, hostArguments, environment: process.env });
  if (result.recordingError !== undefined) {
    console.error(`session: some token use was not recorded: ${result.recordingError}`);
  } else if (result.callsRecorded === 0) {
    console.error('session: the host reported no model calls, so no token use was recorded');
  }
  process.exitCode = result.exitCode ?? 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`session: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
