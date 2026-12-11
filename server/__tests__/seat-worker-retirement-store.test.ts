import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SEAT_WORKER_RETIREMENT_POLICY,
  SeatUpdateInput,
  SeatWorkerRetirementPolicy,
} from '@mitzo/protocol';
import Database from 'better-sqlite3';
import { PR_WATCH_AUTHOR, ROTATION_AUTHOR, SeatError, SeatStore } from '../seat-store.js';
import { assertSeatTermWritable, installSeatTermGuard, routeSeatSend } from '../seat-term-guard.js';
import { sessionSeatRetired } from '../seat-retired-chats.js';

// Worker retirement (term 8 of the Mitzo seat, relaying Dimitri's 10 Dec 2026
// ask to clear superseded workers from the list): lineage records, the
// host-only `rotation` author, and the former-worker role.
let dir: string;
let path: string;
let store: SeatStore;
let clock = 1_000;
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
const queueRow = (number: number, ownerChatId: string, extra: Record<string, unknown> = {}) =>
  store.append({
    seatId: 'cos',
    ledger: 'merge_queue',
    chatId: PR_WATCH_AUTHOR,
    system: PR_WATCH_AUTHOR,
    expectedRevision: store.ledger('cos', 'merge_queue').revision,
    requestId: uuid(),
    source: 'PR Watch: waiting',
    entries: [
      {
        key: `dimakis/mitzo#${number}`,
        data: {
          pr: { repo: 'dimakis/mitzo', number },
          gate: 'waiting',
          gateReady: false,
          ownerChatId,
          ...extra,
        },
      },
    ],
  });
const queue = () =>
  Object.fromEntries(store.ledger('cos', 'merge_queue').entries.map((row) => [row.key, row.data]));
