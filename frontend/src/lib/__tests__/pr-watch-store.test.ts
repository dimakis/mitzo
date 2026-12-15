// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PR_FIRST_OBSERVATION_LABEL,
  PR_RETAINED_EVIDENCE_LABEL,
  PrMonitorInventorySchema,
  describePrMonitor,
  summarizePrMonitors,
} from '@mitzo/protocol';
import { apiFetch } from '../api-fetch';
import {
  parsePrReference,
  refreshPrWatchOverview,
  refreshSessionPrWatch,
  resetPrWatchStore,
  retryPrWatchOperation,
  startWatch,
  stopWatch,
  usePrWatchSnapshot,
  watchNewPr,
} from '../pr-watch-store';
import {
  PR_FIXTURE_HEAD,
  prProjectionFixture,
  prWatchAuthorityFixture,
} from '../../test-utils/pr-watch-fixture';
import { renderHook } from '@testing-library/react';

vi.mock('../api-fetch', () => ({ apiFetch: vi.fn(), AUTH_RESTORED_EVENT: 'auth-restored' }));

const json = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const now = 1_800_000_000_000;
const snapshot = () => renderHook(() => usePrWatchSnapshot()).result.current;

beforeEach(() => {
  sessionStorage.clear();
  resetPrWatchStore();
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

  it('renders a wake cancelled by a revoked connection as an alert', () => {
    const p = prProjectionFixture({ now });
    p.delivery = {
      id: 'wake-1',
      commandId: null,
      eventIds: ['a'.repeat(64)],
      headSha: PR_FIXTURE_HEAD,
      generation: 2,
      state: 'cancelled',
      reason: 'connection_unavailable',
      createdAt: now - 1000,
      updatedAt: now,
    };
    expect(describePrMonitor(p, now).delivery).toEqual({
      state: 'cancelled',
      label: 'Wake cancelled: the GitHub connection was revoked or changed',
      alert: true,
    });
  });

  it('shows a standing Watch whose wake login lapsed as Expired with Renew, never as On', () => {
    // The incident: the reference has no expiry, but the login it wakes the
    // chat under ended, so wakes were blocked while the control said "On".
    const lapsed = prProjectionFixture({ now });
    lapsed.watchOwnerExpiresAt = now - 1;
    const status = describePrMonitor(lapsed, now);
    expect(status.watch).toMatchObject({ state: 'expired', label: 'Expired' });
    expect(status.watch.detail).toMatch(/Renew watch/);
    expect(status.watchAction).toEqual({ kind: 'renew', label: 'Renew watch' });
    expect(status.needsYouReason).toBe(status.watch.detail);
    // Older servers without the owner expiry: the blocked wake receipt says so.
    const blocked = prProjectionFixture({ now });
    blocked.delivery = {
      id: 'wake-2',
      commandId: null,
      eventIds: ['a'.repeat(64)],
      headSha: PR_FIXTURE_HEAD,
      generation: 2,
      state: 'blocked',
      reason: 'authority_expired',
      createdAt: now - 1000,
      updatedAt: now,
    };
    expect(describePrMonitor(blocked, now).watchAction.kind).toBe('renew');
    // Renewed: a current owner expiry wins over the stale blocked receipt.
    blocked.watchOwnerExpiresAt = now + 3_600_000;
    expect(describePrMonitor(blocked, now).watch.state).toBe('on');
  });

  it('never asks to renew a Watch whose PR another chat now watches live', () => {
    // mitzo-core#60: the retired owner's lapsed Watch said "Expired · Renew"
    // and needs-you while the new owner's Watch was On the whole time.
    const lapsed = prProjectionFixture({ now });
    lapsed.watchOwnerCurrent = false;
    lapsed.coveredBy = {
      conversationId: 'new-owner',
      subscriptionId: '1f0e6c0a-6b1e-4c4f-9a57-0f6b8f0a2c11',
    };
    const covered = describePrMonitor(lapsed, now);
    expect(covered.watch).toMatchObject({ state: 'superseded', label: 'Watched in another chat' });
    expect(covered.watchAction).toEqual({ kind: 'none', label: 'Watched in another chat' });
    expect(covered.needsYou).toBe(false);
    expect(covered.attention).toBe('stopped');
    expect(summarizePrMonitors([covered])).toMatchObject({ watched: 0, needsYou: 0 });
    // A connection-lost Watch covered by another chat is not offered Renew either.
    const lost = prProjectionFixture({ now });
    lost.subscription.lifecycle = 'unavailable';
    lost.diagnostic = { code: 'connection_unavailable', stage: 'read', nextRefreshAt: null };
    lost.coveredBy = lapsed.coveredBy;
    expect(describePrMonitor(lost, now)).toMatchObject({
      watch: { state: 'superseded' },
      needsYou: false,
    });
    // Retired when another chat took the PR over: says so, never "Stopped".
    const retired = prProjectionFixture({ now });
    retired.subscription.lifecycle = 'paused';
    retired.watchRevokedAt = now - 1000;
    retired.supersededBy = { conversationId: 'new-owner', at: now - 1000 };
    expect(describePrMonitor(retired, now)).toMatchObject({
      watch: { state: 'superseded' },
      watchAction: { kind: 'none' },
      needsYou: false,
      attention: 'stopped',
    });
    // Not covered: still Expired with Renew.
    lapsed.coveredBy = null;
    expect(describePrMonitor(lapsed, now).watchAction.kind).toBe('renew');
  });

  it('names how long a refresh waits for GitHub quota', () => {
    const delayed = prProjectionFixture({ now });
    delayed.refreshState = 'quota_delayed';
    delayed.diagnostic = { code: 'quota_delayed', stage: 'read', nextRefreshAt: now + 4 * 60_000 };
    expect(describePrMonitor(delayed, now).freshness.detail).toBe(
      'Refresh is waiting for its GitHub quota (next try in 4 min).',
    );
  });

  it('treats a revoked but unexpired owner login as Expired, and keeps the evidence fresh', () => {
    // Logout or passphrase rotation revokes the login before its expiry; the
    // server reports it with delivery's own check.
    const revoked = prProjectionFixture({ now });
    revoked.watchOwnerExpiresAt = now + 3_600_000;
    revoked.watchOwnerCurrent = false;
    const status = describePrMonitor(revoked, now);
    expect(status.watch.state).toBe('expired');
    expect(status.watchAction.kind).toBe('renew');
    // Only wakes lapsed: GitHub is still observed, so freshness is its own.
    expect(status.freshness.state).toBe('current');
    expect(status.needsYouReason).toBe(status.watch.detail);
    // Current owner: On, even with an older blocked receipt.
    revoked.watchOwnerCurrent = true;
    revoked.delivery = {
      id: 'wake-3',
      commandId: null,
      eventIds: ['a'.repeat(64)],
      headSha: PR_FIXTURE_HEAD,
      generation: 2,
      state: 'blocked',
      reason: 'authority_expired',
      createdAt: now - 1000,
      updatedAt: now,
    };
    expect(describePrMonitor(revoked, now).watch.state).toBe('on');
    // A bounded Watch reference that itself expired is not observed any more.
    const ended = describePrMonitor(prProjectionFixture({ now, watch: 'expired' }), now);
    expect(ended.freshness.state).toBe('stale');
    // A legacy bounded Watch (reference with an expiry) whose login was revoked
    // before that expiry is no longer observed either: its retained evidence
    // and authority_unavailable diagnostic never read as Current or Blocked.
    const bounded = prProjectionFixture({ now });
    bounded.subscription.watch = { ...bounded.subscription.watch!, expiresAt: now + 3_600_000 };
    bounded.watchOwnerCurrent = false;
    bounded.refreshState = 'blocked';
    bounded.diagnostic = { code: 'authority_unavailable', stage: 'read', nextRefreshAt: null };
    const legacy = describePrMonitor(bounded, now);
    expect(legacy.watch.state).toBe('expired');
    expect(legacy.watchAction.kind).toBe('renew');
    expect(legacy.freshness.state).toBe('stale');
    expect(legacy.attention).not.toBe('failing');
  });

  it('names the Watch action, never the state, for every control state', () => {
    const action = (p: ReturnType<typeof prProjectionFixture>) =>
      describePrMonitor(p, now).watchAction;
    expect(action(prProjectionFixture({ now }))).toEqual({
      kind: 'stop',
      label: 'Stop watching',
    });
    expect(action(prProjectionFixture({ now, watch: 'off' }))).toEqual({
      kind: 'start',
      label: 'Watch this PR',
    });
    const stopped = prProjectionFixture({ now, watch: 'revoked' });
    stopped.watchRevokedAt = now - 1000;
    expect(action(stopped)).toEqual({ kind: 'start', label: 'Watch this PR' });
    expect(action(prProjectionFixture({ now, watch: 'expired' }))).toEqual({
      kind: 'renew',
      label: 'Renew watch',
    });
    expect(action(prProjectionFixture({ now, watch: 'paused' }))).toEqual({
      kind: 'stop',
      label: 'Stop watching',
    });
    const stopping = prProjectionFixture({ now });
    stopping.revocationPending = {
      requestId: 'r',
      expectedRevision: 3,
      expectedAuthorityRevision: 1,
    } as never;
    expect(action(stopping)).toEqual({ kind: 'none', label: 'Stopping…' });
  });

  it('accepts a standing v008 Watch (expiresAt null) on the wire and shows it on', () => {
    const p = prProjectionFixture({ now });
    expect(p.subscription.watch?.expiresAt).toBeNull();
    const wire = PrMonitorInventorySchema.safeParse({
      executionAvailable: true,
      executionDigest: 'd'.repeat(64),
      subscriptions: [p],
    });
    expect(wire.success).toBe(true);
    expect(describePrMonitor(p, now).watch).toMatchObject({ state: 'on', expiresAt: null });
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

  it('a paused chat (unrevoked Watch) is Paused, not Stopped, and stays stoppable', () => {
    const paused = prProjectionFixture({ now, watch: 'paused' });
    paused.refreshState = 'blocked';
    const status = describePrMonitor(paused, now);
    expect(status.watch.state).toBe('paused');
    expect(status.freshness.state).toBe('stale');
    expect(status.attention).not.toBe('failing');
    // An older server without watchRevokedAt is never assumed revoked.
    delete paused.watchRevokedAt;
    expect(describePrMonitor(paused, now).watch.state).toBe('paused');
  });

  it('a pending Stop or expired Watch with authority_unavailable is not a failing dependency', () => {
    for (const p of [
      Object.assign(prProjectionFixture({ now }), {
        revocationPending: {
          requestId: 'stop-1',
          expectedRevision: 3,
          expectedAuthorityRevision: 1,
        },
      }),
      prProjectionFixture({ now, watch: 'expired' }),
    ]) {
      p.refreshState = 'blocked';
      p.diagnostic = { code: 'authority_unavailable', stage: 'read', nextRefreshAt: null };
      const status = describePrMonitor(p, now);
      expect(status.freshness.state).not.toBe('dependency');
      expect(status.attention).not.toBe('failing');
    }
    const stopping = Object.assign(prProjectionFixture({ now }), {
      revocationPending: { requestId: 'stop-1', expectedRevision: 3, expectedAuthorityRevision: 1 },
    });
    expect(describePrMonitor(stopping, now).freshness.detail).not.toMatch(/Watch this PR/);
  });

  it('surfaces dependency and stale states instead of healthy status', () => {
    const blocked = prProjectionFixture({ now });
    blocked.refreshState = 'blocked';
    blocked.diagnostic = { code: 'connection_unavailable', stage: 'read', nextRefreshAt: null };
    const status = describePrMonitor(blocked, now);
    expect(status.freshness.state).toBe('dependency');
    expect(status.attention).toBe('failing');
    const old = prProjectionFixture({ now: now - 3600_000 });
    expect(describePrMonitor(old, now).freshness).toMatchObject({
      state: 'stale',
      label: PR_RETAINED_EVIDENCE_LABEL,
    });
  });

  it("uses #1439's wording for quota, head changes, incomplete and first reads", () => {
    const text = (code: 'quota_delayed' | 'head_changed' | 'rate_limited') => {
      const p = prProjectionFixture({ now });
      p.refreshState = code === 'quota_delayed' ? 'quota_delayed' : 'stale';
      p.diagnostic = { code, stage: 'read', nextRefreshAt: null };
      return describePrMonitor(p, now).freshness.detail;
    };
    expect(text('quota_delayed')).toBe('Refresh is waiting for its GitHub quota.');
    expect(text('head_changed')).toBe('The PR head changed during refresh.');
    expect(text('rate_limited')).toBe('GitHub rate limit reached.');
    const partial = prProjectionFixture({ now });
    partial.refreshState = 'partial';
    expect(describePrMonitor(partial, now).freshness.detail).toBe('Evidence is incomplete.');
    const first = prProjectionFixture({ now });
    first.subscription.lastSuccessfulRefreshAt = null;
    expect(describePrMonitor(first, now).freshness.label).toBe(PR_FIRST_OBSERVATION_LABEL);
  });

  it('reports a merge arm for an older head as disarmed by the new push', () => {
    const p = prProjectionFixture({ now });
    p.subscription.merge = { id: 'm', headSha: 'f'.repeat(40), baseSha: 'c'.repeat(40) };
    const status = describePrMonitor(p, now);
    expect(status.mergeWhenReady.state).toBe('disarmed');
    expect(status.needsYou).toBe(true);
  });

  it('a stopped Watch with stale failing CI is not watched, urgent or needing you', () => {
    const stopped = describePrMonitor(
      prProjectionFixture({
        now,
        ci: 'failed',
        watch: 'revoked',
        id: 'a1b2c3d4-0000-4000-8000-000000000003',
      }),
      now,
    );
    expect(stopped.attention).toBe('stopped');
    expect(stopped.needsYou).toBe(false);
    const watching = describePrMonitor(
      prProjectionFixture({ now, ci: 'pending', id: 'a1b2c3d4-0000-4000-8000-000000000004' }),
      now,
    );
    const summary = summarizePrMonitors([stopped, watching]);
    expect(summary).toMatchObject({ watched: 1, needsYou: 0, urgency: 'in_progress' });
    expect(summary.sorted.map((s) => s.attention)).toEqual(['in_progress', 'stopped']);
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
    await startWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('blocked');

    resetPrWatchStore();
    vi.mocked(apiFetch).mockResolvedValueOnce(json(400, {})).mockResolvedValue(json(503, {}));
    await startWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('failed');

    resetPrWatchStore();
    vi.mocked(apiFetch)
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValue(json(503, {}));
    await startWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('uncertain');

    resetPrWatchStore();
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(201, prWatchAuthorityFixture(projection, false, now)))
      .mockResolvedValue(json(503, {}));
    await startWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('delivered');
  });

  it('sends changes from an insecure (plain HTTP) context without crypto.randomUUID', async () => {
    const original = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      const projection = prProjectionFixture({ now });
      vi.mocked(apiFetch)
        .mockResolvedValueOnce(json(200, prWatchAuthorityFixture(projection, true, now)))
        .mockResolvedValue(json(503, {}));
      await stopWatch(projection);
      const body = JSON.parse(String(vi.mocked(apiFetch).mock.calls[0][1]?.body));
      expect(body.requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(snapshot().operations.at(-1)?.state).toBe('delivered');
    } finally {
      Object.defineProperty(globalThis.crypto, 'randomUUID', {
        value: original,
        configurable: true,
      });
    }
  });

  it('a stale-revision 409 fails (not retryable); only retry-same codes are uncertain', async () => {
    const projection = prProjectionFixture({ now });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(409, { code: 'watch_scope_changed' }))
      .mockResolvedValue(json(503, {}));
    await stopWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('failed');

    resetPrWatchStore();
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(409, { code: 'watch_revoke_unconfirmed' }))
      .mockResolvedValue(json(503, {}));
    await stopWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('uncertain');
  });

  it('releases an uncertain change once the subscription revision moved past it', async () => {
    const projection = prProjectionFixture({ now });
    vi.mocked(apiFetch)
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValue(json(503, {}));
    await stopWatch(projection);
    expect(snapshot().operations.at(-1)?.state).toBe('uncertain');
    await new Promise((r) => setTimeout(r, 0));
    const moved = prProjectionFixture({ now });
    moved.subscription.revision = 5; // changed elsewhere; Watch still on
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue(
      json(200, {
        executionAvailable: true,
        executionDigest: 'd'.repeat(64),
        subscriptions: [moved],
      }),
    );
    await refreshSessionPrWatch('chat-1');
    expect(snapshot().operations.at(-1)).toMatchObject({ state: 'failed' });
    expect(snapshot().operations.at(-1)?.message).toMatch(/Superseded/);
  });

  it('refreshes the cross-chat overview after a confirmed change', async () => {
    const projection = prProjectionFixture({ now });
    vi.mocked(apiFetch).mockResolvedValueOnce(
      json(200, {
        observedAt: now,
        truncated: false,
        items: [{ conversationId: 'chat-1', conversationTitle: 'Chat', projection }],
      }),
    );
    await refreshPrWatchOverview();
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(200, prWatchAuthorityFixture(projection, true, now)))
      .mockResolvedValue(json(503, {}));
    await stopWatch(projection);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const paths = vi.mocked(apiFetch).mock.calls.map(([path]) => path);
    expect(paths).toContain('/api/pr-monitor');
  });

  it('v008: Watch needs no passphrase, duration or scope, only revision fences', async () => {
    const projection = prProjectionFixture({ now, watch: 'revoked' });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(201, prWatchAuthorityFixture(projection, false, now)))
      .mockResolvedValue(json(503, {}));
    await startWatch(projection);
    const [path, init] = vi.mocked(apiFetch).mock.calls[0];
    expect(path).toBe(`/api/sessions/chat-1/access-grants/pr-watch/${projection.subscription.id}`);
    expect(JSON.parse(String(init?.body))).toEqual({
      requestId: expect.any(String),
      expectedRevision: 3,
      expectedAuthorityRevision: 2,
    });
    expect(snapshot().operations.at(-1)?.state).toBe('delivered');
  });

  it('adding a PR is one request and the server starts Watch', async () => {
    const watching = prProjectionFixture({ now });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(201, { projection: watching }))
      .mockResolvedValue(json(503, {}));
    await watchNewPr('chat-1', {
      connectionId: watching.subscription.github.connectionId,
      connectionRevision: 4,
      owner: 'dimakis',
      name: 'mitzo',
      pr: 1432,
      expectedExecutionDigest: 'd'.repeat(64),
    });
    const posts = vi.mocked(apiFetch).mock.calls.filter(([, i]) => i?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body))).not.toHaveProperty('csrf');
    expect(snapshot().operations.at(-1)).toMatchObject({
      state: 'delivered',
      subscriptionId: watching.subscription.id,
    });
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
    await startWatch(projection);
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
    await retryPrWatchOperation(snapshot().operations[0]);
    const retryBody = JSON.parse(String(vi.mocked(apiFetch).mock.calls[0][1]?.body));
    expect(retryBody.requestId).toBe(firstBody.requestId);
    expect(snapshot().operations[0].state).toBe('delivered');
  });

  it('settles an uncertain Watch from observed state without resending', async () => {
    const off = prProjectionFixture({ now, watch: 'off' });
    vi.mocked(apiFetch).mockRejectedValueOnce(new TypeError('network'));
    vi.mocked(apiFetch).mockResolvedValueOnce(json(503, {}));
    await startWatch(off);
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
