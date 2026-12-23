import type { Session } from '../types/chat';
import { formatTokens } from '../lib/formatTokens';
import { readContextUsage } from '../lib/context-usage';
import '../styles/session-library.css';

export function SessionContextUsage({ usage }: { usage?: Session['contextUsage'] }) {
  const reading = readContextUsage(usage);
  if (!reading) return <span className="session-context-usage">Context unavailable</span>;
  const { used, ceiling, percentage } = reading;
  return (
    <span className="session-context-usage">
      <span>Context</span>
      <span>
        {percentage == null || ceiling == null
          ? `${formatTokens(used)} · limit not reported`
          : `${percentage}% · ${formatTokens(used)} / ${formatTokens(ceiling)}`}
      </span>
      {percentage != null && (
        <span
          className="session-context-meter"
          role="meter"
          aria-label="Context used"
          aria-valuenow={percentage}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span style={{ width: `${percentage}%` }} />
        </span>
      )}
    </span>
  );
}
