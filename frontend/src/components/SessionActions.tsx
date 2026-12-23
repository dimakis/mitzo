import { useState } from 'react';
import type { Session } from '../types/chat';
import { useConversationPins } from '../hooks/useConversationPins';
import { copyToClipboard } from '../lib/clipboard';
import { HomePinButton } from './HomePinButton';
import { UiIcon } from './UiIcon';
import { recordTitle } from '../lib/record-title';
import { openSeatBind } from '../lib/seat-dialogs';
import { describeRetirementFailures, setSessionRetired } from '../lib/retire-session';
export interface SessionActionsProps {
  session: Session;
  onOpen: () => void;
  onRename: () => void;
  onDelete: () => void;
  onClose?: () => void;
  menu?: boolean;
  onDetails?: () => void;
  /** Called after "Seat…" opens the seat dialog (defaults to onClose). */
  onSeat?: () => void;
}
export function SessionActions({
  session,
  onOpen,
  onRename,
  onDelete,
  onClose,
  menu = false,
  onDetails,
  onSeat,
}: SessionActionsProps) {
  const pins = useConversationPins();
  const [copyStatus, setCopyStatus] = useState('');
  const [retiring, setRetiring] = useState(false);
  const [retireError, setRetireError] = useState('');
  /** Failed steps of an applied retirement: shown with Retry, never as success. */
  const [retireIncomplete, setRetireIncomplete] = useState('');
  const [retireNotice, setRetireNotice] = useState('');
  const changeRetirement = async (retire: boolean) => {
    setRetiring(true);
    setRetireError('');
    setRetireIncomplete('');
    setRetireNotice('');
    try {
      const result = await setSessionRetired(session.id, retire);
      if (result.failures.length) {
        const steps = describeRetirementFailures(result.failures);
        // Reopen is not repeatable (the mark is cleared): explain, no Retry.
        if (retire) setRetireIncomplete(steps);
        else setRetireError(`Reopened, but not every step finished: ${steps}.`);
        return;
      }
      const notes = [
        retire && result.whileRunning
          ? 'Retired. It is finishing the turn it was running; that turn is not interrupted.'
          : '',
        !retire && result.heldTimers
          ? `Reopened. ${result.heldTimers} timer${result.heldTimers === 1 ? '' : 's'} stay paused (an uncertain last check, or the other chat is retired).`
          : '',
        !retire && result.stoppedWatches
          ? `${result.stoppedWatches} PR Watch${result.stoppedWatches === 1 ? '' : 'es'} stopped by retirement stay stopped; restart those it still owns.`
          : '',
      ].filter(Boolean);
      if (notes.length) setRetireNotice(notes.join(' '));
      else onClose?.();
    } catch (error) {
      setRetireError(
        error instanceof Error ? error.message : retire ? 'Retire failed' : 'Reopen failed',
      );
    } finally {
      setRetiring(false);
    }
  };
  const pinned = pins.pins.some((pin) => pin.id === session.id);
  const role = menu ? 'menuitem' : undefined;
  return (
    <div className="session-actions">
      <button type="button" role={role} onClick={onOpen}>
        <UiIcon name="chats" />
        Open conversation
      </button>
      <button
        type="button"
        role={role}
        onClick={() => {
          if (pins.toggle(session)) onClose?.();
        }}
      >
        <UiIcon name="pin" />
        {pinned ? 'Unpin conversation' : 'Pin conversation'}
      </button>
      <button type="button" role={role} onClick={onRename}>
        <UiIcon name="edit" />
        Rename
      </button>
      <HomePinButton
        pin={{
          kind: 'session',
          id: session.id,
          title: recordTitle(session.summary || 'Untitled conversation'),
        }}
        variant="menu"
        menuItem={menu}
      />
      <button
        type="button"
        role={role}
        onClick={async () => {
          setCopyStatus(
            (await copyToClipboard(session.id)) ? 'Session ID copied' : 'Couldn’t copy session ID.',
          );
        }}
      >
        <UiIcon name="copy" />
        Copy session ID
      </button>
      {onDetails && (
        <button type="button" role={role} onClick={onDetails}>
          <UiIcon name="file" />
          Session details
        </button>
      )}
      <button
        type="button"
        role={role}
        onClick={() => {
          openSeatBind(session.id, recordTitle(session.summary || 'Untitled conversation'));
          // The seat dialog replaces the menu or preview that offered it.
          (onSeat ?? onClose)?.();
        }}
      >
        <UiIcon name="seat" />
        Seat…
      </button>
      <button
        type="button"
        role={role}
        disabled={retiring}
        onClick={() => void changeRetirement(!session.retired)}
      >
        <UiIcon name={session.retired ? 'play' : 'pause'} />
        {session.retired ? 'Reopen conversation' : 'Retire conversation'}
      </button>
      {copyStatus && <p role="status">{copyStatus}</p>}
      {pins.error && <p role="alert">{pins.error}</p>}
      {retireError && <p role="alert">{retireError}</p>}
      {retireIncomplete && (
        <div role="alert">
          <p>
            Retired, but not every step finished: {retireIncomplete}. It admits nothing new; retry
            to finish.
          </p>
          <button
            type="button"
            role={role}
            disabled={retiring}
            onClick={() => void changeRetirement(true)}
          >
            Retry retirement
          </button>
        </div>
      )}
      {retireNotice && <p role="status">{retireNotice}</p>}
      <button type="button" role={role} className="session-preview-delete" onClick={onDelete}>
        <UiIcon name="trash" />
        Delete conversation
      </button>
    </div>
  );
}
