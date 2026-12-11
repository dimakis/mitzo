import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PR_WATCH_AUTHOR, ROTATION_AUTHOR, SeatError, SeatStore } from '../seat-store.js';

// Worker rotation S3b, the commit (docs/features/worker-rotation.md, "Commit:
// SeatStore.succeedWorker"): one transaction makes the prepared chat the
// worker, retires the predecessor with lineage and re-owns its Merge queue rows.
let dir: string;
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
const write = (chatId: string, data: Record<string, unknown>, author = chatId) =>
  store.append({
    seatId: 'cos',
    ledger: 'workers',
    chatId: author,
    expectedRevision: store.ledger('cos', 'workers').revision,
    requestId: uuid(),
    source: 'report',
    entries: [{ key: chatId, data: { chatId, role: 'implementer', state: 'busy', ...data } }],
  });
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
const row = (chatId: string) =>
  store.ledger('cos', 'workers').entries.find((entry) => entry.key === chatId);
/** A rotation of w1 advanced to `launching`, as the service leaves it. */
const launching = (chatId = 'w1') => {
  const { rotation } = store.planWorkerRotation({
    id: uuid(),
    seatId: 'cos',
    chatId,
    generation: 1,
    trigger: 'context',
    reason: 'context 70%',
    requestId: uuid(),
    plan: {},
  });
  store.updateRotation(rotation.id, 'flushing', { state: 'planned' });
  return store.updateRotation(rotation.id, 'planned', { state: 'launching' });
};
const succeed = (rotationId: string, successor = 'w1-next') =>
  store.succeedWorker({ rotationId, successorChatId: successor });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-succession-'));
  store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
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
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('succeedWorker', () => {
  it('makes the successor the worker with the row as of commit, and retires the predecessor', () => {
    write('w1', {
      role: 'Land #1518',
      owns: ['dimakis/mitzo#1518'],
      task: 'Land it',
      telosItemId: 'abc123def4567890',
      prs: ['dimakis/mitzo#1518'],
      nextStep: { who: 'af23e8e5', what: 'call the landing turn' },
      branches: [{ repo: 'dimakis/mitzo', branch: 'fix/x', head: 'a1b2c3d4e5f6' }],
      landing: {
        pr: 'dimakis/mitzo#1518',
        calledAt: '2026-12-10T10:00:00Z',
        updateBranchHead: 'a1b2c3d4e5f6',
        rerunsUsed: [{ head: 'a1b2c3d4e5f6', job: 'unit (2)' }],
      },
      openFindings: ['flaky materializer test'],
      lastReport: 'flushed',
      reportsTo: 'term-0',
    });
    const rotation = launching();
    // The term annotates the row during the hold: copied as of commit.
    write(
      'w1',
      { ...row('w1')!.data, nextStep: { who: 'term', what: 'land after #1640' } },
      'term-1',
    );
    // The CoS rotates meanwhile: the successor reports to the term at commit.
    store.startTerm({
      seatId: 'cos',
      chatId: 'term-2',
      reason: 'rotated',
      expectedTerm: 1,
      requestId: uuid(),
    });
    const receipt = succeed(rotation.id);
    expect(receipt.status).toBe('committed');
    expect(row('w1')).toBeUndefined();
    expect(row('w1-next')).toMatchObject({
      updatedBy: ROTATION_AUTHOR,
      data: {
        chatId: 'w1-next',
        role: 'Land #1518',
        owns: ['dimakis/mitzo#1518'],
        task: 'Land it',
        telosItemId: 'abc123def4567890',
        prs: ['dimakis/mitzo#1518'],
        nextStep: { who: 'term', what: 'land after #1640' },
        branches: [{ repo: 'dimakis/mitzo', branch: 'fix/x', head: 'a1b2c3d4e5f6' }],
        landing: { updateBranchHead: 'a1b2c3d4e5f6', rerunsUsed: [{ job: 'unit (2)' }] },
        openFindings: ['flaky materializer test'],
        state: 'busy',
        reportsTo: 'term-2',
        lastReport: `Successor of w1 (handover ${rotation.handoverId})`,
      },
    });
    expect(store.rotation(rotation.id)).toMatchObject({
      state: 'worker_committed',
      newChatId: 'w1-next',
    });
    expect(store.workerSuccessor('w1')).toBe('w1-next');
    expect(store.workerPredecessors('w1-next')).toEqual(['w1']);
    expect(store.chatRole('w1')).toMatchObject({
      role: 'former_worker',
      retirement: { successorChatId: 'w1-next', reason: 'rotation', rotationId: rotation.id },
    });
    // The successor's generation starts at the commit.
    expect(store.workerGeneration('cos', 'w1-next').generation).toBe(2);
  });

  it('re-owns the predecessor merge-queue rows in the same commit (replays 9 Dec 13:03Z)', () => {
    queueRow(1594, 'w1', {
      order: 4,
      note: 'after #1591',
      deploy: 'Deploy 7',
      nextStep: { who: 'w1', what: 'rerun' },
    });
    queueRow(1598, 'w1');
    queueRow(1599, 'w2');
    const rotation = launching();
    succeed(rotation.id);
    const queue = Object.fromEntries(
      store.ledger('cos', 'merge_queue').entries.map((entry) => [entry.key, entry.data]),
    );
    expect(Object.keys(queue).sort()).toEqual([
      'dimakis/mitzo#1594',
      'dimakis/mitzo#1598',
      'dimakis/mitzo#1599',
    ]);
    expect(queue['dimakis/mitzo#1594']).toMatchObject({
      ownerChatId: 'w1-next',
      order: 4,
      note: 'after #1591',
      deploy: 'Deploy 7',
      nextStep: { who: 'w1', what: 'rerun' },
    });
    expect(queue['dimakis/mitzo#1598']?.ownerChatId).toBe('w1-next');
    expect(queue['dimakis/mitzo#1599']?.ownerChatId).toBe('w2');
  });

  it('replays an exact repeat (a resume calls onPrepared again) without writing', () => {
    const rotation = launching();
    succeed(rotation.id);
    const revision = store.ledger('cos', 'workers').revision;
    expect(succeed(rotation.id).status).toBe('replayed');
    expect(store.ledger('cos', 'workers').revision).toBe(revision);
    expect(refusal(() => succeed(rotation.id, 'other'))).toMatchObject({
      code: 'seat_rotation_conflict',
    });
  });

  it('refuses when the operator removed the worker, and writes nothing', () => {
    const rotation = launching();
    store.removeWorker({ seatId: 'cos', chatId: 'w1', requestId: uuid() });
    const before = store.ledgerRevisions('cos');
    expect(refusal(() => succeed(rotation.id))).toMatchObject({
      code: 'worker_rotation_conflict',
      chatId: 'w1',
    });
    expect(store.ledgerRevisions('cos')).toEqual(before);
    expect(store.workerSuccessor('w1')).toBeNull();
  });

  it('refuses a second successor of a predecessor, and a rotation that is not launching', () => {
    const rotation = launching();
    succeed(rotation.id);
    // Until it completes, the committed rotation is the predecessor's only one.
    expect(
      store.planWorkerRotation({
        id: uuid(),
        seatId: 'cos',
        chatId: 'w1',
        generation: 1,
        trigger: 'context',
        reason: 'x',
        requestId: uuid(),
        plan: {},
      }),
    ).toMatchObject({ created: false, rotation: { id: rotation.id } });
    // Completed: the predecessor is no worker any more, so nothing is planned.
    store.updateRotation(rotation.id, 'worker_committed', { state: 'completed' });
    expect(
      refusal(() =>
        store.planWorkerRotation({
          id: uuid(),
          seatId: 'cos',
          chatId: 'w1',
          generation: 1,
          trigger: 'context',
          reason: 'x',
          requestId: uuid(),
          plan: {},
        }),
      ),
    ).toMatchObject({ code: 'seat_membership_missing' });
    const planned = store.planWorkerRotation({
      id: uuid(),
      seatId: 'cos',
      chatId: 'w2',
      generation: 1,
      trigger: 'context',
      reason: 'x',
      requestId: uuid(),
      plan: {},
    });
    expect(refusal(() => succeed(planned.rotation.id, 'w2-next'))).toMatchObject({
      code: 'seat_rotation_conflict',
    });
  });

  it('refuses a successor that is already a member of a seat', () => {
    const rotation = launching();
    expect(refusal(() => succeed(rotation.id, 'w2'))).toMatchObject({
      code: 'worker_rotation_conflict',
      chatId: 'w1',
    });
    expect(row('w1')).toBeDefined();
  });

  it('keeps term and worker rotations apart: a generation equal to the term number', () => {
    const term = store.planRotation({
      id: uuid(),
      seatId: 'cos',
      fromTerm: 1,
      trigger: 'context',
      reason: 'x',
      termRequestId: uuid(),
      plan: {},
    });
    const rotation = launching();
    succeed(rotation.id);
    expect(store.openRotation('cos')?.id).toBe(term.rotation.id);
    expect(store.rotation(term.rotation.id).state).toBe('planned');
  });
});

describe("the successor's generation", () => {
  it('starts at the commit; later writes to the rotation do not move it', () => {
    const rotation = launching();
    succeed(rotation.id);
    const started = store.workerGeneration('cos', 'w1-next');
    clock += 600_000;
    store.recordRotationMoves(rotation.id, { prPendingSince: clock, flushResolved: true });
    store.updateRotation(rotation.id, 'worker_committed', { state: 'completed' });
    expect(store.workerGeneration('cos', 'w1-next')).toEqual(started);
    expect(started.generation).toBe(2);
  });
});

describe('routing to a rotated worker', () => {
  it('forwards to the live end of the lineage, and stops at a cycle', () => {
    succeed(launching().id);
    expect(store.routeRecipient('w1')).toMatchObject({ chatId: 'w1-next', forwardedFrom: 'w1' });
    expect(store.routeRecipient('w1-next')).toBeNull();
    // w1-next rotates too: w1 reaches the newest successor.
    succeed(launching('w1-next').id, 'w1-third');
    expect(store.routeRecipient('w1')).toMatchObject({ chatId: 'w1-third', forwardedFrom: 'w1' });
  });
});
