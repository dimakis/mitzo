import { useState } from 'react';
import type { SeatBindingRequest, SeatChatMembership, SeatSummary } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { SeatMeter } from './SeatMeter';
import {
  nextCheckIn,
  seatMutation,
  useCosSeats,
  useSeatChatMembership,
  useSessionTimerList,
} from '../hooks/useCosSeat';
import { useSessionList } from '../hooks/useSessionList';
import { SEAT_ROTATION_PERCENT, formatClock, shortId } from '../lib/cos-seat';
import { openSeatInfo } from '../lib/seat-dialogs';
import { readContextUsage } from '../lib/context-usage';
import '../styles/cos-seat.css';

export function BindingRequestBanner({
  request,
  seats,
}: {
  request: SeatBindingRequest;
  seats: readonly SeatSummary[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seat = seats.find((entry) => entry.seat.id === request.seat);
  const title = seat?.seat.title ?? request.seat;
  const current = seat?.seat.currentTerm;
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
    <div className="seat-banner" role="region" aria-label={`${title} seat request`}>
      <p>
        <b>
          {request.role === 'term'
            ? `This chat asks to become the ${title} term.`
            : `This chat asks to be registered as a ${title} worker${request.workerRole ? ` (${request.workerRole})` : ''}.`}
        </b>{' '}
        {request.reason}
      </p>
      <p className="workspace-muted">
        {request.role === 'term'
          ? current
            ? `Term ${current.term + 1} starts here. Term ${current.term} (chat ${shortId(current.chatId)}) becomes read-only history after its ledgers are snapshotted to Telos.`
            : 'Term 1 starts here. Nothing else changes.'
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
          {request.role === 'term' ? `Make this chat the ${title} term` : 'Register worker'}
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
 * with its needs-you count, Term N with a context meter (tick at 75%) and the
 * next check-in. Former terms and workers get one chip; pending binding
 * requests for this chat show an approval banner. Other chats render nothing.
 */
export function SeatChatRow({
  chatId,
  onOpenLedgers,
}: {
  chatId: string | null;
  onOpenLedgers: () => void;
}) {
  // One small read for every chat; seat summaries and timers load only for members.
  const membership = useSeatChatMembership(chatId);
  const value = membership.value;
  if (!chatId || !value || value.chatId !== chatId) return null;
  const pending = value.requests.filter((request) => request.status === 'pending');
  if (!value.memberships.length && !pending.length) return null;
  return (
    <SeatChatRowBody
      chatId={chatId}
      membership={value}
      pending={pending}
      onOpenLedgers={onOpenLedgers}
    />
  );
}

function SeatChatRowBody({
  chatId,
  membership: value,
  pending,
  onOpenLedgers,
}: {
  chatId: string;
  membership: SeatChatMembership;
  pending: SeatBindingRequest[];
  onOpenLedgers: () => void;
}) {
  const seats = useCosSeats();
  const timers = useSessionTimerList();
  // The shared, cached chat list carries each chat's latest context use.
  const { sessions } = useSessionList();
  const contextUsage = sessions.find((session) => session.id === chatId)?.contextUsage;
  const summaries = seats.value?.status === 'ready' ? seats.value.summaries : [];
  const usage = readContextUsage(contextUsage)?.percentage ?? null;
  const checkIn = nextCheckIn(timers.value, chatId);
  return (
    <div className="seat-chat-row-wrap">
      {pending.map((request) => (
        <BindingRequestBanner key={request.id} request={request} seats={summaries} />
      ))}
      {value.memberships.map((entry) => {
        const summary = summaries.find((item) => item.seat.id === entry.seat);
        const title = summary?.seat.title ?? entry.seat;
        if (entry.role === 'term' && summary?.seat.currentTerm?.chatId === chatId) {
          const term = summary.seat.currentTerm.term;
          const needs = summary.counts.needsYou;
          return (
            <div
              key={entry.seat}
              className="seat-chat-row"
              role="group"
              aria-label={`${title} seat`}
            >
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
                data-warn={usage !== null && usage >= SEAT_ROTATION_PERCENT - 10 ? '' : undefined}
                aria-label={`${title} seat info: term ${term}, ${usage === null ? 'context not reported' : `${usage}% context`}, new term at ${SEAT_ROTATION_PERCENT}%`}
                onClick={() => openSeatInfo(entry.seat)}
              >
                Term {term}
                <SeatMeter percentage={usage} />
                {usage === null ? '–' : `${usage}%`}
              </button>
              <button
                type="button"
                className="seat-chip"
                aria-label={`${title} seat info: ${checkIn?.nextRunAt ? `next check-in ${formatClock(checkIn.nextRunAt)}` : 'no check-in scheduled'}`}
                onClick={() => openSeatInfo(entry.seat)}
              >
                <UiIcon name="clock" size={16} />
                {checkIn?.nextRunAt ? `Check-in ${formatClock(checkIn.nextRunAt)}` : 'No check-in'}
              </button>
            </div>
          );
        }
        return (
          <div key={entry.seat} className="seat-chat-row" role="group" aria-label={`${title} seat`}>
            <button type="button" className="seat-chip" onClick={() => openSeatInfo(entry.seat)}>
              <UiIcon name="seat" size={16} />
              {entry.role === 'worker'
                ? `${title} worker`
                : `${title} · Term ${entry.term ?? '?'} ended · read-only history`}
            </button>
          </div>
        );
      })}
    </div>
  );
}
