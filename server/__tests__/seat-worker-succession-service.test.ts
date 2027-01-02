import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PR_WATCH_AUTHOR, SeatStore } from '../seat-store.js';
import {
  derivedUuid,
  heldWorkerItems,
  SeatRotationService,
  type SeatRotationPorts,
  type SeatTermLaunch,
  type SeatTermLaunchInspection,
  type SeatTermObservation,
  type SeatWorkerFlushState,
} from '../seat-rotation.js';
import type { AuthSession } from '../interactive-auth-core.js';
import { assertSeatTermWritable, installSeatTermGuard, routeSeatSend } from '../seat-term-guard.js';

// Worker rotation S3b (docs/features/worker-rotation.md): the successor's
// launch, commit, moves and receipt, the hold's deferral rule, and the
// failure rows of section (e), with fake ports over a real SeatStore.
const MIN = 60_000;
const HOUR = 60 * MIN;
const auth = { id: 'login-1', expiresAt: Number.MAX_SAFE_INTEGER } as AuthSession;
let dir: string;
let seats: SeatStore;
let clock: { value: number };
let flushStates: Map<string, SeatWorkerFlushState>;
let authority: AuthSession | null;
let configure: ReturnType<typeof vi.fn<(chatId: string) => unknown>>;
let start: ReturnType<typeof vi.fn<(launch: SeatTermLaunch) => Promise<void>>>;
let inspect: ReturnType<
  typeof vi.fn<(launch: SeatTermLaunch) => Promise<SeatTermLaunchInspection>>
>;
let resume: ReturnType<typeof vi.fn<(launch: SeatTermLaunch) => Promise<void>>>;
let movePrWatch: ReturnType<typeof vi.fn<SeatRotationPorts['movePrWatch']>>;
let moveCheckIns: ReturnType<typeof vi.fn<SeatRotationPorts['moveCheckIns']>>;
let closeChat: ReturnType<typeof vi.fn<(chatId: string, reason: string) => void>>;
let closePredecessor: ReturnType<typeof vi.fn<(chatId: string, reason: string) => void>>;
let deliverFlush: ReturnType<
  typeof vi.fn<NonNullable<SeatRotationPorts['workers']>['deliverFlush']>
>;
let ports: SeatRotationPorts;
let service: SeatRotationService;
let successor: string;
/** w1 compacted since the observation's start time. */
let compacted: boolean;
/** Context use per chat; only w1 is due unless a test says otherwise. */
let observedContext: Map<string, number>;

