import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MitzoApiClient,
  parseToolLibraryStatus,
  type ToolLibraryMissingSource,
  type ToolLibraryStatus as Status,
} from '@mitzo/client';
import { apiFetch } from '../lib/api-fetch';
import { eventBus } from '../lib/event-bus-singleton';
import { ChatStatusMessage } from './ChatStatusMessage';

const api = new MitzoApiClient(apiFetch);

/** Names the configured tool servers this running chat started without. */
function toolLibraryStatusMessage(missing: readonly ToolLibraryMissingSource[]): string {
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
    const value = parseToolLibraryStatus(initial);
    if (sessionId && value) setStatus({ sessionId, value });
  }, [sessionId, initial]);

  useEffect(() => {
    // Metadata seeds the status; only a live change needs its own read.
    if (!sessionId || serial === 0) return;
    const controller = new AbortController();
    void api
      .getToolLibraryStatus(sessionId, controller.signal)
      .then((value) => {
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
      const result = await api.retryToolLibrary(sessionId);
      if (scope.current !== sessionId) return;
      if (result.status) setStatus({ sessionId, value: result.status });
      if (!result.ok)
        setError({
          sessionId,
          message: result.error ?? 'The missing tools could not be loaded. Retry later.',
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
