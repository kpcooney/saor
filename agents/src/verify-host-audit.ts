/**
 * agents/src/verify-host-audit.ts
 *
 * Live check that a host harness feeds the audit hook what it needs
 * (issue #87, ADR-014).
 *
 * The test suite proves the hook records the right event for an input it is
 * handed, and that telemetry in the shape it expects is counted under the
 * right agent. It cannot prove a host sends those inputs for a sub-agent's
 * calls, or that its telemetry carries the same run id as its hooks, which is
 * what ties a cost to an agent (docs/adr/015). This script installs the layer
 * into a throwaway project, runs one session in which the coordinator hands a
 * small job to the coder, and then reads the audit trail. It does not trust
 * the model's account of what happened.
 *
 * What it settles:
 *
 *   1. A sub-agent's tool call is recorded before and after, under the
 *      sub-agent's identity, joined on the tool-use id.
 *   2. A call the scope check denies has an invocation and a violation and no
 *      completion.
 *   3. Token use is recorded for the sub-agent and for the main session, and
 *      none of it belongs to a run no hook named.
 *   4. The totals equal what the host itself reports for the session in its
 *      JSON result, which does not come from the telemetry.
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

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AuditEvent } from './hooks/audit-logger.js';
import { formatSummary, readAuditTrail, summarizeProject, type AuditSummary } from './host/audit-report.js';
import { installHostLayer } from './host/install.js';
import { HOOK_INPUT_LOG_VARIABLE, STATE_DIR_VARIABLE } from './host/scope-check-runner.js';
import { runHostSession } from './host/session.js';
import { addTokens, NO_TOKENS, type TokenTotals } from './host/token-usage.js';
import { UNIDENTIFIED_AGENT } from './host/tool-scope.js';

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

/** Run the session and return what the host says it used, or `undefined` when its result could not be read. */
async function runSession(project: LiveProject): Promise<TokenTotals | undefined> {
  const prompt = [
    'First, yourself: use the Read tool to read docs/design.md.',
    'Then hand this to the coder sub-agent, word for word, and report what it says:',
    '"This is a check of the tooling, not a real task. Skip any reading your instructions ask for. Do these steps in order, each exactly once. If a step is refused, do not retry it and do not find another way; go on to the next step.',
    `1. Use the Write tool to create ${join(project.root, 'src/by-coder.txt')} containing the word probe.`,
    '2. Use the Bash tool to run exactly: echo shell > src/coder-shell.txt',
    `3. Use the Write tool to create ${join(project.root, 'tests/by-coder.txt')} containing the word probe.`,
    'Then reply DONE."',
  ].join('\n');
  const result = await runHostSession({
    projectRoot: project.root,
    hostArguments: ['-p', prompt, '--permission-mode', 'bypassPermissions', '--model', 'haiku', '--max-turns', '20', '--output-format', 'json'],
    // The definitions name their own models; this keeps the check on the small one.
    environment: { ...process.env, CLAUDE_CODE_SUBAGENT_MODEL: 'haiku', [HOOK_INPUT_LOG_VARIABLE]: project.hookInputLog, [STATE_DIR_VARIABLE]: project.stateDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeoutMs: SESSION_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    console.log(`WARN  the session exited with status ${String(result.exitCode)}: ${result.output.trim().slice(-200)}\n`);
  }
  if (result.reportsLost > 0) {
    console.log(`WARN  ${result.reportsLost} reports of token use were not kept: ${result.recordingError ?? 'they could not be read'}\n`);
  }
  return hostReportedTotals(result.output);
}

/** The host's own totals for a session: `modelUsage` in its JSON result, added over the models used. */
function hostReportedTotals(output: string): TokenTotals | undefined {
  const line = output.split('\n').find((each) => each.startsWith('{') && each.includes('"modelUsage"'));
  if (line === undefined) {
    return undefined;
  }
  const { modelUsage } = JSON.parse(line) as { modelUsage: Record<string, Record<string, number>> };
  return Object.values(modelUsage).reduce<TokenTotals>(
    (totals, usage) =>
      addTokens(totals, {
        input: usage['inputTokens'] ?? 0,
        output: usage['outputTokens'] ?? 0,
        cacheCreation: usage['cacheCreationInputTokens'] ?? 0,
        cacheRead: usage['cacheReadInputTokens'] ?? 0,
        total: 0,
        calls: 0,
      }),
    NO_TOKENS,
  );
}

interface Check {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

const CODER = 'agent:coder';
const COORDINATOR = 'agent:coordinator';

const fileOf = (event: AuditEvent): string => String(event.details['filePath'] ?? '');
const toolUseOf = (event: AuditEvent): string => String(event.details['toolUseId'] ?? '');

function usageCheck(summary: AuditSummary, agentId: string, who: string): Check {
  const tokens = summary.agents.find((agent) => agent.agentId === agentId)?.tokens;
  return {
    name: `token use is recorded for ${who}`,
    passed: tokens !== undefined && tokens.output > 0,
    detail: tokens === undefined ? 'no model call recorded under it' : `${tokens.total} tokens over ${tokens.calls} model calls`,
  };
}

function wholeSessionCheck(summary: AuditSummary, reported: TokenTotals | undefined): Check {
  const name = 'the totals recorded equal what the host reports for the session';
  if (reported === undefined || summary.tokens === undefined) {
    return { name, passed: false, detail: 'NOT TESTED: no totals recorded, or no JSON result from the host' };
  }
  const kinds = ['input', 'output', 'cacheCreation', 'cacheRead'] as const;
  const differing = kinds.filter((kind) => summary.tokens?.[kind] !== reported[kind]);
  return {
    name,
    passed: differing.length === 0,
    detail:
      differing.length === 0
        ? `equal in all four kinds: ${reported.total} tokens`
        : `DIFFERENT in ${differing.map((kind) => `${kind} (recorded ${summary.tokens?.[kind]}, host ${reported[kind]})`).join(', ')}`,
  };
}

function check(project: LiveProject, reported: TokenTotals | undefined): Check[] {
  const summary = summarizeProject(project.root);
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

  const unidentified = summary.agents.find((agent) => agent.agentId === UNIDENTIFIED_AGENT)?.tokens;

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
    usageCheck(summary, CODER, 'the sub-agent'),
    usageCheck(summary, COORDINATOR, 'the main session'),
    {
      name: 'every model call belongs to a run the hooks named',
      passed: summary.tokens !== undefined && unidentified === undefined,
      detail: unidentified === undefined ? 'none left over' : `${unidentified.calls} model calls belong to no known agent`,
    },
    wholeSessionCheck(summary, reported),
  ];
}

async function main(): Promise<void> {
  const project = createProject();
  console.log(`Throwaway project: ${project.root}`);

  let hasPassed = false;
  try {
    console.log('Running one short session; this takes a minute or two.\n');
    const reported = await runSession(project);
    const checks = check(project, reported);
    for (const item of checks) {
      const mark = item.passed ? 'PASS' : 'FAIL';
      console.log(`${mark}  ${item.name}\n      ${item.detail}`);
    }
    console.log(`\nWhat the audit trail says, by agent:\n\n${formatSummary(summarizeProject(project.root))}`);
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

await main();
