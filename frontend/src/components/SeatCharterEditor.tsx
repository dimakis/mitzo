import { useEffect, useState, type FormEvent } from 'react';
import type { SeatDetail, SeatRecord } from '@mitzo/protocol';
import { SeatRequestError, seatMutation, useSeatDetail } from '../hooks/useCosSeat';
import {
  CHARTER_KINDS,
  CHARTER_MAX_CHARS,
  charterChanges,
  charterSource,
  defaultCharter,
  normalizeCharter,
  storedCharter,
  type CharterKind,
} from '../lib/seat-charter';
import { openSeatInfo } from '../lib/seat-dialogs';
import { HomeDialog } from './HomeDialog';

type Charters = Record<CharterKind, string | null>;
const charters = (seat: SeatRecord): Charters => ({
  term: storedCharter(seat, 'term'),
  worker: storedCharter(seat, 'worker'),
});
const KIND_LABEL: Record<CharterKind, string> = { term: 'Term charter', worker: 'Worker charter' };

type Message = { error: boolean; text: string } | null;

/**
 * Edit a seat's term and worker charters. Edits start from the seat revision
 * read when the form opened. Another change to the seat that leaves the
 * charters alone is absorbed; a change to the charters themselves stops the
 * save and offers the latest copy or keeping this draft, never a silent overwrite.
 */
