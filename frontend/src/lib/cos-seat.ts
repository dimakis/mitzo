import {
  DEFAULT_SEAT_ROTATION_POLICY,
  SEAT_LEDGERS,
  SEAT_ROTATION_CONTEXT_PERCENT,
  seatReadableLabels,
  type SeatBindingRequest,
  type SeatChatMembership,
  type SeatLedgerName,
  type SeatRecord,
  type SeatSummary,
} from '@mitzo/protocol';

/**
 * Client view of the permanent seats (Mitzo, Work CoS, Personal CoS), read from
 * the seat store (`/api/seats`, docs/features/cos-seat.md). Today, the pinned
 * Chats rows, the seat row and Seat info consume these helpers and never parse
 * store replies themselves.
 *
 * "Seat" here means a permanent CoS seat, not a Symposium seat.
 */
export const COS_SEATS_PATH = '/api/seats';
export const SEAT_ROTATION_PERCENT = SEAT_ROTATION_CONTEXT_PERCENT;

export const COS_LEDGER_NAMES: Record<SeatLedgerName, string> = {
  needs_you: 'Needs you',
  merge_queue: 'Merge queue',
  workers: 'Workers',
  decisions: 'Decisions',
  incidents: 'Incidents',
};
/**
 * One-line labels for the Today count tiles. The full ledger name stays in the
 * tile's accessible name and tooltip; only "Merge queue" is too wide for a tile.
 */
export const COS_LEDGER_TILE_NAMES: Record<SeatLedgerName, string> = {
  ...COS_LEDGER_NAMES,
  merge_queue: 'Queue',
};
export const COS_LEDGER_ORDER: readonly SeatLedgerName[] = SEAT_LEDGERS;

export function isSeatLedgerName(value: unknown): value is SeatLedgerName {
  return typeof value === 'string' && (SEAT_LEDGERS as readonly string[]).includes(value);
}

export type CosSeatRead =
  | { status: 'ready'; summaries: SeatSummary[] }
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

/**
 * Fill the slice 6 policy fields a server from before user-managed seats
 * doesn't send, so a newer app never reads them as undefined.
 */
export function withSeatDefaults<T extends SeatSummary>(summary: T): T {
  const seat = summary.seat as Partial<SeatRecord> & SeatSummary['seat'];
  return {
    ...summary,
    seat: {
      ...seat,
      readableLabels: seat.readableLabels ?? seatReadableLabels(seat.seatClass),
      rotation: seat.rotation ?? { ...DEFAULT_SEAT_ROTATION_POLICY },
      symposiumProfileId: seat.symposiumProfileId ?? null,
      order: seat.order ?? 0,
      archivedAt: seat.archivedAt ?? null,
      revision: seat.revision ?? 0,
      charter: seat.charter ?? null,
      repositories: seat.repositories ?? [],
      workerCharter: seat.workerCharter ?? null,
    },
  };
}

/** Classify one `GET /api/seats` reply. The server orders seats as the operator set them. */
export function cosSeatReadFrom(status: number, body: unknown): CosSeatRead {
  // A server without the seat store has no route: unavailable, not "no seat".
  if (status === 404) return { status: 'unavailable', reason: 'store_missing' };
  if (status < 200 || status >= 300) return { status: 'unavailable', reason: 'store_error' };
  if (!record(body) || !Array.isArray(body.seats))
    return { status: 'unavailable', reason: 'invalid_response' };
  if (!body.seats.every(isSeatSummary))
    return { status: 'unavailable', reason: 'invalid_response' };
  return body.seats.length
    ? { status: 'ready', summaries: (body.seats as SeatSummary[]).map(withSeatDefaults) }
    : { status: 'not_set_up' };
}

/**
 * A chat's seats and roles, derived from the seat list a screen already reads
 * (no per-chat request): current term, former term, worker, and its pending
 * binding requests.
 */
export function chatSeatMembership(
  summaries: readonly SeatSummary[],
  chatId: string,
): SeatChatMembership {
  const memberships: SeatChatMembership['memberships'] = [];
  const requests: SeatBindingRequest[] = [];
  for (const summary of summaries) {
    const seat = summary.seat.id;
    const current = summary.seat.currentTerm;
    const former = summary.formerTerms?.filter((entry) => entry.chatId === chatId) ?? [];
    // Same precedence as the server's authority: term, then worker, then former term.
    if (current?.chatId === chatId) memberships.push({ seat, role: 'term', term: current.term });
    else if (summary.workerChatIds?.includes(chatId)) memberships.push({ seat, role: 'worker' });
    else if (former.length)
      memberships.push({
        seat,
        role: 'former_term',
        term: Math.max(...former.map((entry) => entry.term)),
      });
    requests.push(...(summary.bindingRequests ?? []).filter((entry) => entry.chatId === chatId));
  }
  return { chatId, memberships, requests };
}

/** The next term number: one after the last term ever held (a restored seat continues). */
export function nextSeatTerm(summary: SeatSummary): number {
  const ended = (summary.formerTerms ?? []).map((entry) => entry.term);
  return Math.max(0, summary.seat.currentTerm?.term ?? 0, ...ended) + 1;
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

/** Who wrote a ledger: a chat title, a short chat id, or the operator. */
export function authorLabel(
  updatedBy: string | null,
  chatTitles: ReadonlyMap<string, string>,
): string {
  if (!updatedBy) return 'nobody yet';
  if (updatedBy === 'operator') return 'you (Mitzo)';
  if (updatedBy === 'pr-watch') return 'PR Watch';
  return chatTitles.get(updatedBy) || `chat ${shortId(updatedBy)}`;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function formatClock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return date.toLocaleString(
    [],
    sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  );
}

/** Readable refusal from a seat route; never an empty or silent success. */
export function seatErrorMessage(body: unknown, status: number): string {
  const code = record(body) && typeof body.code === 'string' ? body.code : null;
  // The label conflict runs both ways; the server's message names the direction.
  if (code === 'seat_label_conflict')
    return record(body) && typeof body.message === 'string'
      ? `${body.message}.`
      : 'This chat belongs to a seat of the other class (work or personal), so it can’t join this one.';
  const known: Record<string, string> = {
    seat_term_held_elsewhere: 'This chat already holds another seat. End that term first.',
    seat_already_member: 'This chat already belongs to the seat.',
    seat_worker_elsewhere:
      'A chat works for one seat at a time. Remove it from its other seat first, so its pull requests feed one Merge queue.',
    seat_term_conflict: 'The seat changed while you were deciding. Check it and try again.',
    seat_snapshot_target_missing:
      'Set the Telos item for handover snapshots in Seat info before starting a new term.',
    seat_snapshot_failed: 'The handover snapshot wasn’t saved to Telos, so the term didn’t change.',
    handover_ledgers_changed: 'The ledgers changed during the handover. Try again.',
    binding_not_pending: 'This request was already decided.',
    telos_item_not_found: 'That Telos item doesn’t exist.',
    seat_store_unavailable: 'The seat store is unavailable. Nothing was changed.',
    seat_archived: 'This seat is archived, so its history is read-only. Restore it first.',
    seat_revision_conflict: 'The seat changed while you were editing. Reopen it and try again.',
    seat_order_conflict: 'The seat list changed. Nothing was moved; try again.',
  };
  if (code && known[code]) return known[code];
  // seat_in_use, seat_class_locked and seat_invalid carry readable server copy.
  const message = record(body) && typeof body.message === 'string' ? body.message : null;
  return message ?? `The seat request failed (${status}). Nothing was confirmed.`;
}
