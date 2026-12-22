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
 * writes committed since the previous pass (the first pass after start sets
 * the cursor; it never retires on history). A chat that is still a seat term
 * or worker anywhere (re-added, or a member of another seat) is left alone.
 */
export function createSeatClosedWorkerRetirement(deps: {
  seats: Pick<SeatStore, 'seats' | 'history' | 'ledgerRevisions' | 'memberships'>;
  retire(chatId: string): void;
}) {
  const cursors = new Map<string, number>();
  return {
    reconcile(): string[] {
      const closed = new Set<string>();
      for (const seat of deps.seats.seats()) {
        if (seat.archivedAt !== null) continue;
        const current = deps.seats.ledgerRevisions(seat.id).workers;
        const from = cursors.get(seat.id);
        cursors.set(seat.id, current);
        if (from === undefined || from >= current) continue;
        for (let after: number | null = from; after !== null && after < current;) {
          const page = deps.seats.history(seat.id, 'workers', after);
          for (const w of page.writes) {
            if (HOST_AUTHORS.has(w.updatedBy)) continue;
            for (const entry of w.entries as Array<{ key: string; op?: string }>)
              if (entry.op === 'close' && entry.key !== w.updatedBy) closed.add(entry.key);
          }
          after = page.nextAfterRevision;
        }
      }
      const retired: string[] = [];
      for (const chatId of closed) {
        if (deps.seats.memberships(chatId).some((m) => m.role !== 'former_term')) continue;
        try {
          deps.retire(chatId);
          retired.push(chatId);
        } catch (error) {
          log.error('A closed seat worker could not be retired', {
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
