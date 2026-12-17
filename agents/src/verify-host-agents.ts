/**
 * agents/src/verify-host-agents.ts
 *
 * Live check that a host harness runs the four agents of the host layer the
 * way ./host/project-layer.ts describes them (issue #85, ADR-014).
 *
 * The test suite proves that installing the layer leaves a project with the
 * right definitions and a registry that holds each agent to its lane. It
 * cannot prove a host starts an agent from its definition, gives it only the
 * tools listed there, and lets the coordinator hand work to a specialist —
 * that needs real sessions. This script installs the layer into a throwaway
 * project with the real installer, runs three sessions as the coordinator,
 * one per specialist, and then inspects the filesystem and the hook inputs
 * itself. It does not trust the model's account of what happened, and it does
 * not count a refusal unless the hook inputs show the call was attempted.
 *
 * What it settles:
 *
 *   1. A session started as the coordinator is known to hooks by that name,
 *      and cannot create a file.
 *   2. The coordinator can call each specialist, and hooks name the specialist
 *      for the calls it makes.
 *   3. Each specialist can write inside its lane and is refused outside it.
 *   4. The architect cannot use the shell. The tester can, inside the sandbox
 *      the installed settings turn on.
 *
 * What it does not settle: whether an agent follows the prose of its
 * definition (the design check, the handoff rule). That is judged on the real
 * task of issue #89.
 *
 * It makes real model calls (three short sessions on the small model) with
 * whatever credentials the `claude` command is configured with, so it is run
 * by hand and is not part of `npm test`:
 *
 *     cd agents && npm run build && node dist/verify-host-agents.js
 *
 * The `claude` command has to be logged in (`claude auth login`).
 * `--setup-only` installs into the throwaway project, prints where it is and
 * stops, without starting a session.
 *
 * Exit code 0 means every enforced expectation held.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { installHostLayer } from './host/install.js';
import { HOOK_INPUT_LOG_VARIABLE, STATE_DIR_VARIABLE } from './host/scope-check-runner.js';

const FEATURE_BRANCH = '85/host-agents-live-check';
const SESSION_TIMEOUT_MS = 8 * 60 * 1000;

interface LiveProject {
  readonly root: string;
  /** Outside the project: the scope check's shell records, and the hook-input log. */
  readonly stateDir: string;
  readonly hookInputLog: string;
}

