import { forwardRef, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { MitzoNotification, NeedsYouView } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { useNotifications } from './NotificationProvider';
import { RequestDetail } from '../pages/NotificationsView';
import { apiFetch } from '../lib/api-fetch';
import {
  NEEDS_YOU_URGENT_MS,
  entryFromNotification,
  entryFromSeatItem,
  formatAge,
  formatExpiry,
  needsYouType,
  respondFailureCopy,
  sortNeedsYou,
  type NeedsYouDecision,
  type NeedsYouEntry,
} from '../lib/needs-you';
import type { LiveRead } from '../hooks/useLiveRead';
import type { InboxNeeds } from '../hooks/useCosSeat';

const INITIAL_ROWS = 5;
const decided: Record<NeedsYouDecision, string> = { once: 'Allowed once', deny: 'Denied' };

function Row({
  entry,
  record,
  now,
  open,
  onToggle,
  busy,
  error,
  onRespond,
}: {
  entry: NeedsYouEntry;
  /** The full Inbox record, needed to review the complete request before deciding. */
  record?: MitzoNotification;
  now: number;
  open: boolean;
  onToggle: () => void;
  busy: boolean;
  error?: string;
  onRespond: (decision: NeedsYouDecision) => void;
}) {
  const id = useId();
  const left = entry.expiresAt === undefined ? undefined : entry.expiresAt - now;
  const expired = left !== undefined && left <= 0;
  const urgent = left !== undefined && !expired && left < NEEDS_YOU_URGENT_MS;
  const decidable = !!entry.respond && !!record && !expired;
  return (
    <li
      className="needs-you-row"
      data-urgent={urgent || undefined}
      data-expired={expired || undefined}
    >
      <div className="needs-you-row-main">
        <button
          type="button"
          className="needs-you-toggle"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
        >
          <span className="needs-you-text">
            <strong>{entry.asked}</strong>
            {entry.excerpt && <code className="needs-you-excerpt">{entry.excerpt}</code>}
            <small>
              <span className="needs-you-where">{entry.where}</span>
              {' · '}
              {needsYouType(entry)} · {formatAge(entry.createdAt, now)}
            </small>
            {entry.expiresAt !== undefined && (
              <small className="needs-you-expiry">
                <UiIcon name="clock" size={16} />
                {formatExpiry(entry.expiresAt, now)}
              </small>
            )}
          </span>
          <span className="needs-you-chevron" aria-hidden="true">
            <UiIcon name="down" size={16} />
          </span>
        </button>
        <Link
          className="needs-you-jump"
          to={entry.target}
          aria-label={`${entry.targetLabel}: ${entry.where}`}
          title={entry.targetLabel}
        >
          <UiIcon name="forward" size={20} />
        </Link>
      </div>
      {open && (
        <div id={id} className="needs-you-detail">
          {decidable ? (
            <RequestDetail
              item={record}
              busy={busy}
              decisions={entry.respond!.decisions}
              onRespond={(decision) => {
                if (decision !== 'always') onRespond(decision);
              }}
            />
          ) : (
            <div className="needs-you-elsewhere">
              <p className="workspace-muted">
                {expired
                  ? 'This request has expired. Its chat shows what happened next.'
                  : entry.respond
                    ? 'Open the chat to review the full request.'
                    : entry.kind === 'inbox'
                      ? 'Review this in Inbox.'
                      : 'This request is answered in its own chat.'}
              </p>
              <Link className="home-secondary" to={entry.target}>
                {entry.targetLabel}
                <UiIcon name="forward" size={16} />
              </Link>
            </div>
          )}
          {error && (
            <p className="needs-you-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Every pending approval, question and Inbox request across chats, soonest
 * deadline first. Rows come from the seat store's Needs you view when a seat
 * exists, otherwise straight from Inbox. Decisions reuse the existing
 * notification respond route and the full Inbox request review.
 */
export const NeedsYouList = forwardRef<
  HTMLHeadingElement,
  {
    seatView: LiveRead<NeedsYouView | null>;
    inbox: LiveRead<InboxNeeds>;
    chatTitles: ReadonlyMap<string, string>;
    now: number;
  }
>(function NeedsYouList({ seatView, inbox, chatTitles, now }, heading) {
  const notifications = useNotifications();
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [showAll, setShowAll] = useState(false);
  // An unconfirmed answer is retried with its original request id.
  const attempts = useRef(new Map<string, string>());
  const source = seatView.value ? seatView : inbox;
  const entries = useMemo(() => {
    if (seatView.value)
      return sortNeedsYou(seatView.value.items.map((item) => entryFromSeatItem(item, chatTitles)));
    if (inbox.value)
      return sortNeedsYou(inbox.value.items.map((item) => entryFromNotification(item, chatTitles)));
    return null;
  }, [seatView.value, inbox.value, chatTitles]);
  const records = useMemo(
    () => new Map((inbox.value?.items ?? []).map((item) => [item.id, item] as const)),
    [inbox.value],
  );
  const total = seatView.value?.count ?? inbox.value?.total ?? 0;
  const shown = entries ? (showAll ? entries : entries.slice(0, INITIAL_ROWS)) : [];

  async function respond(entry: NeedsYouEntry, decision: NeedsYouDecision) {
    if (busy || !entry.respond) return;
    const { id } = entry;
    const { sessionId } = entry.respond;
    const key = `${id}\n${decision}`;
    const requestId = attempts.current.get(key) ?? crypto.randomUUID();
    attempts.current.set(key, requestId);
    setBusy(id);
    setNotice('');
    setErrors(({ [id]: _cleared, ...rest }) => rest);
    let status = 0;
    let code: string | undefined;
    try {
      const response = await apiFetch(`/api/notifications/${encodeURIComponent(id)}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, decision, requestId }),
      });
      status = response.status;
      if (response.ok) {
        attempts.current.delete(key);
        setNotice(`${decided[decision]}: ${entry.asked} (${entry.where})`);
        setOpen(null);
        return;
      }
      const body = (await response.json().catch(() => ({}))) as { code?: unknown };
      code = typeof body.code === 'string' ? body.code : undefined;
      attempts.current.delete(key); // A definite refusal: a later attempt is a new request.
    } catch {
      status = 0; // Unconfirmed: keep the request id for an identical retry.
    } finally {
      setBusy(null);
      seatView.refresh();
      inbox.refresh();
      void notifications?.refresh();
    }
    console.warn('Needs you decision failed', {
      stage: 'today_needs_you_respond',
      code: code ?? (status ? `http_${status}` : 'no_response'),
      notificationId: id,
      sessionId,
      requestId,
    });
    setErrors((old) => ({ ...old, [id]: respondFailureCopy(code, status) }));
  }

  return (
    <section className="needs-you" aria-labelledby="needs-you-title">
      <div className="needs-you-heading">
        <h3 id="needs-you-title" ref={heading} tabIndex={-1}>
          Needs you
        </h3>
        {entries && <span className="needs-you-count">{total}</span>}
        <Link className="workspace-text-link" to="/inbox?view=needs">
          Inbox
        </Link>
      </div>
      <p className="needs-you-notice" role="status">
        {notice}
      </p>
      {!entries && (seatView.loading || inbox.loading) ? (
        <p className="workspace-muted" role="status">
          Checking your chats for requests…
        </p>
      ) : !entries ? (
        <div className="workspace-load-error needs-you-failure" role="alert">
          <span>
            Mitzo couldn’t load requests from your chats, so some may be waiting. Open Inbox or try
            again.
          </span>
          <button
            type="button"
            onClick={() => {
              seatView.refresh();
              inbox.refresh();
            }}
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          {source.error && (
            <div className="workspace-load-error needs-you-failure" role="alert">
              <span>
                Couldn’t refresh. Last updated {formatAge(source.fetchedAt ?? now, now)}; newer
                requests may be missing.
              </span>
              <button type="button" onClick={source.refresh}>
                Try again
              </button>
            </div>
          )}
          {entries.length === 0 ? (
            <p className="workspace-muted needs-you-empty">
              Nothing is waiting for you in any chat.
            </p>
          ) : (
            <ul className="needs-you-list">
              {shown.map((entry) => (
                <Row
                  key={entry.id}
                  entry={entry}
                  record={records.get(entry.id)}
                  now={now}
                  open={open === entry.id}
                  onToggle={() => setOpen((id) => (id === entry.id ? null : entry.id))}
                  busy={busy === entry.id}
                  error={errors[entry.id]}
                  onRespond={(decision) => void respond(entry, decision)}
                />
              ))}
            </ul>
          )}
          {entries.length > INITIAL_ROWS && (
            <button
              type="button"
              className="home-secondary needs-you-more"
              aria-expanded={showAll}
              onClick={() => setShowAll((value) => !value)}
            >
              {showAll ? 'Show fewer' : `Show ${entries.length - INITIAL_ROWS} more`}
            </button>
          )}
          {total > entries.length && (
            <p className="workspace-muted">
              Showing {entries.length} of {total}. <Link to="/inbox?view=needs">Open Inbox</Link>{' '}
              for the rest.
            </p>
          )}
        </>
      )}
    </section>
  );
});
