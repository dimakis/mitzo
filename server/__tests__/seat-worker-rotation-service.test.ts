import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEAT_WORKER_FLUSH_LIMIT_MS, type SeatWorkerRotationPolicy } from '@mitzo/protocol';
import { SeatStore } from '../seat-store.js';
import {
  derivedUuid,
  SeatRotationService,
  type SeatRotationPorts,
  type SeatTermObservation,
  type SeatWorkerFlushState,
  type SeatWorkerRotationPorts,
} from '../seat-rotation.js';
import { seatWorkerHeld } from '../seat-rotation-runtime.js';
import { assertSeatTermWritable, installSeatTermGuard, routeSeatSend } from '../seat-term-guard.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { SessionPromptService, type SessionPromptPort } from '../session-prompt-service.js';

// Worker rotation S3a (docs/features/worker-rotation.md): triggers,
// eligibility, the concurrency cap and the flush step, with fake ports.
const MIN = 60_000;
const HOUR = 60 * MIN;
let dir: string;
let seats: SeatStore;
let clock: { value: number };
let observations: Map<string, Partial<SeatTermObservation>>;
let facts: Map<string, Partial<ReturnType<SeatWorkerRotationPorts['facts']>>>;
let flushStates: Map<string, SeatWorkerFlushState>;
let workers: SeatWorkerRotationPorts & {
  deliverFlush: ReturnType<typeof vi.fn>;
};
let service: SeatRotationService;
let observe: ReturnType<typeof vi.fn<SeatRotationPorts['observe']>>;

