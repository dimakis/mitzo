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
 * others; the request itself is already closed and the card stays until archived.
 */
export function sweepBoundBindingRequests(deps: {
  seats: Pick<SeatStore, 'supersedeBoundBindingRequests'>;
  settled: (request: SeatBindingRequest) => void;
  log?: { warn: (message: string, fields: Record<string, unknown>) => void };
}): SeatBindingRequest[] {
  const log = deps.log ?? defaultLog;
  const swept = deps.seats.supersedeBoundBindingRequests();
  for (const request of swept) {
    try {
      deps.settled(request);
    } catch (error) {
      log.warn('Seat binding notice not settled', {
        stage: 'seat_binding_sweep',
        code: 'seat_binding_notice_failed',
        requestId: request.id,
        seatId: request.seat,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return swept;
}
