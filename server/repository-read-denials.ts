import { dirname, isAbsolute, resolve } from 'node:path';

// <literal dir>/.env.runtime-*, .env.before-runtime-*, mitzo-sdk-{sandbox,scratch}-*
const PRIVATE_FILE_FAMILY =
  /\/(?:\.env\.(?:before-runtime-|runtime-)|mitzo-sdk-(?:sandbox|scratch)-)\*$/;
// <literal home>{/*}0..3/.env and .env.* (repositoryCredentialFilePatterns).
const REPOSITORY_CREDENTIAL_FAMILY = /^(\/.*?)((?:\/\*){0,3})\/\.env(?:\.\*)?$/;

/** The literal directory a pattern is anchored at, or undefined when the
 * pattern is outside both closed families. */
function literalBase(pattern: string): string | undefined {
  if (PRIVATE_FILE_FAMILY.test(pattern)) return dirname(pattern);
  return REPOSITORY_CREDENTIAL_FAMILY.exec(pattern)?.[1];
}

/** Closed SDK private-file families only. These are additional DENIALS on the
 * original default-read policy, never allow rules or model-provided patterns.
 * The mitzo-sdk-* families are SDK launch/scratch directories created by
 * earlier releases directly in the temporary root; each denies its subtree.
 * The repository credential family denies .env files in the operator's
 * repositories under $HOME. Unknown future policy needs an explicit adapter
 * rather than silent omission. */
export function freezeDenyOnlyReadPatterns(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 32) throw Error('Unsupported read denial patterns');
  const result: string[] = [];
  for (const pattern of value) {
    const base = typeof pattern === 'string' ? literalBase(pattern) : undefined;
    if (
      typeof pattern !== 'string' ||
      !isAbsolute(pattern) ||
      pattern.length > 4096 ||
      /[\r\n\0]/.test(pattern) ||
      base === undefined ||
      resolve(base) !== base ||
      /[\\*?[\]{}]/.test(base)
    )
      throw Error('Unsupported read denial pattern');
    result.push(pattern);
  }
  return Object.freeze([...new Set(result)]);
}

/** True when `path` (canonical) is a match of a frozen deny-only `pattern` or
 * lies beneath one. Mirrors the OS sandbox: `*` matches within one segment and
 * a matched deny covers its whole subtree. */
export function deniedByReadPattern(pattern: string, path: string): boolean {
  const regex = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${regex}(?:/.*)?$`).test(path);
}
