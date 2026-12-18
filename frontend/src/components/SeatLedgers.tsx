import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type {
  NeedsYouView,
  PrMonitorStatus,
  SeatLedgerEntry,
  SeatLedgerName,
  SeatLedgerView,
  SeatSummary,
} from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { prPagePath, usePrOverviewStatuses } from '../lib/pr-watch-presentation';
import { usePrWatchRefresh } from '../lib/pr-watch-store';
import { useSeatLedger, type SeatLedgerRead } from '../hooks/useCosSeat';
import { useSessionList } from '../hooks/useSessionList';
import {
  COS_LEDGER_NAMES,
  COS_LEDGER_ORDER,
  authorLabel,
  formatClock,
  shortId,
} from '../lib/cos-seat';
import { formatAge } from '../lib/needs-you';
import { recordTitle } from '../lib/record-title';
import '../styles/cos-seat.css';

export type SeatLedgerViewMode = 'you' | 'agents';

const tone = (value: string): 'success' | 'info' | 'warning' | 'danger' | 'muted' =>
  (
    ({
      ready: 'success',
      merged: 'success',
      resolved: 'success',
      green: 'success',
      merge: 'success',
      live: 'success',
      busy: 'info',
      waiting: 'info',
      pending: 'info',
      mitigated: 'warning',
      blocked: 'warning',
      fix: 'warning',
      human_decision: 'warning',
      idle: 'muted',
      offline: 'muted',
      dropped: 'muted',
      stuck: 'danger',
      open: 'danger',
      red: 'danger',
    }) as const
  )[value] ?? 'muted';

function State({ value, label = value }: { value: string; label?: string }) {
  return (
    <span className="cos-seat-state" data-tone={tone(value)}>
      {label.replace(/_/g, ' ')}
    </span>
  );
}

function Row({
  title,
  meta,
  end,
  to,
}: {
  title: ReactNode;
  meta: ReactNode;
  end?: ReactNode;
  to?: string;
}) {
  const body = (
    <>
      <span className="seat-ledger-row-text">
        <span>{title}</span>
        <small>{meta}</small>
      </span>
      {end}
      {to && (
        <span className="seat-ledger-row-go" aria-hidden="true">
          <UiIcon name="forward" size={16} />
        </span>
      )}
    </>
  );
  return (
    <li className="seat-ledger-row">
      {to ? (
        <Link className="seat-ledger-row-main" to={to}>
          {body}
        </Link>
      ) : (
        <div className="seat-ledger-row-main">{body}</div>
      )}
    </li>
  );
}

const CI_LABEL = { green: 'CI green', red: 'CI red', pending: 'CI running', unknown: 'CI unknown' };
const CENTAUR_LABEL = {
  merge: 'Centaur merge',
  fix: 'Centaur fix',
  human_decision: 'Centaur human decision',
  pending: 'Centaur pending',
  none: 'no Centaur verdict',
};
const MERGEABLE_LABEL = { yes: 'mergeable', no: 'conflict', unknown: 'mergeability unknown' };

/**
 * One PR: the facts the exact-head merge gate checks (head, CI, Centaur on the
 * head, threads, mergeability), gate-ready yes/no, the owner chat and age. The
 * row opens the PR; the owner link opens the chat that pushed it.
 */
