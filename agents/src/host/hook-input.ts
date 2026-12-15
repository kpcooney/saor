/**
 * agents/src/host/hook-input.ts
 *
 * Reads the JSON a host harness hands a command hook on stdin and turns it
 * into the one shape the host-layer checks work from.
 *
 * Only the fields the checks use are read; a host adds fields between
 * versions, so everything else is ignored. The two that identify the caller
 * are optional because the host omits them for a session that was not started
 * as a named agent — and a caller without them has no identity, which the
 * scope check treats as a reason to deny, not as a default.
 *
 * See docs/architecture/host-layer-port-map.md Section 4 for which of these
 * fields are documented by the host and which still have to be observed.
 */

import { z } from 'zod/v4';

const hookInputSchema = z.object({
  hook_event_name: z.string(),
  session_id: z.string(),
  cwd: z.string(),
  tool_name: z.string(),
  tool_input: z.unknown().optional(),
  tool_response: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  agent_type: z.string().optional(),
  agent_id: z.string().optional(),
});

/** A tool call as a host hook reports it. */
export interface HostToolCall {
  /** The hook event, e.g. `PreToolUse` or `PostToolUse`. */
  readonly hookEventName: string;
  /** The host's session id. */
  readonly sessionId: string;
  /** The directory the tool call runs in. */
  readonly cwd: string;
  readonly toolName: string;
  /** The tool's arguments, in whatever shape that tool defines. */
  readonly toolInput: unknown;
  /** The tool's result. Present only on events that fire after the tool ran. */
  readonly toolResponse?: unknown;
  /** Joins the events of one tool call. May be absent on older hosts. */
  readonly toolUseId?: string;
  /**
   * The name of the agent making the call: the sub-agent's name, or the name
   * the session was started as. Absent for an unnamed main session.
   */
  readonly agentType?: string;
  /** The host's id for this instance of the agent. */
  readonly agentId?: string;
}

/** Thrown when stdin does not hold a tool-call hook input. */
export class InvalidHookInputError extends Error {
  constructor(message: string) {
    super(`hook input is not valid: ${message}`);
    this.name = 'InvalidHookInputError';
  }
}

/** Parse the text a host wrote to a tool-event hook's stdin. */
export function parseHostToolCall(text: string): HostToolCall {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new InvalidHookInputError(
      `not JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const parsed = hookInputSchema.safeParse(json);
  if (!parsed.success) {
    throw new InvalidHookInputError(z.prettifyError(parsed.error));
  }
  const input = parsed.data;

  return {
    hookEventName: input.hook_event_name,
    sessionId: input.session_id,
    cwd: input.cwd,
    toolName: input.tool_name,
    toolInput: input.tool_input,
    ...(input.tool_response !== undefined ? { toolResponse: input.tool_response } : {}),
    ...(input.tool_use_id !== undefined ? { toolUseId: input.tool_use_id } : {}),
    ...(input.agent_type !== undefined ? { agentType: input.agent_type } : {}),
    ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
  };
}
