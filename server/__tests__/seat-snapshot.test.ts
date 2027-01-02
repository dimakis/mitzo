import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NeedsYouView } from '@mitzo/protocol';
import { SeatError, SeatStore } from '../seat-store.js';
import {
  handoverSeat,
  retryPendingSnapshots,
  seatSnapshotFilename,
  snapshotSeat as snapshotSeatWith,
  type SeatSnapshotSink,
} from '../seat-snapshot.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';

let dir: string;
let seats: SeatStore;
let items: ReturnType<typeof fakeSeatTelosItems>;
let saved: Array<Parameters<SeatSnapshotSink>[0]>;
const snapshotSeat = (input: Omit<Parameters<typeof snapshotSeatWith>[0], 'items'>) =>
  snapshotSeatWith({ ...input, items });
const handover = (
  input: Omit<Parameters<typeof handoverSeat>[0], 'items' | 'seats' | 'seatId' | 'sink'> & {
    sink?: SeatSnapshotSink;
  },
) => handoverSeat({ seats, seatId: 'cos', sink, items, ...input });
const sink: SeatSnapshotSink = (input) => {
  saved.push(input);
  return {
    id: 'a'.repeat(32),
    revision: saved.length,
    sha256: createHash('sha256').update(input.bytes).digest('hex'),
  };
};
const failing: SeatSnapshotSink = () => {
  throw new Error('Telos item not found');
};

