import type { SeatSummary } from '@mitzo/protocol';

export type SeatTermBannerModel =
  | {
      kind: 'stuck';
      tone: 'danger';
      title: string;
      detail: string;
      action: string;
      settleDisabledReason: string;
    }
  | { kind: 'failed'; tone: 'warning'; title: string; detail: string; action: string }
  | { kind: 'rotating'; tone: 'info'; title: string; detail: string };

export const SETTLE_DISABLED_REASON =
  'Settling a stuck seat turn is not available yet. Start a new term instead.';

function clock(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function inMinutes(ms: number, now: number) {
  const minutes = Math.ceil((ms - now) / 60_000);
  return minutes <= 0 ? 'now' : minutes === 1 ? 'in 1 min' : `in ${minutes} min`;
}

/**
 * The term chat's rotation banner, from the rotation state the seat list
 * already carries (no extra request): a stuck turn with the automatic rotation
 * time, a failed rotation that is retrying, or a rotation in progress.
 */
export function seatTermBannerModel(
  summary: Pick<SeatSummary, 'rotation'> | null | undefined,
  now = Date.now(),
): SeatTermBannerModel | null {
  const status = summary?.rotation;
  if (!status) return null;
  const rotation = status.rotation;
  const open = rotation && !['completed', 'superseded'].includes(rotation.state);
  const failed = open && rotation.lastError && rotation.lastError.code !== 'launch_in_flight';
  if (failed)
    return {
      kind: 'failed',
      tone: 'warning',
      title: 'New term failed · retrying',
      detail: `${rotation.lastError!.message} Next attempt ${
        rotation.nextAttemptAt ? `at ${clock(rotation.nextAttemptAt)}` : 'now'
      }. ${
        rotation.state === 'term_committed'
          ? `Term ${rotation.fromTerm + 1} already holds the seat`
          : 'This chat stays the seat holder until a receipt exists'
      } (handover ${rotation.handoverId}).`,
      action: 'Retry now',
    };
  if (status.stuckSince !== null && status.rotatesAt !== null && !open)
    return {
      kind: 'stuck',
      tone: 'danger',
      title: 'This seat turn is stuck',
      detail: `Its outcome is unconfirmed since ${clock(status.stuckSince)}. Term ${(status.term ?? 0) + 1} starts automatically at ${clock(status.rotatesAt)} (${inMinutes(status.rotatesAt, now)}). The stuck turn is not retried.`,
      action: 'Start it now',
      settleDisabledReason: SETTLE_DISABLED_REASON,
    };
  if (open)
    return {
      kind: 'rotating',
      tone: 'info',
      title: `Starting Term ${rotation.fromTerm + 1}`,
      detail: `Handover ${rotation.handoverId} · ${rotation.reason}`,
    };
  return null;
}
