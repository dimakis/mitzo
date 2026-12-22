import { createLogger } from './logger.js';
import {
  LIFECYCLE_AUTHOR,
  PR_WATCH_AUTHOR,
  ROTATION_AUTHOR,
  type SeatStore,
} from './seat-store.js';

const log = createLogger('seat-closed-workers');
/** Host writers: retention, the PR Watch feed and rotation keep their own lineage. */
const HOST_AUTHORS = new Set<string>([LIFECYCLE_AUTHOR, PR_WATCH_AUTHOR, ROTATION_AUTHOR]);

/**
 * The seat term or the operator closing a worker's Workers row retires that
 * chat (gap-no-close-chat-action): its timers pause, its PR Watches stop and it
 * admits no prompts, so a replaced worker stops acting on PRs its successor
 * owns. Runs on the coalesced seat sync after Workers writes and reads only
 * writes committed since the previous pass. The first pass after start sets
 * the cursors of existing seats (it never retires on history); a seat created
 * later is read from its first revision. A seat's cursor advances only after
 * its history was read, and a chat whose retirement failed is retried on the
 * next pass. A chat that is still a seat term or worker anywhere (re-added,
 * or a member of another seat) is left alone.
 */
export function createSeatClosedWorkerRetirement(deps: {
  seats: Pick<SeatStore, 'seats' | 'history' | 'ledgerRevisions' | 'memberships'>;
  /** 'gone': the chat no longer exists; final, never retried. Throws to retry. */
  retire(chatId: string): 'retired' | 'gone';
}) {
  const cursors = new Map<string, number>();
  const retry = new Set<string>();
  /** Seats present at the first pass: never read from their history, even if
   * that first read failed (they start from their revision when readable). */
  let initialSeats: Set<string> | null = null;
  return {
    reconcile(): string[] {
      const closed = new Set<string>(retry);
      const seats = deps.seats.seats();
      initialSeats ??= new Set(seats.map((seat) => seat.id));
      for (const seat of seats) {
        if (seat.archivedAt !== null) continue;
        try {
          const current = deps.seats.ledgerRevisions(seat.id).workers;
          const from = cursors.get(seat.id) ?? (initialSeats.has(seat.id) ? current : 0);
          const found: string[] = [];
          for (let after: number | null = from; after !== null && after < current;) {
            const page = deps.seats.history(seat.id, 'workers', after);
            for (const w of page.writes) {
              if (HOST_AUTHORS.has(w.updatedBy)) continue;
              for (const entry of w.entries as Array<{ key: string; op?: string }>)
                if (entry.op === 'close' && entry.key !== w.updatedBy) found.push(entry.key);
            }
            after = page.nextAfterRevision;
          }
          found.forEach((chatId) => closed.add(chatId));
          cursors.set(seat.id, current);
        } catch (error) {
          // The cursor stays: the next pass reads these writes again.
          log.error('Seat worker closes could not be read', {
            stage: 'seat_worker_close',
            code: 'seat_worker_close_read_failed',
            seatId: seat.id,
            errorName: error instanceof Error ? error.constructor.name : typeof error,
            cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
          });
        }
      }
      const retired: string[] = [];
      for (const chatId of closed) {
        retry.delete(chatId);
        if (deps.seats.memberships(chatId).some((m) => m.role !== 'former_term')) continue;
        try {
          if (deps.retire(chatId) === 'gone') {
            log.info('A closed seat worker no longer exists; nothing to retire', {
              stage: 'seat_worker_close',
              code: 'seat_worker_gone',
              conversationId: chatId,
            });
            continue;
          }
          retired.push(chatId);
        } catch (error) {
          retry.add(chatId);
          log.error('A closed seat worker could not be retired; retrying next pass', {
            stage: 'seat_worker_close',
            code: 'seat_worker_retire_failed',
            conversationId: chatId,
            errorName: error instanceof Error ? error.constructor.name : typeof error,
            cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
          });
        }
      }
      return retired;
    },
  };
}
