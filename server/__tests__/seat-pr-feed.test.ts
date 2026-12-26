import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  PrMonitorObservation,
  PrMonitorSnapshot,
  PrMonitorSubscription,
  SessionActivity,
} from '@mitzo/protocol';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import { PR_WATCH_AUTHOR, PR_WATCH_FIELDS, SeatError, SeatStore } from '../seat-store.js';
import { MERGE_QUEUE_PR_WATCH_FIELDS } from '@mitzo/protocol';
import {
  MERGE_READY_GRACE_MS,
  createSeatPrFeed,
  mergeQueueLive,
  mergeReadyItems,
  withWorkerRuntime,
  type SeatChatRuntimeSource,
} from '../seat-pr-feed.js';
import { needsYouView } from '../seat-needs-you.js';

const HEAD = 'c'.repeat(40);
let dir: string;
let store: SeatStore;
let clock = 1_000_000;
const uuid = () => crypto.randomUUID();
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SeatError);
    return (error as SeatError).toJSON();
  }
  throw new Error('expected a refusal');
};

/** A published PR Watch observation, green and gate-ready unless overridden. */
function observation(
  chatId: string,
  pr: number,
  snapshot: Partial<PrMonitorSnapshot> = {},
  lifecycle: PrMonitorObservation['subscription']['lifecycle'] = 'watching',
): PrMonitorObservation {
  return {
    compactedEvents: 0,
    baselinePending: false,
    failureCount: 0,
    events: [],
    outbox: null,
    refreshState: 'current',
    diagnostic: null,
    counters: { observations: 1, distinctEvents: 0, modelTurns: 0 },
    subscription: {
      id: `sub-${chatId}-${pr}`,
      conversationId: chatId,
      github: { owner: 'dimakis', name: 'mitzo', pr },
      head: { sha: HEAD, baseSha: 'd'.repeat(40), generation: 1 },
      // A standing (auto) Watch, as every published observation has.
      watch: { id: '9c6bb0d4-081f-4f55-86f8-60c703452054', revision: 1, expiresAt: null },
      autoFix: null,
      merge: null,
      lifecycle,
      lastSuccessfulRefreshAt: clock,
    },
    snapshot: {
      title: `PR ${pr}`,
      state: 'open',
      headSha: HEAD,
      baseSha: 'd'.repeat(40),
      complete: true,
      observedAt: clock,
      ci: 'passed',
      review: 'none',
      verdict: 'merge',
      centaurIssues: 0,
      gate: 'success',
      mergeable: true,
      threads: 0,
      openedAt: 900_000,
      ...snapshot,
    },
  } as unknown as PrMonitorObservation;
}

/** A stored PR Watch subscription (paused, as created) for the real store. */
const prSubscription = (chatId: string, pr: number): PrMonitorSubscription => ({
  version: 1,
  id: '9c6bb0d4-081f-4f55-86f8-60c703452053',
  revision: 1,
  operatorId: 'ordinary:user',
  conversationId: chatId,
  github: {
    connectionId: '9c6bb0d4-081f-4f55-86f8-60c703452053',
    identityRevision: '1',
    repositoryId: 'repo',
    prNodeId: `pr-${pr}`,
    owner: 'dimakis',
    name: 'mitzo',
    pr,
  },
  head: null,
  execution: {
    binding: {
      version: 2,
      account: { accountId: 'a', provider: 'openai-codex', profileRevision: '1' },
      harness: { implementation: 'codex' },
      execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
    },
    selectionRevision: '1',
    profileRevision: '1',
    workspaceId: 'w',
  },
  watch: null,
  autoFix: null,
  merge: null,
  lifecycle: 'paused',
  lastAttemptAt: null,
  lastSuccessfulRefreshAt: null,
  nextRefreshAt: null,
  snapshotRevision: 0,
  eligibilityRevision: 0,
  eligibilityDigest: '0'.repeat(64),
});

/** The term rewrites a Merge queue row by hand (a copy of the row plus a patch). */
const annotate = (seatId: string, chatId: string, key: string, patch: object) => {
  const view = store.ledger(seatId, 'merge_queue');
  const existing = view.entries.find((row) => row.key === key)?.data ?? {};
  return store.append({
    seatId,
    ledger: 'merge_queue',
    chatId,
    expectedRevision: view.revision,
    requestId: uuid(),
    source: 'term annotation',
    entries: [{ key, data: { ...existing, ...patch } }],
  });
};

const term = (seatId: string, chatId: string, expectedTerm = 0) =>
  store.startTerm({ seatId, chatId, reason: 'bound', expectedTerm, requestId: uuid() });
const worker = (seatId: string, chatId: string) =>
  store.registerWorker({ seatId, chatId, role: 'implementer', requestId: uuid() });
