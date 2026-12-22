import { useState } from 'react';
import type { SessionRetirement } from '@mitzo/protocol';
import { setSessionRetired } from '../lib/retire-session';

/**
 * Shown instead of the composer in a retired chat: it accepts no prompts until
 * the operator reopens it. A turn already running finishes ("finishing").
 */
export function RetiredChatBanner({
  sessionId,
  retired,
  running,
}: {
  sessionId: string;
  retired: SessionRetirement;
  running: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="retired-chat-banner" role="status">
      <p>
        {retired.by === 'seat' ? 'Retired by the seat' : 'Retired'}
        {running ? ' · finishing its current turn' : ''}. It receives no timers, wakes or messages
        until you reopen it.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await setSessionRetired(sessionId, false);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Reopen failed');
          } finally {
            setBusy(false);
          }
        }}
      >
        Reopen
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
