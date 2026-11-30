// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrMonitorInventorySchema, describePrMonitor, summarizePrMonitors } from '@mitzo/protocol';
import { apiFetch } from '../api-fetch';
import { reauthorize } from '../connections-api';
import {
  parsePrReference,
  refreshSessionPrWatch,
  resetPrWatchStore,
  retryPrWatchOperation,
  startWatch,
  stopWatch,
  usePrWatchSnapshot,
} from '../pr-watch-store';
import {
  PR_FIXTURE_HEAD,
  prProjectionFixture,
  prWatchAuthorityFixture,
} from '../../test-utils/pr-watch-fixture';
import { renderHook } from '@testing-library/react';

vi.mock('../api-fetch', () => ({ apiFetch: vi.fn(), AUTH_RESTORED_EVENT: 'auth-restored' }));
vi.mock('../connections-api', () => ({ reauthorize: vi.fn() }));

const json = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const now = 1_800_000_000_000;
const snapshot = () => renderHook(() => usePrWatchSnapshot()).result.current;

beforeEach(() => {
  sessionStorage.clear();
  resetPrWatchStore();
  vi.mocked(reauthorize).mockResolvedValue({ csrf: 'proof', expiresAt: now + 60_000 });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.resetAllMocks());

describe('describePrMonitor', () => {
  it('shows the exact head, refresh age and independent controls', () => {
    const status = describePrMonitor(prProjectionFixture({ now }), now);
    expect(status.headSha).toBe(PR_FIXTURE_HEAD);
    expect(status.headShort).toBe(PR_FIXTURE_HEAD.slice(0, 7));
    expect(status.freshness.state).toBe('current');
    expect(status.watch.state).toBe('on');
    expect(status.autoFix.state).toBe('unavailable');
    expect(status.mergeWhenReady.state).toBe('unavailable');
    expect(status.attention).toBe('needs_you');
    expect(status.needsYouReason).toMatch(/merge decision/);
  });

  it('marks expired and revoked Watch distinctly and never as current', () => {
    const expired = describePrMonitor(prProjectionFixture({ now, watch: 'expired' }), now);
    expect(expired.watch.state).toBe('expired');
    expect(expired.needsYou).toBe(true);
    const revoked = describePrMonitor(prProjectionFixture({ now, watch: 'revoked' }), now);
    expect(revoked.watch.state).toBe('revoked');
    expect(revoked.freshness.state).toBe('stale');
    expect(revoked.autoFix.state).toBe('unavailable');
  });

  it('surfaces dependency and stale states instead of healthy status', () => {
    const blocked = prProjectionFixture({ now });
    blocked.refreshState = 'blocked';
    blocked.diagnostic = { code: 'connection_unavailable', stage: 'read', nextRefreshAt: null };
    const status = describePrMonitor(blocked, now);
    expect(status.freshness.state).toBe('dependency');
    expect(status.attention).toBe('failing');
    const old = prProjectionFixture({ now: now - 3600_000 });
    expect(describePrMonitor(old, now).freshness.state).toBe('stale');
  });

  it('reports a merge arm for an older head as disarmed by the new push', () => {
    const p = prProjectionFixture({ now });
    p.subscription.merge = { id: 'm', headSha: 'f'.repeat(40), baseSha: 'c'.repeat(40) };
    const status = describePrMonitor(p, now);
    expect(status.mergeWhenReady.state).toBe('disarmed');
    expect(status.needsYou).toBe(true);
  });

  it('orders by urgency and counts only PRs that need you', () => {
    const summary = summarizePrMonitors([
      describePrMonitor(
        prProjectionFixture({ now, ci: 'pending', id: 'a1b2c3d4-0000-4000-8000-000000000001' }),
        now,
      ),
      describePrMonitor(
        prProjectionFixture({ now, ci: 'failed', id: 'a1b2c3d4-0000-4000-8000-000000000002' }),
        now,
      ),
    ]);
    expect(summary.urgency).toBe('failing');
    expect(summary.watched).toBe(2);
    expect(summary.needsYou).toBe(0);
  });
});

describe('PR Watch client state', () => {
  it('validates the wire projection and rejects foreign conversations', async () => {
    const projection = prProjectionFixture({ now, conversationId: 'other' });
    vi.mocked(apiFetch).mockResolvedValue(
      json(200, {
        executionAvailable: true,
        executionDigest: 'd'.repeat(64),
        subscriptions: [projection],
      }),
    );
    expect(
      PrMonitorInventorySchema.safeParse({
        executionAvailable: true,
        executionDigest: null,
        subscriptions: [projection],
      }).success,
    ).toBe(true);
    await refreshSessionPrWatch('chat-1');
    expect(snapshot().inventories['chat-1'].error?.kind).toBe('invalid');
    expect(snapshot().inventories['chat-1'].data).toBeNull();
  });

  it('keeps retained status but reports a permission failure on refresh', async () => {
    const projection = prProjectionFixture({ now });
    vi.mocked(apiFetch).mockResolvedValueOnce(
      json(200, {
        executionAvailable: true,
        executionDigest: 'd'.repeat(64),
        subscriptions: [projection],
      }),
    );
    await refreshSessionPrWatch('chat-1');
    vi.mocked(apiFetch).mockResolvedValueOnce(
      json(403, { error: 'Recent reauthorization required' }),
    );
    await refreshSessionPrWatch('chat-1');
    const state = snapshot().inventories['chat-1'];
    expect(state.error?.kind).toBe('permission');
    expect(state.data?.subscriptions).toHaveLength(1);
  });

  it('classifies blocked, failed, uncertain and delivered outcomes', async () => {
    const projection = prProjectionFixture({ now, watch: 'off' });
    vi.mocked(apiFetch).mockResolvedValueOnce(json(403, {}));
    await startWatch(projection, 'pass');
    expect(snapshot().operations.at(-1)?.state).toBe('blocked');

    resetPrWatchStore();
    vi.mocked(apiFetch).mockResolvedValueOnce(json(400, {})).mockResolvedValue(json(503, {}));
    await startWatch(projection, 'pass');
    expect(snapshot().operations.at(-1)?.state).toBe('failed');

    resetPrWatchStore();
    vi.mocked(apiFetch)
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValue(json(503, {}));
    await startWatch(projection, 'pass');
    expect(snapshot().operations.at(-1)?.state).toBe('uncertain');

    resetPrWatchStore();
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(201, prWatchAuthorityFixture(projection, false, now)))
      .mockResolvedValue(json(503, {}));
    await startWatch(projection, 'pass');
    expect(snapshot().operations.at(-1)?.state).toBe('delivered');
  });

  it('a wrong passphrase blocks without sending the change', async () => {
    vi.mocked(reauthorize).mockRejectedValue(new Error('denied'));
    vi.mocked(apiFetch).mockResolvedValue(json(503, {}));
    await startWatch(prProjectionFixture({ now, watch: 'off' }), 'wrong');
    expect(vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual(
      [],
    );
    expect(snapshot().operations.at(-1)?.state).toBe('blocked');
  });

  it('stopping Watch sends only the Watch revoke and never touches other authorities', async () => {
    const projection = prProjectionFixture({ now });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(200, prWatchAuthorityFixture(projection, true, now)))
      .mockResolvedValue(json(503, {}));
    await stopWatch(projection);
    const [path, init] = vi.mocked(apiFetch).mock.calls[0];
    expect(path).toBe(
      `/api/sessions/chat-1/access-grants/pr-watch/${projection.subscription.id}/revoke`,
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      requestId: expect.any(String),
      expectedRevision: 3,
      expectedAuthorityRevision: 1,
    });
    expect(snapshot().operations.at(-1)?.state).toBe('delivered');
  });

  it('restores an interrupted change as uncertain and retries the same request ID', async () => {
    const projection = prProjectionFixture({ now, watch: 'off' });
    vi.mocked(apiFetch)
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValue(json(503, {}));
    await startWatch(projection, 'pass');
    const original = snapshot().operations.at(-1)!;
    const firstBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls[0][1]?.body));

    // A reconnect or reload rebuilds the store from sessionStorage.
    const persisted = JSON.parse(sessionStorage.getItem('mitzo.prWatch.operations.v1')!);
    resetPrWatchStore(persisted);
    expect(snapshot().operations[0]).toMatchObject({
      requestId: original.requestId,
      state: 'uncertain',
    });

    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(201, prWatchAuthorityFixture(projection, false, now)))
      .mockResolvedValue(json(503, {}));
    await retryPrWatchOperation(snapshot().operations[0], 'pass');
    const retryBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls[0][1]?.body));
    expect(retryBody.requestId).toBe(firstBody.requestId);
    expect(snapshot().operations[0].state).toBe('delivered');
  });

  it('settles an uncertain Watch from observed state without resending', async () => {
    const off = prProjectionFixture({ now, watch: 'off' });
    vi.mocked(apiFetch).mockRejectedValueOnce(new TypeError('network'));
    vi.mocked(apiFetch).mockResolvedValueOnce(json(503, {}));
    await startWatch(off, 'pass');
    expect(snapshot().operations.at(-1)?.state).toBe('uncertain');
    await refreshSessionPrWatch('chat-1'); // drain the refresh started by the change
    expect(snapshot().operations.at(-1)?.state).toBe('uncertain');
    vi.mocked(apiFetch).mockResolvedValueOnce(
      json(200, {
        executionAvailable: true,
        executionDigest: 'd'.repeat(64),
        subscriptions: [prProjectionFixture({ now })],
      }),
    );
    await refreshSessionPrWatch('chat-1');
    expect(snapshot().operations.at(-1)?.state).toBe('delivered');
    expect(
      vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST'),
    ).toHaveLength(1);
  });
});

describe('parsePrReference', () => {
  it('accepts #N for a single allowed repository and canonical URLs only', () => {
    expect(parsePrReference('#12', ['dimakis/mitzo'])).toEqual({
      owner: 'dimakis',
      name: 'mitzo',
      pr: 12,
    });
    expect(parsePrReference('https://github.com/dimakis/mitzo/pull/9', ['dimakis/mitzo'])).toEqual({
      owner: 'dimakis',
      name: 'mitzo',
      pr: 9,
    });
    expect(parsePrReference('#12', ['a/b', 'c/d'])).toHaveProperty('error');
    expect(parsePrReference('https://github.com/x/y/pull/9', ['dimakis/mitzo'])).toHaveProperty(
      'error',
    );
    expect(
      parsePrReference('https://evil.test/dimakis/mitzo/pull/9', ['dimakis/mitzo']),
    ).toHaveProperty('error');
  });
});
