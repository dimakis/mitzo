import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { MitzoApiClient } from '@mitzo/client';
import {
  SessionTimerSchema,
  type MitzoNotification,
  type NeedsYouView,
  type NotificationFeed,
  type SeatDetail,
  type SeatLedgerName,
  type SeatLedgerView,
  type SeatSnapshotItem,
  type SeatWorkerRotationStatus,
  type SessionTimer,
} from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { readApiJson } from '../lib/api-json-read';
import {
  ExplicitLocalInventorySchema,
  type ExplicitLocalInventory,
} from '../lib/explicit-local-chat';
import {
  COS_SEATS_PATH,
  COS_UNAVAILABLE_COPY,
  cosSeatReadFrom,
  formatClock,
  isSeatSummary,
  seatErrorMessage,
  withSeatDefaults,
  type CosSeatRead,
} from '../lib/cos-seat';
import { useLiveRead, type LiveRead } from './useLiveRead';

const READ_TIMEOUT_MS = 10_000;
/** A successful agent append or term change (slice 1 seat store). */
const SEATS_CHANGED = 'seats_changed';
const NOTIFICATIONS_CHANGED = 'notifications_changed';

async function readCosSeat(signal: AbortSignal, path = COS_SEATS_PATH): Promise<CosSeatRead> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, READ_TIMEOUT_MS);
  let read: CosSeatRead;
  try {
    const response = await apiFetch(path, { signal: controller.signal });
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

/** Every active seat summary, in the operator's order, kept current while visible. */
export function useCosSeats(): LiveRead<CosSeatRead> {
  return useLiveRead(readCosSeat, { events: [SEATS_CHANGED, NOTIFICATIONS_CHANGED] });
}

/** Active then archived seats, for Manage seats. */
export function useAllSeats(): LiveRead<CosSeatRead> {
  const load = useCallback(
    (signal: AbortSignal) => readCosSeat(signal, `${COS_SEATS_PATH}?include=archived`),
    [],
  );
  return useLiveRead(load, { events: [SEATS_CHANGED], key: 'all' });
}

/** The seat list only while `enabled` (a new, unsaved chat can't hold a seat). */
export function useCosSeatsWhen(enabled: boolean): LiveRead<CosSeatRead | null> {
  const load = useCallback(
    (signal: AbortSignal) => (enabled ? readCosSeat(signal) : Promise.resolve(null)),
    [enabled],
  );
  return useLiveRead<CosSeatRead | null>(load, {
    events: enabled ? [SEATS_CHANGED, NOTIFICATIONS_CHANGED] : [],
    key: enabled ? 'on' : 'off',
  });
}

/** Seat info: summary, term history, predecessors and readable labels. */
export function useSeatDetail(seatId: string | null): LiveRead<SeatDetail | null> {
  const load = useCallback(
    async (signal: AbortSignal): Promise<SeatDetail | null> => {
      if (!seatId) return null;
      const detail = await readApiJson<unknown>(
        `${COS_SEATS_PATH}/${encodeURIComponent(seatId)}`,
        signal,
      );
      if (
        !isSeatSummary(detail) ||
        !Array.isArray((detail as Partial<SeatDetail>).terms) ||
        !Array.isArray((detail as Partial<SeatDetail>).predecessors)
      )
        throw new Error('The seat store returned seat details this app can’t read.');
      return withSeatDefaults(detail as SeatDetail);
    },
    [seatId],
  );
  return useLiveRead(load, { events: [SEATS_CHANGED], key: seatId ?? '' });
}

export type SeatLedgerRead = SeatLedgerView | NeedsYouView;

const TELOS_SEARCH_DELAY_MS = 250;
/**
 * Seat info's Telos item picker: open items by name within the seat's
 * labels, searched as the operator types. `items` is null while a search runs.
 */
export function useSeatTelosItemSearch(
  seatId: string,
  query: string,
  enabled: boolean,
): { items: SeatSnapshotItem[] | null; error: string | null } {
  const [state, setState] = useState<{
    items: SeatSnapshotItem[] | null;
    error: string | null;
  }>({ items: null, error: null });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setState({ items: null, error: null });
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await apiFetch(
            `${COS_SEATS_PATH}/${encodeURIComponent(seatId)}/telos-items?q=${encodeURIComponent(query.trim())}`,
            { signal: controller.signal },
          );
          const body: unknown = await response.json().catch(() => undefined);
          if (!response.ok) throw new Error(seatErrorMessage(body, response.status));
          const items = (body as { items?: unknown } | undefined)?.items;
          if (!Array.isArray(items))
            throw new Error('Telos returned search results this app can’t read.');
          setState({ items: items as SeatSnapshotItem[], error: null });
        } catch (error) {
          if (controller.signal.aborted) return;
          setState({
            items: [],
            error: error instanceof Error ? error.message : 'Telos items couldn’t be searched.',
          });
        }
      })();
    }, TELOS_SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [seatId, query, enabled]);
  return state;
}