function MergeQueueRow({
  entry: { data, updatedBy },
  live,
  chat,
  now,
}: {
  entry: SeatLedgerEntry<'merge_queue'>;
  live?: PrMonitorStatus;
  chat: (id: string) => string;
  now: number;
}) {
  const fed = updatedBy === 'pr-watch';
  const facts = [
    CI_LABEL[data.ci],
    CENTAUR_LABEL[data.centaurOnHead],
    data.threads !== undefined
      ? `${data.threads} thread${data.threads === 1 ? '' : 's'} on head`
      : null,
    data.mergeable ? MERGEABLE_LABEL[data.mergeable] : null,
    data.openedAt !== undefined ? `opened ${formatAge(data.openedAt, now)}` : null,
    data.deploy ?? null,
    data.deployReadySha ? `ready ${data.deployReadySha.slice(0, 8)}` : null,
    data.gateLabel ?? null,
  ].filter(Boolean);
  // Only PR Watch evidence earns the 'gate ready' badge; a hand row shows its own gate.
  const ready = data.gateReady === true;
  const title = `${data.order !== undefined ? `${data.order}. ` : ''}#${data.pr.number}${data.title ? ` ${data.title}` : ''}`;
  const body = (
    <>
      <span className="seat-ledger-row-text">
        <span>{title}</span>
        <small>
          {data.head && <code>{data.head.slice(0, 8)}</code>} {facts.join(' · ')}
          {live &&
            (fed ? (
              // The row already holds PR Watch's evidence; show how fresh it is.
              <span className="seat-ledger-live"> · PR Watch {live.freshness.label}</span>
            ) : (
              // A row written by hand: live PR Watch status beside it.
              <span className="seat-ledger-live">
                {' '}
                · PR Watch {live.headShort && <code>{live.headShort}</code>} {live.ci.label} ·{' '}
                {live.review.label}
                {live.merge.state === 'conflict' || live.merge.state === 'merged'
                  ? ` · ${live.merge.label}`
                  : ''}{' '}
                · {live.freshness.label}
              </span>
            ))}
        </small>
      </span>
      <State value={ready ? 'ready' : data.gate} label={ready ? 'gate ready' : data.gate} />
      <span className="seat-ledger-row-go" aria-hidden="true">
        <UiIcon name="forward" size={16} />
      </span>
    </>
  );
  return (
    <li className="seat-ledger-row seat-merge-row" data-gate-ready={ready || undefined}>
      {live ? (
        <Link className="seat-ledger-row-main" to={prPagePath(live)}>
          {body}
        </Link>
      ) : (
        <a
          className="seat-ledger-row-main"
          href={`https://github.com/${data.pr.repo}/pull/${data.pr.number}`}
          target="_blank"
          rel="noreferrer"
        >
          {body}
        </a>
      )}
      {data.ownerChatId && (
        <Link
          className="seat-merge-owner"
          to={`/chat/${encodeURIComponent(data.ownerChatId)}`}
          aria-label={`Open owner chat: ${chat(data.ownerChatId)}`}
        >
          Owner: {chat(data.ownerChatId)}
        </Link>
      )}
    </li>
  );
}

function entries<L extends Exclude<SeatLedgerName, 'needs_you'>>(view: SeatLedgerRead, _ledger: L) {
  return (view as SeatLedgerView<L>).entries as SeatLedgerEntry<L>[];
}

function LedgerRows({
  ledger,
  view,
  chatTitles,
  now,
  watched,
}: {
  ledger: SeatLedgerName;
  view: SeatLedgerRead;
  chatTitles: ReadonlyMap<string, string>;
  now: number;
  /** PR Watch statuses keyed by lower-case `owner/name#number`. */
  watched?: ReadonlyMap<string, PrMonitorStatus>;
}) {
  const chat = (id: string) => chatTitles.get(id) || `chat ${shortId(id)}`;
  let rows: ReactNode[];
  if (ledger === 'needs_you')
    rows = (view as NeedsYouView).items.map((item) => (
      <Row
        key={item.id}
        title={item.title}
        meta={`${item.chat ? item.chat.title || chat(item.chat.id) : 'Inbox'} · ${item.relation === 'unlinked' ? 'other chat' : item.relation} · ${formatAge(item.createdAt, now)}`}
        end={<State value={item.kind === 'approval' ? 'blocked' : 'pending'} label={item.kind} />}
        to={item.chat?.href ?? item.inboxHref ?? undefined}
      />
    ));
  else if (ledger === 'merge_queue')
    rows = [...entries(view, 'merge_queue')]
      .sort(
        (a, b) =>
          (a.data.order ?? 1e9) - (b.data.order ?? 1e9) ||
          Number(b.data.gateReady ?? false) - Number(a.data.gateReady ?? false) ||
          a.key.localeCompare(b.key),
      )
      .map((entry) => (
        <MergeQueueRow
          key={entry.key}
          entry={entry}
          // Live PR Watch evidence for the same PR, beside the ledger row.
          live={watched?.get(`${entry.data.pr.repo}#${entry.data.pr.number}`.toLowerCase())}
          chat={chat}
          now={now}
        />
      ));
  else if (ledger === 'workers') {
    const runtime = (view as SeatLedgerView<'workers'>).runtime ?? {};
    rows = entries(view, 'workers').map(({ key, data, updatedAt }) => {
      const live = runtime[data.chatId];
      const prs = live?.prs ?? data.prs ?? [];
      const telos = data.telosItemId ?? live?.telosItemId;
      const lastActivity = Math.max(live?.lastActivityAt ?? 0, updatedAt);
      return (
        <Row
          key={key}
          title={live?.title ? recordTitle(live.title) : chat(data.chatId)}
          meta={[
            data.task ?? data.role,
            telos ? `Telos ${telos}` : null,
            prs.length ? prs.map((pr) => `#${pr.split('#')[1]}`).join(', ') : 'no PRs',
            data.lastReport ? `reported: ${data.lastReport}` : null,
            `active ${formatAge(lastActivity, now)}`,
          ]
            .filter(Boolean)
            .join(' · ')}
          end={
            <State
              value={live?.state ?? data.state}
              label={live ? live.state : `${data.state} (reported)`}
            />
          }
          to={`/chat/${encodeURIComponent(data.chatId)}`}
        />
      );
    });
  } else if (ledger === 'decisions')
    rows = [...entries(view, 'decisions')]
      .sort((a, b) => Date.parse(b.data.at) - Date.parse(a.data.at))
      .map(({ key, data }) => (
        <Row
          key={key}
          title={data.decision}
          meta={`${data.by} · ${formatClock(Date.parse(data.at), now)}${data.supersedes ? ` · supersedes ${data.supersedes}` : ''} · source message`}
          to={`/chat/${encodeURIComponent(data.source.chatId)}`}
        />
      ));
  else
    rows = entries(view, 'incidents').map(({ key, data }) => (
      <Row
        key={key}
        title={data.incident}
        meta={`Cause: ${data.cause ?? 'unknown'} · Action: ${data.action ?? 'none yet'}`}
        end={<State value={data.status} />}
      />
    ));
  if (!rows.length)
    return (
      <p className="workspace-muted seat-ledger-empty">
        {ledger === 'needs_you'
          ? 'Nothing needs you.'
          : `Nothing in ${COS_LEDGER_NAMES[ledger]} yet.`}
      </p>
    );
  return <ul className="seat-ledger-rows">{rows}</ul>;
}

