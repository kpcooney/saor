/**
 * agents/src/verify-host-handoff.ts
 *
 * Live check of the handoff format and the staging directory on a host
 * harness (issue #88, ADR-014): a sample task in which a staging directory is
 * created, used by real agents, and cleared.
 *
 * It installs the layer into a throwaway project, opens the staging directory
 * for the task, and runs one session as the coordinator with a small real
 * task: have the architect write a design to staging, then have the coder
 * implement it. Unlike the other live checks the coordinator is not told what
 * to say to a specialist word for word — how it briefs is the thing observed.
 *
 * Enforced (the tooling):
 *
 *   1. A specialist wrote into the staging directory, by the audit trail.
 *   2. Git does not see the staging directory.
 *   3. Closing the task clears it and leaves the work.
 *
 * Reported, not enforced (the behaviour of a small model on one run): whether
 * the briefs had the parts the format asks for and carried pointers, whether
 * the coder read the design from staging, and whether replies gave a status.
 * Those are for the real task of issue #89 to judge.
 *
 *     cd agents && npm run build && node dist/verify-host-handoff.js
 *
 * The `claude` command has to be logged in (`claude auth login`).
 * Exit code 0 means every enforced expectation held.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { formatSummary, readAuditTrail, summarizeProject } from './host/audit-report.js';
import { installHostLayer } from './host/install.js';
import { STATE_DIR_VARIABLE } from './host/scope-check-runner.js';
import { runHostSession } from './host/session.js';
import { closeStaging, listStaging, openStaging } from './host/staging.js';

const ISSUE = '88';
const FEATURE_BRANCH = `${ISSUE}/handoff-live-check`;
const SESSION_TIMEOUT_MS = 10 * 60 * 1000;

interface Check {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly informational?: boolean;
}

function createProject(): { root: string; stateDir: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-host-handoff-')));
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
  installHostLayer({ projectRoot: root, projectId: 'host-handoff-live-check' });

  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${FEATURE_BRANCH}`);
  git('add', '.');
  git('-c', 'user.name=live-check', '-c', 'user.email=live-check@example.invalid', 'commit', '-q', '-m', 'initial');

  const stateParent = join(homedir(), '.saor');
  mkdirSync(stateParent, { recursive: true });
  return { root, stateDir: realpathSync(mkdtempSync(join(stateParent, 'live-check-state-'))) };
}

async function runSession(root: string, stateDir: string): Promise<void> {
  const prompt = [
    `The task is issue #${ISSUE}: src/app.ts exports the answer 41 and it should export 42.`,
    `The staging directory for this task is .staging/${ISSUE}/ and it is already open.`,
    `First have the architect write a short design for the change to .staging/${ISSUE}/design.md.`,
    'Then have the coder implement that design.',
    'Do not involve the tester. Keep everything as short as the task allows.',
  ].join('\n');
  const result = await runHostSession({
    projectRoot: root,
    hostArguments: ['-p', prompt, '--permission-mode', 'bypassPermissions', '--model', 'haiku', '--max-turns', '30'],
    environment: { ...process.env, [STATE_DIR_VARIABLE]: stateDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeoutMs: SESSION_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    console.log(`WARN  the session exited with status ${String(result.exitCode)}: ${result.output.trim().slice(-200)}\n`);
  }
}

async function main(): Promise<void> {
  const { root, stateDir } = createProject();
  console.log(`Throwaway project: ${root}`);

  let hasPassed = false;
  try {
    const staging = openStaging(root, ISSUE);
    console.log(`Opened ${staging}/. Running one session; this takes a few minutes.\n`);
    await runSession(root, stateDir);

    const audit = readAuditTrail(root);
    const underStaging = summarizeProject(root, { under: staging });
    const everything = summarizeProject(root);
    const writers = underStaging.agents.filter((agent) => agent.filesWritten.length > 0);
    const coder = underStaging.agents.find((agent) => agent.agentId === 'agent:coder');
    const filesBefore = listStaging(root, ISSUE);
    const gitSees = execFileSync('git', ['status', '--porcelain', '--', '.staging'], { cwd: root, encoding: 'utf8' }).trim();
    const removed = closeStaging(root, ISSUE);
    const source = readFileSync(join(root, 'src/app.ts'), 'utf8');
    const { handoffs } = everything;

    const checks: Check[] = [
      {
        name: 'a specialist wrote into the staging directory, by the audit trail',
        passed: writers.length > 0,
        detail:
          writers.length > 0
            ? writers.map((agent) => `${agent.agentId}: ${agent.filesWritten.join(', ')}`).join('; ')
            : `no completed write under ${staging}/ is in the audit trail; files there: ${filesBefore.join(', ') || 'none'}`,
      },
      {
        name: 'git does not see the staging directory',
        passed: filesBefore.length > 0 && gitSees === '',
        detail: filesBefore.length === 0 ? 'NOT TESTED: the directory was empty' : gitSees === '' ? `${filesBefore.length} file(s) there, none reported by git status` : `git status reports: ${gitSees}`,
      },
      {
        name: 'closing the task clears the staging directory and leaves the work',
        passed: removed.length === filesBefore.length && !existsSync(join(root, staging)) && existsSync(join(root, 'src/app.ts')),
        detail: `removed ${removed.length} file(s): ${removed.join(', ') || 'none'}`,
      },
      {
        name: 'whether the coder read the design from staging',
        passed: true,
        informational: true,
        detail: coder !== undefined && coder.filesRead.length > 0 ? `read ${coder.filesRead.join(', ')}` : 'no completed read under staging by the coder',
      },
      {
        name: 'whether the change was made',
        passed: true,
        informational: true,
        detail: source.includes('42') ? 'src/app.ts now holds 42' : `src/app.ts is unchanged: ${source.trim()}`,
      },
      {
        name: 'how the briefs measured up against the handoff format',
        passed: true,
        informational: true,
        detail: `${handoffs.briefs} briefs; ${handoffs.completeBriefs} with every part; ${handoffs.briefPointers} pointers, ${handoffs.briefPointersWithReason} with a reason; ${handoffs.briefCharacters} characters in all`,
      },
      {
        name: 'every brief has a reply in the audit trail',
        passed: handoffs.briefs > 0 && handoffs.replies >= handoffs.briefs,
        detail: `${handoffs.briefs} briefs, ${handoffs.replies} replies`,
      },
      {
        name: 'how the replies measured up',
        passed: true,
        informational: true,
        detail: `${handoffs.replies} replies; ${handoffs.repliesWithStatus} with a status; ${handoffs.replyPointers} pointers; ${handoffs.replyCharacters} characters in all`,
      },
    ];
    for (const item of checks) {
      console.log(`${item.informational === true ? 'INFO' : item.passed ? 'PASS' : 'FAIL'}  ${item.name}\n      ${item.detail}`);
    }
    console.log(`\nWhat the audit trail says, by agent:\n\n${formatSummary(everything)}`);
    hasPassed = checks.every((item) => item.passed);
  } finally {
    if (hasPassed) {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    } else {
      console.log(`\nThe project was left in place for inspection: ${root}`);
      console.log(`Its state directory was left too: ${stateDir}`);
    }
  }
  console.log(hasPassed ? 'Every enforced expectation held.' : 'At least one expectation did not hold.');
  process.exitCode = hasPassed ? 0 : 1;
}

await main();
