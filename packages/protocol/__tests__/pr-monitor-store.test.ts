import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../src/event-store.js';
import { PrMonitorSubscriptionSchema } from '../src/pr-monitor.js';

const id = '9c6bb0d4-081f-4f55-86f8-60c703452053';
const sha = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const input = () => ({
  version: 1 as const,
  id,
  revision: 1,
  operatorId: 'ordinary:user',
  conversationId: 'chat',
  github: {
    connectionId: id,
    identityRevision: '1',
    repositoryId: 'repo-node',
    owner: 'owner',
    name: 'repo',
    pr: 7,
    prNodeId: 'pr-node',
  },
  execution: {
    binding: {
      version: 2 as const,
      account: { accountId: 'personal', provider: 'openai-codex' as const, profileRevision: '1' },
      harness: { implementation: 'codex' as const },
      execution: { location: 'local' as const, targetId: 'mac', targetRevision: '1' },
    },
    selectionRevision: '1',
    profileRevision: '1',
    workspaceId: 'workspace',
  },
  head: null,
  watch: null,
  autoFix: null,
  merge: null,
  lifecycle: 'paused' as const,
  lastAttemptAt: null,
  lastSuccessfulRefreshAt: null,
  nextRefreshAt: null,
  snapshotRevision: 0,
  eligibilityRevision: 0,
  eligibilityDigest: digest,
});
const snapshot = {
  title: 'Example',
  state: 'open' as const,
  headSha: sha,
  baseSha: 'c'.repeat(40),
  complete: true,
  observedAt: 1000,
  ci: 'failed' as const,
  review: 'none' as const,
};
const failure = {
  kind: 'ci_failure' as const,
  sourceIds: ['run:1:attempt:1:job:2:failed'],
  summary: 'CI failed',
  references: [
    { kind: 'job' as const, id: '2', url: 'https://github.com/owner/repo/actions/runs/1/job/2' },
  ],
  truncated: false,
};
const stores: EventStore[] = [];
const directories: string[] = [];
const open = (path = ':memory:') => {
  const s = new EventStore(path);
  s.upsertSession({ sessionId: 'chat' });
  stores.push(s);
  return s;
};
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true });
});

const clocks = new WeakMap<EventStore, number>();
function publishClaimed(
  store: EventStore,
  args: Omit<Parameters<EventStore['prMonitor']['publish']>[0], 'claim' | 'now'>,
) {
  const s = store.prMonitor.read(
    args.operatorId,
    args.conversationId,
    args.subscriptionId,
  ).subscription;
  const now = Math.max(clocks.get(store) ?? 0, args.snapshot.observedAt);
  clocks.set(store, now);
  const claim = store.prMonitor.leases.acquire(s, now)!;
  try {
    return store.prMonitor.publish({ ...args, claim, now: () => now });
  } finally {
    store.prMonitor.leases.release(claim);
  }
}
function failClaimed(
  store: EventStore,
  diagnostic: Parameters<EventStore['prMonitor']['fail']>[0]['diagnostic'],
) {
  const s = store.prMonitor.read('ordinary:user', 'chat', id).subscription;
  clocks.set(store, 2000);
  const claim = store.prMonitor.leases.acquire(s, 2000)!;
  try {
    return store.prMonitor.fail({
      operatorId: s.operatorId,
      conversationId: s.conversationId,
      subscriptionId: id,
      expectedRevision: s.revision,
      expectedSnapshotRevision: s.snapshotRevision,
      diagnostic,
      claim,
      now: () => 2000,
    });
  } finally {
    store.prMonitor.leases.release(claim);
  }
}