const idle: SeatTermObservation = { context: 0.2, compacted: false, busy: false, stuckSince: null };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-rotation-service-'));
  clock = { value: 1_000_000 };
  seats = new SeatStore(join(dir, 'seats.db'), () => clock.value);
  seats.createSeat({ id: 'cos', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
  for (const chatId of ['w1', 'w2', 'w3'])
    seats.registerWorker({
      seatId: 'cos',
      chatId,
      role: `role ${chatId}`,
      requestId: randomUUID(),
    });
  observations = new Map();
  facts = new Map();
  flushStates = new Map();
  observe = vi.fn<SeatRotationPorts['observe']>((chatId) => ({
    ...idle,
    ...observations.get(chatId),
  }));
  workers = {
    facts: (chatId) => ({
      chatExists: true,
      prWatch: 1,
      liveTimers: 0,
      lastTurnAt: null,
      ...facts.get(chatId),
    }),
    deliverFlush: vi.fn((input: { deliveryId: string }) => {
      flushStates.set(input.deliveryId, 'pending');
    }),
    flushState: (deliveryId) => flushStates.get(deliveryId) ?? 'absent',
  };
  const ports: SeatRotationPorts = {
    seats,
    launcher: {
      configure: () => ({}),
      start: vi.fn(),
      inspect: vi.fn(),
      resume: vi.fn(),
    },
    observe,
    authority: () => null,
    handover: () => {
      throw new Error('no term rotation in these tests');
    },
    moveCheckIns: () => ({ timers: [], queuedMessages: 0, detached: [] }),
    movePrWatch: () => ({ moved: [], autoFixRevoked: [], skipped: [], pending: false }),
    workers,
    now: () => clock.value,
  };
  service = new SeatRotationService(ports);
  // Every generation is old enough unless a test says otherwise.
  clock.value += HOUR;
});
afterEach(() => {
  installSeatTermGuard(undefined);
  service.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

const setPolicy = (workerRotation: SeatWorkerRotationPolicy) =>
  seats.updateSeat('cos', { workerRotation, expectedRevision: seats.seat('cos').revision });
const open = (chatId: string) => seats.openWorkerRotation(chatId);
const report = (chatId: string, data: Record<string, unknown> = {}) =>
  seats.append({
    seatId: 'cos',
    ledger: 'workers',
    chatId,
    expectedRevision: seats.ledger('cos', 'workers').revision,
    requestId: randomUUID(),
    source: 'worker report',
    entries: [{ key: chatId, data: { chatId, role: `role ${chatId}`, state: 'busy', ...data } }],
  });
const incident = (rotationId: string) =>
  seats
    .ledger('cos', 'incidents')
    .entries.find((row) => row.key === `worker-rotation-${seats.rotation(rotationId).handoverId}`);

describe('worker rotation triggers', () => {
  it('never evaluates the workers of a seat whose worker policy is off', async () => {
    setPolicy({ mode: 'off', contextPercent: 65 });
    observations.set('w1', { context: 0.9 });
    await service.tick();
    expect(observe.mock.calls.map(([chatId]) => chatId)).not.toContain('w1');
    expect(open('w1')).toBeNull();
  });

  it('starts a flush for an eligible idle worker at the threshold, once', async () => {
    observations.set('w1', { context: 0.66 });
    await service.tick();
    const rotation = open('w1')!;
    expect(rotation).toMatchObject({ subject: 'worker', state: 'flushing', trigger: 'context' });
    expect(rotation.fromTerm).toBe(1);
    const deliveryId = derivedUuid(`${rotation.id}:flush:1`);
    expect(workers.deliverFlush).toHaveBeenCalledTimes(1);
    expect(workers.deliverFlush.mock.calls[0]![0]).toMatchObject({
      seatId: 'cos',
      chatId: 'w1',
      rotationId: rotation.id,
      deliveryId,
    });
    expect(workers.deliverFlush.mock.calls[0]![0].prompt).toContain(rotation.handoverId);
    expect(seats.workerHold('w1')).toMatchObject({ flushDeliveryId: deliveryId });
    await service.tick();
    expect(workers.deliverFlush).toHaveBeenCalledTimes(1);
    expect(open('w2')).toBeNull();
  });

  it('a manual worker policy leaves the due rotation to the operator', async () => {
    setPolicy({ mode: 'manual', contextPercent: 65 });
    observations.set('w1', { context: 0.8 });
    await service.tick();
    expect(open('w1')).toBeNull();
  });

  it('waits for an idle boundary, and holds a called landing until the guard', async () => {
    observations.set('w1', { context: 0.8, busy: true });
    await service.tick();
    expect(open('w1')).toBeNull();
    report('w1', { landing: { pr: 'dimakis/mitzo#1518', calledAt: '2026-12-10T10:00:00Z' } });
    observations.set('w1', { context: 0.8 });
    await service.tick();
    expect(open('w1')).toBeNull();
    observations.set('w1', { context: 0.85 });
    await service.tick();
    expect(open('w1')?.trigger).toBe('context');
  });

  it('does not rotate a worker with nothing pending, a term, or a missing chat', async () => {
    for (const chatId of ['w1', 'w2', 'w3']) observations.set(chatId, { context: 0.9 });
    facts.set('w1', { prWatch: 0 });
    facts.set('w2', { chatExists: false });
    seats.startTerm({
      seatId: 'cos',
      chatId: 'w3',
      reason: 'w3 became the term',
      expectedTerm: 1,
      requestId: randomUUID(),
    });
    await service.tick();
    expect([open('w1'), open('w2'), open('w3')]).toEqual([null, null, null]);
  });

  it('runs at most two worker rotations per seat at once', async () => {
    for (const chatId of ['w1', 'w2', 'w3']) observations.set(chatId, { context: 0.9 });
    await service.tick();
    expect(seats.openWorkerRotations('cos')).toHaveLength(2);
    expect(open('w3')).toBeNull();
  });
});

describe('worker flush outcome', () => {
  const start = async () => {
    observations.set('w1', { context: 0.9 });
    await service.tick();
    const rotation = open('w1')!;
    return { rotation, deliveryId: derivedUuid(`${rotation.id}:flush:1`) };
  };

  it('is fresh when the flush turn settled after the worker wrote its row', async () => {
    const { rotation, deliveryId } = await start();
    report('w1', { lastReport: 'flushed' });
    flushStates.set(deliveryId, 'settled');
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('planned');
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('fresh');
    expect(incident(rotation.id)).toBeUndefined();
    // Still held until the successor commits (S3b).
    expect(seats.workerHold('w1')?.rotationId).toBe(rotation.id);
  });

  it('is stale, with one Incident, when the turn settled without a row write', async () => {
    const { rotation, deliveryId } = await start();
    flushStates.set(deliveryId, 'settled');
    await service.tick();
    await service.tick();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('stale');
    expect(seats.rotation(rotation.id).state).toBe('planned');
    expect(incident(rotation.id)?.data).toMatchObject({ status: 'open' });
    expect(String(incident(rotation.id)?.data.incident)).toContain('without a confirmed handover');
  });

  it('a row written by someone else (the term) is not a fresh flush', async () => {
    const { rotation, deliveryId } = await start();
    seats.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'term-1',
      expectedRevision: seats.ledger('cos', 'workers').revision,
      requestId: randomUUID(),
      source: 'term note',
      entries: [{ key: 'w1', data: { chatId: 'w1', role: 'role w1', state: 'busy' } }],
    });
    flushStates.set(deliveryId, 'settled');
    await service.tick();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('stale');
  });

  it('never resends an uncertain delivery: stale', async () => {
    const { rotation, deliveryId } = await start();
    flushStates.set(deliveryId, 'uncertain');
    await service.tick();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('stale');
    expect(workers.deliverFlush).toHaveBeenCalledTimes(1);
  });

  it('is stale when the turn runs past 20 min, and waits before that', async () => {
    const { rotation, deliveryId } = await start();
    flushStates.set(deliveryId, 'running');
    clock.value += SEAT_WORKER_FLUSH_LIMIT_MS - 1;
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('flushing');
    clock.value += 1;
    await service.tick();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('stale');
  });

  it('is skipped, with an Incident, when the worker cannot run a turn', async () => {
    workers.deliverFlush.mockImplementationOnce(() => {
      throw new Error('recipient refused admission');
    });
    const { rotation } = await start();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('skipped');
    expect(seats.rotation(rotation.id).state).toBe('planned');
    expect(incident(rotation.id)?.data).toMatchObject({ status: 'open' });
  });

  it('holds the worker: peer and user sends are refused, queued prompts wait, the flush prompt runs', async () => {
    const { rotation, deliveryId } = await start();
    installSeatTermGuard(seats);
    let refused: unknown;
    try {
      routeSeatSend({ operation: 'send', recipientConversationId: 'w1', text: 'land #1518' });
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: 'recipient_rotating', handoverId: rotation.handoverId });
    const other = { operation: 'send', recipientConversationId: 'w2', text: 'hi' };
    expect(routeSeatSend(other)).toBe(other);
    expect(() => assertSeatTermWritable('w1')).toThrow(
      `This worker is being rotated (handover ${rotation.handoverId}). Messages wait for its successor.`,
    );
    expect(() => assertSeatTermWritable('w2')).not.toThrow();
    expect(seatWorkerHeld(seats, { id: 'pr-wake', recipientSessionId: 'w1' })).toBe(true);
    expect(seatWorkerHeld(seats, { id: deliveryId, recipientSessionId: 'w1' })).toBe(false);
    expect(seatWorkerHeld(seats, { id: 'pr-wake', recipientSessionId: 'w2' })).toBe(false);

    const store = new SessionPromptStore(join(dir, 'events.db'));
    const port = {
      authorized: vi.fn(() => true),
      inspect: vi.fn<SessionPromptPort['inspect']>(async () => ({ busy: false })),
      deliver: vi.fn<SessionPromptPort['deliver']>(async () => undefined),
      receipt: vi.fn(() => 'absent' as const),
      close: vi.fn(),
    };
    const prompts = new SessionPromptService(store, port);
    prompts.setSeatHooks({
      route: (address) => seats.routeRecipient(address),
      checkIn: () => 'deliver',
      held: (delivery) => seatWorkerHeld(seats, delivery),
    });
    const auth = { id: 'login', expiresAt: clock.value + 24 * HOUR };
    const queued = store.message(
      { requestId: randomUUID(), sessionId: 'w1', text: 'CI is green' },
      auth,
      'term-1',
    );
    await prompts.tick();
    await prompts.tick();
    expect(port.deliver).not.toHaveBeenCalled();
    expect(store.delivery(queued.id).state).toBe('pending');
    // Released (here: the rotation ends); the held prompt is delivered in place.
    seats.updateRotation(rotation.id, 'flushing', { state: 'superseded' });
    await prompts.tick();
    await prompts.tick();
    expect(port.deliver.mock.calls.map(([d]) => d.id)).toEqual([queued.id]);
    prompts.close();
    store.close();
  });

  it('supersedes an open worker rotation when its seat is archived', async () => {
    const { rotation } = await start();
    seats.archiveSeat('cos');
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('superseded');
    expect(seats.workerHold('w1')).toBeNull();
  });
});
