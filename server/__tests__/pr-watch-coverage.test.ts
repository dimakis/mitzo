import { afterEach, expect, it, vi } from 'vitest';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import type { PrWatchRepositoryCoverage } from '../pr-monitor-controller.js';
import {
  PR_WATCH_COVERAGE_RETENTION_MS,
  PR_WATCH_COVERAGE_TTL_MS,
  createPrWatchCoverage,
  type PrWatchCoveragePorts,
} from '../pr-watch-coverage.js';

const logs = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => logs }));

const sha = (c: string) => c.repeat(40);
const stores: EventStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.close());
  vi.clearAllMocks();
});

function fixture() {
  const store = new EventStore(':memory:');
  stores.push(store);
  let now = 1_000_000;
  let coverage: PrWatchRepositoryCoverage | undefined = {
    state: 'repository_not_in_connection_scope',
    connectionId: 'conn',
    connectionRevision: 3,
    connectionLabel: 'GitHub read-only',
    connectionIdentity: 'dimakis',
  };
  const notify = { requested: vi.fn(), resolved: vi.fn() };
  const extend = vi.fn<PrWatchCoveragePorts['extend']>(async () => {
    coverage = { state: 'covered', connectionId: 'conn' };
  });
  const covered = vi.fn();
  const owner = createPrWatchCoverage({
    store: store.prWatchCoverage,
    coverage: () => coverage,
    extend,
    notify,
    covered,
    now: () => now,
  });
  return {
    store,
    owner,
    notify,
    extend,
    covered,
    setCoverage: (next: PrWatchRepositoryCoverage | undefined) => {
      coverage = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
    request: (headSha = sha('a'), conversationId = 'chat', repository = 'dimakis/mitzo-core') =>
      owner.request({ conversationId, repository, headSha }),
    approve: (id: string, assertAuthorized = () => undefined) =>
      owner.approve({ id, signal: new AbortController().signal, assertAuthorized }),
  };
}

it('raises one approval card per uncovered repository, whichever chat or head asks', () => {
  const f = fixture();
  const first = f.request()!;
  expect(first).toMatchObject({
    repository: 'dimakis/mitzo-core',
    conversationId: 'chat',
    connectionId: 'conn',
    connectionRevision: 3,
    connectionLabel: 'GitHub read-only',
    connectionIdentity: 'dimakis',
    state: 'pending',
    expiresAt: 1_000_000 + PR_WATCH_COVERAGE_TTL_MS,
  });
  expect(f.notify.requested).toHaveBeenCalledTimes(1);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      code: 'pr_watch_coverage_requested',
      repository: 'dimakis/mitzo-core',
    }),
  );
  // Another push, another chat, different casing: still the same single card.
  expect(f.request(sha('b'), 'other', 'Dimakis/Mitzo-Core')?.id).toBe(first.id);
  expect(f.notify.requested).toHaveBeenCalledTimes(1);
  expect(f.owner.list()).toHaveLength(1);
});

it('raises no card when one approval cannot fix coverage', () => {
  const f = fixture();
  for (const state of ['connection_unavailable', 'connection_ambiguous'] as const) {
    f.setCoverage({ state });
    expect(f.request()).toBeUndefined();
  }
  f.setCoverage(undefined);
  expect(f.request()).toBeUndefined();
  expect(f.notify.requested).not.toHaveBeenCalled();
  expect(f.owner.list()).toEqual([]);
});

it('extends exactly the reviewed connection on approval and looks the repository up at once', async () => {
  const f = fixture();
  const { id } = f.request()!;
  const assertAuthorized = vi.fn();
  const approved = await f.approve(id, assertAuthorized);
  expect(f.extend).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionId: 'conn',
      connectionRevision: 3,
      repository: 'dimakis/mitzo-core',
      assertAuthorized,
    }),
  );
  expect(assertAuthorized).toHaveBeenCalled();
  expect(approved).toMatchObject({ id, state: 'approved', decidedAt: 1_000_000, failure: null });
  expect(f.notify.resolved).toHaveBeenCalledWith(expect.objectContaining({ id }), 'allowed');
  expect(f.covered).toHaveBeenCalledWith('dimakis/mitzo-core');
  // Decided once: a repeat is refused rather than applied twice.
  await expect(f.approve(id)).rejects.toThrow('coverage_request_not_pending');
  expect(f.extend).toHaveBeenCalledTimes(1);
});

it('refuses approval without current operator authority and changes nothing', async () => {
  const f = fixture();
  const { id } = f.request()!;
  await expect(
    f.approve(id, () => {
      throw Error('authority_unavailable');
    }),
  ).rejects.toThrow('authority_unavailable');
  expect(f.extend).not.toHaveBeenCalled();
  expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('pending');
});

