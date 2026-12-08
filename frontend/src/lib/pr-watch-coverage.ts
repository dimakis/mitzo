import { useCallback, useEffect, useState } from 'react';
import {
  PrWatchCoverageApiClient,
  type PrWatchCoverageCard,
  type PrWatchCoverageDecision,
} from '@mitzo/client';
import { apiFetch } from './api-fetch';

export type { PrWatchCoverageCard, PrWatchCoverageDecision };

const TIMEOUT_MS = 20_000;
const api = new PrWatchCoverageApiClient(apiFetch);
const timeout = () => AbortSignal.timeout(TIMEOUT_MS);

export const listPrWatchCoverage = () => api.list(timeout());
export const decidePrWatchCoverage = (id: string, decision: PrWatchCoverageDecision) =>
  api.decide(id, decision, timeout());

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
      console.warn('PR Watch approvals could not be loaded', {
        code: 'pr_watch_coverage_load_failed',
        stage: 'read',
        cause: cause instanceof Error ? cause.name : 'UnknownError',
      });
      setError('PR Watch approvals could not be loaded. Refresh to retry.');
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