type UnavailableSource = NonNullable<NeedsYouView['unavailable']>[number];
/** A seat-derived Needs you source that failed this read: its items are missing. */
const UNAVAILABLE_SOURCE_CAPTIONS: Record<UnavailableSource, string> = {
  merge_ready: 'ready PRs couldn’t be checked',
  orphaned_prs: 'offline workers’ PRs couldn’t be checked',
  worker_held: 'held workers couldn’t be checked',
  landing_turn: 'landing train couldn’t be checked',
};

function provenance(
  ledger: SeatLedgerName,
  view: SeatLedgerRead,
  chatTitles: ReadonlyMap<string, string>,
  now: number,
) {
  if (ledger === 'needs_you') {
    const needs = view as NeedsYouView;
    const missing = (Object.keys(UNAVAILABLE_SOURCE_CAPTIONS) as UnavailableSource[])
      .filter((source) => needs.unavailable?.includes(source))
      .map((source) => ` · ${UNAVAILABLE_SOURCE_CAPTIONS[source]}`)
      .join('');
    return `View of Inbox${needs.scope === 'seat' ? ', limited to this seat’s chats' : ' across every chat'} · live · ${formatClock(needs.generatedAt, now)}${missing}`;
  }
  const stored = view as SeatLedgerView;
  if (!stored.revision) return 'No writes yet. Agents append through the Ledger tool.';
  return `Revision ${stored.revision} · last written by ${authorLabel(stored.updatedBy, chatTitles)} · ${formatClock(stored.updatedAt!, now)} · every write is kept`;
}

/** The structured record agents read and append through the Ledger tool. */
function agentRecord(ledger: SeatLedgerName, view: SeatLedgerRead, summary: SeatSummary) {
  if (ledger === 'needs_you') return view;
  const stored = view as SeatLedgerView;
  return {
    ledger: stored.ledger,
    seat: stored.seat,
    term: summary.seat.currentTerm?.term ?? null,
    revision: stored.revision,
    updatedBy: stored.updatedBy,
    updatedAt: stored.updatedAt ? new Date(stored.updatedAt).toISOString() : null,
    entries: stored.entries,
  };
}

function count(summary: SeatSummary, ledger: SeatLedgerName): number | null {
  return {
    needs_you: summary.counts.needsYou,
    merge_queue: summary.counts.mergeQueue,
    workers: summary.counts.workers,
    decisions: null,
    incidents: summary.counts.openIncidents,
  }[ledger];
}

/**
 * The five seat ledgers (mockup v002): a ledger switch with counts, a You /
 * Agents switch, the rows and their provenance. Shared by the phone page and
 * the desktop right panel.
 */
