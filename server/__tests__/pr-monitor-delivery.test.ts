import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PrMonitorDeliveryReceiptSchema,
  type PrMonitorFinding,
  type PrMonitorSubscription,
} from '@mitzo/protocol';
import { EventStore } from '../event-store.js';
import { SessionPromptError, SessionPromptStore } from '../session-prompt-store.js';
import { SessionPromptService, type SessionPromptPort } from '../session-prompt-service.js';
import { createPrMonitorDelivery } from '../pr-monitor-delivery.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';

const OP = 'ordinary:user';
const CHAT = 'chat';
const LOGIN = { id: 'login', expiresAt: Date.now() + 3_600_000 };
const HEAD = 'a'.repeat(40);
const HEAD2 = 'd'.repeat(40);
type Binding = PrMonitorSubscription['execution']['binding'];
const binding = (
  harness: 'codex' | 'claude-sdk' = 'codex',
  location: 'local' | 'openshell' = 'local',
): Binding =>
  ({
    version: 2,
    account: {
      accountId: 'personal',
      provider: harness === 'codex' ? 'openai-codex' : 'anthropic-claude',
      profileRevision: '1',
    },
    harness: { implementation: harness },
    execution: {
      location,
      targetId: location === 'local' ? 'mac' : 'sandbox',
      targetRevision: '1',
    },
  }) as Binding;
const failure = (job = 2): PrMonitorFinding => ({
  kind: 'ci_failure',
  sourceIds: [`run:1:attempt:1:job:${job}:failed`],
  summary: 'test (ubuntu) failed:\n  expected 1 to be 2',
  references: [
    {
      kind: 'job',
      id: String(job),
      url: `https://github.com/owner/repo/actions/runs/1/job/${job}`,
    },
  ],
  truncated: false,
});

const cleanup: Array<() => void> = [];
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn()),
);

