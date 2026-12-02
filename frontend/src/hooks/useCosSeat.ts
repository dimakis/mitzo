import { useCallback } from 'react';
import type { MitzoNotification, NeedsYouView, NotificationFeed } from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { readApiJson } from '../lib/api-json-read';
import {
  COS_SEATS_PATH,
  COS_UNAVAILABLE_COPY,
  cosSeatReadFrom,
  type CosSeatRead,
} from '../lib/cos-seat';
import { useLiveRead, type LiveRead } from './useLiveRead';

const READ_TIMEOUT_MS = 10_000;
/** A successful agent append or term change (slice 1 seat store). */
const SEATS_CHANGED = 'seats_changed';
const NOTIFICATIONS_CHANGED = 'notifications_changed';

async function readCosSeat(signal: AbortSignal): Promise<CosSeatRead> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, READ_TIMEOUT_MS);
  let read: CosSeatRead;
  try {
    const response = await apiFetch(COS_SEATS_PATH, { signal: controller.signal });
    // A non-JSON body (for example an HTML 404) is classified by status alone.
    const body: unknown = await response.json().catch(() => undefined);
    read = cosSeatReadFrom(response.status, body);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(
      controller.signal.aborted
        ? 'The seat store did not reply in time.'
        : 'Mitzo couldn’t reach the seat store.',
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
  // A transient store failure (for example a 503) is a failed read like a network
  // error: the last seat stays visible as stale instead of being replaced.
  if (read.status === 'unavailable' && read.reason === 'store_error')
    throw new Error(COS_UNAVAILABLE_COPY.store_error);
  return read;
}

/** The Chief of Staff seat summary, kept current while visible. */
export function useCosSeat(): LiveRead<CosSeatRead> {
  return useLiveRead(readCosSeat, { events: [SEATS_CHANGED] });
}

export interface InboxNeeds {
  items: MitzoNotification[];
  /** Every unresolved request, including any beyond the loaded page. */
  total: number;
}

const INBOX_NEEDS_PATH = '/api/notifications?filter=needs&offset=0&limit=100';

/**
 * Every pending request across chats, as Inbox records. These carry the full
 * request for in-place review and are the fallback list when the seat store
 * is unavailable.
 */
export function useInboxNeeds(): LiveRead<InboxNeeds> {
  const load = useCallback(async (signal: AbortSignal): Promise<InboxNeeds> => {
    const feed = await readApiJson<Partial<NotificationFeed> | null>(INBOX_NEEDS_PATH, signal);
    // A malformed reply is a failed read, never an empty "nothing is waiting" list.
    if (!feed || !Array.isArray(feed.items) || typeof feed.total !== 'number')
      throw new Error('Mitzo returned an unreadable request list.');
    return { items: feed.items, total: feed.total };
  }, []);
  return useLiveRead(load, { intervalMs: 20_000, events: [NOTIFICATIONS_CHANGED] });
}

/** The seat store's Needs you view across every chat (slice 1 contract). */
export function useSeatNeedsYou(seatId: string | null): LiveRead<NeedsYouView | null> {
  const load = useCallback(
    async (signal: AbortSignal): Promise<NeedsYouView | null> => {
      if (!seatId) return null;
      const view = await readApiJson<Partial<NeedsYouView> | null>(
        `${COS_SEATS_PATH}/${encodeURIComponent(seatId)}/needs-you?scope=all`,
        signal,
      );
      if (!view || !Array.isArray(view.items) || typeof view.count !== 'number')
        throw new Error('The seat store returned an unreadable Needs you view.');
      return view as NeedsYouView;
    },
    [seatId],
  );
  return useLiveRead(load, {
    intervalMs: 20_000,
    events: [NOTIFICATIONS_CHANGED, SEATS_CHANGED],
    key: seatId ?? '',
  });
}
