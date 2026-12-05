import { useEffect, useState } from 'react';
import type { SeatSummary } from '@mitzo/protocol';
import { seatMutation } from '../hooks/useCosSeat';
import { seatTermBannerModel } from '../lib/seat-term-banner';
import '../styles/cos-seat.css';

/**
 * Term rotation state in the seat's term chat: the stuck-turn banner (when the
 * automatic new term starts, Start it now, Settle and continue disabled), a
 * failed rotation that is retrying, or a rotation in progress. It reads the
 * rotation state the seat list already carries; it makes no request of its own.
 */
export function SeatTermBanner({ summary }: { summary: SeatSummary }) {
  const [now, setNow] = useState(() => Date.now());
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const model = seatTermBannerModel(summary, now);
  const ticking = model?.kind === 'stuck' || model?.kind === 'failed' || model?.kind === 'due';
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [ticking]);
  if (!model) return null;
  const seat = summary.seat;
  async function startNow() {
    setStarting(true);
    setError('');
    try {
      await seatMutation(`/${encodeURIComponent(seat.id)}/rotate`, {});
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The new term was not confirmed.');
    } finally {
      setStarting(false);
    }
  }
  return (
    <div
      className="seat-banner"
      data-tone={model.tone}
      role={model.tone === 'danger' ? 'alert' : 'status'}
      aria-label={`${seat.title} term rotation`}
    >
      <p>
        <b>{model.title}</b> {model.detail}
      </p>
      {error && (
        <p className="seat-error" role="alert">
          {error}
        </p>
      )}
      {(model.kind === 'stuck' || model.kind === 'failed' || model.kind === 'due') && (
        <div className="seat-banner-actions">
          <button
            type="button"
            className="seat-primary"
            disabled={starting}
            onClick={() => void startNow()}
          >
            {starting ? 'Starting…' : model.action}
          </button>
          {(model.kind === 'stuck' || model.kind === 'due') && model.settleDisabledReason && (
            <button
              type="button"
              className="home-secondary"
              disabled
              title={model.settleDisabledReason}
              aria-description={model.settleDisabledReason}
            >
              Settle and continue
            </button>
          )}
        </div>
      )}
    </div>
  );
}
