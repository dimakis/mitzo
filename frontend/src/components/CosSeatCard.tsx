import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { SeatSummary } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { NeedsYouList } from './NeedsYouList';
import { useCosSeat, useInboxNeeds, useSeatNeedsYou } from '../hooks/useCosSeat';
import {
  COS_LEDGER_NAMES,
  COS_UNAVAILABLE_COPY,
  cosLedgerPath,
  cosSeatChatPath,
  type CosSeatRead,
} from '../lib/cos-seat';
import { readContextUsage } from '../lib/context-usage';
import { formatAge } from '../lib/needs-you';
import { recordTitle } from '../lib/record-title';
import type { Session } from '../types/chat';
import '../styles/cos-seat.css';

type Tone = 'success' | 'info' | 'warning' | 'muted';

/**
 * The seat's state as far as Mitzo knows it: the store's current term and
 * that chat's activity. Stuck-turn detection belongs to term rotation and is
 * not inferred here.
 */
function seatStatus(
  read: CosSeatRead | null,
  loading: boolean,
  termChat: Session | undefined,
): { label: string; tone: Tone } {
  if (read?.status === 'ready') {
    if (!read.summary.seat.currentTerm) return { label: 'No term', tone: 'warning' };
    return termChat?.isActive
      ? { label: 'Working', tone: 'info' }
      : { label: 'Ready', tone: 'success' };
  }
  if (read?.status === 'not_set_up') return { label: 'Not set up', tone: 'muted' };
  if (!read && loading) return { label: 'Checking', tone: 'muted' };
  return { label: 'Unavailable', tone: 'warning' };
}

function seatMeta(summary: SeatSummary, termChat: Session | undefined): string {
  const term = summary.seat.currentTerm;
  if (!term) return 'No chat holds the seat yet.';
  const percentage = readContextUsage(termChat?.contextUsage)?.percentage;
  return [
    `Term ${term.term}`,
    recordTitle(termChat?.summary || '') || 'Untitled chat',
    percentage == null ? 'context not reported' : `context ${percentage}%`,
  ].join(' · ');
}

function Count({
  value,
  label,
  to,
  onSelect,
}: {
  value: number | null;
  label: string;
  to?: string | null;
  onSelect?: () => void;
}) {
  const content = (
    <>
      <b>{value ?? '–'}</b>
      <small>{label}</small>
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

/** Today's Chief of Staff seat card (CoS seat mockup v002, location A). */
export function CosSeatCard({ sessions }: { sessions: readonly Session[] }) {
  const seat = useCosSeat();
  const read = seat.value;
  const summary = read?.status === 'ready' ? read.summary : null;
  const seatView = useSeatNeedsYou(summary?.seat.id ?? null);
  const inbox = useInboxNeeds();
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
  const termChatId = summary?.seat.currentTerm?.chatId;
  const termChat = termChatId ? sessions.find((session) => session.id === termChatId) : undefined;
  const status = seatStatus(read, seat.loading, termChat);
  const needsCount = seatView.value?.count ?? inbox.value?.total ?? null;

  let detail: string;
  if (summary) detail = seatMeta(summary, termChat);
  else if (read?.status === 'not_set_up') detail = 'No Chief of Staff seat has been set up yet.';
  else if (read?.status === 'unavailable') detail = COS_UNAVAILABLE_COPY[read.reason];
  else if (seat.loading) detail = 'Reading the seat store…';
  else detail = seat.error || COS_UNAVAILABLE_COPY.store_error;
  const failed = read?.status === 'unavailable' || (!read && !seat.loading && !!seat.error);

  return (
    <section className="cos-seat-card" aria-labelledby="cos-seat-title" data-tone={status.tone}>
      <div className="cos-seat-head">
        <span className="cos-seat-icon" aria-hidden="true">
          <UiIcon name="seat" />
        </span>
        <h2 id="cos-seat-title">Chief of Staff</h2>
        <span className="cos-seat-state" data-tone={status.tone}>
          {status.label}
        </span>
      </div>
      <p className="cos-seat-meta">{detail}</p>
      {(failed || (summary && seat.error)) && (
        <div className="workspace-load-error cos-seat-failure" role="alert">
          <span>
            {summary
              ? `Couldn’t refresh the seat. Last updated ${formatAge(seat.fetchedAt ?? now, now)}.`
              : 'Seat details and ledgers are unavailable. Requests below still come from your chats.'}
          </span>
          <button type="button" onClick={seat.refresh}>
            Try again
          </button>
        </div>
      )}
      <div className="cos-seat-counts" role="group" aria-label="Seat ledgers">
        <Count
          value={needsCount}
          label={COS_LEDGER_NAMES.needs_you}
          onSelect={() => needsHeading.current?.focus()}
        />
        <Count
          value={summary ? summary.counts.mergeQueue : null}
          label={COS_LEDGER_NAMES.merge_queue}
          to={summary && cosLedgerPath(summary, 'merge_queue')}
        />
        <Count
          value={summary ? summary.counts.openIncidents : null}
          label={COS_LEDGER_NAMES.incidents}
          to={summary && cosLedgerPath(summary, 'incidents')}
        />
      </div>
      {summary && cosSeatChatPath(summary) && (
        <div className="cos-seat-actions">
          <Link className="cos-seat-primary" to={cosSeatChatPath(summary)!}>
            Open seat
          </Link>
          <Link className="home-secondary" to={cosLedgerPath(summary)!}>
            Ledgers
          </Link>
        </div>
      )}
      <NeedsYouList
        ref={needsHeading}
        seatView={seatView}
        inbox={inbox}
        chatTitles={chatTitles}
        now={now}
      />
    </section>
  );
}
