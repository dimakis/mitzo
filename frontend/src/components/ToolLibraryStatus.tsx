import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api-fetch';
import { eventBus } from '../lib/event-bus-singleton';
import { ChatStatusMessage } from './ChatStatusMessage';

interface MissingSource {
  server: string;
  stage: 'connect' | 'list_tools';
  reason: 'timeout' | 'failed';
}
interface Status {
  live: boolean;
  retrying: boolean;
  unavailable: MissingSource[];
}

function parseStatus(body: unknown): Status | null {
  if (!body || typeof body !== 'object') return null;
  const value = body as Partial<Status>;
  if (typeof value.live !== 'boolean' || !Array.isArray(value.unavailable)) return null;
  return {
    live: value.live,
    retrying: value.retrying === true,
    unavailable: value.unavailable.filter(
      (source): source is MissingSource =>
        !!source && typeof source.server === 'string' && source.server.length <= 200,
    ),
  };
}

/** Names the configured tool servers this running chat started without. */
function toolLibraryStatusMessage(missing: readonly MissingSource[]): string {
  const names = missing.map(({ server }) => `“${server}”`).join(', ');
  const timedOut = missing.every(({ reason }) => reason === 'timeout');
  const plural = missing.length > 1;
  return `Tool server${plural ? 's' : ''} ${names} ${
    timedOut ? 'didn’t respond in time' : 'couldn’t start'
  }, so ${plural ? 'their' : 'its'} tools are unavailable in this chat. Other tools still work.`;
}

/** Tool Library degradation for the selected running chat, with one Retry.
 * `initial` is the status carried by the chat's existing metadata read; the
 * dedicated status endpoint is read only after a live status change. */
export function ToolLibraryStatus({
  sessionId,
  initial,
}: {
  sessionId: string | null;
  initial?: unknown;
}) {
  const [status, setStatus] = useState<{ sessionId: string; value: Status } | null>(null);
  const [error, setError] = useState<{ sessionId: string; message: string } | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [serial, setSerial] = useState(0);
  const scope = useRef(sessionId);
  scope.current = sessionId;

  useEffect(() => {
    const value = parseStatus(initial);
    if (sessionId && value) setStatus({ sessionId, value });
  }, [sessionId, initial]);

  useEffect(() => {
    // Metadata seeds the status; only a live change needs its own read.
    if (!sessionId || serial === 0) return;
    const controller = new AbortController();
    void apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/tool-library`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw Error(`Tool Library status unavailable (${response.status})`);
        const value = parseStatus(await response.json());
        if (!value) throw Error('Invalid Tool Library status');
        if (scope.current === sessionId) setStatus({ sessionId, value });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        // Optional status: keep the chat usable and report the read failure.
        console.warn('[mitzo] Tool Library status unavailable', {
          code: 'tool_library_status_unavailable',
          stage: 'status_read',
          sessionId,
          cause: cause instanceof Error ? cause.name : 'UnknownError',
        });
      });
    return () => controller.abort();
  }, [sessionId, serial]);

  useEffect(() => {
    const off = eventBus.on('tool_library_status', () => setSerial((value) => value + 1));
    return () => off();
  }, []);

  const retry = useCallback(async () => {
    if (!sessionId) return;
    setRetrying(sessionId);
    setError(null);
    try {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/tool-library/retry`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      const body = (await response.json().catch(() => null)) as {
        error?: unknown;
        status?: unknown;
      } | null;
      const value = parseStatus(response.ok ? body : body?.status);
      if (scope.current !== sessionId) return;
      if (value) setStatus({ sessionId, value });
      if (!response.ok)
        setError({
          sessionId,
          message:
            typeof body?.error === 'string'
              ? body.error
              : 'The missing tools could not be loaded. Retry later.',
        });
    } catch {
      if (scope.current === sessionId)
        setError({
          sessionId,
          message: 'The retry could not reach Mitzo. Check the connection and retry.',
        });
    } finally {
      if (scope.current === sessionId) setRetrying(null);
    }
  }, [sessionId]);

  const current = status?.sessionId === sessionId ? status.value : null;
  if (!sessionId || !current?.live || !current.unavailable.length) return null;
  const busy = retrying === sessionId || current.retrying;
  return (
    <ChatStatusMessage
      status={
        busy
          ? `Retrying ${current.unavailable.map(({ server }) => `“${server}”`).join(', ')}…`
          : `${toolLibraryStatusMessage(current.unavailable)}${
              error?.sessionId === sessionId ? ` ${error.message}` : ''
            }`
      }
      busy={busy}
      action={busy ? undefined : { label: 'Retry tools', onClick: () => void retry() }}
    />
  );
}
