import { afterEach, expect, it, vi } from 'vitest';
import type { PrWatchCoverageRequest } from '@mitzo/protocol';
import { readPrStatus, setPrStatusSource } from '../pr-status-tool.js';

afterEach(() => setPrStatusSource(undefined));

const request = (state: PrWatchCoverageRequest['state']): PrWatchCoverageRequest => ({
  version: 1,
  id: '0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b',
  repository: 'dimakis/mitzo-core',
  conversationId: 'chat',
  headSha: 'a'.repeat(40),
  connectionId: 'conn',
  connectionRevision: 2,
  connectionLabel: 'GitHub read-only',
  connectionIdentity: 'dimakis',
  state,
  failure: state === 'failed' ? 'connection_changed' : null,
  requestedAt: 100,
  expiresAt: 200,
  decidedAt: state === 'pending' ? null : 150,
});

it('says why an uncovered repository is not watched and gives the remedy instead of a bare watched: false', () => {
  const coverage = vi.fn(() => ({
    coverage: 'repository_not_in_connection_scope' as const,
    request: request('pending'),
  }));
  setPrStatusSource({ rows: () => [], coverage });
  const result = readPrStatus({ repository: 'dimakis/mitzo-core' }, 'chat');
  expect(coverage).toHaveBeenCalledWith('chat', 'dimakis/mitzo-core');
  expect(result).toMatchObject({
    githubCalls: 0,
    watched: false,
    pullRequests: [],
    notWatched: {
      repository: 'dimakis/mitzo-core',
      reason: 'repository_not_in_connection_scope',
      remedy: expect.stringContaining('approval card'),
      approval: { state: 'pending', expiresAt: 200, connection: 'GitHub read-only' },
    },
  });
  expect(result.note).toContain('repository_not_in_connection_scope');
});

it.each([
  ['declined', 'declined'],
  ['expired', 'expired'],
  ['failed', 'could not be applied'],
] as const)('reports a %s approval visibly with its remedy', (state, text) => {
  setPrStatusSource({
    rows: () => [],
    coverage: () => ({ coverage: 'repository_not_in_connection_scope', request: request(state) }),
  });
  const result = readPrStatus({ repository: 'dimakis/mitzo-core', pr: 3 }, 'chat');
  expect(result.notWatched).toMatchObject({
    reason: 'repository_not_in_connection_scope',
    remedy: expect.stringContaining(text),
    approval: { state },
  });
  if (state === 'failed')
    expect(result.notWatched?.approval).toMatchObject({ failure: 'connection_changed' });
});

it('distinguishes a missing or ambiguous connection and a covered repository without a watched PR', () => {
  const reasons: Record<string, string> = {};
  for (const coverage of ['connection_unavailable', 'connection_ambiguous', 'covered'] as const) {
    setPrStatusSource({ rows: () => [], coverage: () => ({ coverage, request: undefined }) });
    const result = readPrStatus({ repository: 'owner/repo' }, 'chat');
    reasons[coverage] = result.notWatched!.reason;
    expect(result.notWatched!.approval).toBeNull();
    expect(result.notWatched!.remedy.length).toBeGreaterThan(20);
  }
  expect(reasons).toEqual({
    connection_unavailable: 'connection_unavailable',
    connection_ambiguous: 'connection_ambiguous',
    covered: 'no_watched_pull_request',
  });
  // No retained account binding and no card: unknown, never "no connection".
  setPrStatusSource({
    rows: () => [],
    coverage: () => ({ coverage: undefined, request: undefined }),
  });
  expect(readPrStatus({ repository: 'owner/repo' }, 'chat').notWatched).toMatchObject({
    reason: 'coverage_unknown',
    remedy: expect.stringContaining('no retained AI account'),
    approval: null,
  });
  // A stale approval row never masks a covered repository's real state.
  setPrStatusSource({
    rows: () => [],
    coverage: () => ({ coverage: 'covered', request: request('approved') }),
  });
  expect(readPrStatus({ repository: 'owner/repo' }, 'chat').notWatched).toMatchObject({
    reason: 'no_watched_pull_request',
    approval: null,
  });
});

it.each([
  ['operator', 'already runs 100 Watches', 'All pull requests'],
  ['chat', 'already runs 20 Watches', "this chat's Links & access"],
] as const)('names a full %s limit and how to make room', (limit, text, where) => {
  setPrStatusSource({
    rows: () => [],
    coverage: () => ({ coverage: 'covered', request: undefined, limit }),
  });
  const result = readPrStatus({ repository: 'owner/repo', pr: 3 }, 'chat');
  expect(result.notWatched).toMatchObject({ reason: 'subscription_limit', approval: null });
  expect(result.note).toContain(text);
  expect(result.note).toContain(where);
  // A repository PR Watch cannot read at all is the first thing to fix.
  setPrStatusSource({
    rows: () => [],
    coverage: () => ({ coverage: 'connection_unavailable', request: undefined, limit }),
  });
  expect(readPrStatus({ repository: 'owner/repo' }, 'chat').notWatched?.reason).toBe(
    'connection_unavailable',
  );
});

it('reports an unavailable reason as unknown rather than failing the status read', () => {
  setPrStatusSource({
    rows: () => [],
    coverage: () => {
      throw Error('connection_busy');
    },
  });
  expect(readPrStatus({ repository: 'owner/repo' }, 'chat')).toMatchObject({
    watched: false,
    notWatched: null,
  });
  // No repository filter: there is no single repository to explain.
  setPrStatusSource({ rows: () => [], coverage: vi.fn() });
  expect(readPrStatus({}, 'chat')).toMatchObject({
    notWatched: null,
    note: 'No watched pull requests match.',
  });
});
