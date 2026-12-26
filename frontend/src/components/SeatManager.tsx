import { useState, type FormEvent } from 'react';
import {
  DEFAULT_SEAT_ROTATION_POLICY,
  DEFAULT_SEAT_WORKER_ROTATION_POLICY,
  READONLY_REVIEWER_PROFILE_ID,
  READONLY_REVIEWER_PROFILE_REVISION,
  SEAT_REPOSITORIES_MAX,
  SEAT_SCOPE_MAX,
  SEAT_TITLE_MAX,
  SeatReviewerAutoStartPolicy,
  type AccountProvider,
  type SeatClass,
  type SeatDetail,
  type SeatLabel,
  type SeatRecord,
  type SeatRotationPolicy,
  type SeatSummary,
  type SeatWorkerRotationPolicy,
} from '@mitzo/protocol';
import { SeatWorkerRotationFields } from './SeatWorkerRotationFields';
import { HomeDialog } from './HomeDialog';
import { UiIcon } from './UiIcon';
import {
  seatMutation,
  useAllSeats,
  useSeatDetail,
  useSeatProfileOptions,
  useReviewerAccountOptions,
  type ReviewerAccountOption,
  type SeatProfileOption,
} from '../hooks/useCosSeat';
import { COS_UNAVAILABLE_COPY, formatClock } from '../lib/cos-seat';
import {
  closeSeatDialog,
  openSeatEditor,
  openSeatInfo,
  openSeatManager,
} from '../lib/seat-dialogs';
import '../styles/cos-seat.css';

type Message = { error: boolean; text: string } | null;
const CONTEXT_STEPS = [50, 55, 60, 65, 70, 75, 80, 85, 90];

function failureText(failure: unknown) {
  return failure instanceof Error ? failure.message : 'Not confirmed.';
}

function seatLine(seat: SeatRecord) {
  return [
    seat.seatClass === 'personal' ? 'Personal' : 'Work',
    seat.archivedAt !== null
      ? `archived ${formatClock(seat.archivedAt)}`
      : seat.currentTerm
        ? `Term ${seat.currentTerm.term}`
        : 'no term',
  ].join(' · ');
}