describe('PR monitor event-store owner', () => {
  it('compacts superseded generations while retaining current-head deduplication and lifetime event counters', () => {
    const s = open();
    s.prMonitor.create('request', input());
    const publish = (headSha: string, source: string) =>
      publishClaimed(s, {
        operatorId: 'ordinary:user',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: 1,
        expectedSnapshotRevision: s.prMonitor.read('ordinary:user', 'chat', id).subscription
          .snapshotRevision,
        snapshot: { ...snapshot, headSha },
        findings: [{ ...failure, sourceIds: [source] }],
        baseline: false,
        assertCurrent: () => undefined,
      });
    for (let i = 0; i < 120; i++) publish(i.toString(16).padStart(40, '0'), `job-${i}`);
    const last = s.prMonitor.read('ordinary:user', 'chat', id);
    expect(last.events).toHaveLength(101);
    expect(last.counters.distinctEvents).toBe(120);
    expect(last.compactedEvents).toBe(19);
    const same = publish((119).toString(16).padStart(40, '0'), 'job-119');
    expect(same.outbox?.eventIds).toEqual(last.outbox?.eventIds);
    expect(same.counters.distinctEvents).toBe(120);
    // Returning to an old SHA is a new generation, never a replay of pruned eligibility.
    const returned = publish('0'.repeat(40), 'job-0');
    expect(returned.counters.distinctEvents).toBe(121);
    expect(returned.outbox?.generation).toBe(121);
  });
  it('refuses current-head history overflow transactionally without forgetting event identities', () => {
    const s = open();
    s.prMonitor.create('request', input());
    const publish = (findings: (typeof failure)[]) =>
      publishClaimed(s, {
        operatorId: 'ordinary:user',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: 1,
        expectedSnapshotRevision: s.prMonitor.read('ordinary:user', 'chat', id).subscription
          .snapshotRevision,
        snapshot,
        findings,
        baseline: false,
        assertCurrent: () => undefined,
      });
    const retained = publish(
      Array.from({ length: 1000 }, (_, i) => ({ ...failure, sourceIds: [`job-${i}`] })),
    );
    expect(() => publish([{ ...failure, sourceIds: ['overflow'] }])).toThrow('retention_limit');
    expect(s.prMonitor.read('ordinary:user', 'chat', id)).toEqual(retained);
  });
  it('withdraws delivery eligibility on incomplete evidence and baselines recovered evidence on renewal', () => {
    const s = open();
    s.prMonitor.create('request', input());
    const publish = (baseline: boolean, findings = [failure]) =>
      publishClaimed(s, {
        operatorId: 'ordinary:user',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: 1,
        expectedSnapshotRevision: s.prMonitor.read('ordinary:user', 'chat', id).subscription
          .snapshotRevision,
        snapshot,
        findings,
        baseline,
        assertCurrent: () => undefined,
      });
    const first = publish(false);
    failClaimed(s, { code: 'head_changed', stage: 'read', nextRefreshAt: 60000 });
    const incomplete = s.prMonitor.read('ordinary:user', 'chat', id);
    expect(incomplete.outbox).toBeNull();
    expect(incomplete.subscription.eligibilityRevision).toBeGreaterThan(
      first.subscription.eligibilityRevision,
    );
    expect(incomplete.snapshot).toEqual(first.snapshot);
    expect(publish(false).outbox).not.toBeNull();
    publish(false, []);
    expect(publish(true).outbox).toBeNull();
    expect(publish(false).outbox).toBeNull();
  });
  it('bounds combined evidence by references and bytes, and pauses stopped conversations durably', () => {
    const s = open();
    s.prMonitor.create('request', input());
    const findings = Array.from({ length: 25 }, (_, i) => ({
      ...failure,
      sourceIds: [`job-${i}`],
      summary: '😀'.repeat(1000),
      references: [
        {
          kind: 'job' as const,
          id: String(i),
          url: `https://github.com/owner/repo/actions/runs/1/job/${i}`,
        },
      ],
    }));
    const view = publishClaimed(s, {
      operatorId: 'ordinary:user',
      conversationId: 'chat',
      subscriptionId: id,
      expectedRevision: 1,
      expectedSnapshotRevision: 0,
      snapshot,
      findings,
      baseline: false,
      assertCurrent: () => undefined,
    });
    const batch = view.events.filter((e) => view.outbox?.eventIds.includes(e.id));
    expect(batch.reduce((n, e) => n + e.references.length, 0)).toBeLessThanOrEqual(20);
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(16384);
    expect(view.outbox?.overflow).toBeGreaterThan(0);
    const projection = s.prMonitor.projection('ordinary:user', 'chat', id);
    expect(projection.version).toBe(1);
    expect(projection.events.map((e) => e.id)).toEqual(view.outbox?.eventIds);
    expect(projection.hiddenEvents).toBe(25 - projection.events.length);
    expect(Buffer.byteLength(JSON.stringify(projection.events))).toBeLessThanOrEqual(16384);
    s.prMonitor.stopConversation('chat', 'stopped');
    const stopped = s.prMonitor.read('ordinary:user', 'chat', id);
    expect(stopped.subscription.lifecycle).toBe('paused');
    expect(stopped.outbox).toBeNull();
    expect(stopped.baselinePending).toBe(true);
    expect(s.prMonitor.due(100000)).toEqual([]);
  });
  it('rejects executable fields and invalid binding instead of stripping them', () => {
    expect(() => PrMonitorSubscriptionSchema.parse({ ...input(), command: 'run this' })).toThrow();
    expect(() =>
      PrMonitorSubscriptionSchema.parse({ ...input(), github: { ...input().github, pr: 0 } }),
    ).toThrow();
  });
  it('deduplicates exact requests and canonical PR identity, and isolates operators and chats', () => {
    const s = open();
    const first = s.prMonitor.create('request', input());
    expect(s.prMonitor.create('request', input())).toEqual(first);
    expect(() => s.prMonitor.create('request', { ...input(), conversationId: 'other' })).toThrow(
      'request_conflict',
    );
    expect(() =>
      s.prMonitor.create('second', { ...input(), id: '88670c57-e526-45c8-9d9c-29ef5ea4a522' }),
    ).toThrow('subscription_exists');
    expect(s.prMonitor.list('other', 'chat')).toEqual([]);
    expect(s.prMonitor.list('ordinary:user', 'other')).toEqual([]);
    expect(() => s.prMonitor.read('other', 'chat', id)).toThrow('subscription_unavailable');
  });
  it('retains baseline, snapshot, deduplication and combined eligibility across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-monitor-'));
    directories.push(dir);
    const path = join(dir, 'events.sqlite');
    let s = open(path);
    s.prMonitor.create('request', input());
    const publish = (baseline: boolean, findings = [failure]) =>
      publishClaimed(s, {
        operatorId: 'ordinary:user',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: 1,
        expectedSnapshotRevision: s.prMonitor.read('ordinary:user', 'chat', id).subscription
          .snapshotRevision,
        snapshot,
        findings,
        baseline,
        assertCurrent: () => undefined,
      });
    expect(publish(true).events[0].disposition).toBe('status_only');
    expect(publish(false).outbox).toBeNull();
    const newer = { ...failure, sourceIds: ['run:1:attempt:2:job:3:failed'] };
    const published = publish(false, [newer]);
    expect(published.outbox?.eventIds).toHaveLength(1);
    expect(published.subscription.eligibilityRevision).toBe(1);
    s.close();
    stores.splice(stores.indexOf(s), 1);
    s = open(path);
    expect(s.prMonitor.read('ordinary:user', 'chat', id)).toEqual(published);
    expect(publish(false, [newer]).events).toHaveLength(2);
    expect(s.prMonitor.read('ordinary:user', 'chat', id).counters.modelTurns).toBe(0);
  });
  it('rolls snapshot and events back together when the final authority fence fails', () => {
    const s = open();
    s.prMonitor.create('request', input());
    let calls = 0;
    expect(() =>
      publishClaimed(s, {
        operatorId: 'ordinary:user',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: 1,
        expectedSnapshotRevision: 0,
        snapshot,
        findings: [failure],
        baseline: false,
        assertCurrent: () => {
          if (++calls === 2) throw Error('revoked');
        },
      }),
    ).toThrow('revoked');
    const view = s.prMonitor.read('ordinary:user', 'chat', id);
    expect(view.snapshot).toBeNull();
    expect(view.events).toEqual([]);
    expect(view.outbox).toBeNull();
  });
  it('fences stale collectors and supersedes old heads while retaining event identity', () => {
    const s = open();
    s.prMonitor.create('request', input());
    const args = {
      operatorId: 'ordinary:user',
      conversationId: 'chat',
      subscriptionId: id,
      expectedRevision: 1,
      expectedSnapshotRevision: 0,
      snapshot,
      findings: [failure],
      baseline: false,
      assertCurrent: () => undefined,
    };
    const first = publishClaimed(s, args);
    expect(() => publishClaimed(s, args)).toThrow('revision_conflict');
    const next = publishClaimed(s, {
      ...args,
      expectedSnapshotRevision: 1,
      snapshot: { ...snapshot, headSha: 'd'.repeat(40) },
    });
    expect(next.subscription.head?.generation).toBe(2);
    expect(next.events.find((e) => e.id === first.events[0].id)?.disposition).toBe('superseded');
    expect(next.outbox?.eventIds).not.toContain(first.events[0].id);
  });
  it('recovery clears the current combined outbox, retaining last success through sanitized errors', () => {
    const s = open();
    s.prMonitor.create('request', input());
    const args = {
      operatorId: 'ordinary:user',
      conversationId: 'chat',
      subscriptionId: id,
      expectedRevision: 1,
      expectedSnapshotRevision: 0,
      snapshot,
      findings: [failure],
      baseline: false,
      assertCurrent: () => undefined,
    };
    publishClaimed(s, args);
    const recovered = publishClaimed(s, {
      ...args,
      expectedSnapshotRevision: 1,
      snapshot: { ...snapshot, ci: 'passed' },
      findings: [],
    });
    expect(recovered.outbox).toBeNull();
    expect(recovered.events[0].disposition).toBe('recovered');
    expect(recovered.subscription.eligibilityRevision).toBe(2);
    failClaimed(s, { code: 'rate_limited', stage: 'read', nextRefreshAt: 5000 });
    const delayed = s.prMonitor.read('ordinary:user', 'chat', id);
    expect(delayed.snapshot).toEqual(recovered.snapshot);
    expect(delayed.refreshState).toBe('backoff');
    expect(delayed.subscription.lastSuccessfulRefreshAt).toBe(1000);
  });
  it.each(['conversation_busy', 'connection_busy'] as const)(
    'backs off on %s without ending the subscription',
    (code) => {
      const s = open();
      s.prMonitor.create('request', input());
      failClaimed(s, { code, stage: 'read', nextRefreshAt: 62000 });
      const view = s.prMonitor.read('ordinary:user', 'chat', id);
      expect(view.subscription.lifecycle).toBe('paused');
      expect(view.refreshState).toBe('backoff');
      expect(view.subscription.nextRefreshAt).not.toBeNull();
    },
  );
  it('counts only active subscriptions toward the registration caps', () => {
    const s = open();
    const create = (n: number) =>
      s.prMonitor.create(`request-${n}`, {
        ...input(),
        id: randomUUID(),
        github: { ...input().github, pr: n, prNodeId: `pr-node-${n}` },
      });
    for (let n = 1; n <= 20; n++) create(n);
    expect(() => create(21)).toThrow('subscription_limit');
    s.prMonitor.stopConversation('chat', 'deleted');
    expect(() => create(21)).not.toThrow();
  });
  it('lists every subscription holding a slot ahead of history, which takes none', () => {
    const s = open();
    const db = (s as unknown as { db: import('better-sqlite3').Database }).db;
    const setLifecycle = (subscriptionId: string, lifecycle: string) =>
      db
        .prepare(
          `UPDATE pr_monitor_subscriptions SET data=json_set(data,'$.subscription.lifecycle',?) WHERE id=?`,
        )
        .run(lifecycle, subscriptionId);
    // UUIDs sort lexically; history rows sort before the active row on purpose.
    const create = (n: number, subscriptionId: string) =>
      s.prMonitor.create(`request-${n}`, {
        ...input(),
        id: subscriptionId,
        github: { ...input().github, pr: n, prNodeId: `pr-node-${n}` },
      });
    for (let n = 1; n <= 45; n++) {
      const historyId = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      create(n, historyId);
      setLifecycle(historyId, n % 2 ? 'merged' : 'removed');
    }
    const active = 'ffffffff-0000-4000-8000-000000000001';
    create(100, active);
    const listed = s.prMonitor.list('ordinary:user', 'chat').map((v) => v.subscription.id);
    expect(listed[0]).toBe(active);
    // Bounded: every row holding a slot plus history, up to cap + history rows.
    expect(listed).toHaveLength(40);
    expect(s.prMonitor.find('ordinary:user', 'chat', active)?.subscription.id).toBe(active);
    expect(s.prMonitor.find('ordinary:user', 'chat', randomUUID())).toBeUndefined();
    // Nothing reads a closed PR, so its row leaves the slot to another one.
    // It can be started again, so it is still listed ahead of finished rows.
    for (let n = 101; n < 120; n++) {
      const closedId = randomUUID();
      create(n, closedId);
      setLifecycle(closedId, 'closed');
    }
    expect(() => create(120, randomUUID())).not.toThrow();
    const lifecycles = s.prMonitor
      .list('ordinary:user', 'chat')
      .map((v) => v.subscription.lifecycle);
    expect(lifecycles.slice(0, 2)).toEqual(['paused', 'paused']);
    expect(new Set(lifecycles.slice(2, 21))).toEqual(new Set(['closed']));
  });
  it('keeps finished subscriptions finished through a reversible stop', () => {
    const s = open();
    const db = (s as unknown as { db: import('better-sqlite3').Database }).db;
    const create = (n: number, lifecycle?: string) => {
      const subscriptionId = randomUUID();
      s.prMonitor.create(`request-${n}`, {
        ...input(),
        id: subscriptionId,
        github: { ...input().github, pr: n, prNodeId: `pr-node-${n}` },
      });
      if (lifecycle)
        db.prepare(
          `UPDATE pr_monitor_subscriptions SET data=json_set(data,'$.subscription.lifecycle',?) WHERE id=?`,
        ).run(lifecycle, subscriptionId);
      return subscriptionId;
    };
    const merged = create(1, 'merged');
    const removed = create(2, 'removed');
    const closed = create(3, 'closed');
    const active = create(4);
    const before = (id: string) => s.prMonitor.read('ordinary:user', 'chat', id).subscription;
    const revisions = [merged, removed, closed].map((id) => before(id).revision);
    // Removal preparation stops the conversation; the operator then keeps it.
    s.prMonitor.stopConversation('chat', 'stopped');
    expect([merged, removed, closed].map((id) => before(id).lifecycle)).toEqual([
      'merged',
      'removed',
      'closed',
    ]);
    expect([merged, removed, closed].map((id) => before(id).revision)).toEqual(revisions);
    expect(before(active).lifecycle).toBe('paused');
    // Finished rows still don't count: 1 of 20 is taken.
    for (let n = 10; n < 29; n++) create(n);
    expect(() => create(29)).toThrow('subscription_limit');
  });
});

