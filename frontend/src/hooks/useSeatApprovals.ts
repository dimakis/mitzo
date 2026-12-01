import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MitzoNotification,
  NotificationFeed,
  PermissionRequest,
  QuestionAnswers,
} from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { eventBus } from '../lib/event-bus-singleton';

export type ApprovalFetch = (path: string, init?: RequestInit) => Promise<Response>;
export type SeatApprovalDecision = 'once' | 'always' | 'deny';

/** One pending Inbox approval or question raised by a seat of this conversation. */
export interface SeatApproval {
  /** Inbox notification ID, the record Needs you and Inbox also answer. */
  id: string;
  sessionId: string;
  name: string;
  request: PermissionRequest;
  /** Approve/Deny can be answered here; otherwise the seat's own chat owns it. */
  inPlace: boolean;
}

const PAGE = 100;
/** Bound one read; Inbox remains the complete list beyond it. */
const MAX_PAGES = 5;
/** Seat approvals expire after two minutes; a missed change event must not hide one for long. */
const FALLBACK_REFRESH_MS = 20_000;
const READ_TIMEOUT_MS = 10_000;
export const SEAT_APPROVALS_UNAVAILABLE =
  'Agent approvals could not be checked. Seats may be waiting for you.';

function answerableHere(request: PermissionRequest): boolean {
  return !request.reviewKind && !request.recoveryOnly && request.approvalScope !== 'conversation';
}

function pendingFor(
  item: MitzoNotification,
  seats: ReadonlySet<string>,
  now: number,
): item is MitzoNotification & { sessionId: string; request: PermissionRequest } {
  return (
    (item.kind === 'approval' || item.kind === 'question') &&
    !!item.sessionId &&
    seats.has(item.sessionId) &&
    !!item.permId &&
    !!item.request &&
    item.resolvedAt === null &&
    (item.expiresAt === undefined || item.expiresAt > now)
  );
}

async function failureMessage(response: Response, name: string): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as { code?: string; error?: string };
  if (data.code === 'approval_not_pending')
    return `${name}'s request is no longer waiting. It was answered elsewhere or expired.`;
  if (data.code === 'approval_scope_changed')
    return `${name}'s request changed. Review the current request in its chat.`;
  if (response.status === 400 && data.error) return data.error;
  return `${name}'s response was not confirmed. Open ${name}'s chat to check before answering again.`;
}

/**
 * Pending approvals of the other seats in a shared conversation. A seat runs in
 * its own session, so its live approval events only reach a device watching that
 * session. The Inbox approval record is the durable, cross-chat copy (also read
 * by Needs you); this reads it and answers through the same Inbox route, which
 * re-checks that the exact request is still pending for that exact seat.
 */
