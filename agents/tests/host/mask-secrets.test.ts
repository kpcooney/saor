/**
 * agents/tests/host/mask-secrets.test.ts
 *
 * Tests for what counts as a secret in text bound for the audit trail. The
 * secrets here are made up, and built in pieces so that a scanner does not
 * take this file for a leak.
 */

import { describe, expect, it } from 'vitest';

import { isSecretName, maskAndCut, maskSecrets, MAX_MASKED_LENGTH } from '../../src/host/mask-secrets.js';

const body = 'a1B2c3D4'.repeat(5);

describe('maskSecrets', () => {
  it.each([
    ['an Anthropic key', `${'sk-ant'}-api03-${body}`],
    ['a GitHub token', `${'ghp'}_${body}`],
    ['a fine-grained GitHub token', `${'github_pat'}_${body}`],
    ['an npm token', `${'npm'}_${body}`],
    ['a Slack token', `${'xoxb'}-${body}`],
    ['an AWS key id', `${'AKIA'}ABCDEFGH12345678`],
    ['a JSON web token', `${'eyJ'}hbGciOiJI.${body}.${body}`],
  ])('masks %s wherever it stands', (_what, secret) => {
    expect(maskSecrets(`deploy ${secret} now`)).toBe('deploy [redacted] now');
  });

  it.each([
    ['DB_PASSWORD=hunter2 npm start', 'DB_PASSWORD=[redacted] npm start'],
    ['export SECRET_KEY="two words" && run', 'export SECRET_KEY=[redacted] && run'],
    [`{"apiKey": "abc123", "user": "sam"}`, `{"apiKey": [redacted], "user": "sam"}`],
    [String.raw`curl -d "{\"user\":\"ci\",\"password\":\"hunter2\"}" url`, String.raw`curl -d "{\"user\":\"ci\",\"password\":[redacted]}" url`],
    [String.raw`-d "{\"api_key\": \"two words\", \"user\": \"ci\"}"`, String.raw`-d "{\"api_key\": [redacted], \"user\": \"ci\"}"`],
    [String.raw`bash -c "curl -d \"{\\\"token\\\":\\\"abc123\\\"}\""`, String.raw`bash -c "curl -d \"{\\\"token\\\":[redacted]}\""`],
    [String.raw`bash -c "PASSWORD=\"hunter2\" run"`, 'bash -c "PASSWORD=[redacted] run"'],
    [String.raw`bash -c "PASSWORD=\'hunter2\' run"`, 'bash -c "PASSWORD=[redacted] run"'],
    [String.raw`-d "{\"Authorization\": \"Bearer abcdef123456\"}"`, String.raw`-d "{\"Authorization\": \"Bearer [redacted]\"}"`],
    [String.raw`bash -c "curl -u \"sam:hunter2\" url"`, String.raw`bash -c "curl -u \"sam:[redacted]\" url"`],
    ['login --password hunter2 --user sam', 'login --password [redacted] --user sam'],
    ['login --api-key=abc123', 'login --api-key=[redacted]'],
    ["curl -H 'Authorization: Bearer abcdef123456' url", "curl -H 'Authorization: Bearer [redacted]' url"],
    ['curl -u sam:hunter2 url', 'curl -u sam:[redacted] url'],
    ['git clone https://sam:hunter2@example.test/a.git', 'git clone https://sam:[redacted]@example.test/a.git'],
  ])('masks the value and keeps the rest of %j', (text, expected) => {
    expect(maskSecrets(text)).toBe(expected);
  });

  it('changes nothing the second time', () => {
    for (const text of [`TOKEN=${'ghp'}_${body} run`, `Authorization: Bearer ${body}`, 'x --password "a b"', 'https://a:b1@c.test']) {
      const once = maskSecrets(text);
      expect(once).toContain('[redacted]');
      expect(maskSecrets(once)).toBe(once);
    }
  });

  it('masks a private key, whole or cut off', () => {
    const begin = `-----BEGIN RSA ${'PRIVATE'} KEY-----`;
    const end = `-----END RSA ${'PRIVATE'} KEY-----`;

    expect(maskSecrets(`a\n${begin}\n${body}\n${end}\nb`)).toBe('a\n[redacted]\nb');
    expect(maskSecrets(`a\n${begin}\n${body}`)).toBe('a\n[redacted]');
  });

  it.each([
    'npm test -- --run tests/token-usage.test.ts',
    'git commit -m "fix(auth): keep the return address"',
    'TOKEN=$CI_TOKEN ./deploy.sh',
    String.raw`curl -d "{\"token\":\"$CI_TOKEN\"}" url`,
    'curl -H "Authorization: Bearer $TOKEN" https://example.test/a',
    'grep -rn password src/',
    'open http://localhost:3000/a@b',
    'ls src/skeleton docs/task-list.md',
  ])('leaves %j as it is', (text) => {
    expect(maskSecrets(text)).toBe(text);
  });

  it.each([
    ['spaces', ' '], ['dashes', '-'], ['letters', 'a'], ['the start of a web token', 'eyJ'], ['names', 'token'], ['flags', '--a '],
    ['key markers', `-----BEGIN ${'PRIVATE'} KEY-----`], ['addresses', '://a:'], ['bearer', 'bearer '], ['quotes', 'token="'], ['escapes', '\\'], ['escaped quotes', 'token\\"'],
  ])('is not stalled by a long run of %s', (_what, piece) => {
    const text = piece.repeat(Math.ceil(MAX_MASKED_LENGTH / piece.length)).slice(0, MAX_MASKED_LENGTH);
    const started = Date.now();
    maskSecrets(text);

    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('a long secret', () => {
  const long = 'aB3/'.repeat(2500);

  it.each([
    ['a named value', `KEYS_TOKEN=${long}`],
    ['a quoted value', `"password": "${long}"`],
    ['an escaped value', String.raw`\"password\": \"${long}\"`],
    ['an option', `--password ${long}`],
    ['a header', `Authorization: Bearer ${long}`],
    ['a login', `curl -u sam:${long}`],
    ['a token with a format', `${'sk-ant'}-${long.replaceAll('/', '_')}`],
    ['a GitHub token', `${'ghp'}_${long.replaceAll('/', '_')}`],
  ])('is masked to its end: %s', (_what, text) => {
    expect(maskSecrets(`${text} end`)).not.toMatch(/aB3/);
    expect(maskSecrets(`${text} end`)).toMatch(/ end$/);
  });

  it('is masked to its end when a quote in it is escaped', () => {
    expect(maskSecrets(String.raw`password="ab\"cdefgh" next`)).toBe('password=[redacted] next');
  });
});

describe('maskAndCut', () => {
  it('keeps a short text whole and notes the length of a longer one', () => {
    expect(maskAndCut('npm test', 20)).toBe('npm test');
    expect(maskAndCut('x'.repeat(30), 20)).toBe(`${'x'.repeat(20)}… [30 characters in all]`);
  });

  it.each([1, 5, 12, 30])('leaves nothing of a secret that starts %d characters before the end of what is masked', (before) => {
    const filler = 'echo '.repeat(MAX_MASKED_LENGTH / 5).slice(0, MAX_MASKED_LENGTH - before - 1);
    const text = `${filler} ${'ghp'}_${body} ${'echo '.repeat(50)}`;

    expect(maskAndCut(text, MAX_MASKED_LENGTH).replace(filler, '')).toMatch(/^ (\[redacted\])?… \[\d+ characters in all\]$/);
  });
});

describe('isSecretName', () => {
  it('knows a field named for a secret, and no other', () => {
    expect(['password', 'apiKey', 'api_key', 'GITHUB_TOKEN', 'clientSecret'].every(isSecretName)).toBe(true);
    expect(['command', 'file_path', 'content', 'key', 'user'].some(isSecretName)).toBe(false);
  });
});
