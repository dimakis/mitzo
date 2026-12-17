import { useCallback, useEffect, useState } from 'react';
import {
  PrWatchCoverageApiClient,
  type PrWatchCoverageCard,
  type PrWatchCoverageDecision,
  type PrWatchCoverageOutcome,
} from '@mitzo/client';
import { apiFetch } from './api-fetch';
import { reauthorize } from './connections-api';

export type { PrWatchCoverageCard, PrWatchCoverageDecision };

const TIMEOUT_MS = 20_000;
const api = new PrWatchCoverageApiClient(apiFetch);
const timeout = () => AbortSignal.timeout(TIMEOUT_MS);

export const listPrWatchCoverage = () => api.list(timeout());
export const decidePrWatchCoverage = (
  id: string,
  decision: PrWatchCoverageDecision,
  csrf?: string,
) => api.decide(id, decision, timeout(), csrf);

/** Approval cards (optionally for one chat): pending first, then outcomes that
 * still need the operator to know (declined, expired, failed). Approving
 * widens the read-only connection, so it needs the same recent identity
 * confirmation as Connections; declining does not. */
export function usePrWatchCoverage(sessionId?: string) {
  const [cards, setCards] = useState<PrWatchCoverageCard[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  /** The card awaiting identity confirmation before its approval is sent. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [capability, setCapability] = useState<{ csrf: string; expiresAt: number } | null>(null);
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
  const record = (id: string, outcome: PrWatchCoverageOutcome | { ok: false; message: string }) =>
    setRefusals((current) => {
      const next = { ...current };
      if (outcome.ok) delete next[id];
      else next[id] = outcome.message;
      return next;
    });
  const send = async (id: string, decision: PrWatchCoverageDecision, csrf?: string) => {
    setBusy(id);
    const outcome = await decidePrWatchCoverage(id, decision, csrf);
    if (!outcome.ok && outcome.reauthorize) {
      // The step-up lapsed: ask for identity again, keeping the card's choice.
      setCapability(null);
      setConfirming(id);
    }
    record(id, outcome);
    await refresh();
    setBusy(null);
  };
  /** Approve: reuse a current identity confirmation, otherwise ask for one. */
  const approve = async (id: string) => {
    if (capability && capability.expiresAt > Date.now())
      return send(id, 'approve', capability.csrf);
    setConfirming(id);
  };
  /** Confirm identity with the passphrase, then send the retained approval. */
  const confirm = async (id: string, passphrase: string) => {
    setBusy(id);
    let next: { csrf: string; expiresAt: number };
    try {
      next = await reauthorize(passphrase);
    } catch {
      record(id, { ok: false, message: 'Identity was not confirmed. Check the passphrase.' });
      setBusy(null);
      return;
    }
    setCapability(next);
    setConfirming(null);
    await send(id, 'approve', next.csrf);
  };
  const shown = (cards ?? [])
    .filter((c) => c.state !== 'approved' && (!sessionId || c.conversationId === sessionId))
    .sort((a, b) => Number(b.state === 'pending') - Number(a.state === 'pending'));
  return {
    cards: shown,
    loaded: cards !== null,
    error,
    busy,
    refusals,
    confirming,
    approve,
    confirm,
    cancelConfirm: () => setConfirming(null),
    decline: (id: string) => send(id, 'decline'),
    refresh,
  };
}