describe('one shared observation per pull request', () => {
  const second = '1f0e6c0a-6b1e-4c4f-9a57-0f6b8f0a2c11';
  const third = '2a1f7d1b-7c2f-4d50-8b68-1a7c9a1b3d22';
  /** A standing Watch authority, as the consent owner issues it. */
  const startWatch = (
    s: EventStore,
    conversationId: string,
    subscriptionId: string,
    grantedBy: 'agent-publish' | 'operator' = 'agent-publish',
  ) => {
    const view = s.prMonitor.read('ordinary:user', conversationId, subscriptionId);
    const previous = s.prMonitor.authority(subscriptionId, 'pr-watch');
    return s.prMonitor.mutateAuthority({
      requestId: randomUUID(),
      fingerprint: randomUUID(),
      operatorId: 'ordinary:user',
      conversationId,
      subscriptionId,
      expectedRevision: view.subscription.revision,
      expectedAuthorityRevision: previous?.revision ?? 0,
      kind: 'pr-watch',
      change: (prior) => ({
        version: 1,
        id: prior?.id ?? randomUUID(),
        revision: (prior?.revision ?? 0) + 1,
        kind: 'pr-watch',
        subscriptionId,
        conversationId,
        issuer: {
          realm: 'standing',
          subject: 'pr-owner-chat',
          grantedBy,
          grantedAt: 1,
          authSessionId: 'login',
          authExpiresAt: 9_000_000_000_000,
        },
        scope: {
          connectionId: id,
          connectionRevision: '1',
          githubPrincipalId: 'github:1',
          repositoryId: 'repo-node',
          prNodeId: 'pr-node',
        },
        settingsDigest: null,
        maxAttemptsPerBatch: null,
        maxCommandsPerHour: null,
        expiresAt: null,
        revokedAt: null,
      }),
      assertCurrent: () => undefined,
    });
  };
  /** Watches of PR 7 in chat (id) and chat2 (second), both started. */
  const twoWatches = () => {
    const s = open();
    s.upsertSession({ sessionId: 'chat2' });
    s.prMonitor.create('one', input());
    s.prMonitor.create('two', { ...input(), id: second, conversationId: 'chat2' });
    startWatch(s, 'chat', id);
    startWatch(s, 'chat2', second);
    return s;
  };
  const publishAs = (
    s: EventStore,
    conversationId: string,
    subscriptionId: string,
    at: number,
    headSha = sha,
  ) =>
    publishClaimed(s, {
      operatorId: 'ordinary:user',
      conversationId,
      subscriptionId,
      expectedRevision: s.prMonitor.read('ordinary:user', conversationId, subscriptionId)
        .subscription.revision,
      expectedSnapshotRevision: s.prMonitor.read('ordinary:user', conversationId, subscriptionId)
        .subscription.snapshotRevision,
      snapshot: { ...snapshot, headSha, observedAt: at },
      findings: [failure],
      baseline: false,
      assertCurrent: () => undefined,
    });
  const failAs = (
    s: EventStore,
    conversationId: string,
    subscriptionId: string,
    at: number,
    diagnostic: Parameters<EventStore['prMonitor']['fail']>[0]['diagnostic'],
  ) => {
    const sub = s.prMonitor.read('ordinary:user', conversationId, subscriptionId).subscription;
    const claim = s.prMonitor.leases.acquire(sub, at)!;
    try {
      return s.prMonitor.fail({
        operatorId: 'ordinary:user',
        conversationId,
        subscriptionId,
        expectedRevision: sub.revision,
        expectedSnapshotRevision: sub.snapshotRevision,
        diagnostic,
        claim,
        now: () => at,
      });
    } finally {
      s.prMonitor.leases.release(claim);
    }
  };
  const both = (s: EventStore) => [
    s.prMonitor.read('ordinary:user', 'chat', id),
    s.prMonitor.read('ordinary:user', 'chat2', second),
  ];

  /** A Watch of PR `pr` in a chat, started. */
  const watchPr = (s: EventStore, conversationId: string, pr: number) => {
    const subscriptionId = randomUUID();
    s.prMonitor.create(subscriptionId, {
      ...input(),
      id: subscriptionId,
      conversationId,
      github: { ...input().github, pr, prNodeId: `pr-node-${pr}` },
    });
    startWatch(s, conversationId, subscriptionId);
    return subscriptionId;
  };
  const observe = (
    s: EventStore,
    conversationId: string,
    subscriptionId: string,
    state: 'open' | 'merged' | 'closed',
  ) => {
    const { subscription } = s.prMonitor.read('ordinary:user', conversationId, subscriptionId);
    return publishClaimed(s, {
      operatorId: 'ordinary:user',
      conversationId,
      subscriptionId,
      expectedRevision: subscription.revision,
      expectedSnapshotRevision: subscription.snapshotRevision,
      snapshot: { ...snapshot, state },
      findings: [],
      baseline: false,
      assertCurrent: () => undefined,
    });
  };
  const retireOthers = (s: EventStore, conversationId: string, subscriptionId: string) =>
    s.prMonitor.retireSuperseded({
      operatorId: 'ordinary:user',
      keep: { conversationId, subscriptionId },
      now: 5000,
      retire: () => true,
    });
  const stopWatch = (s: EventStore, conversationId: string, subscriptionId: string) => {
    const view = s.prMonitor.read('ordinary:user', conversationId, subscriptionId);
    const { revision } = s.prMonitor.authority(subscriptionId, 'pr-watch')!;
    s.prMonitor.mutateAuthority({
      requestId: randomUUID(),
      fingerprint: randomUUID(),
      operatorId: 'ordinary:user',
      conversationId,
      subscriptionId,
      expectedRevision: view.subscription.revision,
      expectedAuthorityRevision: revision,
      kind: 'pr-watch',
      change: (prior) => ({ ...prior!, revision: revision + 1, revokedAt: 6000 }),
      assertCurrent: () => undefined,
    });
  };

  it('leaves no slot taken by Watches another chat superseded, even once their PRs merged', () => {
    const s = open();
    let first = '';
    for (let pr = 1; pr <= 100; pr++) {
      const former = watchPr(s, 'former', pr);
      first ||= former;
      const owner = watchPr(s, 'owner', pr);
      expect(retireOthers(s, 'owner', owner)).toHaveLength(1);
      observe(s, 'owner', owner, 'merged');
    }
    // The former owner's row is never told its PR merged: it stays paused, and
    // 100 of them used to refuse every new Watch of every chat.
    expect(s.prMonitor.read('ordinary:user', 'former', first)).toMatchObject({
      subscription: { lifecycle: 'paused' },
      supersededBy: { conversationId: 'owner' },
      snapshot: { state: 'merged' },
    });
    expect(s.prMonitor.watchLimit('ordinary:user', 'former')).toBeNull();
    for (let pr = 101; pr <= 120; pr++) watchPr(s, 'former', pr);
    expect(s.prMonitor.watchLimit('ordinary:user', 'former')).toBe('chat');
    expect(s.prMonitor.watchLimit('ordinary:user', 'another')).toBeNull();
    // The history is kept, and the chat's running Watches are listed first.
    expect(
      s.prMonitor
        .list('ordinary:user', 'former')
        .slice(0, 20)
        .every((v) => v.subscription.lifecycle === 'watching'),
    ).toBe(true);
    const github = { owner: 'Owner', name: 'Repo', pr: 1 };
    expect(s.prMonitor.findPullRequest('ordinary:user', 'former', github)?.subscription.id).toBe(
      first,
    );
  });

  it('refuses to start a superseded, stopped or closed Watch past the cap, and changes nothing', () => {
    const s = open();
    const superseded = watchPr(s, 'chat', 1);
    retireOthers(s, 'taker', watchPr(s, 'taker', 1));
    const stopped = watchPr(s, 'chat', 2);
    stopWatch(s, 'chat', stopped);
    const closed = watchPr(s, 'chat', 3);
    observe(s, 'chat', closed, 'closed');
    const running = Array.from({ length: 20 }, (_, n) => watchPr(s, 'chat', 10 + n));
    const read = (subscriptionId: string) =>
      s.prMonitor.read('ordinary:user', 'chat', subscriptionId);
    for (const row of [superseded, stopped, closed]) {
      const before = [read(row), s.prMonitor.authority(row, 'pr-watch')];
      expect(() => startWatch(s, 'chat', row)).toThrow('subscription_limit');
      expect([read(row), s.prMonitor.authority(row, 'pr-watch')]).toEqual(before);
    }
    // A running Watch has its slot: renewing it at the cap is not refused.
    startWatch(s, 'chat', running[0]!);
    // Stopping one frees its slot at once, for exactly one other.
    stopWatch(s, 'chat', running[0]!);
    startWatch(s, 'chat', superseded);
    expect(read(superseded).subscription.lifecycle).toBe('watching');
    expect(() => startWatch(s, 'chat', stopped)).toThrow('subscription_limit');
    expect(read(stopped).subscription.lifecycle).toBe('paused');
  });

  it('applies the operator cap across chats, to new and to restarted Watches', () => {
    const s = open();
    const stopped = watchPr(s, 'chat', 1);
    stopWatch(s, 'chat', stopped);
    for (let n = 0; n < 100; n++) watchPr(s, `chat-${n % 5}`, 10 + n);
    expect(s.prMonitor.watchLimit('ordinary:user', 'chat')).toBe('operator');
    expect(() => watchPr(s, 'chat', 200)).toThrow('subscription_limit');
    expect(() => startWatch(s, 'chat', stopped)).toThrow('subscription_limit');
  });

  it('reads a PR once per refresh and gives every Watch the same head and freshness', () => {
    const s = twoWatches();
    // One reader per due PR, never one read per Watch.
    expect(s.prMonitor.due(10).map((sub) => sub.id)).toHaveLength(1);
    publishAs(s, 'chat', id, 1000);
    const [reader, sibling] = both(s);
    for (const view of [reader, sibling]) {
      expect(view.snapshot?.headSha).toBe(sha);
      expect(view.subscription.lastSuccessfulRefreshAt).toBe(1000);
      expect(view.refreshState).toBe('current');
      expect(view.subscription.head?.sha).toBe(sha);
    }
    // Each Watch keeps its own wake state: events are its own.
    expect(sibling.events.map((e) => e.subscriptionId)).toEqual([second]);
    expect(sibling.baselinePending).toBe(false);
    // The PR is due again once, not twice.
    expect(s.prMonitor.due(1000 + 59_000)).toEqual([]);
    expect(s.prMonitor.due(1000 + 60_000)).toHaveLength(1);
    // A newer read through the other Watch updates both alike.
    publishAs(s, 'chat2', second, 70_000);
    expect(both(s).map((v) => v.subscription.lastSuccessfulRefreshAt)).toEqual([70_000, 70_000]);
  });

  it('backs off a failed read once for every Watch, and keeps a Watch-owned blocker on that Watch', () => {
    const s = twoWatches();
    publishAs(s, 'chat', id, 1000);
    failAs(s, 'chat2', second, 70_000, {
      code: 'rate_limited',
      stage: 'read',
      nextRefreshAt: 70_000 + 60_000,
    });
    const delayed = both(s);
    expect(delayed.map((v) => v.refreshState)).toEqual(['backoff', 'backoff']);
    expect(delayed.map((v) => v.diagnostic?.code)).toEqual(['rate_limited', 'rate_limited']);
    expect(delayed[0].diagnostic?.nextRefreshAt).toBe(delayed[1].diagnostic?.nextRefreshAt);
    expect(delayed.every((v) => v.outbox === null)).toBe(true);
    expect(s.prMonitor.due(129_000)).toEqual([]);
    // Renewing a Watch confirms at once and adds no read inside the backoff.
    startWatch(s, 'chat', id);
    expect(s.prMonitor.due(129_000)).toEqual([]);
    expect(s.prMonitor.read('ordinary:user', 'chat', id).diagnostic?.code).toBe('rate_limited');
    // A Watch-owned failure stays with that Watch only.
    failAs(s, 'chat2', second, 200_000, {
      code: 'authority_unavailable',
      stage: 'read',
      nextRefreshAt: null,
    });
    const [own, blocked] = both(s);
    expect(blocked.subscription.lifecycle).toBe('unavailable');
    expect(blocked.diagnostic?.code).toBe('authority_unavailable');
    expect(own.subscription.lifecycle).toBe('watching');
    expect(own.diagnostic?.code).toBe('rate_limited');
    // The PR stays due through the Watch that can still read it.
    expect(s.prMonitor.due(9_999_999).map((sub) => sub.id)).toEqual([id]);
  });

  it('renews a blocked Watch inside a shared backoff without leaving it Blocked', () => {
    const s = twoWatches();
    publishAs(s, 'chat', id, 1000);
    // chat's login lapsed: its own read failed with a Watch-owned blocker.
    failAs(s, 'chat', id, 2000, {
      code: 'authority_unavailable',
      stage: 'read',
      nextRefreshAt: null,
    });
    // Then the PR's shared read backs off for GitHub's rate limit.
    failAs(s, 'chat2', second, 3000, {
      code: 'rate_limited',
      stage: 'read',
      nextRefreshAt: 3000 + 60_000,
    });
    expect(s.prMonitor.read('ordinary:user', 'chat', id).diagnostic?.code).toBe(
      'authority_unavailable',
    );
    // Renew confirms at once; the Watch shows the shared state, not Blocked.
    startWatch(s, 'chat', id);
    const renewed = s.prMonitor.read('ordinary:user', 'chat', id);
    expect(renewed.subscription.lifecycle).toBe('watching');
    expect(renewed.diagnostic?.code).toBe('rate_limited');
    expect(renewed.refreshState).toBe('backoff');
    expect(renewed.failureCount).toBe(1);
    expect(s.prMonitor.due(62_000)).toEqual([]);
  });

  it('keeps evidence, wakes and schedule of a PR that only waits for quota', () => {
    const s = twoWatches();
    publishAs(s, 'chat', id, 1000);
    const before = both(s);
    for (const at of [70_000, 75_000, 80_000])
      failAs(s, 'chat', id, at, {
        code: 'quota_delayed',
        stage: 'read',
        nextRefreshAt: at + 15_000,
        cause: 'background_share',
      });
    const delayed = both(s);
    expect(delayed.map((v) => v.refreshState)).toEqual(['quota_delayed', 'quota_delayed']);
    expect(delayed.map((v) => v.outbox)).toEqual(before.map((v) => v.outbox));
    expect(delayed[0].outbox?.eventIds).toHaveLength(1);
    // Refusals never add up to a longer wait: the PR stays due throughout.
    expect(delayed.map((v) => v.failureCount)).toEqual([0, 0]);
    expect(s.prMonitor.due(80_001)).toHaveLength(1);
    expect(delayed[1].diagnostic).toMatchObject({
      cause: 'background_share',
      nextRefreshAt: 95_000,
    });
  });

  it('reads a PR with a waiting wake first, then first reads, then live owners', () => {
    const s = open();
    const at = (name: string, pr: number, started = true) => {
      const sub = { ...input(), id: randomUUID(), conversationId: name };
      sub.github = { ...sub.github, pr, prNodeId: `pr-${pr}` };
      s.prMonitor.create(`create-${pr}`, sub);
      if (started) startWatch(s, name, sub.id);
      return sub.id;
    };
    const idle = at('idle', 1);
    const live = at('live', 2);
    const waiting = at('waiting', 3);
    publishAs(s, 'idle', idle, 1000);
    publishAs(s, 'live', live, 2000);
    publishAs(s, 'waiting', waiting, 3000);
    const first = at('new', 4);
    expect(s.prMonitor.expediteWake('ordinary:user', 'waiting', waiting, 3500)).toBe(true);
    expect(s.prMonitor.expediteWake('ordinary:user', 'waiting', waiting, 3600)).toBe(false);
    const order = (now: number) => s.prMonitor.due(now, new Set(['live'])).map((d) => d.id);
    // The waiting wake brought its refresh forward; nothing else was due yet.
    expect(order(4000)).toEqual([waiting, first]);
    expect(order(100_000)).toEqual([waiting, first, live, idle]);
    // A complete read answers the request.
    publishAs(s, 'waiting', waiting, 100_000);
    expect(order(100_001)).toEqual([first, live, idle]);
  });

  it('ends the priority of a waiting wake once its read failed for another reason', () => {
    const s = twoWatches();
    publishAs(s, 'chat', id, 1000);
    const waiting = () =>
      s.prMonitor.sharedObservation('ordinary:user', 'repo-node', 'pr-node')?.wakeWaitingAt;
    const ask = (at: number) => s.prMonitor.expediteWake('ordinary:user', 'chat', id, at);
    expect(ask(2000)).toBe(true);
    // Waiting for quota keeps it: nothing was read yet.
    failAs(s, 'chat', id, 3000, { code: 'quota_delayed', stage: 'read', nextRefreshAt: 4000 });
    expect(waiting()).toBe(2000);
    failAs(s, 'chat', id, 4000, { code: 'incomplete', stage: 'read', nextRefreshAt: 64_000 });
    expect(waiting()).toBeNull();
    expect(ask(5000)).toBe(false);
    expect(s.prMonitor.due(5000)).toEqual([]);
    // The same for a failure of the reading Watch itself.
    publishAs(s, 'chat', id, 70_000);
    expect(ask(71_000)).toBe(true);
    failAs(s, 'chat', id, 72_000, {
      code: 'authority_unavailable',
      stage: 'read',
      nextRefreshAt: null,
    });
    expect(waiting()).toBeNull();
  });

  it('reads an unchanged PR less often, and a changed one at its normal pace again', () => {
    const s = twoWatches();
    const next = () => s.prMonitor.read('ordinary:user', 'chat', id).subscription.nextRefreshAt!;
    publishAs(s, 'chat', id, 1000);
    expect(next() - 1000).toBe(60_000);
    publishAs(s, 'chat', id, 2_401_000);
    expect(next() - 2_401_000).toBe(120_000); // a twentieth of 40 quiet minutes
    publishAs(s, 'chat', id, 99_001_000);
    expect(next() - 99_001_000).toBe(600_000);
    publishAs(s, 'chat', id, 99_700_000, 'd'.repeat(40));
    expect(next() - 99_700_000).toBe(60_000);
  });

  it('keeps a failure applying evidence to one Watch on that Watch', () => {
    const s = twoWatches();
    publishAs(s, 'chat', id, 1000);
    failAs(s, 'chat', id, 2000, {
      code: 'incomplete',
      stage: 'publish',
      nextRefreshAt: 2000 + 60_000,
      cause: 'event_conflict',
    });
    const [own, other] = both(s);
    expect(own.diagnostic).toMatchObject({ code: 'incomplete', cause: 'event_conflict' });
    expect(other.diagnostic).toBeNull();
    expect(other.refreshState).toBe('current');
    // The PR stays due through the other Watch.
    expect(s.prMonitor.due(61_000).map((sub) => sub.id)).toEqual([second]);
  });

  it('reports a Watch that cannot take a shared read and pauses one past its retention bound', () => {
    const s = twoWatches();
    s.upsertSession({ sessionId: 'chat3' });
    s.prMonitor.create('three', { ...input(), id: third, conversationId: 'chat3' });
    startWatch(s, 'chat3', third);
    publishAs(s, 'chat', id, 1000);
    const db = (s as unknown as { db: import('better-sqlite3').Database }).db;
    // chat2: its retained event for this finding has different evidence.
    db.prepare(
      `UPDATE pr_monitor_subscriptions SET data=json_set(data,'$.events[0].evidenceDigest',?) WHERE id=?`,
    ).run('f'.repeat(64), second);
    // chat3: its current head already holds the retention bound.
    const own = s.prMonitor.read('ordinary:user', 'chat3', third);
    const filler = Array.from({ length: 1000 }, (_, i) => ({
      ...own.events[0]!,
      id: `filler-${i}`.padEnd(64, '0'),
      disposition: 'status_only',
    }));
    db.prepare(
      `UPDATE pr_monitor_subscriptions SET data=json_set(data,'$.events',json(?)) WHERE id=?`,
    ).run(JSON.stringify([...own.events, ...filler]), third);
    const before = s.prMonitor.read('ordinary:user', 'chat2', second);
    const sub = s.prMonitor.read('ordinary:user', 'chat', id).subscription;
    const claim = s.prMonitor.leases.acquire(sub, 70_000)!;
    let result: ReturnType<EventStore['prMonitor']['publishShared']>;
    try {
      result = s.prMonitor.publishShared({
        claim,
        now: () => 70_000,
        operatorId: 'ordinary:user',
        conversationId: 'chat',
        subscriptionId: id,
        expectedRevision: sub.revision,
        expectedSnapshotRevision: sub.snapshotRevision,
        snapshot: { ...snapshot, observedAt: 70_000 },
        findings: [failure],
        baseline: false,
        assertCurrent: () => undefined,
      });
    } finally {
      s.prMonitor.leases.release(claim);
    }
    expect(result.fanout.failures.sort((a, b) => a.code.localeCompare(b.code))).toEqual([
      { subscriptionId: second, conversationId: 'chat2', code: 'event_conflict' },
      { subscriptionId: third, conversationId: 'chat3', code: 'retention_limit' },
    ]);
    // The conflicting Watch keeps its previous wake state untouched.
    const after = s.prMonitor.read('ordinary:user', 'chat2', second);
    expect(after.subscription.snapshotRevision).toBe(before.subscription.snapshotRevision);
    expect(after.events).toEqual(before.events);
    // The full one is paused as its own read would pause it, and forwarded.
    const paused = s.prMonitor.read('ordinary:user', 'chat3', third);
    expect(paused.subscription.lifecycle).toBe('paused');
    expect(paused.diagnostic).toMatchObject({ code: 'retention_limit', stage: 'publish' });
    expect(result.fanout.siblings.map((v) => v.subscription.id)).toEqual([third]);
    // The reader's own publish succeeded.
    expect(result.view.subscription.lastSuccessfulRefreshAt).toBe(70_000);
  });

  it('retires former owners of a PR taken over by another chat, leaving operator Watches', () => {
    const s = twoWatches();
    s.upsertSession({ sessionId: 'chat3' });
    // chat2's Watch is the operator's own (Watch this PR), not an owner's.
    startWatch(s, 'chat2', second, 'operator');
    s.prMonitor.create('three', { ...input(), id: third, conversationId: 'chat3' });
    startWatch(s, 'chat3', third);
    publishAs(s, 'chat', id, 1000);
    const retire = () =>
      s.prMonitor.retireSuperseded({
        operatorId: 'ordinary:user',
        keep: { conversationId: 'chat3', subscriptionId: third },
        now: 5000,
        retire: (_view, authority) =>
          authority.issuer.realm === 'standing' && authority.issuer.grantedBy === 'agent-publish',
      });
    expect(retire()).toEqual([{ subscriptionId: id, conversationId: 'chat' }]);
    const former = s.prMonitor.projection('ordinary:user', 'chat', id);
    expect(former.subscription.lifecycle).toBe('paused');
    expect(former.watchRevokedAt).toBe(5000);
    expect(former.supersededBy).toEqual({ conversationId: 'chat3', at: 5000 });
    expect(former.outbox).toBeNull();
    // Retired evidence still reads the shared observation.
    expect(former.snapshot?.headSha).toBe(sha);
    expect(s.prMonitor.read('ordinary:user', 'chat2', second).subscription.lifecycle).toBe(
      'watching',
    );
    expect(retire()).toEqual([]);
    // Its own chat starting it again replaces the retirement.
    startWatch(s, 'chat', id);
    expect(s.prMonitor.read('ordinary:user', 'chat', id).supersededBy).toBeNull();
  });

  describe('the seat reassigns a PR (transferOwner)', () => {
    const execution = () => input().execution;
    const transfer = (
      s: EventStore,
      to: string,
      now = 6000,
      covers = () => true,
      checks: {
        authorityLive?: (subscriptionId: string) => boolean;
        eligibleOwner?: (conversationId: string) => boolean;
      } = {},
    ) =>
      s.prMonitor.transferOwner({
        operatorId: 'ordinary:user',
        repository: 'Owner/Repo',
        pr: 7,
        to,
        execution,
        covers,
        authorityLive: checks.authorityLive ?? (() => true),
        eligibleOwner: checks.eligibleOwner ?? (() => true),
        now,
      });
    const liveWatches = (s: EventStore) =>
      ['chat', 'chat2', 'chat3', 'chat4'].flatMap((c) =>
        s.prMonitor
          .list('ordinary:user', c)
          .filter((v) => {
            const a = s.prMonitor.authority(v.subscription.id, 'pr-watch');
            return v.subscription.lifecycle === 'watching' && a?.revokedAt === null;
          })
          .map(() => c),
      );

    it('moves the owner Watch with its wake state to a chat that never watched the PR', () => {
      // mitzo-core#36: two former owners stayed live after the seat
      // reassigned the PR; the new owner (chat3) had no Watch at all.
      const s = twoWatches();
      s.upsertSession({ sessionId: 'chat3' });
      // chat2 took the PR over most recently: it is the owner that moves.
      (s as unknown as { db: import('better-sqlite3').Database }).db
        .prepare(
          `UPDATE pr_monitor_authorities SET data=json_set(data,'$.issuer.grantedAt',2) WHERE subscription_id=?`,
        )
        .run(second);
      publishAs(s, 'chat2', second, 1000);
      const pending = s.prMonitor.read('ordinary:user', 'chat2', second);
      expect(pending.events.some((e) => e.disposition === 'actionable')).toBe(true);
      const result = transfer(s, 'chat3');
      expect(result.status).toBe('moved');
      expect(result.subscriptionId).toBe(second);
      expect(result.retired).toEqual([{ subscriptionId: id, conversationId: 'chat' }]);
      // Exactly one owner, the new one.
      expect(liveWatches(s)).toEqual(['chat3']);
      // Its pending findings move with it: no wake is lost in the handover.
      const moved = s.prMonitor.read('ordinary:user', 'chat3', second);
      expect(moved.events).toEqual(pending.events);
      expect(moved.baselinePending).toBe(false);
      expect(s.prMonitor.authority(second, 'pr-watch')?.conversationId).toBe('chat3');
      expect(s.prMonitor.list('ordinary:user', 'chat2')).toEqual([]);
      const former = s.prMonitor.projection('ordinary:user', 'chat', id);
      expect(former.supersededBy).toEqual({ conversationId: 'chat3', at: 6000 });
      // Idempotent.
      expect(transfer(s, 'chat3')).toMatchObject({ status: 'already_owner', retired: [] });
    });

    it('replaces the new owner’s retired row with the moved Watch, keeping its pending wakes', () => {
      const s = twoWatches();
      // chat2 owned the PR, then chat pushed it: chat2 retired.
      s.prMonitor.retireSuperseded({
        operatorId: 'ordinary:user',
        keep: { conversationId: 'chat', subscriptionId: id },
        now: 2000,
        retire: () => true,
      });
      publishAs(s, 'chat', id, 3000);
      const pending = s.prMonitor.read('ordinary:user', 'chat', id).events;
      expect(pending.some((e) => e.disposition === 'actionable')).toBe(true);
      expect(liveWatches(s)).toEqual(['chat']);
      const result = transfer(s, 'chat2');
      expect(result).toMatchObject({
        status: 'moved',
        subscriptionId: id,
        movedFrom: 'chat',
        replaced: second,
        retired: [],
      });
      expect(liveWatches(s)).toEqual(['chat2']);
      expect(s.prMonitor.subscriptionExists(second)).toBe(false);
      // A pending red CI or Centaur finding still reaches the new owner.
      expect(s.prMonitor.read('ordinary:user', 'chat2', id).events).toEqual(pending);
    });

    it('leaves everything as it is when the move would leave nobody watching', () => {
      const s = twoWatches();
      s.upsertSession({ sessionId: 'chat3' });
      // The Watch's connection does not serve the new owner's account.
      expect(transfer(s, 'chat3', 6000, () => false)).toMatchObject({
        status: 'skipped',
        reason: 'connection_not_covered',
        retired: [],
      });
      // The operator stopped the PR's Watch in the new owner's chat.
      s.prMonitor.create('three', { ...input(), id: third, conversationId: 'chat3' });
      startWatch(s, 'chat3', third);
      const stopped = s.prMonitor.read('ordinary:user', 'chat3', third).subscription;
      s.prMonitor.mutateAuthority({
        requestId: 'stop',
        fingerprint: 'stop',
        operatorId: 'ordinary:user',
        conversationId: 'chat3',
        subscriptionId: third,
        expectedRevision: stopped.revision,
        expectedAuthorityRevision: 1,
        kind: 'pr-watch',
        change: (prior) => ({ ...prior!, revision: 2, revokedAt: 5000 }),
        assertCurrent: () => undefined,
      });
      expect(transfer(s, 'chat3')).toMatchObject({
        status: 'skipped',
        reason: 'stopped_in_new_owner_chat',
      });
      // A source paused outside a Stop (removal preparation) is not running.
      s.prMonitor.stopConversation('chat', 'stopped');
      s.prMonitor.stopConversation('chat2', 'stopped');
      expect(transfer(s, 'chat4').status).toBe('no_owner_watch');
      expect(liveWatches(s)).toEqual([]);
    });

    it('retires other owners when the new owner already watches, leaving operator Watches', () => {
      const s = twoWatches();
      s.upsertSession({ sessionId: 'chat3' });
      s.prMonitor.create('three', { ...input(), id: third, conversationId: 'chat3' });
      startWatch(s, 'chat3', third, 'operator');
      const result = transfer(s, 'chat2');
      expect(result).toMatchObject({
        status: 'already_owner',
        retired: [{ subscriptionId: id, conversationId: 'chat' }],
      });
      expect(liveWatches(s).sort()).toEqual(['chat2', 'chat3']);
    });

    it('counts a Watch whose login lapsed as not live, on either side', () => {
      const s = twoWatches();
      s.upsertSession({ sessionId: 'chat3' });
      // chat2's login lapsed: chat (still live) is the owner that moves.
      const lapsed = (id2: string) => id2 !== second;
      expect(transfer(s, 'chat3', 6000, () => true, { authorityLive: lapsed })).toMatchObject({
        status: 'moved',
        subscriptionId: id,
        movedFrom: 'chat',
      });
      // A new owner whose own Watch lapsed is not "already owner": the live
      // Watch replaces it rather than its peers being retired for it.
      const s2 = twoWatches();
      expect(transfer(s2, 'chat2', 6000, () => true, { authorityLive: lapsed })).toMatchObject({
        status: 'moved',
        subscriptionId: id,
        replaced: second,
      });
    });

    it('moves and retires only owner Watches of the writing seat', () => {
      const s = twoWatches();
      s.upsertSession({ sessionId: 'chat3' });
      // Both owners are outside the seat (a typo, or another seat's PR).
      expect(transfer(s, 'chat3', 6000, () => true, { eligibleOwner: () => false })).toMatchObject({
        status: 'skipped',
        reason: 'owner_outside_seat',
        retired: [],
      });
      // chat is in the seat, chat2 is not: chat's Watch moves, chat2's stays.
      expect(
        transfer(s, 'chat3', 6000, () => true, { eligibleOwner: (c) => c !== 'chat2' }),
      ).toMatchObject({ status: 'moved', subscriptionId: id, retired: [] });
      expect(liveWatches(s).sort()).toEqual(['chat2', 'chat3']);
    });

    it('keeps one pending reassignment per PR, counting attempts until settled', () => {
      const s = open();
      const queue = (to: string, now: number) =>
        s.prMonitor.queueOwnerTransfer({
          operatorId: 'ordinary:user',
          repository: 'Owner/Repo',
          pr: 7,
          to,
          seatId: 'mitzo',
          code: 'conversation_busy',
          nextAt: (attempts) => now + attempts * 1000,
          now,
        });
      expect(queue('chat3', 100)).toMatchObject({ attempts: 1, nextAt: 1100, requestedAt: 100 });
      expect(queue('chat3', 200)).toMatchObject({ attempts: 2, nextAt: 2200, requestedAt: 100 });
      expect(s.prMonitor.dueOwnerTransfers(2199)).toEqual([]);
      expect(s.prMonitor.dueOwnerTransfers(2200).map((t) => t.to)).toEqual(['chat3']);
      // A newer reassignment replaces it; settling the older target is a no-op.
      expect(queue('chat4', 300)).toMatchObject({ attempts: 1, requestedAt: 300 });
      expect(s.prMonitor.settleOwnerTransfer('ordinary:user', 'owner/repo', 7, 'chat3')).toBe(
        false,
      );
      expect(s.prMonitor.settleOwnerTransfer('ordinary:user', 'OWNER/repo', 7, 'chat4')).toBe(true);
      expect(s.prMonitor.dueOwnerTransfers(Number.MAX_SAFE_INTEGER)).toEqual([]);
    });

    it('changes nothing without a live owner Watch to follow', () => {
      const s = open();
      expect(transfer(s, 'chat').status).toBe('not_watched');
      s.prMonitor.create('one', input());
      startWatch(s, 'chat', id, 'operator');
      s.upsertSession({ sessionId: 'chat2' });
      expect(transfer(s, 'chat2').status).toBe('no_owner_watch');
      expect(liveWatches(s)).toEqual(['chat']);
    });
  });

  it('migrates per-Watch observations to one shared observation keeping the freshest', () => {
    const s = twoWatches();
    const db = (s as unknown as { db: import('better-sqlite3').Database }).db;
    const older = { ...snapshot, headSha: 'd'.repeat(40), observedAt: 1000 };
    const newer = { ...snapshot, headSha: 'e'.repeat(40), observedAt: 2000 };
    // Rows as stored before the shared observation existed: each Watch with
    // its own snapshot, the fresher one stale in the other.
    const legacy = (subscriptionId: string, snap: typeof snapshot, diagnostic: unknown) =>
      db
        .prepare(
          `UPDATE pr_monitor_subscriptions SET data=json_set(data,'$.snapshot',json(?),
             '$.subscription.lastSuccessfulRefreshAt',?,'$.subscription.nextRefreshAt',?,
             '$.diagnostic',json(?),'$.refreshState',?) WHERE id=?`,
        )
        .run(
          JSON.stringify(snap),
          snap.observedAt,
          snap.observedAt + 60_000,
          JSON.stringify(diagnostic),
          diagnostic ? 'quota_delayed' : 'current',
          subscriptionId,
        );
    legacy(id, newer, null);
    legacy(second, older, { code: 'quota_delayed', stage: 'read', nextRefreshAt: 61_000 });
    db.prepare('DELETE FROM pr_monitor_observations').run();
    expect(s.prMonitor.migrateSharedObservations()).toBe(1);
    for (const view of both(s)) {
      expect(view.snapshot?.headSha).toBe(newer.headSha);
      expect(view.subscription.lastSuccessfulRefreshAt).toBe(2000);
      expect(view.refreshState).toBe('current');
      expect(view.diagnostic).toBeNull();
    }
    // Watch rows are not rewritten: each keeps its own copy, so the previous
    // release still reads them after a rollback.
    const stored = db
      .prepare(
        `SELECT json_extract(data,'$.snapshot.headSha') head FROM pr_monitor_subscriptions ORDER BY id`,
      )
      .all() as { head: string | null }[];
    expect(stored.map((r) => r.head).sort()).toEqual([older.headSha, newer.headSha].sort());
    expect(s.prMonitor.sharedObservation('ordinary:user', 'repo-node', 'pr-node')).toMatchObject({
      readerSubscriptionId: id,
      nextRefreshAt: 61_000,
    });
    expect(s.prMonitor.migrateSharedObservations()).toBe(0);
  });
});
