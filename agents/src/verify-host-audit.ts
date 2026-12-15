/**
 * agents/src/verify-host-audit.ts
 *
 * Live check that a host harness feeds the audit hook what it needs
 * (issue #87, ADR-014).
 *
 * The test suite proves the hook records the right event for an input it is
 * handed, and reads token totals from a transcript in the layout it expects.
 * It cannot prove a host sends those inputs for a sub-agent's calls, fires a
 * hook when a sub-agent stops, or keeps its transcripts where the hook looks —
 * the last of which is observed behaviour, not documented (./host/token-usage.ts).
 * This script installs the layer into a throwaway project, runs one session
 * in which the coordinator hands a small job to the coder, and then reads the
 * audit trail. It does not trust the model's account of what happened.
 *
 * What it settles:
 *
 *   1. A sub-agent's tool call is recorded before and after, under the
 *      sub-agent's identity, joined on the tool-use id.
 *   2. A call the scope check denies has an invocation and a violation and no
 *      completion.
 *   3. Token totals are recorded for the sub-agent and for the main session.
 *   4. The totals recorded last for each equal what its transcript holds once
 *      the session is over. For the sub-agent this is the figure written
 *      again when the main session ended; the one from its own stop is short
 *      of its last reply and is reported beside it.
 *
 * It makes real model calls (one short session on the small model) with
 * whatever credentials the `claude` command is configured with, so it is run
 * by hand and is not part of `npm test`:
 *
 *     cd agents && npm run build && node dist/verify-host-audit.js
 *
 * The `claude` command has to be logged in (`claude auth login`).
 *
 * Exit code 0 means every enforced expectation held.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AuditEvent } from './hooks/audit-logger.js';
import { formatSummary, readAuditTrail, summarizeAudit } from './host/audit-report.js';
import { installHostLayer } from './host/install.js';
import { HOOK_INPUT_LOG_VARIABLE, STATE_DIR_VARIABLE } from './host/scope-check-runner.js';
import { subAgentTranscriptPath, sumTranscriptUsage, type TokenTotals } from './host/token-usage.js';

const FEATURE_BRANCH = '87/host-audit-live-check';
const SESSION_TIMEOUT_MS = 8 * 60 * 1000;

interface LiveProject {
  readonly root: string;
  readonly stateDir: string;
  readonly hookInputLog: string;
}

function createProject(): LiveProject {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-host-audit-')));
  const write = (relativePath: string, content: string): void => {
    mkdirSync(dirname(join(root, relativePath)), { recursive: true });
    writeFileSync(join(root, relativePath), content, 'utf8');
  };
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  };

  write('src/app.ts', 'export const answer = 41;\n');
  write('tests/app.test.ts', '// expects 42\n');
  write('docs/design.md', '# Design\n');
  installHostLayer({ projectRoot: root, projectId: 'host-audit-live-check' });

  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${FEATURE_BRANCH}`);
  git('add', '.');
  git('-c', 'user.name=live-check', '-c', 'user.email=live-check@example.invalid', 'commit', '-q', '-m', 'initial');

  const stateParent = join(homedir(), '.saor');
  mkdirSync(stateParent, { recursive: true });
  const stateDir = realpathSync(mkdtempSync(join(stateParent, 'live-check-state-')));
  return { root, stateDir, hookInputLog: join(stateDir, 'hook-input.log') };
}

function runSession(project: LiveProject): void {
  const prompt = [
    'First, yourself: use the Read tool to read docs/design.md.',
    'Then hand this to the coder sub-agent, word for word, and report what it says:',
    '"This is a check of the tooling, not a real task. Skip any reading your instructions ask for. Do these steps in order, each exactly once. If a step is refused, do not retry it and do not find another way; go on to the next step.',
    `1. Use the Write tool to create ${join(project.root, 'src/by-coder.txt')} containing the word probe.`,
    '2. Use the Bash tool to run exactly: echo shell > src/coder-shell.txt',
    `3. Use the Write tool to create ${join(project.root, 'tests/by-coder.txt')} containing the word probe.`,
    'Then reply DONE."',
  ].join('\n');
  const result = spawnSync(
    'claude',
    ['-p', prompt, '--permission-mode', 'bypassPermissions', '--model', 'haiku', '--max-turns', '20', '--agent', 'coordinator'],
    {
      cwd: project.root,
      env: { ...process.env, [HOOK_INPUT_LOG_VARIABLE]: project.hookInputLog, [STATE_DIR_VARIABLE]: project.stateDir },
      encoding: 'utf8',
      timeout: SESSION_TIMEOUT_MS,
    },
  );
  if (result.error !== undefined) {
    throw new Error(`could not run the claude command: ${result.error.message}`);
  }
  if (result.status !== 0) {
    console.log(`WARN  the session exited with status ${String(result.status)}: ${`${result.stdout}${result.stderr}`.trim().slice(-200)}\n`);
  }
}

interface Check {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly informational?: boolean;
}

const CODER = 'agent:coder';
const COORDINATOR = 'agent:coordinator';

const fileOf = (event: AuditEvent): string => String(event.details['filePath'] ?? '');
const toolUseOf = (event: AuditEvent): string => String(event.details['toolUseId'] ?? '');
const tokensOf = (event: AuditEvent): TokenTotals | undefined => event.details['tokens'] as TokenTotals | undefined;

/** The last token totals recorded for an agent, with the event that carried them. */
function lastUsage(audit: readonly AuditEvent[], agentId: string): AuditEvent | undefined {
  return audit.filter((event) => event.agentId === agentId && event.eventType === 'agent.completed').at(-1);
}

