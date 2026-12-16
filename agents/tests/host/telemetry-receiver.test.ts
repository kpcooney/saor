/**
 * agents/tests/host/telemetry-receiver.test.ts
 *
 * Tests for receiving a host's telemetry: what is read from a batch, and how
 * the receiver answers. Every request here goes over a real loopback socket.
 */

import { networkInterfaces } from 'node:os';

import { afterEach, describe, expect, it } from 'vitest';

import { modelCallsIn, startTelemetryReceiver, type ReportedCall, type TelemetryReceiver } from '../../src/host/telemetry-receiver.js';
import { modelCallSpan, traceBatch } from '../support/telemetry.js';

describe('modelCallsIn', () => {
  it("reads a sub-agent's call, with the run it belongs to and nothing about the account", () => {
    const batch = traceBatch(modelCallSpan({ spanId: 'a1', run: 'run-coder', input: 3, output: 89, cacheRead: 5, cacheCreation: 8126 }));

    expect(modelCallsIn(batch)).toEqual([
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
    expect(modelCallsIn(traceBatch(modelCallSpan({ spanId: 'a1' })))[0]).not.toHaveProperty('hostAgentId');
  });

  it('reads counts written as strings, which OTLP allows', () => {
    const span = modelCallSpan({ spanId: 'a1' });
    span['attributes'] = [
      { key: 'session.id', value: { stringValue: 'session-1' } },
      { key: 'input_tokens', value: { intValue: '12' } },
      { key: 'output_tokens', value: { intValue: '34' } },
    ];

    expect(modelCallsIn(traceBatch(span))[0]).toMatchObject({ input: 12, output: 34, cacheRead: 0, cacheCreation: 0 });
  });

  it('skips other spans, and a call that failed before the model answered', () => {
    const failed = modelCallSpan({ spanId: 'a2' });
    failed['attributes'] = [{ key: 'session.id', value: { stringValue: 'session-1' } }];

    expect(modelCallsIn(traceBatch(modelCallSpan({ spanId: 'a1', name: 'claude_code.tool' }), failed))).toEqual([]);
  });

  it.each([null, 3, [], {}, { resourceSpans: 'no' }, { resourceSpans: [null, { scopeSpans: [{ spans: [null, 7] }] }] }])(
    'finds nothing in %j, and does not throw',
    (batch) => {
      expect(modelCallsIn(batch)).toEqual([]);
    },
  );
});

describe('startTelemetryReceiver', () => {
  let receiver: TelemetryReceiver | undefined;

  afterEach(async () => {
    await receiver?.close();
  });

  const post = (url: string, body: string) => fetch(url, { method: 'POST', body });
  const batch = JSON.stringify(traceBatch(modelCallSpan({ spanId: 'a1' }), modelCallSpan({ spanId: 'a2' })));

  it('cannot be reached on any other address of this machine', async () => {
    receiver = await startTelemetryReceiver(() => undefined);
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
    receiver = await startTelemetryReceiver((call) => calls.push(call));

    expect(receiver.tracesEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/traces$/);
    expect((await post(receiver.tracesEndpoint, batch)).status).toBe(200);
    expect(calls.map((call) => call.id)).toEqual(['a1', 'a2']);
  });

  it('refuses a body that is not JSON, another path and another method, and goes on working', async () => {
    const calls: ReportedCall[] = [];
    receiver = await startTelemetryReceiver((call) => calls.push(call));

    expect((await post(receiver.tracesEndpoint, '{ broken')).status).toBe(400);
    expect((await post(receiver.tracesEndpoint.replace('traces', 'logs'), batch)).status).toBe(404);
    expect((await fetch(receiver.tracesEndpoint)).status).toBe(404);
    expect(calls).toEqual([]);
    expect((await post(receiver.tracesEndpoint, batch)).status).toBe(200);
  });

  it('asks for the batch again when a call could not be kept', async () => {
    receiver = await startTelemetryReceiver(() => {
      throw new Error('disk full');
    });

    expect((await post(receiver.tracesEndpoint, batch)).status).toBe(503);
  });

  it('stops listening when closed', async () => {
    receiver = await startTelemetryReceiver(() => undefined);
    const { tracesEndpoint } = receiver;
    await receiver.close();

    await expect(post(tracesEndpoint, batch)).rejects.toThrow();
  });
});
