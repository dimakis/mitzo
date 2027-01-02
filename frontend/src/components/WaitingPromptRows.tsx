import { useEffect, useRef, useState } from 'react';
import type { WaitingPrompt, WaitingPromptEditOutcome } from '../hooks/useWaitingPrompts';
import { MotionPresence } from './MotionPresence';
import { UiIcon } from './UiIcon';

/** An open editor. It outlives its row: a turn can start while someone types,
 * and their text must stay on screen. */
export interface WaitingEdit {
  id: string;
  /** The wording being replaced; undefined takes the row's current wording. */
  from?: string;
  text: string;
  saving: boolean;
  error: string;
}

const EDIT_ERRORS: Record<Exclude<WaitingPromptEditOutcome, 'edited'>, string> = {
  not_queued: 'Not saved. This prompt may have already started. Your text is kept here.',
  changed:
    'Not saved. This prompt was changed on another device. Save again to replace that version.',
  not_editable: 'Not saved. This prompt cannot be changed while it waits. Your text is kept here.',
  not_authorized:
    'Not saved. Use the sign-in that started this chat to edit it. Your text is kept here.',
  unconfirmed: 'Could not confirm the edit. Your text is kept here. Save again to be sure.',
};

/** Prompts the server already holds. They run before any draft held on this
 * device, and can be edited or cancelled until their turn starts. */
export function WaitingPromptRows({
  prompts,
  cancelling,
  onCancel,
  onEdit,
  edit,
  onEditChange,
}: {
  prompts: WaitingPrompt[];
  cancelling?: string | null;
  onCancel?(id: string): void;
  onEdit?(id: string, change: { from: string; text: string }): Promise<WaitingPromptEditOutcome>;
  edit: WaitingEdit | null;
  onEditChange(update: (current: WaitingEdit | null) => WaitingEdit | null): void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (edit || !refocus.current) return;
    buttons.current.get(refocus.current)?.focus({ preventScroll: true });
    refocus.current = null;
  }, [edit]);

  const change = (id: string, next: Partial<WaitingEdit>) =>
    onEditChange((current) => (current?.id === id ? { ...current, ...next } : current));
  const close = () => {
    refocus.current = edit?.id ?? null;
    onEditChange(() => null);
  };
  const save = async (prompt: WaitingPrompt) => {
    if (!edit || !onEdit || edit.saving) return;
    const { id } = edit;
    const text = edit.text.trim();
    const from = edit.from ?? prompt.text;
    if (!text || text.startsWith('/')) {
      change(id, {
        error: text
          ? 'A waiting prompt cannot become a / command. Cancel it and send the command instead.'
          : 'Enter a message before saving.',
      });
      return;
    }
    if (text === from) {
      close();
      return;
    }
    change(id, { saving: true, error: '' });
    const outcome = await onEdit(id, { from, text });
    if (outcome === 'edited') {
      refocus.current = id;
      onEditChange((current) => (current?.id === id ? null : current));
    } else
      change(id, {
        saving: false,
        error: EDIT_ERRORS[outcome],
        ...(outcome === 'changed' ? { from: undefined } : {}),
      });
  };
  const editor = (prompt: WaitingPrompt | undefined) => (
    <section
      className="queued-draft-editor"
      aria-label="Waiting prompt"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        }
      }}
    >
      <label>
        Prompt
        <textarea
          value={edit?.text ?? ''}
          readOnly={edit?.saving}
          onChange={(event) => edit && change(edit.id, { text: event.target.value })}
        />
      </label>
      {prompt ? (
        <p>Keeps its place in line. Your composer draft stays separate.</p>
      ) : (
        !edit?.saving &&
        !edit?.error && (
          <p role="alert">
            Not saved. This prompt is no longer waiting. Your text is kept here so you can copy it.
          </p>
        )
      )}
      {edit?.error && (
        <p className="queued-draft-error" role="alert">
          {edit.error}
        </p>
      )}
      <footer>
        <button type="button" onClick={close}>
          {prompt ? 'Cancel' : 'Close'}
        </button>
        <button
          type="button"
          className="queued-draft-save"
          disabled={!prompt || !onEdit || edit?.saving || cancelling === edit?.id}
          onClick={() => prompt && void save(prompt)}
        >
          {edit?.saving ? 'Saving…' : 'Save changes'}
        </button>
      </footer>
    </section>
  );

  return (
    <>
      {edit && !prompts.some((prompt) => prompt.id === edit.id) && (
        <li className="queued-draft-row" data-waiting-edit={edit.id}>
          <div className="queued-draft-detail">{editor(undefined)}</div>
        </li>
      )}
      {prompts.map((prompt, index) => {
        const editing = edit?.id === prompt.id;
        const editable = editing || (!!onEdit && prompt.editable);
        const shown = editing || open === prompt.id;
        return (
          <li key={prompt.id} className="queued-draft-row" data-waiting-prompt={prompt.id}>
            <span className="queued-draft-index">{index + 1}</span>
            <button
              type="button"
              className="queued-draft-copy"
              ref={(button) => {
                if (button) buttons.current.set(prompt.id, button);
                else buttons.current.delete(prompt.id);
              }}
              aria-label={
                editable
                  ? `Edit queued prompt ${index + 1}`
                  : `Show queued prompt ${index + 1} in full`
              }
              aria-expanded={shown}
              disabled={editable && !editing && (!!edit || cancelling === prompt.id)}
              onClick={() => {
                if (editing) close();
                else if (editable && open !== prompt.id)
                  onEditChange(() => ({
                    id: prompt.id,
                    from: prompt.text,
                    text: prompt.text,
                    saving: false,
                    error: '',
                  }));
                else setOpen(open === prompt.id ? null : prompt.id);
              }}
            >
              <span>{prompt.text}</span>
              <small>
                {cancelling === prompt.id
                  ? 'Cancelling…'
                  : prompt.sending
                    ? 'Sending…'
                    : index === 0
                      ? 'Next in line'
                      : `After ${index}`}
                {prompt.images.length > 0 &&
                  ` · ${prompt.images.length} attachment${prompt.images.length > 1 ? 's' : ''}`}
                {prompt.replyTo && ' · Reply'}
              </small>
            </button>
            <div className="queued-draft-actions">
              <button
                type="button"
                className="queued-draft-icon"
                aria-label={`Cancel queued prompt ${index + 1}`}
                title="Cancel this prompt before its turn starts"
                disabled={!onCancel || !!cancelling || prompt.sending || editing}
                onClick={() => onCancel?.(prompt.id)}
              >
                <UiIcon name="close" size={16} />
              </button>
            </div>
            <MotionPresence
              open={editing}
              kind="disclosure"
              appear={false}
              className="queued-draft-detail"
            >
              {editor(prompt)}
            </MotionPresence>
            {!editing && open === prompt.id && <p className="queued-draft-full">{prompt.text}</p>}
          </li>
        );
      })}
    </>
  );
}