function fixture(runtime: Binding = binding(), pageSize?: number) {
  const root = mkdtempSync(join(tmpdir(), 'pr-delivery-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'events.db');
  const events = new EventStore(path);
  cleanup.push(() => events.close());
  events.upsertSession({ sessionId: CHAT });
  const execution = {
    binding: runtime,
    selectionRevision: 's1',
    profileRevision: 'p1',
    workspaceId: 'workspace',
  };
  const s = events.prMonitor;
  /** One subscription per PR in the same chat; distinct PR node identities. */
  const create = (pr = 7) => {
    const sid = randomUUID();
    s.create(randomUUID(), {
      version: 1,
      id: sid,
      revision: 1,
      operatorId: OP,
      conversationId: CHAT,
      github: {
        connectionId: randomUUID(),
        identityRevision: '1',
        repositoryId: 'repo-node',
        owner: 'owner',
        name: 'repo',
        pr,
        prNodeId: pr === 7 ? 'pr-node' : `pr-node-${pr}`,
      },
      execution,
      head: null,
      watch: null,
      autoFix: null,
      merge: null,
      lifecycle: 'paused',
      lastAttemptAt: null,
      lastSuccessfulRefreshAt: null,
      nextRefreshAt: null,
      snapshotRevision: 0,
      eligibilityRevision: 0,
      eligibilityDigest: 'b'.repeat(64),
    });
    return sid;
  };
  const id = create();
  const watch = (change: (previous: ReturnType<typeof s.authority>) => object, id_ = id) => {
    const id = id_;
    const view = s.read(OP, CHAT, id);
    const previous = s.authority(id, 'pr-watch');
    return s.mutateAuthority({
      requestId: randomUUID(),
      fingerprint: randomUUID(),
      operatorId: OP,
      conversationId: CHAT,
      subscriptionId: id,
      expectedRevision: view.subscription.revision,
      expectedAuthorityRevision: previous?.revision ?? 0,
      kind: 'pr-watch',
      assertCurrent: () => undefined,
      change: (p) =>
        ({
          version: 1,
          id: p?.id ?? randomUUID(),
          revision: (p?.revision ?? 0) + 1,
          kind: 'pr-watch',
          subscriptionId: id,
          conversationId: CHAT,
          issuer: {
            realm: 'ordinary',
            subject: 'user',
            authSessionId: LOGIN.id,
            authExpiresAt: LOGIN.expiresAt,
          },
          scope: {
            connectionId: view.subscription.github.connectionId,
            connectionRevision: '1',
            githubPrincipalId: '42',
            repositoryId: 'repo-node',
            prNodeId: view.subscription.github.prNodeId,
          },
          settingsDigest: null,
          maxAttemptsPerBatch: null,
          maxCommandsPerHour: null,
          expiresAt: Date.now() + 3_000_000,
          revokedAt: null,
          ...change(p),
        }) as never,
    });
  };
  // Observation writes require the controller lease, whose clock is monotonic
  // per subscription. Observed long enough ago that the settle delay elapsed.
  let clock = 0;
  const claimed = <T>(sid: string, write: (claim: never, now: number) => T): T => {
    clock = Math.max(clock + 1, Date.now() - 120_000);
    const now = clock;
    const claim = s.leases.acquire(s.read(OP, CHAT, sid).subscription, now)!;
    try {
      return write(claim as never, now);
    } finally {
      s.leases.release(claim);
    }
  };
  const publish = (
    findings: PrMonitorFinding[],
    head = HEAD,
    baseline = false,
    id_ = id,
    state: 'open' | 'merged' | 'closed' = 'open',
  ) =>
    claimed(id_, (claim, now) => {
      const view = s.read(OP, CHAT, id_);
      return s.publish({
        claim,
        now: () => now,
        operatorId: OP,
        conversationId: CHAT,
        subscriptionId: id_,
        expectedRevision: view.subscription.revision,
        expectedSnapshotRevision: view.subscription.snapshotRevision,
        snapshot: {
          title: 'Example',
          state,
          headSha: head,
          baseSha: 'c'.repeat(40),
          complete: true,
          observedAt: now,
          ci: findings.length ? 'failed' : 'passed',
          review: 'none',
        },
        findings,
        baseline,
        refreshAfterMs: 600_000,
        assertCurrent: () => undefined,
      });
    });
  const fail = (diagnostic: Parameters<typeof s.fail>[0]['diagnostic'], id_ = id) =>
    claimed(id_, (claim, now) => {
      const view = s.read(OP, CHAT, id_);
      return s.fail({
        claim,
        now: () => now,
        operatorId: OP,
        conversationId: CHAT,
        subscriptionId: id_,
        expectedRevision: view.subscription.revision,
        expectedSnapshotRevision: view.subscription.snapshotRevision,
        diagnostic,
      });
    });
  const ports = {
    execution: vi.fn((_: string) => structuredClone(execution) as typeof execution),
    persistent: vi.fn(() => true),
    loginCurrent: vi.fn((_: { id: string; expiresAt: number }) => true),
    fence: vi.fn((_c: string, _s: string, _terminal?: boolean) => undefined as void),
  };
  const wakes = createPrMonitorDelivery({
    store: s,
    execution: (cid) => ports.execution(cid),
    hasPersistentRevocationAuthority: () => ports.persistent(),
    isLoginCurrent: (auth) => ports.loginCurrent(auth),
    fence: (cid, sid, terminal) => ports.fence(cid, sid, terminal),
    ...(pageSize ? { pageSize } : {}),
  });
  // Native ordinary admission boundary: busy state, admission and its receipt.
  const port = {
    authorized: vi.fn(() => true),
    inspect: vi.fn<SessionPromptPort['inspect']>(async () => ({ busy: false })),
    deliver: vi.fn<SessionPromptPort['deliver']>(async (_d, _signal, current) => current()),
    receipt: vi.fn<SessionPromptPort['receipt']>(() => 'absent'),
    close: vi.fn(),
  };
  const passive = {
    reconcileDue: vi.fn(async () => undefined),
    stopConversation: vi.fn((cid: string, reason: 'deleted' | 'stopped') =>
      s.stopConversation(cid, reason),
    ),
    close: vi.fn(async () => undefined),
    wakes,
  };
  let prompts = new SessionPromptStore(path);
  let service = new SessionPromptService(prompts, port, passive);
  cleanup.push(() => {
    service.close();
    prompts.close();
  });
  return {
    id,
    create,
    s,
    port,
    ports,
    watch,
    publish,
    fail,
    passive,
    get prompts() {
      return prompts;
    },
    get service() {
      return service;
    },
    /** Process restart: fresh queue owner and scheduler on the same database. */
    restart() {
      service.close();
      prompts.close();
      prompts = new SessionPromptStore(path);
      service = new SessionPromptService(prompts, port, passive);
    },
    receipt: () => prompts.prReceipt(id),
  };
}

/** Watching, baseline taken, then one actionable CI failure on HEAD. */
function actionable(runtime?: Binding) {
  const f = fixture(runtime);
  f.watch(() => ({}));
  f.publish([], HEAD, true);
  f.publish([failure()]);
  return f;
}

describe('PR Watch wake delivery through the ordinary prompt queue', () => {
  it('admits zero model turns while nothing actionable happens', async () => {
    const f = fixture();
    f.watch(() => ({}));
    f.publish([], HEAD, true);
    for (let i = 0; i < 5; i++) {
      f.publish([]);
      await f.service.tick();
    }
    // A pre-existing failure seen at Watch baseline is status, not a wake.
    f.publish([failure()], HEAD2, true);
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.port.inspect).not.toHaveBeenCalled();
    expect(f.prompts.deliveries()).toEqual([]);
    expect(f.receipt()).toEqual({ delivery: null, wakes: 0 });
  });

  it('wakes an idle chat once with a short, exact and untrusted-content message', async () => {
    const f = actionable();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    const delivery = f.port.deliver.mock.calls[0]![0];
    const text = sessionPromptText(delivery);
    expect(text).toContain('PR Watch · owner/repo#7 · head aaaaaaaaaaaa');
    expect(text).toContain('CI failed: "test (ubuntu) failed: expected 1 to be 2"');
    expect(text).toContain('https://github.com/owner/repo/actions/runs/1/job/2');
    expect(text).toContain('untrusted GitHub content');
    expect(text).toContain('grants no additional permissions');
    expect(text).toMatch(/Suggested next step: Read the failing job log/);
    expect(text.length).toBeLessThan(1200);
    expect(delivery.auth).toEqual({ id: LOGIN.id, expiresAt: LOGIN.expiresAt });
    const { delivery: receipt, wakes } = f.receipt();
    expect(PrMonitorDeliveryReceiptSchema.parse(receipt)).toMatchObject({
      state: 'delivered',
      reason: null,
      headSha: HEAD,
      generation: 1,
      commandId: delivery.commandId,
    });
    expect(wakes).toBe(1);
  });

  it('wakes once on a merged PR, past the hourly cap, while stale problem wakes are cancelled', async () => {
    const f = fixture();
    f.watch(() => ({}));
    f.publish([], HEAD, true);
    f.publish([failure()]);
    // The chat is busy, so the CI failure wake stays queued...
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    expect(f.prompts.deliveries(['pending'])).toHaveLength(1);
    // ...then the PR merges: the failure is stale; only the milestone remains.
    const merged: PrMonitorFinding = {
      kind: 'pr_merged',
      sourceIds: [`merged:${HEAD}`],
      summary: 'The pull request was merged.',
      references: [],
      truncated: false,
    };
    const view = f.publish([failure(), merged], HEAD, false, f.id, 'merged');
    expect(view.subscription.lifecycle).toBe('merged');
    expect(view.outbox?.eventIds).toHaveLength(1);
    f.port.inspect.mockResolvedValue({ busy: false });
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    const text = sessionPromptText(f.port.deliver.mock.calls[0]![0]);
    expect(text).toContain('Merged: "The pull request was merged."');
    expect(text).not.toContain('CI failed');
    expect(text).toContain('record completion evidence');
    // The terminal fence is used: observation would refuse a merged row.
    expect(f.ports.fence).toHaveBeenCalledWith(CHAT, f.id, true);
    expect(
      f.prompts.deliveries().filter((d) => d.state === 'cancelled').length,
    ).toBeGreaterThanOrEqual(1);
    // Once its final wake is recorded, the finished PR's outbox is retired so
    // later wake collections never re-read it.
    await f.service.tick();
    expect(f.s.read(OP, CHAT, f.id).outbox).toBeNull();
    expect(f.s.wakeCandidates(Date.now() + 3_600_000)).toEqual([]);
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
  });

  it('names milestone wakes (CI green, merge verdict) with their own next step', async () => {
    const f = fixture();
    f.watch(() => ({}));
    f.publish([], HEAD, true);
    f.publish([
      {
        kind: 'ci_passed',
        sourceIds: ['ci-passed:x'],
        summary: 'All current-head CI jobs passed.',
        references: [],
        truncated: false,
      },
      {
        kind: 'review_approved',
        sourceIds: ['comment:9:head:rev'],
        summary: 'Centaur recommends merge for this head.',
        references: [
          {
            kind: 'comment',
            id: '9',
            url: 'https://github.com/owner/repo/pull/7#issuecomment-9',
          },
        ],
        truncated: false,
      },
    ]);
    await f.service.tick();
    const text = sessionPromptText(f.port.deliver.mock.calls[0]![0]);
    expect(text).toContain('CI passed:');
    expect(text).toContain('Review recommends merge:');
    expect(text).toContain('#issuecomment-9');
    expect(text).toContain('required merge gate');
  });

  it('ignores duplicate polls, webhooks and ticks for the same event and head', async () => {
    const f = actionable();
    await Promise.all([f.service.tick(), f.service.tick()]);
    f.publish([failure()]);
    f.publish([failure()]);
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.prompts.deliveries()).toHaveLength(1);
  });

  it('does not re-wake after a restart, and reconciles a lost reply without resending', async () => {
    const f = actionable();
    await f.service.tick();
    f.restart();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);

    // New finding; the process dies after claim, before the reply arrives.
    f.publish([failure(), failure(3)]);
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    const [pending] = f.prompts.deliveries(['pending']);
    expect(pending!.pr!.eventIds).toHaveLength(1);
    expect(f.prompts.claim(pending!.id)).toBe(true);
    f.restart();
    f.port.inspect.mockResolvedValue({ busy: false });
    f.port.receipt.mockReturnValue('uncertain');
    await f.service.tick();
    await f.service.tick();
    expect(f.receipt().delivery).toMatchObject({ state: 'uncertain', id: pending!.id });
    // Another new event cannot bypass the unreconciled original.
    f.publish([failure(), failure(3), failure(4)]);
    await f.service.tick();
    expect(f.prompts.deliveries().filter((d) => d.kind === 'pr-monitor')).toHaveLength(2);
    f.port.receipt.mockReturnValue('accepted');
    await f.service.tick();
    expect(f.receipt().delivery).toMatchObject({ state: 'delivered', id: pending!.id });
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    // Only now is the remaining unseen event eligible for its own single wake.
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(2);
    expect(f.port.deliver.mock.calls[1]![0].pr!.eventIds).toHaveLength(1);
  });

  it('keeps wakes queued while busy and delivers them FIFO once idle', async () => {
    const f = actionable();
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.receipt().delivery).toMatchObject({ state: 'queued' });
    const message = await f.service.send(
      { requestId: randomUUID(), sessionId: CHAT, text: 'peer note' },
      LOGIN,
      'peer',
    );
    f.port.inspect.mockResolvedValue({ busy: false });
    await f.service.tick();
    expect(f.port.deliver.mock.calls.map(([d]) => d.kind)).toEqual(['pr-monitor', 'agent']);
    expect(f.port.deliver.mock.calls[1]![0].id).toBe(message.id);
    expect(f.receipt().delivery).toMatchObject({ state: 'delivered' });
  });

  it('defers a queued wake through a transient refresh failure instead of losing it', async () => {
    const f = actionable();
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    f.fail({ code: 'rate_limited', stage: 'read', nextRefreshAt: 0 });
    f.port.inspect.mockResolvedValue({ busy: false });
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.receipt().delivery).toMatchObject({ state: 'queued' });
    f.publish([failure()]);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
  });

  it('cancels a queued wake when its head is superseded and wakes once for the new head', async () => {
    const f = actionable();
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    f.publish([failure(9)], HEAD2);
    f.port.inspect.mockResolvedValue({ busy: false });
    await f.service.tick();
    // The new head is not held behind the superseded wake; the old one is cancelled.
    const all = f.prompts.deliveries().filter((d) => d.kind === 'pr-monitor');
    expect(all.map((d) => [d.state, d.reason ?? null, d.pr!.headSha])).toEqual([
      ['cancelled', 'stale_head', HEAD],
      ['accepted', null, HEAD2],
    ]);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.port.deliver.mock.calls[0]![0].pr!.headSha).toBe(HEAD2);
  });

  it('blocks without authority and never wakes on expired or revoked Watch', async () => {
    const expired = actionable();
    expired.ports.loginCurrent.mockReturnValue(false);
    await expired.service.tick();
    expect(expired.receipt().delivery).toMatchObject({
      state: 'blocked',
      reason: 'authority_expired',
      commandId: null,
    });
    expired.ports.loginCurrent.mockReturnValue(true);
    await expired.service.tick();
    expect(expired.port.deliver).not.toHaveBeenCalled();

    const revoked = actionable();
    revoked.port.inspect.mockResolvedValue({ busy: true });
    await revoked.service.tick();
    revoked.s.beginWatchRevocation({
      requestId: randomUUID(),
      fingerprint: 'f',
      operatorId: OP,
      conversationId: CHAT,
      subscriptionId: revoked.id,
      expectedRevision: revoked.s.read(OP, CHAT, revoked.id).subscription.revision,
      expectedAuthorityRevision: 1,
      assertCurrent: () => undefined,
    });
    revoked.port.inspect.mockResolvedValue({ busy: false });
    await revoked.service.tick();
    expect(revoked.port.deliver).not.toHaveBeenCalled();
    expect(revoked.receipt().delivery).toMatchObject({
      state: 'cancelled',
      reason: 'authority_revoked',
    });
  });

  it('records permission loss as blocked and fences authority again across admission', async () => {
    const lost = actionable();
    lost.ports.persistent.mockReturnValue(false);
    await lost.service.tick();
    expect(lost.receipt().delivery).toMatchObject({ state: 'blocked', reason: 'permission_lost' });

    const midway = actionable();
    midway.port.inspect.mockImplementation(async () => {
      midway.ports.persistent.mockReturnValue(false);
      return { busy: false };
    });
    await midway.service.tick();
    expect(midway.port.deliver).not.toHaveBeenCalled();
    expect(midway.receipt().delivery).toMatchObject({
      state: 'cancelled',
      reason: 'permission_lost',
    });
  });

  it('cancels queued wakes for cancelled, stopped and deleted chats', async () => {
    for (const end of ['cancel', 'stopped', 'deleted'] as const) {
      const f = actionable();
      f.port.inspect.mockResolvedValue({ busy: true });
      await f.service.tick();
      if (end === 'cancel') await f.service.cancelSession(CHAT);
      else f.s.stopConversation(CHAT, end);
      f.port.inspect.mockResolvedValue({ busy: false });
      await f.service.tick();
      expect(f.port.deliver).not.toHaveBeenCalled();
      expect(f.receipt().delivery).toMatchObject({
        state: 'cancelled',
        reason: 'conversation_unavailable',
      });
    }
  });

  it('blocks when the chat binding changed or the chat is unavailable', async () => {
    const changed = actionable();
    changed.ports.execution.mockImplementation(() => ({
      binding: binding('claude-sdk'),
      selectionRevision: 's1',
      profileRevision: 'p1',
      workspaceId: 'workspace',
    }));
    await changed.service.tick();
    expect(changed.receipt().delivery).toMatchObject({
      state: 'blocked',
      reason: 'conversation_unavailable',
    });
    const busy = actionable();
    busy.ports.execution.mockImplementation(() => {
      throw Error('conversation_busy');
    });
    await busy.service.tick();
    expect(busy.receipt().delivery).toMatchObject({ state: 'queued' });
    expect(busy.port.deliver).not.toHaveBeenCalled();
  });

  it('uses each supported runtime owner and keeps Claude on OpenShell explicitly blocked', async () => {
    for (const [harness, location] of [
      ['codex', 'local'],
      ['claude-sdk', 'local'],
      ['codex', 'openshell'],
    ] as const) {
      const f = actionable(binding(harness, location));
      await f.service.tick();
      expect(f.port.deliver).toHaveBeenCalledTimes(1);
    }
    const blocked = actionable(binding('claude-sdk', 'openshell'));
    await blocked.service.tick();
    expect(blocked.port.deliver).not.toHaveBeenCalled();
    expect(blocked.receipt().delivery).toMatchObject({
      state: 'blocked',
      reason: 'runtime_unsupported',
    });
  });

  it('records a detached or suspended OpenShell refusal as failed without a resend', async () => {
    const f = actionable(binding('codex', 'openshell'));
    f.port.deliver.mockRejectedValue(
      new SessionPromptError('The session needs attention before it can resume.', 422),
    );
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.receipt().delivery).toMatchObject({ state: 'failed', reason: 'admission_refused' });
  });

  it('keeps a late native acceptance and never duplicates the wake', async () => {
    const f = actionable();
    f.port.deliver.mockRejectedValue(Error('reply lost'));
    f.port.receipt.mockReturnValue('accepted');
    await f.service.tick();
    await f.service.tick();
    f.publish([failure()]);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.receipt()).toMatchObject({ delivery: { state: 'delivered' }, wakes: 1 });
  });

  it('names only events not yet woken, so a follow-up wake never repeats handled work', async () => {
    const f = actionable();
    await f.service.tick();
    f.publish([failure(), failure(3)]);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(2);
    const second = f.port.deliver.mock.calls[1]![0];
    expect(second.pr!.eventIds).toHaveLength(1);
    expect(second.text).toContain('/job/3');
    expect(second.text).not.toContain('/job/2');
  });

  it('lets a new head or a renewed Watch wake past an old receipt that stays uncertain', async () => {
    const f = actionable();
    f.port.deliver.mockRejectedValueOnce(Error('reply lost'));
    f.port.receipt.mockReturnValue('uncertain');
    await f.service.tick();
    const stuck = f.receipt().delivery!;
    expect(stuck.state).toBe('uncertain');
    // Same head and Watch: still held for reconciliation.
    f.publish([failure(), failure(3)]);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    // Renewed Watch: a new baseline, then a new actionable event wakes once.
    f.watch(() => ({}));
    f.publish([failure(), failure(3)], HEAD, true);
    f.publish([failure(), failure(3), failure(4)]);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(2);
    expect(f.port.deliver.mock.calls[1]![0].text).toContain('/job/4');
    // New head: not blocked by either earlier receipt.
    f.port.receipt.mockReturnValue('absent');
    f.publish([failure(9)], HEAD2);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(3);
    expect(f.prompts.delivery(stuck.id).state).toBe('uncertain');
    expect(f.port.deliver.mock.calls.filter(([d]) => d.id === stuck.id)).toHaveLength(1);
  });

  it('re-proves Watch and live connection scope through the consent fence right before admission', async () => {
    const f = actionable();
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    expect(f.receipt().delivery).toMatchObject({ state: 'queued' });
    // Busy owners inside the fence keep the wake queued, never cancel it.
    f.ports.fence.mockImplementation(() => {
      throw Error('connection_busy');
    });
    f.port.inspect.mockResolvedValue({ busy: false });
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.receipt().delivery).toMatchObject({ state: 'queued' });
    // Connection revoked/changed before observation notices: cancelled, no wake.
    f.ports.fence.mockImplementation(() => {
      throw Error('connection_unavailable');
    });
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.receipt().delivery).toMatchObject({
      state: 'cancelled',
      reason: 'connection_unavailable',
    });
    expect(f.ports.fence).toHaveBeenCalledWith(CHAT, f.id, false);
  });

  it('keeps a wake queued when shutdown closes the fence mid-admission, then wakes once after restart', async () => {
    const f = actionable();
    // Shutdown starts while the first wake is being admitted; the closed
    // controller's fence now refuses as if the chat were unavailable.
    f.port.inspect.mockImplementationOnce(async () => {
      f.service.close();
      f.ports.fence.mockImplementation(() => {
        throw Error('conversation_unavailable');
      });
      return { busy: false };
    });
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.receipt().delivery).toMatchObject({ state: 'queued' });
    f.ports.fence.mockImplementation(() => undefined);
    f.restart();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.receipt().delivery).toMatchObject({ state: 'delivered' });
  });

  it('rotates candidates so persistent, already-woken failures cannot starve a new one', async () => {
    const f = fixture(binding(), 1);
    const old = f.id,
      fresh = f.create(8);
    for (const sid of [old, fresh]) {
      f.watch(() => ({}), sid);
      f.publish([], HEAD, true, sid);
    }
    f.publish([failure()], HEAD, false, old);
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    // The old outbox keeps its earlier availableAt and stays first in order.
    f.publish([failure()], HEAD, false, old);
    f.publish([failure(5)], HEAD, false, fresh);
    for (let i = 0; i < 3; i++) await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(2);
    expect(f.port.deliver.mock.calls[1]![0].pr!.subscriptionId).toBe(fresh);
  });
});