it('keeps a declined repository visible and does not ask again on later pushes', async () => {
  const f = fixture();
  const { id } = f.request()!;
  expect(f.owner.decline({ id, assertAuthorized: () => undefined })).toMatchObject({
    state: 'declined',
  });
  expect(f.notify.resolved).toHaveBeenCalledWith(expect.objectContaining({ id }), 'denied');
  expect(f.request(sha('c'))).toMatchObject({ id, state: 'declined' });
  expect(f.notify.requested).toHaveBeenCalledTimes(1);
  await expect(f.approve(id)).rejects.toThrow('coverage_request_not_pending');
  expect(f.extend).not.toHaveBeenCalled();
});

it('expires an unanswered card visibly and asks again only for a new push', async () => {
  const f = fixture();
  const { id } = f.request(sha('a'))!;
  f.advance(PR_WATCH_COVERAGE_TTL_MS - 1);
  f.owner.sweep();
  expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('pending');
  f.advance(1);
  f.owner.sweep();
  expect(f.owner.forRepository('dimakis/mitzo-core')).toMatchObject({ id, state: 'expired' });
  expect(f.notify.resolved).toHaveBeenCalledWith(expect.objectContaining({ id }), 'expired');
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ code: 'pr_watch_coverage_expired', requestId: id }),
  );
  await expect(f.approve(id)).rejects.toThrow('coverage_request_expired');
  // The same head does not raise it again; a new push does (one new card).
  expect(f.request(sha('a'))?.id).toBe(id);
  const fresh = f.request(sha('b'))!;
  expect(fresh.id).not.toBe(id);
  expect(fresh.state).toBe('pending');
  expect(f.notify.requested).toHaveBeenCalledTimes(2);
});

it('expires an overdue card even when read before the sweep runs', () => {
  const f = fixture();
  f.request();
  f.advance(PR_WATCH_COVERAGE_TTL_MS);
  expect(f.owner.list()[0].state).toBe('expired');
});

it('keeps the card pending when the connection cannot be extended now, and fails it when the connection changed', async () => {
  const f = fixture();
  const { id } = f.request()!;
  f.extend.mockRejectedValueOnce(
    Error('GitHub connection is not ready for repository access changes'),
  );
  await expect(f.approve(id)).rejects.toThrow('coverage_extend_failed');
  expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('pending');
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ code: 'pr_watch_coverage_extend_failed', requestId: id }),
  );
  // The reviewed connection was replaced: never extend a different one.
  f.setCoverage({
    state: 'repository_not_in_connection_scope',
    connectionId: 'replacement',
    connectionRevision: 1,
    connectionLabel: 'Other',
    connectionIdentity: 'dimakis',
  });
  await expect(f.approve(id)).rejects.toThrow('connection_changed');
  expect(f.owner.forRepository('dimakis/mitzo-core')).toMatchObject({
    state: 'failed',
    failure: 'connection_changed',
  });
  expect(f.notify.resolved).toHaveBeenCalledWith(expect.objectContaining({ id }), 'denied');
  expect(f.extend).toHaveBeenCalledTimes(1);
});

it('settles a pending card without a change when the repository was added elsewhere', async () => {
  const f = fixture();
  const { id } = f.request()!;
  f.setCoverage({ state: 'covered', connectionId: 'conn' });
  expect(await f.approve(id)).toMatchObject({ state: 'approved' });
  expect(f.extend).not.toHaveBeenCalled();
  expect(f.covered).toHaveBeenCalledWith('dimakis/mitzo-core');
  // A successful lookup also settles a card that was never answered.
  f.setCoverage({
    state: 'repository_not_in_connection_scope',
    connectionId: 'conn',
    connectionRevision: 4,
    connectionLabel: 'GitHub read-only',
    connectionIdentity: 'dimakis',
  });
  const other = f.request(sha('a'), 'chat', 'dimakis/other')!;
  f.owner.satisfied('Dimakis/Other');
  expect(f.owner.forRepository('dimakis/other')).toMatchObject({ id: other.id, state: 'approved' });
});

