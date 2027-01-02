import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  SeatDetail,
  SeatLedgerView,
  SeatSnapshotItem,
  SeatSnapshotPending,
  SeatSummary,
} from '@mitzo/protocol';
import { HomeDialog } from './HomeDialog';
import { UiIcon } from './UiIcon';
import { SeatMeter } from './SeatMeter';
import { BindingRequestBanner } from './SeatChatRow';
import {
  seatCheckIn,
  seatCheckInDetail,
  seatMutation,
  useCosSeats,
  useSeatDetail,
  useSeatLedger,
  useSeatWorkerRotation,
  useSeatTelosItemSearch,
  useSessionTimerList,
} from '../hooks/useCosSeat';
import { useSessionList } from '../hooks/useSessionList';
import { formatClock, nextSeatTerm, shortId } from '../lib/cos-seat';
import {
  closeSeatDialog,
  openSeatCharter,
  openSeatEditor,
  openSeatManager,
  useSeatDialog,
} from '../lib/seat-dialogs';
import { charterPreview, charterSource, defaultCharter, storedCharter } from '../lib/seat-charter';
import { SeatEditorDialog, SeatManagerDialog } from './SeatManager';
import { SeatCharterDialog } from './SeatCharterEditor';
import { createBrowserId } from '../lib/browser-crypto';
import { readContextUsage } from '../lib/context-usage';
import { recordTitle } from '../lib/record-title';
import {
  describeWorkerRotation,
  workerContextText,
  workerRotationPolicy,
} from '../lib/worker-rotation-policy';
import type { Session } from '../types/chat';
import '../styles/cos-seat.css';

const GUARDRAILS: Array<[string, string]> = [
  ['No built-in sub-agents from the seat', 'Workers are separate chats with their own sessions.'],
  ['Short commands', 'Each command under 60 s; long work goes to workers.'],
  [
    'Merges only through the exact-head gate',
    'Green CI and Centaur merge on the exact head, no open blockers. No admin merge, no deploy.',
  ],
  ['Writes only to its ledgers and its own chat', 'Workers own their PRs.'],
];

function chatName(sessions: readonly Session[], id: string) {
  const title = recordTitle(sessions.find((session) => session.id === id)?.summary || '');
  return title || `chat ${shortId(id)}`;
}

/** A chat chooser over recent chats; the value is a chat id. */
function ChatSelect({
  id,
  label,
  sessions,
  exclude,
  value,
  onChange,
}: {
  id: string;
  label: string;
  sessions: readonly Session[];
  exclude: ReadonlySet<string>;
  value: string;
  onChange: (value: string) => void;
}) {
  const options = [...sessions]
    .filter((session) => !exclude.has(session.id))
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, 60);
  return (
    <label className="seat-field" htmlFor={id}>
      <span>{label}</span>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Choose a chat</option>
        {options.map((session) => (
          <option key={session.id} value={session.id}>
            {recordTitle(session.summary || '') || 'Untitled chat'} · {shortId(session.id)}
          </option>
        ))}
      </select>
    </label>
  );
}

type TermStartResult = { term: { term: number }; snapshotPending?: SeatSnapshotPending | null };
/** A handover whose snapshot Telos couldn't take still started the term; say so. */
function snapshotPendingNote(result: TermStartResult) {
  return result.snapshotPending
    ? ' Its handover snapshot isn’t in Telos yet; Mitzo keeps it here and retries (see Seat info).'
    : '';
}

