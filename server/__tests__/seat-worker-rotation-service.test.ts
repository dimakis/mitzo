import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEAT_WORKER_FLUSH_LIMIT_MS, type SeatWorkerRotationPolicyInput } from '@mitzo/protocol';
import Database from 'better-sqlite3';
import { SeatStore } from '../seat-store.js';
import {
  executeAgentCommunicationTool,
  routeAgentCommunicationSend,
} from '../agent-communication-tools.js';
import {
  derivedUuid,
  SeatRotationService,
  type SeatRotationPorts,
  type SeatTermObservation,
  type SeatWorkerFlushState,
  type SeatWorkerRotationPorts,
} from '../seat-rotation.js';
import { seatWorkerHeld } from '../seat-rotation-runtime.js';
import { resolveSeatAuthority, seatAuthorityPorts } from '../seat-authority.js';
import { assertSeatTermWritable, installSeatTermGuard, routeSeatSend } from '../seat-term-guard.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { SessionPromptService, type SessionPromptPort } from '../session-prompt-service.js';
import type { AuthSession } from '../interactive-auth-core.js';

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
  cancelFlush: ReturnType<typeof vi.fn>;
};
let service: SeatRotationService;
let authority: SeatRotationPorts['authority'];
let observe: ReturnType<typeof vi.fn<SeatRotationPorts['observe']>>;
let launcherStart: ReturnType<typeof vi.fn<SeatRotationPorts['launcher']['start']>>;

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
  // A current login: the successor could launch, so due workers flush.
  authority = () => ({ id: 'login-1', expiresAt: Number.MAX_SAFE_INTEGER }) as AuthSession;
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
    cancelFlush: vi.fn((deliveryId: string) => {
      if (flushStates.get(deliveryId) === 'pending') flushStates.set(deliveryId, 'refused');
    }),
    closeChat: vi.fn(),
    closePredecessor: vi.fn(),
  };
  launcherStart = vi.fn<SeatRotationPorts['launcher']['start']>();
  const ports: SeatRotationPorts = {
    seats,
    launcher: {
      configure: () => ({}),
      start: launcherStart,
      inspect: vi.fn(),
      resume: vi.fn(),
    },
    observe,
    authority: (seatId, chatIds) => authority(seatId, chatIds),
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

const setPolicy = (workerRotation: SeatWorkerRotationPolicyInput) =>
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

  it('flushes under the operator’s newest login once the seat’s pinned consent login expired, and waits with none', async () => {
    // seat-authority.ts: worker rotation shares the seat's authority.
    const operator: { newest?: AuthSession } = {};
    seats.setRotationAuthority('cos', { id: 'pinned', expiresAt: clock.value - 1 });
    authority = (seatId, chatIds) =>
      resolveSeatAuthority(
        seatAuthorityPorts({
          seats,
          timers: () => [],
          newest: () => operator.newest,
          isCurrent: (auth) => auth.expiresAt > clock.value,
        }),
        seatId,
        chatIds,
      ).auth;
    observations.set('w1', { context: 0.66 });
    await service.tick();
    expect(open('w1')).toBeNull();
    expect(workers.deliverFlush).not.toHaveBeenCalled();
    expect(
      seats.ledger('cos', 'incidents').entries.find((row) => row.key.includes('w1'))?.data,
    ).toMatchObject({ status: 'open', cause: expect.stringContaining('login_required') });
    operator.newest = { id: 'newer', expiresAt: clock.value + 72 * HOUR };
    await service.tick();
    expect(open('w1')).toMatchObject({ state: 'flushing' });
    expect(workers.deliverFlush.mock.calls[0]![0]).toMatchObject({
      chatId: 'w1',
      auth: { id: 'newer' },
    });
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

describe('switching worker rotation on', () => {
  it('never counts compactions from before it, for any generation', async () => {
    const activatedAt = clock.value - 10 * MIN;
    workers.activatedAt = activatedAt;
    await service.tick();
    for (const chatId of ['w1', 'w2', 'w3']) {
      const since = observe.mock.calls.filter(([id]) => id === chatId).map(([, at]) => at);
      // They registered an hour earlier; the count starts at the activation.
      expect(since).toEqual([activatedAt]);
      expect(open(chatId)).toBeNull();
    }
    service.workerStatus('cos');
    expect(new Set(observe.mock.calls.map(([, at]) => at)).has(1_000_000)).toBe(true); // the term's own start
    expect(
      observe.mock.calls.filter(([id]) => id.startsWith('w')).every(([, at]) => at === activatedAt),
    ).toBe(true);
  });

  it('a later generation counts from its own start', async () => {
    workers.activatedAt = 5;
    await service.tick();
    expect(observe.mock.calls.find(([id]) => id === 'w1')![1]).toBe(1_000_000);
  });

  it('records the activation once and keeps it across restarts', () => {
    const first = seats.workerRotationActivatedAt();
    expect(first).toBe(clock.value);
    clock.value += HOUR;
    expect(seats.workerRotationActivatedAt()).toBe(first);
    seats.close();
    seats = new SeatStore(join(dir, 'seats.db'), () => clock.value);
    expect(seats.workerRotationActivatedAt()).toBe(first);
  });

  it('rotates a Claude worker after one compaction, an open model only at the seat limit', async () => {
    observations.set('w1', { claude: true, compacted: true, compactions: 1 });
    observations.set('w2', { claude: false, compacted: true, compactions: 9 });
    await service.tick();
    expect(open('w1')).toMatchObject({ trigger: 'compaction' });
    expect(open('w2')).toBeNull();
    const limits = service.workerStatus('cos').map((row) => [row.chatId, row.compactionLimit]);
    expect(limits).toEqual(
      expect.arrayContaining([
        ['w1', 1],
        ['w2', 10],
      ]),
    );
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
    // Past the flush: the successor's launch follows (it never prepares here).
    expect(seats.rotation(rotation.id).state).toBe('launching');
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
    // Past the flush: the successor's launch follows (it never prepares here).
    expect(seats.rotation(rotation.id).state).toBe('launching');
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

  it('never resends an uncertain delivery: waits for its receipt, then settles', async () => {
    const { rotation, deliveryId } = await start();
    flushStates.set(deliveryId, 'uncertain');
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('flushing');
    expect(seats.workerFlush(rotation.id)?.outcome).toBeNull();
    expect(workers.deliverFlush).toHaveBeenCalledTimes(1);
    flushStates.set(deliveryId, 'settled');
    await service.tick();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('stale');
    expect(workers.deliverFlush).toHaveBeenCalledTimes(1);
  });

  it.each(['running', 'uncertain'] as const)(
    'releases the worker, and launches nothing, when its flush is still %s at 20 min',
    async (state) => {
      const { rotation, deliveryId } = await start();
      flushStates.set(deliveryId, state);
      clock.value += SEAT_WORKER_FLUSH_LIMIT_MS - 1;
      await service.tick();
      expect(seats.rotation(rotation.id).state).toBe('flushing');
      clock.value += 1;
      await service.tick();
      expect(seats.rotation(rotation.id)).toMatchObject({
        state: 'deferred',
        lastError: { code: 'launch_predecessor_unsettled' },
      });
      expect(seats.workerHold('w1')).toBeNull();
      expect(launcherStart).not.toHaveBeenCalled();
      const deferral = seats
        .ledger('cos', 'incidents')
        .entries.find((row) => row.key === `worker-rotation-deferred-${rotation.handoverId}`);
      expect(deferral?.data).toMatchObject({ status: 'open' });
      expect(String(deferral?.data.action)).toContain('no successor took over');
      // Its turn still runs at the next check: not held again.
      observations.set('w1', { context: 0.9, busy: true });
      clock.value = seats.rotation(rotation.id).nextAttemptAt!;
      await service.tick();
      expect(seats.rotation(rotation.id).state).toBe('deferred');
      expect(workers.deliverFlush).toHaveBeenCalledTimes(1);
      // It ended: a new flush under a new delivery id.
      observations.set('w1', { context: 0.9 });
      clock.value = seats.rotation(rotation.id).nextAttemptAt!;
      await service.tick();
      expect(seats.rotation(rotation.id).state).toBe('flushing');
      expect(workers.deliverFlush.mock.calls[1]![0].deliveryId).toBe(
        derivedUuid(`${rotation.id}:flush:2`),
      );
    },
  );

  it.each([
    ['running another turn', { busy: true }],
    ['stuck with an unconfirmed turn', { stuckSince: 5 }],
    ['holding an unconfirmed command', { commandPending: true }],
  ])('does not settle a finished flush while the worker is %s', async (_name, unsettled) => {
    const { rotation, deliveryId } = await start();
    report('w1', { lastReport: 'flushed' });
    for (const state of ['settled', 'refused', 'failed', 'absent'] as const) {
      flushStates.set(deliveryId, state);
      observations.set('w1', { context: 0.9, ...unsettled });
      await service.tick();
      expect(seats.rotation(rotation.id).state).toBe('flushing');
      expect(seats.workerFlush(rotation.id)?.outcome).toBeNull();
    }
    flushStates.set(deliveryId, 'settled');
    observations.set('w1', { context: 0.9 });
    await service.tick();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('fresh');
    expect(launcherStart).toHaveBeenCalledTimes(1);
  });

  it('releases the worker when its queued flush starts just before the 20 min cancel', async () => {
    const { rotation, deliveryId } = await start();
    workers.cancelFlush.mockImplementationOnce(() => flushStates.set(deliveryId, 'running'));
    clock.value += SEAT_WORKER_FLUSH_LIMIT_MS;
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('deferred');
    expect(launcherStart).not.toHaveBeenCalled();
  });

  it('cancels a flush prompt still queued at 20 min, and holds it like any other prompt', async () => {
    const { rotation, deliveryId } = await start();
    expect(seatWorkerHeld(seats, { id: deliveryId, recipientSessionId: 'w1' })).toBe(false);
    clock.value += SEAT_WORKER_FLUSH_LIMIT_MS;
    await service.tick();
    expect(workers.cancelFlush).toHaveBeenCalledWith(deliveryId);
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('stale');
    // Settled: the old flush prompt is no longer exempt from the hold.
    expect(seatWorkerHeld(seats, { id: deliveryId, recipientSessionId: 'w1' })).toBe(true);
  });

  it('writes a missing Incident on a later pass when the outcome was recorded first', async () => {
    const { rotation } = await start();
    // As after a failed append (or a crash) between outcome and Incident.
    seats.recordWorkerFlush(rotation.id, { outcome: 'stale', settledAt: clock.value });
    expect(incident(rotation.id)).toBeUndefined();
    await service.tick();
    expect(incident(rotation.id)?.data).toMatchObject({ status: 'open' });
    // Past the flush: the successor's launch follows (it never prepares here).
    expect(seats.rotation(rotation.id).state).toBe('launching');
  });

  it('does not duplicate or fail on an Incident already written by an earlier pass', async () => {
    const { rotation, deliveryId } = await start();
    flushStates.set(deliveryId, 'failed');
    await service.tick();
    const revision = incident(rotation.id)?.revision;
    // Replays the settle pass (restart before the transition was observed).
    seats.updateRotation(rotation.id, ['planned', 'launching'], {
      state: 'flushing',
      nextAttemptAt: null,
    });
    await service.tick();
    expect(incident(rotation.id)?.revision).toBe(revision);
    // Past the flush: the successor's launch follows (it never prepares here).
    expect(seats.rotation(rotation.id).state).toBe('launching');
  });

  it('is skipped, with an Incident, when the worker cannot run a turn', async () => {
    workers.deliverFlush.mockImplementationOnce(() => {
      throw new Error('recipient refused admission');
    });
    const { rotation } = await start();
    expect(seats.workerFlush(rotation.id)?.outcome).toBe('skipped');
    // Past the flush: the successor's launch follows (it never prepares here).
    expect(seats.rotation(rotation.id).state).toBe('launching');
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
    // Released: its unstarted flush prompt can no longer run behind the successor.
    expect(workers.cancelFlush).toHaveBeenCalledWith(derivedUuid(`${rotation.id}:flush:1`));
  });

  it('gives a held-worker refusal its own code through the AgentCommunication tool owner', async () => {
    const { rotation } = await start();
    installSeatTermGuard(seats);
    const result = await executeAgentCommunicationTool(
      async () =>
        routeAgentCommunicationSend({
          operation: 'send',
          recipientConversationId: 'w1',
          text: 'land #1518',
        }),
      { conversationId: 'term-1', recipientConversationId: 'w1' },
    );
    expect(result.isError).toBe(true);
    const diagnostic = JSON.parse(result.content);
    expect(diagnostic).toMatchObject({ code: 'recipient_rotating', stage: 'routing' });
    expect(diagnostic.message).toContain(rotation.handoverId);
    expect(diagnostic.message).toContain('seat:cos');
    expect(diagnostic.message).not.toContain('retrying');
  });

  it('holds a queued prompt that became held during its readiness check or its delivery', async () => {
    const { rotation } = await start();
    // Release, then re-hold mid-dispatch.
    seats.updateRotation(rotation.id, 'flushing', { state: 'superseded' });
    const store = new SessionPromptStore(join(dir, 'events.db'));
    const holdW2 = () => {
      const plan = seats.planWorkerRotation({
        id: randomUUID(),
        seatId: 'cos',
        chatId: 'w2',
        generation: 1,
        trigger: 'context',
        reason: 'race',
        requestId: randomUUID(),
        plan: {},
      }).rotation;
      if (!seats.workerFlush(plan.id))
        seats.recordWorkerFlush(plan.id, {
          attempt: 1,
          deliveryId: 'flush-w2',
          requestedAt: clock.value,
          rowRevision: null,
        });
    };
    let holdDuring: 'inspect' | 'deliver' = 'inspect';
    const port = {
      authorized: vi.fn(() => true),
      inspect: vi.fn<SessionPromptPort['inspect']>(async () => {
        if (holdDuring === 'inspect') holdW2();
        return { busy: false };
      }),
      deliver: vi.fn<SessionPromptPort['deliver']>(async (_d, _s, assertCurrent) => {
        if (holdDuring === 'deliver') holdW2();
        assertCurrent();
      }),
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
      { requestId: randomUUID(), sessionId: 'w2', text: 'merge it' },
      auth,
      'term-1',
    );
    await prompts.tick();
    expect(port.deliver).not.toHaveBeenCalled();
    expect(store.delivery(queued.id).state).toBe('pending');
    // Now the hold arrives after the claim, inside delivery: returned to the queue.
    seats.updateRotation(seats.openWorkerRotation('w2')!.id, 'flushing', { state: 'superseded' });
    holdDuring = 'deliver';
    await prompts.tick();
    expect(port.deliver).toHaveBeenCalledTimes(1);
    expect(store.delivery(queued.id).state).toBe('pending');
    prompts.close();
    store.close();
  });

  it('returns a claimed PR Watch wake to the queue when the worker becomes held during delivery', async () => {
    const store = new SessionPromptStore(join(dir, 'events.db'));
    let hold = false;
    const port = {
      authorized: vi.fn(() => true),
      inspect: vi.fn<SessionPromptPort['inspect']>(async () => ({ busy: false })),
      deliver: vi.fn<SessionPromptPort['deliver']>(async (_d, _s, assertCurrent) => {
        hold = true;
        assertCurrent();
      }),
      receipt: vi.fn(() => 'absent' as const),
      close: vi.fn(),
    };
    const prompts = new SessionPromptService(store, port, {
      reconcileDue: async () => undefined,
      stopConversation: () => undefined,
      close: async () => undefined,
      wakes: { collect: () => [], check: () => 'ready' },
    });
    prompts.setSeatHooks({
      route: () => null,
      checkIn: () => 'deliver',
      held: (delivery) => hold && delivery.recipientSessionId === 'w1',
    });
    const auth = { id: 'login', expiresAt: clock.value + 24 * HOUR };
    const wake = store.recordPrWake({
      subscriptionId: 'sub-1',
      operatorId: 'ordinary:user',
      eventIds: ['ci-green'],
      headSha: 'a'.repeat(40),
      generation: 1,
      watchRevision: 1,
      recipientSessionId: 'w1',
      text: 'CI is green',
      auth,
      blocked: null,
    })!;
    await prompts.tick();
    expect(port.deliver).toHaveBeenCalledTimes(1);
    // Nothing was admitted: the wake waits under its own identity, not failed.
    expect(store.delivery(wake.id).state).toBe('pending');
    prompts.close();
    store.close();
  });

  it('keeps a worker generation across ledger compaction of its registration write', async () => {
    const before = seats.workerGeneration('cos', 'w1');
    report('w1', { lastReport: 'later report' });
    const db = new Database(join(dir, 'seats.db'));
    db.prepare("DELETE FROM seat_ledger_writes WHERE seat_id='cos' AND ledger='workers'").run();
    db.close();
    expect(seats.workerGeneration('cos', 'w1')).toEqual(before);
  });

  it('keeps evaluating the other workers when one worker row cannot be read', async () => {
    observations.set('w1', { context: 0.9 });
    observations.set('w2', { context: 0.9 });
    const facts = workers.facts;
    workers.facts = (chatId) => {
      if (chatId === 'w1') throw new Error('unreadable worker');
      return facts(chatId);
    };
    await service.tick();
    expect(open('w1')).toBeNull();
    expect(open('w2')).not.toBeNull();
  });
});