it('fails the card when the reviewed connection identity or name changed, never extending it', async () => {
  for (const change of [{ connectionIdentity: 'someone-else' }, { connectionLabel: 'Renamed' }]) {
    const f = fixture();
    const { id } = f.request()!;
    f.setCoverage({
      state: 'repository_not_in_connection_scope',
      connectionId: 'conn',
      connectionRevision: 9,
      connectionLabel: 'GitHub read-only',
      connectionIdentity: 'dimakis',
      ...change,
    });
    await expect(f.approve(id)).rejects.toThrow('connection_changed');
    expect(f.extend).not.toHaveBeenCalled();
    expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('failed');
  }
  // A later scope addition alone (revision advanced) still approves.
  const f = fixture();
  const { id } = f.request()!;
  f.setCoverage({
    state: 'repository_not_in_connection_scope',
    connectionId: 'conn',
    connectionRevision: 9,
    connectionLabel: 'GitHub read-only',
    connectionIdentity: 'dimakis',
  });
  expect(await f.approve(id)).toMatchObject({ state: 'approved' });
  expect(f.extend).toHaveBeenCalledWith(expect.objectContaining({ connectionRevision: 9 }));
});

it('keeps the card pending with an explicit refusal when coverage is momentarily unknown', async () => {
  const f = fixture();
  const { id } = f.request()!;
  for (const [next, code] of [
    [undefined, 'conversation_unavailable'],
    [{ state: 'connection_unavailable' }, 'connection_unavailable'],
    [{ state: 'connection_ambiguous' }, 'connection_ambiguous'],
  ] as const) {
    f.setCoverage(next);
    await expect(f.approve(id)).rejects.toThrow(code);
    expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('pending');
  }
  expect(f.notify.resolved).not.toHaveBeenCalled();
  expect(f.extend).not.toHaveBeenCalled();
});

it('refuses a decline (and expiry) while the approval is extending the connection', async () => {
  const f = fixture();
  const { id } = f.request()!;
  let finish = () => undefined as void;
  f.extend.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          f.setCoverage({ state: 'covered', connectionId: 'conn' });
          resolve();
        };
      }),
  );
  const approving = f.approve(id);
  await vi.waitFor(() => expect(f.extend).toHaveBeenCalled());
  expect(() => f.owner.decline({ id, assertAuthorized: () => undefined })).toThrow(
    'coverage_request_busy',
  );
  await expect(f.approve(id)).rejects.toThrow('coverage_request_busy');
  f.advance(PR_WATCH_COVERAGE_TTL_MS);
  f.owner.sweep();
  expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('pending');
  finish();
  expect(await approving).toMatchObject({ state: 'approved' });
  expect(f.notify.resolved).toHaveBeenCalledTimes(1);
  expect(f.notify.resolved).toHaveBeenCalledWith(expect.objectContaining({ id }), 'allowed');
});

it('retires a settled outcome once the repository is covered, or after the retention period', async () => {
  const f = fixture();
  const { id } = f.request()!;
  f.owner.decline({ id, assertAuthorized: () => undefined });
  expect(f.owner.list()).toEqual([expect.objectContaining({ id, state: 'declined' })]);
  // The operator follows the remedy and adds it in Connections: no false card.
  f.setCoverage({ state: 'covered', connectionId: 'conn' });
  expect(f.owner.list()).toEqual([]);
  expect(f.store.prWatchCoverage.find(id)).toBeUndefined();
  expect(logs.info).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ code: 'pr_watch_coverage_superseded', requestId: id }),
  );
  // Expired and never covered: listed for the retention period, then retired.
  f.setCoverage({
    state: 'repository_not_in_connection_scope',
    connectionId: 'conn',
    connectionRevision: 3,
    connectionLabel: 'GitHub read-only',
    connectionIdentity: 'dimakis',
  });
  const expired = f.request(sha('b'))!;
  f.advance(PR_WATCH_COVERAGE_TTL_MS);
  f.owner.sweep();
  expect(f.owner.forRepository('dimakis/mitzo-core')?.state).toBe('expired');
  f.advance(PR_WATCH_COVERAGE_RETENTION_MS - 1);
  f.owner.sweep();
  expect(f.owner.list()).toHaveLength(1);
  f.advance(1);
  f.owner.sweep();
  expect(f.store.prWatchCoverage.find(expired.id)).toBeUndefined();
  // A successful lookup also retires a declined card for the repository.
  const again = f.request(sha('c'))!;
  f.owner.decline({ id: again.id, assertAuthorized: () => undefined });
  f.setCoverage({ state: 'covered', connectionId: 'conn' });
  f.owner.satisfied('dimakis/mitzo-core');
  expect(f.store.prWatchCoverage.find(again.id)).toBeUndefined();
});

it('retains requests across a restart of the store', () => {
  const f = fixture();
  const { id } = f.request()!;
  expect(f.store.prWatchCoverage.find(id)).toMatchObject({ state: 'pending' });
  expect(f.store.prWatchCoverage.get('DIMAKIS/MITZO-CORE')?.id).toBe(id);
});
