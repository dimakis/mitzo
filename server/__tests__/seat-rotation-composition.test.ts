import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskFloorReading } from '@mitzo/protocol';
import type { AuthSession } from '../interactive-auth-core.js';
import { DiskSpaceFloorError } from '../disk-guard.js';
import type { EventStore } from '../event-store.js';
import { resolveSeatAuthority, seatAuthorityItems, seatAuthorityPorts } from '../seat-authority.js';
import { createSeatRotationRuntime } from '../seat-rotation-runtime.js';
import { createSeatRuntimeViews } from '../seat-runtime-views.js';
import { SeatStore } from '../seat-store.js';
import type { SessionLaunchPort } from '../session-launch-service.js';
import { SessionPromptService, type SessionPromptPort } from '../session-prompt-service.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';

/**
 * createSeatRotationRuntime as app.ts composes it: the operator's newest login
 * (seat-authority.md), the disk floor (cos-seat.md, "Disk floor") and the
 * runtime's compaction point (worker-rotation.md) meet only here. Each is
 * tested on its own elsewhere; this proves that none is left unwired. The seat
 * and prompt stores are real; chat events, the launch owner and logins are not.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const GiB = 1024 ** 3;
/** Agent SDK 0.3.354 compacts a 1M chat here. */
const COMPACTS_AT = 367_000;

let dir: string;
let seats: SeatStore;
let store: SessionPromptStore;
let prompts: SessionPromptService;
let runtime: ReturnType<typeof createSeatRotationRuntime>;
let newest: AuthSession | undefined;
let disk: DiskFloorReading;
let refuseSpace: boolean;
let chats: Map<string, { tokens: number; phase: string }>;
let live: Set<string>;
let port: { [K in 'authorized' | 'inspect' | 'deliver' | 'receipt' | 'close']: unknown } & {
  deliver: ReturnType<typeof vi.fn<SessionPromptPort['deliver']>>;
};
let launchStart: ReturnType<typeof vi.fn<SessionLaunchPort['start']>>;

