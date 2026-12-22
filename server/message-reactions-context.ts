import type { SeatStore } from './seat-store.js';
import type { ReactionContext } from './message-reactions-store.js';

type Seats = Pick<SeatStore, 'joinedSeats' | 'seat' | 'memberships'>;

/**
 * A chat's data label and seat for reaction evidence. Personal if any seat it
 * ever joined is personal (history survives removal); otherwise work. An
 * unreadable seat throws, so callers refuse or exclude rather than mislabel.
 * The seat is the chat's current term or worker seat, else its latest one.
 */
export function messageReactionContext(seats: Seats, chatId: string): ReactionContext {
  const joined = seats.joinedSeats(chatId);
  const personal = joined.some((id) => seats.seat(id).seatClass === 'personal');
  const memberships = seats.memberships(chatId);
  const seatId =
    memberships.find((entry) => entry.role === 'term' || entry.role === 'worker')?.seat ??
    joined.at(-1) ??
    null;
  return { label: personal ? 'personal' : 'work', seatId };
}
