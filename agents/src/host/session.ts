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
 * Only traces are pointed here. A person's own traces export is replaced for
 * this session. Their metrics and logs export is left as it is, on or off.
 *
 * The telemetry settings are given twice. In the environment they can be
 * overridden by a person's own `~/.claude/settings.json`, which would send the
 * traces elsewhere. Passed with `--settings` they win (tried on 2.1.159), and
 * since the host takes only the last `--settings`, a session started here
 * cannot be given another.
 *
 * It also removes the days of the audit trail that are past the project's limit
 * (./prune-audit.ts, ADR-016), before the host starts.
 *
 * A session started with plain `claude --agent coordinator` is checked and
 * audited the same. Its token use is not recorded, and the report says so.
 */

import { spawn, type StdioOptions } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { issueOfBranch } from './issue-branch.js';
import { pruneBySetting } from './prune-audit.js';
import { isStartedProgram } from './real-path.js';
import { startTelemetryReceiver } from './telemetry-receiver.js';
import { recordModelCall, recordUsageGap } from './token-usage.js';

/** How often the host sends its traces. Short, so a killed session loses little. */
const EXPORT_INTERVAL_MS = 1000;
const LOOPBACK = '127.0.0.1';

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
  /** Reports of model calls that could not be read or written down. Above zero, the totals are too low. */
  readonly reportsLost: number;
  /** Why the last call that was lost in writing could not be written. */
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
    OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'none',
    OTEL_TRACES_EXPORT_INTERVAL: String(EXPORT_INTERVAL_MS),
    // A person's own sampler would leave calls out.
    OTEL_TRACES_SAMPLER: 'always_on',
  };
}

/** The host's environment: the given one, with telemetry pointed at the receiver. */
function hostEnvironment(
  given: Readonly<Record<string, string | undefined>>,
  telemetry: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  // Turning telemetry on must not start an export the person had switched off.
  const hadTelemetry = ['1', 'true', 'yes', 'on'].includes((given['CLAUDE_CODE_ENABLE_TELEMETRY'] ?? '').toLowerCase());
  const keptOff = hadTelemetry ? {} : { OTEL_METRICS_EXPORTER: 'none', OTEL_LOGS_EXPORTER: 'none' };
  // Otherwise the host sends its traces, account details included, to a proxy.
  const exceptions = [given['NO_PROXY'], given['no_proxy'], LOOPBACK].filter((each) => each !== undefined && each !== '');
  const noProxy = [...new Set(exceptions)].join(',');
  return { ...given, ...keptOff, ...telemetry, NO_PROXY: noProxy, no_proxy: noProxy };
}

/** Run one host session with its model calls recorded. Throws if the host cannot be started. */
export async function runHostSession(options: HostSessionOptions): Promise<HostSessionResult> {
  if (options.hostArguments.some((each) => each === '--settings' || each.startsWith('--settings='))) {
    throw new Error('--settings cannot be passed on: the launcher uses it to have token use recorded. Put the settings in .claude/settings.local.json');
  }
  const projectRoot = realpathSync(resolve(options.projectRoot));
  pruneOldDays(projectRoot);
  const recorded = new Set<string>();
  /** What was lost, with the issue checked out when it was. */
  const lost = new Map<string, string | undefined>();
  let recordingError: string | undefined;

  const receiver = await startTelemetryReceiver({
    onCall: (call) => {
      try {
        recordModelCall(projectRoot, { ...call, ...issueIn(projectRoot) }, new Date());
        recorded.add(call.id);
        lost.delete(call.id);
      } catch (error) {
        recordingError = messageOf(error);
        lost.set(call.id, issueOfBranch(projectRoot));
        throw error;
      }
    },
    onUnreadable: (id) => lost.set(id, issueOfBranch(projectRoot)),
  });

  try {
    const { exitCode, output } = await runHost(options, projectRoot, telemetryEnvironment(receiver.tracesEndpoint));
    await receiver.close();
    return {
      exitCode,
      output,
      callsRecorded: recorded.size,
      reportsLost: lost.size,
      ...(lost.size > 0 && recordingError !== undefined ? { recordingError } : {}),
    };
  } finally {
    await receiver.close();
    noteGaps(projectRoot, [...lost.values()]);
  }
}

/** Failing to prune is said and does not stop the session: the work matters more, and the next start tries again. */
function pruneOldDays(projectRoot: string): void {
  try {
    const removed = pruneBySetting(projectRoot);
    if (removed.length > 0) {
      console.error(`session: removed ${removed.length} day(s) of the audit trail that were past its limit: ${removed.join(', ')}`);
    }
  } catch (error) {
    console.error(`session: not every old day of the audit trail was removed: ${messageOf(error)}`);
  }
}

/** Leave a note in the record that its total is too low. If that cannot be written either, the caller still knows. */
function noteGaps(projectRoot: string, issuesOfLost: readonly (string | undefined)[]): void {
  const now = new Date();
  try {
    for (const issueRef of new Set(issuesOfLost)) {
      const missing = issuesOfLost.filter((each) => each === issueRef).length;
      recordUsageGap(projectRoot, { missing, timestamp: now.toISOString(), ...(issueRef !== undefined ? { issueRef } : {}) }, now);
    }
  } catch (error) {
    console.error(`session: could not note in the record that it is incomplete: ${messageOf(error)}`);
  }
}

function issueIn(projectRoot: string): { issueRef?: string } {
  const issueRef = issueOfBranch(projectRoot);
  return issueRef !== undefined ? { issueRef } : {};
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runHost(
  options: HostSessionOptions,
  cwd: string,
  telemetry: Readonly<Record<string, string>>,
): Promise<{ exitCode: number | undefined; output: string }> {
  const [command, ...leading] = options.hostCommand ?? ['claude'];
  const namesAgent = options.hostArguments.some((each) => each === '--agent' || each.startsWith('--agent='));
  const agent = namesAgent ? [] : ['--agent', 'coordinator'];
  const settings = ['--settings', JSON.stringify({ env: telemetry })];

  return new Promise((resolvePromise, reject) => {
    const host = spawn(command, [...leading, ...settings, ...agent, ...options.hostArguments], {
      cwd,
      env: hostEnvironment(options.environment, telemetry),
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
  if (result.reportsLost > 0) {
    const why = result.recordingError !== undefined ? ` (${result.recordingError})` : '';
    console.error(`session: ${result.reportsLost} reports of token use could not be kept${why}, so this session's figures are too low`);
  } else if (result.callsRecorded === 0) {
    console.error('session: the host reported no model calls, so no token use was recorded');
  }
  process.exitCode = result.exitCode ?? 1;
}

if (isStartedProgram(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`session: ${messageOf(error)}`);
    process.exitCode = 1;
  });
}
