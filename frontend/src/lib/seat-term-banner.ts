import type { SeatChatRole, SeatRotationStatus } from '@mitzo/protocol';

/** GET /api/seats/by-chat/:chatId */
export interface SeatChatRead {
  role: SeatChatRole | null;
  rotation: SeatRotationStatus | null;
}

export type SeatTermBannerModel =
  | { kind: 'former'; tone: 'muted'; title: string; detail: string; href: string | null }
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
 * What a seat term chat shows above the conversation. Former terms are
 * read-only and link their successor. The current term shows a stuck turn
 * (with the automatic rotation time), a failed rotation that is retrying, or a
 * rotation in progress. Nothing otherwise.
 */
export function seatTermBannerModel(
  read: SeatChatRead | null,
  now = Date.now(),
): SeatTermBannerModel | null {
  const role = read?.role;
  if (!role) return null;
  if (role.role === 'former_term')
    return {
      kind: 'former',
      tone: 'muted',
      title: `Term ${role.term} of ${role.title} ended · read-only`,
      detail: role.currentChatId
        ? `Messages to this chat go to Term ${role.currentTerm}.`
        : 'No chat holds the seat right now.',
      href: role.currentChatId ? `/chat/${encodeURIComponent(role.currentChatId)}` : null,
    };
  const status = read?.rotation;
  if (!status) return null;
  const rotation = status.rotation;
  const open = rotation && !['completed', 'superseded'].includes(rotation.state);
  if (open && rotation.lastError)
    return {
      kind: 'failed',
      tone: 'warning',
      title: 'New term failed · retrying',
      detail: `${rotation.lastError.message} Next attempt ${
        rotation.nextAttemptAt ? `at ${clock(rotation.nextAttemptAt)}` : 'now'
      }. This chat stays the seat holder until a receipt exists (handover ${rotation.handoverId}).`,
      action: 'Retry now',
    };
  if (status.stuckSince !== null && status.rotatesAt !== null)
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