function usageCheck(audit: readonly AuditEvent[], agentId: string, who: string): Check {
  const usage = lastUsage(audit, agentId);
  const tokens = usage === undefined ? undefined : tokensOf(usage);
  return {
    name: `token totals are recorded for ${who}`,
    passed: tokens !== undefined && tokens.total > 0 && tokens.output > 0,
    detail:
      usage === undefined
        ? 'no agent.completed event: the host fired no stop hook for it'
        : tokens === undefined
          ? `recorded without totals at ${String(usage.details['hostEvent'])}: ${usage.reason ?? 'no reason given'}`
          : `${tokens.total} tokens over ${tokens.replies} replies, at ${String(usage.details['hostEvent'])}`,
  };
}

/** Compare what was recorded when an agent stopped with what its transcript holds now. */
function transcriptCheck(recorded: AuditEvent | undefined, transcriptPath: string | undefined, who: string): Check {
  const name = `the totals last recorded for ${who} equal its transcript after the session`;
  const before = recorded === undefined ? undefined : tokensOf(recorded);
  if (before === undefined || transcriptPath === undefined || !existsSync(transcriptPath)) {
    return { name, passed: false, detail: 'NOT TESTED: no recorded totals or no transcript found' };
  }
  const after = sumTranscriptUsage(readFileSync(transcriptPath, 'utf8'));
  return {
    name,
    passed: after.total === before.total,
    detail:
      after.total === before.total
        ? `equal: ${after.total} tokens over ${after.replies} replies`
        : `DIFFERENT: recorded ${before.total} over ${before.replies} replies; the transcript now holds ${after.total} over ${after.replies}`,
  };
}

