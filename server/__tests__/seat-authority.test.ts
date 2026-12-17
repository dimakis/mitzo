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
  type SeatAuthorityPorts,
} from '../seat-authority.js';
import { SeatStore } from '../seat-store.js';
import { SessionPromptError, SessionPromptStore } from '../session-prompt-store.js';
import { SessionPromptService } from '../session-prompt-service.js';

const HOUR = 3_600_000;
const cleanup: Array<() => void> = [];
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn()),
);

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
  it('treats a check-in timer login as consent, like the pinned login', () => {
    expect(
      resolveSeatAuthority(ports({ timerAuths: () => [expired], newest: () => newer }), 'cos', [
        'a',
      ]).auth,
    ).toEqual(newer);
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
    const items = () =>
      seatAuthorityItems({
        seats,
        seatId: 'cos',
        now: clock.value,
        resolve: (id, chats) =>
          resolveSeatAuthority(
            {
              pinned: (s) => seats.rotationAuthority(s),
              timerAuths: () => [],
              newest: operator.newest,
              isCurrent: operator.isCurrent,
            },
            id,
            chats,
          ),
      });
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
    service.setSeatHooks({
      route: () => null,
      checkIn: () => 'deliver',
      // The runtime resolves this only for a current seat term (seat-rotation-runtime).
      checkInLogin: (chatId) => (chatId === 'term-1' ? operator.newest() : undefined),
    });
    const create = (sessionId: string, auth: AuthSession, seatCheckIn: boolean) =>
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
        null,
      );
    return { store, service, port, operator, clock, create };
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
});
