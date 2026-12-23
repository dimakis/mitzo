import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { SeatSummary } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { NeedsYouList } from './NeedsYouList';
import { SeatMeter } from './SeatMeter';
import {
  seatCheckIn,
  type SeatCheckIn,
  useCosSeats,
  useInboxNeeds,
  useSeatNeedsYou,
  useSessionTimerList,
} from '../hooks/useCosSeat';
import {
  COS_LEDGER_NAMES,
  COS_LEDGER_TILE_NAMES,
  COS_UNAVAILABLE_COPY,
  cosLedgerPath,
  cosSeatChatPath,
  formatClock,
  type CosSeatRead,
} from '../lib/cos-seat';
import { openSeatEditor, openSeatInfo, openSeatManager } from '../lib/seat-dialogs';
import { readContextUsage } from '../lib/context-usage';
import { formatAge } from '../lib/needs-you';
import { recordTitle } from '../lib/record-title';
import { seatTermBannerModel } from '../lib/seat-term-banner';
import type { Session } from '../types/chat';
import { markBootMilestone } from '../lib/boot-milestones';
import '../styles/cos-seat.css';

type Tone = 'success' | 'info' | 'warning' | 'muted';

/**
 * A seat's state as far as Mitzo knows it: the store's current term and that
 * chat's activity, plus term rotation's view (stuck turn, failed rotation).
 */
function seatStatus(
  summary: SeatSummary,
  termChat: Session | undefined,
): { label: string; tone: Tone } {
  if (summary.bindingRequests?.length) return { label: 'Request waiting', tone: 'warning' };
  if (!summary.seat.currentTerm) return { label: 'No term', tone: 'warning' };
  const rotation = seatTermBannerModel(summary);
  if (rotation?.kind === 'failed') return { label: 'New term failed · retrying', tone: 'warning' };
  if (rotation?.kind === 'stuck') return { label: 'Stuck', tone: 'warning' };
  if (rotation?.kind === 'due') return { label: 'New term due', tone: 'warning' };
  if (rotation?.kind === 'rotating') return { label: 'Starting new term', tone: 'info' };
  return termChat?.isActive
    ? { label: 'Working', tone: 'info' }
    : { label: 'Ready', tone: 'success' };
}

function seatMeta(
  summary: SeatSummary,
  termChat: Session | undefined,
  checkIn: SeatCheckIn,
): string {
  const term = summary.seat.currentTerm;
  if (!term)
    return summary.bindingRequests?.length
      ? 'A chat asks to hold this seat. Review it in Seat info.'
      : 'No chat holds the seat yet.';
  const percentage = readContextUsage(termChat?.contextUsage)?.percentage;
  return [
    `Term ${term.term}`,
    recordTitle(termChat?.summary || '') || 'Untitled chat',
    percentage == null ? 'context not reported' : `context ${percentage}%`,
    ...(checkIn.state === 'scheduled' ? [`check-in ${formatClock(checkIn.nextRunAt)}`] : []),
    ...(checkIn.state === 'blocked' || checkIn.state === 'paused'
      ? [`check-in ${checkIn.state}`]
      : []),
  ].join(' · ');
}

function Count({
  value,
  ledger,
  to,
  onSelect,
}: {
  value: number | null;
  ledger: 'needs_you' | 'merge_queue' | 'incidents';
  to?: string | null;
  onSelect?: () => void;
}) {
  const label = COS_LEDGER_NAMES[ledger];
  // One line in a tile: a short label is shown, the full name is the accessible name and tooltip.
  const content = (
    <>
      <b>{value ?? '–'}</b>
      <small title={label}>{COS_LEDGER_TILE_NAMES[ledger]}</small>
    </>
  );
  if (value === null)
    return (
      <span
        className="cos-seat-count"
        aria-label={`${label}: unavailable`}
        role="img"
        data-unavailable=""
      >
        {content}
      </span>
    );
  const name = `${label}: ${value}`;
  if (to)
    return (
      <Link className="cos-seat-count" to={to} aria-label={`Open ${name}`}>
        {content}
      </Link>
    );
  if (onSelect)
    return (
      <button
        type="button"
        className="cos-seat-count"
        aria-label={`Show ${name}`}
        onClick={onSelect}
      >
        {content}
      </button>
    );
  // Nothing to open (for example a seat with no term holder): a count, not a control.
  return (
    <span className="cos-seat-count" aria-label={name} role="img">
      {content}
    </span>
  );
}

