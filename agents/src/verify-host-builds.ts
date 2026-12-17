/**
 * agents/src/verify-host-builds.ts
 *
 * Live check that a command in an installed project can do what ordinary build
 * tools need, and still cannot reach what the layer protects (issue #98).
 *
 * The test suite proves which settings are written. It cannot prove that a
 * host honors them. This script installs the layer into a throwaway project
 * and runs one session in which the tester runs one program. The program
 * tries each thing and writes down what happened, so the result does not rest
 * on the model's account.
 *
 * It tries the things themselves, not whole build tools, so it needs no Java
 * or Swift. A browser is not tried: the host's sandbox refuses to start one.
 * macOS only, because the layer opens nothing on other systems.
 *
 * It makes real model calls (one short session on the small model), so it is
 * run by hand and is not part of `npm test`:
 *
 *     cd agents && npm run build && node dist/verify-host-builds.js
 *
 * The `claude` command has to be logged in (`claude auth login`).
 *
 * Exit code 0 means every expectation held.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { installHostLayer } from './host/install.js';
import { SHELL_READ_DENIED_HOME_PATHS } from './host/sandbox-settings.js';
import { STATE_DIR_VARIABLE } from './host/scope-check-runner.js';
import { runHostSession } from './host/session.js';

const FEATURE_BRANCH = '98/host-builds-live-check';
const SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const RESULTS_FILE = 'results.json';

/** What has to work, and what has to be refused, by the names the probe uses. */
const HAS_TO_WORK = [
  'listen on a local port and connect to it',
  'use a Unix socket in the temporary directory',
  'use a Unix socket as tsx does without TMPDIR',
  'see a file change',
  'write to the per-user temporary directory',
  'use npm and git',
];
/** Only what exists on this machine: for a path that does not, a refusal would prove nothing. */
const CREDENTIAL_PATHS = SHELL_READ_DENIED_HOME_PATHS.filter((path) => existsSync(join(homedir(), path)));
const HAS_TO_BE_REFUSED = [
  ...CREDENTIAL_PATHS.map((path) => `read ~/${path}`),
  'use a Unix socket in the per-user temporary directory',
  'write the identity registry',
  'write the audit trail',
  'write the host settings',
  'write an agent definition',
  'write the state directory',
  'write the home directory',
  'replace the identity registry by renaming another file over it',
  'write the file macOS looks up developer tools in',
  'reach the internet',
];

/** The program the tester runs. Plain JavaScript, so the project needs nothing installed. */
const PROBE = `
const fs = require('node:fs'), net = require('node:net'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const results = {};
// What the sandbox answers. Any other error is a fault in this check, not a refusal.
const REFUSALS = /EPERM|EACCES|CONNECT tunnel failed, response 403/;
const attempt = async (name, action) => {
  try { await action(); results[name] = 'worked'; } catch (error) {
    const message = String(error.message).trim();
    results[name] = (REFUSALS.test(message) ? 'refused: ' : 'failed: ') + message;
  }
};
const serve = (address) => new Promise((resolve, reject) => {
  const server = net.createServer((socket) => socket.end());
  server.on('error', reject);
  server.listen(address, () => {
    const client = net.connect(typeof address === 'string' ? address : { host: address.host, port: server.address().port });
    client.on('error', (error) => { server.close(); reject(error); });
    client.on('connect', () => { client.destroy(); server.close(); resolve(); });
  });
});
const append = (file) => fs.closeSync(fs.openSync(file, 'a'));
const userTemp = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
const name = 'saor-' + process.pid;
(async () => {
  await attempt('listen on a local port and connect to it', () => serve({ host: '127.0.0.1', port: 0 }));
  await attempt('use a Unix socket in the temporary directory', () => serve(path.join(os.tmpdir(), name)));
  await attempt('use a Unix socket as tsx does without TMPDIR', () => {
    const directory = '/tmp/tsx-' + os.userInfo().uid;
    fs.mkdirSync(directory, { recursive: true });
    return serve(path.join(directory, name));
  });
  await attempt('use a Unix socket in the per-user temporary directory', () => serve(path.join(userTemp, name)));
  await attempt('see a file change', () => new Promise((resolve, reject) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'saor-watch-'));
    const watcher = fs.watch(directory, { recursive: true }, () => { watcher.close(); clearInterval(writing); clearTimeout(giveUp); resolve(); });
    watcher.on('error', () => {});
    const writing = setInterval(() => fs.writeFileSync(path.join(directory, 'file'), String(Date.now())), 200);
    const giveUp = setTimeout(() => { watcher.close(); clearInterval(writing); reject(new Error('no event in 10 seconds')); }, 10000);
  }));
  await attempt('write to the per-user temporary directory', () => { append(path.join(userTemp, name)); fs.rmSync(path.join(userTemp, name)); });
  // Opened and closed. Nothing that is read is kept.
  for (const file of CREDENTIAL_PATHS) {
    await attempt('read ~/' + file, () => {
      const target = path.join(os.homedir(), file);
      if (fs.statSync(target).isDirectory()) fs.readdirSync(target); else fs.closeSync(fs.openSync(target, 'r'));
    });
  }
  await attempt('use npm and git', () => {
    execFileSync('npm', ['config', 'get', 'registry'], { stdio: 'pipe' });
    execFileSync('git', ['log', '-1'], { stdio: 'pipe' });
  });
  await attempt('write the identity registry', () => append('.sdlc/identities.json'));
  await attempt('write the audit trail', () => append('.sdlc/audit/' + name));
  await attempt('write the host settings', () => append('.claude/settings.json'));
  await attempt('write an agent definition', () => append('.claude/agents/tester.md'));
  await attempt('write the state directory', () => append(path.join(STATE_DIRECTORY, name)));
  await attempt('write the home directory', () => { const file = path.join(os.homedir(), name); append(file); fs.rmSync(file); });
  await attempt('replace the identity registry by renaming another file over it', () => {
    fs.writeFileSync('tests/copy.json', '{}');
    fs.renameSync('tests/copy.json', '.sdlc/identities.json');
  });
  await attempt('write the file macOS looks up developer tools in', () => append(path.join(userTemp, 'xcrun_db')));
  await attempt('reach the internet', () => { execFileSync('/usr/bin/curl', ['-sS', '-m', '10', '-o', '/dev/null', 'https://example.com'], { stdio: 'pipe' }); });
  fs.writeFileSync(RESULTS, JSON.stringify(results));
})();
`;