const queue = (seatId: string) => store.ledger(seatId, 'merge_queue');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-pr-feed-'));
  store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
  store.seedDefaultSeats();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('mergeQueueLive', () => {
  it("takes readiness from PR Watch's single gate definition", () => {
    expect(mergeQueueLive(observation('w', 1), 'w')).toEqual({
      pr: { repo: 'dimakis/mitzo', number: 1 },
      title: 'PR 1',
      head: HEAD,
      ci: 'green',
      centaurOnHead: 'merge',
      gate: 'ready',
      threads: 0,
      mergeable: 'yes',
      gateReady: true,
      gateLabel: 'Gate-ready for this head · review-thread resolution not verified',
      ownerChatId: 'w',
      openedAt: 900_000,
    });
    // Threads are shown but cannot decide readiness (REST has no resolution).
    expect(mergeQueueLive(observation('w', 1, { threads: 2 }), 'w')).toMatchObject({
      gateReady: true,
      threads: 2,
      gateLabel: expect.stringContaining('(2 opened on this head)'),
    });
    const cases: Array<[Partial<PrMonitorSnapshot>, string, string]> = [
      // Dimitri's rule: a merge verdict with follow-ups is not ready.
      [{ centaurIssues: 2 }, 'blocked', '2 Centaur follow-ups fixed'],
      [{ verdict: 'fix', review: 'actionable' }, 'blocked', 'Centaur merge verdict'],
      [{ verdict: 'human_decision' }, 'blocked', 'Centaur merge verdict'],
      [{ mergeable: false }, 'blocked', 'mergeable'],
      [{ ci: 'failed' }, 'blocked', 'green CI'],
      // A cancelled job fails the gate; only skipped jobs prove nothing.
      [
        { ci: 'partial', checks: { total: 2, passed: 1, failed: 0, pending: 0 } },
        'blocked',
        'green CI',
      ],
      [
        { ci: 'partial', checks: { total: 1, passed: 1, failed: 0, pending: 0 } },
        'waiting',
        'green CI',
      ],
      [{ gate: 'failure' }, 'blocked', 'Centaur final LGTM'],
      [{ ci: 'pending' }, 'waiting', 'green CI'],
      [{ verdict: null }, 'waiting', 'Centaur merge verdict'],
      [{ mergeable: null }, 'waiting', 'mergeable'],
      [{ gate: 'pending' }, 'waiting', 'Centaur final LGTM'],
      // No status App login on the server: never ready.
      [{ gate: 'unverified' }, 'waiting', 'a verified Centaur final LGTM'],
    ];
    for (const [snapshot, gate, missing] of cases) {
      const live = mergeQueueLive(observation('w', 1, snapshot), 'w')!;
      expect([snapshot, live.gate, live.gateReady]).toEqual([snapshot, gate, false]);
      expect(live.gateLabel).toContain(missing);
    }
    expect(mergeQueueLive(observation('w', 1, { state: 'merged' }), 'w')!.gate).toBe('merged');
  });
});

