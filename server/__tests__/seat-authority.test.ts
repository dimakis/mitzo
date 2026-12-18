import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthSession } from '../interactive-auth-core.js';
import {
  resolveSeatAuthority,
  SEAT_AUTHORITY_WARNING_MS,
  seatAuthorityItems,
  seatAuthorityPorts,
  seatOwnsTimer,
  type SeatAuthorityPorts,
} from '../seat-authority.js';
import { needsYouView } from '../seat-needs-you.js';
import { SeatStore } from '../seat-store.js';
import {
  SessionPromptError,
  SessionPromptStore,
  TIMER_LOGIN_REFUSALS,
  type SeatCheckInCandidate,
} from '../session-prompt-store.js';
import { SessionPromptService } from '../session-prompt-service.js';

const promptWarn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) =>
      module === 'session-prompts'
        ? { ...actual.createLogger(module), warn: promptWarn }
        : actual.createLogger(module),
  };
});

const HOUR = 3_600_000;
const cleanup: Array<() => void> = [];
afterEach(() => {
  promptWarn.mockClear();
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
});

/** Logins of one operator: current unless expired or revoked. */
function logins(now: () => number) {
  const revoked = new Set<string>();
  let newest: AuthSession | undefined;
  return {
    revoked,
    signIn(auth: AuthSession | undefined) {
      newest = auth;
    },
    isCurrent: (auth: AuthSession) => auth.expiresAt > now() && !revoked.has(auth.id),
    // Same contract as newestOperatorSession: never expired or revoked.
    newest: () =>
      newest && newest.expiresAt > now() && !revoked.has(newest.id) ? newest : undefined,
  };
}

/** A seat whose only term chat is term-1. */
const oneTerm = {
  terms: () => [{ chatId: 'term-1' }],
  predecessors: () => [{ chatId: 'by-hand' }],
} as unknown as Pick<SeatStore, 'terms' | 'predecessors' | 'rotationAuthority'>;

describe('resolveSeatAuthority', () => {
  const now = 1_000_000_000;
  const ports = (input: Partial<SeatAuthorityPorts>): SeatAuthorityPorts => ({
    pinned: () => null,
    timerAuths: () => [],
    newest: () => undefined,
    isCurrent: (auth) => auth.expiresAt > now,
    ...input,
  });
  const expired = { id: 'pinned', expiresAt: now - 1 };
  const newer = { id: 'newer', expiresAt: now + 70 * HOUR };

  it('acts under the newest current login when the pinned consent login expired', () => {
    expect(
      resolveSeatAuthority(ports({ pinned: () => expired, newest: () => newer }), 'cos', ['a']),
    ).toEqual({ consented: true, auth: newer });
  });
  it('has no authority with only expired or revoked logins', () => {
    const revoked = { id: 'revoked', expiresAt: now + HOUR };
    expect(
      resolveSeatAuthority(
        ports({
          pinned: () => expired,
          timerAuths: () => [revoked],
          isCurrent: (auth) => auth.expiresAt > now && auth.id !== 'revoked',
        }),
        'cos',
        ['a'],
      ),
    ).toEqual({ consented: true, auth: null });
  });
  it('grants nothing to a login when the operator never enabled the seat', () => {
    expect(resolveSeatAuthority(ports({ newest: () => newer }), 'cos', ['a'])).toEqual({
      consented: false,
      auth: null,
    });
  });
  it('counts only timers the operator or a seat term created as consent', () => {
    const timer = (createdBy: 'user' | 'agent', sourceSessionId: string | null) => ({
      auth: expired,
      createdBy,
      sourceSessionId,
    });
    const resolve = (timers: ReturnType<typeof timer>[]) =>
      resolveSeatAuthority(
        seatAuthorityPorts({
          seats: { ...oneTerm, rotationAuthority: () => null },
          timers: () => timers,
          newest: () => newer,
          isCurrent: (auth) => auth.expiresAt > now,
        }),
        'cos',
        ['term-1'],
      ).auth;
    expect(resolve([timer('user', null)])).toEqual(newer);
    expect(resolve([timer('agent', 'term-1')])).toEqual(newer);
    // A predecessor that held the role before the seat existed is lineage too.
    expect(resolve([timer('agent', 'by-hand')])).toEqual(newer);
    // A worker (or any other chat) scheduling into the term grants nothing.
    expect(resolve([timer('agent', 'worker-1')])).toBeNull();
    expect(resolve([timer('agent', null)])).toBeNull();
  });
});

