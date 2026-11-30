import type { SeatLedgerName, SeatSummary } from '@mitzo/protocol';

/**
 * Client view of the Chief of Staff (CoS) seat, read from the slice 1 seat
 * store (`/api/seats`, docs/features/cos-seat.md). The Today card and pinned
 * Chats row consume `CosSeatRead` and never parse store replies themselves.
 *
 * "Seat" here means the CoS seat, not a Symposium seat.
 */
export const COS_SEATS_PATH = '/api/seats';

export const COS_LEDGER_NAMES: Record<SeatLedgerName, string> = {
  needs_you: 'Needs you',
  merge_queue: 'Merge queue',
  workers: 'Workers',
  decisions: 'Decisions',
  incidents: 'Incidents',
};

export type CosSeatRead =
  | { status: 'ready'; summary: SeatSummary }
  | { status: 'not_set_up' }
  | { status: 'unavailable'; reason: 'store_missing' | 'store_error' | 'invalid_response' };

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Strict shape check: a malformed reply is reported as unavailable, never as an empty seat. */
export function isSeatSummary(value: unknown): value is SeatSummary {
  if (!record(value) || !record(value.seat) || !record(value.counts)) return false;
  const { seat, counts } = value;
  if (!text(seat.id) || !text(seat.title) || !finite(seat.createdAt)) return false;
  const term = seat.currentTerm;
  if (term !== null && (!record(term) || !finite(term.term) || !text(term.chatId))) return false;
  if (term !== null && !finite(term.startedAt)) return false;
  return ['needsYou', 'mergeQueue', 'openIncidents', 'workers'].every(
    (key) => finite(counts[key]) && (counts[key] as number) >= 0,
  );
}

/** Classify one `GET /api/seats` reply. The oldest seat is the Chief of Staff seat. */
export function cosSeatReadFrom(status: number, body: unknown): CosSeatRead {
  // A server without the seat store has no route: unavailable, not "no seat".
  if (status === 404) return { status: 'unavailable', reason: 'store_missing' };
  if (status < 200 || status >= 300) return { status: 'unavailable', reason: 'store_error' };
  if (!record(body) || !Array.isArray(body.seats))
    return { status: 'unavailable', reason: 'invalid_response' };
  if (!body.seats.every(isSeatSummary))
    return { status: 'unavailable', reason: 'invalid_response' };
  const [summary] = [...body.seats].sort((a, b) => a.seat.createdAt - b.seat.createdAt);
  return summary ? { status: 'ready', summary } : { status: 'not_set_up' };
}

export function cosSeatChatPath(summary: SeatSummary): string | null {
  const term = summary.seat.currentTerm;
  return term ? `/chat/${encodeURIComponent(term.chatId)}` : null;
}

/** The seat chat opens the named ledger (page on phone, right panel on desktop). */
export function cosLedgerPath(summary: SeatSummary, ledger: SeatLedgerName = 'needs_you') {
  const chat = cosSeatChatPath(summary);
  return chat ? `${chat}?ledgers=${ledger}` : null;
}

export const COS_UNAVAILABLE_COPY: Record<
  Extract<CosSeatRead, { status: 'unavailable' }>['reason'],
  string
> = {
  store_missing: 'This Mitzo doesn’t have the seat store yet.',
  store_error: 'Mitzo couldn’t read the seat store.',
  invalid_response: 'The seat store returned data this app can’t read.',
};