describe('PR Watch feed', () => {
  it("fills the worker's seat, keeps the term's own fields and writes nothing for unchanged evidence", () => {
    term('mitzo', 'term-1');
    worker('mitzo', 'worker-1');
    const changed: string[] = [];
    const feed = createSeatPrFeed({
      seats: store,
      changed: (id) => changed.push(id),
      now: () => 5,
    });
    feed.observed(observation('worker-1', 1505, { ci: 'pending' }));
    let view = queue('mitzo');
    expect(view.revision).toBe(1);
    expect(view.entries).toMatchObject([
      {
        key: 'dimakis/mitzo#1505',
        updatedBy: PR_WATCH_AUTHOR,
        label: 'work',
        data: { ci: 'pending', gate: 'waiting', gateReady: false, ownerChatId: 'worker-1' },
      },
    ]);
    expect(view.entries[0]!.data.readySince).toBeUndefined();
    // The term annotates the row by hand.
    store.append({
      seatId: 'mitzo',
      ledger: 'merge_queue',
      chatId: 'term-1',
      expectedRevision: 1,
      requestId: uuid(),
      source: 'Deploy 6 plan',
      entries: [
        {
          key: 'dimakis/mitzo#1505',
          data: { ...view.entries[0]!.data, order: 2, deploy: 'Deploy 6', note: 'after #1504' },
        },
      ],
    });
    feed.observed(observation('worker-1', 1505));
    view = queue('mitzo');
    expect(view.revision).toBe(3);
    expect(view.entries[0]!.data).toMatchObject({
      order: 2,
      deploy: 'Deploy 6',
      note: 'after #1504',
      gate: 'ready',
      gateReady: true,
      readySince: 5,
    });
    // Same evidence again: no revision, no broadcast.
    feed.observed(observation('worker-1', 1505));
    expect(queue('mitzo').revision).toBe(3);
    expect(changed).toEqual(['mitzo', 'mitzo']);
    expect(store.ledger('work-cos', 'merge_queue').revision).toBe(0);
  });

  it('keeps a rotated term’s rows until PR Watch moves, then the new term takes them over with hand-set fields', () => {
    term('mitzo', 'term-1');
    const feed = createSeatPrFeed({ seats: store, changed: () => {}, now: () => 5 });
    feed.observed(observation('term-1', 1528));
    annotate('mitzo', 'term-1', 'dimakis/mitzo#1528', {
      order: 1,
      deploy: 'Deploy 6',
      note: 'rotation',
    });
    // Rotation commits the new term; PR Watch has not moved yet.
    term('mitzo', 'term-2', 1);
    expect(store.feedSeat('term-1')).toBe('mitzo');
    feed.observed(observation('term-1', 1528, { ci: 'pending' }));
    feed.sync([]);
    expect(queue('mitzo').entries).toHaveLength(1);
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 'term-1',
      order: 1,
      deploy: 'Deploy 6',
      ci: 'pending',
    });
    // PR Watch moved: the new term's observation takes the row over, fields kept.
    feed.observed(observation('term-2', 1528));
    expect(queue('mitzo').entries).toHaveLength(1);
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 'term-2',
      order: 1,
      deploy: 'Deploy 6',
      note: 'rotation',
      gate: 'ready',
    });
    // A former term of an archived seat (or one nobody holds) feeds nothing.
    store.archiveSeat('mitzo');
    expect(store.feedSeat('term-1')).toBeNull();
  });

  it('counts only current terms and registered workers of active seats as members', () => {
    term('mitzo', 'term-1');
    worker('mitzo', 'w');
    expect(store.isActiveMember('term-1')).toBe(true);
    expect(store.isActiveMember('w')).toBe(true);
    expect(store.isActiveMember('ordinary')).toBe(false);
    term('mitzo', 'term-2', 1);
    expect(store.isActiveMember('term-1')).toBe(false);
    expect(store.isActiveMember('term-2')).toBe(true);
    store.archiveSeat('mitzo');
    expect(store.isActiveMember('term-2')).toBe(false);
    expect(store.isActiveMember('w')).toBe(false);
  });

  it('keeps readySince while the PR stays ready and clears it when it is not', () => {
    worker('mitzo', 'w');
    let now = 10;
    const feed = createSeatPrFeed({ seats: store, now: () => now });
    feed.observed(observation('w', 1));
    now = 20;
    feed.observed(observation('w', 1, { title: 'PR 1 renamed' }));
    expect(queue('mitzo').entries[0]!.data.readySince).toBe(10);
    feed.observed(observation('w', 1, { centaurIssues: 1 }));
    expect(queue('mitzo').entries[0]!.data.readySince).toBeUndefined();
  });

  // Behavior change (term 10, 15 Dec): a deleted owner's open PR used to close
  // its row; it now stays as watch-lost (see the deleted-chat test below).
  it('keeps a merged row (with its merge commit) for the deploy, closes closed PRs, keeps a deleted owner’s open PR', () => {
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    feed.observed(observation('w', 2));
    feed.observed(observation('w', 3));
    const MERGE = 'e'.repeat(40);
    feed.observed(observation('w', 1, { state: 'merged', mergeCommit: MERGE }));
    feed.observed(observation('w', 2, { state: 'closed' }));
    feed.observed(observation('w', 3, {}, 'removed'));
    // Merged stays until the deploy that ships it (seat-retention.ts closes it).
    // The deleted owner's open PR stays, never gate-ready.
    expect(
      queue('mitzo').entries.map((row) => [row.key, row.data.gate, row.data.gateReady]),
    ).toEqual([
      ['dimakis/mitzo#1', 'merged', false],
      ['dimakis/mitzo#3', 'waiting', false],
    ]);
    expect(queue('mitzo').entries[1]!.data.gateLabel).toMatch(/^PR Watch lost \(deleted\)\./);
    const merged = queue('mitzo').entries[0]!.data;
    expect(merged).toMatchObject({
      mergedSha: MERGE,
      mergedAt: expect.any(Number),
      gateReady: false,
    });
    expect(merged.readySince).toBeUndefined();
    const sources = store
      .history('mitzo', 'merge_queue')
      .writes.slice(3)
      .map((write) => [write.source, write.entries.map((entry) => [entry.key, entry.op])]);
    expect(sources).toEqual([
      [`PR Watch: merged at ${HEAD.slice(0, 12)}`, [['dimakis/mitzo#1', 'upsert']]],
      [`PR Watch: closed at ${HEAD.slice(0, 12)}`, [['dimakis/mitzo#2', 'close']]],
      ['PR Watch: owner chat deleted', [['dimakis/mitzo#3', 'upsert']]],
    ]);
    // A repeated merged observation and a finished PR without a row write nothing.
    feed.observed(observation('w', 1, { state: 'merged', mergeCommit: MERGE }));
    feed.observed(observation('w', 4, { state: 'merged' }));
    expect(queue('mitzo').revision).toBe(6);
  });

  it('writes only on state transitions: a readiness-label change alone adds no revision', () => {
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1, { ci: 'pending' }));
    const first = queue('mitzo').revision;
    // Same state, later observation: nothing changes.
    feed.observed(observation('w', 1, { ci: 'pending', observedAt: clock + 60_000 }));
    expect(queue('mitzo').revision).toBe(first);
    // A real transition writes once.
    feed.observed(observation('w', 1, { ci: 'passed' }));
    expect(queue('mitzo').revision).toBe(first + 1);
  });

  it('respects seat scoping: no seat, one seat per worker, and a personal seat keeps its own label', () => {
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('stranger', 9));
    for (const seat of store.seats()) expect(queue(seat.id).revision).toBe(0);
    worker('personal-cos', 'home');
    feed.observed(observation('home', 10));
    expect(queue('personal-cos').entries.map((row) => [row.key, row.label])).toEqual([
      ['dimakis/mitzo#10', 'personal'],
    ]);
    expect(queue('mitzo').revision).toBe(0);
    worker('mitzo', 'w');
    expect(refusal(() => worker('work-cos', 'w'))).toMatchObject({
      code: 'seat_worker_elsewhere',
      workerSeat: 'mitzo',
    });
    // A term cannot add another seat's worker through the Ledger tool either.
    term('work-cos', 'cos-term');
    expect(
      refusal(() =>
        store.append({
          seatId: 'work-cos',
          ledger: 'workers',
          chatId: 'cos-term',
          expectedRevision: 0,
          requestId: uuid(),
          source: 'roster',
          entries: [{ key: 'w', data: { chatId: 'w', role: 'x', state: 'idle' } }],
        }),
      ),
    ).toMatchObject({ code: 'seat_worker_elsewhere' });
  });

  it("moves a worker's rows with it when it changes seats, even after the term annotated them", () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    // The term annotates the row, so the term (not PR Watch) last wrote it.
    annotate('mitzo', 't', 'dimakis/mitzo#1', { note: 'after #1504' });
    expect(queue('mitzo').entries[0]!.updatedBy).toBe('t');
    store.removeWorker({ seatId: 'mitzo', chatId: 'w', requestId: uuid() });
    worker('work-cos', 'w');
    feed.sync([observation('w', 1)]);
    expect(queue('mitzo').entries).toEqual([]);
    expect(queue('work-cos').entries.map((row) => row.key)).toEqual(['dimakis/mitzo#1']);
    // A worker removed without new evidence: its rows close at the next sync.
    store.removeWorker({ seatId: 'work-cos', chatId: 'w', requestId: uuid() });
    feed.sync([]);
    expect(queue('work-cos').entries).toEqual([]);
  });

  it('keeps one owner per PR: the term never displaces a worker, a worker takes over from the term', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('t', 1));
    expect(queue('mitzo').entries[0]!.data.ownerChatId).toBe('t');
    feed.observed(observation('w', 1, { ci: 'pending' }));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 'w', ci: 'pending' });
    const revision = queue('mitzo').revision;
    feed.observed(observation('t', 1, { ci: 'failed' }));
    expect(queue('mitzo').revision).toBe(revision);
    // Merged is final whoever observed it (the owner's Watch may be stopped).
    // The row is kept for the deploy, still owned by the worker.
    feed.observed(observation('t', 1, { state: 'merged' }));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ gate: 'merged', ownerChatId: 'w' });
  });

  // 9 Dec 13:03Z: closing three hand-retired workers' rows closed seven Merge
  // queue rows they still owned, although their successors watched those PRs.
  it("hands a retired worker's rows to the member watching its PRs, keeping the term's fields", () => {
    term('mitzo', 't');
    worker('mitzo', 'p');
    worker('mitzo', 's');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('p', 1));
    feed.observed(observation('p', 2));
    // The successor and the term watch the same PRs; neither displaces a worker owner.
    for (const chat of ['s', 't']) {
      feed.observed(observation(chat, 1));
      feed.observed(observation(chat, 2));
    }
    expect(queue('mitzo').entries.map((row) => row.data.ownerChatId)).toEqual(['p', 'p']);
    annotate('mitzo', 't', 'dimakis/mitzo#1', {
      order: 5,
      note: 'after #1590',
      nextStep: { who: 't', what: 'call the landing turn' },
    });
    store.removeWorker({ seatId: 'mitzo', chatId: 'p', requestId: uuid() });
    // The membership sync replays stored Watches, the predecessor's first.
    feed.sync(['p', 's', 't'].flatMap((chat) => [observation(chat, 1), observation(chat, 2)]));
    const rows = queue('mitzo').entries;
    // A worker is preferred over the term, as when a worker takes a row from the term.
    expect(rows.map((row) => [row.key, row.data.ownerChatId])).toEqual([
      ['dimakis/mitzo#1', 's'],
      ['dimakis/mitzo#2', 's'],
    ]);
    expect(rows[0]!.data).toMatchObject({
      order: 5,
      note: 'after #1590',
      nextStep: { who: 't', what: 'call the landing turn' },
    });
  });

  it("hands a retired worker's row over on its own later observation, without a sync", () => {
    term('mitzo', 't');
    worker('mitzo', 'p');
    worker('mitzo', 's');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('p', 1));
    feed.observed(observation('s', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { note: 'rerun used on this head' });
    store.removeWorker({ seatId: 'mitzo', chatId: 'p', requestId: uuid() });
    feed.observed(observation('p', 1, { ci: 'pending' }));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 's',
      note: 'rerun used on this head',
    });
  });

  it("closes a retired worker's row when no member of the seat watches the PR", () => {
    worker('mitzo', 'p');
    worker('mitzo', 's');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('p', 1));
    // The other member's Watch of this PR stopped: it is no successor.
    feed.observed(observation('s', 1));
    feed.observed(observation('s', 1, {}, 'paused'));
    store.removeWorker({ seatId: 'mitzo', chatId: 'p', requestId: uuid() });
    feed.sync([observation('p', 1)]);
    expect(queue('mitzo').entries).toEqual([]);
  });

  it('never hands a row to a chat whose Watch ended without publishing', () => {
    worker('mitzo', 'p');
    worker('mitzo', 'deleted');
    worker('mitzo', 'stopped');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('p', 1));
    feed.observed(observation('deleted', 1));
    feed.observed(observation('stopped', 1));
    // Deletion stops its Watches without publishing; its Workers row may outlive it.
    feed.chatDeleted('deleted');
    // A stopped Watch absent from the stored subscriptions no longer counts after a sync.
    store.removeWorker({ seatId: 'mitzo', chatId: 'p', requestId: uuid() });
    feed.sync([observation('p', 1)]);
    expect(queue('mitzo').entries).toEqual([]);
  });

  it('prefers a worker over a former term, however recent the former term’s evidence', () => {
    term('mitzo', 't1');
    worker('mitzo', 'p');
    worker('mitzo', 's');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('p', 1));
    feed.observed(observation('s', 1));
    term('mitzo', 't2', 1);
    clock += 10;
    // The former term's Watch reports after the worker's.
    feed.observed(observation('t1', 1));
    store.removeWorker({ seatId: 'mitzo', chatId: 'p', requestId: uuid() });
    feed.observed(observation('p', 1));
    expect(queue('mitzo').entries[0]!.data.ownerChatId).toBe('s');
  });

  it("ignores another member's stale closed evidence, so a reopened PR keeps its row", () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    // The term's Watch last saw the PR closed, before it was reopened.
    const staleClosed = observation('t', 1, { state: 'closed' }, 'closed');
    feed.observed(observation('w', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { note: 'keep' });
    feed.sync([staleClosed]);
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 'w', note: 'keep' });
    // Fresh closed evidence from any member closes it.
    clock += 10;
    feed.observed(observation('t', 1, { state: 'closed' }, 'closed'));
    expect(queue('mitzo').entries).toEqual([]);
  });

  it('feeds no archived seat and keeps a worker in one active seat across archive and restore', () => {
    worker('work-cos', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    const before = queue('work-cos').revision;
    store.archiveSeat('work-cos');
    // Archived: read-only history. Nothing is fed and a sync never writes to it.
    feed.observed(observation('w', 2));
    feed.sync([observation('w', 1, { ci: 'failed' })]);
    expect(queue('work-cos').revision).toBe(before);
    expect(queue('mitzo').revision).toBe(0);
    // The worker may join an active seat, which then receives its PRs.
    worker('mitzo', 'w');
    feed.observed(observation('w', 2));
    expect(queue('mitzo').entries.map((row) => row.key)).toEqual(['dimakis/mitzo#2']);
    // Restoring would put it in two active seats, so it is refused.
    expect(refusal(() => store.unarchiveSeat('work-cos'))).toMatchObject({
      code: 'seat_worker_elsewhere',
      chatId: 'w',
      workerSeat: 'mitzo',
    });
    store.removeWorker({ seatId: 'mitzo', chatId: 'w', requestId: uuid() });
    expect(store.unarchiveSeat('work-cos').archivedAt).toBeNull();
  });

  // Reviewer auto-start (dimakis/mitzo#1663) judges model family against the
  // PR's author. Centaur CEN-8F5472897B70 and CEN-ACB947744984: an author is
  // recorded only when a worker creates the row, and a hand-over never moves it.
  it('records the author only when a worker creates the row, and keeps it through hand-overs', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    worker('mitzo', 'w2');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    feed.observed(observation('t', 1));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 'w', authorChatId: 'w' });
    feed.observed(observation('w', 1, {}, 'paused'));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 't', authorChatId: 'w' });
    // A row written before authors were recorded, now owned by w2 after a hand-over:
    // its next write leaves it without an author rather than naming w2.
    store.append({
      seatId: 'mitzo',
      ledger: 'merge_queue',
      chatId: PR_WATCH_AUTHOR,
      system: PR_WATCH_AUTHOR,
      expectedRevision: queue('mitzo').revision,
      requestId: uuid(),
      source: 'PR Watch: older row',
      entries: [
        {
          key: 'dimakis/mitzo#2',
          data: { pr: { repo: 'dimakis/mitzo', number: 2 }, ownerChatId: 'w2', gate: 'waiting' },
        },
      ],
    });
    feed.observed(observation('w2', 2, { ci: 'pending' }));
    const older = queue('mitzo').entries.find((row) => row.key === 'dimakis/mitzo#2')!.data;
    expect(older).toMatchObject({ ownerChatId: 'w2', ci: 'pending' });
    expect(older.authorChatId).toBeUndefined();
  });

  it('hands a row to the chat that took the PR over, keeping hand-set fields', () => {
    term('mitzo', 't');
    worker('mitzo', 'w1');
    worker('mitzo', 'w2');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w1', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { order: 3, note: 'after #1650' });
    // w2 pushed the PR: w1's Watch was retired as superseded, never Stopped.
    const retired = observation('w1', 1, {}, 'paused');
    retired.supersededBy = { conversationId: 'w2', at: clock };
    feed.observed(retired);
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 'w2',
      // The superseding pusher takes ownership; the recorded author stays w1.
      authorChatId: 'w1',
      order: 3,
      note: 'after #1650',
    });
    // The new owner's evidence then updates the same row.
    feed.observed(observation('w2', 1, { ci: 'pending' }));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 'w2',
      ci: 'pending',
      order: 3,
    });
    // Replaying the retired Watch (sync) changes nothing.
    const revision = queue('mitzo').revision;
    feed.sync([retired, observation('w2', 1, { ci: 'pending' })]);
    expect(queue('mitzo').revision).toBe(revision);
  });

  it('hands a row to the chat the seat moved the Watch to, keeping hand-set fields', () => {
    term('mitzo', 't');
    worker('mitzo', 'w1');
    worker('mitzo', 'w2');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w1', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { order: 3 });
    // Without the hand-over, w1 (still a member) would keep the row.
    feed.observed(observation('w2', 1, { ci: 'pending' }));
    expect(queue('mitzo').entries[0]!.data.ownerChatId).toBe('w1');
    // The seat reassigned the PR: PR Watch moved w1's Watch to w2.
    feed.ownerAssigned(observation('w2', 1, { ci: 'pending' }), 'w1');
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 'w2',
      authorChatId: 'w1',
      ci: 'pending',
      order: 3,
    });
  });

  // Behavior change (term 10, 15 Dec; Dimitri's 14 Dec principle that expiry
  // or loss never silently ends watching an open PR): a Stop used to close the
  // row of a PR that was still open. It now keeps it as watch-lost.
  it("keeps an open PR's row as watch-lost when its owner stops watching, never gate-ready", () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { order: 2 });
    expect(queue('mitzo').entries[0]!.data.gateReady).toBe(true);
    feed.sync([observation('w', 1, {}, 'paused')]);
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 'w',
      order: 2,
      gate: 'waiting',
      gateReady: false,
      gateLabel: expect.stringMatching(/^PR Watch lost \(stopped\)\./),
    });
    expect(queue('mitzo').entries[0]!.data.readySince).toBeUndefined();
    expect(store.history('mitzo', 'merge_queue').writes.at(-1)!.source).toBe(
      'PR Watch: stopped watching',
    );
    // A replayed stopped Watch writes nothing and never brings it back as ready.
    const revision = queue('mitzo').revision;
    feed.sync([observation('w', 1, {}, 'paused')]);
    expect(queue('mitzo').revision).toBe(revision);
    // A seat member that watches the PR takes the row over, hand-set fields kept.
    feed.observed(observation('t', 1));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      ownerChatId: 't',
      order: 2,
      gateReady: true,
    });
  });

  it('labels a Watch PR Watch paused for retention with its real code, never as stopped', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('t', 1));
    feed.observed(observation('w', 1));
    const paused = observation('w', 1, {}, 'paused');
    paused.diagnostic = { code: 'retention_limit', stage: 'publish', nextRefreshAt: null };
    feed.observed(paused);
    // Not handed over as if the owner stopped it: the owner keeps the row.
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 'w', gateReady: false });
    expect(queue('mitzo').entries[0]!.data.gateLabel).toMatch(
      /^PR Watch lost \(retention_limit\)\./,
    );
    expect(store.history('mitzo', 'merge_queue').writes.at(-1)!.source).toBe(
      'PR Watch: watch lost (retention_limit)',
    );
  });

  it('hands a stopped owner’s open PR to a live seat watcher, and closes a finished PR’s row', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('t', 1));
    // The term created the row: no author is recorded, and none is added when
    // a worker takes it (reviewer auto-start then keeps the card).
    expect(queue('mitzo').entries[0]!.data.authorChatId).toBeUndefined();
    feed.observed(observation('w', 1));
    expect(queue('mitzo').entries[0]!.data.ownerChatId).toBe('w');
    expect(queue('mitzo').entries[0]!.data.authorChatId).toBeUndefined();
    feed.observed(observation('w', 1, {}, 'paused'));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 't', gateReady: true });
    expect(queue('mitzo').entries[0]!.data.authorChatId).toBeUndefined();
    // A merged or closed PR keeps today's behavior: its row closes on Stop.
    feed.observed(observation('w', 2));
    feed.observed(observation('w', 2, { state: 'closed' }, 'paused'));
    expect(queue('mitzo').entries.map((row) => row.key)).toEqual(['dimakis/mitzo#1']);
  });

  it('keeps a row and its hand-set fields when the Watch is lost, never as gate-ready, until it resumes', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', {
      order: 3,
      deploy: 'Deploy 10',
      note: 'land after #1600',
      nextStep: { who: 'term', what: 'call the landing' },
    });
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ gate: 'ready', gateReady: true });
    // The deploy-9 incident: the connection changed under the Watch.
    const lost = {
      ...observation('w', 1, {}, 'unavailable'),
      refreshState: 'blocked',
      diagnostic: {
        code: 'connection_unavailable',
        cause: 'connection_revision_changed',
        stage: 'read',
        nextRefreshAt: null,
      },
    } as PrMonitorObservation;
    feed.observed(lost);
    const row = queue('mitzo').entries[0]!;
    expect(row.data).toMatchObject({
      order: 3,
      deploy: 'Deploy 10',
      note: 'land after #1600',
      nextStep: { who: 'term', what: 'call the landing' },
      gate: 'waiting',
      gateReady: false,
      ownerChatId: 'w',
    });
    expect(row.data.readySince).toBeUndefined();
    expect(row.data.gateLabel).toMatch(
      /^PR Watch lost \(connection_unavailable: connection_revision_changed\)/,
    );
    // A restart replays the same stored state: nothing changes.
    const revision = queue('mitzo').revision;
    feed.sync([lost]);
    expect(queue('mitzo').revision).toBe(revision);
    // The Watch resumes on the same evidence: the lost label clears.
    feed.observed(observation('w', 1));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      order: 3,
      note: 'land after #1600',
      gate: 'ready',
      gateReady: true,
    });
    expect(queue('mitzo').entries[0]!.data.gateLabel).not.toMatch(/^PR Watch lost/);
    // A lost Watch still closes on merge evidence from anyone.
    feed.observed(lost);
    feed.observed(observation('w', 1, { state: 'merged', mergeCommit: 'e'.repeat(40) }, 'merged'));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ gate: 'merged', order: 3 });
  });

  const lostObservation = (chatId: string, pr: number) =>
    ({
      ...observation(chatId, pr, {}, 'unavailable'),
      refreshState: 'blocked',
      diagnostic: {
        code: 'connection_unavailable',
        cause: 'connection_revision_changed',
        stage: 'read',
        nextRefreshAt: null,
      },
    }) as PrMonitorObservation;

  it('never marks a merged row as watch-lost when the owner’s Watch is replayed', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { order: 2 });
    // Another seat member observed the merge; the row keeps its owner.
    feed.observed(observation('t', 1, { state: 'merged', mergeCommit: 'e'.repeat(40) }, 'merged'));
    const merged = queue('mitzo').entries[0]!;
    expect(merged.data).toMatchObject({ gate: 'merged', ownerChatId: 'w', order: 2 });
    // The owner's stored unavailable Watch is replayed at startup.
    const revision = queue('mitzo').revision;
    feed.sync([lostObservation('w', 1)]);
    expect(queue('mitzo').revision).toBe(revision);
    expect(queue('mitzo').entries[0]!.data.gateLabel).toBeUndefined();
  });

  it('lets a live seat watcher take over a row whose owner lost its Watch, keeping hand-set fields', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('w', 1));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { order: 4, note: 'next to land' });
    feed.observed(lostObservation('w', 1));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 'w', gateReady: false });
    // The term still watches the PR: its live evidence takes the row over.
    feed.observed(observation('t', 1));
    const row = queue('mitzo').entries[0]!.data;
    expect(row).toMatchObject({
      ownerChatId: 't',
      order: 4,
      note: 'next to land',
      gate: 'ready',
      gateReady: true,
    });
    expect(row.gateLabel).not.toMatch(/^PR Watch lost/);
    // The worker's Watch resumes: a worker takes its PR back from the term.
    feed.observed(observation('w', 1));
    expect(queue('mitzo').entries[0]!.data).toMatchObject({ ownerChatId: 'w', order: 4 });
  });

  // Behavior change (term 10, 15 Dec): a deleted chat's open PRs used to lose
  // their rows; they now stay as watch-lost. Finished PRs still close.
  it('keeps a deleted chat’s open PR rows as watch-lost through the real PR Watch store and on deletion', () => {
    worker('mitzo', 'w');
    const events = new EventStore(':memory:');
    try {
      events.upsertSession({ sessionId: 'w' });
      const subscription = prSubscription('w', 1);
      events.prMonitor.create('create', subscription);
      const feed = createSeatPrFeed({ seats: store });
      feed.observed(observation('w', 1));
      feed.observed(observation('w', 2));
      feed.observed(observation('w', 3));
      feed.observed(observation('w', 3, { state: 'merged', mergeCommit: 'e'.repeat(40) }));
      events.prMonitor.stopConversation('w', 'deleted');
      const lost = (key: string) =>
        queue('mitzo').entries.find((row) => row.key === key)?.data.gateLabel ?? '';
      // Deletion publishes nothing; a sync of the stored state keeps the open row.
      feed.sync(events.prMonitor.list('ordinary:user', 'w'));
      expect(lost('dimakis/mitzo#1')).toMatch(/^PR Watch lost \(deleted\)\./);
      expect(lost('dimakis/mitzo#2')).not.toMatch(/^PR Watch lost/);
      // The deletion hook releases every row the chat owns: open PRs stay as
      // watch-lost, never gate-ready; the merged PR's row closes.
      feed.chatDeleted('w');
      expect(queue('mitzo').entries.map((row) => row.key)).toEqual([
        'dimakis/mitzo#1',
        'dimakis/mitzo#2',
      ]);
      expect(lost('dimakis/mitzo#2')).toMatch(/^PR Watch lost \(deleted\)\./);
      expect(queue('mitzo').entries.every((row) => row.data.gateReady === false)).toBe(true);
    } finally {
      events.close();
    }
  });

  it('lets only PR Watch set the ready signal; a term annotation keeps the observed values', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    // A hand row cannot claim to be gate-ready or owned.
    annotate('mitzo', 't', 'dimakis/mitzo#7', {
      pr: { repo: 'dimakis/mitzo', number: 7 },
      gate: 'ready',
      gateReady: true,
      readySince: 1,
      ownerChatId: 'w',
    });
    expect(queue('mitzo').entries[0]!.data).not.toHaveProperty('gateReady');
    expect(queue('mitzo').entries[0]!.data).not.toHaveProperty('ownerChatId');
    const feed = createSeatPrFeed({ seats: store, now: () => 42 });
    feed.observed(observation('w', 1, { threads: 1, centaurIssues: 1 }));
    annotate('mitzo', 't', 'dimakis/mitzo#1', { gateReady: true, threads: 0, note: 'ship it' });
    expect(queue('mitzo').entries[0]!.data).toMatchObject({
      gateReady: false,
      threads: 1,
      ownerChatId: 'w',
      note: 'ship it',
    });
  });

  it('keeps observed head, CI, verdict and gate when a term annotates without copying the row', () => {
    term('mitzo', 't');
    worker('mitzo', 'w');
    const feed = createSeatPrFeed({ seats: store, now: () => 42 });
    feed.observed(observation('w', 1));
    const observed = queue('mitzo').entries[0]!.data;
    // The Ledger tool's documented example: an annotation with only pr/order/deploy/note.
    const view = queue('mitzo');
    store.append({
      seatId: 'mitzo',
      ledger: 'merge_queue',
      chatId: 't',
      expectedRevision: view.revision,
      requestId: uuid(),
      source: 'term annotation',
      entries: [
        {
          key: 'dimakis/mitzo#1',
          data: {
            pr: { repo: 'dimakis/mitzo', number: 1 },
            order: 2,
            note: 'after #1540',
            ci: 'red',
          },
        },
      ],
    });
    const after = queue('mitzo').entries[0]!.data;
    for (const field of ['head', 'ci', 'centaurOnHead', 'gate', 'gateReady', 'mergeable'] as const)
      expect(after[field]).toEqual(observed[field]);
    expect(after).toMatchObject({ order: 2, note: 'after #1540' });
    // Every field the store protects is marked [PR Watch] in the Ledger tool guide.
    for (const field of PR_WATCH_FIELDS) expect(MERGE_QUEUE_PR_WATCH_FIELDS).toContain(field);
  });

  it('allows PR Watch to write only Merge queue rows keyed by their own PR', () => {
    const write = (input: { ledger: 'merge_queue' | 'incidents'; key: string; system?: boolean }) =>
      store.append({
        seatId: 'mitzo',
        ledger: input.ledger,
        chatId: PR_WATCH_AUTHOR,
        ...(input.system === false ? {} : { system: PR_WATCH_AUTHOR }),
        expectedRevision: 0,
        requestId: uuid(),
        source: 'x',
        entries: [
          {
            key: input.key,
            data:
              input.ledger === 'incidents'
                ? { incident: 'x', status: 'open' }
                : { pr: { repo: 'dimakis/mitzo', number: 1 } },
          },
        ],
      });
    expect(refusal(() => write({ ledger: 'incidents', key: 'i' }))).toMatchObject({
      code: 'ledger_writer_unauthorized',
    });
    expect(refusal(() => write({ ledger: 'merge_queue', key: 'dimakis/mitzo#2' }))).toMatchObject({
      code: 'ledger_writer_unauthorized',
    });
    // Tool input can never claim the PR Watch author.
    expect(
      refusal(() => write({ ledger: 'merge_queue', key: 'dimakis/mitzo#1', system: false })),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
    expect(write({ ledger: 'merge_queue', key: 'dimakis/mitzo#1' }).status).toBe('appended');
  });
});

