/**
 * agents/src/host/telemetry-receiver.ts
 *
 * Receives a host's telemetry on this machine and keeps the part that says
 * what each model call used (issue #87, ADR-015).
 *
 * The host exports OpenTelemetry traces over HTTP as JSON. Each model call is
 * a span named `claude_code.llm_request` that carries its token counts and,
 * when a sub-agent made it, the host's id for that run: the same id every
 * hook is given. Traces are used, not the host's usage events, because on the
 * version this was built against (2.1.159) the events call every custom
 * sub-agent "custom" and carry no id. The host documents an id on the events
 * from 2.1.310, and documents traces as beta:
 * https://code.claude.com/docs/en/monitoring-usage (read 2026-12-16).
 *
 * The spans also carry the account's name, email and ids. Only the fields of
 * a {@link ModelCall} are ever kept.
 *
 * The receiver listens on the loopback address only, on a port the system
 * picks. Any program on this machine can send to it while it runs, the
 * agents' own shell included if the host's sandbox allows it, so its figures
 * are a measurement and not a control.
 */

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ModelCall } from './token-usage.js';

/** The span a host writes for one model call. */
const MODEL_CALL_SPAN = 'claude_code.llm_request';
const TRACES_PATH = '/v1/traces';
/** A batch larger than this is refused, so a bad sender cannot exhaust memory. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** How long requests still arriving get to finish once the receiver is told to stop. */
const CLOSE_GRACE_MS = 2000;

/** A model call before the receiver's owner adds what only it knows. */
export type ReportedCall = Omit<ModelCall, 'issueRef'>;

export interface ReceiverEvents {
  /**
   * A model call was reported. When this throws, the host is told the batch
   * failed and may send it again, so the same call can be given twice, with
   * the same id.
   */
  readonly onCall: (call: ReportedCall) => void;
  /**
   * Something arrived that may hold model calls and could not be read, so a
   * total is now too low. `id` is the same when the same thing is sent again.
   */
  readonly onUnreadable: (id: string) => void;
}

/** What one exported batch says about model calls. */
export interface BatchContents {
  readonly calls: readonly ReportedCall[];
  /** The ids of model calls that the host says succeeded but that lack something a record needs. */
  readonly unreadable: readonly string[];
}

export interface TelemetryReceiver {
  /** Where the host is to send its traces. */
  readonly tracesEndpoint: string;
  /** The address the system says it is listening on. */
  readonly boundAddress: string;
  /**
   * Stop listening. Requests already arriving get a moment to finish; a
   * connection that stays open after it is cut. Everything that arrived, or was
   * cut off, has been told of when this resolves.
   */
  close(): Promise<void>;
}

export async function startTelemetryReceiver({ onCall, onUnreadable }: ReceiverEvents): Promise<TelemetryReceiver> {
  let refusedBatches = 0;
  /** Requests being read. A connection can be gone before its request is dealt with. */
  const inProgress = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const refuse = (status: number): void => {
      refusedBatches += 1;
      onUnreadable(`batch ${refusedBatches}`);
      answer(status);
    };
    const answer = (status: number): void => {
      // The connection is not kept open: an idle one would hold up close().
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      response.end('{}');
    };
    if (request.method !== 'POST' || request.url !== TRACES_PATH) {
      request.resume();
      answer(404);
      return;
    }
    const handled = readBody(request).then(
      (body) => {
        let contents: BatchContents;
        try {
          contents = modelCallsIn(JSON.parse(body));
        } catch {
          refuse(400);
          return;
        }
        try {
          contents.unreadable.forEach(onUnreadable);
          contents.calls.forEach(onCall);
          answer(200);
        } catch {
          answer(503);
        }
      },
      () => refuse(413),
    );
    inProgress.add(handled);
    void handled.finally(() => inProgress.delete(handled));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { address, port } = server.address() as AddressInfo;
  return {
    tracesEndpoint: `http://127.0.0.1:${port}${TRACES_PATH}`,
    boundAddress: address,
    close: async () => {
      await new Promise<void>((resolve) => {
        const cutOff = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
        server.close(() => {
          clearTimeout(cutOff);
          resolve();
        });
      });
      await Promise.all(inProgress);
    },
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error('the batch is too large');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The model calls in one exported batch. Other spans are skipped, and so is a
 * call the host says failed, which carries no token counts.
 */
export function modelCallsIn(batch: unknown): BatchContents {
  const calls: ReportedCall[] = [];
  const unreadable: string[] = [];
  const spans = listAt(batch, 'resourceSpans')
    .flatMap((resource) => listAt(resource, 'scopeSpans'))
    .flatMap((scope) => listAt(scope, 'spans'))
    .map(recordOf)
    .filter((span) => span['name'] === MODEL_CALL_SPAN);
  spans.forEach((span, index) => {
    const attributes = new Map(
      listAt(span, 'attributes').map((attribute) => [recordOf(attribute)['key'], valueOf(recordOf(attribute)['value'])]),
    );
    const call = modelCallOf(span, attributes);
    if (call !== undefined) {
      calls.push(call);
    } else if (attributes.get('success') !== false) {
      unreadable.push(typeof span['spanId'] === 'string' ? span['spanId'] : `call ${index}`);
    }
  });
  return { calls, unreadable };
}

/**
 * The record of one model call, or `undefined` when anything it needs is
 * missing. A missing count is not taken as zero: the host always sends all
 * four, so one that is gone has been renamed, and a zero would hide that.
 */
function modelCallOf(
  span: Readonly<Record<string, unknown>>,
  attributes: ReadonlyMap<unknown, unknown>,
): ReportedCall | undefined {
  const text = (key: string): string | undefined => {
    const value = attributes.get(key);
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const id = span['spanId'];
  const sessionId = text('session.id');
  const input = countOf(attributes.get('input_tokens'));
  const output = countOf(attributes.get('output_tokens'));
  const cacheCreation = countOf(attributes.get('cache_creation_tokens'));
  const cacheRead = countOf(attributes.get('cache_read_tokens'));
  if (
    typeof id !== 'string' ||
    sessionId === undefined ||
    input === undefined ||
    output === undefined ||
    cacheCreation === undefined ||
    cacheRead === undefined
  ) {
    return undefined;
  }

  const hostAgentId = text('agent_id');
  const model = text('model');
  return {
    id,
    timestamp: timestampOf(span['endTimeUnixNano']),
    sessionId,
    ...(hostAgentId !== undefined ? { hostAgentId } : {}),
    ...(model !== undefined ? { model } : {}),
    input,
    output,
    cacheCreation,
    cacheRead,
  };
}

/** The value in an OTLP attribute: `{ stringValue }`, `{ intValue }` and so on. */
function valueOf(value: unknown): unknown {
  return Object.values(recordOf(value))[0];
}

/** A token count. OTLP writes a 64-bit integer as a JSON number or as a string. */
function countOf(value: unknown): number | undefined {
  const count = typeof value === 'string' && value.length > 0 ? Number(value) : value;
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : undefined;
}

function timestampOf(unixNano: unknown): string {
  const milliseconds = Number(unixNano) / 1e6;
  const isUsable = Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds < 8.64e15;
  return new Date(isUsable ? milliseconds : Date.now()).toISOString();
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function listAt(value: unknown, key: string): unknown[] {
  const list = recordOf(value)[key];
  return Array.isArray(list) ? list : [];
}
