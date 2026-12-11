import type { SeatStore } from './seat-store.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-term-guard');
type GuardStore = Pick<
  SeatStore,
  'chatRole' | 'routeRecipient' | 'workerHold' | 'isActiveMember' | 'resumeRetiredWorker'
>;
let seats: GuardStore | undefined;

/** Composition installs the seat store; tests and tools run without it. */
export function installSeatTermGuard(store: GuardStore | undefined) {
  seats = store;
}

/** A peer message to a worker held for its rotation (docs/features/worker-rotation.md). */
export class SeatWorkerRotatingError extends Error {
  readonly code = 'recipient_rotating';
  constructor(
    readonly seat: string,
    readonly handoverId: string,
  ) {
    super(
      `This worker is being rotated (handover ${handoverId}). Send to seat:${seat}, or message its successor once it starts.`,
    );
    this.name = 'SeatWorkerRotatingError';
  }
}

/** The worker's rotation hold, or null. An unreadable store never blocks a chat. */
function heldWorker(chatId: string) {
  try {
    return seats?.workerHold(chatId) ?? null;
  } catch (error) {
    log.warn('Worker rotation hold unavailable; allowing the message', {
      stage: 'seat_worker_hold',
      code: 'seat_store_unavailable',
      chatId,
      err: error,
    });
    return null;
  }
}

/**
 * A worker retired while idle comes back when the operator or a peer messages
 * it: its Workers row reopens (SeatStore.resumeRetiredWorker). A failure is
 * logged and never blocks the message.
 */
export function resumeIfRetired(chatId: string, by: 'user' | 'peer') {
  try {
    const resumed = seats?.resumeRetiredWorker({ chatId, by });
    if (resumed)
      log.info('Idle-retired worker resumed', {
        stage: 'seat_worker_resume',
        code: 'worker_resumed',
        seat: resumed.seat,
        chatId,
        by,
      });
  } catch (error) {
    log.warn('Idle-retired worker could not be resumed; delivering the message', {
      stage: 'seat_worker_resume',
      code: 'worker_resume_failed',
      chatId,
      by,
      err: error,
    });
  }
}

/**
 * Peer messages to `seat:<id>` or to a former term reach the seat's current
 * term. A reply correlation names the former term as its original sender, so a
 * forwarded reply is sent as a new message (it needs its own approval or
 * grant). A seat with no term is refused; an unreadable store delivers unchanged.
 */
export function routeSeatSend<T>(input: T): T {
  const send = input as T & {
    operation?: string;
    recipientConversationId?: string;
    replyTo?: string;
  };
  if (!seats || send.operation !== 'send' || typeof send.recipientConversationId !== 'string')
    return input;
  // A held worker runs no new turn until its successor takes over.
  const hold = heldWorker(send.recipientConversationId);
  if (hold) {
    log.info('Peer message to a rotating worker refused', {
      stage: 'seat_route',
      code: 'recipient_rotating',
      seat: hold.seat,
      rotationId: hold.rotationId,
      to: send.recipientConversationId,
    });
    throw new SeatWorkerRotatingError(hold.seat, hold.handoverId);
  }
  resumeIfRetired(send.recipientConversationId, 'peer');
  let routed: ReturnType<SeatStore['routeRecipient']>;
  try {
    routed = seats.routeRecipient(send.recipientConversationId);
  } catch (error) {
    if ((error as { code?: string }).code === 'seat_term_missing') throw error;
    log.warn('Seat routing unavailable; delivering unchanged', {
      stage: 'seat_route',
      code: 'seat_store_unavailable',
      err: error,
    });
    return input;
  }
  if (!routed) return input;
  log.info('Peer message routed to the current seat term', {
    stage: 'seat_route',
    code: 'seat_recipient_forwarded',
    seat: routed.seat,
    from: routed.forwardedFrom,
    to: routed.chatId,
  });
  const rest: Record<string, unknown> = { ...send, recipientConversationId: routed.chatId };
  delete rest.replyTo;
  return rest as T;
}

export class SeatTermReadOnlyError extends Error {
  readonly code = 'seat_term_read_only';
  constructor(
    message: string,
    readonly currentChatId: string | null,
  ) {
    super(message);
    this.name = 'SeatTermReadOnlyError';
  }
}

/**
 * Whether a chat is the current term or a registered worker of an active seat.
 * An unreadable seat store is logged and treated as not a member, so ordinary
 * chats keep their behavior.
 */
export function isActiveSeatMember(chatId: string): boolean {
  try {
    return seats?.isActiveMember(chatId) ?? false;
  } catch (error) {
    log.warn('Seat membership unavailable; treating the chat as ordinary', {
      stage: 'seat_membership',
      code: 'seat_store_unavailable',
      chatId,
      err: error,
    });
    return false;
  }
}

/**
 * A former seat term is read-only history: new messages go to the seat's
 * current term, which the error names with a link. An unreadable seat store
 * never blocks ordinary chats; it is logged.
 */
export function assertSeatTermWritable(chatId: string) {
  const hold = heldWorker(chatId);
  if (hold)
    throw new SeatTermReadOnlyError(
      `This worker is being rotated (handover ${hold.handoverId}). Messages wait for its successor.`,
      null,
    );
  let role: ReturnType<SeatStore['chatRole']>;
  try {
    role = seats?.chatRole(chatId) ?? null;
  } catch (error) {
    log.warn('Seat term check unavailable; allowing the message', {
      stage: 'seat_term_guard',
      code: 'seat_store_unavailable',
      chatId,
      err: error,
    });
    return;
  }
  // A rotated worker is read-only: its successor continues the work. A worker
  // retired while idle has no successor: the operator's message resumes it.
  if (role?.role === 'former_worker') {
    const successor = role.retirement.successorChatId;
    if (!successor) return resumeIfRetired(chatId, 'user');
    throw new SeatTermReadOnlyError(
      `This chat was a ${role.title} worker and was rotated. Continue in its successor: /chat/${successor}`,
      successor,
    );
  }
  if (role?.role !== 'former_term') return;
  throw new SeatTermReadOnlyError(
    role.currentChatId
      ? `This chat was Term ${role.term} of ${role.title} and is now read-only. Continue in Term ${role.currentTerm}: /chat/${role.currentChatId}`
      : `This chat was Term ${role.term} of ${role.title} and is now read-only.`,
    role.currentChatId,
  );
}
