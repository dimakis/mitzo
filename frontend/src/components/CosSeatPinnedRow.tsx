import { UiIcon } from './UiIcon';
import { useNotifications } from './NotificationProvider';
import { useCosSeat } from '../hooks/useCosSeat';
import '../styles/cos-seat.css';

/**
 * The Chief of Staff seat pinned as the first row in Chats and the desktop
 * session panel. Hidden only when the store reports that no seat exists; an
 * unreachable store stays visible as a status row (Today explains and retries).
 */
export function CosSeatPinnedRow({
  activeChatId,
  onOpen,
}: {
  activeChatId?: string;
  onOpen: (chatId: string) => void;
}) {
  const seat = useCosSeat();
  const inboxNeeds = useNotifications()?.feed?.needsYou;
  const read = seat.value;
  if (read?.status === 'not_set_up') return null;
  const summary = read?.status === 'ready' ? read.summary : null;
  const term = summary?.seat.currentTerm ?? null;
  const parts: string[] = [];
  if (summary) parts.push(term ? `Seat · Term ${term.term}` : 'Seat · no term');
  else parts.push(!read && seat.loading ? 'Seat · checking' : 'Seat unavailable');
  // The seat's own count covers every chat; Inbox's count is the fallback.
  const needsYou = summary ? summary.counts.needsYou : inboxNeeds;
  if (needsYou !== undefined) parts.push(`${needsYou} need${needsYou === 1 ? 's' : ''} you`);
  const alert = summary ? !term : read?.status === 'unavailable' || !seat.loading;
  const selected = !!term && activeChatId === term.chatId;
  const label = `Chief of Staff, ${parts.join(', ')}`;
  const content = (
    <>
      <span className="cos-seat-row-icon" aria-hidden="true">
        <UiIcon name="seat" size={20} />
      </span>
      <span className="cos-seat-row-text">
        <span>Chief of Staff</span>
        <small data-alert={alert || undefined}>{parts.join(' · ')}</small>
      </span>
      <span className="cos-seat-row-pin" aria-hidden="true">
        <UiIcon name="pin" size={16} />
      </span>
    </>
  );
  return (
    <div className="cos-seat-row" data-selected={selected}>
      {term ? (
        <button
          type="button"
          className="cos-seat-row-select"
          aria-current={selected || undefined}
          aria-label={label}
          onClick={() => onOpen(term.chatId)}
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