/** One compact seat card on Today (CoS seat mockup v002, location A); one per seat. */
export function CosSeatCard({
  summary,
  termChat,
  checkIn,
  onShowNeeds,
}: {
  summary: SeatSummary;
  termChat: Session | undefined;
  checkIn: SeatCheckIn;
  onShowNeeds: () => void;
}) {
  const status = seatStatus(summary, termChat);
  const titleId = `cos-seat-title-${summary.seat.id}`;
  const chat = cosSeatChatPath(summary);
  const usage = readContextUsage(termChat?.contextUsage)?.percentage ?? null;
  const meta = seatMeta(summary, termChat, checkIn);
  return (
    <section className="cos-seat-card" aria-labelledby={titleId} data-tone={status.tone}>
      <div className="cos-seat-head">
        <span className="cos-seat-icon" aria-hidden="true">
          <UiIcon name="seat" />
        </span>
        {/* One line with an ellipsis; the tooltip carries a user-chosen long title. */}
        <h2 id={titleId} title={summary.seat.title}>
          {summary.seat.title}
        </h2>
        <span className="cos-seat-state" data-tone={status.tone}>
          {status.label}
        </span>
        <button
          type="button"
          className="cos-seat-info"
          aria-label={`${summary.seat.title} seat info`}
          onClick={() => openSeatInfo(summary.seat.id)}
        >
          <UiIcon name="info" size={20} />
        </button>
      </div>
      <p className="cos-seat-meta" title={meta}>
        {meta}
      </p>
      {summary.seat.currentTerm && (
        <SeatMeter percentage={usage} threshold={summary.seat.rotation.contextPercent} />
      )}
      <div className="cos-seat-counts" role="group" aria-label={`${summary.seat.title} ledgers`}>
        <Count
          value={summary.counts.needsYou}
          ledger="needs_you"
          to={cosLedgerPath(summary, 'needs_you')}
          onSelect={onShowNeeds}
        />
        <Count
          value={summary.counts.mergeQueue}
          ledger="merge_queue"
          to={cosLedgerPath(summary, 'merge_queue')}
        />
        <Count
          value={summary.counts.openIncidents}
          ledger="incidents"
          to={cosLedgerPath(summary, 'incidents')}
        />
      </div>
      <div className="cos-seat-actions">
        {chat ? (
          <>
            <Link className="cos-seat-primary" to={chat} aria-label={`Open ${summary.seat.title}`}>
              Open seat
            </Link>
            <Link
              className="home-secondary"
              to={cosLedgerPath(summary)!}
              aria-label={`${summary.seat.title} ledgers`}
            >
              Ledgers
            </Link>
          </>
        ) : (
          <button
            type="button"
            className="home-secondary"
            onClick={() => openSeatInfo(summary.seat.id)}
          >
            {summary.bindingRequests?.length ? 'Review request' : 'Choose a chat'}
          </button>
        )}
      </div>
    </section>
  );
}

