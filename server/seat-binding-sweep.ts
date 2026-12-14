import type { SeatBindingRequest } from '@mitzo/protocol';
import { createLogger } from './logger.js';
import type { SeatStore } from './seat-store.js';

const defaultLog = createLogger('seat-binding-sweep');

/** The Inbox outcome of a decided binding request's approval card. */
export function bindingNoticeResolution(
  request: Pick<SeatBindingRequest, 'status'>,
): 'allowed' | 'denied' {
  // Already bound: the chat holds what it asked for, so the card shows it allowed.
  return request.status === 'declined' ? 'denied' : 'allowed';
}

/**
 * Close binding requests whose chat already holds the binding another way and
 * settle their approval cards (seat incident seat-binding-cards-already-member).
 * Runs at startup and after seat membership changes, so cards stored by
 * earlier releases are cleaned up too. One failing notice does not stop the
 * others: its request returns to pending, so the next sweep settles it again
 * instead of leaving an open card with nothing to act on. Returns the requests
 * whose cards were settled.
 */
export function sweepBoundBindingRequests(deps: {
  seats: Pick<SeatStore, 'supersedeBoundBindingRequests' | 'reopenAlreadyBound'>;
  settled: (request: SeatBindingRequest) => void;
  log?: { warn: (message: string, fields: Record<string, unknown>) => void };
}): SeatBindingRequest[] {
  const log = deps.log ?? defaultLog;
  const settled: SeatBindingRequest[] = [];
  for (const request of deps.seats.supersedeBoundBindingRequests()) {
    try {
      deps.settled(request);
      settled.push(request);
    } catch (error) {
      deps.seats.reopenAlreadyBound(request.id);
      log.warn('Seat binding notice not settled', {
        stage: 'seat_binding_sweep',
        code: 'seat_binding_notice_failed',
        requestId: request.id,
        seatId: request.seat,
        retry: 'next_sweep',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return settled;
}