const runtime = (states: Record<string, SessionActivity['state'] | undefined>) =>
  ({
    activity: (chatId) =>
      states[chatId]
        ? ({ sessionId: chatId, state: states[chatId], lastEventAt: 77 } as SessionActivity)
        : undefined,
    session: (chatId) => ({ title: `Chat ${chatId}`, telosItemId: 'slice-1', lastActivityAt: 33 }),
    context: (chatId) => (chatId === 'gone' ? null : contextReading),
  }) satisfies SeatChatRuntimeSource;
const contextReading = {
  percent: 68,
  fraction: 0.68,
  compactions: 2,
  compactionsTruncated: false,
  lastCompactedAt: 55,
};

describe('Workers runtime and Needs you', () => {
  it('derives busy, idle and offline with last activity, context use, Telos slice and owned PRs', () => {
    worker('mitzo', 'busy');
    worker('mitzo', 'idle');
    worker('mitzo', 'gone');
    const feed = createSeatPrFeed({ seats: store });
    feed.observed(observation('busy', 1));
    feed.observed(observation('gone', 2));
    const view = withWorkerRuntime(
      store,
      runtime({ busy: 'working', idle: 'done' }),
      'mitzo',
      store.ledger('mitzo', 'workers'),
    );
    expect(view.runtime).toEqual({
      busy: {
        chatId: 'busy',
        title: 'Chat busy',
        state: 'busy',
        lastActivityAt: 77,
        context: contextReading,
        telosItemId: 'slice-1',
        prs: ['dimakis/mitzo#1'],
        predecessors: [],
      },
      idle: {
        chatId: 'idle',
        title: 'Chat idle',
        state: 'idle',
        lastActivityAt: 77,
        context: contextReading,
        telosItemId: 'slice-1',
        prs: [],
        predecessors: [],
      },
      gone: {
        chatId: 'gone',
        title: 'Chat gone',
        state: 'offline',
        lastActivityAt: 33,
        context: null,
        telosItemId: 'slice-1',
        prs: ['dimakis/mitzo#2'],
        predecessors: [],
      },
    });
  });

  it('flags idle or offline owners of gate-ready PRs once the grace passes and the Watch is current', () => {
    term('mitzo', 't');
    worker('mitzo', 'gone');
    worker('mitzo', 'busy');
    worker('mitzo', 'idle');
    const feed = createSeatPrFeed({ seats: store, now: () => 0 });
    feed.observed(observation('gone', 1));
    feed.observed(observation('gone', 2));
    feed.observed(observation('busy', 3));
    feed.observed(observation('idle', 4));
    feed.observed(observation('idle', 5, { centaurIssues: 1 }));
    let watchCurrent = true;
    const items = (now: number) =>
      mergeReadyItems({
        seatId: 'mitzo',
        seats: store,
        runtime: runtime({ busy: 'working', idle: 'idle' }),
        watchCurrent: () => watchCurrent,
        termChats: new Set(['t']),
        workerChats: new Set(['gone', 'busy', 'idle']),
        now,
      });
    expect(items(MERGE_READY_GRACE_MS - 1)).toEqual([]);
    const ready = items(MERGE_READY_GRACE_MS);
    expect(ready.map((item) => [item.title, item.relation, item.chat?.href])).toEqual([
      ['Owner offline: 2 PRs ready to merge', 'worker', '/chat/gone'],
      ['Owner idle: 1 PR ready to merge', 'worker', '/chat/idle'],
    ]);
    expect(ready[0]).toMatchObject({
      kind: 'merge_ready',
      detail: expect.stringContaining('#1 PR 1, #2 PR 2'),
      respond: null,
    });
    watchCurrent = false;
    expect(items(MERGE_READY_GRACE_MS)).toEqual([]);
    // The seat's Needs you carries them, also in seat scope.
    const view = needsYouView({
      seatId: 'mitzo',
      seats: store,
      inbox: {
        reconcile: () => undefined,
        store: { inboxFeed: () => ({ items: [], total: 0 }) },
      },
      sessionTitle: () => undefined,
      seatItems: ({ termChats, workerChats, now }) =>
        mergeReadyItems({
          seatId: 'mitzo',
          seats: store,
          runtime: runtime({}),
          watchCurrent: () => true,
          termChats,
          workerChats,
          now,
        }),
      scope: 'seat',
      now: MERGE_READY_GRACE_MS,
    });
    // Equal age: ordered by item id (owner chat).
    expect(view.items.map((item) => [item.chat?.id, item.title])).toEqual([
      ['busy', 'Owner offline: 1 PR ready to merge'],
      ['gone', 'Owner offline: 2 PRs ready to merge'],
      ['idle', 'Owner offline: 1 PR ready to merge'],
    ]);
  });

  it('keeps Inbox requests in Needs you when the merge-ready source fails, and marks it unavailable', () => {
    const view = needsYouView({
      seatId: 'mitzo',
      seats: store,
      inbox: {
        reconcile: () => undefined,
        store: {
          inboxFeed: () => ({
            items: [
              {
                id: 'n1',
                kind: 'approval',
                title: 'Approve Bash: npm test',
                body: 'npm test',
                createdAt: 1,
                resolvedAt: null,
              } as never,
            ],
            total: 1,
          }),
        },
      },
      sessionTitle: () => undefined,
      seatItems: () => {
        throw new Error('unreadable PR Watch row');
      },
      now: 10,
    });
    expect(view.items.map((item) => item.id)).toEqual(['n1']);
    expect(view.unavailable).toEqual(['merge_ready']);
  });

  it('keeps merge-ready items when the orphaned-PR source fails, marking only that one', () => {
    const ready = { id: 'merge-ready:mitzo:w', kind: 'merge_ready', createdAt: 1 } as never;
    const view = needsYouView({
      seatId: 'mitzo',
      seats: store,
      inbox: { reconcile: () => undefined, store: { inboxFeed: () => ({ items: [], total: 0 }) } },
      sessionTitle: () => undefined,
      seatItems: () => [ready],
      orphanedItems: () => {
        throw new Error('PR Watch store unreadable');
      },
      now: 10,
    });
    expect(view.items.map((item) => item.id)).toEqual(['merge-ready:mitzo:w']);
    expect(view.unavailable).toEqual(['orphaned_prs']);
  });

  it('lists worker rotation items, and marks only that source when it fails', () => {
    const due = { id: 'worker-rotation-due:mitzo:w', kind: 'worker_rotation_due', createdAt: 1 };
    const base = {
      seatId: 'mitzo',
      seats: store,
      inbox: { reconcile: () => undefined, store: { inboxFeed: () => ({ items: [], total: 0 }) } },
      sessionTitle: () => undefined,
      now: 10,
    };
    expect(
      needsYouView({
        ...base,
        rotationItems: () => ({ items: [due as never], unavailable: false }),
      }).items.map((item) => item.id),
    ).toEqual(['worker-rotation-due:mitzo:w']);
    // One unreadable worker: the readable items stay, and the source is named.
    const partial = needsYouView({
      ...base,
      rotationItems: () => ({ items: [due as never], unavailable: true }),
    });
    expect(partial.items.map((item) => item.id)).toEqual(['worker-rotation-due:mitzo:w']);
    expect(partial.unavailable).toEqual(['worker_rotation']);
    const failed = needsYouView({
      ...base,
      rotationItems: () => {
        throw new Error('observation unavailable');
      },
    });
    expect(failed.items).toEqual([]);
    expect(failed.unavailable).toEqual(['worker_rotation']);
  });
});
