import type { SeatStore } from './seat-store.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-term-guard');
let seats: Pick<SeatStore, 'chatRole' | 'routeRecipient'> | undefined;

/** Composition installs the seat store; tests and tools run without it. */
export function installSeatTermGuard(
  store: Pick<SeatStore, 'chatRole' | 'routeRecipient'> | undefined,
) {
  seats = store;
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
 * A former seat term is read-only history: new messages go to the seat's
 * current term, which the error names with a link. An unreadable seat store
 * never blocks ordinary chats; it is logged.
 */
export function assertSeatTermWritable(chatId: string) {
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
  if (role?.role !== 'former_term') return;
  throw new SeatTermReadOnlyError(
    role.currentChatId
      ? `This chat was Term ${role.term} of ${role.title} and is now read-only. Continue in Term ${role.currentTerm}: /chat/${role.currentChatId}`
      : `This chat was Term ${role.term} of ${role.title} and is now read-only.`,
    role.currentChatId,
  );
}