export function useSeatApprovals({
  seatIds,
  names,
  fetcher = apiFetch,
}: {
  /** Seats whose approvals belong here. The source chat's own approval stays on its banner. */
  seatIds: readonly string[];
  names: Readonly<Record<string, string>>;
  fetcher?: ApprovalFetch;
}) {
  const key = [...seatIds].sort().join('\n');
  const seats = useMemo(() => new Set(key ? key.split('\n') : []), [key]);
  const [items, setItems] = useState<(MitzoNotification & { sessionId: string })[]>([]);
  const [error, setError] = useState<string>();
  const [responseErrors, setResponseErrors] = useState<Record<string, string>>({});
  const [responding, setResponding] = useState<string>();
  const sequence = useRef(0);
  const inFlight = useRef<{ seats: ReadonlySet<string>; again: boolean; done: Promise<void> }>(
    null,
  );
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  /** A superseded or unmounted read must not overwrite newer state. */
  const cancelReads = useCallback(() => {
    sequence.current++;
    inFlight.current = null;
  }, []);

  const read = useCallback(async () => {
    const seq = ++sequence.current;
    if (!seats.size) {
      setItems([]);
      setError(undefined);
      return;
    }
    try {
      const found: MitzoNotification[] = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const response = await fetcherRef.current(
          `/api/notifications?${new URLSearchParams({
            filter: 'needs',
            limit: String(PAGE),
            offset: String(page * PAGE),
          })}`,
          // A hung read is a named failure, not an indefinite silent wait.
          { signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
        );
        if (!response.ok) throw Error(`notifications_read_${response.status}`);
        const data = (await response.json()) as NotificationFeed;
        found.push(...data.items);
        if (data.items.length < PAGE || found.length >= data.total) break;
      }
      if (seq !== sequence.current) return;
      const now = Date.now();
      setItems(
        found
          .filter((item) => pendingFor(item, seats, now))
          .sort(
            (a, b) =>
              (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) ||
              a.createdAt - b.createdAt ||
              a.id.localeCompare(b.id),
          ),
      );
      setError(undefined);
    } catch (cause) {
      if (seq !== sequence.current) return;
      // Keep the last known requests visible; the failure itself is named.
      console.warn('Seat approval read failed', {
        stage: 'seat_approvals_read',
        code: 'seat_approvals_unavailable',
        seats: seats.size,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
      setError(SEAT_APPROVALS_UNAVAILABLE);
    }
  }, [seats]);

  /**
   * Change events arrive for every chat's approvals. Merge them into one
   * in-flight read plus one trailing read, so a burst costs at most two reads
   * and a change during a read is still observed.
   */
  const refresh = useCallback((): Promise<void> => {
    const current = inFlight.current;
    if (current?.seats === seats) {
      current.again = true;
      return current.done;
    }
    const entry = { seats, again: false, done: Promise.resolve() };
    inFlight.current = entry;
    entry.done = (async () => {
      do {
        entry.again = false;
        await read();
      } while (entry.again && inFlight.current === entry);
    })().finally(() => {
      if (inFlight.current === entry) inFlight.current = null;
    });
    return entry.done;
  }, [read, seats]);

  useEffect(() => {
    void refresh();
    if (!seats.size) return;
    const changed = eventBus.on('notifications_changed', () => void refresh());
    const reconnected = eventBus.onConnectionChange((connected) => {
      if (connected) void refresh();
    });
    const visible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', visible);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, FALLBACK_REFRESH_MS);
    return () => {
      cancelReads();
      changed();
      reconnected();
      document.removeEventListener('visibilitychange', visible);
      clearInterval(timer);
    };
  }, [refresh, seats, cancelReads]);

  const respond = useCallback(
    async (id: string, decision: SeatApprovalDecision, answers?: QuestionAnswers) => {
      const item = items.find((candidate) => candidate.id === id);
      if (!item) return;
      const name = names[item.sessionId] ?? 'This agent';
      setResponding(id);
      setResponseErrors(({ [id]: _cleared, ...rest }) => rest);
      try {
        const response = await fetcherRef.current(
          `/api/notifications/${encodeURIComponent(id)}/respond`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: item.sessionId,
              decision,
              ...(answers ? { answers } : {}),
            }),
          },
        );
        if (!response.ok) {
          const message = await failureMessage(response, name);
          setResponseErrors((previous) => ({ ...previous, [id]: message }));
        }
      } catch (cause) {
        console.warn('Seat approval response failed', {
          stage: 'seat_approval_response',
          code: 'seat_approval_response_unconfirmed',
          notificationId: id,
          sessionId: item.sessionId,
          cause: cause instanceof Error ? cause.message : String(cause),
        });
        setResponseErrors((previous) => ({
          ...previous,
          [id]: `${name}'s response was not confirmed. Open ${name}'s chat to check before answering again.`,
        }));
      } finally {
        setResponding(undefined);
        await refresh();
      }
    },
    [items, names, refresh],
  );

  const approvals: SeatApproval[] = useMemo(
    () =>
      items.map((item) => ({
        id: item.id,
        sessionId: item.sessionId,
        name: names[item.sessionId] ?? 'Agent',
        request: item.request!,
        inPlace: answerableHere(item.request!),
      })),
    [items, names],
  );
  // A response error outlives its card: the request it describes may already be gone.
  const orphanErrors = Object.entries(responseErrors)
    .filter(([id]) => !items.some((item) => item.id === id))
    .map(([id, message]) => ({ id, message }));
  return {
    approvals,
    error,
    responseErrors,
    orphanErrors,
    responding,
    refresh,
    respond,
    dismissError: (id: string) => setResponseErrors(({ [id]: _cleared, ...rest }) => rest),
  };
}