const isCurrent = (auth: AuthSession) => auth.expiresAt > Date.now();
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  dir = mkdtempSync(join(tmpdir(), 'seat-rotation-composition-'));
  seats = new SeatStore(join(dir, 'seats.db'), () => Date.now());
  store = new SessionPromptStore(join(dir, 'events.db'));
  seats.createSeat({ id: 'cos', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
  seats.registerWorker({ seatId: 'cos', chatId: 'w1', role: 'builder', requestId: randomUUID() });
  // The operator's consent login; it expires before anything below is due.
  seats.setRotationAuthority('cos', { id: 'consent', expiresAt: Date.now() + HOUR });
  chats = new Map([
    ['term-1', { tokens: 10_000, phase: 'TERMINAL' }],
    ['w1', { tokens: 10_000, phase: 'TERMINAL' }],
  ]);
  live = new Set(chats.keys());
  disk = { freeBytes: 100 * GiB, floorBytes: 20 * GiB, belowFloor: false };
  refuseSpace = false;
  port = {
    authorized: isCurrent,
    inspect: async () => ({ busy: false }),
    deliver: vi.fn<SessionPromptPort['deliver']>(async () => undefined),
    receipt: () => 'absent',
    close: () => undefined,
  };
  prompts = new SessionPromptService(store, port as unknown as SessionPromptPort);
  launchStart = vi.fn<SessionLaunchPort['start']>(async (_record, _authority, prepared) => {
    live.add('successor');
    chats.set('successor', { tokens: 0, phase: 'TERMINAL' });
    prepared('successor', 'preparation');
  });
  runtime = createSeatRotationRuntime({
    seats,
    events: chatEvents(),
    registry: {
      findBySessionId: (id: string) => (live.has(id) ? { clientId: `client-${id}` } : undefined),
      abort: vi.fn(),
    } as never,
    prompts,
    sink: () => ({ id: 'b'.repeat(32), revision: 1, sha256: 'c'.repeat(64) }),
    items: fakeSeatTelosItems(),
    needsYou: (seatId, scope) => views().needsYou(seatId, scope),
    accounts: () => ({ resume: (binding) => binding }),
    launchPort: async () =>
      ({
        assertSpace: async () => {
          if (refuseSpace) throw new DiskSpaceFloorError('workspace', GiB, 20 * GiB);
        },
        start: launchStart,
        // A retry resumes the attempt that admitted nothing, like the real owner.
        canResume: async () => undefined,
        resume: launchStart,
        inspect: async () =>
          launchStart.mock.calls.length
            ? { accepted: true, childSessionId: 'successor' }
            : { accepted: false, uncertain: true },
      }) as unknown as SessionLaunchPort,
    bindOperator: () => () => undefined,
    isLoginCurrent: isCurrent,
    diskFloor: () => disk,
    operatorLogin: () => newest,
    changed: () => undefined,
    workerRotation: true,
  });
  prompts.setSeatHooks(runtime.hooks);
  advance(3 * HOUR); // Past the minimum ages; the consent login has expired.
  newest = { id: 'newest', expiresAt: Date.now() + 72 * HOUR };
});
afterEach(async () => {
  runtime.service.close();
  await prompts.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

/** The reads the runtime makes of a Local Mac Claude chat. */
function chatEvents() {
  return {
    getSession: (id: string) => {
      const chat = chats.get(id);
      return (
        chat && {
          sessionId: id,
          mode: 'auto',
          executionPhase: chat.phase,
          executionUpdatedAt: Date.now(),
          updatedAt: Date.now(),
          selectedModel: 'claude-opus-5-6',
          accountBinding: { model: 'claude-opus-5-6' },
          agentProfile: { profileId: 'default-mitzo', revision: 1 },
        }
      );
    },
    getSessionRuntimeBinding: () => ({
      version: 2,
      account: {
        accountId: 'personal',
        provider: 'anthropic-claude',
        profileRevision: '1',
      },
      harness: { implementation: 'claude-sdk' },
      execution: { location: 'local', targetId: 'mac' },
    }),
    getLatestEvent: (id: string, type: string) =>
      type === 'token_update'
        ? {
            createdAt: Date.now(),
            payload: {
              agentContext: chats.get(id)?.tokens ?? 0,
              tokenLimits: {
                model: 'claude-opus-5-6',
                source: 'runtime',
                stale: false,
                contextWindow: 1_000_000,
                autoCompactThreshold: COMPACTS_AT,
                checkedAt: Date.now(),
              },
            },
          }
        : null,
    getEventsOfType: () => [],
    hasUncertainOrdinaryCommand: () => false,
    hasPendingOrdinaryLocalVertexCommand: () => false,
    getSendCommand: () => undefined,
    upsertSession: vi.fn(),
    prMonitor: {
      find: () => undefined,
      // A running Watch makes the worker eligible to rotate.
      list: (_operator: string, id: string) =>
        id === 'w1' ? [{ subscription: { lifecycle: 'watching' } }] : [],
      moveConversation: () => ({ moved: [], autoFixRevoked: [], skipped: [] }),
    },
  } as unknown as EventStore;
}

/** The seat views with both rotation sources, as app.ts wires them. */
function views(failing?: 'authority' | 'rotation') {
  const authority = seatAuthorityPorts({
    seats,
    timers: (chatId) => store.timerConsents(chatId),
    newest: () => newest,
    isCurrent,
  });
  return createSeatRuntimeViews({
    seats,
    runtime: {
      activity: () => undefined,
      activities: () => [],
      session: () => undefined,
      context: () => null,
    },
    inbox: { reconcile() {}, store: { inboxFeed: () => ({ items: [], total: 0 }) } },
    sessionTitle: () => undefined,
    watchCurrent: () => true,
    watches: () => [],
    liveTimers: () => 1,
    rotationItems: (seatId, now) => {
      if (failing === 'rotation') throw new Error('worker state unreadable');
      return runtime.service.dueWorkerItems(seatId, now);
    },
    authorityItems: (seatId, now) => {
      if (failing === 'authority') throw new Error('logins unreadable');
      return seatAuthorityItems({
        seats,
        seatId,
        now,
        resolve: (id, chatIds) => resolveSeatAuthority(authority, id, chatIds),
      });
    },
  });
}

const flushes = () => store.deliveries().filter((delivery) => delivery.kind === 'rotation');
const incidentCauses = () =>
  seats.ledger('cos', 'incidents').entries.map((row) => String(row.data.cause ?? ''));
/** 65% of the compaction point; far under 65% of the 1M window. */
const due = (chatId: string) => (chats.get(chatId)!.tokens = Math.ceil(COMPACTS_AT * 0.66));

describe('the composed seat rotation runtime', () => {
  it('flushes a worker at 65% of its compaction point, under the newest login', async () => {
    chats.get('w1')!.tokens = Math.floor(COMPACTS_AT * 0.64);
    await runtime.service.tick();
    expect(flushes()).toEqual([]);
    due('w1');
    await runtime.service.tick();
    expect(flushes()).toMatchObject([{ recipientSessionId: 'w1', state: 'pending' }]);
    await prompts.tick();
    // The consent login has expired: only the newest one is authorized to deliver.
    expect(port.deliver).toHaveBeenCalledTimes(1);
  });

  it('flushes nothing without a current login', async () => {
    newest = undefined;
    due('w1');
    await runtime.service.tick();
    expect(flushes()).toEqual([]);
    expect(incidentCauses()).toEqual([expect.stringContaining('login_required')]);
  });

  it('flushes nothing while free disk is below the floor', async () => {
    disk = { freeBytes: GiB, floorBytes: 20 * GiB, belowFloor: true };
    due('w1');
    await runtime.service.tick();
    expect(flushes()).toEqual([]);
    expect(seats.workerHold('w1')).toBeFalsy();
    expect(incidentCauses()).toEqual([expect.stringContaining('launch_no_space')]);
  });

  it('launches a new term under the newest login, and only once the disk check passes', async () => {
    due('term-1');
    refuseSpace = true;
    await runtime.service.tick();
    expect(launchStart).not.toHaveBeenCalled();
    expect(seats.openRotation('cos')!.lastError).toMatchObject({ code: 'launch_no_space' });
    expect(seats.seat('cos').currentTerm!.chatId).toBe('term-1');
    refuseSpace = false;
    vi.setSystemTime(seats.openRotation('cos')!.nextAttemptAt! + 1);
    await runtime.service.tick();
    expect(launchStart).toHaveBeenCalledTimes(1);
    expect(launchStart.mock.calls[0]![1].authSessionId).toBe('newest');
    expect(seats.seat('cos').currentTerm!.chatId).toBe('successor');
  });

  it('launches no successor until the worker’s flush turn has provably ended', async () => {
    due('w1');
    await runtime.service.tick();
    await prompts.tick();
    expect(store.delivery(flushes()[0]!.id).state).toBe('accepted');
    // Accepted, but its turn lost its runtime: stuck is not idle.
    chats.get('w1')!.phase = 'RUNNING';
    live.delete('w1');
    advance(MIN);
    await runtime.service.tick();
    expect(launchStart).not.toHaveBeenCalled();
    chats.get('w1')!.phase = 'TERMINAL';
    advance(MIN);
    await runtime.service.tick();
    expect(launchStart).toHaveBeenCalledTimes(1);
    expect(launchStart.mock.calls[0]![1].authSessionId).toBe('newest');
  });

  it('moves the term’s own check-in to the newest login, and no other chat’s timer', async () => {
    const consent = { id: 'consent', expiresAt: Date.now() + 1 };
    const checkIn = (sessionId: string) =>
      store.create(
        {
          requestId: randomUUID(),
          sessionId,
          prompt: 'Seat check-in',
          intervalMinutes: 30,
          startImmediately: false,
          maxRuns: null,
          seatCheckIn: true,
        },
        consent,
        'agent',
        sessionId,
      );
    checkIn('term-1');
    checkIn('w1');
    advance(MIN);
    await prompts.tick();
    expect(store.timerConsents('term-1').map((timer) => timer.auth.id)).toEqual(['newest']);
    expect(store.timerConsents('w1').map((timer) => timer.auth.id)).toEqual(['consent']);
  });

  it('offers no dismissal for a worker due to rotate: its context use changes between reads', () => {
    seats.updateSeat('cos', {
      workerRotation: { mode: 'manual', contextPercent: 65 },
      expectedRevision: seats.seat('cos').revision,
    });
    const read = () =>
      views()
        .needsYou('cos', 'seat')
        .items.find((item) => item.kind === 'worker_rotation_due')!;
    due('w1');
    const first = read();
    chats.get('w1')!.tokens = Math.ceil(COMPACTS_AT * 0.7);
    advance(MIN);
    const second = read();
    expect(second.id).toBe(first.id);
    expect(second.detail).not.toBe(first.detail);
    expect([first.fingerprint, second.fingerprint]).toEqual([undefined, undefined]);
  });

  it('shows the sign-in and worker rotation items side by side; one failing source keeps the other', () => {
    seats.updateSeat('cos', {
      workerRotation: { mode: 'manual', contextPercent: 65 },
      expectedRevision: seats.seat('cos').revision,
    });
    due('w1');
    newest = { id: 'newest', expiresAt: Date.now() + 5 * HOUR };
    const read = (failing?: 'authority' | 'rotation') => {
      const view = views(failing).needsYou('cos', 'seat');
      return { kinds: view.items.map((item) => item.kind).sort(), unavailable: view.unavailable };
    };
    expect(read().kinds).toEqual(['seat_authority', 'worker_rotation_due']);
    expect(read('authority')).toEqual({
      kinds: ['worker_rotation_due'],
      unavailable: ['seat_authority'],
    });
    expect(read('rotation')).toEqual({
      kinds: ['seat_authority'],
      unavailable: ['worker_rotation'],
    });
  });
});