describe('standing (auto) Watch wakes', () => {
  const standing = () => ({
    issuer: {
      realm: 'standing',
      subject: 'pr-owner-chat',
      grantedBy: 'agent-publish',
      grantedAt: Date.now(),
      authSessionId: LOGIN.id,
      authExpiresAt: LOGIN.expiresAt,
    },
    expiresAt: null,
  });
  /** `count` PRs in one chat, each with one actionable failure on HEAD. */
  function chat(count: number, issuer: () => object) {
    const f = fixture();
    const ids = [f.id, ...Array.from({ length: count - 1 }, (_, i) => f.create(20 + i))];
    for (const sid of ids) {
      f.watch(issuer, sid);
      f.publish([], HEAD, true, sid);
      f.publish([failure()], HEAD, false, sid);
    }
    return { f, ids };
  }
  afterEach(() => vi.restoreAllMocks());

  it('wakes under the owning login with no expiry, and blocks while that login is lapsed', async () => {
    const { f } = chat(1, standing);
    expect(f.s.authority(f.id, 'pr-watch')).toMatchObject({
      expiresAt: null,
      issuer: { realm: 'standing' },
    });
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.port.deliver.mock.calls[0]![0].auth).toEqual({
      id: LOGIN.id,
      expiresAt: LOGIN.expiresAt,
    });
    const lapsed = chat(1, standing).f;
    lapsed.ports.loginCurrent.mockReturnValue(false);
    await lapsed.service.tick();
    expect(lapsed.port.deliver).not.toHaveBeenCalled();
    expect(lapsed.receipt().delivery).toMatchObject({
      state: 'blocked',
      reason: 'authority_expired',
    });
  });

  it('admits at most 3 standing wakes per chat per rolling hour and queues the rest', async () => {
    const { f, ids } = chat(4, standing);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await f.service.tick();
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(3);
    // Candidate order follows (availableAt, id); exactly one wake is held.
    const states = () => ids.map((sid) => f.prompts.prReceipt(sid).delivery?.state).sort();
    expect(states()).toEqual(['delivered', 'delivered', 'delivered', 'queued']);
    now += 3_600_001;
    // The cap frees, but hour-old evidence no longer proves the head.
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(3);
    for (const sid of ids) f.publish([failure()], HEAD, false, sid);
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(4);
    expect(states()).toEqual(['delivered', 'delivered', 'delivered', 'delivered']);
  });

  it('keeps ordinary login-bound Watch uncapped, exactly as before', async () => {
    const { f } = chat(4, () => ({}));
    await f.service.tick();
    expect(f.port.deliver).toHaveBeenCalledTimes(4);
  });
});
