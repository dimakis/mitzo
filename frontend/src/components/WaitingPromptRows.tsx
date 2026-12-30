import { useState } from 'react';
import type { WaitingPrompt } from '../hooks/useWaitingPrompts';
import { UiIcon } from './UiIcon';

/** Prompts the server already holds. They run before any draft held on this
 * device, and can be read in full or cancelled until their turn starts. */
export function WaitingPromptRows({
  prompts,
  cancelling,
  onCancel,
}: {
  prompts: WaitingPrompt[];
  cancelling?: string | null;
  onCancel?(id: string): void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  return prompts.map((prompt, index) => (
    <li key={prompt.id} className="queued-draft-row" data-waiting-prompt={prompt.id}>
      <span className="queued-draft-index">{index + 1}</span>
      <button
        type="button"
        className="queued-draft-copy"
        aria-label={`Show queued prompt ${index + 1} in full`}
        aria-expanded={open === prompt.id}
        onClick={() => setOpen(open === prompt.id ? null : prompt.id)}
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
          disabled={!onCancel || !!cancelling || prompt.sending}
          onClick={() => onCancel?.(prompt.id)}
        >
          <UiIcon name="close" size={16} />
        </button>
      </div>
      {open === prompt.id && <p className="queued-draft-full">{prompt.text}</p>}
    </li>
  ));
}
