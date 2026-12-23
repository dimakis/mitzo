import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import type { SeatBindingRequest, SeatChatMembership, SeatSummary } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { SeatMeter } from './SeatMeter';
import { SeatTermBanner } from './SeatTermBanner';
import {
  seatCheckIn,
  seatCheckInLabel,
  seatMutation,
  useSessionTimerList,
} from '../hooks/useCosSeat';
import { useSessionList } from '../hooks/useSessionList';
import {
  SEAT_ROTATION_PERCENT,
  chatSeatMembership,
  formatClock,
  nextSeatTerm,
  shortId,
} from '../lib/cos-seat';
import { openSeatInfo } from '../lib/seat-dialogs';
import { readContextUsage } from '../lib/context-usage';
import '../styles/cos-seat.css';

/**
 * An agent's request to join a seat, with Approve and Decline. In the
 * requesting chat it says "this chat"; elsewhere (Seat info) pass `requester`
 * so the operator sees which chat gains seat authority, with a link to it.
 */
export function BindingRequestBanner({
  request,
  seats,
  requester,
}: {
  request: SeatBindingRequest;
  seats: readonly SeatSummary[];
  requester?: { title: string };
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seat = seats.find((entry) => entry.seat.id === request.seat);
  const title = seat?.seat.title ?? request.seat;
  const current = seat?.seat.currentTerm;
  const who = requester ? `${requester.title} (${shortId(request.chatId)})` : 'This chat';
  const target = requester ? requester.title : 'this chat';
  async function decide(decision: 'approve' | 'decline') {
    setBusy(true);
    setError('');
    try {
      await seatMutation(`/bindings/${encodeURIComponent(request.id)}/decision`, { decision });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The decision was not confirmed.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="seat-banner"
      role="region"
      aria-label={
        requester ? `${title} seat request from ${requester.title}` : `${title} seat request`
      }
    >
      <p>
        <b>
          {request.role === 'term'
            ? `${who} asks to become the ${title} term.`
            : `${who} asks to be registered as a ${title} worker${request.workerRole ? ` (${request.workerRole})` : ''}.`}
        </b>{' '}
        {request.reason}
        {requester && (
          <>
            {' '}
            <Link to={`/chat/${encodeURIComponent(request.chatId)}`}>Open {requester.title}</Link>
          </>
        )}
      </p>
      <p className="workspace-muted">
        {request.role === 'term'
          ? current
            ? `Term ${current.term + 1} starts here. Term ${current.term} (chat ${shortId(current.chatId)}) becomes read-only history after its ledgers are snapshotted to Telos.`
            : `Term ${seat ? nextSeatTerm(seat) : 1} starts here. Nothing else changes.`
          : 'It can then read the stored ledgers and append its own Workers report.'}
        {request.predecessors.length
          ? ` Records ${request.predecessors.map((entry) => entry.name).join(', ')} as manual pre-seat terms.`
          : ''}
      </p>
      {error && (
        <p className="seat-error" role="alert">
          {error}
        </p>
      )}
      <div className="seat-banner-actions">
        <button
          type="button"
          className="seat-primary"
          disabled={busy}
          onClick={() => void decide('approve')}
        >
          {request.role === 'term'
            ? `Make ${target} the ${title} term`
            : requester
              ? `Register ${requester.title} as worker`
              : 'Register worker'}
        </button>
        <button
          type="button"
          className="home-secondary"
          disabled={busy}
          onClick={() => void decide('decline')}
        >
          Decline
        </button>
      </div>
    </div>
  );
}

/**
 * Seat chrome under the chat header (mockup v002): for the term chat, Ledgers
 * with its needs-you count, Term N with a context meter (tick at the seat's
 * rotation threshold) and the
 * next check-in. Former terms and workers get one chip; pending binding
 * requests for this chat show an approval banner. Other chats render nothing.
 *
 * `compact` (the phone chat) keeps the term chat's chips on one line: one
 * Seat info chip (term, context, check-in) and Ledgers with a needs-you count.
 * While the keyboard is open the chip line is hidden so the conversation keeps
 * the screen; rotation and binding banners still show because they need action.
 */
export function SeatChatRow({
  chatId,
  summaries,
  onOpenLedgers,
  compact = false,
  keyboardOpen = false,
}: {
  chatId: string | null;
  /** The seat list the chat screen already reads; no per-chat request. */
  summaries: readonly SeatSummary[];
  onOpenLedgers: () => void;
  compact?: boolean;
  keyboardOpen?: boolean;
}) {
  if (!chatId) return null;
  const value = chatSeatMembership(summaries, chatId);
  const pending = value.requests.filter((request) => request.status === 'pending');
  if (!value.memberships.length && !pending.length) return null;
  return (
    <SeatChatRowBody
      chatId={chatId}
      membership={value}
      pending={pending}
      summaries={summaries}
      onOpenLedgers={onOpenLedgers}
      compact={compact}
      keyboardOpen={keyboardOpen}
    />
  );
}

/** Mounted only for seat chats, so timers and the chat list load only there. */
function SeatChatRowBody({
  chatId,
  membership: value,
  pending,
  summaries,
  onOpenLedgers,
  compact,
  keyboardOpen,
}: {
  chatId: string;
  membership: SeatChatMembership;
  pending: SeatBindingRequest[];
  summaries: readonly SeatSummary[];
  onOpenLedgers: () => void;
  compact: boolean;
  keyboardOpen: boolean;
}) {
  const timers = useSessionTimerList();
  // The shared, cached chat list carries each chat's latest context use.
  const { sessions } = useSessionList();
  const contextUsage = sessions.find((session) => session.id === chatId)?.contextUsage;
  const usage = readContextUsage(contextUsage)?.percentage ?? null;
  const checkIn = seatCheckIn(timers, chatId);
  const checkInWarn = checkIn.state === 'blocked' || checkIn.state === 'paused';
  const checkInSpoken =
    checkIn.state === 'scheduled'
      ? `next check-in ${formatClock(checkIn.nextRunAt)}`
      : checkIn.state === 'none'
        ? 'no check-in scheduled'
        : seatCheckInLabel(checkIn).toLowerCase();
  const hideChips = compact && keyboardOpen;
  return (
    <div className="seat-chat-row-wrap" data-compact={compact || undefined}>
      {pending.map((request) => (
        <BindingRequestBanner key={request.id} request={request} seats={summaries} />
      ))}
      {value.memberships.map((entry) => {
        const summary = summaries.find((item) => item.seat.id === entry.seat);
        const title = summary?.seat.title ?? entry.seat;
        if (entry.role === 'term' && summary?.seat.currentTerm?.chatId === chatId) {
          const term = summary.seat.currentTerm.term;
          const needs = summary.counts.needsYou;
          const threshold = summary.seat.rotation?.contextPercent ?? SEAT_ROTATION_PERCENT;
          const contextWarn = usage !== null && usage >= threshold - 10;
          const contextSpoken = `term ${term}, ${usage === null ? 'context not reported' : `${usage}% context`}, new term at ${threshold}%`;
          const needsSpoken = needs > 0 ? `${needs} need${needs === 1 ? 's' : ''} you` : '';
          if (compact)
            return (
              <Fragment key={entry.seat}>
                <SeatTermBanner summary={summary} />
                {!hideChips && (
                  <div
                    className="seat-chat-row"
                    data-compact=""
                    role="group"
                    aria-label={`${title} seat`}
                  >
                    <button
                      type="button"
                      className="seat-chip seat-chip-summary"
                      data-warn={contextWarn || checkInWarn ? '' : undefined}
                      aria-label={`${title} seat info: ${contextSpoken}, ${checkInSpoken}`}
                      onClick={() => openSeatInfo(entry.seat)}
                    >
                      <span className="seat-chip-text">Term {term}</span>
                      <SeatMeter percentage={usage} threshold={threshold} />
                      <span className="seat-chip-fixed">{usage === null ? '–' : `${usage}%`}</span>
                      <UiIcon name="clock" size={16} />
                      <span className="seat-chip-text">
                        {checkIn.state === 'scheduled'
                          ? formatClock(checkIn.nextRunAt)
                          : checkIn.state === 'none'
                            ? 'None'
                            : seatCheckInLabel(checkIn).replace(/^Check-in /, '')}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="seat-chip seat-chip-ledgers"
                      aria-label={needsSpoken ? `Ledgers, ${needsSpoken}` : 'Ledgers'}
                      onClick={onOpenLedgers}
                    >
                      <UiIcon name="layers" size={16} />
                      <b className="seat-chip-label">Ledgers</b>
                      {needs > 0 && (
                        <span className="seat-chip-count" data-tone="warning">
                          {needs}
                        </span>
                      )}
                    </button>
                  </div>
                )}
              </Fragment>
            );
          return (
            <Fragment key={entry.seat}>
              <SeatTermBanner summary={summary} />
              <div className="seat-chat-row" role="group" aria-label={`${title} seat`}>
                <button type="button" className="seat-chip" onClick={onOpenLedgers}>
                  <UiIcon name="layers" size={16} />
                  <b>Ledgers</b>
                  {needs > 0 && (
                    <span className="cos-seat-state" data-tone="warning">
                      {needs} need{needs === 1 ? 's' : ''} you
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="seat-chip"
                  data-warn={contextWarn ? '' : undefined}
                  aria-label={`${title} seat info: ${contextSpoken}`}
                  onClick={() => openSeatInfo(entry.seat)}
                >
                  Term {term}
                  <SeatMeter percentage={usage} threshold={threshold} />
                  {usage === null ? '–' : `${usage}%`}
                </button>
                <button
                  type="button"
                  className="seat-chip"
                  data-warn={checkInWarn ? '' : undefined}
                  aria-label={`${title} seat info: ${checkInSpoken}`}
                  onClick={() => openSeatInfo(entry.seat)}
                >
                  <UiIcon name="clock" size={16} />
                  {seatCheckInLabel(checkIn)}
                </button>
              </div>
            </Fragment>
          );
        }
        const successor = entry.role === 'former_term' ? summary?.seat.currentTerm : null;
        return (
          <div key={entry.seat} className="seat-chat-row" role="group" aria-label={`${title} seat`}>
            <button type="button" className="seat-chip" onClick={() => openSeatInfo(entry.seat)}>
              <UiIcon name="seat" size={16} />
              <span className="seat-chip-text">
                {entry.role === 'worker'
                  ? `${title} worker`
                  : `${title} · Term ${entry.term ?? '?'} ended · read-only history`}
              </span>
            </button>
            {successor && successor.chatId !== chatId && (
              <Link
                className="seat-chip seat-chip-successor"
                to={`/chat/${encodeURIComponent(successor.chatId)}`}
              >
                Open Term {successor.term}
              </Link>
            )}
          </div>
        );
      })}
    </div>
  );
}
