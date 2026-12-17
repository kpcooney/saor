/**
 * agents/tests/host/session.test.ts
 *
 * Tests for starting a host session with its token use recorded. The host is a
 * small Node program standing in for `claude`: it is a real process, and it
 * sends real telemetry to the receiver it is pointed at.
 */

import { existsSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runHostSession, type HostSessionOptions } from '../../src/host/session.js';
import { readUsage } from '../../src/host/token-usage.js';
import { createHostProject, type HostProject } from '../support/host-project.js';
import { modelCallSpan, traceBatch } from '../support/telemetry.js';

describe('runHostSession', () => {
  let project: HostProject;

  beforeEach(() => {
    project = createHostProject({ ignoreLayerState: true });
  });

  afterEach(() => {
    project?.remove();
  });

  /** Run a session whose host is the given program text. */
  function run(program: string, overrides: Partial<HostSessionOptions> = {}) {
    const path = project.pathOf('.sdlc/host.mjs');
    writeFileSync(path, program);
    return runHostSession({
      projectRoot: project.root,
      hostArguments: [],
      environment: process.env,
      hostCommand: [process.execPath, path],
      stdio: 'pipe',
      ...overrides,
    });
  }

  const send = (...spans: Record<string, unknown>[]): string =>
    `const send = (body) => fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, { method: 'POST', body });
     await send(${JSON.stringify(JSON.stringify(traceBatch(...spans)))});`;

  it('records each call the host reports, with the issue of the checked-out branch', async () => {
    const result = await run(send(modelCallSpan({ spanId: 'a1', run: 'run-coder', output: 7 }), modelCallSpan({ spanId: 'a2' })));

    expect(result).toMatchObject({ exitCode: 0, callsRecorded: 2 });
    expect(readUsage(project.root).calls).toEqual([
      expect.objectContaining({ id: 'a1', hostAgentId: 'run-coder', output: 7, issueRef: '#86' }),
      expect.objectContaining({ id: 'a2', issueRef: '#86' }),
    ]);
  });

  it('removes the days of the audit trail past the limit before the host starts', async () => {
    project.write('.sdlc/audit/2020-01-01.jsonl', '{}\n');
    const result = await run(`import { existsSync } from 'node:fs'; console.log(existsSync('.sdlc/audit/2020-01-01.jsonl'));`);

    expect(result.output.trim()).toBe('false');
  });

  it('starts the host when the trail cannot be pruned', async () => {
    project.write('.sdlc/audit/2020-01-01.jsonl', '{}\n');
    project.write('.saor/config.json', '{"auditRetentionDays": "soon"}');

    expect(await run('')).toMatchObject({ exitCode: 0 });
    expect(existsSync(project.pathOf('.sdlc/audit/2020-01-01.jsonl'))).toBe(true);
  });

  it('gives each call the issue checked out when it was reported, when a session changes branch', async () => {
    const result = await run(
      `import { execFileSync } from 'node:child_process';
       { ${send(modelCallSpan({ spanId: 'a1' }))} }
       execFileSync('git', ['checkout', '-q', '-b', '99/next-task']);
       { ${send(modelCallSpan({ spanId: 'a2' }))} }`,
    );

    expect(result).toMatchObject({ exitCode: 0, callsRecorded: 2 });
    expect(readUsage(project.root).calls.map((call) => [call.id, call.issueRef])).toEqual([['a1', '#86'], ['a2', '#99']]);
  });

  it("points the host's traces at the receiver over the person's own settings, and leaves their other telemetry alone", async () => {
    const result = await run(
      `console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => /^OTEL_|TELEMETRY/.test(name)))))`,
      {
        environment: {
          PATH: process.env['PATH'],
          CLAUDE_CODE_ENABLE_TELEMETRY: '1',
          OTEL_TRACES_EXPORTER: 'console',
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://collector.example.test/v1/traces',
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
          OTEL_TRACES_EXPORT_INTERVAL: '60000',
          OTEL_TRACES_SAMPLER: 'always_off',
          OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip',
          OTEL_METRICS_EXPORTER: 'otlp',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
        },
      },
    );

    expect(JSON.parse(result.output)).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1\/traces$/),
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
      OTEL_TRACES_EXPORT_INTERVAL: '1000',
      OTEL_TRACES_SAMPLER: 'always_on',
      OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'none',
      OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
    });
  });

  it('counts a call once when the host sends its batch twice', async () => {
    const batch = send(modelCallSpan({ spanId: 'a1' }));
    const result = await run(`{ ${batch} } { ${batch} }`);

    expect(result.callsRecorded).toBe(1);
    expect(readUsage(project.root).calls).toHaveLength(1);
  });

  it('starts the host in the project as the coordinator, with telemetry on and the rest of the environment kept', async () => {
    const result = await run(
      `console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), telemetry: process.env.CLAUDE_CODE_ENABLE_TELEMETRY, kept: process.env.KEPT }))`,
      { hostArguments: ['-p', 'hello'], environment: { ...process.env, KEPT: 'yes' } },
    );

    expect(JSON.parse(result.output)).toEqual({
      cwd: project.root,
      argv: ['--settings', expect.any(String), '--agent', 'coordinator', '-p', 'hello'],
      telemetry: '1',
      kept: 'yes',
    });
  });

  it.each([[['--agent', 'other']], [['--agent=other']]])('leaves the agent alone when the arguments %j name one', async (hostArguments) => {
    const result = await run('console.log(JSON.stringify(process.argv.slice(2)))', { hostArguments });

    expect(JSON.parse(result.output)).toEqual(['--settings', expect.any(String), ...hostArguments]);
  });

  it('passes on the exit code of a host that fails, and says that nothing was recorded', async () => {
    expect(await run('process.exit(3)')).toEqual({ exitCode: 3, output: '', callsRecorded: 0, reportsLost: 0 });
  });

  it('gives the telemetry settings as host settings too, where they win over the person\'s own', async () => {
    const result = await run(
      `const [flag, settings] = process.argv.slice(2);
       const { env } = JSON.parse(settings);
       console.log(JSON.stringify({ flag, count: Object.keys(env).length, same: Object.entries(env).every(([name, value]) => process.env[name] === value) }));`,
    );

    expect(JSON.parse(result.output)).toEqual({ flag: '--settings', count: 8, same: true });
  });

  it.each([[['--settings', '{}']], [['--settings={}']]])('refuses %j, which would replace its own', async (hostArguments) => {
    await expect(run('', { hostArguments })).rejects.toThrow('--settings cannot be passed on');
  });

  it('does not start a metrics or logs export the person had switched off', async () => {
    const program = 'console.log(process.env.OTEL_METRICS_EXPORTER, process.env.OTEL_LOGS_EXPORTER)';
    const exporters = { PATH: process.env['PATH'], OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp' };

    expect((await run(program, { environment: exporters })).output.trim()).toBe('none none');
    expect((await run(program, { environment: { ...exporters, CLAUDE_CODE_ENABLE_TELEMETRY: '0' } })).output.trim()).toBe('none none');
    expect((await run(program, { environment: { ...exporters, CLAUDE_CODE_ENABLE_TELEMETRY: '1' } })).output.trim()).toBe('otlp otlp');
  });

  it('keeps the traces off a proxy, and keeps the exceptions the person already has', async () => {
    const program = 'console.log(process.env.NO_PROXY, process.env.no_proxy)';
    const given = { PATH: process.env['PATH'], HTTPS_PROXY: 'http://proxy.example.test' };

    expect((await run(program, { environment: given })).output.trim()).toBe('127.0.0.1 127.0.0.1');
    expect((await run(program, { environment: { ...given, no_proxy: 'internal.test' } })).output.trim()).toBe(
      'internal.test,127.0.0.1 internal.test,127.0.0.1',
    );
  });

  it('says how much was lost, and leaves a note of it in the record, when some reports cannot be read', async () => {
    const result = await run(`${send(modelCallSpan({ spanId: 'a1' }))} await send('{ broken'); await send('also broken');`);

    expect(result).toMatchObject({ callsRecorded: 1, reportsLost: 2 });
    expect(readUsage(project.root).gaps).toEqual([{ missing: 2, timestamp: expect.any(String), issueRef: '#86' }]);
  });

  it('counts a batch that the host did not finish sending before it ended', async () => {
    const result = await run(
      `import { connect } from 'node:net';
       const { port } = new URL(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
       const socket = connect(Number(port), '127.0.0.1');
       socket.write('POST /v1/traces HTTP/1.1\\r\\nhost: x\\r\\ncontent-length: 10\\r\\nexpect: 100-continue\\r\\n\\r\\n{');
       socket.once('data', () => process.exit(0));`,
    );

    expect(result).toMatchObject({ callsRecorded: 0, reportsLost: 1 });
    expect(readUsage(project.root).gaps).toHaveLength(1);
  });

  it('notes what was lost under the issue checked out at the time', async () => {
    const result = await run(
      `import { execFileSync } from 'node:child_process';
       ${send(modelCallSpan({ spanId: 'a1' }))}
       await send('{ broken');
       execFileSync('git', ['checkout', '-q', '-b', '99/next-task']);
       await send('{ broken');
       await send('{ broken');`,
    );

    expect(result.reportsLost).toBe(3);
    expect(readUsage(project.root).gaps.map((gap) => [gap.issueRef, gap.missing])).toEqual([['#86', 1], ['#99', 2]]);
  });

  it('counts nothing as lost when a call is written on the second try', async () => {
    const batch = send(modelCallSpan({ spanId: 'a1' }));
    project.write('.sdlc/audit/usage', 'in the way');
    const result = await run(`import { rmSync } from 'node:fs'; { ${batch} } rmSync('.sdlc/audit/usage'); { ${batch} }`);

    expect(result).toEqual({ exitCode: 0, output: '', callsRecorded: 1, reportsLost: 0 });
    expect(readUsage(project.root).gaps).toEqual([]);
  });

  it('says why when a call cannot be written down, and lets the session finish', async () => {
    project.write('.sdlc/audit/usage', 'in the way');

    const result = await run(`${send(modelCallSpan({ spanId: 'a1' }))} console.log('finished');`);

    expect(result).toMatchObject({ exitCode: 0, callsRecorded: 0, reportsLost: 1 });
    expect(result.output).toContain('finished');
    expect(result.recordingError).toBeTruthy();
  });

  it('throws when the host cannot be started', async () => {
    await expect(run('', { hostCommand: ['/no/such/host'] })).rejects.toThrow('could not run /no/such/host');
  });
});
