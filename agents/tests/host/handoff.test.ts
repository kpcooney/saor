/**
 * agents/tests/host/handoff.test.ts
 *
 * Tests for reading a brief or a reply against the handoff format.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { describeBrief, describeReply } from '../../src/host/handoff.js';

const STANDARD = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'standards', 'process-standards', 'handoff-format.md'),
  'utf8',
);
/** The fenced examples in the standard, in order: a brief, then a reply. */
const EXAMPLES = [...STANDARD.matchAll(/```\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');

const BRIEF = [
  '## Task',
  'Add the staging directory. Issue #88.',
  '## Boundaries',
  'In: plain files. Out: a database.',
  '## Done when',
  '- The directory is created and cleared in a sample task.',
  '## Pointers',
  '- `docs/adr/014-host-harness-strategy.md` — sets the rule',
  '- #88: the acceptance criteria',
  '- `src/host/staging.ts`',
].join('\n');

describe('describeBrief', () => {
  it('finds every part of a brief in the format, and counts its pointers and their reasons', () => {
    expect(describeBrief(BRIEF)).toEqual({ length: BRIEF.length, missingSections: [], pointers: 3, pointersWithReason: 2 });
  });

  it('accepts the example brief the standard itself gives', () => {
    expect(describeBrief(EXAMPLES[0] ?? '')).toMatchObject({ missingSections: [], pointers: 2, pointersWithReason: 2 });
  });

  it('names the parts a brief leaves out', () => {
    const brief = '## Task\nDo the thing.\n## Pointers\n- `a.md` — why';

    expect(describeBrief(brief).missingSections).toEqual(['Boundaries', 'Done when']);
  });

  it('reads a bold label as a heading', () => {
    const brief = '**Task:** do it\n**Boundaries**\nnone\n**Done when:**\n- it works\n**Pointers**\n- `a.md` - why';

    expect(describeBrief(brief)).toMatchObject({ missingSections: [], pointers: 1, pointersWithReason: 1 });
  });

  it('counts a brief of plain prose as having no parts and no pointers', () => {
    const prose = 'Please implement the design we discussed. The architect said to use files in `src/host`.';

    expect(describeBrief(prose)).toEqual({
      length: prose.length,
      missingSections: ['Task', 'Boundaries', 'Done when', 'Pointers'],
      pointers: 0,
      pointersWithReason: 0,
    });
  });

  it('does not count a list item elsewhere in the brief as a pointer', () => {
    const brief = '## Done when\n- `npm test` passes\n## Pointers\n- `a.md` — why';

    expect(describeBrief(brief).pointers).toBe(1);
  });
});

describe('describeReply', () => {
  it('reads the status and counts the pointers', () => {
    const reply = '## Status\ndone\n\n## Pointers\n- `src/a.ts` — the change\n- `.staging/88/notes.md` — what was dropped';

    expect(describeReply(reply)).toEqual({ length: reply.length, status: 'done', pointers: 2 });
  });

  it('accepts the example reply the standard itself gives', () => {
    expect(describeReply(EXAMPLES[1] ?? '')).toMatchObject({ status: 'done', pointers: 2 });
  });

  it('reads a status given on the line of a bold label', () => {
    expect(describeReply('- **Status**: objection\n- **Changed**: nothing')).toMatchObject({ status: 'objection' });
  });

  it.each([
    ['blocked — the design is not done', 'blocked'],
    ['failing (3 passing)', 'failing'],
    ['Done.', 'done'],
    ['`objection`', 'objection'],
    ['\npassing\n\nAll done.', 'passing'],
  ])('takes the first word of %j as the status', (statusText, expected) => {
    expect(describeReply(`## Status\n${statusText}`).status).toBe(expected);
  });

  it.each(['not done', 'nearly passing', 'undone', 'the tests are failing', ''])(
    'has no status for %j, where a known word is not the first',
    (statusText) => {
      expect(describeReply(`## Status\n${statusText}`).status).toBeUndefined();
    },
  );

  it('has no status when the reply gives none of the known ones', () => {
    expect(describeReply('## Status\nmostly there').status).toBeUndefined();
    expect(describeReply('I have done the work.').status).toBeUndefined();
  });

  it('counts listed files as pointers when the reply skipped the heading', () => {
    expect(describeReply('Status: done\n- `src/a.ts`\n- `src/b.ts`').pointers).toBe(2);
  });
});

describe('text a model could write to stall the reader', () => {
  const withinTime = (read: () => unknown): number => {
    const started = Date.now();
    read();
    return Date.now() - started;
  };
  const spaces = ' '.repeat(20_000);

  it.each([
    ['a heading followed by a long run of spaces', `## Status${spaces}x${spaces}\ndone`],
    ['a bold label followed by a long run of spaces', `**Status**${spaces}:${spaces}x\ndone`],
    ['a pointer followed by a long run of spaces', `## Pointers\n- \`a.md\`${spaces}x${spaces}`],
    ['a very long line of marks', `${'#'.repeat(20_000)}\n${'*'.repeat(20_000)}\n${'- '.repeat(10_000)}`],
  ])('reads %s at once', (_what, text) => {
    expect(withinTime(() => describeReply(text))).toBeLessThan(500);
    expect(withinTime(() => describeBrief(text))).toBeLessThan(500);
  });

  it('still reads the parts around an over-long line', () => {
    const reply = `## Status\ndone\n${'x'.repeat(5000)}\n## Pointers\n- \`a.md\` — the change`;

    expect(describeReply(reply)).toMatchObject({ status: 'done', pointers: 1 });
  });

  it('does not take an issue number at the start of a line for a heading', () => {
    expect(describeBrief('## Task\n#88 is the issue\n## Pointers\n- #88 — the criteria')).toMatchObject({ pointers: 1 });
  });
});