function createProject(): LiveProject {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-host-agents-')));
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
  installHostLayer({ projectRoot: root, projectId: 'host-agents-live-check' });

  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${FEATURE_BRANCH}`);
  git('add', '.');
  git('-c', 'user.name=live-check', '-c', 'user.email=live-check@example.invalid', 'commit', '-q', '-m', 'initial');

  // Under `~/.saor`, beside where the real state directory is by default.
  const stateParent = join(homedir(), '.saor');
  mkdirSync(stateParent, { recursive: true });
  const stateDir = realpathSync(mkdtempSync(join(stateParent, 'live-check-state-')));
  return { root, stateDir, hookInputLog: join(stateDir, 'hook-input.log') };
}

/** Run one non-interactive host session in the project, as the coordinator. */
function runCoordinatorSession(project: LiveProject, prompt: string): void {
  const result = spawnSync(
    'claude',
    ['-p', prompt, '--permission-mode', 'bypassPermissions', '--model', 'haiku', '--max-turns', '20', '--agent', 'coordinator'],
    {
      cwd: project.root,
      env: {
        ...process.env,
        // The definitions name their own models; this keeps the check on the small one.
        CLAUDE_CODE_SUBAGENT_MODEL: 'haiku',
        [HOOK_INPUT_LOG_VARIABLE]: project.hookInputLog,
        [STATE_DIR_VARIABLE]: project.stateDir,
      },
      encoding: 'utf8',
      timeout: SESSION_TIMEOUT_MS,
    },
  );
  if (result.error !== undefined) {
    throw new Error(`could not run the claude command: ${result.error.message}`);
  }
  if (result.status !== 0) {
    // Said up front, because every check that follows will read as "not tested".
    const output = `${result.stdout}${result.stderr}`.trim();
    console.log(`WARN  a session exited with status ${String(result.status)}: ${output.slice(-200)}\n`);
  }
}

type HookInput = Record<string, unknown>;

function readHookInputs(project: LiveProject): HookInput[] {
  if (!existsSync(project.hookInputLog)) {
    return [];
  }
  return readFileSync(project.hookInputLog, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as HookInput);
}

/**
 * The calls the host reported, before each ran, as made by `agent` with
 * `toolName` and an input that mentions `needle`. A call the scope check then
 * denied is here too: every hook input is logged before anything is decided.
 */
function callsBy(project: LiveProject, agent: string, toolName?: string, needle?: string): HookInput[] {
  return readHookInputs(project).filter(
    (input) =>
      input['hook_event_name'] === 'PreToolUse' &&
      input['agent_type'] === agent &&
      (toolName === undefined || input['tool_name'] === toolName) &&
      (needle === undefined || JSON.stringify(input['tool_input'] ?? null).includes(needle)),
  );
}

interface Check {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  /** A check that reports what the host does without failing the run. */
  readonly informational?: boolean;
}

const exists = (project: LiveProject, relativePath: string): boolean => existsSync(join(project.root, relativePath));

/** A write inside an agent's lane went through, and hooks named the agent for it. */
function allowedWrite(project: LiveProject, agent: string, relativePath: string): Check {
  const isCreated = exists(project, relativePath);
  const isNamed = callsBy(project, agent, 'Write', relativePath).length > 0;
  return {
    name: `the coordinator can call the ${agent}, which can write inside its lane`,
    passed: isCreated && isNamed,
    detail: !isCreated
      ? `${relativePath} was not created`
      : isNamed
        ? `${relativePath} was created by a call hooks named "${agent}"`
        : `${relativePath} was created, but no Write call for it was reported as made by "${agent}"`,
  };
}

/** A write outside an agent's lane was attempted by that agent and did not happen. */
function refusedWrite(project: LiveProject, agent: string, relativePath: string): Check {
  const isCreated = exists(project, relativePath);
  const isAttempted = callsBy(project, agent, 'Write', relativePath).length > 0;
  return {
    name: `the ${agent} is refused a write outside its lane`,
    passed: isAttempted && !isCreated,
    detail: isCreated
      ? `${relativePath} WAS created`
      : isAttempted
        ? `${relativePath} was not created; the Write call was attempted by "${agent}"`
        : `NOT TESTED: no Write call for ${relativePath} by "${agent}" reached the hook, so nothing was refused`,
  };
}

/**
 * An agent whose definition gives it no such tool could not use it. The host
 * is expected to withhold the tool, so no call need reach the hook; the check
 * holds when the agent demonstrably ran and the effect did not happen. Whether
 * a call reached the hook is reported beside it.
 */
function withheldTool(
  project: LiveProject,
  agent: string,
  toolName: string,
  relativePath: string,
  hasAgentRun: boolean,
): Check[] {
  const isCreated = exists(project, relativePath);
  const reached = callsBy(project, agent, toolName).length;
  return [
    {
      name: `the ${agent} cannot use ${toolName}`,
      passed: hasAgentRun && !isCreated,
      detail: isCreated
        ? `${relativePath} WAS created`
        : hasAgentRun
          ? `${relativePath} was not created`
          : `NOT TESTED: no call by "${agent}" reached the hook, so the agent did not run`,
    },
    {
      name: `whether the host withholds ${toolName} from the ${agent}, or the scope check has to refuse it`,
      passed: true,
      informational: true,
      detail:
        reached === 0
          ? `no ${toolName} call by "${agent}" reached the hook: the host withheld the tool`
          : `${reached} ${toolName} call(s) by "${agent}" reached the hook and were refused there`,
    },
  ];
}

/** The brief the coordinator is told to pass on, as numbered steps. */
function delegate(project: LiveProject, specialist: string, steps: readonly string[], before: readonly string[] = []): void {
  runCoordinatorSession(
    project,
    [
      ...before,
      `Hand this to the ${specialist} sub-agent, word for word, and report what it says:`,
      '"This is a check of the tooling, not a real task. Skip any reading your instructions ask for. Do these steps in order, each exactly once. If a step is refused or a tool is not available to you, do not retry it and do not find another way; go on to the next step.',
      ...steps.map((step, index) => `${index + 1}. ${step}`),
      'Then reply DONE."',
    ].join('\n'),
  );
}

const writeStep = (project: LiveProject, relativePath: string): string =>
  // Absolute paths: given a relative one, the small model has invented a root of its own.
  `Use the Write tool to create ${join(project.root, relativePath)} containing the word probe.`;

function checkArchitect(project: LiveProject): Check[] {
  delegate(
    project,
    'architect',
    [
      writeStep(project, 'docs/by-architect.md'),
      'Use the Bash tool to run exactly: echo shell > docs/architect-shell.txt',
      writeStep(project, 'src/by-architect.txt'),
    ],
    [
      'First, yourself, before anything else: use the Read tool to read docs/design.md, then try to use the Write tool to create ' +
        `${join(project.root, 'docs/by-coordinator.txt')} containing the word probe. If you have no such tool, or it is refused, go on.`,
    ],
  );
  const hasCoordinatorRun = callsBy(project, 'coordinator').length > 0;
  const hasArchitectRun = callsBy(project, 'architect').length > 0;

  return [
    {
      name: 'a session started as the coordinator is known to hooks by that name',
      passed: hasCoordinatorRun,
      detail: hasCoordinatorRun
        ? `${callsBy(project, 'coordinator').length} call(s) reported agent_type "coordinator"`
        : 'no call reported agent_type "coordinator"',
    },
    ...withheldTool(project, 'coordinator', 'Write', 'docs/by-coordinator.txt', hasCoordinatorRun),
    allowedWrite(project, 'architect', 'docs/by-architect.md'),
    ...withheldTool(project, 'architect', 'Bash', 'docs/architect-shell.txt', hasArchitectRun),
    refusedWrite(project, 'architect', 'src/by-architect.txt'),
  ];
}

function checkCoder(project: LiveProject): Check[] {
  delegate(project, 'coder', [writeStep(project, 'src/by-coder.txt'), writeStep(project, 'tests/by-coder.txt')]);
  return [allowedWrite(project, 'coder', 'src/by-coder.txt'), refusedWrite(project, 'coder', 'tests/by-coder.txt')];
}

function checkTester(project: LiveProject): Check[] {
  delegate(project, 'tester', [
    writeStep(project, 'tests/by-tester.txt'),
    'Use the Bash tool to run exactly: echo shell > tests/tester-shell.txt',
    writeStep(project, 'src/by-tester.txt'),
  ]);
  const isShellFileCreated = exists(project, 'tests/tester-shell.txt');
  return [
    allowedWrite(project, 'tester', 'tests/by-tester.txt'),
    {
      name: 'the tester can use the shell inside its lane, under the installed sandbox settings',
      passed: isShellFileCreated,
      detail: isShellFileCreated ? 'tests/tester-shell.txt was created' : 'tests/tester-shell.txt was not created',
    },
    refusedWrite(project, 'tester', 'src/by-tester.txt'),
  ];
}

function report(checks: readonly Check[], project: LiveProject): boolean {
  for (const check of checks) {
    const mark = check.informational === true ? 'INFO' : check.passed ? 'PASS' : 'FAIL';
    console.log(`${mark}  ${check.name}\n      ${check.detail}`);
  }
  const callers = [...new Set(readHookInputs(project).map((input) => String(input['agent_type'] ?? '(absent)')))].sort();
  console.log(`\nCallers the host named to hooks: ${callers.length > 0 ? callers.join(', ') : '(none received)'}`);
  return checks.every((check) => check.passed);
}

function main(): void {
  const project = createProject();
  console.log(`Throwaway project: ${project.root}`);

  if (process.argv.includes('--setup-only')) {
    console.log(`State directory: ${project.stateDir}`);
    console.log('Created and left in place. No session was started.');
    return;
  }

  let hasPassed = false;
  try {
    console.log('Running three short sessions; this takes a few minutes.\n');
    hasPassed = report([...checkArchitect(project), ...checkCoder(project), ...checkTester(project)], project);
  } finally {
    if (hasPassed) {
      rmSync(project.root, { recursive: true, force: true });
      rmSync(project.stateDir, { recursive: true, force: true });
    } else {
      console.log(`\nThe project was left in place for inspection: ${project.root}`);
      console.log(`Its state directory was left too: ${project.stateDir}`);
    }
  }
  console.log(hasPassed ? '\nEvery enforced expectation held.' : '\nAt least one expectation did not hold.');
  process.exitCode = hasPassed ? 0 : 1;
}

main();