/** The launcher prepares `successor` and hands it to onPrepared before dispatch. */
const prepares = async (launch: SeatTermLaunch) => launch.onPrepared(successor);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-succession-service-'));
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
  seats.registerWorker({
    seatId: 'cos',
    chatId: 'w1',
    role: 'Land #1518',
    requestId: randomUUID(),
  });
  flushStates = new Map();
  authority = auth;
  successor = 'w1-next';
  compacted = false;
  observedContext = new Map([['w1', 0.9]]);
  configure = vi.fn(() => ({ account: 'same' }));
  start = vi.fn(prepares);
  inspect = vi.fn();
  resume = vi.fn(prepares);
  movePrWatch = vi.fn(() => ({
    moved: ['sub-1'],
    autoFixRevoked: [],
    skipped: [],
    pending: false,
  }));
  // Like the real move: what moved once is not moved again.
  moveCheckIns = vi
    .fn<SeatRotationPorts['moveCheckIns']>()
    .mockReturnValueOnce({ timers: ['t-1'], queuedMessages: 1, detached: [] })
    .mockReturnValue({ timers: [], queuedMessages: 0, detached: [] });
  closeChat = vi.fn();
  closePredecessor = vi.fn();
  deliverFlush = vi.fn<NonNullable<SeatRotationPorts['workers']>['deliverFlush']>((input) => {
    flushStates.set(input.deliveryId, 'pending');
  });
  ports = {
    seats,
    launcher: { configure, start, inspect, resume },
    // Only w1 is due; the term never is.
    observe: (chatId) => ({
      context: observedContext.get(chatId) ?? 0.2,
      compacted: chatId === 'w1' && compacted,
      busy: false,
      stuckSince: null,
    }),
    // Like production: the seat's own operator consent first.
    authority: (seatId) => (seats.rotationAuthority(seatId) as AuthSession | null) ?? authority,
    handover: () => {
      throw new Error('no term rotation in these tests');
    },
    moveCheckIns,
    movePrWatch,
    workers: {
      facts: () => ({ chatExists: true, prWatch: 1, liveTimers: 0, lastTurnAt: null }),
      deliverFlush,
      flushState: (id) => flushStates.get(id) ?? 'absent',
      cancelFlush: vi.fn(),
      closeChat,
      closePredecessor,
    },
    now: () => clock.value,
  };
  service = new SeatRotationService(ports);
  clock.value += HOUR;
});
afterEach(() => {
  service.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

const report = (chatId: string, data: Record<string, unknown> = {}) =>
  seats.append({
    seatId: 'cos',
    ledger: 'workers',
    chatId,
    expectedRevision: seats.ledger('cos', 'workers').revision,
    requestId: randomUUID(),
    source: 'report',
    entries: [{ key: chatId, data: { chatId, role: 'Land #1518', state: 'busy', ...data } }],
  });
const rotationOf = () => seats.latestWorkerRotation('w1')!;
const incidents = () => seats.ledger('cos', 'incidents').entries;
/** Flush with a fresh row write; the next tick launches. */
const flushed = async () => {
  await service.tick();
  const rotation = rotationOf();
  report('w1', { lastReport: 'flushed', prs: ['dimakis/mitzo#1518'] });
  flushStates.set(derivedUuid(`${rotation.id}:flush:1`), 'settled');
  return rotation;
};

describe('the successor launch', () => {
  it('launches, commits, moves and completes with a worker receipt', async () => {
    const rotation = await flushed();
    await service.tick();
    expect(configure).toHaveBeenCalledWith('w1');
    const launch = start.mock.calls[0]![0];
    expect(launch.title).toBe('Mitzo worker · Land #1518');
    expect(launch.prompt).toContain(`handover ${rotation.handoverId}`);
    expect(launch.prompt).toContain('Flush: fresh');
    const done = seats.rotation(rotation.id);
    expect(done).toMatchObject({ state: 'completed', newChatId: 'w1-next' });
    expect(done.receipt).toMatchObject({
      subject: 'worker',
      fromChatId: 'w1',
      toChatId: 'w1-next',
      handover: 'admitted',
      worker: { fromChatId: 'w1', toChatId: 'w1-next', role: 'Land #1518', flush: 'fresh' },
      moves: { prSubscriptions: ['sub-1'], timers: ['t-1'], queuedMessages: 1 },
    });
    expect(movePrWatch).toHaveBeenCalledWith('w1', 'w1-next');
    expect(moveCheckIns).toHaveBeenCalledWith('w1', 'w1-next');
    expect(seats.workerHold('w1')).toBeNull();
    expect(seats.ledger('cos', 'workers').entries.map((row) => row.key)).toEqual(['w1-next']);
    expect(seats.workerRotationReceipts('cos')).toHaveLength(1);
  });

  it('refuses before any flush prompt when the worker route cannot launch, with one Incident', async () => {
    configure.mockImplementation(() => {
      throw new Error('The current term is not a Local Mac ordinary chat');
    });
    await service.tick();
    await service.tick();
    expect(rotationOf()).toBeNull();
    expect(deliverFlush).not.toHaveBeenCalled();
    const rows = incidents().filter((row) => row.key === 'worker-rotation-unavailable-w1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.data).toMatchObject({ status: 'open' });
    expect(String(rows[0]!.data.cause)).toContain('launch_unavailable');
    expect(seats.history('cos', 'incidents').writes).toHaveLength(1);
  });

  it('neither flushes nor holds a worker while disk is below the floor, then rotates it', async () => {
    let noSpace: string | null = 'Not enough disk: 19 GB free, need 20 GB.';
    ports.launcher.spaceRefusal = () => noSpace;
    await service.tick();
    await service.tick();
    expect(rotationOf()).toBeNull();
    expect(deliverFlush).not.toHaveBeenCalled();
    expect(seats.workerHold('w1')).toBeNull();
    expect(() =>
      service.rotateWorkerNow('cos', 'w1', { id: 'op', expiresAt: 1 } as AuthSession),
    ).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ cause: 'launch_no_space' }),
      }),
    );
    const row = () => incidents().find((r) => r.key === 'worker-rotation-unavailable-w1')!;
    expect(row().data).toMatchObject({
      status: 'open',
      cause: 'launch_no_space: Not enough disk: 19 GB free, need 20 GB.',
    });

    noSpace = null;
    await service.tick();
    expect(deliverFlush).toHaveBeenCalledTimes(1);
    expect(row().data).toMatchObject({ status: 'resolved' });
  });

  it('refuses before any flush prompt without an operator login (login_required)', async () => {
    authority = null;
    await service.tick();
    expect(rotationOf()).toBeNull();
    expect(deliverFlush).not.toHaveBeenCalled();
    expect(String(incidents()[0]?.data.cause)).toContain('login_required');
  });

  it('keeps the predecessor as the worker while launches fail, retrying 1, 2, 5 min', async () => {
    const rotation = await flushed();
    start.mockRejectedValue(new Error('launch failed'));
    inspect.mockResolvedValue({ childSessionId: null, state: 'resumable' });
    resume.mockRejectedValue(new Error('launch failed'));
    await service.tick();
    let current = seats.rotation(rotation.id);
    expect(current).toMatchObject({ state: 'launching', lastError: { code: 'launch_failed' } });
    expect(current.nextAttemptAt).toBe(clock.value + MIN);
    expect(seats.ledger('cos', 'workers').entries.map((row) => row.key)).toEqual(['w1']);
    expect(
      incidents().find((row) => row.key === `seat-rotation-${rotation.handoverId}`)?.data,
    ).toMatchObject({
      status: 'open',
    });
    clock.value += MIN;
    await service.tick();
    current = seats.rotation(rotation.id);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(current.nextAttemptAt).toBe(clock.value + 2 * MIN);
  });
});

const unsettledStates: Array<[string, Partial<SeatTermObservation>]> = [
  ['busy', { busy: true }],
  ['stuck', { stuckSince: 5 }],
  ['holding an unconfirmed command', { commandPending: true }],
];
/** Overlay w1's observation; the returned call restores it. */
const overlay = (state: Partial<SeatTermObservation>) => {
  const observe = ports.observe;
  ports.observe = (chatId, since) => ({
    ...observe(chatId, since),
    ...(chatId === 'w1' ? state : {}),
  });
  return () => {
    ports.observe = observe;
  };
};