/** One ledger as the store holds it (Needs you is the live Inbox view). */
export function useSeatLedger(
  seatId: string | null,
  ledger: SeatLedgerName,
): LiveRead<SeatLedgerRead | null> {
  const load = useCallback(
    async (signal: AbortSignal): Promise<SeatLedgerRead | null> => {
      if (!seatId) return null;
      const view = await readApiJson<Partial<SeatLedgerView> & Partial<NeedsYouView>>(
        `${COS_SEATS_PATH}/${encodeURIComponent(seatId)}/ledgers/${ledger}`,
        signal,
      );
      const valid =
        view &&
        view.ledger === ledger &&
        (ledger === 'needs_you'
          ? Array.isArray(view.items)
          : Array.isArray(view.entries) && typeof view.revision === 'number');
      if (!valid) throw new Error('The seat store returned a ledger this app can’t read.');
      return view as SeatLedgerRead;
    },
    [seatId, ledger],
  );
  return useLiveRead(load, {
    events: ledger === 'needs_you' ? [SEATS_CHANGED, NOTIFICATIONS_CHANGED] : [SEATS_CHANGED],
    key: `${seatId ?? ''}:${ledger}`,
  });
}

export interface SeatWorkerRotationRead {
  /** Rotation status by worker chat: the count and limit the rule uses. */
  workers: Record<string, SeatWorkerRotationStatus>;
  /** The server could not read worker state (`workersUnavailable`). */
  unavailable: boolean;
}

/** Each worker's rotation status, for Seat info's Workers meters. */
export function useSeatWorkerRotation(
  seatId: string | null,
): LiveRead<SeatWorkerRotationRead | null> {
  const load = useCallback(
    async (signal: AbortSignal): Promise<SeatWorkerRotationRead | null> => {
      if (!seatId) return null;
      const body = await readApiJson<{
        workers?: SeatWorkerRotationStatus[];
        workersUnavailable?: boolean;
      }>(`${COS_SEATS_PATH}/${encodeURIComponent(seatId)}/rotation`, signal);
      if (!body || !Array.isArray(body.workers))
        throw new Error('The seat store returned worker rotation this app can’t read.');
      return {
        workers: Object.fromEntries(body.workers.map((worker) => [worker.chatId, worker])),
        unavailable: body.workersUnavailable === true,
      };
    },
    [seatId],
  );
  return useLiveRead(load, { events: [SEATS_CHANGED], key: seatId ?? '' });
}

export interface SeatProfileOption {
  profileId: string;
  name: string;
}

/** The account reference a reviewer policy routes through, plus the models
 * that account offers (ExplicitLocalInventory account rows). */
export interface ReviewerAccountOption {
  account: { accountId: string; provider: 'openai-codex'; profileRevision: string };
  label: string;
  models: { id: string; label: string; defaultReasoningEffort?: string }[];
}

const reviewerInventoryApi = new MitzoApiClient(apiFetch);

/**
 * A route whose target runs on this Mac (server/reviewer-auto-start.ts always
 * launches the reviewer with `location: 'local'`); a Codex account with only
 * OpenShell routes can't start one.
 */
