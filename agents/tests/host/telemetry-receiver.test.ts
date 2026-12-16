/**
 * agents/tests/host/telemetry-receiver.test.ts
 *
 * Tests for receiving a host's telemetry: what is read from a batch, and how
 * the receiver answers. Every request here goes over a real loopback socket.
 */

import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';

import { afterEach, describe, expect, it } from 'vitest';

import { modelCallsIn, startTelemetryReceiver, type ReportedCall, type TelemetryReceiver } from '../../src/host/telemetry-receiver.js';
import { modelCallSpan, traceBatch } from '../support/telemetry.js';

describe('modelCallsIn', () => {
  it("reads a sub-agent's call, with the run it belongs to and nothing about the account", () => {
    const batch = traceBatch(modelCallSpan({ spanId: 'a1', run: 'run-coder', input: 3, output: 89, cacheRead: 5, cacheCreation: 8126 }));

    expect(modelCallsIn(batch).calls).toEqual([
      {
        id: 'a1',
        timestamp: new Date(1797432036335).toISOString(),
        sessionId: 'session-1',
        hostAgentId: 'run-coder',
        model: 'claude-haiku-4-5',
        input: 3,
        output: 89,
        cacheRead: 5,
        cacheCreation: 8126,
      },
    ]);
    expect(JSON.stringify(modelCallsIn(batch))).not.toContain('person@example.invalid');
  });

  it('gives a main-session call no run', () => {
    expect(modelCallsIn(traceBatch(modelCallSpan({ spanId: 'a1' }))).calls[0]).not.toHaveProperty('hostAgentId');
  });

  it('reads counts written as strings, which OTLP allows', () => {
    const span = modelCallSpan({ spanId: 'a1' });
    span['attributes'] = [
      { key: 'session.id', value: { stringValue: 'session-1' } },
      { key: 'input_tokens', value: { intValue: '12' } },
      { key: 'output_tokens', value: { intValue: '34' } },
      { key: 'cache_read_tokens', value: { intValue: '0' } },
      { key: 'cache_creation_tokens', value: { intValue: '56' } },
    ];

    expect(modelCallsIn(traceBatch(span)).calls[0]).toMatchObject({ input: 12, output: 34, cacheRead: 0, cacheCreation: 56 });
  });

  it('skips other spans, and a call that the host says failed', () => {
    const failed = modelCallSpan({ spanId: 'a2' });
    failed['attributes'] = [
      { key: 'session.id', value: { stringValue: 'session-1' } },
      { key: 'success', value: { boolValue: false } },
    ];

    expect(modelCallsIn(traceBatch(modelCallSpan({ spanId: 'a1', name: 'claude_code.tool' }), failed))).toEqual({ calls: [], unreadable: [] });
  });

  it.each(['session.id', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'])(
    'calls a successful call unreadable when it has no %s, and does not take the gap for a zero',
    (missing) => {
      const span = modelCallSpan({ spanId: 'a1' });
      span['attributes'] = (span['attributes'] as { key: string }[]).filter(({ key }) => key !== missing);

      const contents = modelCallsIn(traceBatch(span, modelCallSpan({ spanId: 'a2' })));
      expect(contents.unreadable).toEqual(['a1']);
      expect(contents.calls.map((call) => call.id)).toEqual(['a2']);
    },
  );

  it.each([null, 3, [], {}, { resourceSpans: 'no' }, { resourceSpans: [null, { scopeSpans: [{ spans: [null, 7] }] }] }])(
    'finds nothing in %j, and does not throw',
    (batch) => {
      expect(modelCallsIn(batch)).toEqual({ calls: [], unreadable: [] });
    },
  );
});

describe('startTelemetryReceiver', () => {
  let receiver: TelemetryReceiver | undefined;

  afterEach(async () => {
    await receiver?.close();
  });

  const quiet = { onCall: () => undefined, onUnreadable: () => undefined };
  const post = (url: string, body: string) => fetch(url, { method: 'POST', body });
  const batch = JSON.stringify(traceBatch(modelCallSpan({ spanId: 'a1' }), modelCallSpan({ spanId: 'a2' })));

  it('cannot be reached on any other address of this machine', async () => {
    receiver = await startTelemetryReceiver(quiet);
    const port = new URL(receiver.tracesEndpoint).port;
    const others = Object.values(networkInterfaces()).flatMap((each) => each ?? []).filter((each) => each.family === 'IPv4' && !each.internal);
    const reached = await Promise.all(
      others.map(({ address }) => fetch(`http://${address}:${port}/v1/traces`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)),
    );

    expect(reached).not.toContain(true);
    expect(receiver.boundAddress).toBe('127.0.0.1');
  });

  it('gives the address the host is to send to, and hands over each call', async () => {
    const calls: ReportedCall[] = [];
    receiver = await startTelemetryReceiver({ ...quiet, onCall: (call) => calls.push(call) });

    expect(receiver.tracesEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/traces$/);
    expect((await post(receiver.tracesEndpoint, batch)).status).toBe(200);
    expect(calls.map((call) => call.id)).toEqual(['a1', 'a2']);
  });

  it('refuses a body that is not JSON, another path and another method, and goes on working', async () => {
    const calls: ReportedCall[] = [];
    receiver = await startTelemetryReceiver({ ...quiet, onCall: (call) => calls.push(call) });

    expect((await post(receiver.tracesEndpoint, '{ broken')).status).toBe(400);
    expect((await post(receiver.tracesEndpoint.replace('traces', 'logs'), batch)).status).toBe(404);
    expect((await fetch(receiver.tracesEndpoint)).status).toBe(404);
    expect(calls).toEqual([]);
    expect((await post(receiver.tracesEndpoint, batch)).status).toBe(200);
  });

  it('asks for the batch again when a call could not be kept', async () => {
    receiver = await startTelemetryReceiver({
      ...quiet,
      onCall: () => {
        throw new Error('disk full');
      },
    });

    expect((await post(receiver.tracesEndpoint, batch)).status).toBe(503);
  });

  it('tells of a call that lacks a count, and still hands over the others in the batch', async () => {
    const calls: string[] = [];
    const unreadable: string[] = [];
    receiver = await startTelemetryReceiver({ onCall: (call) => calls.push(call.id), onUnreadable: (id) => unreadable.push(id) });
    const renamed = modelCallSpan({ spanId: 'a1' });
    renamed['attributes'] = (renamed['attributes'] as { key: string }[]).filter(({ key }) => key !== 'input_tokens');

    expect((await post(receiver.tracesEndpoint, JSON.stringify(traceBatch(renamed, modelCallSpan({ spanId: 'a2' }))))).status).toBe(200);
    expect({ calls, unreadable }).toEqual({ calls: ['a2'], unreadable: ['a1'] });
  });

  it('tells of a batch it could not read, and of one that is too large', async () => {
    const unreadable: string[] = [];
    receiver = await startTelemetryReceiver({ ...quiet, onUnreadable: (id) => unreadable.push(id) });

    await post(receiver.tracesEndpoint, '{ broken');
    expect(new Set(unreadable).size).toBe(1);
    // The connection may be cut before the sender has finished.
    await post(receiver.tracesEndpoint, ' '.repeat(33 * 1024 * 1024)).catch(() => undefined);
    expect(new Set(unreadable).size).toBe(2);
  });

  it('closes even when a sender never finishes its request, and has told of it by then', { timeout: 30_000 }, async () => {
    const unreadable: string[] = [];
    receiver = await startTelemetryReceiver({ ...quiet, onUnreadable: (id) => unreadable.push(id) });
    const socket = connect(Number(new URL(receiver.tracesEndpoint).port), '127.0.0.1');
    socket.on('error', () => undefined);
    // The answer to "expect" says that the receiver has the request and is waiting for its body.
    socket.write('POST /v1/traces HTTP/1.1\r\nhost: x\r\ncontent-length: 10\r\nexpect: 100-continue\r\n\r\n');
    await new Promise((resolve) => socket.once('data', resolve));

    // Without the cut-off this never resolves, and the test times out.
    await receiver.close();
    expect(unreadable).toHaveLength(1);
    socket.destroy();
  });

  it('stops listening when closed', async () => {
    receiver = await startTelemetryReceiver(quiet);
    const { tracesEndpoint } = receiver;
    await receiver.close();

    await expect(post(tracesEndpoint, batch)).rejects.toThrow();
  });
});