describe('no successor takes over from a turn that has not provably ended', () => {
  it.each(unsettledStates)(
    'does not launch after a restart while the predecessor is %s; launches once it ends',
    async (_name, state) => {
      const rotation = await flushed();
      // The flush outcome was recorded, then Mitzo restarted before the launch.
      seats.recordWorkerFlush(rotation.id, { outcome: 'fresh', settledAt: clock.value });
      seats.updateRotation(rotation.id, 'flushing', { state: 'planned' });
      const restore = overlay(state);
      await service.tick();
      expect(start).not.toHaveBeenCalled();
      expect(seats.rotation(rotation.id)).toMatchObject({
        state: 'planned',
        lastError: { code: 'launch_predecessor_unsettled' },
      });
      // Past 30 min of hold the worker is released, as nothing was launched.
      clock.value += 31 * MIN;
      await service.tick();
      expect(rotationOf().state).toBe('deferred');
      expect(seats.workerHold('w1')).toBeNull();
      restore();
      clock.value = rotationOf().nextAttemptAt!;
      await service.tick();
      flushStates.set(derivedUuid(`${rotation.id}:flush:2`), 'settled');
      await service.tick();
      expect(start).toHaveBeenCalledTimes(1);
      expect(rotationOf().state).toBe('completed');
    },
  );

  it.each(unsettledStates)(
    'refuses the commit when the predecessor is %s by the time its successor is prepared',
    async (_name, state) => {
      const rotation = await flushed();
      let restore = () => {};
      start.mockImplementationOnce(async (launch) => {
        restore = overlay(state);
        launch.onPrepared(successor);
      });
      await service.tick();
      const deferred = seats.rotation(rotation.id);
      expect(deferred).toMatchObject({
        state: 'deferred',
        newChatId: null,
        lastError: { code: 'launch_predecessor_unsettled' },
      });
      expect(closeChat).toHaveBeenCalledWith(successor, expect.any(String));
      expect(movePrWatch).not.toHaveBeenCalled();
      expect(moveCheckIns).not.toHaveBeenCalled();
      const rows = seats.ledger('cos', 'workers').entries.map((row) => row.key);
      expect(rows).toEqual(['w1']);
      expect(seats.workerHold('w1')).toBeNull();
      // One cause is reported: no second "failed, stays held" Incident.
      expect(incidents().some((row) => row.key === `seat-rotation-${rotation.handoverId}`)).toBe(
        false,
      );
      restore();
    },
  );

  it('neither resumes nor commits a recovered launch until the predecessor settles', async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async () => {
      throw new Error('interrupted');
    });
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('launching');
    const restore = overlay({ stuckSince: 5 });
    for (const state of ['resumable', 'admitted'] as const) {
      inspect.mockResolvedValueOnce({ childSessionId: successor, state });
      clock.value = seats.rotation(rotation.id).nextAttemptAt!;
      await service.tick();
      expect(seats.rotation(rotation.id)).toMatchObject({
        state: 'launching',
        lastError: { code: 'launch_predecessor_unsettled' },
      });
    }
    expect(resume).not.toHaveBeenCalled();
    // An admitted chat is never closed as one that ran nothing.
    expect(closeChat).not.toHaveBeenCalled();
    restore();
    inspect.mockResolvedValueOnce({ childSessionId: successor, state: 'resumable' });
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(seats.rotation(rotation.id).state).toBe('completed');
  });

  it.each(unsettledStates)(
    'never closes a retired predecessor that is %s',
    async (_name, state) => {
      await flushed();
      await service.tick();
      const restore = overlay(state);
      await service.tick();
      expect(closePredecessor).not.toHaveBeenCalled();
      restore();
      await service.tick();
      expect(closePredecessor).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses Rotate worker for a stuck worker, before any flush or hold', () => {
    overlay({ stuckSince: 5 });
    expect(() => service.rotateWorkerNow('cos', 'w1', auth)).toThrow(/turn is stuck/);
    expect(seats.openWorkerRotation('w1')).toBeNull();
    expect(deliverFlush).not.toHaveBeenCalled();
  });
});