beforeEach(() => {
  saved = [];
  items = fakeSeatTelosItems();
  dir = mkdtempSync(join(tmpdir(), 'seat-snapshot-'));
  seats = new SeatStore(join(dir, 'seats.db'));
  seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  seats.append({
    seatId: 'cos',
    ledger: 'merge_queue',
    chatId: 'term-1',
    expectedRevision: 0,
    requestId: '11111111-1111-4111-8111-111111111111',
    source: 'PR Watch',
    entries: [
      {
        key: 'dimakis/mitzo#1496',
        data: { pr: { repo: 'dimakis/mitzo', number: 1496 }, ci: 'green' },
      },
    ],
  });
});
afterEach(() => {
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

it('saves every ledger at its revision as one Telos artifact on the seat item', () => {
  const receipt = snapshotSeat({
    seats,
    seatId: 'cos',
    sink,
    sessionId: 'term-1',
    requestId: '22222222-2222-4222-8222-222222222222',
    reason: 'manual',
    now: 5,
  });
  expect(receipt).toMatchObject({
    artifactId: 'a'.repeat(32),
    revision: 1,
    itemId: '9023449ff7a06d01',
    savedAt: 5,
    ledgerRevisions: { merge_queue: 1, workers: 0, decisions: 0, incidents: 0 },
  });
  expect(saved[0]).toMatchObject({
    itemId: '9023449ff7a06d01',
    filename: seatSnapshotFilename('cos'),
    sessionId: 'term-1',
    requestId: '22222222-2222-4222-8222-222222222222:9023449ff7a06d01',
  });
  const markdown = saved[0].bytes.toString('utf8');
  expect(markdown).toContain('merge_queue r1');
  const state = JSON.parse(markdown.split('```json\n')[1].split('\n```')[0]);
  expect(Object.keys(state.ledgers)).toEqual(['merge_queue', 'workers', 'decisions', 'incidents']);
  expect(state.ledgers.merge_queue.entries[0]).toMatchObject({
    key: 'dimakis/mitzo#1496',
    data: { ci: 'green' },
  });
});

it('keeps only Needs you counts in the retained artifact, never request content', () => {
  const needsYou: NeedsYouView = {
    ledger: 'needs_you',
    seat: 'cos',
    scope: 'all',
    generatedAt: 1,
    count: 2,
    items: [
      {
        id: 'permission:secret',
        kind: 'approval',
        title: 'Allow Bash?',
        detail: 'curl -H "token: SECRET-INPUT" https://example.invalid',
        relation: 'unlinked',
        chat: { id: 'other-chat', title: 'Private chat title', href: '/chat/other-chat' },
        createdAt: 0,
        ageMs: 1,
        expiresAt: null,
        expiresInMs: null,
        respond: null,
        inboxHref: null,
      },
      {
        id: 'inbox:proposal.md',
        kind: 'inbox',
        title: 'Private proposal',
        detail: 'Private preview',
        relation: 'unlinked',
        chat: null,
        createdAt: 0,
        ageMs: 1,
        expiresAt: null,
        expiresInMs: null,
        respond: null,
        inboxHref: '/inbox?item=proposal.md',
      },
    ],
  };
  snapshotSeat({
    seats,
    seatId: 'cos',
    sink,
    sessionId: 'term-1',
    requestId: '12121212-1212-4212-8212-121212121212',
    reason: 'manual',
    needsYou,
  });
  const markdown = saved[0].bytes.toString('utf8');
  for (const secret of ['SECRET-INPUT', 'Private', 'other-chat', 'permission:secret', 'Allow Bash'])
    expect(markdown).not.toContain(secret);
  const state = JSON.parse(markdown.split('```json\n')[1].split('\n```')[0]);
  expect(state.needsYou).toEqual({
    scope: 'all',
    count: 2,
    byKind: {
      approval: 1,
      question: 0,
      inbox: 1,
      resume: 0,
      disk: 0,
      merge_ready: 0,
      orphaned_prs: 0,
      worker_held: 0,
      worker_rotation_due: 0,
      worker_telos_reassign: 0,
      seat_authority: 0,
    },
    byRelation: { seat: 0, worker: 0, unlinked: 2 },
  });
});

it('accounts for a "Not enough disk" item in the snapshot summary line', () => {
  snapshotSeat({
    seats,
    seatId: 'cos',
    sink,
    sessionId: 'term-1',
    requestId: '13131313-1313-4313-8313-131313131313',
    reason: 'manual',
    needsYou: {
      ledger: 'needs_you',
      seat: 'cos',
      scope: 'all',
      generatedAt: 0,
      count: 1,
      items: [
        {
          id: 'disk:below-floor',
          kind: 'disk',
          title: 'Not enough disk: 19.1 GB free, need 20 GB',
          detail: '',
          relation: 'unlinked',
          chat: null,
          createdAt: 0,
          ageMs: 0,
          expiresAt: null,
          expiresInMs: null,
          respond: null,
          inboxHref: null,
        },
      ],
    },
  });
  const markdown = saved.at(-1)!.bytes.toString('utf8');
  expect(markdown).toContain(
    '- 1 pending: 0 approvals, 0 questions, 0 Inbox items, not enough disk',
  );
});

it('refuses a stale term before writing any snapshot, and replays an exact retry', () => {
  const start = (expectedTerm: number, requestId: string) =>
    handover({ newChatId: 'term-2', expectedTerm, reason: 'rotate', requestId });
  expect(() => start(0, '13131313-1313-4313-8313-131313131313')).toThrow(SeatError);
  expect(saved).toHaveLength(0);
  const first = start(1, '14141414-1414-4414-8414-141414141414');
  expect(first).toMatchObject({ replayed: false, term: { term: 2 }, snapshot: { revision: 1 } });
  const retry = start(1, '14141414-1414-4414-8414-141414141414');
  expect(retry).toEqual({ ...first, replayed: true });
  expect(saved).toHaveLength(1);
});

it('hands over when the save fails: the snapshot waits on the ended term, visibly', () => {
  const result = handover({
    sink: failing,
    newChatId: 'term-2',
    expectedTerm: 1,
    reason: '75% context',
    requestId: '33333333-3333-4333-8333-333333333333',
    now: 7,
  });
  expect(result).toMatchObject({
    term: { term: 2, chatId: 'term-2' },
    snapshot: null,
    snapshotPending: { attempts: 1, code: 'seat_snapshot_failed' },
  });
  expect(seats.seat('cos').currentTerm).toMatchObject({ term: 2, chatId: 'term-2' });
  const [ended] = seats.terms('cos');
  expect(ended).toMatchObject({
    term: 1,
    snapshot: null,
    ledgerRevisions: { merge_queue: 1 },
    snapshotPending: { attempts: 1, code: 'seat_snapshot_failed' },
  });
  // Reads carry the status only; the rendered ledgers stay on the host.
  expect(JSON.stringify(ended)).not.toContain('dimakis/mitzo#1496');
});

it('records the snapshot receipt and ledger revisions on the ending term', () => {
  const result = handover({
    newChatId: 'term-2',
    expectedTerm: 1,
    reason: '75% context',
    requestId: '44444444-4444-4444-8444-444444444444',
  });
  expect(result.term).toMatchObject({ term: 2, chatId: 'term-2', reason: '75% context' });
  expect(result.snapshotPending).toBeNull();
  expect(seats.terms('cos')[0]).toMatchObject({
    term: 1,
    ledgerRevisions: { merge_queue: 1 },
    snapshot: { artifactId: 'a'.repeat(32), revision: 1, itemId: '9023449ff7a06d01' },
    snapshotPending: null,
  });
  // The snapshot is attributed to the outgoing term.
  expect(saved[0].sessionId).toBe('term-1');
  // A seat with an item keeps it: nothing is provisioned.
  expect(items.calls).toHaveLength(0);
});

it('refuses to hand over when ledgers change between snapshot and commit', () => {
  const racing: SeatSnapshotSink = (input) => {
    seats.append({
      seatId: 'cos',
      ledger: 'incidents',
      chatId: 'term-1',
      expectedRevision: 0,
      requestId: '55555555-5555-4555-8555-555555555555',
      source: 'late write',
      entries: [{ key: 'x', data: { incident: 'x', status: 'open' } }],
    });
    return sink(input);
  };
  expect(() =>
    handover({
      sink: racing,
      newChatId: 'term-2',
      expectedTerm: 1,
      reason: 'stuck',
      requestId: '66666666-6666-4666-8666-666666666666',
    }),
  ).toThrow(SeatError);
  expect(seats.seat('cos').currentTerm?.term).toBe(1);
});

describe('a seat without a Telos item', () => {
  const startHolder = (seatId: string) =>
    seats.startTerm({
      seatId,
      chatId: `${seatId}-term-1`,
      reason: 'first',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    });

  it('binds a new term and provisions its own item at the handover', () => {
    seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
    startHolder('ops');
    const result = handoverSeat({
      seats,
      seatId: 'ops',
      sink,
      items,
      newChatId: 'ops-term-2',
      expectedTerm: 1,
      reason: 'rotate',
      requestId: '77777777-7777-4777-8777-777777777777',
    });
    const itemId = seats.seat('ops').telosItemId!;
    expect(itemId).toMatch(/^[a-f0-9]{16}$/);
    expect(result).toMatchObject({
      term: { term: 2 },
      snapshot: { itemId },
      snapshotPending: null,
    });
    expect(items.calls).toEqual([
      {
        sessionId: 'seat:ops',
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        profile: 'work',
        summary: 'CoS seat: Ops — term history',
      },
    ]);
    expect(saved.at(-1)).toMatchObject({ itemId, filename: seatSnapshotFilename('ops') });
  });

  it('provisions once: later handovers and retries reuse the item', () => {
    seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
    startHolder('ops');
    for (const [term, requestId] of [
      [1, '78787878-7878-4878-8878-787878787878'],
      [2, '79797979-7979-4979-8979-797979797979'],
    ] as const)
      handoverSeat({
        seats,
        seatId: 'ops',
        sink,
        items,
        newChatId: `ops-term-${term + 1}`,
        expectedTerm: term,
        reason: 'rotate',
        requestId,
      });
    expect(items.calls).toHaveLength(1);
    // A lost seat save is recovered from the creation receipt, not doubled.
    const first = seats.seat('ops').telosItemId!;
    seats.updateSeat('ops', { telosItemId: null });
    snapshotSeat({
      seats,
      seatId: 'ops',
      sink,
      sessionId: 'ops-term-3',
      requestId: '7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a',
      reason: 'manual',
    });
    expect(seats.seat('ops').telosItemId).toBe(first);
    expect(new Set(items.calls.map((call) => call.requestId)).size).toBe(1);
    expect([...items.items.keys()].filter((id) => id !== '9023449ff7a06d01')).toEqual([first]);
  });

  it('files a personal seat under a personal Telos item', () => {
    seats.createSeat({ id: 'home', title: 'Home', seatClass: 'personal' });
    startHolder('home');
    handoverSeat({
      seats,
      seatId: 'home',
      sink,
      items,
      newChatId: 'home-term-2',
      expectedTerm: 1,
      reason: 'rotate',
      requestId: '7b7b7b7b-7b7b-47b7-87b7-7b7b7b7b7b7b',
    });
    expect(items.calls[0]).toMatchObject({ sessionId: 'seat:home', profile: 'personal' });
    expect(items.items.get(seats.seat('home').telosItemId!)?.profile).toBe('personal');
  });

  it('never overwrites an item chosen while provisioning ran', () => {
    seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
    const racing = fakeSeatTelosItems();
    const provision = racing.provision;
    racing.provision = (input) => {
      seats.updateSeat('ops', { telosItemId: '9023449ff7a06d01' });
      return provision(input);
    };
    startHolder('ops');
    const result = handoverSeat({
      seats,
      seatId: 'ops',
      sink,
      items: racing,
      newChatId: 'ops-term-2',
      expectedTerm: 1,
      reason: 'rotate',
      requestId: '7c7c7c7c-7c7c-47c7-87c7-7c7c7c7c7c7c',
    });
    expect(seats.seat('ops').telosItemId).toBe('9023449ff7a06d01');
    expect(result.snapshot?.itemId).toBe('9023449ff7a06d01');
  });

  it('hands over during a Telos outage, warns, and saves the snapshot once Telos is back', () => {
    seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
    startHolder('ops');
    items.down = true;
    const result = handoverSeat({
      seats,
      seatId: 'ops',
      sink,
      items,
      newChatId: 'ops-term-2',
      expectedTerm: 1,
      reason: 'rotate',
      requestId: '7d7d7d7d-7d7d-47d7-87d7-7d7d7d7d7d7d',
      now: 10,
    });
    expect(result).toMatchObject({
      term: { term: 2, chatId: 'ops-term-2' },
      snapshot: null,
      snapshotPending: { code: 'telos_item_unavailable', attempts: 1 },
    });
    expect(seats.seat('ops').telosItemId).toBeNull();
    expect(saved).toHaveLength(0);

    // Still down: the attempt is counted, nothing is lost. The same failure
    // code doesn't re-notify Seat info.
    expect(retryPendingSnapshots({ seats, sink, items, now: () => 20 })).toEqual({
      saved: 0,
      pending: 1,
      changed: [],
    });
    expect(seats.terms('ops')[0].snapshotPending).toMatchObject({
      attempts: 2,
      code: 'telos_item_unavailable',
    });

    items.down = false;
    expect(retryPendingSnapshots({ seats, sink, items, now: () => 30 })).toMatchObject({
      saved: 1,
      pending: 0,
      changed: ['ops'],
    });
    const itemId = seats.seat('ops').telosItemId!;
    expect(itemId).toBeTruthy();
    expect(seats.terms('ops')[0]).toMatchObject({
      snapshot: { itemId, revision: saved.length },
      snapshotPending: null,
    });
    // The saved bytes are the ledgers as handed over, under the handover's request.
    expect(saved.at(-1)).toMatchObject({
      sessionId: 'ops-term-1',
      requestId: `7d7d7d7d-7d7d-47d7-87d7-7d7d7d7d7d7d:${itemId}`,
    });
    expect(saved.at(-1)!.bytes.toString('utf8')).toContain('- Term: 1 (chat ops-term-1)');
    // Nothing left to retry.
    expect(retryPendingSnapshots({ seats, sink, items })).toMatchObject({ saved: 0, pending: 0 });
  });

  it('replays an exact handover retry made during the outage', () => {
    seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
    startHolder('ops');
    items.down = true;
    const input = {
      seats,
      seatId: 'ops',
      sink,
      items,
      newChatId: 'ops-term-2',
      expectedTerm: 1,
      reason: 'rotate',
      requestId: '7e7e7e7e-7e7e-47e7-87e7-7e7e7e7e7e7e',
    };
    const first = handoverSeat(input);
    expect(handoverSeat(input)).toEqual({ ...first, replayed: true });
  });

  it('recovers an uncertain save as itself, and saves anew after Change… picks another item', () => {
    // Telos commits a save, but the reply is lost: the snapshot stays pending.
    const committed = new Map<string, { id: string; revision: number; sha256: string }>();
    let replyLost = true;
    const uncertain: SeatSnapshotSink = (input) => {
      const key = `${input.sessionId}\n${input.requestId}`;
      const receipt = committed.get(key) ?? sink(input);
      committed.set(key, receipt);
      if (replyLost) throw new Error('Telos reply lost');
      return receipt;
    };
    const handoverWith = (requestId: string, newChatId: string, expectedTerm: number) =>
      handoverSeat({
        seats,
        seatId: 'cos',
        sink: uncertain,
        items,
        newChatId,
        expectedTerm,
        reason: 'rotate',
        requestId,
      });
    handoverWith('7f7f7f7f-7f7f-47f7-87f7-7f7f7f7f7f7f', 'term-2', 1);
    replyLost = false;
    // Same item: the committed save is recovered, not doubled.
    expect(retryPendingSnapshots({ seats, sink: uncertain, items })).toMatchObject({ saved: 1 });
    expect(saved).toHaveLength(1);
    expect(seats.terms('cos')[0].snapshot).toMatchObject({ itemId: '9023449ff7a06d01' });

    // The next handover's save is uncertain too, then the operator picks another item.
    replyLost = true;
    handoverWith('80808080-8080-4080-8080-808080808080', 'term-3', 2);
    seats.updateSeat('cos', { telosItemId: 'feedfeedfeedfeed' });
    replyLost = false;
    expect(retryPendingSnapshots({ seats, sink: uncertain, items })).toMatchObject({
      saved: 1,
      pending: 0,
    });
    expect(seats.terms('cos')[1]).toMatchObject({
      snapshot: { itemId: 'feedfeedfeedfeed' },
      snapshotPending: null,
    });
    expect(saved.at(-1)).toMatchObject({
      itemId: 'feedfeedfeedfeed',
      requestId: '80808080-8080-4080-8080-808080808080:feedfeedfeedfeed',
    });
  });

  it('reports a changed failure code to Seat info once, not every retry', () => {
    seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
    startHolder('ops');
    items.down = true;
    handoverSeat({
      seats,
      seatId: 'ops',
      sink,
      items,
      newChatId: 'ops-term-2',
      expectedTerm: 1,
      reason: 'rotate',
      requestId: '81818181-8181-4181-8181-818181818181',
    });
    expect(retryPendingSnapshots({ seats, sink, items }).changed).toEqual([]);
    // Telos is back for item creation, but the artifact save now fails.
    items.down = false;
    expect(retryPendingSnapshots({ seats, sink: failing, items }).changed).toEqual(['ops']);
    expect(seats.terms('ops')[0].snapshotPending).toMatchObject({
      attempts: 3,
      code: 'seat_snapshot_failed',
    });
    expect(retryPendingSnapshots({ seats, sink: failing, items }).changed).toEqual([]);
  });
});
