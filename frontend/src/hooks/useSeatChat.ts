import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { SeatLedgerName, SeatSummary } from '@mitzo/protocol';
import { useCosSeatsWhen, useSeatChatMembership } from './useCosSeat';
import { isSeatLedgerName } from '../lib/cos-seat';

/** The current-term seat this chat holds, if any (the seat chat). */
export function useChatSeat(chatId: string | null): SeatSummary | null {
  const membership = useSeatChatMembership(chatId);
  const held =
    membership.value?.chatId === chatId
      ? membership.value?.memberships.find((entry) => entry.role === 'term')
      : undefined;
  const seats = useCosSeatsWhen(!!held);
  if (!held || seats.value?.status !== 'ready') return null;
  const summary = seats.value.summaries.find((entry) => entry.seat.id === held.seat);
  return summary && summary.seat.currentTerm?.chatId === chatId ? summary : null;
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
