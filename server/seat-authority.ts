import type { NeedsYouItem } from '@mitzo/protocol';
import type { AuthSession } from './interactive-auth-core.js';
import type { SeatStore } from './seat-store.js';
import type { SessionTimerConsent } from './session-prompt-store.js';

/**
 * Seat automation authority (docs/features/seat-authority.md).
 *
 * The seat's consent record says the operator enabled its automatic work: the
 * login pinned when they created, bound or started the seat
 * (`seat_rotation_authority`), or the login behind a live timer in the seat's
 * chats that the operator or one of the seat's term chats created
 * (seatOwnsTimer). That record is consent, not the identity used to act.
 *
 * Term rotation, worker rotation (launch and flush) and seat check-ins share
 * this authority: worker rotation is seat automation too, under the operator's
 * approval of the worker's registration.
 *
 * Seat work acts under the newest current login of the same operator: the
 * verified `user` subject, never expired or revoked (`newestOperatorSession`,
 * shared with PR Watch renewal). A consent login that merely expired therefore
 * no longer stops the seat while a newer login exists. Revoked logins are never
 * used, so signing out everywhere leaves no current login and stops the seat
 * until the operator signs in again.
 */
export interface SeatAuthorityPorts {
  /** The login pinned as the seat's rotation consent, if any. */
  pinned(seatId: string): AuthSession | null;
  /** Logins behind the seat's own live timers in a chat (seatOwnsTimer). */
  timerAuths(seatId: string, chatId: string): AuthSession[];
  /** The operator's newest current login (any device), if any. */
  newest(): AuthSession | undefined;
  /** Not expired and not revoked, with durable revocation authority. */
  isCurrent(auth: AuthSession): boolean;
}

/**
 * A timer is the seat's own consent when the operator created it or a chat of
 * the seat's term lineage did: any current or former term, or a predecessor
 * that held the role before the seat existed. Rotation moves a term's own
 * check-in with its source (retargetSession), and a former term still counts,
 * so a check-in keeps its consent across rotations. A timer any other chat
 * scheduled, even into a term chat or flagged `seatCheckIn`, grants nothing.
 */
export function seatOwnsTimer(
  seats: Pick<SeatStore, 'terms' | 'predecessors'>,
  seatId: string,
  timer: Pick<SessionTimerConsent, 'createdBy' | 'sourceSessionId'>,
): boolean {
  if (timer.createdBy === 'user') return true;
  const source = timer.sourceSessionId;
  if (!source) return false;
  return (
    seats.terms(seatId).some((term) => term.chatId === source) ||
    seats.predecessors(seatId).some((predecessor) => predecessor.chatId === source)
  );
}

/** The production ports over the seat store and a chat's timers. */
export function seatAuthorityPorts(input: {
  seats: Pick<SeatStore, 'rotationAuthority' | 'terms' | 'predecessors'>;
  timers(chatId: string): SessionTimerConsent[];
  newest(): AuthSession | undefined;
  isCurrent(auth: AuthSession): boolean;
}): SeatAuthorityPorts {
  return {
    pinned: (seatId) => input.seats.rotationAuthority(seatId),
    timerAuths: (seatId, chatId) =>
      input
        .timers(chatId)
        .filter((timer) => seatOwnsTimer(input.seats, seatId, timer))
        .map((timer) => timer.auth),
    newest: input.newest,
    isCurrent: input.isCurrent,
  };
}

export interface SeatAuthority {
  /** The operator enabled this seat's automatic work (a consent record exists). */
  consented: boolean;
  /** The current login to act under; null when consent is missing or no login is current. */
  auth: AuthSession | null;
}

/** Resolve the login a seat's automatic work acts under, for its chats (the
 * term and, once committed, its successor). */
export function resolveSeatAuthority(
  ports: SeatAuthorityPorts,
  seatId: string,
  chatIds: string[],
): SeatAuthority {
  const consent = [
    ports.pinned(seatId),
    ...chatIds.flatMap((chatId) => ports.timerAuths(seatId, chatId)),
  ].filter((auth): auth is AuthSession => !!auth);
  // No consent record: the operator never enabled this seat's automation, so
  // a login elsewhere grants nothing.
  if (!consent.length) return { consented: false, auth: null };
  const candidates = [...consent, ports.newest()].filter(
    (auth): auth is AuthSession => !!auth && ports.isCurrent(auth),
  );
  return {
    consented: true,
    auth: candidates.sort((a, b) => b.expiresAt - a.expiresAt)[0] ?? null,
  };
}

/** Needs you warns this long before the seat's newest login ends. */
export const SEAT_AUTHORITY_WARNING_MS = 12 * 60 * 60_000;

/** "5 h", "40 min": the time left before seat automation stops. */
export function seatAuthorityTimeLeft(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 120) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h`;
}

/** Needs you id prefix of the item below; the dismiss route refuses it. */
export const SEAT_AUTHORITY_ITEM_PREFIX = 'seat-authority:';

/**
 * Needs you: one item when seat automation (rotation and check-ins) is about
 * to stop, or has stopped, because no newer operator login exists. Derived at
 * read time: signing in again clears it.
 */
export function seatAuthorityItems(input: {
  seats: SeatStore;
  seatId: string;
  resolve(seatId: string, chatIds: string[]): SeatAuthority;
  now: number;
}): NeedsYouItem[] {
  const { seats, seatId, now } = input;
  const term = seats.seat(seatId).currentTerm;
  if (!term) return [];
  const { consented, auth } = input.resolve(seatId, [term.chatId]);
  if (!consented) return [];
  if (auth && auth.expiresAt - now > SEAT_AUTHORITY_WARNING_MS) return [];
  const chat = {
    id: term.chatId,
    title: null,
    href: `/chat/${encodeURIComponent(term.chatId)}`,
  };
  const base = {
    id: `${SEAT_AUTHORITY_ITEM_PREFIX}${seatId}`,
    kind: 'seat_authority' as const,
    relation: 'seat' as const,
    chat,
    respond: null,
    inboxHref: null,
  };
  if (!auth)
    return [
      {
        ...base,
        title: 'Seat automation stopped: sign in to Mitzo',
        detail:
          'No current operator login exists, so seat rotation and check-in timers wait. Sign in on any device; they resume on their own.',
        createdAt: now,
        ageMs: 0,
        expiresAt: null,
        expiresInMs: null,
      },
    ];
  const left = auth.expiresAt - now;
  return [
    {
      ...base,
      title: `Seat automation stops in ${seatAuthorityTimeLeft(left)} unless you sign in`,
      detail:
        'Seat rotation and check-in timers act under your newest Mitzo login, which ends soon. Sign out and sign in again on any device to keep them running.',
      createdAt: auth.expiresAt - SEAT_AUTHORITY_WARNING_MS,
      ageMs: Math.max(0, now - (auth.expiresAt - SEAT_AUTHORITY_WARNING_MS)),
      expiresAt: auth.expiresAt,
      expiresInMs: Math.max(0, left),
    },
  ];
}
