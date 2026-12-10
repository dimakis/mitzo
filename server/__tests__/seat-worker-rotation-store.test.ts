import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SEAT_WORKER_ROTATION_POLICY,
  SEAT_WORKER_ROTATION_CONTEXT_PERCENT,
  SeatRotationPolicy,
  SeatUpdateInput,
  SeatWorkerRotationPolicy,
} from '@mitzo/protocol';
import { SeatError, SeatStore } from '../seat-store.js';
import { seatInvalidBody } from '../seat-routes.js';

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

  it('refuses to plan a worker rotation on an archived seat (read-only history)', () => {
    store.archiveSeat('cos');
    expect(refusal(() => planWorker('w1'))).toMatchObject({ code: 'seat_archived' });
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

  it('upgrades a slice 4 store: no subject columns, seat-wide indexes, an open term rotation', () => {
    const open = planTerm(1).rotation;
    store.close();
    const db = new Database(path);
    // Rebuild the slice 4 schema: the columns did not exist and the indexes were seat-wide.
    db.exec(`
      DROP INDEX seat_rotations_term_open;
      DROP INDEX seat_rotations_term_from;
      DROP INDEX seat_worker_rotations_open;
      DROP INDEX seat_worker_rotations_from;
      ALTER TABLE seat_rotations DROP COLUMN subject_chat_id;
      ALTER TABLE seat_rotations DROP COLUMN subject;
      CREATE UNIQUE INDEX seat_rotations_open ON seat_rotations(seat_id) WHERE state NOT IN ('completed','superseded');
      CREATE UNIQUE INDEX seat_rotations_from ON seat_rotations(seat_id, from_term) WHERE state <> 'superseded';
    `);
    db.close();
    store = new SeatStore(path, () => ++clock);
    // The existing row reads as a term rotation and still blocks a second term plan.
    expect(store.rotation(open.id)).toMatchObject({ subject: 'term', subjectChatId: null });
    expect(planTerm(1)).toMatchObject({ created: false, rotation: { id: open.id } });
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
    // A worker rotation can open beside the existing term rotation.
    expect(planWorker('w1', 1).created).toBe(true);
  });
});

// Decision 9 (Dimitri, 9 Dec): the operator sets the worker threshold, any
// whole percentage; default 65; bounds 50–90 (proposed by the CoS).
describe('worker rotation policy', () => {
  it('accepts whole percentages from 50 to 90 in auto, manual or off, and nothing else', () => {
    for (const contextPercent of [50, 60, 65, 70, 85, 90])
      expect(SeatWorkerRotationPolicy.safeParse({ mode: 'auto', contextPercent }).success).toBe(
        true,
      );
    for (const mode of ['manual', 'off'])
      expect(SeatWorkerRotationPolicy.safeParse({ mode, contextPercent: 65 }).success).toBe(true);
    for (const contextPercent of [49, 91, 65.5, '65', null])
      expect(SeatWorkerRotationPolicy.safeParse({ mode: 'auto', contextPercent }).success).toBe(
        false,
      );
    expect(
      SeatWorkerRotationPolicy.safeParse({ mode: 'sometimes', contextPercent: 65 }).success,
    ).toBe(false);
    // Term rotation cannot be switched off.
    expect(SeatRotationPolicy.safeParse({ mode: 'off', contextPercent: 65 }).success).toBe(false);
    expect(DEFAULT_SEAT_WORKER_ROTATION_POLICY).toEqual({ mode: 'auto', contextPercent: 65 });
    // Its own constant: a change to the term default never moves worker policies.
    expect(DEFAULT_SEAT_WORKER_ROTATION_POLICY.contextPercent).toBe(
      SEAT_WORKER_ROTATION_CONTEXT_PERCENT,
    );
  });

  it('gives an HTTP client the field and bounds of an invalid worker policy', () => {
    const update = SeatUpdateInput.safeParse({
      workerRotation: { mode: 'auto', contextPercent: 95 },
    });
    expect(update.success).toBe(false);
    expect(seatInvalidBody(update.error!)).toMatchObject({
      status: 'refused',
      code: 'seat_invalid',
      field: 'workerRotation',
      min: 50,
      max: 90,
      message: expect.stringContaining('workerRotation.contextPercent'),
    });
    // Other fields carry only their name.
    const title = SeatUpdateInput.safeParse({ title: '' });
    expect(seatInvalidBody(title.error!)).toMatchObject({ field: 'title' });
    expect(seatInvalidBody(title.error!)).not.toHaveProperty('min');
  });

  it('follows the default until the operator chooses, and keeps a choice across unrelated edits', () => {
    expect(store.seat('cos').workerRotation).toEqual(DEFAULT_SEAT_WORKER_ROTATION_POLICY);
    const chosen = store.updateSeat('cos', {
      workerRotation: { mode: 'auto', contextPercent: 85 },
    });
    expect(chosen.workerRotation).toEqual({ mode: 'auto', contextPercent: 85 });
    expect(store.updateSeat('cos', { title: 'Renamed' }).workerRotation).toEqual({
      mode: 'auto',
      contextPercent: 85,
    });
    // Choosing the default itself goes back to following it.
    store.updateSeat('cos', { workerRotation: DEFAULT_SEAT_WORKER_ROTATION_POLICY });
    expect(store.seat('cos').workerRotation).toEqual(DEFAULT_SEAT_WORKER_ROTATION_POLICY);
    const created = store.createSeat({
      title: 'Workers off',
      workerRotation: { mode: 'off', contextPercent: 70 },
    });
    expect(created.workerRotation).toEqual({ mode: 'off', contextPercent: 70 });
  });

  it('refuses an out-of-range or fractional threshold, naming the bounds', () => {
    for (const contextPercent of [49, 91, 65.5])
      expect(
        refusal(() =>
          store.updateSeat('cos', { workerRotation: { mode: 'auto', contextPercent } } as never),
        ),
      ).toMatchObject({
        code: 'seat_invalid',
        field: 'workerRotation',
        min: 50,
        max: 90,
        message: expect.stringContaining('from 50 to 90'),
      });
    expect(store.seat('cos').workerRotation).toEqual(DEFAULT_SEAT_WORKER_ROTATION_POLICY);
  });
});