const workers = () => store.ledger('cos', 'workers').entries.map((row) => row.key);
const retire = (chatId: string, requestId = uuid()) =>
  store.retireWorker({ seatId: 'cos', chatId, reason: 'idle', requestId });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-retirement-'));
  path = join(dir, 'seats.db');
  store = new SeatStore(path, () => ++clock);
  store.createSeat({ id: 'cos', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
  store.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: uuid(),
  });
  for (const chatId of ['w1', 'w2'])
    store.registerWorker({ seatId: 'cos', chatId, role: 'implementer', requestId: uuid() });
});
afterEach(() => {
  installSeatTermGuard(undefined);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('worker retirement policy', () => {
  it('is auto after 2 h by default, settable from 30 min to 7 days, and off', () => {
    expect(DEFAULT_SEAT_WORKER_RETIREMENT_POLICY).toEqual({ mode: 'auto', idleMinutes: 120 });
    expect(store.seat('cos').workerRetirement).toEqual({ mode: 'auto', idleMinutes: 120 });
    for (const idleMinutes of [30, 120, 7 * 24 * 60])
      expect(SeatWorkerRetirementPolicy.safeParse({ mode: 'auto', idleMinutes }).success).toBe(
        true,
      );
    for (const idleMinutes of [29, 7 * 24 * 60 + 1, 60.5])
      expect(SeatWorkerRetirementPolicy.safeParse({ mode: 'auto', idleMinutes }).success).toBe(
        false,
      );
    expect(
      SeatUpdateInput.safeParse({ workerRetirement: { mode: 'off', idleMinutes: 120 } }).success,
    ).toBe(true);
  });

  it('round-trips a PATCH, keeps it across unrelated edits, and stores the default as null', () => {
    store.updateSeat('cos', { workerRetirement: { mode: 'off', idleMinutes: 240 } });
    store.updateSeat('cos', { title: 'Mitzo seat' });
    expect(store.seat('cos').workerRetirement).toEqual({ mode: 'off', idleMinutes: 240 });
    store.updateSeat('cos', { workerRetirement: { mode: 'auto', idleMinutes: 120 } });
    expect(store.seat('cos').workerRetirement).toEqual(DEFAULT_SEAT_WORKER_RETIREMENT_POLICY);
    expect(
      refusal(() =>
        store.updateSeat('cos', { workerRetirement: { mode: 'auto', idleMinutes: 5 } } as never),
      ),
    ).toMatchObject({
      code: 'seat_invalid',
      field: 'workerRetirement',
    });
  });
});

describe('retireWorker', () => {
  it('closes the row as the rotation author and records an idle lineage entry', () => {
    const receipt = retire('w1');
    expect(receipt).toMatchObject({
      status: 'retired',
      retirement: {
        seat: 'cos',
        chatId: 'w1',
        successorChatId: null,
        reason: 'idle',
        rotationId: null,
      },
    });
    expect(workers()).toEqual(['w2']);
    const write = store.history('cos', 'workers').writes.at(-1)!;
    expect(write).toMatchObject({
      updatedBy: ROTATION_AUTHOR,
      entries: [{ key: 'w1', op: 'close' }],
    });
    expect(store.retiredWorker('w1')).toMatchObject({ chatId: 'w1', reason: 'idle' });
    expect(store.chatRole('w1')).toMatchObject({
      seat: 'cos',
      role: 'former_worker',
      currentChatId: 'term-1',
      retirement: { successorChatId: null, reason: 'idle' },
    });
  });

  it('replays an exact retry and refuses a second retirement under a new request', () => {
    const requestId = uuid();
    const first = retire('w1', requestId);
    expect(retire('w1', requestId)).toMatchObject({
      status: 'replayed',
      retirement: first.retirement,
    });
    expect(refusal(() => retire('w1'))).toMatchObject({
      code: 'seat_membership_missing',
      chatId: 'w1',
    });
  });

  it('refuses while the worker owns an open merge-queue row, and hands merged rows to the term', () => {
    queueRow(1601, 'w1', { note: 'land after #1600' });
    expect(refusal(() => retire('w1'))).toMatchObject({
      code: 'worker_retire_conflict',
      chatId: 'w1',
      prs: ['dimakis/mitzo#1601'],
    });
    expect(workers()).toContain('w1');
    // Merged, awaiting deploy: the row keeps its hand fields under the term.
    queueRow(1601, 'w1', {
      gate: 'merged',
      mergedAt: 5,
      note: 'land after #1600',
      deploy: 'Deploy 9',
    });
    expect(retire('w1')).toMatchObject({ status: 'retired', handedToTerm: ['dimakis/mitzo#1601'] });
    expect(queue()['dimakis/mitzo#1601']).toMatchObject({
      ownerChatId: 'term-1',
      gate: 'merged',
      note: 'land after #1600',
      deploy: 'Deploy 9',
    });
  });

  it('refuses a worker with an open rotation, a term, and a chat that is no worker', () => {
    store.planWorkerRotation({
      id: uuid(),
      seatId: 'cos',
      chatId: 'w1',
      generation: 1,
      trigger: 'context',
      reason: 'context 70%',
      requestId: uuid(),
      plan: {},
    });
    expect(refusal(() => retire('w1'))).toMatchObject({
      code: 'worker_retire_conflict',
      chatId: 'w1',
    });
    expect(refusal(() => retire('term-1'))).toMatchObject({ code: 'seat_membership_missing' });
    expect(refusal(() => retire('stranger'))).toMatchObject({ code: 'seat_membership_missing' });
  });

  it('a re-registered chat is a worker again, not retired, and keeps its history', () => {
    retire('w1');
    store.registerWorker({ seatId: 'cos', chatId: 'w1', role: 'implementer', requestId: uuid() });
    expect(store.retiredWorker('w1')).toBeNull();
    expect(store.chatRole('w1')).toBeNull();
    expect(retire('w1').status).toBe('retired');
  });

  it('never overwrites a rotation record when a rotated chat, registered again, retires idle', () => {
    retire('w1');
    // Successions are written by the rotation commit (a later slice); seed one here.
    const db = new Database(path);
    db.prepare(
      "UPDATE seat_worker_lineage SET to_chat_id='w9', rotation_id='rot-1', reason='rotation' WHERE from_chat_id='w1'",
    ).run();
    db.close();
    store.registerWorker({ seatId: 'cos', chatId: 'w1', role: 'implementer', requestId: uuid() });
    expect(retire('w1').status).toBe('retired');
    expect(store.workerLineage('w1')).toMatchObject({
      successorChatId: 'w9',
      rotationId: 'rot-1',
      reason: 'rotation',
    });
    expect(store.workerSuccessor('w1')).toBe('w9');
    expect(store.chatRole('w1')).toMatchObject({
      role: 'former_worker',
      retirement: { successorChatId: 'w9' },
    });
  });

  it('a rotated worker can no longer append its row, with a reason that names its rotation', () => {
    retire('w1');
    // Successions are written by the rotation commit (a later slice); seed one here.
    const db = new Database(path);
    db.prepare(
      "UPDATE seat_worker_lineage SET to_chat_id='w9', reason='rotation' WHERE from_chat_id='w1'",
    ).run();
    db.close();
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'workers',
          chatId: 'w1',
          expectedRevision: store.ledger('cos', 'workers').revision,
          requestId: uuid(),
          source: 'late report',
          entries: [{ key: 'w1', data: { chatId: 'w1', role: 'implementer', state: 'busy' } }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized', role: 'former_worker' });
  });
});

describe('the rotation author', () => {
  it('hands a merge-queue row to a live member, keeping every hand field', () => {
    queueRow(1627, 'w1', { order: 3, note: 'flake fix', nextStep: { who: 'w1', what: 'rerun' } });
    store.handOverWorkerPrs({
      seatId: 'cos',
      fromChatId: 'w1',
      rows: [{ key: 'dimakis/mitzo#1627', toChatId: 'w2' }],
      requestId: uuid(),
      source: 'Worker w1 offline; w2 watches the PR',
    });
    expect(queue()['dimakis/mitzo#1627']).toMatchObject({
      ownerChatId: 'w2',
      order: 3,
      note: 'flake fix',
      nextStep: { who: 'w1', what: 'rerun' },
    });
    expect(store.history('cos', 'merge_queue').writes.at(-1)?.updatedBy).toBe(ROTATION_AUTHOR);
  });

  it('refuses a hand-over of a row the worker does not own, or to a chat outside the seat', () => {
    queueRow(1628, 'w2');
    expect(
      refusal(() =>
        store.handOverWorkerPrs({
          seatId: 'cos',
          fromChatId: 'w1',
          rows: [{ key: 'dimakis/mitzo#1628', toChatId: 'term-1' }],
          requestId: uuid(),
          source: 'test',
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
    queueRow(1629, 'w1');
    expect(
      refusal(() =>
        store.handOverWorkerPrs({
          seatId: 'cos',
          fromChatId: 'w1',
          rows: [{ key: 'dimakis/mitzo#1629', toChatId: 'stranger' }],
          requestId: uuid(),
          source: 'test',
        }),
      ),
    ).toMatchObject({ code: 'seat_membership_missing', chatId: 'stranger' });
  });

  it('cannot be claimed by an ordinary writer, and writes nothing but closes and owner changes', () => {
    const base = {
      seatId: 'cos',
      expectedRevision: store.ledger('cos', 'workers').revision,
      requestId: uuid(),
      source: 'forged',
    };
    // A chat naming itself `rotation` is no member: refused like any stranger.
    expect(
      refusal(() =>
        store.append({
          ...base,
          ledger: 'workers',
          chatId: ROTATION_AUTHOR,
          entries: [{ key: 'w1', op: 'close' }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
    expect(
      refusal(() =>
        store.append({
          ...base,
          ledger: 'decisions',
          chatId: ROTATION_AUTHOR,
          system: ROTATION_AUTHOR,
          entries: [{ key: 'd', op: 'close' }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
    queueRow(1630, 'w1', { note: 'keep' });
    expect(
      refusal(() =>
        store.append({
          ...base,
          expectedRevision: store.ledger('cos', 'merge_queue').revision,
          ledger: 'merge_queue',
          chatId: ROTATION_AUTHOR,
          system: ROTATION_AUTHOR,
          entries: [
            {
              key: 'dimakis/mitzo#1630',
              data: {
                pr: { repo: 'dimakis/mitzo', number: 1630 },
                gate: 'ready',
                ownerChatId: 'w2',
              },
            },
          ],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
  });
});

describe('lineage', () => {
  it('lists no predecessors and no successor for a worker that never rotated', () => {
    expect(store.workerPredecessors('w1')).toEqual([]);
    expect(store.workerSuccessor('w1')).toBeNull();
    retire('w1');
    expect(store.workerSuccessor('w1')).toBeNull();
  });

  it('walks predecessors nearest first and stops at a cycle', () => {
    // Successions are written by the rotation commit (a later slice); seed them here.
    const db = new Database(path);
    const insert = db.prepare(
      "INSERT INTO seat_worker_lineage (seat_id, from_chat_id, to_chat_id, reason, at) VALUES ('cos', ?, ?, 'rotation', ?)",
    );
    insert.run('a', 'b', 1);
    insert.run('b', 'c', 2);
    insert.run('c', 'a', 3);
    db.close();
    expect(store.workerPredecessors('c')).toEqual(['b', 'a']);
    expect(store.workerSuccessor('a')).toBe('b');
  });
});

describe('the chat list flag', () => {
  it('marks former terms and retired workers, not current members or a reused idle chat', () => {
    expect(sessionSeatRetired(store, 'w1', null)).toBeUndefined();
    expect(sessionSeatRetired(store, 'term-1', null)).toBeUndefined();
    const { retirement } = retire('w1');
    expect(sessionSeatRetired(store, 'w1', retirement.at - 1)).toEqual({
      seat: 'cos',
      seatTitle: 'Mitzo',
      role: 'former_worker',
      successorChatId: null,
      at: retirement.at,
    });
    expect(sessionSeatRetired(store, 'w1', retirement.at + 1)).toBeUndefined();
    store.startTerm({
      seatId: 'cos',
      chatId: 'term-2',
      reason: 'rotated',
      expectedTerm: 1,
      requestId: uuid(),
    });
    expect(sessionSeatRetired(store, 'term-1', null)).toMatchObject({
      role: 'former_term',
      successorChatId: 'term-2',
    });
    expect(sessionSeatRetired(store, 'stranger', null)).toBeUndefined();
  });
});

describe('retired workers are not live seat chats', () => {
  beforeEach(() => installSeatTermGuard(store));

  const report = (chatId: string, data: Record<string, unknown>) =>
    store.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId,
      expectedRevision: store.ledger('cos', 'workers').revision,
      requestId: uuid(),
      source: 'worker report',
      entries: [{ key: chatId, data: { chatId, role: 'implementer', state: 'idle', ...data } }],
    });
  const row = (chatId: string) =>
    store.ledger('cos', 'workers').entries.find((entry) => entry.key === chatId);

  it('a resume after activity reopens the row as it was, and lineage notes it', () => {
    report('w1', { task: 'Design mockups', owns: ['mockups'], lastReport: 'Shared v3' });
    const { retirement } = retire('w1');
    expect(store.idleRetiredWorkers('cos').map((entry) => entry.chatId)).toEqual(['w1']);
    expect(store.resumeRetiredWorker({ chatId: 'w1', by: 'activity' })).toMatchObject({
      chatId: 'w1',
    });
    expect(row('w1')?.data).toMatchObject({
      chatId: 'w1',
      task: 'Design mockups',
      owns: ['mockups'],
      lastReport: 'Shared v3',
      reportsTo: 'term-1',
    });
    expect(row('w1')?.updatedBy).toBe(ROTATION_AUTHOR);
    expect(store.retiredWorker('w1')).toBeNull();
    expect(store.idleRetiredWorkers('cos')).toEqual([]);
    expect(store.chatRole('w1')).toBeNull();
    expect(store.workerLineage('w1')).toMatchObject({
      reason: 'idle',
      at: retirement.at,
      resumedBy: 'activity',
    });
    // Resumed: an ordinary worker that can report again, and retire again later.
    expect(report('w1', { lastReport: 'Back on it' }).status).toBe('appended');
    expect(retire('w1').status).toBe('retired');
    expect(store.workerLineage('w1')?.resumedAt).toBeNull();
  });

  it("an idle-retired worker's own report brings it back in one write; other writes are refused", () => {
    retire('w1');
    const revision = store.ledger('cos', 'workers').revision;
    expect(report('w1', { lastReport: 'Back on it' })).toMatchObject({
      status: 'appended',
      revision: revision + 1,
    });
    expect(row('w1')?.updatedBy).toBe('w1');
    expect(store.workerLineage('w1')?.resumedBy).toBe('report');
    expect(store.retiredWorker('w1')).toBeNull();
    retire('w1');
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'incidents',
          chatId: 'w1',
          expectedRevision: store.ledger('cos', 'incidents').revision,
          requestId: uuid(),
          source: 'x',
          entries: [{ key: 'i', data: { incident: 'x', status: 'open' } }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized', role: 'former_worker' });
  });

  it('a message to an idle-retired worker is delivered unchanged and changes nothing by itself', () => {
    retire('w1');
    expect(() => assertSeatTermWritable('w1')).not.toThrow();
    const send = { operation: 'send', recipientConversationId: 'w1', text: 'hi' };
    expect(routeSeatSend(send)).toEqual(send);
    expect(store.routeRecipient('w1')).toBeNull();
    // Refused or not, the send alone reopens nothing: only use does.
    expect(row('w1')).toBeUndefined();
    expect(store.workerLineage('w1')?.resumedAt).toBeNull();
  });

  it('a resume is a no-op for members, strangers and rotated predecessors', () => {
    expect(store.resumeRetiredWorker({ chatId: 'w1', by: 'activity' })).toBeNull();
    expect(store.resumeRetiredWorker({ chatId: 'stranger', by: 'activity' })).toBeNull();
    retire('w2');
    const db = new Database(path);
    db.prepare(
      "UPDATE seat_worker_lineage SET to_chat_id='w9', reason='rotation' WHERE from_chat_id='w2'",
    ).run();
    db.close();
    expect(store.resumeRetiredWorker({ chatId: 'w2', by: 'activity' })).toBeNull();
    expect(row('w2')).toBeUndefined();
  });

  it('a rotated worker is read-only and names its successor', () => {
    retire('w1');
    const db = new Database(path);
    db.prepare(
      "UPDATE seat_worker_lineage SET to_chat_id='w9', reason='rotation' WHERE from_chat_id='w1'",
    ).run();
    db.close();
    expect(() => assertSeatTermWritable('w1')).toThrow(
      'This chat was a Mitzo worker and was rotated. Continue in its successor: /chat/w9',
    );
  });
});
