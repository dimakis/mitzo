import { useCallback, useEffect, useState } from 'react';
import type { PrWatchCoverageRequest } from '@mitzo/protocol';
import { apiFetch } from './api-fetch';

/** A PR Watch approval card: PR Watch asks to read one pushed repository
 * through the read-only GitHub connection. */
export type PrWatchCoverageCard = PrWatchCoverageRequest & { conversationTitle: string | null };

const TIMEOUT_MS = 20_000;
async function timed(path: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await apiFetch(path, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function listPrWatchCoverage(): Promise<PrWatchCoverageCard[]> {
  const response = await timed('/api/pr-monitor/coverage');
  // A server without PR Watch (or before this route) has no cards to show.
  if (response.status === 503 || response.status === 404) return [];
  if (!response.ok) throw Error('PR Watch approvals could not be loaded. Refresh to retry.');
  return ((await response.json()) as { requests: PrWatchCoverageCard[] }).requests;
}

export type PrWatchCoverageDecision = 'approve' | 'decline';
/** Send one decision. Resolves with the server's refusal message, if any:
 * a refusal is shown on the card, never dropped. */
export async function decidePrWatchCoverage(
  id: string,
  decision: PrWatchCoverageDecision,
): Promise<{ ok: true } | { ok: false; message: string }> {
  let response: Response;
  try {
    response = await timed(`/api/pr-monitor/coverage/${encodeURIComponent(id)}/${decision}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Mitzo-Access-Intent': 'manage-grants' },
      body: '{}',
    });
  } catch {
    return {
      ok: false,
      message: 'No reply from the server. The decision may have applied. Refreshing.',
    };
  }
  if (response.ok) return { ok: true };
  let message = 'The decision was not recorded. Refresh and try again.';
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) message = body.error;
  } catch {
    // Keep the generic refusal: the status alone is enough to show it failed.
  }
  return { ok: false, message };
}

/** Approval cards (optionally for one chat): pending first, then outcomes that
 * still need the operator to know (declined, expired, failed). */
export function usePrWatchCoverage(sessionId?: string) {
  const [cards, setCards] = useState<PrWatchCoverageCard[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  const refresh = useCallback(async () => {
    try {
      setCards(await listPrWatchCoverage());
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'PR Watch approvals could not be loaded.');
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const decide = async (id: string, decision: PrWatchCoverageDecision) => {
    setBusy(id);
    const outcome = await decidePrWatchCoverage(id, decision);
    setRefusals((current) => {
      const next = { ...current };
      if (outcome.ok) delete next[id];
      else next[id] = outcome.message;
      return next;
    });
    await refresh();
    setBusy(null);
  };
  const shown = (cards ?? [])
    .filter((c) => c.state !== 'approved' && (!sessionId || c.conversationId === sessionId))
    .sort((a, b) => Number(b.state === 'pending') - Number(a.state === 'pending'));
  return { cards: shown, loaded: cards !== null, error, busy, refusals, decide, refresh };
}