describe('the hold and its deferral', () => {
  it('defers after 30 min of hold only when no start ever ran: hold released, then re-flushed', async () => {
    const rotation = await flushed();
    // Freeze fails before any start: the plan cannot be retained.
    configure.mockImplementation(() => {
      throw new Error('account removed');
    });
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('planned');
    expect(start).not.toHaveBeenCalled();
    clock.value += 31 * MIN;
    await service.tick();
    const deferred = seats.rotation(rotation.id);
    expect(deferred.state).toBe('deferred');
    expect(seats.workerHold('w1')).toBeNull();
    expect(seats.rotationPlan(rotation.id).plan).toEqual({});
    expect(
      incidents().find((row) => row.key === `worker-rotation-deferred-${rotation.handoverId}`)
        ?.data,
    ).toMatchObject({ status: 'open' });
    // The retry re-flushes under a new attempt.
    configure.mockImplementation(() => ({ account: 'same' }));
    clock.value = deferred.nextAttemptAt!;
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('flushing');
    expect(seats.workerFlush(rotation.id)).toMatchObject({
      attempt: 2,
      deliveryId: derivedUuid(`${rotation.id}:flush:2`),
      outcome: null,
    });
    expect(deliverFlush).toHaveBeenLastCalledWith(
      expect.objectContaining({ deliveryId: derivedUuid(`${rotation.id}:flush:2`) }),
    );
  });

  it('never defers an in-flight launch: stalled at 15 min, still held at 31, Needs you names it', async () => {
    const rotation = await flushed();
    start.mockRejectedValue(new Error('runtime gone'));
    inspect.mockResolvedValue({ childSessionId: 'w1-next', state: 'in_flight' });
    await service.tick();
    for (let minutes = 1; minutes <= 31; minutes++) {
      clock.value += MIN;
      await service.tick();
    }
    const current = seats.rotation(rotation.id);
    expect(current.state).toBe('launching');
    expect(current.lastError?.code).toBe('launch_stalled');
    expect(seats.workerHold('w1')?.rotationId).toBe(rotation.id);
    expect(resume).not.toHaveBeenCalled();
    const [item] = heldWorkerItems({ seats, seatId: 'cos', now: clock.value });
    expect(item).toMatchObject({
      id: `worker-held:cos:${rotation.id}`,
      kind: 'worker_held',
      relation: 'worker',
      chat: { id: 'w1' },
      cancel: { method: 'POST', path: `/api/seats/cos/workers/w1/rotation/cancel` },
    });
    expect(item!.detail).toContain(rotation.handoverId);
    expect(item!.detail).toContain('launch_stalled');
  });

  it('never defers a blocked launch: it takes the failure path and stays held', async () => {
    const rotation = await flushed();
    start.mockRejectedValue(new Error('lost'));
    inspect.mockResolvedValue({
      childSessionId: 'w1-next',
      state: 'blocked',
      reason: 'cannot prove',
    });
    await service.tick();
    clock.value += 35 * MIN;
    for (let i = 0; i < 3; i++) {
      clock.value = Math.max(clock.value, seats.rotation(rotation.id).nextAttemptAt ?? 0);
      await service.tick();
    }
    expect(seats.rotation(rotation.id)).toMatchObject({
      state: 'launching',
      lastError: { code: 'launch_blocked' },
    });
    expect(seats.workerHold('w1')).not.toBeNull();
  });

  it('Cancel rotation supersedes it, releases the hold, and the same trigger does not re-plan it', async () => {
    const rotation = await flushed();
    start.mockRejectedValue(new Error('lost'));
    await service.tick();
    service.cancelWorkerRotation('cos', 'w1');
    expect(seats.rotation(rotation.id).state).toBe('superseded');
    expect(seats.workerHold('w1')).toBeNull();
    // Still at 90% context: the next ticks leave it alone.
    clock.value += HOUR;
    await service.tick();
    await service.tick();
    expect(seats.latestWorkerRotation('w1')?.id).toBe(rotation.id);
    expect(seats.workerHold('w1')).toBeNull();
    // A new compaction after the cancel is a new reason to rotate.
    compacted = true;
    await service.tick();
    expect(seats.latestWorkerRotation('w1')?.id).not.toBe(rotation.id);
  });

  it('a cancel does not suppress the worker once it is registered again', async () => {
    const rotation = await flushed();
    start.mockRejectedValue(new Error('lost'));
    await service.tick();
    service.cancelWorkerRotation('cos', 'w1');
    seats.removeWorker({ seatId: 'cos', chatId: 'w1', requestId: randomUUID() });
    clock.value += MIN;
    seats.registerWorker({
      seatId: 'cos',
      chatId: 'w1',
      role: 'Land #1518',
      requestId: randomUUID(),
    });
    // A new generation 1, past its minimum age: due again without a compaction.
    clock.value += HOUR;
    await service.tick();
    expect(seats.latestWorkerRotation('w1')?.id).not.toBe(rotation.id);
  });

  it('keeps a deferred rotation deferred while the worker is only busy at the retry', async () => {
    const rotation = await flushed();
    configure.mockImplementation(() => {
      throw new Error('account removed');
    });
    await service.tick();
    clock.value += 31 * MIN;
    await service.tick();
    configure.mockImplementation(() => ({ account: 'same' }));
    // Its released deliveries run: still at 90% context, but busy.
    const observe = ports.observe;
    ports.observe = (chatId, since) => ({ ...observe(chatId, since), busy: chatId === 'w1' });
    const first = seats.rotation(rotation.id);
    clock.value = first.nextAttemptAt!;
    await service.tick();
    const waiting = seats.rotation(rotation.id);
    expect(waiting.state).toBe('deferred');
    expect(waiting.nextAttemptAt!).toBeGreaterThan(clock.value);
    expect(waiting.attempts).toBeGreaterThan(first.attempts);
    expect(
      incidents().find((row) => row.key === `worker-rotation-deferred-${rotation.handoverId}`)?.data
        .status,
    ).toBe('open');
    // Idle again at the next check: it flushes again under attempt 2.
    ports.observe = observe;
    clock.value = waiting.nextAttemptAt!;
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('flushing');
    expect(seats.workerFlush(rotation.id)?.attempt).toBe(2);
  });

  it('re-flushes a deferred rotation only for a worker that can launch, backing off', async () => {
    const rotation = await flushed();
    configure.mockImplementation(() => {
      throw new Error('account removed');
    });
    await service.tick();
    clock.value += 31 * MIN;
    await service.tick();
    const deferred = seats.rotation(rotation.id);
    expect(deferred.state).toBe('deferred');
    const first = deferred.nextAttemptAt! - clock.value;
    expect(first).toBeGreaterThanOrEqual(2 * MIN);
    // Still unlaunchable at the retry: no new flush prompt, no hold, no shorter wait.
    const prompts = deliverFlush.mock.calls.length;
    clock.value = deferred.nextAttemptAt!;
    await service.tick();
    expect(deliverFlush.mock.calls.length).toBe(prompts);
    expect(seats.workerHold('w1')).toBeNull();
    expect(seats.rotation(rotation.id)).toMatchObject({ state: 'deferred' });
    expect(seats.rotation(rotation.id).nextAttemptAt! - clock.value).toBeGreaterThanOrEqual(first);
    // No longer due when it could retry: the rotation ends instead.
    configure.mockImplementation(() => ({ account: 'same' }));
    ports.observe = () => ({ context: 0.2, compacted: false, busy: false, stuckSince: null });
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    expect(seats.rotation(rotation.id)).toMatchObject({
      state: 'superseded',
      lastError: { code: 'worker_rotation_not_due' },
    });
    expect(
      incidents().find((row) => row.key === `worker-rotation-deferred-${rotation.handoverId}`)?.data
        .status,
    ).toBe('resolved');
  });

  it('names no held worker for a re-flush still in progress after a deferral', async () => {
    const rotation = await flushed();
    configure.mockImplementation(() => {
      throw new Error('account removed');
    });
    await service.tick();
    clock.value += 31 * MIN;
    await service.tick();
    configure.mockImplementation(() => ({ account: 'same' }));
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    expect(seats.rotation(rotation.id)).toMatchObject({ state: 'flushing', lastError: null });
    clock.value += 16 * MIN;
    expect(heldWorkerItems({ seats, seatId: 'cos', now: clock.value })).toEqual([]);
  });

  it('resolves the deferral Incident when the next attempt commits', async () => {
    const rotation = await flushed();
    configure.mockImplementation(() => {
      throw new Error('account removed');
    });
    await service.tick();
    clock.value += 31 * MIN;
    await service.tick();
    configure.mockImplementation(() => ({ account: 'same' }));
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    flushStates.set(derivedUuid(`${rotation.id}:flush:2`), 'settled');
    report('w1', { lastReport: 'flushed again' });
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('completed');
    // The second attempt launched under its own identity.
    expect(start.mock.calls.at(-1)![0].rotationId).toBe(`${rotation.id}:attempt-2`);
    expect(
      incidents().find((row) => row.key === `worker-rotation-deferred-${rotation.handoverId}`)?.data
        .status,
    ).toBe('resolved');
  });
});

