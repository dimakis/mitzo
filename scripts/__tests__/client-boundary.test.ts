import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  compareWithBaseline,
  normalizeRoute,
  readBaseline,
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
  });

  it('compares both directions', () => {
    expect(compareWithBaseline(['a', 'c'], ['a', 'b'])).toEqual({ added: ['c'], removed: ['b'] });
  });
});
