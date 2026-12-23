import { useState } from 'react';
import type { SeatSummary } from '@mitzo/protocol';
import { SeatLedgersPage, SeatLedgersPanel, type SeatLedgerViewMode } from './SeatLedgers';
import { SeatChatRow } from './SeatChatRow';
import { useChatSeats, useSeatLedgerParam } from '../hooks/useSeatChat';

/** Phone: the Ledgers page over the seat chat while `ledgers` is set. */
export function SeatLedgersPageHost({ summary }: { summary: SeatSummary | null }) {
  const { ledger, open, close } = useSeatLedgerParam();
  const [mode, setMode] = useState<SeatLedgerViewMode>('you');
  if (!summary || !ledger) return null;
  return (
    <SeatLedgersPage
      summary={summary}
      ledger={ledger}
      mode={mode}
      onLedger={open}
      onMode={setMode}
      onClose={close}
    />
  );
}

/**
 * Phone seat chrome: the one-line seat row under the header (hidden while the
 * keyboard is open) and the Ledgers page.
 */
export function SeatChatChrome({
  chatId,
  keyboardOpen = false,
}: {
  chatId: string | null;
  keyboardOpen?: boolean;
}) {
  const { summaries, seat } = useChatSeats(chatId);
  const { open } = useSeatLedgerParam();
  return (
    <>
      <SeatChatRow
        chatId={chatId}
        summaries={summaries}
        onOpenLedgers={() => open('needs_you')}
        compact
        keyboardOpen={keyboardOpen}
      />
      <SeatLedgersPageHost summary={seat} />
    </>
  );
}

/** Desktop: the right panel content for the seat chat. */
export function SeatLedgersPanelHost({ summary }: { summary: SeatSummary }) {
  const { ledger, open } = useSeatLedgerParam();
  const [mode, setMode] = useState<SeatLedgerViewMode>('you');
  return (
    <SeatLedgersPanel
      summary={summary}
      ledger={ledger ?? 'needs_you'}
      mode={mode}
      onLedger={open}
      onMode={setMode}
    />
  );
}
