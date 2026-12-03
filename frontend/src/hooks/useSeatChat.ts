import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { SeatLedgerName, SeatSummary } from '@mitzo/protocol';
import { useCosSeatsWhen } from './useCosSeat';
import { isSeatLedgerName } from '../lib/cos-seat';

const NO_SEATS: readonly SeatSummary[] = [];

/**
 * One seat-list read for a chat screen: every seat (for the seat row's roles
 * and requests) and the seat whose current term is this chat, if any.
 */
export function useChatSeats(chatId: string | null): {
  summaries: readonly SeatSummary[];
  seat: SeatSummary | null;
} {
  const seats = useCosSeatsWhen(!!chatId);
  const summaries = seats.value?.status === 'ready' ? seats.value.summaries : NO_SEATS;
  const seat = chatId
    ? (summaries.find((summary) => summary.seat.currentTerm?.chatId === chatId) ?? null)
    : null;
  return { summaries, seat };
}

/** The `ledgers` query parameter owned by the seat chat (Today counts link to it). */
export function useSeatLedgerParam() {
  const [search, setSearch] = useSearchParams();
  const raw = search.get('ledgers');
  const ledger: SeatLedgerName | null = isSeatLedgerName(raw) ? raw : null;
  const open = useCallback(
    (name: SeatLedgerName) =>
      setSearch(
        (previous) => {
          const next = new URLSearchParams(previous);
          next.set('ledgers', name);
          return next;
        },
        // Switching ledgers replaces; opening adds one history entry.
        { replace: isSeatLedgerName(raw) },
      ),
    [raw, setSearch],
  );
  const close = useCallback(
    () =>
      setSearch(
        (previous) => {
          const next = new URLSearchParams(previous);
          next.delete('ledgers');
          return next;
        },
        { replace: true },
      ),
    [setSearch],
  );
  return { ledger, open, close };
}