/** A status card while the store is unavailable, loading or empty. */
function SeatsStatus({
  read,
  loading,
  error,
  stale,
  onRetry,
}: {
  read: CosSeatRead | null;
  loading: boolean;
  error: string | null;
  stale: boolean;
  onRetry: () => void;
}) {
  let label = 'Unavailable';
  let tone: Tone = 'warning';
  let detail = error || COS_UNAVAILABLE_COPY.store_error;
  if (read?.status === 'not_set_up') {
    label = 'No seats';
    tone = 'muted';
    detail = 'Add a seat to give a lasting role its own chat, ledgers and terms.';
  } else if (read?.status === 'unavailable') detail = COS_UNAVAILABLE_COPY[read.reason];
  else if (!read && loading) {
    label = 'Checking';
    tone = 'muted';
    detail = 'Reading the seat store…';
  }
  const failed = label === 'Unavailable';
  return (
    <section className="cos-seat-card" aria-labelledby="cos-seats-status" data-tone={tone}>
      <div className="cos-seat-head">
        <span className="cos-seat-icon" aria-hidden="true">
          <UiIcon name="seat" />
        </span>
        <h2 id="cos-seats-status">Seats</h2>
        <span className="cos-seat-state" data-tone={tone}>
          {label}
        </span>
      </div>
      <p className="cos-seat-meta">{detail}</p>
      {read?.status === 'not_set_up' && (
        <div className="cos-seat-actions">
          <button type="button" className="cos-seat-primary" onClick={() => openSeatEditor(null)}>
            Add a seat
          </button>
          {/* Archived seats are restored from here when no active seat is left. */}
          <button type="button" className="home-secondary" onClick={openSeatManager}>
            Manage seats
          </button>
        </div>
      )}
      {(failed || stale) && (
        <div className="workspace-load-error cos-seat-failure" role="alert">
          <span>
            Seat details and ledgers are unavailable. Requests below still come from your chats.
          </span>
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * Today: every active seat in the operator's order as one full-width band (a
 * responsive grid, a swipeable row on phone), then every pending request across
 * chats. The band and Needs you are separate layout children so Today can place
 * Needs you beside the briefing.
 */
export function CosSeatsSection({ sessions }: { sessions: readonly Session[] }) {
  const seats = useCosSeats();
  const read = seats.value;
  const summaries = read?.status === 'ready' ? read.summaries : null;
  // Needs you across every chat comes from a work seat (a personal seat sees only its own).
  const allScopeSeat = summaries?.find((summary) => summary.seat.seatClass !== 'personal') ?? null;
  const seatView = useSeatNeedsYou(allScopeSeat?.seat.id ?? null);
  useEffect(() => {
    if (summaries) markBootMilestone('seats');
  }, [summaries]);
  useEffect(() => {
    if (seatView.value) markBootMilestone('needs_you');
  }, [seatView.value]);
  const inbox = useInboxNeeds();
  const timers = useSessionTimerList();
  const [now, setNow] = useState(() => Date.now());
  const needsHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const chatTitles = useMemo(
    () =>
      new Map(sessions.map((session) => [session.id, recordTitle(session.summary || '')] as const)),
    [sessions],
  );
  return (
    <div className="cos-seats">
      <div className="cos-seat-band">
        {summaries ? (
          <>
            {seats.error && (
              <div className="workspace-load-error cos-seat-failure" role="alert">
                <span>
                  Couldn’t refresh the seats. Last updated {formatAge(seats.fetchedAt ?? now, now)}.
                </span>
                <button type="button" onClick={seats.refresh}>
                  Try again
                </button>
              </div>
            )}
            <div className="workspace-section-heading cos-seats-heading">
              <h2 id="cos-seats-title">Seats</h2>
              <button type="button" className="cos-seats-manage" onClick={openSeatManager}>
                Manage seats
              </button>
            </div>
            <div className="cos-seat-grid" data-count={summaries.length}>
              {summaries.map((summary) => {
                const termId = summary.seat.currentTerm?.chatId;
                return (
                  <CosSeatCard
                    key={summary.seat.id}
                    summary={summary}
                    termChat={
                      termId ? sessions.find((session) => session.id === termId) : undefined
                    }
                    checkIn={seatCheckIn(timers, termId)}
                    onShowNeeds={() => needsHeading.current?.focus()}
                  />
                );
              })}
            </div>
          </>
        ) : (
          <SeatsStatus
            read={read}
            loading={seats.loading}
            error={seats.error}
            stale={!!seats.error && !!read}
            onRetry={seats.refresh}
          />
        )}
      </div>
      <div className="cos-seat-needs">
        <NeedsYouList
          ref={needsHeading}
          seatView={seatView}
          inbox={inbox}
          chatTitles={chatTitles}
          now={now}
        />
      </div>
    </div>
  );
}
