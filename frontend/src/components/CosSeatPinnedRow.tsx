import type { SeatSummary } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { useNotifications } from './NotificationProvider';
import { useCosSeats } from '../hooks/useCosSeat';
import { openSeatInfo } from '../lib/seat-dialogs';
import '../styles/cos-seat.css';

function SeatRow({
  title,
  parts,
  alert,
  selected,
  onSelect,
}: {
  title: string;
  parts: string[];
  alert: boolean;
  selected: boolean;
  onSelect?: () => void;
}) {
  const label = `${title}, ${parts.join(', ')}`;
  const content = (
    <>
      <span className="cos-seat-row-icon" aria-hidden="true">
        <UiIcon name="seat" size={20} />
      </span>
      <span className="cos-seat-row-text">
        <span>{title}</span>
        <small data-alert={alert || undefined}>{parts.join(' · ')}</small>
      </span>
      <span className="cos-seat-row-pin" aria-hidden="true">
        <UiIcon name="pin" size={16} />
      </span>
    </>
  );
  return (
    <div className="cos-seat-row" data-selected={selected}>
      {onSelect ? (
        <button
          type="button"
          className="cos-seat-row-select"
          aria-current={selected || undefined}
          aria-label={label}
          onClick={onSelect}
        >
          {content}
        </button>
      ) : (
        <div className="cos-seat-row-select" role="group" aria-label={label}>
          {content}
        </div>
      )}
    </div>
  );
}

function parts(summary: SeatSummary): string[] {
  const term = summary.seat.currentTerm;
  const needs = summary.counts.needsYou;
  return [
    term ? `Seat · Term ${term.term}` : 'Seat · no term',
    `${needs} need${needs === 1 ? 's' : ''} you`,
    ...(summary.bindingRequests?.length ? ['request waiting'] : []),
  ];
}

/**
 * The permanent seats pinned as the first rows in Chats and the desktop session
 * panel. A seat with a term opens its chat; one without opens Seat info to choose
 * a chat. Hidden only when the store reports that no seat exists; an unreachable
 * store stays visible as one status row (Today explains and retries).
 */
export function CosSeatPinnedRow({
  activeChatId,
  onOpen,
}: {
  activeChatId?: string;
  onOpen: (chatId: string) => void;
}) {
  const seats = useCosSeats();
  const inboxNeeds = useNotifications()?.feed?.needsYou;
  const read = seats.value;
  if (read?.status === 'not_set_up') return null;
  if (read?.status !== 'ready') {
    const status = !read && seats.loading ? 'Seats · checking' : 'Seats unavailable';
    return (
      <SeatRow
        title="Seats"
        parts={[status, ...(inboxNeeds !== undefined ? [`${inboxNeeds} need you`] : [])]}
        alert={!seats.loading || read?.status === 'unavailable'}
        selected={false}
      />
    );
  }
  return (
    <>
      {read.summaries.map((summary) => {
        const term = summary.seat.currentTerm;
        return (
          <SeatRow
            key={summary.seat.id}
            title={summary.seat.title}
            parts={parts(summary)}
            alert={!term || !!summary.bindingRequests?.length}
            selected={!!term && activeChatId === term.chatId}
            onSelect={term ? () => onOpen(term.chatId) : () => openSeatInfo(summary.seat.id)}
          />
        );
      })}
    </>
  );
}
