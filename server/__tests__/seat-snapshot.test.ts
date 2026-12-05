import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { NeedsYouView } from '@mitzo/protocol';
import { SeatError, SeatStore } from '../seat-store.js';
import {
  handoverSeat,
  seatSnapshotFilename,
  snapshotSeat,
  SeatSnapshotError,
  type SeatSnapshotSink,
} from '../seat-snapshot.js';

let dir: string;
let seats: SeatStore;
let saved: Array<Parameters<SeatSnapshotSink>[0]>;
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
    requestId: '22222222-2222-4222-8222-222222222222',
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
    byKind: { approval: 1, question: 0, inbox: 1, resume: 0, disk: 0, merge_ready: 0 },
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
  const handover = (expectedTerm: number, requestId: string) =>
    handoverSeat({
      seats,
      seatId: 'cos',
      sink,
      newChatId: 'term-2',
      expectedTerm,
      reason: 'rotate',
      requestId,
    });
  expect(() => handover(0, '13131313-1313-4313-8313-131313131313')).toThrow(SeatError);
  expect(saved).toHaveLength(0);
  const first = handover(1, '14141414-1414-4414-8414-141414141414');
  expect(first).toMatchObject({ replayed: false, term: { term: 2 }, snapshot: { revision: 1 } });
  const retry = handover(1, '14141414-1414-4414-8414-141414141414');
  expect(retry).toEqual({ ...first, replayed: true });
  expect(saved).toHaveLength(1);
});

it('reports a failed save and keeps the old term as holder during handover', () => {
  let error: unknown;
  try {
    handoverSeat({
      seats,
      seatId: 'cos',
      sink: failing,
      newChatId: 'term-2',
      expectedTerm: 1,
      reason: '75% context',
      requestId: '33333333-3333-4333-8333-333333333333',
    });
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(SeatSnapshotError);
  expect((error as SeatSnapshotError).toJSON()).toEqual({
    status: 'failed',
    code: 'seat_snapshot_failed',
    seat: 'cos',
    stage: 'save',
    message: 'The ledger snapshot was not saved to Telos',
  });
  expect(seats.seat('cos').currentTerm).toMatchObject({ term: 1, chatId: 'term-1' });
});

it('records the snapshot receipt and ledger revisions on the ending term', () => {
  const result = handoverSeat({
    seats,
    seatId: 'cos',
    sink,
    newChatId: 'term-2',
    expectedTerm: 1,
    reason: '75% context',
    requestId: '44444444-4444-4444-8444-444444444444',
  });
  expect(result.term).toMatchObject({ term: 2, chatId: 'term-2', reason: '75% context' });
  expect(seats.terms('cos')[0]).toMatchObject({
    term: 1,
    ledgerRevisions: { merge_queue: 1 },
    snapshot: { artifactId: 'a'.repeat(32), revision: 1, itemId: '9023449ff7a06d01' },
  });
  // The snapshot is attributed to the outgoing term.
  expect(saved[0].sessionId).toBe('term-1');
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
    handoverSeat({
      seats,
      seatId: 'cos',
      sink: racing,
      newChatId: 'term-2',
      expectedTerm: 1,
      reason: 'stuck',
      requestId: '66666666-6666-4666-8666-666666666666',
    }),
  ).toThrow(SeatError);
  expect(seats.seat('cos').currentTerm?.term).toBe(1);
});
