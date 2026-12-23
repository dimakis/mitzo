import { createLogger } from './logger.js';
import type { SeatStore, SeatWorkerEffect } from './seat-store.js';

const log = createLogger('seat-closed-workers');

/** A failed retirement is retried with backoff, then abandoned (logged). */
export const SEAT_WORKER_EFFECT_MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * The seat term or the operator closing a worker's Workers row retires that
 * chat (gap-no-close-chat-action): its timers pause, its PR Watches stop and it
 * admits no prompts, so a replaced worker stops acting on PRs its successor
 * owns. Re-adding a chat the seat retired reopens it.
 *
 * Each effect is recorded by the seat store in the Workers write's own
 * transaction (seat_worker_effects), so a close is never lost across a restart
 * and history from before effects were recorded is never replayed. A failed
 * retirement stays pending and is retried with backoff (`retryAt`).
 *
 * Only a chat that consented to work for the seat is retired: the operator
 * registered it (or approved its binding), rotation made it a successor, it
 * reported its own row, or a term of that seat launched it. A term cannot
 * retire an arbitrary chat (the operator's own, another seat's) by adding and
 * closing a row for it. A chat that is still a term or worker anywhere
 * (re-added, or a member of another seat) is left alone.
 */
export function createSeatClosedWorkerRetirement(deps: {
  seats: Pick<
    SeatStore,
    | 'memberships'
    | 'workerVouched'
    | 'pendingWorkerEffects'
    | 'settleWorkerEffect'
    | 'nextWorkerEffectAttempt'
  >;
  /** 'gone': the chat no longer exists; final. Throws to retry. */
  retire(chatId: string): 'retired' | 'gone';
  /** Reopen a chat the seat retired; 'not_seat_retired' when it is not. */
  reopen(chatId: string): 'reopened' | 'not_seat_retired' | 'gone';
  /** The chat that launched this one (creation provenance), if known. */
  launchedBy?(chatId: string): string | undefined;
  now?(): number;
}) {
  const now = () => deps.now?.() ?? Date.now();
  const vouched = (effect: SeatWorkerEffect) => {
    if (deps.seats.workerVouched(effect.seatId, effect.chatId)) return true;
    const launcher = deps.launchedBy?.(effect.chatId);
    return (
      !!launcher &&
      deps.seats
        .memberships(launcher)
        .some((m) => m.seat === effect.seatId && (m.role === 'term' || m.role === 'former_term'))
    );
  };
  const settle = (
    effect: SeatWorkerEffect,
    state: 'done' | 'skipped',
    code: string,
    message: string,
  ) => {
    deps.seats.settleWorkerEffect(effect.id, { state, code });
    log.info(message, {
      stage: 'seat_worker_close',
      code,
      seatId: effect.seatId,
      revision: effect.revision,
      kind: effect.kind,
      writtenBy: effect.writtenBy,
      conversationId: effect.chatId,
    });
  };
  const apply = (effect: SeatWorkerEffect): 'retired' | 'reopened' | null => {
    const memberships = deps.seats.memberships(effect.chatId);
    if (effect.kind === 'reopen') {
      if (!memberships.some((m) => m.seat === effect.seatId && m.role === 'worker')) {
        settle(
          effect,
          'skipped',
          'seat_worker_not_member',
          'A re-added worker was removed again; nothing to reopen',
        );
        return null;
      }
      if (!vouched(effect)) {
        settle(
          effect,
          'skipped',
          'seat_worker_not_vouched',
          'A re-added chat never worked for the seat; not reopened',
        );
        return null;
      }
      const result = deps.reopen(effect.chatId);
      if (result === 'reopened') {
        settle(effect, 'done', 'seat_worker_reopened', 'A re-added seat worker was reopened');
        return 'reopened';
      }
      settle(
        effect,
        'skipped',
        result === 'gone' ? 'seat_worker_gone' : 'seat_worker_not_seat_retired',
        'A re-added worker was not retired by the seat; nothing to reopen',
      );
      return null;
    }
    if (!vouched(effect)) {
      settle(
        effect,
        'skipped',
        'seat_worker_not_vouched',
        'A closed row names a chat that never worked for the seat; not retired',
      );
      return null;
    }
    if (memberships.some((m) => m.role !== 'former_term')) {
      settle(
        effect,
        'skipped',
        'seat_worker_still_member',
        'A closed worker is still a seat member; not retired',
      );
      return null;
    }
    if (deps.retire(effect.chatId) === 'gone') {
      settle(
        effect,
        'skipped',
        'seat_worker_gone',
        'A closed seat worker no longer exists; nothing to retire',
      );
      return null;
    }
    settle(effect, 'done', 'seat_worker_retired', 'A closed seat worker was retired');
    return 'retired';
  };
  return {
    reconcile(): { retired: string[]; reopened: string[]; retryAt: number | null } {
      const retired: string[] = [];
      const reopened: string[] = [];
      for (const effect of deps.seats.pendingWorkerEffects(now())) {
        try {
          const result = apply(effect);
          if (result === 'retired') retired.push(effect.chatId);
          if (result === 'reopened') reopened.push(effect.chatId);
        } catch (error) {
          const attempts = effect.attempts + 1;
          const code =
            error instanceof Error && /^[a-z_:=,]+$/.test(error.message)
              ? error.message.slice(0, 200)
              : 'seat_worker_effect_failed';
          const fields = {
            stage: 'seat_worker_close',
            seatId: effect.seatId,
            revision: effect.revision,
            kind: effect.kind,
            conversationId: effect.chatId,
            attempts,
            errorName: error instanceof Error ? error.constructor.name : typeof error,
            cause: code,
          };
          if (attempts >= SEAT_WORKER_EFFECT_MAX_ATTEMPTS) {
            deps.seats.settleWorkerEffect(effect.id, { state: 'abandoned', code });
            log.error('A closed seat worker could not be retired; retries exhausted', {
              ...fields,
              code: 'seat_worker_retire_abandoned',
            });
          } else {
            const retryAt = now() + Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
            deps.seats.settleWorkerEffect(effect.id, { state: 'retry', code, retryAt });
            log.error('A closed seat worker could not be retired; retrying', {
              ...fields,
              code: 'seat_worker_retire_failed',
              retryAt,
            });
          }
        }
      }
      return { retired, reopened, retryAt: deps.seats.nextWorkerEffectAttempt() };
    },
  };
}
