import { forwardRef, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { MitzoNotification, NeedsYouView } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import { useNotifications } from './NotificationProvider';
import { RequestDetail } from '../pages/NotificationsView';
import { apiFetch } from '../lib/api-fetch';
import { NeedsYouDismissalApiClient, type NeedsYouDismissal } from '@mitzo/client';
import { DISK_LOW_ITEM_ID, interactiveRespondRequest } from '@mitzo/protocol';
import {
  NEEDS_YOU_URGENT_MS,
  entryFromNotification,
  entryFromSeatItem,
  formatAge,
  formatExpiry,
  needsYouType,
  respondFailureCopy,
  resumeOutcomeCopy,
  rotateFailure,
  sortNeedsYou,
  type NeedsYouDecision,
  type NeedsYouEntry,
  type ResumeTimersResult,
  withDiskEntry,
} from '../lib/needs-you';
import { useDiskFloorReading } from '../hooks/useDiskFloor';
import type { LiveRead } from '../hooks/useLiveRead';
import type { InboxNeeds } from '../hooks/useCosSeat';

const INITIAL_ROWS = 5;
const dismissals = new NeedsYouDismissalApiClient(apiFetch);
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
  onResume,
  onRotate,
  onDismiss,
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
  onResume: () => void;
  onRotate: () => void;
  onDismiss: () => void;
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
            {entry.expiresAt !== undefined ? (
              <small className="needs-you-expiry">
                <UiIcon name="clock" size={16} />
                {formatExpiry(entry.expiresAt, now)}
              </small>
            ) : (
              entry.unanswered && (
                <small className="needs-you-expiry">
                  <UiIcon name="clock" size={16} />
                  Unanswered · its card expired
                </small>
              )
            )}
          </span>
          <span className="needs-you-chevron" aria-hidden="true">
            <UiIcon name="down" size={16} />
          </span>
        </button>
        {entry.resume && (
          <button
            type="button"
            className="home-secondary needs-you-resume"
            disabled={busy}
            aria-label={`Resume: ${entry.asked}`}
            onClick={onResume}
          >
            {busy ? 'Resuming…' : 'Resume'}
          </button>
        )}
        {entry.rotate && (
          <button
            type="button"
            className="home-secondary needs-you-resume"
            disabled={busy}
            aria-label={`Rotate now: ${entry.where}`}
            onClick={onRotate}
          >
            {busy ? 'Starting…' : 'Rotate now'}
          </button>
        )}
        <Link
          className="needs-you-jump"
          to={entry.target}
          aria-label={`${entry.targetLabel}: ${entry.where}`}
          title={entry.targetLabel}
        >
          <UiIcon name="forward" size={20} />
        </Link>
      </div>
      {error && (entry.resume || entry.rotate) && !open && (
        // One-tap actions report their failure without expanding the row.
        <p className="needs-you-error" role="alert">
          {error}
        </p>
      )}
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
                {entry.unanswered
                  ? 'This question expired before anyone answered it. Answer it in its chat, or dismiss it once it no longer matters.'
                  : expired
                    ? 'This request has expired. Its chat shows what happened next.'
                    : entry.kind === 'merge_ready'
                      ? 'These PRs pass every check PR Watch can see on their head. Their owner chat is not working on them: open it to merge through the exact-head gate, or hand the PRs to another worker.'
                      : entry.kind === 'worker_held'
                        ? 'This worker is held while Mitzo starts its successor, and the successor cannot start. The worker runs nothing until the successor takes over or the rotation is cancelled.'
                        : entry.kind === 'worker_rotation_due'
                          ? 'This worker reached the seat’s rotation rule, and the seat rotates workers only when you start it. Rotate now asks it to write its row and push, then hands its PRs, Watches and timers to a fresh successor; the worker becomes read-only.'
                          : entry.kind === 'worker_telos_reassign'
                            ? 'A rotation never moves Telos ownership. If the item still names the old worker, reassign it to the successor with the reviewed replace-owner flow from the successor’s chat.'
                            : entry.kind === 'seat_authority'
                              ? 'Seat rotation and check-in timers act under your newest Mitzo login. When no login is current they wait. Signing in again on any device keeps them running; a sign-out everywhere stops them until you sign in.'
                              : entry.kind === 'orphaned_prs'
                                ? 'This worker has been offline past the seat’s idle period and no live member watches these PRs, so Mitzo did not move them. Open the worker to continue, or ask the seat term to hand them to another worker.'
                                : entry.kind === 'disk'
                                  ? entry.id === DISK_LOW_ITEM_ID
                                    ? 'New chats, workspaces and sub-agents still start. The Disk page shows what is using space and what can be reclaimed.'
                                    : 'Free space is below the floor, so Mitzo refuses new chats, workspaces and sub-agents. Disk retention reclaims idle workspaces automatically; the Disk page shows what is using space and what can be reclaimed.'
                                  : entry.kind === 'resume'
                                    ? 'Mitzo retried these timers for about an hour and stopped. Resume sends nothing now: each timer runs at its next interval. Timers whose last check is uncertain are not included; check those in their chat.'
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
          {entry.fingerprint && (
            <div className="needs-you-dismiss">
              <button type="button" className="home-secondary" disabled={busy} onClick={onDismiss}>
                Dismiss
              </button>
              <small className="workspace-muted">
                Hides it here and in Inbox. It answers nothing
                {entry.kind === 'approval' || entry.kind === 'question'
                  ? '; a request still open stays answerable in its chat.'
                  : '.'}
              </small>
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
  const resumeRequests = useRef(new Map<string, string>());
  const [showAll, setShowAll] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [dismissed, setDismissed] = useState<NeedsYouDismissal[] | null>(null);
  // The seat view lists what a dismissal hides now, in its own scope; without
  // a seat the Inbox list comes from the dismissed-rows read.
  const shownDismissed: Array<{ itemId: string; title: string; dismissedAt?: number }> | null =
    seatView.value
      ? (seatView.value.dismissed ?? []).map((item) => ({ itemId: item.id, title: item.title }))
      : dismissed;
  const source = seatView.value ? seatView : inbox;
  const disk = useDiskFloorReading();
  const entries = useMemo(() => {
    // A disk below the floor blocks every new chat, so its row leads either source.
    // The seat view already carries it; the Inbox fallback adds it from the live reading.
    if (seatView.value)
      return withDiskEntry(
        sortNeedsYou(seatView.value.items.map((item) => entryFromSeatItem(item, chatTitles))),
        null,
        now,
      );
    if (inbox.value)
      return withDiskEntry(
        sortNeedsYou(inbox.value.items.map((item) => entryFromNotification(item, chatTitles))),
        disk,
        now,
      );
    return null;
  }, [seatView.value, inbox.value, chatTitles, disk, now]);
  const records = useMemo(
    () => new Map((inbox.value?.items ?? []).map((item) => [item.id, item] as const)),
    [inbox.value],
  );
  const fallbackDisk = !seatView.value && !!entries?.some((entry) => entry.kind === 'disk');
  const total = seatView.value?.count ?? (inbox.value?.total ?? 0) + (fallbackDisk ? 1 : 0);
  const shown = entries ? (showAll ? entries : entries.slice(0, INITIAL_ROWS)) : [];

  async function respond(entry: NeedsYouEntry, decision: NeedsYouDecision) {
    if (busy || !entry.respond) return;
    const { id } = entry;
    const { sessionId } = entry.respond;
    const request = interactiveRespondRequest(id, sessionId, decision);
    setBusy(id);
    setNotice('');
    setErrors(({ [id]: _cleared, ...rest }) => rest);
    let status = 0;
    let code: string | undefined;
    try {
      const response = await apiFetch(request.path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      });
      status = response.status;
      if (response.ok) {
        setNotice(`${decided[decision]}: ${entry.asked} (${entry.where})`);
        setOpen(null);
        return;
      }
      const body = (await response.json().catch(() => ({}))) as { code?: unknown };
      code = typeof body.code === 'string' ? body.code : undefined;
    } catch {
      // No reply: the answer may have settled. A repeat is safe: the route refuses an
      // already-settled request with approval_not_pending and never applies it twice.
      status = 0;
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
    });
    setErrors((old) => ({ ...old, [id]: respondFailureCopy(code, status) }));
  }

  function refreshAll() {
    seatView.refresh();
    inbox.refresh();
    void notifications?.refresh();
  }

  async function loadDismissed() {
    try {
      setDismissed(await dismissals.list());
    } catch (error) {
      console.warn('Needs you dismissed list failed', {
        stage: 'today_needs_you_dismissed',
        code: error instanceof Error ? error.message : 'no_response',
      });
      setDismissed(null);
      setNotice('Mitzo couldn’t load dismissed items. Try again.');
    }
  }

  /** Dismiss only hides the item: it never calls the respond route. */
  async function dismissOrRestore(
    action: 'dismiss' | 'restore',
    item: { id: string; fingerprint?: string; title: string },
  ) {
    if (busy) return;
    setBusy(item.id);
    setNotice('');
    setErrors(({ [item.id]: _cleared, ...rest }) => rest);
    let status = 0;
    try {
      const outcome =
        action === 'dismiss'
          ? await dismissals.dismiss({
              itemId: item.id,
              fingerprint: item.fingerprint ?? '',
              title: item.title,
            })
          : await dismissals.restore(item.id);
      if (outcome.ok) {
        setNotice(
          action === 'dismiss'
            ? `Dismissed: ${item.title}. Restore it from Dismissed.`
            : `Restored: ${item.title}.`,
        );
        setOpen(null);
        return;
      }
      status = outcome.status;
    } finally {
      setBusy(null);
      // Success or refusal, both lists reload: the seat view carries its own
      // Dismissed items; the Inbox fallback rereads them.
      refreshAll();
      if (showDismissed && !seatView.value) void loadDismissed();
    }
    console.warn('Needs you dismissal failed', {
      stage: 'today_needs_you_dismiss',
      code: status ? `http_${status}` : 'no_response',
      action,
      itemId: item.id,
    });
    setErrors((old) => ({
      ...old,
      [item.id]:
        status === 409
          ? 'This item changed after you opened it, so it is still listed. Review it before dismissing it.'
          : status === 404
            ? 'This item changed or is gone. The list has been refreshed.'
            : status === 401 || status === 403
              ? 'Sign in again to change Needs you.'
              : 'Mitzo couldn’t confirm the change. Refresh before trying again.',
    }));
  }

  async function resume(entry: NeedsYouEntry) {
    if (busy || !entry.resume) return;
    const { id } = entry;
    const { path, timers } = entry.resume;
    setBusy(id);
    setNotice('');
    setErrors(({ [id]: _cleared, ...rest }) => rest);
    let status = 0;
    // The same reviewed timer set reuses its request ID, so a repeat after a
    // lost reply is idempotent per timer instead of reporting false refusals.
    const key = JSON.stringify(timers);
    const requestId = resumeRequests.current.get(key) ?? crypto.randomUUID();
    resumeRequests.current.set(key, requestId);
    try {
      const response = await apiFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, timers }),
      });
      status = response.status;
      if (response.ok) {
        resumeRequests.current.delete(key);
        const result = (await response.json().catch(() => ({}))) as ResumeTimersResult;
        setNotice(resumeOutcomeCopy(result, timers.length));
        return;
      }
    } catch {
      status = 0;
    } finally {
      setBusy(null);
      seatView.refresh();
    }
    console.warn('Needs you timer resume failed', {
      stage: 'today_needs_you_resume',
      code: status ? `http_${status}` : 'no_response',
      timers: timers.length,
    });
    setErrors((old) => ({
      ...old,
      [id]:
        status === 401 || status === 403
          ? 'Sign in again to resume these timers.'
          : 'Mitzo couldn’t confirm the timers resumed. Refresh before trying again.',
    }));
  }

  /** Rotate now (manual worker policy): idempotent on the server, so a repeat
   * after a lost reply returns the same open rotation. */
  async function rotate(entry: NeedsYouEntry) {
    if (busy || !entry.rotate) return;
    const { id } = entry;
    setBusy(id);
    setNotice('');
    setErrors(({ [id]: _cleared, ...rest }) => rest);
    let status: number;
    let body: unknown;
    try {
      const response = await apiFetch(entry.rotate.path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      status = response.status;
      if (response.ok) {
        setNotice(`Rotation started for ${entry.where}. Its successor takes over shortly.`);
        return;
      }
      body = await response.json().catch(() => undefined);
    } catch {
      status = 0;
    } finally {
      setBusy(null);
      seatView.refresh();
    }
    const failure = rotateFailure(status, body);
    console.warn('Needs you worker rotation failed', {
      stage: 'today_needs_you_rotate',
      code: failure.code,
      status,
      item: id,
    });
    setErrors((old) => ({ ...old, [id]: failure.text }));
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
                  onResume={() => void resume(entry)}
                  onRotate={() => void rotate(entry)}
                  onDismiss={() =>
                    void dismissOrRestore('dismiss', {
                      id: entry.id,
                      fingerprint: entry.fingerprint,
                      title: entry.asked,
                    })
                  }
                />
              ))}
            </ul>
          )}
          <button
            type="button"
            className="workspace-text-link needs-you-dismissed-toggle"
            aria-expanded={showDismissed}
            onClick={() => {
              setShowDismissed((value) => !value);
              if (!showDismissed && !seatView.value) void loadDismissed();
            }}
          >
            {showDismissed ? 'Hide dismissed' : 'Show dismissed'}
          </button>
          {showDismissed && shownDismissed && (
            <ul className="needs-you-list needs-you-dismissed" aria-label="Dismissed">
              {shownDismissed.length === 0 && (
                <li className="workspace-muted">Nothing is dismissed.</li>
              )}
              {shownDismissed.map((item) => (
                <li key={item.itemId} className="needs-you-row">
                  <span className="needs-you-text">
                    {item.title}
                    {item.dismissedAt !== undefined && (
                      <small>Dismissed {formatAge(item.dismissedAt, now)}</small>
                    )}
                  </span>
                  <button
                    type="button"
                    className="home-secondary"
                    disabled={busy === item.itemId}
                    onClick={() =>
                      void dismissOrRestore('restore', { id: item.itemId, title: item.title })
                    }
                  >
                    Restore
                  </button>
                  {errors[item.itemId] && (
                    <p className="needs-you-error" role="alert">
                      {errors[item.itemId]}
                    </p>
                  )}
                </li>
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
