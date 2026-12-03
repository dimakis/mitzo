import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch } from '../lib/api-fetch';
import { seatTermBannerModel, type SeatChatRead } from '../lib/seat-term-banner';
import { useLiveRead } from '../hooks/useLiveRead';
import '../styles/cos-seat.css';

async function readSeatChat(chatId: string, signal: AbortSignal): Promise<SeatChatRead> {
  const response = await apiFetch(`/api/seats/by-chat/${encodeURIComponent(chatId)}`, { signal });
  // No seat store on this server (older build): not a seat chat.
  if (response.status === 404) return { role: null, rotation: null };
  if (!response.ok) throw new Error(`Seat state unavailable (${response.status})`);
  return (await response.json()) as SeatChatRead;
}

/**
 * Chief of Staff term state inside a chat: a read-only notice on former terms,
 * and on the current term the stuck-turn banner (automatic rotation time, Start
 * it now, Settle and continue disabled) or a failed rotation that is retrying.
 */
export function SeatTermBanner({ chatId }: { chatId: string | null | undefined }) {
  const load = useCallback(
    (signal: AbortSignal) =>
      chatId ? readSeatChat(chatId, signal) : Promise.resolve({ role: null, rotation: null }),
    [chatId],
  );
  const read = useLiveRead(load, {
    intervalMs: 15_000,
    events: ['seats_changed'],
    key: chatId ?? '',
  });
  const [now, setNow] = useState(() => Date.now());
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const model = seatTermBannerModel(read.value, now);
  const ticking = model?.kind === 'stuck' || model?.kind === 'failed';
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [ticking]);
  if (!model) return null;
  const seat = read.value?.role?.seat;
  async function startNow() {
    if (!seat) return;
    setStarting(true);
    setStartError(null);
    try {
      const response = await apiFetch(`/api/seats/${encodeURIComponent(seat)}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(body?.message ?? `The new term could not be started (${response.status}).`);
      }
      read.refresh();
    } catch (error) {
      setStartError(error instanceof Error ? error.message : 'The new term could not be started.');
    } finally {
      setStarting(false);
    }
  }
  return (
    <section
      className="seat-term-banner"
      data-tone={model.tone}
      role={model.tone === 'danger' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div className="seat-term-banner-text">
        <strong>{model.title}</strong>
        <span>{model.detail}</span>
        {startError && <span className="seat-term-banner-error">{startError}</span>}
      </div>
      {model.kind === 'former' && model.href && (
        <Link className="seat-term-banner-action" to={model.href}>
          Open current term
        </Link>
      )}
      {(model.kind === 'stuck' || model.kind === 'failed') && (
        <div className="seat-term-banner-actions">
          <button
            type="button"
            className="seat-term-banner-action"
            onClick={() => void startNow()}
            disabled={starting}
          >
            {starting ? 'Starting…' : model.action}
          </button>
          {model.kind === 'stuck' && (
            <button
              type="button"
              className="seat-term-banner-action"
              disabled
              title={model.settleDisabledReason}
              aria-describedby={`seat-settle-${seat}`}
            >
              Settle and continue
            </button>
          )}
          {model.kind === 'stuck' && (
            <span id={`seat-settle-${seat}`} className="sr-only">
              {model.settleDisabledReason}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
