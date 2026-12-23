import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  compareWithBaseline,
  normalizeRoute,
  readBaseline,
  routesIn,
  scanClientBoundary,
} from '../lib/client-boundary.mjs';

const ROOT = path.resolve(__dirname, '../..');

describe('client boundary ratchet', () => {
  const { added, removed } = compareWithBaseline(scanClientBoundary(ROOT), readBaseline(ROOT));

  it('adds no direct /api call to frontend/src', () => {
    expect(
      added,
      'Call the server through packages/client instead (see docs/protocol/client-boundary.md)',
    ).toEqual([]);
  });

  it('keeps the baseline free of calls that were removed', () => {
    expect(removed, 'Shrink the baseline: npm run fix:client-boundary').toEqual([]);
  });

  it('normalizes template segments and query strings', () => {
    expect(normalizeRoute('/api/sessions/${id}/meta?x=${y}')).toBe('/api/sessions/:p/meta');
    expect(normalizeRoute('/api/a/${b}${c}')).toBe('/api/a/:p');
    expect(normalizeRoute('/api/files/roots${query}')).toBe('/api/files/roots');
  });

  it('finds routes built on a base URL, not only bare literals', () => {
    const source = [
      "apiFetch('/api/plain');",
      'fetch(`${getApiBaseUrl()}/api/based/${id}`);',
      'const src = `${base}/api/preview?x=1`;',
      "fetch(`${apiBaseUrl}/api/auth/${passphrase ? 'login' : 'check'}`);",
      '// a comment mentioning /api/commented is not a call',
      ' * docs: `/api/doc-comment`',
    ].join('\n');
    expect(routesIn(source)).toEqual([
      '/api/plain',
      '/api/based/:p',
      '/api/preview',
      '/api/auth/:p',
    ]);
  });

  it('compares both directions', () => {
    expect(compareWithBaseline(['a', 'c'], ['a', 'b'])).toEqual({ added: ['c'], removed: ['b'] });
  });
});
