import { useEffect, useRef, useState } from 'react';
import {
  MitzoApiClient,
  parseStartupContextStatus,
  type StartupContextStatus as Status,
} from '@mitzo/client';
import { apiFetch } from '../lib/api-fetch';
import { eventBus } from '../lib/event-bus-singleton';
import { ChatStatusMessage } from './ChatStatusMessage';
import { startupContextStatusMessage } from '../lib/startup-context-status';

const api = new MitzoApiClient(apiFetch);

/** Reduced start-up context of the selected running chat's latest command.
 * `initial` is carried by the chat's existing metadata read; the dedicated
 * status endpoint is read only after a live status change. */
export function StartupContextStatus({
  sessionId,
  initial,
}: {
  sessionId: string | null;
  initial?: unknown;
}) {
  const [status, setStatus] = useState<{ sessionId: string; value: Status } | null>(null);
  const [serial, setSerial] = useState(0);
  const scope = useRef(sessionId);
  scope.current = sessionId;

  useEffect(() => {
    const value = parseStartupContextStatus(initial);
    if (sessionId && value) setStatus({ sessionId, value });
  }, [sessionId, initial]);

  useEffect(() => {
    if (!sessionId || serial === 0) return;
    const controller = new AbortController();
    void api
      .getStartupContextStatus(sessionId, controller.signal)
      .then((value) => {
        if (scope.current === sessionId) setStatus({ sessionId, value });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        // Optional status: keep the chat usable and report the read failure.
        console.warn('[mitzo] Startup context status unavailable', {
          code: 'startup_context_status_unavailable',
          stage: 'status_read',
          sessionId,
          cause: cause instanceof Error ? cause.name : 'UnknownError',
        });
      });
    return () => controller.abort();
  }, [sessionId, serial]);

  useEffect(() => {
    const off = eventBus.on('startup_context_status', () => setSerial((value) => value + 1));
    return () => off();
  }, []);

  const current = status?.sessionId === sessionId ? status.value : null;
  if (!sessionId || !current?.live) return null;
  const message = startupContextStatusMessage(current);
  return message ? <ChatStatusMessage status={message} /> : null;
}