export function SeatLedgers({
  summary,
  ledger,
  mode,
  onLedger,
  onMode,
}: {
  summary: SeatSummary;
  ledger: SeatLedgerName;
  mode: SeatLedgerViewMode;
  onLedger: (ledger: SeatLedgerName) => void;
  onMode: (mode: SeatLedgerViewMode) => void;
}) {
  const read = useSeatLedger(summary.seat.id, ledger);
  const { sessions } = useSessionList();
  const chatTitles = useMemo(
    () => new Map(sessions.map((session) => [session.id, recordTitle(session.summary || '')])),
    [sessions],
  );
  const now = Date.now();
  // The merge queue shows live PR Watch status beside each agent-written row,
  // from the same shared overview read as All pull requests (no extra GitHub reads).
  usePrWatchRefresh({ overview: ledger === 'merge_queue' });
  const { sorted: prStatuses } = usePrOverviewStatuses();
  // The same PR can be watched in several chats; statuses arrive most urgent
  // first, so the first one per PR wins (never a stopped or finished duplicate).
  const watched = useMemo(() => {
    const byReference = new Map<string, PrMonitorStatus>();
    for (const status of prStatuses) {
      const key = status.reference.toLowerCase();
      if (!byReference.has(key)) byReference.set(key, status);
    }
    return byReference;
  }, [prStatuses]);
  // After a switch the previous ledger's value stays until the new read lands; never mix them.
  const view = read.value?.ledger === ledger ? read.value : null;
  return (
    <div className="seat-ledgers">
      <div className="seat-pills" role="group" aria-label="Ledgers">
        {COS_LEDGER_ORDER.map((name) => {
          const value = count(summary, name);
          const alert = !!value && (name === 'needs_you' || name === 'incidents');
          return (
            <button
              key={name}
              type="button"
              aria-pressed={ledger === name}
              aria-label={value ? `${COS_LEDGER_NAMES[name]}, ${value}` : COS_LEDGER_NAMES[name]}
              onClick={() => onLedger(name)}
            >
              {COS_LEDGER_NAMES[name]}
              {!!value && (
                <span className="seat-pill-count" data-alert={alert || undefined}>
                  {value}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="seat-pills" role="group" aria-label="View as">
        {(['you', 'agents'] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => onMode(value)}
          >
            {value === 'you' ? 'You' : 'Agents'}
          </button>
        ))}
      </div>
      <div className="seat-ledger-body" aria-live="polite" aria-busy={read.loading || undefined}>
        {read.error && (
          <div className="workspace-load-error" role="alert">
            <span>
              {view
                ? `Couldn’t refresh ${COS_LEDGER_NAMES[ledger]}. Showing the last copy.`
                : `${COS_LEDGER_NAMES[ledger]} couldn’t be read: ${read.error}`}
            </span>
            <button type="button" onClick={read.refresh}>
              Try again
            </button>
          </div>
        )}
        {!view && !read.error && <p className="workspace-muted">Reading the ledger…</p>}
        {view &&
          (mode === 'agents' ? (
            <>
              <pre className="seat-agent-record" tabIndex={0} aria-label="Structured ledger record">
                {JSON.stringify(agentRecord(ledger, view, summary), null, 2)}
              </pre>
              <p className="seat-ledger-provenance">
                Agents read this with the Ledger tool at term start and on wake; workers append
                their own reports. Every entry carries its author chat, time and source.
              </p>
            </>
          ) : (
            <>
              <LedgerRows
                ledger={ledger}
                view={view}
                chatTitles={chatTitles}
                now={now}
                watched={ledger === 'merge_queue' ? watched : undefined}
              />
              {ledger === 'needs_you' && (
                <Link className="seat-ledger-inbox" to="/inbox">
                  Open Inbox <UiIcon name="forward" size={16} />
                </Link>
              )}
              <p className="seat-ledger-provenance">{provenance(ledger, view, chatTitles, now)}</p>
            </>
          ))}
      </div>
    </div>
  );
}

/** Phone: Ledgers as a page over the seat chat. Back (or Escape) returns to the chat. */
export function SeatLedgersPage({
  summary,
  ledger,
  mode,
  onLedger,
  onMode,
  onClose,
}: {
  summary: SeatSummary;
  ledger: SeatLedgerName;
  mode: SeatLedgerViewMode;
  onLedger: (ledger: SeatLedgerName) => void;
  onMode: (mode: SeatLedgerViewMode) => void;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  return (
    <section className="seat-ledgers-page" aria-labelledby="seat-ledgers-heading">
      <button type="button" className="seat-ledgers-back" onClick={onClose}>
        <UiIcon name="back" size={16} /> Back to chat
      </button>
      <h1 id="seat-ledgers-heading" tabIndex={-1}>
        Ledgers
      </h1>
      <p className="workspace-muted seat-ledgers-description">
        {summary.seat.title} seat · the source of truth outside any one chat
        {summary.seat.currentTerm ? ` · Term ${summary.seat.currentTerm.term}` : ''}
      </p>
      <SeatLedgers
        summary={summary}
        ledger={ledger}
        mode={mode}
        onLedger={onLedger}
        onMode={onMode}
      />
    </section>
  );
}

/** Desktop: the right panel while the seat chat is open. */
export function SeatLedgersPanel(props: {
  summary: SeatSummary;
  ledger: SeatLedgerName;
  mode: SeatLedgerViewMode;
  onLedger: (ledger: SeatLedgerName) => void;
  onMode: (mode: SeatLedgerViewMode) => void;
}) {
  return (
    <section className="seat-ledgers-panel" aria-labelledby="seat-ledgers-panel-heading">
      <h2 id="seat-ledgers-panel-heading">
        <UiIcon name="layers" size={16} /> {props.summary.seat.title} ledgers
      </h2>
      <SeatLedgers {...props} />
    </section>
  );
}
