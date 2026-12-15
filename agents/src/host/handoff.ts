/**
 * agents/src/host/handoff.ts
 *
 * Reads a brief or a reply against the handoff format
 * (standards/process-standards/handoff-format.md, issue #88, ADR-014) and says
 * how it measures up: which parts are there, how many pointers it carries, and
 * how long it is.
 *
 * It describes; it does not refuse. The audit hook attaches the description to
 * the coordinator's call to a specialist and to the specialist's return, so
 * that after a run the trail shows whether handoffs carried pointers or prose
 * — ADR-014's third test question — without anyone reading a transcript.
 *
 * The reading is deliberately loose about form: a model that writes
 * `**Task**` for `## Task` has still written a task.
 */

/** The parts a brief must have, in order. */
export const BRIEF_SECTIONS = ['Task', 'Boundaries', 'Done when', 'Pointers'] as const;

/** The statuses a reply may give. */
export const REPLY_STATUSES = ['done', 'objection', 'blocked', 'passing', 'failing'] as const;

export interface BriefDescription {
  /** Characters in the brief. A long brief is a sign that content leaked into it. */
  readonly length: number;
  /** The required parts the brief does not have. */
  readonly missingSections: readonly string[];
  /** Pointers under the Pointers heading: a list item naming a path or an issue. */
  readonly pointers: number;
  /** Those of them that say why they are relevant. */
  readonly pointersWithReason: number;
}

export interface ReplyDescription {
  readonly length: number;
  /** The status given, lower-cased, or `undefined` when none of the known ones was. */
  readonly status: string | undefined;
  readonly pointers: number;
}

/** Describe a brief against the format. */
export function describeBrief(brief: string): BriefDescription {
  const sections = sectionsOf(brief);
  const pointers = pointersIn(sections.get('pointers') ?? '');
  return {
    length: brief.length,
    missingSections: BRIEF_SECTIONS.filter((name) => !sections.has(name.toLowerCase())),
    pointers: pointers.length,
    pointersWithReason: pointers.filter((pointer) => pointer.hasReason).length,
  };
}

/** Describe a reply against the format. */
export function describeReply(reply: string): ReplyDescription {
  const sections = sectionsOf(reply);
  const statusText = (sections.get('status') ?? '').toLowerCase();
  const status = REPLY_STATUSES.find((known) => new RegExp(`\\b${known}\\b`).test(statusText));
  return {
    length: reply.length,
    status,
    // A reply that skipped the heading may still list what it wrote.
    pointers: pointersIn(sections.get('pointers') ?? reply).length,
  };
}

/**
 * The text under each heading, keyed by the heading in lower case. A heading
 * is a line that is only a markdown heading or a bold label, optionally ending
 * in a colon: `## Task`, `**Task**`, `**Task:**`. A bold label followed by
 * text on the same line (`**Status**: done`) counts, with that text as the
 * start of its section.
 */
function sectionsOf(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | undefined;
  for (const line of text.split('\n')) {
    const heading =
      /^\s*#{1,6}\s+(.+?)\s*:?\s*$/.exec(line) ?? /^\s*(?:[-*]\s+)?\*\*(.+?):?\*\*\s*:?\s*(.*)$/.exec(line);
    if (heading?.[1] !== undefined) {
      current = heading[1].trim().toLowerCase();
      sections.set(current, heading[2] ?? '');
    } else if (current !== undefined) {
      sections.set(current, `${sections.get(current) ?? ''}\n${line}`);
    }
  }
  return sections;
}

/**
 * The pointers in a block of text: list items that name a path in backticks or
 * an issue number. A reason is whatever follows the pointer after a dash or a
 * colon.
 */
function pointersIn(text: string): { hasReason: boolean }[] {
  return text
    .split('\n')
    .map((line) => /^\s*[-*]\s+(?:`[^`]+`|#\d+)(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ hasReason: /^\s*(?:—|–|-|:)\s*\S/.test(match[1] ?? '') }));
}