describe('onPrepared and the commit', () => {
  it('resumes, never defers, a committed rotation whose launch is resumable past 30 min', async () => {
    // The launcher prepared (committed) the successor, then failed before dispatch.
    start.mockImplementation(async (launch) => {
      launch.onPrepared(successor);
      throw new Error('dispatch lost');
    });
    const rotation = await flushed();
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('worker_committed');
    inspect.mockResolvedValue({ childSessionId: 'w1-next', state: 'resumable' });
    clock.value += 45 * MIN;
    await service.tick();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(seats.rotation(rotation.id)).toMatchObject({ state: 'completed', newChatId: 'w1-next' });
  });

  it('a repeated onPrepared on a committed rotation replays: moves again, nothing refused', async () => {
    let captured: SeatTermLaunch | undefined;
    start.mockImplementation(async (launch) => {
      captured = launch;
      launch.onPrepared(successor);
    });
    const rotation = await flushed();
    await service.tick();
    movePrWatch.mockClear();
    expect(() => captured!.onPrepared('w1-next')).not.toThrow();
    expect(seats.rotation(rotation.id).state).toBe('completed');
  });

  it('refuses a chat prepared for a superseded rotation before its first command, and closes it', async () => {
    let captured: SeatTermLaunch | undefined;
    start.mockImplementation(async (launch) => {
      captured = launch;
      throw new Error('lost before prepare');
    });
    const rotation = await flushed();
    await service.tick();
    service.cancelWorkerRotation('cos', 'w1');
    expect(() => captured!.onPrepared('w1-late')).toThrow();
    expect(closeChat).toHaveBeenCalledWith('w1-late', expect.stringContaining(rotation.handoverId));
    expect(seats.ledger('cos', 'workers').entries.map((row) => row.key)).toEqual(['w1']);
  });

  it('supersedes, closes the prepared chat and never retries when the operator removed the worker', async () => {
    start.mockImplementation(async (launch) => {
      seats.removeWorker({ seatId: 'cos', chatId: 'w1', requestId: randomUUID() });
      launch.onPrepared(successor);
    });
    const rotation = await flushed();
    await service.tick();
    expect(seats.rotation(rotation.id)).toMatchObject({
      state: 'superseded',
      lastError: { code: 'worker_rotation_conflict' },
    });
    expect(closeChat).toHaveBeenCalledWith('w1-next', expect.any(String));
    expect(
      incidents().find((row) => row.key === `worker-rotation-${rotation.handoverId}`)?.data
        .incident,
    ).toContain('superseded');
    clock.value += HOUR;
    await service.tick();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('resumes after a restart from the stored state: inspect decides, never a blind relaunch', async () => {
    start.mockRejectedValue(new Error('process restarted'));
    const rotation = await flushed();
    await service.tick();
    service.close();
    service = new SeatRotationService(ports);
    inspect.mockResolvedValue({ childSessionId: 'w1-next', state: 'admitted' });
    clock.value += MIN;
    await service.tick();
    expect(start).toHaveBeenCalledTimes(1);
    expect(seats.rotation(rotation.id)).toMatchObject({ state: 'completed', newChatId: 'w1-next' });
  });

  it('supersedes a worker rotation whose seat is archived mid-launch', async () => {
    start.mockRejectedValue(new Error('lost'));
    const rotation = await flushed();
    await service.tick();
    seats.archiveSeat('cos');
    clock.value += HOUR;
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('superseded');
  });
});

describe('Rotate worker (the operator starts it) and worker status', () => {
  it('rotates a worker that is not due, under the operator login, once', async () => {
    observedContext.set('w1', 0.3);
    authority = null; // No seat authority yet: the tap's login becomes it.
    const rotation = service.rotateWorkerNow('cos', 'w1', auth);
    expect(rotation).toMatchObject({ subject: 'worker', fromChatId: 'w1', trigger: 'manual' });
    expect(seats.rotationAuthority('cos')).toMatchObject({ id: auth.id });
    // A second tap (or a tick) reuses the open rotation.
    expect(service.rotateWorkerNow('cos', 'w1', auth).id).toBe(rotation.id);
    await vi.waitFor(() => expect(deliverFlush).toHaveBeenCalledTimes(1));
  });

  it('keeps a deferred operator rotation on a manual seat, and re-flushes it (not due)', async () => {
    seats.updateSeat('cos', {
      workerRotation: { mode: 'manual', contextPercent: 65, compactions: 10 },
    });
    observedContext.set('w1', 0.3);
    const rotation = service.rotateWorkerNow('cos', 'w1', auth);
    await vi.waitFor(() => expect(deliverFlush).toHaveBeenCalledTimes(1));
    report('w1', { lastReport: 'flushed' });
    flushStates.set(derivedUuid(`${rotation.id}:flush:1`), 'settled');
    configure.mockImplementation(() => {
      throw new Error('account removed');
    });
    await service.tick();
    clock.value += 31 * MIN;
    await service.tick();
    const deferred = seats.rotation(rotation.id);
    expect(deferred.state).toBe('deferred');
    configure.mockImplementation(() => ({ account: 'same' }));
    clock.value = deferred.nextAttemptAt!;
    await service.tick();
    // Not superseded by the manual policy or by "not due": the operator asked for it.
    expect(seats.rotation(rotation.id).state).toBe('flushing');
    expect(seats.workerFlush(rotation.id)?.attempt).toBe(2);
  });

  it('refuses a seat term, and a chat that is gone, even when it has a Workers row', () => {
    const facts = ports.workers!.facts;
    ports.workers!.facts = (chatId) => ({ ...facts(chatId), chatExists: false });
    expect(() => service.rotateWorkerNow('cos', 'w1', auth)).toThrow(
      expect.objectContaining({
        code: 'worker_rotation_conflict',
        details: expect.objectContaining({ cause: 'chat_missing' }),
      }),
    );
    ports.workers!.facts = facts;
    // Defence in depth: a chat that holds a term anywhere is never flushed as a worker.
    const membership = seats.chatMembership.bind(seats);
    vi.spyOn(seats, 'chatMembership').mockImplementation((chatId) => {
      const real = membership(chatId);
      return chatId === 'w1'
        ? { ...real, memberships: [...real.memberships, { seat: 'other', role: 'term', term: 2 }] }
        : real;
    });
    expect(() => service.rotateWorkerNow('cos', 'w1', auth)).toThrow(
      expect.objectContaining({
        code: 'worker_rotation_conflict',
        details: expect.objectContaining({ cause: 'term' }),
      }),
    );
    expect(deliverFlush).not.toHaveBeenCalled();
  });

  it('reports a worker whose state cannot be read without hiding its peers', () => {
    seats.registerWorker({ seatId: 'cos', chatId: 'w2', role: 'Other', requestId: randomUUID() });
    const facts = ports.workers!.facts;
    ports.workers!.facts = (chatId) => {
      if (chatId === 'w2') throw new Error('timer list unreadable');
      return facts(chatId);
    };
    const status = service.workerStatus('cos');
    expect(status.find((row) => row.chatId === 'w1')).toMatchObject({ trigger: 'context' });
    expect(status.find((row) => row.chatId === 'w2')).toMatchObject({
      trigger: null,
      waiting: 'unavailable',
      context: null,
    });
  });

  it('computes no due items unless the policy is manual', () => {
    const facts = vi.spyOn(ports.workers!, 'facts');
    expect(service.dueWorkerItems('cos', clock.value)).toEqual({ items: [], unavailable: false });
    expect(facts).not.toHaveBeenCalled();
  });

  it('keeps readable due items and reports the source unavailable when a worker cannot be read', () => {
    seats.updateSeat('cos', {
      workerRotation: { mode: 'manual', contextPercent: 65, compactions: 10 },
    });
    seats.registerWorker({ seatId: 'cos', chatId: 'w2', role: 'Other', requestId: randomUUID() });
    const facts = ports.workers!.facts;
    ports.workers!.facts = (chatId) => {
      if (chatId === 'w2') throw new Error('timer list unreadable');
      return facts(chatId);
    };
    const result = service.dueWorkerItems('cos', clock.value);
    expect(result.unavailable).toBe(true);
    expect(result.items.map((item) => item.id)).toEqual(['worker-rotation-due:cos:w1']);
  });

  it('works for an off seat too: off only stops automatic evaluation', () => {
    seats.updateSeat('cos', {
      workerRotation: { mode: 'off', contextPercent: 65, compactions: 10 },
    });
    expect(service.rotateWorkerNow('cos', 'w1', auth).trigger).toBe('manual');
  });

  it('refuses a chat that is not a worker of the seat, and a successor that cannot launch', () => {
    expect(() => service.rotateWorkerNow('cos', 'term-1', auth)).toThrow(
      expect.objectContaining({ code: 'seat_not_found' }),
    );
    configure.mockImplementation(() => {
      throw new Error('The current term is not a Local Mac ordinary chat');
    });
    expect(() => service.rotateWorkerNow('cos', 'w1', auth)).toThrow(
      expect.objectContaining({
        code: 'worker_rotation_conflict',
        details: expect.objectContaining({ cause: 'launch_unavailable' }),
      }),
    );
    expect(deliverFlush).not.toHaveBeenCalled();
    expect(rotationOf()).toBeNull();
  });

  it('reports each worker: context, compactions, due state and its rotation', async () => {
    expect(service.workerStatus('cos')).toEqual([
      {
        chatId: 'w1',
        context: 0.9,
        compactions: null,
        compactionLimit: 10,
        trigger: 'context',
        reason: 'context 90% (rule: 65%)',
        waiting: null,
        rotation: null,
      },
    ]);
    seats.updateSeat('cos', {
      workerRotation: { mode: 'manual', contextPercent: 65, compactions: 10 },
    });
    expect(service.workerStatus('cos')[0]).toMatchObject({ trigger: null, waiting: 'manual' });
    seats.updateSeat('cos', {
      workerRotation: { mode: 'off', contextPercent: 65, compactions: 10 },
    });
    // Off: still shown (the meters), never due.
    expect(service.workerStatus('cos')[0]).toMatchObject({
      context: 0.9,
      trigger: null,
      waiting: null,
    });
  });

  it('raises one Needs you item per worker due under a manual policy, with the Rotate action', () => {
    seats.updateSeat('cos', {
      workerRotation: { mode: 'manual', contextPercent: 65, compactions: 10 },
    });
    expect(service.dueWorkerItems('cos', clock.value).items).toEqual([
      expect.objectContaining({
        id: 'worker-rotation-due:cos:w1',
        kind: 'worker_rotation_due',
        relation: 'worker',
        title: 'Worker due to rotate',
        detail: expect.stringContaining('context 90% (rule: 65%)'),
        chat: expect.objectContaining({ id: 'w1' }),
        rotate: { method: 'POST', path: '/api/seats/cos/workers/w1/rotate' },
      }),
    ]);
    // Automatic seats start it themselves: no item.
    seats.updateSeat('cos', {
      workerRotation: { mode: 'auto', contextPercent: 65, compactions: 10 },
    });
    expect(service.dueWorkerItems('cos', clock.value).items).toEqual([]);
  });

  it('asks the operator to reassign a rotated worker’s Telos item for a day (decision 6)', async () => {
    await service.tick();
    const rotation = rotationOf();
    report('w1', { lastReport: 'flushed', telosItemId: '9023449ff7a06d01' });
    flushStates.set(derivedUuid(`${rotation.id}:flush:1`), 'settled');
    await service.tick();
    const completedAt = seats.rotation(rotation.id).receipt!.completedAt;
    expect(service.dueWorkerItems('cos', clock.value).items).toEqual([
      expect.objectContaining({
        id: `worker-telos-reassign:cos:${rotation.id}`,
        kind: 'worker_telos_reassign',
        chat: expect.objectContaining({ id: 'w1-next' }),
        telos: { itemId: '9023449ff7a06d01', fromChatId: 'w1', toChatId: 'w1-next' },
        expiresAt: completedAt + 24 * HOUR,
      }),
    ]);
    expect(service.dueWorkerItems('cos', completedAt + 24 * HOUR).items).toEqual([]);
  });
});

describe('after the commit', () => {
  // Retirement (docs/features/worker-rotation.md): once the moves land, the
  // predecessor's runtime is closed so a retired chat holds no memory.
  it('closes the predecessor once its moves landed, exactly once', async () => {
    const rotation = await flushed();
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('completed');
    await service.tick();
    expect(closePredecessor).toHaveBeenCalledTimes(1);
    expect(closePredecessor).toHaveBeenCalledWith('w1', expect.stringContaining('w1-next'));
    expect(seats.rotationPlan(rotation.id).moves.predecessorClosedAt).toBe(clock.value);
    await service.tick();
    expect(closePredecessor).toHaveBeenCalledTimes(1);
  });

  it('routes peer messages and timers for the retired predecessor to the live end of its lineage', async () => {
    await flushed();
    await service.tick();
    installSeatTermGuard(seats);
    // A stale replyTo names a message in the predecessor's chat: dropped.
    expect(
      routeSeatSend({
        operation: 'send',
        recipientConversationId: 'w1',
        text: 'CI is green on #1518',
        replyTo: 'old-message',
      }),
    ).toEqual({
      operation: 'send',
      recipientConversationId: 'w1-next',
      text: 'CI is green on #1518',
    });
    expect(seats.routeRecipient('w1')).toMatchObject({ chatId: 'w1-next', forwardedFrom: 'w1' });
    // Its successor rotates too: a message to the first chat reaches the newest.
    successor = 'w1-third';
    observedContext.set('w1-next', 0.9);
    clock.value += HOUR;
    await service.tick();
    const second = seats.latestWorkerRotation('w1-next')!;
    report('w1-next', { lastReport: 'flushed' });
    flushStates.set(derivedUuid(`${second.id}:flush:1`), 'settled');
    await service.tick();
    expect(seats.rotation(second.id).state).toBe('completed');
    expect(seats.routeRecipient('w1')).toMatchObject({ chatId: 'w1-third', forwardedFrom: 'w1' });
    expect(() => assertSeatTermWritable('w1')).toThrow(/w1-third|rotated/);
  });

  it('keeps the predecessor open while its PR Watch move is pending', async () => {
    movePrWatch.mockReturnValue({ moved: [], autoFixRevoked: [], skipped: [], pending: true });
    await flushed();
    await service.tick();
    await service.tick();
    expect(closePredecessor).not.toHaveBeenCalled();
    movePrWatch.mockReturnValue({
      moved: ['sub-1'],
      autoFixRevoked: [],
      skipped: [],
      pending: false,
    });
    await service.tick();
    await service.tick();
    expect(closePredecessor).toHaveBeenCalledTimes(1);
  });

  it('never stops a running turn: a busy predecessor is closed at its next idle tick', async () => {
    await flushed();
    await service.tick();
    const observe = ports.observe;
    ports.observe = (chatId, since) => ({ ...observe(chatId, since), busy: chatId === 'w1' });
    await service.tick();
    expect(closePredecessor).not.toHaveBeenCalled();
    ports.observe = observe;
    await service.tick();
    expect(closePredecessor).toHaveBeenCalledTimes(1);
  });

  it('never closes on an unreadable observation: skips the tick and retries', async () => {
    const rotation = await flushed();
    await service.tick();
    const observe = ports.observe;
    ports.observe = (chatId, since) => {
      if (chatId === 'w1') throw new Error('runtime binding unreadable');
      return observe(chatId, since);
    };
    await service.tick();
    expect(closePredecessor).not.toHaveBeenCalled();
    expect(seats.rotationPlan(rotation.id).moves.predecessorClosedAt ?? null).toBeNull();
    ports.observe = observe;
    await service.tick();
    expect(closePredecessor).toHaveBeenCalledTimes(1);
  });

  it('records a predecessor that is gone as closed without touching it (no stub session)', async () => {
    const rotation = await flushed();
    await service.tick();
    const facts = ports.workers!.facts;
    ports.workers!.facts = (chatId) => ({ ...facts(chatId), chatExists: chatId !== 'w1' });
    await service.tick();
    expect(closePredecessor).not.toHaveBeenCalled();
    expect(seats.rotationPlan(rotation.id).moves.predecessorClosedAt).toBe(clock.value);
  });

  it('retries a failed close on the next tick without recording it closed', async () => {
    const rotation = await flushed();
    await service.tick();
    closePredecessor.mockImplementationOnce(() => {
      throw new Error('registry unavailable');
    });
    await service.tick();
    expect(seats.rotationPlan(rotation.id).moves.predecessorClosedAt ?? null).toBeNull();
    await service.tick();
    expect(closePredecessor).toHaveBeenCalledTimes(2);
    expect(seats.rotationPlan(rotation.id).moves.predecessorClosedAt).toBe(clock.value);
  });

  it('retries a pending PR Watch move each tick and opens an Incident after 30 min', async () => {
    movePrWatch.mockReturnValue({ moved: [], autoFixRevoked: [], skipped: [], pending: true });
    const rotation = await flushed();
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('completed');
    clock.value += 31 * MIN;
    await service.tick();
    expect(
      incidents().find((row) => row.key === `seat-pr-watch-${rotation.handoverId}`)?.data,
    ).toMatchObject({ status: 'open' });
    movePrWatch.mockReturnValue({
      moved: ['sub-1'],
      autoFixRevoked: [],
      skipped: [],
      pending: false,
    });
    await service.tick();
    expect(movePrWatch).toHaveBeenLastCalledWith('w1', 'w1-next');
    expect(
      incidents().find((row) => row.key === `seat-pr-watch-${rotation.handoverId}`)?.data.status,
    ).toBe('resolved');
  });

  it("resolves a stale flush's Incident at the successor's first own row write", async () => {
    await service.tick();
    const rotation = rotationOf();
    flushStates.set(derivedUuid(`${rotation.id}:flush:1`), 'settled');
    await service.tick();
    await service.tick();
    const key = `worker-rotation-${rotation.handoverId}`;
    expect(incidents().find((row) => row.key === key)?.data.status).toBe('open');
    report('w1-next', { lastReport: 'checked remote heads' });
    await service.tick();
    expect(incidents().find((row) => row.key === key)?.data.status).toBe('resolved');
  });

  it('copies the merge-queue rows to the successor in the commit (no row closes)', async () => {
    seats.append({
      seatId: 'cos',
      ledger: 'merge_queue',
      chatId: PR_WATCH_AUTHOR,
      system: PR_WATCH_AUTHOR,
      expectedRevision: seats.ledger('cos', 'merge_queue').revision,
      requestId: randomUUID(),
      source: 'PR Watch',
      entries: [
        {
          key: 'dimakis/mitzo#1518',
          data: {
            pr: { repo: 'dimakis/mitzo', number: 1518 },
            gate: 'waiting',
            gateReady: false,
            ownerChatId: 'w1',
            order: 8,
          },
        },
      ],
    });
    await flushed();
    await service.tick();
    expect(seats.ledger('cos', 'merge_queue').entries[0]?.data).toMatchObject({
      ownerChatId: 'w1-next',
      order: 8,
    });
  });
});