function hasLocalCodexRoute(rows: ExplicitLocalInventory, accountId: string): boolean {
  return rows.routes.some((route) => {
    if (route.account.accountId !== accountId || route.harness !== 'codex') return false;
    if (route.location) return route.location === 'local';
    return rows.targets.some(
      (target) =>
        target.targetId === route.targetId &&
        target.harness === route.harness &&
        target.location === 'local',
    );
  });
}

/**
 * Local Mac Codex accounts a seat's read-only reviewer can start on
 * (docs/features/cos-seat.md, "Read-only reviewer auto-start"). Only that
 * provider is qualified today and only routes that run on this Mac are
 * offered, so other inventory accounts are left out; the routing revision
 * travels with the pick, like New chat's account reference.
 */
export function useReviewerAccountOptions(): LiveRead<ReviewerAccountOption[]> {
  const load = useCallback(async (signal: AbortSignal): Promise<ReviewerAccountOption[]> => {
    const rows = await reviewerInventoryApi.readLocalInventory(signal);
    const parsed = ExplicitLocalInventorySchema.safeParse(rows);
    if (!parsed.success) throw new Error('Mitzo returned accounts this app can’t read.');
    return parsed.data.accounts
      .filter(
        (entry) =>
          entry.account.provider === 'openai-codex' &&
          hasLocalCodexRoute(parsed.data, entry.account.accountId),
      )
      .map((entry) => ({
        account: {
          accountId: entry.account.accountId,
          provider: 'openai-codex' as const,
          profileRevision: entry.account.profileRevision,
        },
        label: entry.label,
        models: entry.models.map(({ id, label, defaultReasoningEffort }) => ({
          id,
          label,
          defaultReasoningEffort,
        })),
      }));
  }, []);
  return useLiveRead(load, { intervalMs: 300_000 });
}

