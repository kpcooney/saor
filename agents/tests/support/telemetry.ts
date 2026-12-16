/**
 * agents/tests/support/telemetry.ts
 *
 * Builds telemetry batches in the shape a host sends them: OTLP traces as
 * JSON, taken from a real session on host version 2.1.159 and cut down.
 */

export interface SpanOptions {
  readonly spanId: string;
  readonly sessionId?: string;
  /** The host's id for a sub-agent's run. Absent for the main session. */
  readonly run?: string;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheCreation?: number;
  readonly name?: string;
}

const text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const int = (key: string, intValue: number | string) => ({ key, value: { intValue } });

/** One span as a host writes it for a model call, account details included. */
export function modelCallSpan(options: SpanOptions): Record<string, unknown> {
  return {
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: options.spanId,
    name: options.name ?? 'claude_code.llm_request',
    endTimeUnixNano: '1797432036335000000',
    attributes: [
      text('user.email', 'person@example.invalid'),
      text('user.account_id', 'account-1'),
      text('session.id', options.sessionId ?? 'session-1'),
      text('model', 'claude-haiku-4-5'),
      ...(options.run !== undefined ? [text('agent_id', options.run)] : []),
      int('input_tokens', options.input ?? 10),
      int('output_tokens', options.output ?? 100),
      int('cache_read_tokens', options.cacheRead ?? 0),
      int('cache_creation_tokens', options.cacheCreation ?? 0),
    ],
  };
}

/** A batch holding the given spans. */
export function traceBatch(...spans: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { resourceSpans: [{ resource: {}, scopeSpans: [{ scope: {}, spans }] }] };
}