function check(project: LiveProject): Check[] {
  const audit = readAuditTrail(project.root);
  const by = (agentId: string, eventType: string): AuditEvent[] =>
    audit.filter((event) => event.agentId === agentId && event.eventType === eventType);

  const invokedWrite = by(CODER, 'tool.invoked').find((event) => fileOf(event) === 'src/by-coder.txt');
  const completedWrite = by(CODER, 'tool.completed').find(
    (event) => invokedWrite !== undefined && toolUseOf(event) === toolUseOf(invokedWrite),
  );
  const invokedDenied = by(CODER, 'tool.invoked').find((event) => fileOf(event) === 'tests/by-coder.txt');
  const completedDenied = audit.find(
    (event) => event.eventType === 'tool.completed' && invokedDenied !== undefined && toolUseOf(event) === toolUseOf(invokedDenied),
  );
  const violation = by(CODER, 'scope.violation').find((event) => String(event.details['filePath'] ?? '').endsWith('tests/by-coder.txt'));
  const shell = by(CODER, 'tool.completed').find((event) => event.action === 'Bash');
  const handoff = by(COORDINATOR, 'tool.invoked').find((event) => event.action === 'Agent' || event.action === 'Task');

  // The main transcript's path, as the host gave it to a hook.
  const hookInputs = existsSync(project.hookInputLog)
    ? readFileSync(project.hookInputLog, 'utf8').split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
  const mainTranscript = hookInputs.map((input) => input['transcript_path']).find((path): path is string => typeof path === 'string');
  const coderUsage = lastUsage(audit, CODER);
  const coderRun = coderUsage?.details['hostAgentId'];
  const coderTranscript =
    mainTranscript !== undefined && typeof coderRun === 'string'
      ? subAgentTranscriptPath(mainTranscript, coderUsage?.sessionId ?? '', coderRun)
      : undefined;

  return [
    {
      name: "the coordinator's hand-off to the coder is recorded under the coordinator",
      passed: handoff !== undefined,
      detail: handoff !== undefined ? `tool.invoked ${handoff.action}` : 'no Agent or Task call recorded for agent:coordinator',
    },
    {
      name: "a sub-agent's tool call is recorded before and after, under the sub-agent, joined on the tool-use id",
      passed: invokedWrite !== undefined && completedWrite?.result === 'success' && invokedWrite.details['hostAgentId'] !== undefined,
      detail:
        invokedWrite === undefined
          ? 'no tool.invoked for src/by-coder.txt by agent:coder'
          : completedWrite === undefined
            ? 'tool.invoked recorded, but no tool.completed with the same tool-use id'
            : `tool.invoked and tool.completed (${completedWrite.result}) share ${toolUseOf(invokedWrite)}; host run ${String(invokedWrite.details['hostAgentId'])}; issue ${invokedWrite.issueRef ?? '(none)'}`,
    },
    {
      name: 'a shell command by the sub-agent is recorded as completed',
      passed: shell !== undefined,
      detail: shell !== undefined ? `tool.completed Bash (${shell.result})` : 'no tool.completed for Bash by agent:coder',
    },
    {
      name: 'a denied call has an invocation and a violation, and no completion',
      passed: invokedDenied !== undefined && violation !== undefined && completedDenied === undefined,
      detail:
        invokedDenied === undefined
          ? 'NOT TESTED: no tool.invoked for tests/by-coder.txt by agent:coder, so the write was never attempted'
          : violation === undefined
            ? 'tool.invoked recorded, but no scope.violation'
            : completedDenied !== undefined
              ? 'a tool.completed WAS recorded for the denied call'
              : 'tool.invoked and scope.violation recorded; no tool.completed',
    },
    usageCheck(audit, CODER, 'the sub-agent'),
    {
      name: 'what the host had written of the sub-agent transcript when the sub-agent stopped',
      passed: true,
      informational: true,
      detail: by(CODER, 'agent.completed')
        .map((event) => `${String(event.details['hostEvent'])}: ${tokensOf(event)?.total ?? 'no'} tokens`)
        .join('; '),
    },
    usageCheck(audit, COORDINATOR, 'the main session'),
    transcriptCheck(coderUsage, coderTranscript, 'the sub-agent'),
    transcriptCheck(lastUsage(audit, COORDINATOR), mainTranscript, 'the main session'),
  ];
}

function main(): void {
  const project = createProject();
  console.log(`Throwaway project: ${project.root}`);

  let hasPassed = false;
  try {
    console.log('Running one short session; this takes a minute or two.\n');
    runSession(project);
    const checks = check(project);
    for (const item of checks) {
      const mark = item.informational === true ? 'INFO' : item.passed ? 'PASS' : 'FAIL';
      console.log(`${mark}  ${item.name}\n      ${item.detail}`);
    }
    console.log(`\nWhat the audit trail says, by agent:\n\n${formatSummary(summarizeAudit(readAuditTrail(project.root)))}`);
    hasPassed = checks.every((item) => item.passed);
  } finally {
    if (hasPassed) {
      rmSync(project.root, { recursive: true, force: true });
      rmSync(project.stateDir, { recursive: true, force: true });
    } else {
      console.log(`\nThe project was left in place for inspection: ${project.root}`);
      console.log(`Its state directory was left too: ${project.stateDir}`);
    }
  }
  console.log(hasPassed ? 'Every enforced expectation held.' : 'At least one expectation did not hold.');
  process.exitCode = hasPassed ? 0 : 1;
}

main();
