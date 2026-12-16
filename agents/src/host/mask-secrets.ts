/**
 * agents/src/host/mask-secrets.ts
 *
 * Masks what looks like a password, token or key in text that is about to go
 * into the audit trail (issue #87). Both programs that write a tool's input
 * there use it: the audit hook and the scope check.
 *
 * It knows the usual shapes: well-known token formats, private keys,
 * `Authorization` values, credentials in a URL, and a value given to a name
 * such as `password` or `API_TOKEN`. It is a net with holes, not a guarantee:
 * a secret that looks like an ordinary word, or is encoded, gets through. It
 * also masks some text that is no secret, such as `token = nextToken()` in
 * source code. In an audit trail that is the better mistake.
 *
 * A reference to a variable (`TOKEN=$CI_TOKEN`) is left alone. It is not the
 * secret, and it says where the secret came from.
 *
 * Every pattern is bounded, so that none can backtrack far, and a caller with
 * a long text masks only its start ({@link MAX_MASKED_LENGTH}): the text comes
 * from a model, and a hook that stalls is cut off by its host.
 */

export const MASK = '[redacted]';

/** The longest text to mask in one go. Nothing near this long is kept in the trail. */
export const MAX_MASKED_LENGTH = 20_000;

const SECRET_NAME = '(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)';

/** A quote that may be escaped, as in JSON inside a double-quoted shell argument: `\"`. */
const QUOTE = `\\\\{0,7}["']`;

/** A quoted or bare value, unless it is a reference to a shell variable or already masked. */
const VALUE = `(?!(?:${QUOTE})?(?:\\$[A-Za-z_{(]|\\[redacted\\]))(?:\\\\{1,7}"[^"\\n]{1,2000}"?|\\\\{1,7}'[^'\\n]{1,2000}'?|"[^"\\n]{1,2000}"?|'[^'\\n]{1,2000}'?|[^\\s"'&;|,)}\\]]{1,2000})`;

/** Each pattern with what replaces a match. `$1` keeps what came before the secret. */
const RULES: readonly (readonly [RegExp, string])[] = [
  // Up to the end marker, or to the end of the text when the block is cut off.
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:(?!-----END )[\s\S])*(?:-----END [A-Z ]{0,40}PRIVATE KEY-----)?/g, MASK],
  // Tokens whose own format gives them away.
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,400}/g, MASK],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[abeprs]-|AIza)[A-Za-z0-9_-]{10,400}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,8000}(?:\.[A-Za-z0-9_-]{0,2000})?/g, MASK],
  // `Authorization: Bearer …`, in a header, a flag or JSON.
  [
    new RegExp(
      `\\b(authorization(?:${QUOTE})?\\s{0,5}[:=]\\s{0,5}(?:${QUOTE})?(?:(?:bearer|basic|token)\\s{1,5})?)` +
        `(?!\\$|\\[redacted\\]|(?:bearer|basic|token)\\s)[^\\s"',;\\\\]{1,4000}`,
      'gi',
    ),
    `$1${MASK}`,
  ],
  [/\b(bearer\s{1,5})(?!\$)[A-Za-z0-9._~+/=-]{8,4000}/gi, `$1${MASK}`],
  // `https://user:password@host`
  [/(:\/\/[^\s/:@"']{0,200}:)(?!\$)[^\s/@"']{1,500}(?=@)/g, `$1${MASK}`],
  // `curl -u user:password`
  [new RegExp(`((?:^|\\s)(?:-u|--user)[\\s=]{1,5}(?:${QUOTE})?[^\\s:"'$\\\\]{1,200}:)(?!\\$)[^\\s"'\\\\]{1,500}`, 'g'), `$1${MASK}`],
  // `PASSWORD=…`, `"apiKey": "…"`, `token: …`
  [new RegExp(`(${SECRET_NAME}[A-Za-z0-9_-]{0,40}(?:${QUOTE})?\\s{0,5}[:=]\\s{0,5})${VALUE}`, 'gi'), `$1${MASK}`],
  // `--password …`
  [new RegExp(`(--[A-Za-z0-9-]{0,30}${SECRET_NAME}[A-Za-z0-9-]{0,30}\\s{1,5})(?!-)${VALUE}`, 'gi'), `$1${MASK}`],
];

const SECRET_KEY = new RegExp(SECRET_NAME, 'i');

/** The text with everything that looks like a secret replaced by {@link MASK}. */
export function maskSecrets(text: string): string {
  return RULES.reduce((masked, [pattern, replacement]) => masked.replace(pattern, replacement), text);
}

/** Whether a field of a tool's input is named as a secret, so its whole value is one. */
export function isSecretName(name: string): boolean {
  return SECRET_KEY.test(name);
}