// What 9 Dec's compactions lost: pushed work, the landing's one update-branch
// and one rerun per head, and findings not yet reported.
describe('Workers row handover fields', () => {
  const report = (data: Record<string, unknown>) =>
    store.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'w1',
      expectedRevision: store.ledger('cos', 'workers').revision,
      requestId: uuid(),
      source: 'flush',
      entries: [{ key: 'w1', data: { chatId: 'w1', role: 'implementer', state: 'busy', ...data } }],
    });

  it('accepts branches, landing and open findings on a worker’s own row', () => {
    report({
      branches: [
        {
          repo: 'dimakis/mitzo',
          branch: 'fix/merge-queue-hand-takeover',
          head: '2569a424b99c',
          handoverBranch: 'handover/h-1a2b3c4d/fix/merge-queue-hand-takeover',
          handoverHead: '5a0f3b565516',
        },
      ],
      landing: {
        pr: 'dimakis/mitzo#1616',
        calledAt: '2026-12-10T00:26:00Z',
        updateBranchHead: '5a0f3b5655164d76e8260e69f1bce7e0b35afce2',
        rerunsUsed: [{ head: '5a0f3b56', job: 'Telos joined acceptance (macOS 1/3)' }],
      },
      openFindings: ['non-git browser contract failed on main at c4f01ea6 too'],
    });
    expect(
      store.ledger('cos', 'workers').entries.find((row) => row.key === 'w1')?.data,
    ).toMatchObject({
      landing: { pr: 'dimakis/mitzo#1616', rerunsUsed: [{ head: '5a0f3b56' }] },
      openFindings: ['non-git browser contract failed on main at c4f01ea6 too'],
    });
  });

  it('refuses malformed handover fields with the failing path', () => {
    for (const bad of [
      { branches: [{ repo: 'dimakis/mitzo', branch: 'x', head: 'not-a-sha' }] },
      { landing: { pr: '#1616', calledAt: '2026-12-10T00:26:00Z' } },
      { landing: { pr: 'dimakis/mitzo#1616', calledAt: 'yesterday' } },
      { openFindings: Array.from({ length: 11 }, (_, i) => `finding ${i}`) },
      { openFindings: ['x'.repeat(241)] },
    ])
      expect(refusal(() => report(bad))).toMatchObject({ code: 'ledger_entry_invalid' });
  });
});
