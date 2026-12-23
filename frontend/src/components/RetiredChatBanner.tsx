import { useState } from 'react';
import type { SessionRetirement } from '@mitzo/protocol';
import { describeRetirementFailures, setSessionRetired } from '../lib/retire-session';

/**
 * Shown in place of the composer in a retired, idle chat: it accepts no
 * prompts until the operator reopens it. (While a turn finishes the composer
 * stays, so Stop remains available.)
 */
export function RetiredChatBanner({
  sessionId,
  retired,
}: {
  sessionId: string;
  retired: SessionRetirement;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="retired-chat-banner" role="status">
      <p>
        {retired.by === 'seat' ? 'Retired by the seat' : 'Retired'}. It receives no timers, wakes or
        messages until you reopen it.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const result = await setSessionRetired(sessionId, false);
            // Reopened, but a step did not finish: say so, never apparent success.
            if (result.failures.length)
              setError(
                `Reopened, but not every step finished: ${describeRetirementFailures(result.failures)}.`,
              );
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
