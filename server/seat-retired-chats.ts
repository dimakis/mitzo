import type { SessionSeatRetired } from '@mitzo/protocol';
import type { SeatStore } from './seat-store.js';

/**
 * Whether a chat left a seat's work, for the chat list's "Show retired"
 * filter (decision 3 of docs/features/worker-rotation.md): a former term, a
 * rotated worker, or a worker retired while idle that has not been used since.
 * Not the removal path (`isHidden`): the chat stays readable and searchable.
 */
export function sessionSeatRetired(
  seats: Pick<SeatStore, 'chatRole' | 'terms'>,
  chatId: string,
  lastActivityAt: number | null,
): SessionSeatRetired | undefined {
  const role = seats.chatRole(chatId);
  if (!role || role.role === 'term') return undefined;
  if (role.role === 'former_worker') {
    const { retirement } = role;
    // Used again after an idle retirement: it is an ordinary chat now.
    if (!retirement.successorChatId && (lastActivityAt ?? 0) > retirement.at) return undefined;
    return {
      seat: role.seat,
      seatTitle: role.title,
      role: 'former_worker',
      successorChatId: retirement.successorChatId,
      at: retirement.at,
    };
  }
  const ended = seats.terms(role.seat).find((term) => term.term === role.term);
  return {
    seat: role.seat,
    seatTitle: role.title,
    role: 'former_term',
    successorChatId: role.currentChatId,
    at: ended?.endedAt ?? 0,
  };
}
