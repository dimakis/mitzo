import { afterEach, expect, it } from 'vitest';
import { EventStore } from '../src/event-store.js';
import Database from 'better-sqlite3';
import { GITHUB_QUOTA_RESERVATIONS, GitHubReadQuota } from '../src/github-read-quota.js';
const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));
const fixture = () => {
  const s = new EventStore(':memory:');
  stores.push(s);
  return s.githubReadQuota;
};
const request = (id: string, connectionId = 'connection', background = true) => ({
  requestId: `q1:1:${id}`,
  principalId: 'github:42',
  connectionId,
  background,
  cost: 1,
  now: 1000,
});
it('retains exact receipts but dispatches them only once, including after expiry and restart', () => {
  const db = new Database(':memory:');
  try {
    let q = new GitHubReadQuota(db);
    const r = { ...request('once'), probe: true };
    const receipt = q.reserve(r);
    q.start(receipt.id, r.now);
    q = new GitHubReadQuota(db);
    expect(q.reserve(r)).toEqual(receipt);
    expect(() => q.start(receipt.id, r.now)).toThrow('reservation_consumed');
    expect(() => q.start(receipt.id, r.now + 20001)).toThrow('reservation_expired');
    expect(q.inspect(r.principalId).charged).toBe(1);
  } finally {
    db.close();
  }
});
it('compacts bounded receipts under an epoch fence without admitting forgotten IDs', () => {
  const db = new Database(':memory:');
  try {
    const q = new GitHubReadQuota(db);
    const read = (now: number) => {
      q.observe('github:42', { limit: 5000, remaining: 5000, resetAt: now + 60000 }, now);
      const requestId = q.requestId(now);
      const receipt = q.reserve({ ...request('unused'), requestId, now });
      q.start(receipt.id, now);
      q.finish(receipt.id);
      return requestId;
    };
    const stored = () =>
      db
        .prepare(
          'SELECT count(*) n, sum(length(id)+length(fingerprint)+length(principal_id)+length(connection_id)+40) bytes FROM github_read_reservations',
        )
        .get() as { n: number; bytes: number };
    const first = read(1000);
    // Fill the store with copies of that finished receipt instead of 4095 reads.
    db.prepare(
      `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
       INSERT INTO github_read_reservations(id,principal_id,connection_id,fingerprint,cost,at,expires_at,finished,started,debited,uncharged,paced)
       SELECT printf('q1:1:%036d',i),principal_id,connection_id,fingerprint,cost,at,expires_at,finished,started,debited,uncharged,paced
       FROM github_read_reservations, seq WHERE id=?`,
    ).run(GITHUB_QUOTA_RESERVATIONS - 1, first);
    expect(stored().n).toBe(GITHUB_QUOTA_RESERVATIONS);
    expect(stored().bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    // Receipts of the last minute still bound the window: nothing is forgotten.
    expect(() => q.requestId(2000)).toThrow('quota_retention_limit');
    expect(stored().n).toBe(GITHUB_QUOTA_RESERVATIONS);
    for (let i = 1; i <= 5; i++) read(1000 + i * 61000);
    expect(stored().n).toBe(5);
    expect(() => q.reserve({ ...request('unused'), requestId: first, now: 400000 })).toThrow(
      'reservation_epoch_expired',
    );
    // Forgetting receipts never forgets what was charged.
    expect(q.inspect('github:42').charged).toBe(6);
  } finally {
    db.close();
  }
});
it('rolls back quota charges and dispatch claims when SQLite rejects the reservation transaction', () => {
  const db = new Database(':memory:');
  try {
    const q = new GitHubReadQuota(db);
    db.exec(
      "CREATE TRIGGER reject_reservation BEFORE INSERT ON github_read_reservations BEGIN SELECT RAISE(ABORT, 'offline disk failure'); END",
    );
    expect(() => q.reserve({ ...request('failed'), probe: true })).toThrow('offline disk failure');
    expect(q.inspect('github:42').charged).toBe(0);
    db.exec('DROP TRIGGER reject_reservation');
    q.reserve({ ...request('failed'), probe: true });
    expect(q.inspect('github:42').charged).toBe(1);
  } finally {
    db.close();
  }
});
it('requires quota metadata, admits one discovery probe and retains every charged reservation', () => {
  const q = fixture();
  expect(() => q.reserve(request('no-metadata'))).toThrow('quota_delayed');
  q.reserve({ ...request('probe'), probe: true });
  expect(() => q.reserve({ ...request('next'), probe: true })).toThrow('quota_delayed');
  q.observe('github:42', { limit: 5000, remaining: 4999, resetAt: 3600000 }, 1000);
  q.finish(request('probe').requestId);
  const r = q.reserve(request('read'));
  expect(q.reserve(request('read'))).toEqual(r);
  expect(() => q.reserve({ ...request('read'), connectionId: 'other' })).toThrow(
    'request_conflict',
  );
  expect(q.inspect('github:42').charged).toBe(2);
});
it('shares a principal across connections, protects headroom and cannot refill background allocation from responses', () => {
  const q = fixture();
  q.observe('github:42', { limit: 10, remaining: 10, resetAt: 2000 }, 1000);
  for (let i = 0; i < 4; i++) {
    q.reserve(request(String(i), String(i)));
    q.finish(request(String(i)).requestId);
    q.observe('github:42', { limit: 10, remaining: 10 - i, resetAt: 2000 }, 1000);
  }
  expect(() => q.reserve(request('rotation', 'another'))).toThrow('quota_delayed');
  for (let i = 4; i < 8; i++) {
    q.reserve(request(String(i), 'foreground', false));
    q.finish(request(String(i)).requestId);
  }
  expect(() => q.reserve(request('protected', 'foreground', false))).toThrow('quota_delayed');
});
it('honors Retry-After, external depletion, stale reset evidence and in-flight concurrency', () => {
  const q = fixture();
  q.observe('github:42', { limit: 1000, remaining: 1000, resetAt: 60000 }, 1000);
  q.reserve(request('a'));
  q.reserve(request('b'));
  expect(() => q.reserve(request('c'))).toThrow('quota_delayed');
  q.finish(request('a').requestId);
  q.finish(request('b').requestId);
  q.observe('github:42', { limit: 1000, remaining: 10, resetAt: 60000, retryAt: 100000 }, 1000);
  expect(() => q.reserve(request('limited'))).toThrow('quota_delayed');
  expect(() => q.reserve({ ...request('stale'), now: 100001 })).toThrow('quota_delayed');
});
it('unknown costs and expired reservations never create optimistic budget refunds', () => {
  const q = fixture();
  q.observe('github:42', { limit: 100, remaining: 100, resetAt: 30000 }, 1000);
  expect(() => q.reserve({ ...request('cost'), cost: 0 })).toThrow('invalid_quota_request');
  q.reserve(request('lost'));
  const before = q.inspect('github:42');
  q.reserve({ ...request('next'), now: 22000 });
  expect(q.inspect('github:42').remaining).toBe(before.remaining - 1);
});

const refusal = (attempt: () => unknown) => {
  try {
    attempt();
  } catch (error) {
    const { message, limit, retryAt } = error as Error & { limit?: string; retryAt?: number };
    return { message, limit, retryAt };
  }
  return undefined;
};
it('names the limit that refused a read and when it can be admitted', () => {
  const q = fixture();
  const read = (id: string, over: Partial<ReturnType<typeof request>> = {}) => {
    const r = { ...request(id, id), ...over };
    return refusal(() => {
      q.reserve(r);
      q.finish(r.requestId);
    });
  };
  expect(read('cold')).toMatchObject({ limit: 'unmeasured' });
  const hour = 3_601_000;
  q.observe('github:42', { limit: 5000, remaining: 5000, resetAt: hour }, 1000);
  for (let i = 0; i < 32; i++) expect(read(`burst-${i}`)).toBeUndefined();
  // 2,000 background reads are spread over the hour: one more every 1.8 s.
  expect(read('paced')).toEqual({
    message: 'quota_delayed',
    limit: 'background_share',
    retryAt: 2800,
  });
  expect(read('early', { now: 2799 })).toMatchObject({ limit: 'background_share' });
  expect(read('ontime', { now: 2800 })).toBeUndefined();
  for (let i = 0; i < 27; i++) expect(read(`user-${i}`, { background: false })).toBeUndefined();
  expect(read('window', { background: false })).toMatchObject({
    limit: 'minute_window',
    retryAt: 61_001,
  });
  q.observe('github:42', { limit: 5000, remaining: 1000, resetAt: hour }, 62_000);
  expect(read('floor', { background: false, now: 62_801 })).toMatchObject({
    limit: 'reserve',
    retryAt: hour,
  });
  q.defer('github:42', 90_000, 63_000);
  expect(read('asked', { now: 63_000 })).toMatchObject({ limit: 'retry_after', retryAt: 90_000 });
});
it('never spends the reserve on a probe while the same hour lasts', () => {
  const q = fixture();
  q.observe('github:42', { limit: 5000, remaining: 1000, resetAt: 3_601_000 }, 1000);
  const probe = (now: number) =>
    refusal(() => q.reserve({ ...request(`probe-${now}`), now, probe: true }));
  // The observation is old, but the budget cannot have grown before the reset.
  expect(probe(1_000_000)).toMatchObject({ limit: 'reserve', retryAt: 3_601_000 });
  expect(probe(3_601_001)).toBeUndefined();
});
it('returns an unchanged (304) background read to its paced share, once', () => {
  const q = fixture();
  q.observe('github:42', { limit: 5000, remaining: 5000, resetAt: 3_601_000 }, 1000);
  const settle = (id: string, background = true) => {
    const r = request(id, 'connection', background);
    q.reserve(r);
    q.start(r.requestId, r.now);
    q.settleNotModified(r.requestId);
    q.finish(r.requestId);
    return r.requestId;
  };
  q.reserve(request('charged'));
  q.finish(request('charged').requestId);
  const before = q.inspect('github:42');
  expect(before.spent).toBe(1);
  // Far more unchanged reads than either the share or the minute window admits.
  for (let i = 0; i < 200; i++) settle(`same-${i}`);
  const last = settle('last');
  expect(() => q.settleNotModified(last)).toThrow('reservation_consumed');
  // A foreground read was never paced, so it returns nothing to the share.
  settle('foreground', false);
  expect(q.inspect('github:42')).toEqual(before);
});