/** One confirmable term change, with a request id kept for an exact retry. */
function useTermBinding(summary: SeatSummary) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const pending = useRef<{ chatId: string; requestId: string } | null>(null);
  async function bind(chatId: string) {
    if (pending.current?.chatId !== chatId)
      pending.current = { chatId, requestId: createBrowserId() };
    setBusy(true);
    setError('');
    setDone('');
    try {
      const result = await seatMutation<TermStartResult>(
        `/${encodeURIComponent(summary.seat.id)}/terms`,
        {
          chatId,
          reason: 'Bound by the operator in Mitzo',
          expectedTerm: summary.seat.currentTerm?.term ?? 0,
          requestId: pending.current.requestId,
        },
      );
      pending.current = null;
      setDone(`Term ${result.term.term} started.${snapshotPendingNote(result)}`);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The term change was not confirmed.');
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { bind, busy, error, done };
}

function termEffect(summary: SeatSummary, chat: string) {
  const current = summary.seat.currentTerm;
  return current
    ? `${chat} becomes Term ${current.term + 1}. Mitzo first snapshots the ledgers to the seat’s Telos item (if Telos is unavailable, it keeps the snapshot here and retries); Term ${current.term} then becomes read-only history. Its check-in timers, queued messages and PR Watch then move to ${chat}.`
    : `${chat} becomes Term ${nextSeatTerm(summary)}. It can read and write all five ledgers.${coldStartNote(summary)}`;
}

/** An empty seat hands nothing over; say what the new term will be asked to do. */
function coldStartNote(summary: SeatSummary) {
  const empty = Object.values(summary.ledgerRevisions).every((revision) => revision === 0);
  // A seat gets its own Telos item at its first handover; name it only if it has one.
  const sources = summary.seat.telosItemId ? 'predecessors and Telos item' : 'predecessors';
  return empty
    ? ` The ledgers are empty, so before its first check-in it is asked to seed them from the ${sources} shown here.`
    : '';
}

/**
 * The seat's Telos item as a link (Mitzo creates it at the first handover),
 * with a "Change…" picker that searches items by name within the seat's
 * labels. No raw ids to type.
 */
function SnapshotItemField({ detail }: { detail: SeatDetail }) {
  const item = detail.snapshotItem ?? null;
  const seatPath = `/${encodeURIComponent(detail.seat.id)}`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const results = useSeatTelosItemSearch(detail.seat.id, query, open);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  async function choose(choice: SeatSnapshotItem) {
    setBusy(true);
    setMessage(null);
    try {
      await seatMutation(seatPath, { telosItemId: choice.id }, 'PATCH');
      setOpen(false);
      setQuery('');
      setMessage({ error: false, text: `Snapshots now go to ${choice.summary ?? 'that item'}.` });
    } catch (failure) {
      setMessage({ error: true, text: failure instanceof Error ? failure.message : 'Not saved.' });
    } finally {
      setBusy(false);
    }
  }
  const searchId = `seat-telos-search-${detail.seat.id}`;
  // Its own key/value list, so the picker and status below stay outside any <dl>.
  return (
    <>
      <dl className="seat-kv seat-kv-continued">
        <div>
          <dt>Telos item</dt>
          <dd>
            {item ? (
              <Link to={`/todos/${encodeURIComponent(item.id)}`}>
                {item.summary ?? 'Open the seat’s Telos item'}
              </Link>
            ) : (
              'Created automatically at the first handover.'
            )}{' '}
            · handover snapshots and compacted history{' '}
            {!open && (
              <button
                type="button"
                className="seat-link-button"
                onClick={() => {
                  setOpen(true);
                  setMessage(null);
                }}
              >
                {item ? 'Change…' : 'Choose…'}
              </button>
            )}
          </dd>
        </div>
      </dl>
      {open && (
        <div
          className="seat-confirm seat-item-picker"
          role="group"
          aria-label="Choose a Telos item"
        >
          <label className="seat-field" htmlFor={searchId}>
            <span>
              {detail.seat.seatClass === 'personal'
                ? 'Search your personal Telos items'
                : 'Search Telos items (personal items are not offered)'}
            </span>
            <input
              id={searchId}
              type="search"
              value={query}
              placeholder="Item name"
              autoComplete="off"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {results.error ? (
            <p className="seat-error" role="alert">
              {results.error}
            </p>
          ) : results.items === null ? (
            <p className="workspace-muted" role="status">
              Searching…
            </p>
          ) : results.items.length ? (
            <ul className="seat-list seat-item-options" aria-label="Telos items">
              {results.items.map((option) => (
                <li key={option.id}>
                  <button
                    type="button"
                    className="seat-item-option"
                    disabled={busy || option.id === item?.id}
                    aria-current={option.id === item?.id ? 'true' : undefined}
                    onClick={() => void choose(option)}
                  >
                    <b>{option.summary}</b>
                    <small>{option.id === item?.id ? 'Current item' : option.status}</small>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="workspace-muted">No open Telos items match.</p>
          )}
          <div className="seat-banner-actions">
            <button type="button" className="home-secondary" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {message && (
        <p
          className={message.error ? 'seat-error' : 'seat-success'}
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}
    </>
  );
}

/** Handover snapshots Telos couldn't take yet: kept on this Mac and retried. */
function PendingSnapshotNotice({ detail }: { detail: SeatDetail }) {
  const pending = detail.terms.filter((term) => term.snapshotPending);
  if (!pending.length) return null;
  const latest = pending[pending.length - 1]!;
  const status = latest.snapshotPending!;
  return (
    <div className="seat-banner" role="status">
      <p>
        {pending.length === 1
          ? `The Term ${latest.term} handover snapshot isn’t in Telos yet.`
          : `${pending.length} handover snapshots aren’t in Telos yet.`}{' '}
        {status.code === 'telos_item_unavailable'
          ? 'The seat’s Telos item couldn’t be created.'
          : 'Telos didn’t save it.'}{' '}
        Mitzo keeps it on this Mac and retries every 10 minutes (attempt {status.attempts}, last{' '}
        {formatClock(status.lastAttemptAt)}). Older ledger writes stay until it’s saved.
      </p>
    </div>
  );
}

/** "Continues <nearest predecessor> and N earlier"; nothing for a first-generation
 * worker, or when the server sends no lineage (older servers omit it). */
function WorkerLineage({
  predecessors,
  sessions,
}: {
  predecessors: readonly string[];
  sessions: readonly Session[];
}) {
  const nearest = predecessors[0];
  if (!nearest) return null;
  return (
    <small>
      Continues{' '}
      <Link to={`/chat/${encodeURIComponent(nearest)}`}>{chatName(sessions, nearest)}</Link>
      {predecessors.length > 1 ? ` and ${predecessors.length - 1} earlier` : ''}
    </small>
  );
}

function WorkersSection({
  detail,
  sessions,
}: {
  detail: SeatDetail;
  sessions: readonly Session[];
}) {
  const workers = useSeatLedger(detail.seat.id, 'workers');
  const rotation = useSeatWorkerRotation(detail.seat.id);
  const rotationMissing = rotation.value ? rotation.value.unavailable : !!rotation.error;
  const [chatId, setChatId] = useState('');
  const [role, setRole] = useState('Worker');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const request = useRef<{ key: string; id: string } | null>(null);
  const view = workers.value as SeatLedgerView<'workers'> | null;
  const rows = view?.entries ?? [];
  const runtime = view?.runtime ?? {};
  const policy = workerRotationPolicy(detail.seat);
  async function run(path: string, body: Record<string, unknown>, key: string, ok: string) {
    if (request.current?.key !== key) request.current = { key, id: createBrowserId() };
    setBusy(true);
    setMessage(null);
    try {
      await seatMutation(path, { ...body, requestId: request.current.id });
      request.current = null;
      setMessage({ error: false, text: ok });
      return true;
    } catch (failure) {
      setMessage({
        error: true,
        text: failure instanceof Error ? failure.message : 'Not confirmed.',
      });
      return false;
    } finally {
      setBusy(false);
    }
  }
  const base = `/${encodeURIComponent(detail.seat.id)}/workers`;
  return (
    <section aria-labelledby={`seat-workers-${detail.seat.id}`}>
      <h3 id={`seat-workers-${detail.seat.id}`}>Workers</h3>
      {workers.error && !workers.value && (
        <p className="seat-error" role="alert">
          Workers couldn’t be read: {workers.error}
        </p>
      )}
      {rotationMissing && !!rows.length && (
        <p className="workspace-muted">
          Rotation limits couldn’t be read; compaction counts are each chat’s total.
        </p>
      )}
      {rows.length ? (
        <ul className="seat-list">
          {rows.map((row) => (
            <li key={row.key}>
              <span>
                <Link to={`/chat/${encodeURIComponent(row.data.chatId)}`}>
                  {chatName(sessions, row.data.chatId)}
                </Link>
                <small>
                  {row.data.role} · {row.data.state}
                  {row.data.lastReport ? ` · ${row.data.lastReport}` : ''}
                </small>
                <small className="seat-worker-context">
                  <SeatMeter
                    percentage={runtime[row.key]?.context?.percent ?? null}
                    threshold={policy.contextPercent}
                  />
                  {workerContextText(
                    runtime[row.key]?.context ?? null,
                    rotation.value?.workers[row.key],
                  )}
                </small>
                <WorkerLineage
                  predecessors={runtime[row.key]?.predecessors ?? []}
                  sessions={sessions}
                />
              </span>
              {detail.seat.archivedAt === null && (
                <button
                  type="button"
                  className="home-secondary"
                  disabled={busy}
                  aria-label={`Rotate worker ${chatName(sessions, row.data.chatId)}`}
                  onClick={() =>
                    void run(
                      `${base}/${encodeURIComponent(row.data.chatId)}/rotate`,
                      {},
                      `rotate:${row.data.chatId}`,
                      'Rotation started: the worker writes its row and pushes, then a successor takes over.',
                    )
                  }
                >
                  Rotate
                </button>
              )}
              <button
                type="button"
                className="home-secondary"
                disabled={busy}
                aria-label={`Remove worker ${chatName(sessions, row.data.chatId)}`}
                onClick={() =>
                  void run(
                    `${base}/remove`,
                    { chatId: row.data.chatId },
                    `remove:${row.data.chatId}`,
                    'Worker removed. Its earlier reports stay in history.',
                  )
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        workers.value && <p className="workspace-muted">No workers registered.</p>
      )}
      {detail.seat.archivedAt === null && (
        <form
          className="seat-inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run(
              base,
              { chatId, role: role.trim() },
              `add:${chatId}:${role}`,
              'Worker registered.',
            ).then((ok) => ok && setChatId(''));
          }}
        >
          <ChatSelect
            id={`seat-worker-chat-${detail.seat.id}`}
            label="Register a worker chat"
            sessions={sessions}
            exclude={
              new Set([...rows.map((row) => row.key), detail.seat.currentTerm?.chatId ?? ''])
            }
            value={chatId}
            onChange={setChatId}
          />
          <label className="seat-field" htmlFor={`seat-worker-role-${detail.seat.id}`}>
            <span>Role</span>
            <input
              id={`seat-worker-role-${detail.seat.id}`}
              value={role}
              maxLength={120}
              onChange={(event) => setRole(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="home-secondary"
            disabled={busy || !chatId || !role.trim()}
          >
            Register worker
          </button>
        </form>
      )}
      {message && (
        <p
          className={message.error ? 'seat-error' : 'seat-success'}
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

const LEDGER_TITLES: Record<string, string> = {
  merge_queue: 'Merge queue',
  workers: 'Workers',
  decisions: 'Decisions',
  incidents: 'Incidents',
};
const COMPACTION_REASONS: Record<string, string> = {
  no_telos_item: 'The seat’s Telos item is created when compaction first needs it.',
  telos_item_unavailable:
    'Telos couldn’t create the seat’s item; every write was kept and it retries later.',
  no_snapshot: 'Waiting for a handover snapshot in Telos before older writes can be compacted.',
  archive_unavailable: 'The Telos archive is unavailable on this host.',
  archive_failed: 'The Telos archive failed; every write was kept and it retries later.',
  archive_unconfirmed: 'The Telos archive was not confirmed; every write was kept.',
  confidential_entries: 'Confidential entries are never archived.',
};
function kilobytes(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** Ledger storage: open rows against caps, retained writes, compaction, decisions to review. */
export function LedgerStorageSection({ detail }: { detail: SeatDetail }) {
  const storage = detail.storage;
  const decisions = useSeatLedger(detail.seat.id, 'decisions');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const request = useRef<{ key: string; id: string } | null>(null);
  if (!storage) return null;
  const rows = (decisions.value as SeatLedgerView<'decisions'> | null)?.entries ?? [];
  const review = rows.filter((row) => storage.decisionsToReview.includes(row.key));
  const last = storage.lastCompaction;
  async function promote(key: string) {
    if (request.current?.key !== key) request.current = { key, id: createBrowserId() };
    setBusy(true);
    setMessage(null);
    try {
      await seatMutation(`/${encodeURIComponent(detail.seat.id)}/decisions/promote`, {
        key,
        requestId: request.current.id,
      });
      request.current = null;
      setMessage({ error: false, text: 'Promoted to the charter; the decision row closed.' });
    } catch (failure) {
      setMessage({
        error: true,
        text: failure instanceof Error ? failure.message : 'Not confirmed.',
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby={`seat-storage-${detail.seat.id}`}>
      <h3 id={`seat-storage-${detail.seat.id}`}>Ledger storage</h3>
      <ul className="seat-list" aria-label="Ledger storage">
        {storage.ledgers.map((ledger) => (
          <li key={ledger.ledger}>
            <span>
              <b>{LEDGER_TITLES[ledger.ledger] ?? ledger.ledger}</b>
              <small>
                {ledger.openRows}/{ledger.cap} open rows
                {ledger.openRows > ledger.cap ? ' (over cap)' : ''} · {ledger.retainedWrites} writes
                kept ({kilobytes(ledger.retainedBytes)}) · revision {ledger.revision}
                {ledger.checkpoint
                  ? ` · ${ledger.checkpoint.writes} compacted through revision ${ledger.checkpoint.throughRevision}`
                  : ''}
              </small>
            </span>
          </li>
        ))}
      </ul>
      <p className="workspace-muted">
        {last
          ? last.status === 'compacted'
            ? `Last compaction ${formatClock(last.at)}: ${last.writes ?? 0} writes archived to Telos.`
            : last.status === 'nothing_due'
              ? `Checked ${formatClock(last.at)}: nothing due for compaction.`
              : `Compaction ${last.status} ${formatClock(last.at)}: ${COMPACTION_REASONS[last.code ?? ''] ?? last.code ?? 'unknown reason'}`
          : 'Not compacted yet.'}
      </p>
      {review.length > 0 && (
        <>
          <p>
            Decisions older than 7 days: promote lasting rules to the charter, or let the term close
            them.
          </p>
          <ul className="seat-list" aria-label="Decisions to review">
            {review.map((row) => (
              <li key={row.key}>
                <span>
                  {row.data.decision}
                  <small>
                    {row.data.by} · {row.data.at}
                  </small>
                </span>
                <button
                  type="button"
                  className="home-secondary"
                  disabled={busy || detail.seat.archivedAt !== null}
                  aria-label={`Promote decision ${row.key} to the charter`}
                  onClick={() => void promote(row.key)}
                >
                  Promote to charter
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {message && (
        <p
          className={message.error ? 'seat-error' : 'seat-success'}
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

function SeatInfoBody({ detail, sessions }: { detail: SeatDetail; sessions: readonly Session[] }) {
  const timers = useSessionTimerList();
  const [chatId, setChatId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const binding = useTermBinding(detail);
  const current = detail.seat.currentTerm;
  const termChat = current ? sessions.find((session) => session.id === current.chatId) : undefined;
  const usage = readContextUsage(termChat?.contextUsage)?.percentage ?? null;
  const checkIn = seatCheckIn(timers, current?.chatId);
  const history = [...detail.terms].sort((a, b) => b.term - a.term);
  const personal = detail.seat.seatClass === 'personal';
  const archived = detail.seat.archivedAt !== null;
  const readsPersonal = detail.seat.readableLabels.includes('personal');
  const rotation = detail.seat.rotation;
  return (
    <div className="seat-info">
      <p className="workspace-muted">
        The seat outlives any one chat. Terms rotate; ledgers, check-ins and decisions stay with the
        seat.
      </p>
      <div className="seat-banner-actions">
        <button
          type="button"
          className="home-secondary"
          onClick={() => openSeatEditor(detail.seat.id, 'info')}
        >
          <UiIcon name="edit" size={16} /> Edit seat
        </button>
        <button type="button" className="home-secondary" onClick={openSeatManager}>
          Manage seats
        </button>
      </div>
      {archived && (
        <p className="seat-archived" role="status">
          Archived {formatClock(detail.seat.archivedAt!)}. Its terms and ledgers are read-only
          history. Restore it in Manage seats to choose a new term chat.
        </p>
      )}
      <dl className="seat-kv">
        <div>
          <dt>Scope</dt>
          <dd>{detail.seat.scope || 'Not described'}</dd>
        </div>
        <div>
          <dt>Seat id</dt>
          <dd>
            <code>{detail.seat.id}</code> · a chat asks to join with this id
          </dd>
        </div>
        <div>
          <dt>Repositories</dt>
          <dd>
            {detail.seat.repositories.length
              ? detail.seat.repositories
                  .map(
                    (entry) =>
                      `${entry.repo}${entry.paths?.length ? ` (${entry.paths.join(', ')})` : ''}${entry.mergeOrder ? ' · sequences landing turns' : ''}`,
                  )
                  .join('; ')
              : 'None recorded. Edit seat to add the repositories it owns.'}
          </dd>
        </div>
        <div>
          <dt>Labels</dt>
          <dd>
            {personal
              ? 'Personal data only. Chats that have joined a work seat can’t join.'
              : readsPersonal
                ? 'Work and personal data. Chats that have joined a personal seat can’t join.'
                : 'Work data only. Chats that have joined a personal seat can’t join.'}{' '}
            Confidential data needs a per-grant record, which isn’t available yet.
          </dd>
        </div>
        {detail.seat.symposiumProfileId && (
          <div>
            <dt>Profile</dt>
            <dd>Symposium profile {detail.seat.symposiumProfileId} · stored only, not used yet</dd>
          </div>
        )}
        <div>
          <dt>Current term</dt>
          <dd>
            {current ? (
              <>
                Term {current.term} ·{' '}
                <Link to={`/chat/${encodeURIComponent(current.chatId)}`}>
                  {chatName(sessions, current.chatId)}
                </Link>{' '}
                · since {formatClock(current.startedAt)}
              </>
            ) : (
              'No chat holds the seat.'
            )}
          </dd>
        </div>
        <div>
          <dt>Context</dt>
          <dd>
            {usage === null ? 'Not reported' : `${usage}%`} · new term at {rotation.contextPercent}%
          </dd>
        </div>
      </dl>
      {current && <SeatMeter percentage={usage} threshold={rotation.contextPercent} size="large" />}
      <dl className="seat-kv">
        <div>
          <dt>Rotation</dt>
          <dd>
            {rotation.mode === 'auto'
              ? `Automatic at ${rotation.contextPercent}% context or after a compaction, at an idle check-in once the term has run 2 hours, or 5 minutes after a stuck turn. No approval; check-ins and PR Watch move with the seat.`
              : `You start each new term (Start it now in the seat chat); Mitzo shows it as due at ${rotation.contextPercent}% context, after a compaction or a stuck turn.`}{' '}
            To choose the next chat yourself, use the chooser below.
          </dd>
        </div>
        <div>
          <dt>Worker rotation</dt>
          <dd>{describeWorkerRotation(workerRotationPolicy(detail.seat))}</dd>
        </div>
        <div>
          <dt>Reviewer auto-start</dt>
          <dd>
            {detail.seat.reviewerAutoStart
              ? `On: ${detail.seat.reviewerAutoStart.account.accountId} · ${detail.seat.reviewerAutoStart.account.model} (${detail.seat.reviewerAutoStart.account.provider}) starts a read-only reviewer without a card for a seat worker's pull request when the PR author is a different model family (Claude reviewers aren't qualified yet). At most ${detail.seat.reviewerAutoStart.maxConcurrent} live, idle stop after ${detail.seat.reviewerAutoStart.idleMinutes} minutes.${
                  detail.seat.reviewerAutoStart.account.provider === 'openai-codex'
                    ? ''
                    : ' This provider is not qualified (Local Mac Codex only), so nothing starts until it is changed in Edit seat.'
                }`
              : 'Off. Every reviewer proposal is an approval card.'}{' '}
            Change it in Edit seat.
          </dd>
        </div>
        <div>
          <dt>Check-ins</dt>
          <dd
            data-tone={
              checkIn.state === 'blocked' || checkIn.state === 'paused' ? 'warning' : undefined
            }
          >
            {current ? seatCheckInDetail(checkIn) : 'No term chat.'}
          </dd>
        </div>
      </dl>
      <SnapshotItemField key={detail.seat.telosItemId ?? ''} detail={detail} />
      <PendingSnapshotNotice detail={detail} />

      <section aria-labelledby={`seat-charter-${detail.seat.id}`}>
        <h3 id={`seat-charter-${detail.seat.id}`}>Charter</h3>
        <p className="workspace-muted">
          Standing instructions the term and workers receive with every turn.
        </p>
        <dl className="seat-kv">
          {(['term', 'worker'] as const).map((kind) => {
            const text = storedCharter(detail.seat, kind) ?? defaultCharter(detail.seat, kind);
            return (
              <div key={kind}>
                <dt>{kind === 'term' ? 'Term' : 'Workers'}</dt>
                <dd>
                  <b>{charterSource(detail.seat, kind)}</b> · {charterPreview(text)}
                </dd>
              </div>
            );
          })}
        </dl>
        <button
          type="button"
          className="home-secondary"
          onClick={() => openSeatCharter(detail.seat.id)}
        >
          <UiIcon name="edit" size={16} /> {archived ? 'Read charter' : 'Edit charter'}
        </button>
      </section>

      {!!detail.bindingRequests?.length && (
        <section aria-labelledby={`seat-requests-${detail.seat.id}`}>
          <h3 id={`seat-requests-${detail.seat.id}`}>Requests from chats</h3>
          {detail.bindingRequests.map((request) => (
            <BindingRequestBanner
              key={request.id}
              request={request}
              seats={[detail]}
              requester={{ title: chatName(sessions, request.chatId) }}
            />
          ))}
        </section>
      )}

      {!archived && (
        <section aria-labelledby={`seat-bind-${detail.seat.id}`}>
          <h3 id={`seat-bind-${detail.seat.id}`}>
            {current ? 'Start a new term' : 'Choose the term chat'}
          </h3>
          <ChatSelect
            id={`seat-term-chat-${detail.seat.id}`}
            label="Chat"
            sessions={sessions}
            exclude={new Set(current ? [current.chatId] : [])}
            value={chatId}
            onChange={(value) => {
              setChatId(value);
              setConfirming(false);
            }}
          />
          {confirming && chatId ? (
            <div className="seat-confirm" role="group" aria-label="Confirm term change">
              <p>{termEffect(detail, chatName(sessions, chatId))}</p>
              <div className="seat-banner-actions">
                <button
                  type="button"
                  className="seat-primary"
                  disabled={binding.busy}
                  onClick={() =>
                    void binding.bind(chatId).then((ok) => {
                      if (ok) {
                        setConfirming(false);
                        setChatId('');
                      }
                    })
                  }
                >
                  Make it the {detail.seat.title} term
                </button>
                <button
                  type="button"
                  className="home-secondary"
                  onClick={() => setConfirming(false)}
                >
                  Back
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="home-secondary"
              disabled={!chatId}
              onClick={() => setConfirming(true)}
            >
              Continue
            </button>
          )}
          {binding.error && (
            <p className="seat-error" role="alert">
              {binding.error}
            </p>
          )}
          {binding.done && (
            <p className="seat-success" role="status">
              {binding.done}
            </p>
          )}
        </section>
      )}

      <WorkersSection detail={detail} sessions={sessions} />

      <LedgerStorageSection detail={detail} />

      <section aria-labelledby={`seat-guardrails-${detail.seat.id}`}>
        <h3 id={`seat-guardrails-${detail.seat.id}`}>Guardrails</h3>
        <ul className="seat-guardrails">
          {GUARDRAILS.map(([title, detailText]) => (
            <li key={title}>
              <UiIcon name="shield" size={16} />
              <span>
                <b>{title}</b>
                <small>{detailText}</small>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby={`seat-terms-${detail.seat.id}`}>
        <h3 id={`seat-terms-${detail.seat.id}`}>Term history</h3>
        <ol className="seat-list seat-terms" aria-label="Terms">
          {history.map((term) => (
            <li key={term.term}>
              <span>
                <b>
                  Term {term.term} ·{' '}
                  <Link to={`/chat/${encodeURIComponent(term.chatId)}`}>
                    {chatName(sessions, term.chatId)}
                  </Link>
                </b>
                <small>
                  {formatClock(term.startedAt)}
                  {term.endedAt ? ` – ${formatClock(term.endedAt)}` : ' · current'} · {term.reason}
                  {term.snapshot
                    ? ` · receipt: snapshot ${shortId(term.snapshot.artifactId)} r${term.snapshot.revision}`
                    : term.snapshotPending
                      ? ' · snapshot waiting for Telos (retrying)'
                      : term.endedAt
                        ? ' · no snapshot receipt'
                        : ''}
                </small>
              </span>
            </li>
          ))}
          {detail.predecessors.map((entry) => (
            <li key={entry.chatId} data-predecessor="">
              <span>
                <b>
                  Before the seat · {entry.name} <code>{shortId(entry.chatId)}</code>
                </b>
                <small>{entry.note}</small>
              </span>
            </li>
          ))}
        </ol>
        {!history.length && !detail.predecessors.length && (
          <p className="workspace-muted">No terms yet.</p>
        )}
      </section>
    </div>
  );
}

export function SeatInfoDialog({ seatId, onClose }: { seatId: string; onClose: () => void }) {
  const detail = useSeatDetail(seatId);
  const { sessions } = useSessionList();
  const title = detail.value ? `${detail.value.seat.title} seat` : 'Seat info';
  return (
    <HomeDialog title={title} onClose={onClose} className="seat-dialog">
      {detail.error && (
        <div className="workspace-load-error" role="alert">
          <span>
            {detail.value ? 'Couldn’t refresh the seat. Showing the last copy.' : detail.error}
          </span>
          <button type="button" onClick={detail.refresh}>
            Try again
          </button>
        </div>
      )}
      {!detail.value && !detail.error && <p className="workspace-muted">Reading the seat…</p>}
      {detail.value && <SeatInfoBody detail={detail.value} sessions={sessions} />}
    </HomeDialog>
  );
}

/** The chat ⋯ menu's "Seat…": make this chat a seat's term or worker. */
export function SeatBindDialog({
  chatId,
  chatTitle,
  onClose,
}: {
  chatId: string;
  chatTitle: string;
  onClose: () => void;
}) {
  const seats = useCosSeats();
  const [choice, setChoice] = useState<{ seat: string; role: 'term' | 'worker' } | null>(null);
  const [role, setRole] = useState('Worker');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const request = useRef<{ key: string; id: string } | null>(null);
  const summaries = useMemo(
    () => (seats.value?.status === 'ready' ? seats.value.summaries : []),
    [seats.value],
  );
  const selected = summaries.find((summary) => summary.seat.id === choice?.seat);
  async function confirm() {
    if (!choice || !selected) return;
    const key = `${choice.seat}:${choice.role}:${role}`;
    if (request.current?.key !== key) request.current = { key, id: createBrowserId() };
    setBusy(true);
    setMessage(null);
    try {
      if (choice.role === 'term') {
        const result = await seatMutation<TermStartResult>(
          `/${encodeURIComponent(choice.seat)}/terms`,
          {
            chatId,
            reason: 'Bound from the chat menu in Mitzo',
            expectedTerm: selected.seat.currentTerm?.term ?? 0,
            requestId: request.current.id,
          },
        );
        setMessage({
          error: false,
          text: `This chat is now ${selected.seat.title} Term ${result.term.term}.${snapshotPendingNote(result)}`,
        });
      } else {
        await seatMutation(`/${encodeURIComponent(choice.seat)}/workers`, {
          chatId,
          role: role.trim(),
          requestId: request.current.id,
        });
        setMessage({ error: false, text: `This chat is now a ${selected.seat.title} worker.` });
      }
      request.current = null;
      setChoice(null);
    } catch (failure) {
      setMessage({
        error: true,
        text: failure instanceof Error ? failure.message : 'Not confirmed.',
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <HomeDialog
      title="Seat"
      ariaLabel={`Seat for ${chatTitle}`}
      onClose={onClose}
      className="seat-dialog"
      onBack={choice ? () => setChoice(null) : undefined}
    >
      <p className="workspace-muted">{chatTitle}</p>
      {seats.value?.status !== 'ready' && seats.value?.status !== 'not_set_up' && (
        <p
          className={seats.error ? 'seat-error' : 'workspace-muted'}
          role={seats.error ? 'alert' : undefined}
        >
          {seats.error || (seats.loading ? 'Reading the seats…' : 'The seat store is unavailable.')}
        </p>
      )}
      {choice && selected ? (
        <div className="seat-confirm" role="group" aria-label="Confirm">
          <p>
            {choice.role === 'term'
              ? termEffect(selected, 'This chat')
              : `This chat can then read ${selected.seat.title}’s stored ledgers and append its own Workers report.`}
          </p>
          {choice.role === 'worker' && (
            <label className="seat-field" htmlFor="seat-bind-role">
              <span>Role</span>
              <input
                id="seat-bind-role"
                value={role}
                maxLength={120}
                onChange={(event) => setRole(event.target.value)}
              />
            </label>
          )}
          <div className="seat-banner-actions">
            <button
              type="button"
              className="seat-primary"
              disabled={busy || (choice.role === 'worker' && !role.trim())}
              onClick={() => void confirm()}
            >
              {choice.role === 'term'
                ? `Make this chat the ${selected.seat.title} term`
                : `Register as ${selected.seat.title} worker`}
            </button>
            <button type="button" className="home-secondary" onClick={() => setChoice(null)}>
              Back
            </button>
          </div>
        </div>
      ) : seats.value?.status === 'not_set_up' ? (
        <div className="seat-confirm">
          <p>There are no seats yet. Add one, then make this chat its term or a worker.</p>
          <button type="button" className="seat-primary" onClick={() => openSeatEditor(null)}>
            Add a seat
          </button>
        </div>
      ) : (
        <ul className="seat-list seat-bind-list">
          {summaries.map((summary) => {
            const holds = summary.seat.currentTerm?.chatId === chatId;
            return (
              <li key={summary.seat.id}>
                <span>
                  <b>{summary.seat.title}</b>
                  <small>
                    {holds
                      ? `This chat holds Term ${summary.seat.currentTerm!.term}.`
                      : summary.seat.currentTerm
                        ? `Term ${summary.seat.currentTerm.term} · ${shortId(summary.seat.currentTerm.chatId)}`
                        : 'No term yet'}
                  </small>
                </span>
                <span className="seat-bind-actions">
                  <button
                    type="button"
                    className="home-secondary"
                    disabled={holds}
                    onClick={() => {
                      setMessage(null);
                      setChoice({ seat: summary.seat.id, role: 'term' });
                    }}
                  >
                    Make this chat the {summary.seat.title} term
                  </button>
                  <button
                    type="button"
                    className="home-secondary"
                    disabled={holds}
                    aria-label={`Register as ${summary.seat.title} worker`}
                    onClick={() => {
                      setMessage(null);
                      setChoice({ seat: summary.seat.id, role: 'worker' });
                    }}
                  >
                    Register as worker
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {message && (
        <p
          className={message.error ? 'seat-error' : 'seat-success'}
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}
    </HomeDialog>
  );
}

/** Mounted once in the app; owns whichever seat dialog is open. */
export function SeatDialogHost() {
  const state = useSeatDialog();
  if (!state) return null;
  if (state.kind === 'manage') return <SeatManagerDialog onClose={closeSeatDialog} />;
  if (state.kind === 'charter')
    return <SeatCharterDialog key={state.seatId} seatId={state.seatId} onClose={closeSeatDialog} />;
  if (state.kind === 'edit')
    return (
      <SeatEditorDialog
        key={state.seatId ?? 'new'}
        seatId={state.seatId}
        back={state.back}
        onClose={closeSeatDialog}
      />
    );
  return state.kind === 'info' ? (
    <SeatInfoDialog key={state.seatId} seatId={state.seatId} onClose={closeSeatDialog} />
  ) : (
    <SeatBindDialog
      key={state.chatId}
      chatId={state.chatId}
      chatTitle={state.chatTitle}
      onClose={closeSeatDialog}
    />
  );
}
