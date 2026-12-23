import { useCallback, useEffect, useRef, useState } from 'react';
import { AUTH_LOST_EVENT, AUTH_RESTORED_EVENT } from '../lib/api-fetch';
import { eventBus } from '../lib/event-bus-singleton';

export interface LiveRead<T> {
  /** Last successful value; retained (stale) when a later refresh fails. */
  value: T | null;
  /** Message from the most recent failed read, cleared by the next success. */
  error: string | null;
  loading: boolean;
  fetchedAt: number | null;
  refresh: () => void;
}

/**
 * A small authenticated read that stays current: it refreshes on the named SSE
 * events, reconnection, returning to the app and a visible-only interval. Auth
 * loss clears the value so a signed-out screen never shows retained data.
 */
export function useLiveRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  {
    intervalMs = 30_000,
    events = [] as readonly string[],
    /** Changing the key (for example the selected seat) starts a fresh read. */
    key = '',
  } = {},
): LiveRead<T> {
  const [state, setState] = useState<Omit<LiveRead<T>, 'refresh'>>({
    value: null,
    error: null,
    loading: true,
    fetchedAt: null,
  });
  const loader = useRef(load);
  loader.current = load;
  const sequence = useRef(0);
  const blocked = useRef(false);
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    if (blocked.current) return;
    const seq = ++sequence.current;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    loader
      .current(controller.signal)
      .then((value) => {
        if (seq !== sequence.current || blocked.current) return;
        setState({ value, error: null, loading: false, fetchedAt: Date.now() });
      })
      .catch((error: unknown) => {
        if (seq !== sequence.current || blocked.current) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setState((old) => ({
          ...old,
          loading: false,
          error: error instanceof Error && error.message ? error.message : 'Read failed',
        }));
      });
  }, []);
  const eventKey = events.join('\n');
  useEffect(() => {
    // Plain counters/controllers, not DOM refs: cleanup must invalidate the latest values.
    const reads = sequence;
    const inFlight = current;
    const visible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const lost = () => {
      blocked.current = true;
      sequence.current++;
      current.current?.abort();
      setState({ value: null, error: null, loading: false, fetchedAt: null });
    };
    const restored = () => {
      blocked.current = false;
      refresh();
    };
    const unsubscribe = eventKey
      .split('\n')
      .filter(Boolean)
      .map((name) => eventBus.on(name, refresh));
    const reconnected = eventBus.onConnectionChange((connected) => {
      if (connected) refresh();
    });
    window.addEventListener(AUTH_LOST_EVENT, lost);
    window.addEventListener(AUTH_RESTORED_EVENT, restored);
    document.addEventListener('visibilitychange', visible);
    const timer = window.setInterval(visible, intervalMs);
    refresh();
    return () => {
      reads.current++;
      inFlight.current?.abort();
      window.clearInterval(timer);
      unsubscribe.forEach((stop) => stop());
      reconnected();
      window.removeEventListener(AUTH_LOST_EVENT, lost);
      window.removeEventListener(AUTH_RESTORED_EVENT, restored);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh, intervalMs, eventKey, key]);
  return { ...state, refresh };
}