describe('seatAuthorityItems', () => {
  function seat() {
    const root = mkdtempSync(join(tmpdir(), 'seat-authority-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const clock = { value: Date.UTC(2026, 11, 17, 12) };
    const seats = new SeatStore(join(root, 'seats.db'), () => clock.value);
    cleanup.push(() => seats.close());
    seats.createSeat({ id: 'cos', title: 'Mitzo', telosItemId: 'item0001' });
    seats.startTerm({
      seatId: 'cos',
      chatId: 'term-1',
      reason: 'bound by operator',
      expectedTerm: 0,
      requestId: randomUUID(),
    });
    const operator = logins(() => clock.value);
    const resolve = (id: string, chats: string[]) =>
      resolveSeatAuthority(
        seatAuthorityPorts({
          seats,
          timers: () => [],
          newest: operator.newest,
          isCurrent: operator.isCurrent,
        }),
        id,
        chats,
      );
    const items = () => seatAuthorityItems({ seats, seatId: 'cos', now: clock.value, resolve });
    return { seats, clock, operator, items };
  }

  it('warns before seat authority lapses, names the time left, and clears on a newer login', () => {
    const f = seat();
    const login = { id: 'login-1', expiresAt: f.clock.value + 72 * HOUR };
    f.seats.setRotationAuthority('cos', login);
    f.operator.signIn(login);
    expect(f.items()).toEqual([]);
    f.clock.value = login.expiresAt - SEAT_AUTHORITY_WARNING_MS + 1;
    expect(f.items()).toEqual([
      expect.objectContaining({
        id: 'seat-authority:cos',
        kind: 'seat_authority',
        title: 'Seat automation stops in 12 h unless you sign in',
        relation: 'seat',
        chat: expect.objectContaining({ id: 'term-1' }),
        expiresAt: login.expiresAt,
      }),
    ]);
    f.clock.value = login.expiresAt - 90 * 60_000;
    expect(f.items()[0]!.title).toBe('Seat automation stops in 90 min unless you sign in');
    // The operator signs in again on another device: no warning.
    f.operator.signIn({ id: 'login-2', expiresAt: f.clock.value + 72 * HOUR });
    expect(f.items()).toEqual([]);
  });

  it('says seat automation stopped when no login is current (signed out everywhere)', () => {
    const f = seat();
    const login = { id: 'login-1', expiresAt: f.clock.value + 72 * HOUR };
    f.seats.setRotationAuthority('cos', login);
    f.operator.signIn(login);
    f.operator.revoked.add('login-1');
    expect(f.items()).toEqual([
      expect.objectContaining({
        kind: 'seat_authority',
        title: 'Seat automation stopped: sign in to Mitzo',
        expiresAt: null,
      }),
    ]);
  });

  it('shows nothing for a seat the operator never enabled', () => {
    const f = seat();
    f.operator.signIn({ id: 'login-1', expiresAt: f.clock.value + HOUR });
    expect(f.items()).toEqual([]);
  });

  it('keeps Needs you readable and marks seat sign-in unavailable when its source fails', () => {
    const f = seat();
    const view = needsYouView({
      seatId: 'cos',
      seats: f.seats,
      inbox: { reconcile: () => undefined, store: { inboxFeed: () => ({ items: [], total: 0 }) } },
      sessionTitle: () => undefined,
      authorityItems: () => {
        throw new Error('prompt store unreadable');
      },
      now: f.clock.value,
    } as Parameters<typeof needsYouView>[0]);
    expect(view.items).toEqual([]);
    expect(view.unavailable).toEqual(['seat_authority']);
  });
});

describe('seat check-in timers', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'seat-checkin-login-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const store = new SessionPromptStore(join(root, 'events.db'));
    cleanup.push(() => store.close());
    const clock = { value: Date.now() };
    const operator = logins(() => clock.value);
    const port = {
      authorized: vi.fn((auth: AuthSession) => operator.isCurrent(auth)),
      inspect: vi.fn(async () => ({ busy: false })),
      deliver: vi.fn(async (_delivery: unknown, _signal: AbortSignal, current: () => void) => {
        current();
      }),
      receipt: vi.fn(() => 'absent' as const),
      close: vi.fn(),
    };
    const service = new SessionPromptService(store, port);
    cleanup.push(() => service.close());
    const checkInLogin = vi.fn((timer: SeatCheckInCandidate): AuthSession | undefined =>
      // As the runtime: only the current term's own check-ins.
      timer.sessionId === 'term-1' && seatOwnsTimer(oneTerm, 'cos', timer)
        ? operator.newest()
        : undefined,
    );
    service.setSeatHooks({ route: () => null, checkIn: () => 'deliver', checkInLogin });
    const create = (
      sessionId: string,
      auth: AuthSession,
      seatCheckIn: boolean,
      source: string | null = 'term-1',
    ) =>
      service.create(
        {
          requestId: randomUUID(),
          sessionId,
          prompt: 'Check in',
          intervalMinutes: 30,
          startImmediately: true,
          maxRuns: null,
          ...(seatCheckIn ? { seatCheckIn: true } : {}),
        },
        auth,
        'agent',
        source,
      );
    const isCurrent = (auth: AuthSession) => operator.isCurrent(auth);
    return { store, service, port, operator, clock, create, checkInLogin, isCurrent };
  }

  it('blocks on a lapsed login, then resumes by itself under a newer login', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60_000 };
    f.operator.signIn(first);
    const checkIn = await f.create('term-1', first, true);
    const reminder = await f.create('term-1', first, false);
    // The first login is revoked (or expires) and no other login exists yet.
    f.operator.revoked.add('login-1');
    await f.service.tick();
    expect(f.port.deliver).not.toHaveBeenCalled();
    expect(f.store.get(checkIn.id)).toMatchObject({
      status: 'blocked',
      lastError: 'Timer authorization expired or was revoked. Sign in and resume the timer.',
    });
    expect(f.store.get(reminder.id)).toMatchObject({ status: 'blocked' });
    // The operator signs in again on any device.
    f.operator.signIn({ id: 'login-2', expiresAt: f.clock.value + 72 * HOUR });
    await f.service.tick();
    expect(f.store.get(checkIn.id)).toMatchObject({ status: 'active', runCount: 1 });
    expect(f.port.deliver).toHaveBeenCalledTimes(1);
    expect(f.port.deliver.mock.calls[0]![0]).toMatchObject({
      timerId: checkIn.id,
      auth: { id: 'login-2' },
    });
    // An ordinary agent timer keeps the login it was created under.
    expect(f.store.get(reminder.id)).toMatchObject({ status: 'blocked' });
  });

  it('moves an active check-in to the newest login before it is refused', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const checkIn = await f.create('term-1', first, true);
    f.operator.signIn({ id: 'login-2', expiresAt: f.clock.value + 72 * HOUR });
    f.clock.value = first.expiresAt + 1; // Plain expiry with a newer login present.
    await f.service.tick();
    expect(f.store.get(checkIn.id)).toMatchObject({ status: 'active', runCount: 1 });
    expect(f.port.deliver.mock.calls[0]![0]).toMatchObject({ auth: { id: 'login-2' } });
  });

  it('never renews a seat check-in another chat scheduled into the term', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const planted = await f.create('term-1', first, true, 'worker-1');
    f.operator.signIn({ id: 'login-2', expiresAt: f.clock.value + 72 * HOUR });
    f.clock.value = first.expiresAt + 1;
    await f.service.tick();
    expect(f.store.get(planted.id)).toMatchObject({ status: 'blocked' });
    expect(f.port.deliver).not.toHaveBeenCalled();
  });

  it('leaves a check-in blocked for another reason blocked', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const checkIn = await f.create('term-1', first, true);
    f.port.inspect.mockRejectedValueOnce(new SessionPromptError('This chat was stopped.', 409));
    await f.service.tick();
    expect(f.store.get(checkIn.id)).toMatchObject({ status: 'blocked' });
    f.operator.signIn({ id: 'login-2', expiresAt: f.clock.value + 72 * HOUR });
    f.clock.value = first.expiresAt + 1;
    await f.service.tick();
    expect(f.store.get(checkIn.id)).toMatchObject({
      status: 'blocked',
      lastError: 'This chat was stopped.',
    });
    expect(f.port.deliver).not.toHaveBeenCalled();
  });

  it('keeps a queued check-in’s identity under the new login and timer revision', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const checkIn = await f.create('term-1', first, true);
    const [queued] = f.store.due();
    f.clock.value = first.expiresAt + 1;
    const to = { id: 'login-2', expiresAt: f.clock.value + 72 * HOUR };
    expect(f.store.seatCheckInRenewalCandidates(f.isCurrent).map((c) => c.timerId)).toEqual([
      checkIn.id,
    ]);
    expect(f.store.renewSeatCheckInLogin(checkIn.id, to, f.isCurrent)).toMatchObject({
      resumed: false,
      to: { id: 'login-2' },
    });
    const timer = f.store.get(checkIn.id);
    expect(f.store.delivery(queued!.id)).toMatchObject({
      id: queued!.id,
      state: 'pending',
      auth: { id: 'login-2' },
      timerRevision: timer.revision,
    });
  });

  it('never re-identifies a dispatching or uncertain check-in', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const checkIn = await f.create('term-1', first, true);
    const [queued] = f.store.due();
    expect(f.store.claim(queued!.id, 'term-1')).toBe(true);
    f.clock.value = first.expiresAt + 1;
    const to = { id: 'login-2', expiresAt: f.clock.value + 72 * HOUR };
    expect(f.store.seatCheckInRenewalCandidates(f.isCurrent)).toEqual([]);
    expect(f.store.renewSeatCheckInLogin(checkIn.id, to, f.isCurrent)).toBeNull();
    f.store.finish(queued!.id, 'uncertain', 'Interrupted.');
    expect(f.store.renewSeatCheckInLogin(checkIn.id, to, f.isCurrent)).toBeNull();
    expect(f.store.delivery(queued!.id)).toMatchObject({ auth: { id: 'login-1' } });
  });

  it('resumes a check-in blocked by its login before the lapse was recorded', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const checkIn = await f.create('term-1', first, true);
    const [queued] = f.store.due();
    // Blocked by an earlier release: its refusal message, no loginLapsed flag.
    f.store.finish(queued!.id, 'failed', TIMER_LOGIN_REFUSALS[0]!);
    expect(f.store.get(checkIn.id)).toMatchObject({ status: 'blocked' });
    f.clock.value = first.expiresAt + 1;
    const to = { id: 'login-2', expiresAt: f.clock.value + 72 * HOUR };
    expect(f.store.renewSeatCheckInLogin(checkIn.id, to, f.isCurrent)).toMatchObject({
      resumed: true,
    });
    expect(f.store.get(checkIn.id)).toMatchObject({ status: 'active', lastError: null });
  });

  it('logs a failing renewal once per cause and keeps other timers renewing', async () => {
    const f = fixture();
    const first = { id: 'login-1', expiresAt: f.clock.value + 60 * 60_000 };
    f.operator.signIn(first);
    const broken = await f.create('term-1', first, true);
    const healthy = await f.create('term-1', first, true);
    f.operator.signIn({ id: 'login-2', expiresAt: f.clock.value + 72 * HOUR });
    f.clock.value = first.expiresAt + 1;
    f.checkInLogin.mockImplementation((timer) => {
      if (timer.timerId === broken.id) throw new Error('SQLITE_IOERR');
      return f.operator.newest();
    });
    // Busy recipient: nothing is dispatched, so only the renewal pass runs.
    f.port.inspect.mockResolvedValue({ busy: true });
    await f.service.tick();
    await f.service.tick();
    const failures = promptWarn.mock.calls.filter(
      ([, fields]) => (fields as { code?: string }).code === 'seat_checkin_renew_failed',
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]![1]).toMatchObject({ timerId: broken.id, cause: 'Error: SQLITE_IOERR' });
    expect(f.store.get(healthy.id)).toMatchObject({ status: 'active' });
    expect(
      f.store
        .timerConsents('term-1')
        .map((c) => c.auth.id)
        .sort(),
    ).toEqual(['login-1', 'login-2']);
  });
});
