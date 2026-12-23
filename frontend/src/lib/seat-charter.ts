import {
  DEFAULT_SEAT_CHARTERS,
  SEAT_CHARTER_MAX_CHARS,
  resolveSeatCharter,
  resolveWorkerCharter,
  type SeatRecord,
} from '@mitzo/protocol';

/**
 * Seat charters in the UI (docs/features/cos-seat.md, "Charter and seat
 * context"). The term charter is `seat.charter`, the worker charter
 * `seat.workerCharter`; null means the built-in default, which the server
 * resolves with the same `@mitzo/protocol` functions used here.
 */
export type CharterKind = 'term' | 'worker';
export const CHARTER_KINDS: readonly CharterKind[] = ['term', 'worker'];
export const CHARTER_MAX_CHARS = SEAT_CHARTER_MAX_CHARS;

type CharterSeat = Pick<SeatRecord, 'id' | 'title' | 'scope' | 'seatClass'> & {
  charter?: string | null;
  workerCharter?: string | null;
};

export function storedCharter(seat: CharterSeat, kind: CharterKind): string | null {
  return (kind === 'term' ? seat.charter : seat.workerCharter) ?? null;
}

/** The text the default resolves to for this seat (built-in or generic). */
export function defaultCharter(seat: CharterSeat, kind: CharterKind): string {
  return kind === 'term'
    ? resolveSeatCharter({ ...seat, charter: null }).text
    : resolveWorkerCharter({ workerCharter: null }).text;
}

/** How Seat info and the editor describe where a charter comes from. */
export function charterSource(seat: CharterSeat, kind: CharterKind): string {
  if (storedCharter(seat, kind)) return 'Edited';
  if (kind === 'worker') return 'Default';
  return defaultCharter(seat, 'term') === DEFAULT_SEAT_CHARTERS[seat.id]
    ? 'Built-in default for this seat'
    : 'Generic default';
}

/** First non-empty line, for a one-line preview. */
export function charterPreview(text: string, max = 140): string {
  const line = text.split('\n').find((entry) => entry.trim()) ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/**
 * What a draft saves as: null (the default) when emptied or identical to the
 * default, otherwise the trimmed text. The server trims the same way.
 */
export function normalizeCharter(seat: CharterSeat, kind: CharterKind, draft: string | null) {
  const text = draft?.trim() ?? '';
  return !text || text === defaultCharter(seat, kind).trim() ? null : text;
}

/** The PATCH fields for the charters that changed from `base` (empty when none). */
export function charterChanges(
  seat: CharterSeat,
  base: Record<CharterKind, string | null>,
  draft: Record<CharterKind, string | null>,
): { charter?: string | null; workerCharter?: string | null } {
  const changes: { charter?: string | null; workerCharter?: string | null } = {};
  for (const kind of CHARTER_KINDS) {
    const next = normalizeCharter(seat, kind, draft[kind]);
    if (next !== base[kind]) changes[kind === 'term' ? 'charter' : 'workerCharter'] = next;
  }
  return changes;
}