/** One seat row in Manage seats: order, edit, archive or restore, and delete. */
function ManagedSeatRow({
  seat,
  index,
  count,
  busy,
  onMove,
  onRun,
}: {
  seat: SeatRecord;
  index: number;
  count: number;
  busy: boolean;
  onMove: (from: number, to: number) => void;
  onRun: (
    path: string,
    method: 'POST' | 'DELETE',
    ok: string,
    options?: { onRefused?: (message: string) => void },
  ) => Promise<boolean>;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [refused, setRefused] = useState('');
  const archived = seat.archivedAt !== null;
  const base = `/${encodeURIComponent(seat.id)}`;
  return (
    <li data-archived={archived || undefined}>
      <span>
        <b className="seat-manage-title">{seat.title}</b>
        <small>{seatLine(seat)}</small>
      </span>
      <span className="seat-bind-actions">
        {!archived && (
          <>
            <button
              type="button"
              className="home-secondary seat-icon-button"
              aria-label={`Move ${seat.title} up`}
              disabled={busy || index === 0}
              onClick={() => onMove(index, index - 1)}
            >
              <UiIcon name="up" size={16} />
            </button>
            <button
              type="button"
              className="home-secondary seat-icon-button"
              aria-label={`Move ${seat.title} down`}
              disabled={busy || index === count - 1}
              onClick={() => onMove(index, index + 1)}
            >
              <UiIcon name="down" size={16} />
            </button>
          </>
        )}
        <button
          type="button"
          className="home-secondary"
          aria-label={`Edit ${seat.title}`}
          disabled={busy}
          onClick={() => openSeatEditor(seat.id, 'manage')}
        >
          Edit
        </button>
        <button
          type="button"
          className="home-secondary"
          aria-label={`${archived ? 'Restore' : 'Archive'} ${seat.title}`}
          disabled={busy}
          onClick={() =>
            void onRun(
              `${base}/${archived ? 'unarchive' : 'archive'}`,
              'POST',
              archived
                ? `${seat.title} is back. Choose a chat in Seat info to start a term.`
                : `${seat.title} is archived. Its terms and ledgers stay as read-only history.`,
            )
          }
        >
          {archived ? 'Restore' : 'Archive'}
        </button>
        <button
          type="button"
          className="home-secondary seat-danger"
          aria-label={`Delete ${seat.title}`}
          disabled={busy}
          onClick={() => {
            setRefused('');
            setConfirmDelete(true);
          }}
        >
          Delete
        </button>
      </span>
      {confirmDelete && (
        <div className="seat-confirm" role="group" aria-label={`Delete ${seat.title}`}>
          {refused ? (
            <>
              <p role="alert" className="seat-error">
                {refused}
              </p>
              <div className="seat-banner-actions">
                {!archived && (
                  <button
                    type="button"
                    className="seat-primary"
                    disabled={busy}
                    onClick={() =>
                      void onRun(
                        `${base}/archive`,
                        'POST',
                        `${seat.title} is archived. Its terms and ledgers stay as read-only history.`,
                      ).then((ok) => ok && setConfirmDelete(false))
                    }
                  >
                    Archive {seat.title} instead
                  </button>
                )}
                <button
                  type="button"
                  className="home-secondary"
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep it
                </button>
              </div>
            </>
          ) : (
            <>
              <p>
                Delete {seat.title}? Only a seat that never held a term, a worker, a request or a
                ledger entry can be deleted. This can’t be undone.
              </p>
              <div className="seat-banner-actions">
                <button
                  type="button"
                  className="seat-primary seat-danger"
                  disabled={busy}
                  onClick={() =>
                    void onRun(base, 'DELETE', `${seat.title} was deleted.`, {
                      onRefused: setRefused,
                    })
                  }
                >
                  Delete {seat.title}
                </button>
                <button
                  type="button"
                  className="home-secondary"
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </li>
  );
}

/** Manage seats: every seat in order, then archived seats; add, reorder, archive, delete. */
export function SeatManagerDialog({ onClose }: { onClose: () => void }) {
  const seats = useAllSeats();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const summaries: SeatSummary[] = seats.value?.status === 'ready' ? seats.value.summaries : [];
  const active = summaries.map((entry) => entry.seat).filter((seat) => seat.archivedAt === null);
  const archived = summaries.map((entry) => entry.seat).filter((seat) => seat.archivedAt !== null);

  async function run(
    path: string,
    method: 'POST' | 'DELETE',
    ok: string,
    options: { body?: unknown; onRefused?: (message: string) => void } = {},
  ) {
    setBusy(true);
    setMessage(null);
    try {
      await seatMutation(path, options.body ?? {}, method);
      setMessage({ error: false, text: ok });
      seats.refresh();
      return true;
    } catch (failure) {
      if (options.onRefused) options.onRefused(failureText(failure));
      else setMessage({ error: true, text: failureText(failure) });
      return false;
    } finally {
      setBusy(false);
    }
  }
  function move(from: number, to: number) {
    const order = active.map((seat) => seat.id);
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    void run('/order', 'POST', `${active[from].title} moved.`, { body: { order } });
  }
  const unavailable =
    seats.value?.status === 'unavailable' ? COS_UNAVAILABLE_COPY[seats.value.reason] : null;
  return (
    <HomeDialog title="Manage seats" onClose={onClose} className="seat-dialog">
      <div className="seat-info">
        <p className="workspace-muted">
          A seat is a lasting role: its chat changes each term, its ledgers stay. Add as many as you
          need. The order here is the order on Today and in Chats.
        </p>
        <button
          type="button"
          className="seat-primary"
          onClick={() => openSeatEditor(null, 'manage')}
        >
          <UiIcon name="plus" size={16} /> Add a seat
        </button>
        {(seats.error || unavailable) && (
          <div className="workspace-load-error" role="alert">
            <span>{unavailable ?? seats.error}</span>
            <button type="button" onClick={seats.refresh}>
              Try again
            </button>
          </div>
        )}
        {!seats.value && !seats.error && <p className="workspace-muted">Reading the seats…</p>}
        <section aria-labelledby="seat-manage-active">
          <h3 id="seat-manage-active">Seats</h3>
          {active.length ? (
            <ol className="seat-list seat-manage-list" aria-label="Seats in order">
              {active.map((seat, index) => (
                <ManagedSeatRow
                  key={seat.id}
                  seat={seat}
                  index={index}
                  count={active.length}
                  busy={busy}
                  onMove={move}
                  onRun={(path, method, ok, options) => run(path, method, ok, options)}
                />
              ))}
            </ol>
          ) : (
            seats.value?.status !== 'unavailable' &&
            !seats.loading && (
              <p className="workspace-muted">
                No seats. Today and Chats show none until you add one.
              </p>
            )
          )}
        </section>
        {!!archived.length && (
          <section aria-labelledby="seat-manage-archived">
            <h3 id="seat-manage-archived">Archived</h3>
            <ul className="seat-list seat-manage-list">
              {archived.map((seat, index) => (
                <ManagedSeatRow
                  key={seat.id}
                  seat={seat}
                  index={index}
                  count={archived.length}
                  busy={busy}
                  onMove={() => {}}
                  onRun={(path, method, ok, options) => run(path, method, ok, options)}
                />
              ))}
            </ul>
          </section>
        )}
        {message && (
          <p
            className={message.error ? 'seat-error' : 'seat-success'}
            role={message.error ? 'alert' : 'status'}
          >
            {message.text}
          </p>
        )}
      </div>
    </HomeDialog>
  );
}

interface Draft {
  title: string;
  scope: string;
  seatClass: SeatClass;
  /** Work seats only: whether the seat also reads personal data. */
  readsPersonal: boolean;
  rotation: SeatRotationPolicy;
  workerRotation: SeatWorkerRotationPolicy;
  reviewerAutoStart: ReviewerAutoStartDraft;
  symposiumProfileId: string;
  /** Paths are edited as comma-separated text. */
  repositories: RepositoryDraft[];
}
/** The `reviewerAutoStart` policy edited as form state; `enabled` false is off.
 * The account reference is picked from the Local Mac Codex inventory (the
 * routing revision travels with it) or carried verbatim from the stored policy
 * when the operator doesn't change it. */
interface ReviewerAutoStartDraft {
  enabled: boolean;
  account: { accountId: string; provider: AccountProvider; profileRevision: string };
  model: string;
  maxConcurrent: number;
  idleMinutes: number;
  cardLapseMinutes: number;
  /** Preserved from the stored policy; the form has no control for it. */
  reasoningEffort: string | null;
}
const REVIEWER_AUTO_START_OFF: ReviewerAutoStartDraft = {
  enabled: false,
  account: { accountId: '', provider: 'openai-codex', profileRevision: '' },
  model: '',
  maxConcurrent: 3,
  idleMinutes: 30,
  cardLapseMinutes: 30,
  reasoningEffort: null,
};
interface RepositoryDraft {
  repo: string;
  paths: string;
  mergeOrder: boolean;
}
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

/**
 * The `repositories` field the server accepts; null when a row is not
 * owner/name. Only a wholly empty row is dropped: a row with paths or merge
 * order but no repository is refused, never silently discarded.
 */
function repositoriesFor(rows: RepositoryDraft[]) {
  const filled = rows.filter((row) => row.repo.trim() || row.paths.trim() || row.mergeOrder);
  if (filled.some((row) => !REPO_PATTERN.test(row.repo.trim()))) return null;
  return filled.map((row) => {
    const paths = row.paths
      .split(',')
      .map((path) => path.trim())
      .filter(Boolean);
    return {
      repo: row.repo.trim(),
      ...(paths.length ? { paths } : {}),
      ...(row.mergeOrder ? { mergeOrder: true } : {}),
    };
  });
}

function draftFrom(seat: SeatRecord | null): Draft {
  return {
    title: seat?.title ?? '',
    scope: seat?.scope ?? '',
    seatClass: seat?.seatClass ?? 'work',
    readsPersonal: seat ? seat.readableLabels.includes('personal') : true,
    rotation: seat?.rotation ?? { ...DEFAULT_SEAT_ROTATION_POLICY },
    workerRotation: { ...DEFAULT_SEAT_WORKER_ROTATION_POLICY, ...seat?.workerRotation },
    reviewerAutoStart: seat?.reviewerAutoStart
      ? {
          enabled: true,
          account: {
            accountId: seat.reviewerAutoStart.account.accountId,
            provider: seat.reviewerAutoStart.account.provider,
            profileRevision: seat.reviewerAutoStart.account.profileRevision,
          },
          model: seat.reviewerAutoStart.account.model,
          maxConcurrent: seat.reviewerAutoStart.maxConcurrent,
          idleMinutes: seat.reviewerAutoStart.idleMinutes,
          cardLapseMinutes: seat.reviewerAutoStart.cardLapseMinutes,
          reasoningEffort: seat.reviewerAutoStart.account.reasoningEffort ?? null,
        }
      : { ...REVIEWER_AUTO_START_OFF, account: { ...REVIEWER_AUTO_START_OFF.account } },
    symposiumProfileId: seat?.symposiumProfileId ?? '',
    repositories: (seat?.repositories ?? []).map((entry) => ({
      repo: entry.repo,
      paths: entry.paths?.join(', ') ?? '',
      mergeOrder: !!entry.mergeOrder,
    })),
  };
}

/** The `reviewerAutoStart` value to send, or null when off. A stored account
 * reference round-trips verbatim (including its reasoningEffort) unless the
 * operator picks a different account or model. */
function reviewerAutoStartFor(draft: ReviewerAutoStartDraft): SeatReviewerAutoStartPolicy | null {
  if (!draft.enabled) return null;
  return {
    account: {
      accountId: draft.account.accountId,
      provider: draft.account.provider,
      profileRevision: draft.account.profileRevision,
      model: draft.model,
      ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
    },
    maxConcurrent: draft.maxConcurrent,
    idleMinutes: draft.idleMinutes,
    cardLapseMinutes: draft.cardLapseMinutes,
  };
}

/** The policy schema is the one source of truth for the bounds; the editor
 * refuses to send anything it doesn't accept. */
function reviewerAutoStartValid(draft: ReviewerAutoStartDraft): boolean {
  if (!draft.enabled) return true;
  return SeatReviewerAutoStartPolicy.safeParse(reviewerAutoStartFor(draft)).success;
}

function labelsFor(draft: Draft): SeatLabel[] {
  return draft.seatClass === 'personal'
    ? ['personal']
    : draft.readsPersonal
      ? ['work', 'personal']
      : ['work'];
}

function ProfileField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const profiles = useSeatProfileOptions();
  const options: SeatProfileOption[] = profiles.value ?? [];
  const known = !value || options.some((option) => option.profileId === value);
  return (
    <>
      <label className="seat-field" htmlFor="seat-edit-profile">
        <span>Symposium profile (optional)</span>
        <select
          id="seat-edit-profile"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">None</option>
          {!known && <option value={value}>{value} (not in the library)</option>}
          {options.map((option) => (
            <option key={option.profileId} value={option.profileId}>
              {option.name}
            </option>
          ))}
        </select>
        {profiles.error && !profiles.value && (
          <small className="seat-error" role="alert">
            Profiles couldn’t be read. The current choice is kept.
          </small>
        )}
      </label>
      <small className="workspace-muted seat-field-note">Stored only; not used yet.</small>
    </>
  );
}

/** A `not in the current inventory` option for a stored value the inventory
 * no longer lists; picking it is a no-op that keeps the stored choice. */
const KEPT_CHOICE = '__kept__';

/**
 * The reviewer account and model, picked from the Local Mac Codex inventory
 * the way New chat picks its account reference: the routing revision
 * (`profileRevision`) travels with the account, so a saved policy starts
 * against the account catalog it was chosen from. A stored choice the
 * inventory no longer lists stays visible and round-trips unchanged.
 */
function ReviewerAccountField({
  draft,
  onChange,
}: {
  draft: ReviewerAutoStartDraft;
  onChange: (next: ReviewerAutoStartDraft) => void;
}) {
  const accounts = useReviewerAccountOptions();
  const options: ReviewerAccountOption[] = accounts.value ?? [];
  const keyOf = (account: { accountId: string; profileRevision: string }) =>
    `${account.accountId}::${account.profileRevision}`;
  const selected = options.find((option) => keyOf(option.account) === keyOf(draft.account));
  const models = selected?.models ?? [];
  const modelKnown = models.some((model) => model.id === draft.model);
  return (
    <>
      <label className="seat-field" htmlFor="seat-edit-reviewer-account">
        <span>Reviewer account</span>
        <select
          id="seat-edit-reviewer-account"
          value={selected ? keyOf(selected.account) : draft.account.accountId ? KEPT_CHOICE : ''}
          onChange={(event) => {
            const option = options.find((row) => keyOf(row.account) === event.target.value);
            if (!option) return;
            const model = option.models[0];
            onChange({
              ...draft,
              account: option.account,
              model: model?.id ?? '',
              reasoningEffort: model?.defaultReasoningEffort ?? null,
            });
          }}
        >
          <option value="">Choose an account</option>
          {!selected && draft.account.accountId && (
            <option value={KEPT_CHOICE}>
              {draft.account.accountId} (not in the current inventory)
            </option>
          )}
          {options.map((option) => (
            <option key={keyOf(option.account)} value={keyOf(option.account)}>
              {option.label}
            </option>
          ))}
        </select>
        {accounts.error && !accounts.value && (
          <small className="seat-error" role="alert">
            Reviewer accounts couldn’t be read. The current choice is kept.
          </small>
        )}
      </label>
      <label className="seat-field" htmlFor="seat-edit-reviewer-model">
        <span>Model</span>
        <select
          id="seat-edit-reviewer-model"
          value={modelKnown ? draft.model : draft.model ? KEPT_CHOICE : ''}
          onChange={(event) => {
            const model = models.find((row) => row.id === event.target.value);
            if (!model) return;
            onChange({
              ...draft,
              model: model.id,
              reasoningEffort: model.defaultReasoningEffort ?? null,
            });
          }}
        >
          <option value="">Choose a model</option>
          {!modelKnown && draft.model && (
            <option value={KEPT_CHOICE}>{draft.model} (not in the current inventory)</option>
          )}
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

/** The add/edit form. `detail` is null for a new seat. */
function SeatEditorForm({ detail, back }: { detail: SeatDetail | null; back?: 'manage' | 'info' }) {
  const seat = detail?.seat ?? null;
  const [draft, setDraft] = useState<Draft>(() => draftFrom(seat));
  // The revision this form started from: a change elsewhere is refused, never overwritten.
  const [baseRevision] = useState(() => seat?.revision ?? 0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const history = detail?.history;
  const classLocked = !!history && Object.values(history).some((count) => count > 0);
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const finish = (id: string) => {
    if (back === 'manage') openSeatManager();
    else openSeatInfo(id);
  };
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    const repositories = repositoriesFor(draft.repositories);
    if (!repositories) {
      setBusy(false);
      setMessage({ error: true, text: 'Write each repository as owner/name.' });
      return;
    }
    if (!reviewerAutoStartValid(draft.reviewerAutoStart)) {
      setBusy(false);
      setMessage({
        error: true,
        text: 'Choose a reviewer account and model, keep idle stop 5-240 and card lapse 5-1440 minutes.',
      });
      return;
    }
    const body = {
      repositories,
      title: draft.title.trim(),
      scope: draft.scope.trim(),
      readableLabels: labelsFor(draft),
      rotation: draft.rotation,
      workerRotation: draft.workerRotation,
      reviewerAutoStart: reviewerAutoStartFor(draft.reviewerAutoStart),
      symposiumProfileId: draft.symposiumProfileId || null,
      // The Telos item is the seat's own (created at its first handover);
      // Seat info's picker changes it, so the editor never sends it.
    };
    try {
      const saved = seat
        ? await seatMutation<SeatRecord>(
            `/${encodeURIComponent(seat.id)}`,
            {
              ...body,
              expectedRevision: baseRevision,
              ...(draft.seatClass !== seat.seatClass ? { seatClass: draft.seatClass } : {}),
            },
            'PATCH',
          )
        : await seatMutation<SeatRecord>('', { ...body, seatClass: draft.seatClass });
      finish(saved.id);
    } catch (failure) {
      setMessage({ error: true, text: failureText(failure) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="seat-info seat-edit-form" onSubmit={(event) => void save(event)}>
      <label className="seat-field" htmlFor="seat-edit-title">
        <span>Title</span>
        <input
          id="seat-edit-title"
          value={draft.title}
          maxLength={SEAT_TITLE_MAX}
          autoComplete="off"
          required
          onChange={(event) => update('title', event.target.value)}
        />
      </label>
      <label className="seat-field" htmlFor="seat-edit-scope">
        <span>Scope: what this seat owns</span>
        <textarea
          id="seat-edit-scope"
          value={draft.scope}
          maxLength={SEAT_SCOPE_MAX}
          rows={3}
          onChange={(event) => update('scope', event.target.value)}
        />
      </label>
      <fieldset className="seat-fieldset" disabled={classLocked}>
        <legend>Class</legend>
        {(['work', 'personal'] as const).map((value) => (
          <label key={value} className="seat-choice">
            <input
              type="radio"
              name="seat-class"
              value={value}
              checked={draft.seatClass === value}
              onChange={() => update('seatClass', value)}
            />
            <span>
              <b>{value === 'work' ? 'Work' : 'Personal'}</b>
              <small>
                {value === 'work'
                  ? 'Work data; may also read personal data.'
                  : 'Personal data only. Never sees work data, and no work chat can join.'}
              </small>
            </span>
          </label>
        ))}
        {classLocked && (
          <small className="workspace-muted">
            This seat already has history, so its class is fixed. Create a new seat for the other
            class.
          </small>
        )}
      </fieldset>
      <fieldset className="seat-fieldset">
        <legend>Labels it reads</legend>
        {draft.seatClass === 'personal' ? (
          <p className="workspace-muted">Personal only. A personal seat can’t read work data.</p>
        ) : (
          <label className="seat-choice">
            <input
              type="checkbox"
              checked={draft.readsPersonal}
              onChange={(event) => update('readsPersonal', event.target.checked)}
            />
            <span>
              <b>Also read personal data</b>
              <small>
                Off: work data only. Confidential data needs grants Mitzo doesn’t have yet.
              </small>
            </span>
          </label>
        )}
      </fieldset>
      <fieldset className="seat-fieldset">
        <legend>Rotation</legend>
        <div className="seat-inline-form">
          <label className="seat-field" htmlFor="seat-edit-rotation">
            <span>New term</span>
            <select
              id="seat-edit-rotation"
              value={draft.rotation.mode}
              onChange={(event) =>
                update('rotation', {
                  ...draft.rotation,
                  mode: event.target.value as SeatRotationPolicy['mode'],
                })
              }
            >
              <option value="auto">Automatically</option>
              <option value="manual">When I start it</option>
            </select>
          </label>
          <label className="seat-field" htmlFor="seat-edit-context">
            <span>At context use</span>
            <select
              id="seat-edit-context"
              value={draft.rotation.contextPercent}
              onChange={(event) =>
                update('rotation', {
                  ...draft.rotation,
                  contextPercent: Number(event.target.value),
                })
              }
            >
              {CONTEXT_STEPS.map((percent) => (
                <option key={percent} value={percent}>
                  {percent}%
                </option>
              ))}
            </select>
          </label>
        </div>
      </fieldset>
      <SeatWorkerRotationFields
        value={draft.workerRotation}
        onChange={(value) => update('workerRotation', value)}
      />
      <fieldset className="seat-fieldset">
        <legend>Reviewer auto-start</legend>
        <label className="seat-choice">
          <input
            type="checkbox"
            checked={draft.reviewerAutoStart.enabled}
            onChange={(event) =>
              update('reviewerAutoStart', {
                ...draft.reviewerAutoStart,
                enabled: event.target.checked,
              })
            }
          />
          <span>
            <b>Start reviewers without a card</b>
            <small>
              Starts a read-only Local Mac Codex reviewer, without an approval card, for a seat
              worker's pull request when the PR author is a different model family. Claude reviewers
              aren't qualified yet, so a Codex-authored PR keeps the card.
            </small>
          </span>
        </label>
        {draft.reviewerAutoStart.enabled && (
          <div className="seat-inline-form">
            <ReviewerAccountField
              draft={draft.reviewerAutoStart}
              onChange={(next) => update('reviewerAutoStart', next)}
            />
            <label className="seat-field" htmlFor="seat-edit-reviewer-concurrent">
              <span>At most</span>
              <select
                id="seat-edit-reviewer-concurrent"
                value={draft.reviewerAutoStart.maxConcurrent}
                onChange={(event) =>
                  update('reviewerAutoStart', {
                    ...draft.reviewerAutoStart,
                    maxConcurrent: Number(event.target.value),
                  })
                }
              >
                {[1, 2, 3].map((count) => (
                  <option key={count} value={count}>
                    {count} live reviewer{count > 1 ? 's' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="seat-field" htmlFor="seat-edit-reviewer-idle">
              <span>Idle stop (minutes)</span>
              <input
                id="seat-edit-reviewer-idle"
                type="number"
                min={5}
                max={240}
                step={1}
                value={draft.reviewerAutoStart.idleMinutes}
                onChange={(event) =>
                  update('reviewerAutoStart', {
                    ...draft.reviewerAutoStart,
                    idleMinutes: Number(event.target.value),
                  })
                }
              />
            </label>
            <label className="seat-field" htmlFor="seat-edit-reviewer-lapse">
              <span>Card lapse (minutes)</span>
              <input
                id="seat-edit-reviewer-lapse"
                type="number"
                min={5}
                max={1440}
                step={1}
                value={draft.reviewerAutoStart.cardLapseMinutes}
                onChange={(event) =>
                  update('reviewerAutoStart', {
                    ...draft.reviewerAutoStart,
                    cardLapseMinutes: Number(event.target.value),
                  })
                }
              />
            </label>
          </div>
        )}
        <small className="workspace-muted">
          Always the built-in {READONLY_REVIEWER_PROFILE_ID} agent profile (revision{' '}
          {READONLY_REVIEWER_PROFILE_REVISION}); the account reference comes from the Local Mac
          Codex inventory, the only route qualified today. The proposing worker's runtime choices
          are ignored. Off is the default: every reviewer proposal is an approval card.
        </small>
      </fieldset>
      <fieldset className="seat-fieldset">
        <legend>Repositories</legend>
        <p className="workspace-muted">
          What this seat owns. In a repository several seats work in, one seat sequences landing
          turns; the others ask it for theirs.
        </p>
        {draft.repositories.map((row, index) => (
          <div
            key={index}
            className="seat-repository-row"
            role="group"
            aria-label={`Repository ${index + 1}`}
          >
            <label className="seat-field" htmlFor={`seat-edit-repo-${index}`}>
              <span>Repository (owner/name)</span>
              <input
                id={`seat-edit-repo-${index}`}
                value={row.repo}
                placeholder="dimakis/mitzo"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={!!row.repo.trim() && !REPO_PATTERN.test(row.repo.trim())}
                onChange={(event) =>
                  update(
                    'repositories',
                    draft.repositories.map((entry, at) =>
                      at === index ? { ...entry, repo: event.target.value } : entry,
                    ),
                  )
                }
              />
            </label>
            <label className="seat-field" htmlFor={`seat-edit-paths-${index}`}>
              <span>Paths (optional, comma-separated)</span>
              <input
                id={`seat-edit-paths-${index}`}
                value={row.paths}
                placeholder="server/seat-*, docs/features/cos-seat.md"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(event) =>
                  update(
                    'repositories',
                    draft.repositories.map((entry, at) =>
                      at === index ? { ...entry, paths: event.target.value } : entry,
                    ),
                  )
                }
              />
            </label>
            <label className="seat-choice">
              <input
                type="checkbox"
                checked={row.mergeOrder}
                onChange={(event) =>
                  update(
                    'repositories',
                    draft.repositories.map((entry, at) =>
                      at === index ? { ...entry, mergeOrder: event.target.checked } : entry,
                    ),
                  )
                }
              />
              <span>
                <b>Sequences landing turns here</b>
                <small>One seat per repository calls the merge order.</small>
              </span>
            </label>
            <button
              type="button"
              className="home-secondary seat-icon-button"
              aria-label={`Remove ${row.repo.trim() || `repository ${index + 1}`}`}
              onClick={() =>
                update(
                  'repositories',
                  draft.repositories.filter((_, at) => at !== index),
                )
              }
            >
              <UiIcon name="close" size={16} />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="home-secondary"
          disabled={draft.repositories.length >= SEAT_REPOSITORIES_MAX}
          onClick={() =>
            update('repositories', [
              ...draft.repositories,
              { repo: '', paths: '', mergeOrder: false },
            ])
          }
        >
          Add a repository
        </button>
      </fieldset>
      <ProfileField
        value={draft.symposiumProfileId}
        onChange={(value) => update('symposiumProfileId', value)}
      />
      {message && (
        <p className="seat-error" role="alert">
          {message.text}
        </p>
      )}
      <div className="seat-banner-actions">
        <button type="submit" className="seat-primary" disabled={busy || !draft.title.trim()}>
          {seat ? 'Save' : 'Add seat'}
        </button>
        <button
          type="button"
          className="home-secondary"
          onClick={() =>
            back === 'manage' ? openSeatManager() : seat ? openSeatInfo(seat.id) : closeSeatDialog()
          }
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Add a seat (seatId null) or edit one; reads the seat first so a stale edit is refused. */
export function SeatEditorDialog({
  seatId,
  back,
  onClose,
}: {
  seatId: string | null;
  back?: 'manage' | 'info';
  onClose: () => void;
}) {
  const detail = useSeatDetail(seatId);
  const backTo =
    back === 'manage'
      ? openSeatManager
      : back === 'info' && seatId
        ? () => openSeatInfo(seatId)
        : undefined;
  const title = seatId
    ? detail.value
      ? `Edit ${detail.value.seat.title}`
      : 'Edit seat'
    : 'Add a seat';
  return (
    <HomeDialog title={title} onClose={onClose} className="seat-dialog" onBack={backTo}>
      {seatId && detail.error && (
        <div className="workspace-load-error" role="alert">
          <span>{detail.error}</span>
          <button type="button" onClick={detail.refresh}>
            Try again
          </button>
        </div>
      )}
      {seatId && !detail.value && !detail.error && (
        <p className="workspace-muted">Reading the seat…</p>
      )}
      {(!seatId || detail.value) && (
        <SeatEditorForm key={detail.value?.seat.id ?? 'new'} detail={detail.value} back={back} />
      )}
    </HomeDialog>
  );
}