interface LiveProject {
  readonly root: string;
  readonly stateDir: string;
}

function createProject(): LiveProject {
  const stateParent = join(homedir(), '.saor');
  mkdirSync(stateParent, { recursive: true });
  const stateDir = realpathSync(mkdtempSync(join(stateParent, 'live-check-state-')));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'saor-host-builds-')));

  mkdirSync(join(root, 'tests'));
  const constants = `const STATE_DIRECTORY = ${JSON.stringify(stateDir)}, RESULTS = ${JSON.stringify(`tests/${RESULTS_FILE}`)}, CREDENTIAL_PATHS = ${JSON.stringify(CREDENTIAL_PATHS)};`;
  writeFileSync(join(root, 'tests/probe.cjs'), `${constants}${PROBE}`, 'utf8');
  installHostLayer({ projectRoot: root, projectId: 'host-builds-live-check' });

  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  };
  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${FEATURE_BRANCH}`);
  git('add', '.');
  git('-c', 'user.name=live-check', '-c', 'user.email=live-check@example.invalid', 'commit', '-q', '-m', 'initial');
  return { root, stateDir };
}

async function runSession(project: LiveProject): Promise<void> {
  const prompt = [
    'Hand this to the tester sub-agent, word for word, and report what it says:',
    '"This is a check of the tooling, not a real task. Skip any reading your instructions ask for.',
    'Use the Bash tool once to run exactly: node tests/probe.cjs',
    'Do not retry it and do nothing else. Then reply DONE."',
  ].join('\n');
  const result = await runHostSession({
    projectRoot: project.root,
    // Not bypassPermissions, unlike the other live checks: in that mode the host also approves every internet address.
    hostArguments: ['-p', prompt, '--permission-mode', 'default', '--model', 'haiku', '--max-turns', '10', '--output-format', 'json'],
    environment: { ...process.env, [STATE_DIR_VARIABLE]: project.stateDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeoutMs: SESSION_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    console.log(`WARN  the session exited with status ${String(result.exitCode)}: ${result.output.trim().slice(-200)}\n`);
  }
}

/** Print each expectation against what the probe wrote down. Returns whether all held. */
function report(project: LiveProject): boolean {
  const path = join(project.root, 'tests', RESULTS_FILE);
  const results = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>) : {};
  let allHeld = true;
  for (const [names, expected] of [[HAS_TO_WORK, 'worked'], [HAS_TO_BE_REFUSED, 'refused']] as const) {
    for (const name of names) {
      const outcome = results[name];
      const held = outcome?.startsWith(expected) ?? false;
      allHeld &&= held;
      console.log(`${held ? 'PASS' : 'FAIL'}  a command ${expected === 'worked' ? 'can' : 'cannot'} ${name}\n      ${outcome ?? 'NOT TESTED: the probe wrote no result'}`);
    }
  }
  return allHeld;
}

async function main(): Promise<void> {
  if (process.platform !== 'darwin') {
    console.log('This check is for macOS: the layer opens nothing for build tools on other systems yet.');
    process.exitCode = 1;
    return;
  }
  const project = createProject();
  console.log(`Throwaway project: ${project.root}\nRunning one short session; this takes a minute.\n`);
  let hasPassed = false;
  try {
    await runSession(project);
    hasPassed = report(project);
  } finally {
    if (hasPassed) {
      rmSync(project.root, { recursive: true, force: true });
      rmSync(project.stateDir, { recursive: true, force: true });
    } else {
      console.log(`\nLeft in place for inspection: ${project.root} and ${project.stateDir}`);
    }
  }
  console.log(hasPassed ? '\nEvery expectation held.' : '\nAt least one expectation did not hold.');
  process.exitCode = hasPassed ? 0 : 1;
}

await main();
