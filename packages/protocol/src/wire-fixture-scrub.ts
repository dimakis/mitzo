/**
 * Detects credential-, cookie-, personal-path- and email-like values in
 * recorded wire fixtures. Capture tooling scrubs before writing; the fixture
 * test runs this over every committed fixture so a missed value fails CI.
 *
 * Findings name the JSON path and the rule, never the matched value.
 */

const VALUE_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ['jwt', /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/],
  ['bearer', /\bBearer\s+[\w.~+/-]{12,}/i],
  ['provider-key', /\bsk-(?:ant|proj|live|test)?-?[\w-]{16,}/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['slack-token', /\bxox[abpr]-[\w-]{10,}/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['cookie', /(?:^|[\s;])[\w-]+=[^;\s]+;\s*(?:Path|HttpOnly|Secure|SameSite|Expires|Max-Age)/i],
  ['home-path', /(?:^|[\s"'(=:])(?:\/Users\/|\/home\/|\/root\/|[A-Za-z]:\\Users\\|~\/)/],
  ['email', /\b[\w.+-]+@(?!example\.(?:com|org|net|test)\b)[\w-]+(?:\.[\w-]+)+\b/i],
];

/** Keys whose values are secret by name, whatever they contain. */
const SECRET_KEYS =
  /^(?:cookie|set-cookie|authorization|password|passphrase|secret|token|apiKey|api_key|accessToken|refreshToken|privateKey)$/i;

/** Digest and identifier keys that legitimately hold long opaque values. */
const OPAQUE_KEYS = /(?:sha256|digest|hash|revision|Id|Ids|nonce|cursor)$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]+$/i;
/** A long unbroken base64/hex-like run with mixed character classes. */
function looksLikeSecret(value: string): boolean {
  const run = value.match(/[A-Za-z0-9+/_=-]{32,}/g);
  if (!run) return false;
  return run.some(
    (token) =>
      !UUID.test(token) &&
      !HEX.test(token) &&
      /[a-z]/.test(token) &&
      /[A-Z]/.test(token) &&
      /[0-9]/.test(token),
  );
}

export function findSensitiveValues(value: unknown, at = '$'): string[] {
  if (typeof value === 'string') {
    const found = VALUE_RULES.filter(([, re]) => re.test(value)).map(([rule]) => `${at}: ${rule}`);
    return found;
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => findSensitiveValues(v, `${at}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, v]) => {
      const here = `${at}.${key}`;
      const found = findSensitiveValues(v, here);
      if (SECRET_KEYS.test(key) && v !== undefined && v !== null && v !== '')
        found.push(`${here}: secret-key`);
      else if (typeof v === 'string' && !OPAQUE_KEYS.test(key) && looksLikeSecret(v))
        found.push(`${here}: secret-like`);
      return found;
    });
  }
  return [];
}
