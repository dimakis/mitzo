import { sessionRoutes } from '@mitzo/client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { MitzoMode } from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import './WebSearchConsent.css';

const Consent = z.object({
  ok: z.literal(true),
  grant: z.enum(['unresolved', 'denied', 'allowed']),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().nullable(),
});
type ConsentState = z.infer<typeof Consent>;

// Allow 2 seconds for a newly switched Codex runtime to attach before offering a retry.
class WebAccessLoadError extends Error {}

const CONSENT_ATTACH_RETRY_DELAYS_MS = [0, 500, 1500] as const;
// Bound the complete read, including response bodies and provider metadata.
const CONSENT_LOAD_DEADLINE_MS = 10_000;

export function WebSearchConsent({
  sessionId,
  mode,
  connected,
  connectionId,
  running,
}: {
  sessionId: string | null;
  mode: MitzoMode;
  connected: boolean;
  connectionId: string | null;
  running: boolean;
}) {
  const [consent, setConsent] = useState<ConsentState | null>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const previousTurn = useRef({ sessionId, running });
  const pendingTurnRetry = useRef(false);
  const loadPending = useRef(false);
  const canRefresh = !!consent || !!error;

  useEffect(() => {
    setConsent(null);
    setOpen(false);
    setError('');
    pendingTurnRetry.current = false;
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    if (!sessionId || !connected || !connectionId) return;
    const controller = new AbortController();
    loadPending.current = true;
    setLoading(true);
    const readConsent = async (): Promise<{
      consent: ConsentState | null;
      unavailable: boolean;
    }> => {
      let transientFailure: Error | null = null;
      // The session switch can reach the UI before the Codex runtime is ready.
      for (const delay of CONSENT_ATTACH_RETRY_DELAYS_MS) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (controller.signal.aborted) throw controller.signal.reason;
        let response: Response;
        try {
          response = await apiFetch(
            `/api/chat/web-search-consent/${encodeURIComponent(sessionId)}`,
            { signal: controller.signal, headers: { 'X-Connection-ID': connectionId } },
          );
        } catch {
          if (controller.signal.aborted) throw controller.signal.reason;
          transientFailure = new WebAccessLoadError(
            'Cannot reach the server to load web access. Retry when connected.',
          );
          continue;
        }
        transientFailure = null;
        if (response.status === 404) continue;
        if (!response.ok) {
          const failure = new WebAccessLoadError(
            `Web access setting request was rejected (HTTP ${response.status}).`,
          );
          if (response.status >= 500) {
            transientFailure = failure;
            continue;
          }
          throw failure;
        }
        try {
          return { consent: Consent.parse(await response.json()), unavailable: false };
        } catch {
          throw new WebAccessLoadError('The server returned an invalid web access setting.');
        }
      }
      if (transientFailure) throw transientFailure;
      if (controller.signal.aborted) throw controller.signal.reason;
      // A 404 can mean either another provider or a Codex runtime still starting.
      const metaResponse = await apiFetch(sessionRoutes.meta(sessionId), {
        signal: controller.signal,
      });
      if (!metaResponse.ok)
        throw new WebAccessLoadError(
          `Could not check this chat's web access support (HTTP ${metaResponse.status}).`,
        );
      const isCodex = z
        .object({ codexQueue: z.object({}).passthrough() })
        .safeParse(await metaResponse.json()).success;
      return { consent: null, unavailable: isCodex };
    };
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        const failure = new WebAccessLoadError('Web access check timed out. Check again to retry.');
        controller.abort(failure);
        reject(failure);
      }, CONSENT_LOAD_DEADLINE_MS);
    });
    void (async () => {
      try {
        // Race the full read as well as aborting transport: even a stalled body
        // or a late response that ignores abort cannot retain loading or apply state.
        const value = await Promise.race([readConsent(), deadline]);
        if (!cancelled) {
          if (value.consent) pendingTurnRetry.current = false;
          setConsent(value.consent);
          setError(
            value.unavailable
              ? 'Web access controls are unavailable for this chat. You can keep chatting.'
              : '',
          );
        }
      } catch (cause) {
        if (!cancelled)
          setError(
            cause instanceof WebAccessLoadError
              ? cause.message
              : 'Cannot reach the server to load web access. Retry when connected.',
          );
      } finally {
        clearTimeout(deadlineTimer);
        if (!cancelled) {
          loadPending.current = false;
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(deadlineTimer);
      loadPending.current = false;
      controller.abort();
    };
  }, [sessionId, connected, connectionId, reload]);

  useEffect(() => {
    const finished =
      previousTurn.current.sessionId === sessionId && previousTurn.current.running && !running;
    previousTurn.current = { sessionId, running };
    // Keep one retry available if a still-pending read fails after turn completion.
    if (finished && (loadPending.current || !consent || error)) pendingTurnRetry.current = true;
    if (!running && error && pendingTurnRetry.current && connected && connectionId) {
      pendingTurnRetry.current = false;
      setReload((value) => value + 1);
    }
  }, [sessionId, running, consent, error, connected, connectionId]);

  // Install refresh listeners before a newly visible grant can receive focus.
  useLayoutEffect(() => {
    if (!sessionId || !connected || !connectionId || !canRefresh || saving) return;
    const refresh = () => setReload((value) => value + 1);
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [sessionId, connected, connectionId, canRefresh, saving]);

  async function update(grant: 'allowed' | 'denied') {
    if (!sessionId || !consent || saving || running || !connected || !connectionId) return;
    setSaving(true);
    setError('');
    try {
      const response = await apiFetch('/api/chat/web-search-consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Connection-ID': connectionId },
        body: JSON.stringify({ sessionId, expectedRevision: consent.revision, grant }),
      });
      if (!response.ok)
        throw new Error('Setting changed or the conversation is busy. Refresh and try again.');
      setConsent(Consent.parse(await response.json()));
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update web access.');
    } finally {
      setSaving(false);
    }
  }

  if (!consent && !error) return null;
  const label =
    consent?.grant === 'allowed' ? 'Allowed' : consent?.grant === 'denied' ? 'Denied' : 'Choose';
  return (
    <div className="web-search-consent">
      {consent && (
        <button
          type="button"
          className="web-search-consent-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          Web search permission: {label}
          {mode === 'ask' ? ' (off in Ask)' : ''}
        </button>
      )}
      {error && (
        <div role={error.startsWith('Web access controls are unavailable') ? 'status' : 'alert'}>
          <p>{error}</p>
          <button
            disabled={loading || !connected || !connectionId}
            type="button"
            onClick={() => {
              setLoading(true);
              setReload((value) => value + 1);
            }}
          >
            {loading ? 'Checking…' : 'Check again'}
          </button>
          <details className="web-search-consent-details">
            <summary>Details</summary>
            <p>
              The server could not load this chat’s web-access controls. No permission has been
              changed.
            </p>
          </details>
        </div>
      )}
      {consent && open && (
        <div className="web-search-consent-panel">
          <p>
            Allow sends model-generated searches to the model provider's hosted web search for this
            conversation. Searches are not approved one by one.
          </p>
          {mode === 'ask' && (
            <p>
              Deny access here, switch to Agent or Auto, then Allow. Web search stays off in Ask
              mode.
            </p>
          )}
          <p>This setting applies to the conversation in all tabs.</p>
          <div className="web-search-consent-actions">
            <button
              type="button"
              disabled={saving || running || !connected || mode === 'ask'}
              aria-pressed={consent.grant === 'allowed'}
              onClick={() => void update('allowed')}
            >
              Allow for this conversation
            </button>
            <button
              type="button"
              disabled={saving || running || !connected}
              aria-pressed={consent.grant === 'denied'}
              onClick={() => void update('denied')}
            >
              Deny
            </button>
          </div>
          {(saving || running) && <span role="status">Changes are available between turns.</span>}
        </div>
      )}
    </div>
  );
}