function SeatCharterForm({ detail, refresh }: { detail: SeatDetail; refresh: () => void }) {
  const live = detail.seat;
  const [base, setBase] = useState(() => ({ revision: live.revision, charters: charters(live) }));
  const [draft, setDraft] = useState<Charters>(() => charters(live));
  const [kind, setKind] = useState<CharterKind>('term');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const archived = live.archivedAt !== null;
  const latest = charters(live);
  const saved = (entry: CharterKind) => normalizeCharter(live, entry, draft[entry]);
  // Charters this form changed from the copy it started from.
  const edited = (entry: CharterKind) => saved(entry) !== base.charters[entry];
  // A clash: someone else changed a charter this form also changed, to something else.
  const clash = (entry: CharterKind) =>
    latest[entry] !== base.charters[entry] && edited(entry) && latest[entry] !== saved(entry);
  // Only a newer live copy can conflict; an older one is a read that predates our own save.
  const newer = live.revision > base.revision;
  const conflict = newer && CHARTER_KINDS.some(clash);

  // A newer revision without a clash is absorbed: unrelated seat edits, a charter this
  // form didn't touch (adopted as it now is), or our own write arriving by refresh.
  useEffect(() => {
    if (!newer || CHARTER_KINDS.some(clash)) return;
    setDraft((current) => {
      const next = { ...current };
      for (const entry of CHARTER_KINDS) if (!edited(entry)) next[entry] = latest[entry];
      return next;
    });
    setBase({ revision: live.revision, charters: latest });
    // Recomputed from `live`, `base` and `draft` on every render; those are the inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, base, draft]);

  const text = draft[kind] ?? defaultCharter(live, kind);
  const usesDefault = normalizeCharter(live, kind, draft[kind]) === null;
  const changes = charterChanges(live, base.charters, draft);
  const dirty = Object.keys(changes).length > 0;
  const tooLong = (['term', 'worker'] as const).some(
    (entry) => (draft[entry]?.trim().length ?? 0) > CHARTER_MAX_CHARS,
  );

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || conflict || tooLong) return;
    setBusy(true);
    setMessage(null);
    try {
      const saved = await seatMutation<SeatRecord>(
        `/${encodeURIComponent(live.id)}`,
        { ...changes, expectedRevision: base.revision },
        'PATCH',
      );
      setBase({ revision: saved.revision, charters: charters(saved) });
      setDraft(charters(saved));
      refresh();
      setMessage({
        error: false,
        text: 'Saved. The term and workers follow it from their next turn.',
      });
    } catch (failure) {
      const stale =
        failure instanceof SeatRequestError && failure.code === 'seat_revision_conflict';
      setMessage({
        error: true,
        text: stale
          ? 'The seat changed while you were editing, so nothing was saved. Your draft is kept.'
          : failure instanceof Error
            ? failure.message
            : 'Not confirmed.',
      });
      // Read the latest copy: a change that left the charters alone is absorbed,
      // a change to them offers Use the latest or Keep my draft.
      if (stale) refresh();
    } finally {
      setBusy(false);
    }
  }

  function useLatest() {
    setBase({ revision: live.revision, charters: charters(live) });
    setDraft(charters(live));
    setMessage(null);
  }
  function keepDraft() {
    // Rebase onto the latest revision. Only charters this form changed keep the
    // draft (Save then replaces those); any other charter takes the latest copy,
    // so another person's edit to it is never reverted.
    setDraft((current) => {
      const next = { ...current };
      for (const entry of CHARTER_KINDS) if (!edited(entry)) next[entry] = latest[entry];
      return next;
    });
    setBase({ revision: live.revision, charters: latest });
    setMessage(null);
  }

  const fieldId = `seat-charter-${kind}`;
  return (
    <form className="seat-info seat-edit-form" onSubmit={(event) => void save(event)}>
      <p className="workspace-muted">
        Standing instructions for whoever holds the seat (term) and for its registered workers.
        Mitzo gives them to those chats with every turn; ledger rows stay data, never instructions.
      </p>
      <div className="seat-pills" role="group" aria-label="Charter">
        {(['term', 'worker'] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={kind === value}
            onClick={() => setKind(value)}
          >
            {KIND_LABEL[value]}
            {normalizeCharter(live, value, draft[value]) !== base.charters[value] && (
              <>
                <span className="seat-charter-dot" aria-hidden="true" />
                <span className="sr-only"> (unsaved)</span>
              </>
            )}
          </button>
        ))}
      </div>
      {archived && (
        <p className="seat-archived" role="status">
          This seat is archived, so its charter is read-only. Restore it in Manage seats to edit.
        </p>
      )}
      {conflict && (
        <div className="seat-confirm" role="alert">
          <p>
            The charters changed elsewhere since you opened them. Use the latest copy, or keep your
            draft and save it over them.
          </p>
          <div className="seat-banner-actions">
            <button type="button" className="home-secondary" onClick={useLatest}>
              Use the latest
            </button>
            <button type="button" className="home-secondary" onClick={keepDraft}>
              Keep my draft
            </button>
          </div>
        </div>
      )}
      <label className="seat-field seat-charter-field" htmlFor={fieldId}>
        <span>
          {KIND_LABEL[kind]} ·{' '}
          {usesDefault
            ? charterSource({ ...live, charter: null, workerCharter: null }, kind)
            : 'Edited'}
        </span>
        <textarea
          id={fieldId}
          value={text}
          rows={14}
          readOnly={archived}
          spellCheck
          aria-describedby={`${fieldId}-count`}
          onChange={(event) => setDraft((current) => ({ ...current, [kind]: event.target.value }))}
        />
        <small
          id={`${fieldId}-count`}
          className={text.trim().length > CHARTER_MAX_CHARS ? 'seat-error' : 'workspace-muted'}
        >
          {text.trim().length} / {CHARTER_MAX_CHARS} characters
          {usesDefault ? ' · the default; editing makes it this seat’s own' : ''}
        </small>
      </label>
      {message && (
        <p
          className={message.error ? 'seat-error' : 'seat-success'}
          role={message.error ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      )}
      {!archived && (
        <div className="seat-banner-actions">
          <button
            type="submit"
            className="seat-primary"
            disabled={busy || !dirty || conflict || tooLong}
          >
            Save charters
          </button>
          <button
            type="button"
            className="home-secondary"
            disabled={usesDefault}
            onClick={() => setDraft((current) => ({ ...current, [kind]: null }))}
          >
            Restore the default
          </button>
          <button type="button" className="home-secondary" onClick={() => openSeatInfo(live.id)}>
            {dirty ? 'Discard changes' : 'Done'}
          </button>
        </div>
      )}
    </form>
  );
}

/** Seat info → Edit charter. Reads the seat first so an edit starts from its revision. */
export function SeatCharterDialog({ seatId, onClose }: { seatId: string; onClose: () => void }) {
  const detail = useSeatDetail(seatId);
  return (
    <HomeDialog
      title={detail.value ? `${detail.value.seat.title} charter` : 'Charter'}
      onClose={onClose}
      className="seat-dialog"
      onBack={() => openSeatInfo(seatId)}
    >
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
      {detail.value && (
        <SeatCharterForm
          key={detail.value.seat.id}
          detail={detail.value}
          refresh={detail.refresh}
        />
      )}
    </HomeDialog>
  );
}
