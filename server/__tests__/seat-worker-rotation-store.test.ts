import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SeatError, SeatStore } from '../seat-store.js';

// Worker rotation storage (docs/features/worker-rotation.md, slice S2): term
// and worker rotations share seat_rotations but never block or answer for each other.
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

const planTerm = (fromTerm = 1) =>
  store.planRotation({
    id: uuid(),
    seatId: 'cos',
    fromTerm,
    trigger: 'context',
    reason: 'context 66%',
    termRequestId: uuid(),
    plan: {},
  });
const planWorker = (chatId: string, generation = 1) =>
  store.planWorkerRotation({
    id: uuid(),
    seatId: 'cos',
    chatId,
    generation,
    trigger: 'context',
    reason: 'context 70%',
    requestId: uuid(),
    plan: {},
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-rotation-'));
  path = join(dir, 'seats.db');
  store = new SeatStore(path, () => ++clock);
  store.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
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
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('worker rotations in the seat store', () => {
  it('keeps a term rotation and worker rotations open at once without either answering for the other', () => {
    // Generation 1 equals the term number: it must not collide with the term's (seat, from_term).
    const worker = planWorker('w1', 1);
    const term = planTerm(1);
    const other = planWorker('w2', 1);
    expect([worker.created, term.created, other.created]).toEqual([true, true, true]);
    expect(term.rotation).toMatchObject({ subject: 'term', subjectChatId: null });
    expect(worker.rotation).toMatchObject({
      subject: 'worker',
      subjectChatId: 'w1',
      fromChatId: 'w1',
      fromTerm: 1,
    });
    expect(store.openRotation('cos')?.id).toBe(term.rotation.id);
    expect(store.latestRotation('cos')?.id).toBe(term.rotation.id);
    expect(store.openRotations().map((r) => r.id)).toEqual([term.rotation.id]);
    expect(store.openWorkerRotation('w1')?.id).toBe(worker.rotation.id);
    expect(
      store
        .openWorkerRotations('cos')
        .map((r) => r.subjectChatId)
        .sort(),
    ).toEqual(['w1', 'w2']);
  });

  it('lets a term plan while a worker rotation is open (the open worker row is not reused for the term)', () => {
    planWorker('w1');
    const term = planTerm(1);
    expect(term.created).toBe(true);
    expect(term.rotation.subject).toBe('term');
  });

  it('reuses the open rotation of a worker and gives a predecessor at most one successor', () => {
    const first = planWorker('w1');
    expect(planWorker('w1')).toMatchObject({ created: false, rotation: { id: first.rotation.id } });
    store.updateRotation(first.rotation.id, 'planned', { state: 'completed' });
    expect(refusal(() => planWorker('w1'))).toMatchObject({
      code: 'worker_rotation_conflict',
      chatId: 'w1',
      rotationId: first.rotation.id,
    });
    expect(store.latestWorkerRotation('w1')?.id).toBe(first.rotation.id);
  });

  it('allows a new rotation of a worker once the earlier one was superseded', () => {
    const first = planWorker('w1');
    store.updateRotation(first.rotation.id, 'planned', { state: 'superseded' });
    expect(planWorker('w1').created).toBe(true);
  });

  it('refuses to plan a rotation for a chat that is not a worker of the seat', () => {
    expect(refusal(() => planWorker('term-1'))).toMatchObject({
      code: 'seat_membership_missing',
      chatId: 'term-1',
    });
    expect(refusal(() => planWorker('stranger'))).toMatchObject({
      code: 'seat_membership_missing',
    });
  });

  it('lists only term receipts in the term history', () => {
    const worker = planWorker('w1');
    store.updateRotation(worker.rotation.id, 'planned', {
      state: 'completed',
      receipt: { handoverId: 'h-w' } as never,
    });
    expect(store.rotationReceipts('cos')).toEqual([]);
    expect(store.workerRotationReceipts('cos').map((r) => r.handoverId)).toEqual(['h-w']);
  });

  it('migrates a store with the seat-wide rotation indexes', () => {
    store.close();
    const db = new Database(path);
    // The slice 4 schema: seat-wide indexes, as databases before this change have them.
    db.exec(`
      DROP INDEX IF EXISTS seat_rotations_term_open;
      DROP INDEX IF EXISTS seat_rotations_term_from;
      CREATE UNIQUE INDEX seat_rotations_open ON seat_rotations(seat_id) WHERE state NOT IN ('completed','superseded');
      CREATE UNIQUE INDEX seat_rotations_from ON seat_rotations(seat_id, from_term) WHERE state <> 'superseded';
    `);
    db.close();
    store = new SeatStore(path, () => ++clock);
    const names = (
      new Database(path, { readonly: true })
        // Named indexes only (not SQLite's own primary-key index).
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='seat_rotations' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as { name: string }[]
    )
      .map((row) => row.name)
      .sort();
    expect(names).toEqual([
      'seat_rotations_term_from',
      'seat_rotations_term_open',
      'seat_worker_rotations_from',
      'seat_worker_rotations_open',
    ]);
    planWorker('w1', 1);
    expect(planTerm(1).created).toBe(true);
  });
});
