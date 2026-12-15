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
  return {
    length: reply.length,
    status: statusOf(sections.get('status') ?? ''),
    // A reply that skipped the heading may still list what it wrote.
    pointers: pointersIn(sections.get('pointers') ?? reply).length,
  };
}

/**
 * The status a reply gives: the first word under its Status heading, when that
 * word is one the format names. The format asks for one word, so anything
 * after it is explanation: "blocked — the design is not done" is `blocked`,
 * and "not done" is no status at all.
 */
function statusOf(statusText: string): string | undefined {
  const firstWord = /[a-z]+/i.exec(statusText)?.[0]?.toLowerCase();
  return REPLY_STATUSES.find((known) => known === firstWord);
}

/** Lines longer than this are not read for a heading or a pointer: neither is ever that long. */
const MAX_LINE_LENGTH = 500;

/**
 * The text under each heading, keyed by the heading in lower case. A heading
 * is a markdown heading (`## Task`) or a line that opens with a bold label
 * (`**Task**`, `**Task:**`, `- **Status**: done`), with whatever follows the
 * label on that line as the start of its section.
 *
 * Read with plain string operations, not one pattern per line: the text comes
 * from a model, and a pattern that backtracks on a long run of spaces would
 * hold the audit hook past its timeout.
 */
function sectionsOf(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | undefined;
  for (const line of text.split('\n')) {
    const heading = line.length <= MAX_LINE_LENGTH ? headingOf(line.trim()) : undefined;
    if (heading !== undefined) {
      current = heading.name;
      sections.set(current, heading.rest);
    } else if (current !== undefined) {
      sections.set(current, `${sections.get(current) ?? ''}\n${line}`);
    }
  }
  return sections;
}

/** The heading a trimmed line is, with the text after it on the same line, or `undefined`. */
function headingOf(line: string): { name: string; rest: string } | undefined {
  if (line.startsWith('#')) {
    const title = line.replace(/^#+/, '');
    // A markdown heading needs a space after its marks; `#88` is an issue, not a heading.
    return title.startsWith(' ') ? named(title, '') : undefined;
  }
  const afterBullet = line.startsWith('- ') || line.startsWith('* ') ? line.slice(2).trimStart() : line;
  if (!afterBullet.startsWith('**')) {
    return undefined;
  }
  const close = afterBullet.indexOf('**', 2);
  if (close < 0) {
    return undefined;
  }
  const rest = afterBullet.slice(close + 2).trimStart();
  return named(afterBullet.slice(2, close), rest.startsWith(':') ? rest.slice(1).trimStart() : rest);
}

function named(title: string, rest: string): { name: string; rest: string } | undefined {
  const trimmed = title.trim();
  const name = (trimmed.endsWith(':') ? trimmed.slice(0, -1) : trimmed).trim().toLowerCase();
  return name.length > 0 ? { name, rest } : undefined;
}

/**
 * The pointers in a block of text: list items that name a path in backticks or
 * an issue number. A reason is whatever follows the pointer after a dash or a
 * colon.
 */
function pointersIn(text: string): { hasReason: boolean }[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length <= MAX_LINE_LENGTH)
    .map((line) => /^[-*] +(?:`[^`]+`|#\d+)(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ hasReason: /^(?:—|–|-|:) *\S/.test((match[1] ?? '').trimStart()) }));
}