/** Saved Symposium profiles (latest revision of each) for a seat's optional profile. */
export function useSeatProfileOptions(): LiveRead<SeatProfileOption[]> {
  const load = useCallback(async (signal: AbortSignal): Promise<SeatProfileOption[]> => {
    const rows = await readApiJson<unknown>('/api/symposium/profiles', signal);
    if (!Array.isArray(rows)) throw new Error('Mitzo returned profiles this app can’t read.');
    const latest = new Map<string, { revision: number; name: string }>();
    for (const row of rows as Array<Record<string, unknown>>) {
      const profileId = typeof row?.profileId === 'string' ? row.profileId : null;
      const revision = typeof row?.revision === 'number' ? row.revision : 0;
      const definition = row?.definition as { name?: unknown } | undefined;
      if (!profileId || (latest.get(profileId)?.revision ?? -1) >= revision) continue;
      latest.set(profileId, {
        revision,
        name: typeof definition?.name === 'string' && definition.name ? definition.name : profileId,
      });
    }
    return [...latest]
      .map(([profileId, entry]) => ({ profileId, name: entry.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, []);
  return useLiveRead(load, { intervalMs: 300_000 });
}

/** Every session timer; seat check-ins are the term chat's active timers. */
export function useSessionTimerList(): LiveRead<SessionTimer[]> {
  const load = useCallback(async (signal: AbortSignal): Promise<SessionTimer[]> => {
    const body = await readApiJson<unknown>('/api/session-timers', signal);
    const parsed = z.array(SessionTimerSchema).safeParse(body);
    if (!parsed.success) throw new Error('Mitzo returned timers this app can’t read.');
    return parsed.data;
  }, []);
  // Timers broadcast no change event; the visible-only interval keeps it current.
  return useLiveRead(load, { intervalMs: 60_000 });
}

/**
 * What a seat chip and Seat info say about a term chat's check-in. Seat
 * check-ins (`seatCheckIn`, after automatic rotation) and earlier hand-made
 * timers on the chat both count; a seat check-in wins a tie. A blocked or
 * paused timer is reported as such, never as "no check-in", so an expired
 * timer authorization is visible where the operator looks.
 */
export type SeatCheckIn =
  | { state: 'scheduled'; timer: SessionTimer; nextRunAt: number }
  | { state: 'blocked'; timer: SessionTimer }
  | { state: 'paused'; timer: SessionTimer }
  | { state: 'none' }
  /** The timer list hasn't been read (still loading, or the read failed). */
  | { state: 'unknown'; failed: boolean };

export function seatCheckIn(
  read: Pick<LiveRead<SessionTimer[]>, 'value' | 'error'>,
  chatId: string | undefined,
): SeatCheckIn {
  if (!read.value) return { state: 'unknown', failed: !!read.error };
  if (!chatId) return { state: 'none' };
  const own = read.value.filter((timer) => timer.sessionId === chatId);
  const seatFirst = (a: SessionTimer, b: SessionTimer) =>
    Number(!!b.seatCheckIn) - Number(!!a.seatCheckIn);
  const scheduled = own
    .filter((timer) => timer.status === 'active' && timer.nextRunAt !== null)
    .sort((a, b) => seatFirst(a, b) || a.nextRunAt! - b.nextRunAt!)[0];
  if (scheduled) return { state: 'scheduled', timer: scheduled, nextRunAt: scheduled.nextRunAt! };
  const blocked = own.filter((timer) => timer.status === 'blocked').sort(seatFirst)[0];
  if (blocked) return { state: 'blocked', timer: blocked };
  const paused = own.filter((timer) => timer.status === 'paused').sort(seatFirst)[0];
  if (paused) return { state: 'paused', timer: paused };
  return { state: 'none' };
}

/** Short chip copy for a check-in state. */
export function seatCheckInLabel(checkIn: SeatCheckIn, now = Date.now()): string {
  switch (checkIn.state) {
    case 'scheduled':
      return `Check-in ${formatClock(checkIn.nextRunAt, now)}`;
    case 'blocked':
      return 'Check-in blocked';
    case 'paused':
      return 'Check-in paused';
    case 'none':
      return 'No check-in';
    case 'unknown':
      return checkIn.failed ? 'Check-in unknown' : 'Check-in…';
  }
}

/** Seat info sentence for a check-in state. */
export function seatCheckInDetail(checkIn: SeatCheckIn, now = Date.now()): string {
  const kind = (timer: SessionTimer) => (timer.seatCheckIn ? 'seat check-in' : 'term chat timer');
  switch (checkIn.state) {
    case 'scheduled':
      return `Next ${formatClock(checkIn.nextRunAt, now)} · every ${checkIn.timer.intervalMinutes} min (${kind(checkIn.timer)})`;
    case 'blocked':
      return `Blocked: the every-${checkIn.timer.intervalMinutes}-min ${kind(checkIn.timer)} isn’t running.${checkIn.timer.lastError ? ` ${checkIn.timer.lastError}` : ''} Resume it from Needs you.`;
    case 'paused':
      return `Paused: the every-${checkIn.timer.intervalMinutes}-min ${kind(checkIn.timer)} isn’t running until it’s resumed.`;
    case 'none':
      return 'No check-in timer on the term chat.';
    case 'unknown':
      return checkIn.failed ? 'Timers couldn’t be read.' : 'Reading timers…';
  }
}

/** A refused seat request: a readable message plus the server's stable code. */
export class SeatRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly status: number,
  ) {
    super(message);
    this.name = 'SeatRequestError';
  }
}

/**
 * One operator seat mutation. Resolves with the reply body; rejects with a
 * readable message (a `SeatRequestError` when the server answered). Callers
 * keep the request id for an exact retry.
 */
export async function seatMutation<T>(
  path: string,
  body: unknown,
  method: 'POST' | 'PATCH' | 'DELETE' = 'POST',
): Promise<T> {
  let response: Response;
  try {
    response = await apiFetch(`${COS_SEATS_PATH}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new Error('Mitzo couldn’t be reached. The change is unconfirmed; check and retry.', {
      cause: error,
    });
  }
  const reply: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const code =
      reply && typeof reply === 'object' && typeof (reply as { code?: unknown }).code === 'string'
        ? (reply as { code: string }).code
        : null;
    throw new SeatRequestError(seatErrorMessage(reply, response.status), code, response.status);
  }
  return reply as T;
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
