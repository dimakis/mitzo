import { useEffect, useSyncExternalStore } from 'react';
import {
  PrMonitorAuthoritySchema,
  PrMonitorInventorySchema,
  PrMonitorOverviewSchema,
  PrMonitorRegistrationReceiptSchema,
  type PrMonitorAuthority,
  type PrMonitorInventory,
  type PrMonitorOverview,
  type PrMonitorProjectionView,
} from '@mitzo/protocol';
import { apiFetch, AUTH_RESTORED_EVENT } from './api-fetch';
import { sessionAccessRoutes } from '@mitzo/client';

/**
 * Shared PR Watch client state. The header badge, Links & access, the right
 * panel and All pull requests read one store, so a reconnect or remount never
 * loses an operation's outcome. Operations persist in sessionStorage: an
 * uncertain change is retried with its original request ID, never a new one.
 */
export type PrWatchOperationState = 'queued' | 'delivered' | 'blocked' | 'failed' | 'uncertain';
export type PrWatchOperationKind = 'register' | 'watch' | 'stop';
export type PrRegistrationInput = {
  connectionId: string;
  connectionRevision: number;
  owner: string;
  name: string;
  pr: number;
  expectedExecutionDigest: string;
};
export type PrWatchOperation = {
  requestId: string;
  kind: PrWatchOperationKind;
  sessionId: string;
  subscriptionId: string | null;
  reference: string;
  body: Record<string, unknown>;
  state: PrWatchOperationState;
  message: string;
  updatedAt: number;
};
export type PrReadError = { kind: 'permission' | 'unavailable' | 'invalid'; message: string };
export type PrInventoryState = {
  data: PrMonitorInventory | null;
  error: PrReadError | null;
  loading: boolean;
  observedAt: number | null;
};
export type PrOverviewState = {
  data: PrMonitorOverview | null;
  error: PrReadError | null;
  loading: boolean;
};
type Snapshot = {
  inventories: Record<string, PrInventoryState>;
  overview: PrOverviewState;
  operations: PrWatchOperation[];
};

const STORAGE_KEY = 'mitzo.prWatch.operations.v1';
const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 25_000;
const DELIVERED_RETENTION_MS = 120_000;
const BACKGROUND_REFRESH_MIN_MS = 15_000;
let overviewObservedAt: number | null = null;

function loadOperations(): PrWatchOperation[] {
  try {
    const raw = globalThis.sessionStorage?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    // A reload interrupts an in-flight request; its outcome is unknown, not lost.
    return (parsed as PrWatchOperation[]).map((op) =>
      op.state === 'queued'
        ? { ...op, state: 'uncertain', message: 'Interrupted before a reply. Checking status.' }
        : op,
    );
  } catch (cause) {
    console.warn('PR Watch operations could not be restored', {
      code: 'pr_watch_operations_restore_failed',
      stage: 'restore',
      cause: cause instanceof Error ? cause.name : 'UnknownError',
    });
    return [];
  }
}

let snapshot: Snapshot = {
  inventories: {},
  overview: { data: null, error: null, loading: false },
  operations: loadOperations(),
};
const listeners = new Set<() => void>();
function commit(next: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...next };
  if (next.operations) {
    try {
      globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(snapshot.operations));
    } catch (cause) {
      console.warn('PR Watch operations could not be saved', {
        code: 'pr_watch_operations_persist_failed',
        stage: 'persist',
        cause: cause instanceof Error ? cause.name : 'UnknownError',
      });
    }
  }
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function usePrWatchSnapshot(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot);
}
/** Test seam: reset module state between isolated tests. */
export function resetPrWatchStore(operations: PrWatchOperation[] = []) {
  overviewObservedAt = null;
  snapshot = {
    inventories: {},
    overview: { data: null, error: null, loading: false },
    operations,
  };
  for (const listener of listeners) listener();
}

function readFailure(status: number): PrReadError {
  return status === 401 || status === 403
    ? { kind: 'permission', message: 'PR status access is unavailable. Sign in and refresh.' }
    : status === 503
      ? { kind: 'unavailable', message: 'PR Watch is not installed on this server.' }
      : { kind: 'unavailable', message: 'PR status could not be checked. Showing earlier status.' };
}
async function timedFetch(path: string, init: RequestInit, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await apiFetch(path, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const reads = new Map<string, Promise<void>>();
export function refreshSessionPrWatch(sessionId: string): Promise<void> {
  const existing = reads.get(sessionId);
  if (existing) return existing;
  const previous = snapshot.inventories[sessionId];
  commit({
    inventories: {
      ...snapshot.inventories,
      [sessionId]: {
        data: previous?.data ?? null,
        error: previous?.error ?? null,
        observedAt: previous?.observedAt ?? null,
        loading: true,
      },
    },
  });
  const run = (async () => {
    let next: PrInventoryState;
    try {
      const response = await timedFetch(
        sessionAccessRoutes.prMonitor(sessionId),
        {},
        READ_TIMEOUT_MS,
      );
      if (!response.ok) throw readFailure(response.status);
      const parsed = PrMonitorInventorySchema.safeParse(await response.json());
      if (
        !parsed.success ||
        parsed.data.subscriptions.some((p) => p.subscription.conversationId !== sessionId)
      )
        throw {
          kind: 'invalid',
          message: 'PR status could not be verified. Refresh to try again.',
        } satisfies PrReadError;
      const data = parsed.data as PrMonitorInventory;
      next = { data, error: null, loading: false, observedAt: Date.now() };
      reconcile(sessionId, data.subscriptions);
    } catch (cause) {
      const error: PrReadError =
        cause && typeof cause === 'object' && 'kind' in cause
          ? (cause as PrReadError)
          : {
              kind: 'unavailable',
              message: 'PR status could not be checked. Showing earlier status.',
            };
      console.warn('PR status could not be read', {
        code: 'pr_watch_read_failed',
        stage: 'read',
        sessionId,
        kind: error.kind,
      });
      const current = snapshot.inventories[sessionId];
      next = {
        data: current?.data ?? null,
        error,
        loading: false,
        observedAt: current?.observedAt ?? null,
      };
    }
    commit({ inventories: { ...snapshot.inventories, [sessionId]: next } });
  })().finally(() => reads.delete(sessionId));
  reads.set(sessionId, run);
  return run;
}

let overviewRead: Promise<void> | null = null;
export function refreshPrWatchOverview(): Promise<void> {
  if (overviewRead) return overviewRead;
  commit({ overview: { ...snapshot.overview, loading: true } });
  overviewRead = (async () => {
    try {
      const response = await timedFetch('/api/pr-monitor', {}, READ_TIMEOUT_MS);
      if (!response.ok) throw readFailure(response.status);
      const parsed = PrMonitorOverviewSchema.safeParse(await response.json());
      if (
        !parsed.success ||
        parsed.data.items.some((i) => i.projection.subscription.conversationId !== i.conversationId)
      )
        throw {
          kind: 'invalid',
          message: 'Pull requests could not be verified. Refresh to try again.',
        } satisfies PrReadError;
      const data = parsed.data as PrMonitorOverview;
      overviewObservedAt = Date.now();
      commit({ overview: { data, error: null, loading: false } });
      const bySession = new Map<string, PrMonitorProjectionView[]>();
      for (const item of data.items)
        bySession.set(item.conversationId, [
          ...(bySession.get(item.conversationId) ?? []),
          item.projection,
        ]);
      for (const [sessionId, projections] of bySession) reconcile(sessionId, projections);
    } catch (cause) {
      const error: PrReadError =
        cause && typeof cause === 'object' && 'kind' in cause
          ? (cause as PrReadError)
          : { kind: 'unavailable', message: 'Pull requests could not be loaded.' };
      console.warn('PR overview could not be read', {
        code: 'pr_watch_overview_failed',
        stage: 'read',
        kind: error.kind,
      });
      commit({ overview: { data: snapshot.overview.data, error, loading: false } });
    }
  })().finally(() => {
    overviewRead = null;
  });
  return overviewRead;
}

/** Settle uncertain operations from observed server state; never resend. */
function reconcile(sessionId: string, projections: PrMonitorProjectionView[]) {
  const now = Date.now();
  let changed = false;
  const operations = snapshot.operations
    .filter((op) => op.state !== 'delivered' || now - op.updatedAt < DELIVERED_RETENTION_MS)
    .map((op) => {
      if (op.sessionId !== sessionId || (op.state !== 'uncertain' && op.state !== 'queued'))
        return op;
      if (op.kind === 'register') {
        const match = projections.find(
          (p) =>
            p.subscription.github.owner.toLowerCase() === String(op.body.owner).toLowerCase() &&
            p.subscription.github.name.toLowerCase() === String(op.body.name).toLowerCase() &&
            p.subscription.github.pr === op.body.pr,
        );
        if (!match) return op;
        changed = true;
        return {
          ...op,
          subscriptionId: match.subscription.id,
          state: 'delivered' as const,
          message: 'Watching. PR Watch reads GitHub only.',
          updatedAt: now,
        };
      }
      const p = projections.find((x) => x.subscription.id === op.subscriptionId);
      if (!p) return op;
      // The server still holds this exact Stop request: its outcome is pending.
      if (p.revocationPending?.requestId === op.requestId) return op;
      const priorRevision = Number(op.body.expectedAuthorityRevision ?? 0);
      const authorityMoved = (p.subscription.watch?.revision ?? 0) > priorRevision;
      const confirmed =
        authorityMoved &&
        (op.kind === 'watch'
          ? p.subscription.lifecycle === 'watching'
          : p.subscription.lifecycle !== 'watching' && !p.revocationPending);
      if (confirmed) {
        changed = true;
        return {
          ...op,
          state: 'delivered' as const,
          message:
            op.kind === 'watch' ? 'Watching. Status checks are read-only.' : 'Watch stopped.',
          updatedAt: now,
        };
      }
      // Revision fences mean a request for an older subscription revision can
      // no longer apply; retrying it would fail the same way. Release it.
      if (p.subscription.revision > Number(op.body.expectedRevision ?? 0)) {
        changed = true;
        return {
          ...op,
          state: 'failed' as const,
          message:
            'Superseded: this PR changed before the request was confirmed. Check its current state.',
          updatedAt: now,
        };
      }
      return op;
    });
  if (changed || operations.length !== snapshot.operations.length) commit({ operations });
}

function upsert(op: PrWatchOperation) {
  commit({
    operations: [...snapshot.operations.filter((o) => o.requestId !== op.requestId), op],
  });
}
export function dismissPrWatchOperation(requestId: string) {
  commit({ operations: snapshot.operations.filter((o) => o.requestId !== requestId) });
}

type Outcome = { state: PrWatchOperationState; message: string; result?: unknown };
/** v008: reading PR status is standing read-only access under the GitHub
 * connection. Start, resume and Stop use the ordinary session only; there is
 * no passphrase, duration or per-Watch review. */
async function send(op: PrWatchOperation): Promise<Outcome> {
  // The server refuses (400) an operation that was saved without its subscription id.
  const path =
    op.kind === 'register'
      ? sessionAccessRoutes.prMonitor(op.sessionId)
      : sessionAccessRoutes.prWatch(op.sessionId, String(op.subscriptionId), {
          revoke: op.kind !== 'watch',
        });
  let response: Response;
  try {
    response = await timedFetch(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mitzo-Access-Intent': 'manage-grants' },
        body: JSON.stringify(op.body),
      },
      WRITE_TIMEOUT_MS,
    );
  } catch {
    return {
      state: 'uncertain',
      message: 'No reply from the server. The change may have applied. Checking status.',
    };
  }
  if (response.status === 401 || response.status === 403)
    return {
      state: 'blocked',
      message: 'Permission is required. Sign in again; nothing was confirmed.',
    };
  if (response.status === 503)
    return { state: 'blocked', message: 'PR Watch is not installed on this server.' };
  if (response.status === 400)
    return { state: 'failed', message: 'The request was rejected as invalid. Nothing changed.' };
  if (response.status === 429)
    return { state: 'failed', message: 'Too many changes. Wait a minute, then retry.' };
  if (response.status === 409) {
    const body = await response
      .json()
      .then((value: unknown) => (value && typeof value === 'object' ? value : {}))
      .catch(() => ({}));
    const { code, error, cause } = body as { code?: unknown; error?: unknown; cause?: unknown };
    // A named refusal says what blocked it (for example a Stop still
    // finishing or a changed connection) instead of a generic "not applied".
    const named =
      ((code === 'watch_scope_changed' && typeof cause === 'string' && cause !== 'unclassified') ||
        code === 'live_access_unavailable') &&
      typeof error === 'string' &&
      error.length > 0 &&
      error.length <= 300
        ? error
        : null;
    if (named)
      return {
        state: 'failed',
        message: `Not applied: ${named.replace(/^\w/, (c) => c.toLowerCase())}`,
      };
    // Only these codes mean "retry the same request"; every other 409 (for
    // example a stale revision) can never succeed by resending the same body.
    return code === 'pr_registration_unavailable' || code === 'watch_revoke_unconfirmed'
      ? {
          state: 'uncertain',
          message: 'The change was not confirmed. Checking status; you can retry the same request.',
        }
      : {
          state: 'failed',
          message:
            'Not applied: the PR, its GitHub connection or this chat changed. Status is refreshing; tap again if needed.',
        };
  }
  if (!response.ok)
    return {
      state: 'uncertain',
      message: 'The server did not confirm the change. Checking status.',
    };
  const result: unknown = await response.json().catch(() => null);
  if (op.kind === 'register') {
    const receipt = PrMonitorRegistrationReceiptSchema.safeParse(result);
    if (!receipt.success || receipt.data.projection.subscription.conversationId !== op.sessionId)
      return { state: 'uncertain', message: 'The registration receipt could not be verified.' };
    return {
      state: 'delivered',
      message: 'Watching. PR Watch reads GitHub only.',
      result: receipt.data,
    };
  }
  const authority = PrMonitorAuthoritySchema.safeParse(result);
  if (
    !authority.success ||
    authority.data.kind !== 'pr-watch' ||
    authority.data.subscriptionId !== op.subscriptionId ||
    authority.data.conversationId !== op.sessionId ||
    (op.kind === 'stop') !== (authority.data.revokedAt !== null)
  )
    return { state: 'uncertain', message: 'The Watch receipt could not be verified.' };
  return {
    state: 'delivered',
    message: op.kind === 'watch' ? 'Watching. Status checks are read-only.' : 'Watch stopped.',
    result: authority.data satisfies PrMonitorAuthority,
  };
}

/** crypto.randomUUID exists only in secure contexts (HTTPS or localhost);
 * plain-HTTP LAN and offline fixture origins still have getRandomValues. */
export function newRequestId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function execute(op: PrWatchOperation): Promise<Outcome> {
  upsert({ ...op, state: 'queued', message: 'Sending…', updatedAt: Date.now() });
  let outcome: Outcome;
  try {
    outcome = await send(op);
  } catch (cause) {
    // Never leave a change silently stuck in "Sending…": anything thrown before
    // or while sending is reported, and the request is not known to have run.
    console.error('PR Watch change failed unexpectedly', {
      code: `pr_watch_${op.kind}_exception`,
      stage: op.kind,
      sessionId: op.sessionId,
      subscriptionId: op.subscriptionId,
      requestId: op.requestId,
      cause: cause instanceof Error ? cause.name : 'UnknownError',
    });
    outcome = {
      state: 'uncertain',
      message: 'The change could not be confirmed because of an unexpected error. Checking status.',
    };
  }
  if (outcome.state !== 'delivered')
    console.warn('PR Watch change was not confirmed', {
      code: `pr_watch_${op.kind}_${outcome.state}`,
      stage: op.kind,
      sessionId: op.sessionId,
      subscriptionId: op.subscriptionId,
      requestId: op.requestId,
    });
  const registered = (outcome.result as { projection?: PrMonitorProjectionView } | undefined)
    ?.projection?.subscription.id;
  upsert({
    ...op,
    subscriptionId: op.subscriptionId ?? registered ?? null,
    state: outcome.state,
    message: outcome.message,
    updatedAt: Date.now(),
  });
  // Both read models must reflect the change, or the next tap on the PR page
  // or right panel would send a stale revision. A read already in flight
  // started before the change, so wait for it and read again.
  const sessionRead = reads.get(op.sessionId) ?? Promise.resolve();
  void sessionRead.then(() => refreshSessionPrWatch(op.sessionId));
  if (snapshot.overview.data || overviewRead)
    void (overviewRead ?? Promise.resolve()).then(() => refreshPrWatchOverview());
  return outcome;
}

const reference = (p: PrMonitorProjectionView) =>
  `${p.subscription.github.owner}/${p.subscription.github.name}#${p.subscription.github.pr}`;

function authorityChange(p: PrMonitorProjectionView, kind: 'watch' | 'stop') {
  const requestId = newRequestId();
  return execute({
    requestId,
    kind,
    sessionId: p.subscription.conversationId,
    subscriptionId: p.subscription.id,
    reference: reference(p),
    // Exact-revision fences only; the server owns scope and lifetime.
    body: {
      requestId,
      expectedRevision: p.subscription.revision,
      expectedAuthorityRevision: p.subscription.watch?.revision ?? 0,
    },
    state: 'queued',
    message: '',
    updatedAt: Date.now(),
  }).then(() => undefined);
}
/** Resume read-only Watch in one tap. */
export const startWatch = (p: PrMonitorProjectionView) => authorityChange(p, 'watch');
/** Stop Watch. The PR, its owner and the merge gate are unaffected. */
export const stopWatch = (p: PrMonitorProjectionView) => authorityChange(p, 'stop');
/** Add a PR; the server starts read-only Watch with the registration. */
export async function watchNewPr(sessionId: string, input: PrRegistrationInput) {
  const requestId = newRequestId();
  await execute({
    requestId,
    kind: 'register',
    sessionId,
    subscriptionId: null,
    reference: `${input.owner}/${input.name}#${input.pr}`,
    body: { requestId, ...input },
    state: 'queued',
    message: '',
    updatedAt: Date.now(),
  });
}
/** Retry an uncertain or failed change with its original request ID and body. */
export function retryPrWatchOperation(op: PrWatchOperation) {
  return execute(op).then(() => undefined);
}

/** Keep a session's (or the overview's) status fresh while something renders it. */
export function usePrWatchRefresh(
  target: { sessionId?: string; overview?: boolean },
  connected = true,
) {
  const { sessionId, overview } = target;
  useEffect(() => {
    if (!connected || (!sessionId && !overview)) return;
    // Several surfaces (badge, section, summary) share one read: skip a
    // background refresh while the last successful read is still fresh.
    // Explicit "Refresh PR status" and post-change reads bypass this.
    const refresh = (force = false) => {
      if (document.visibilityState === 'hidden') return;
      const fresh = (at: number | null | undefined) =>
        !force && at != null && Date.now() - at < BACKGROUND_REFRESH_MIN_MS;
      if (sessionId && !fresh(snapshot.inventories[sessionId]?.observedAt))
        void refreshSessionPrWatch(sessionId);
      if (overview && !fresh(overviewObservedAt)) void refreshPrWatchOverview();
    };
    // Mount (including `connected` returning true) reuses a read under 15 s
    // old; network/auth restoration always reads through.
    refresh();
    const background = () => refresh();
    const reconnect = () => refresh(true);
    const timer = setInterval(background, 60_000);
    window.addEventListener('online', reconnect);
    window.addEventListener(AUTH_RESTORED_EVENT, reconnect);
    document.addEventListener('visibilitychange', background);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', reconnect);
      window.removeEventListener(AUTH_RESTORED_EVENT, reconnect);
      document.removeEventListener('visibilitychange', background);
    };
  }, [sessionId, overview, connected]);
}

/** Parse a PR number, optionally prefixed with a hash sign (single allowed
 * repository only), or a canonical GitHub PR URL. */
export function parsePrReference(
  value: string,
  allowedRepositories: string[],
): { owner: string; name: string; pr: number } | { error: string } {
  const text = value.trim();
  const short = /^#?([1-9][0-9]{0,8})$/.exec(text);
  if (short) {
    if (allowedRepositories.length !== 1)
      return { error: 'Use the full GitHub URL when the connection allows several repositories.' };
    const [owner, name] = allowedRepositories[0].split('/');
    return { owner, name, pr: Number(short[1]) };
  }
  const url =
    /^https:\/\/github\.com\/([\w.-]{1,100})\/([\w.-]{1,100})\/pull\/([1-9][0-9]{0,8})\/?$/.exec(
      text,
    );
  if (!url)
    return { error: 'Enter a PR number or https://github.com/owner/repository/pull/number.' };
  const repository = `${url[1]}/${url[2]}`.toLowerCase();
  if (!allowedRepositories.some((r) => r.toLowerCase() === repository))
    return { error: `${url[1]}/${url[2]} is not allowed by the selected GitHub connection.` };
  return { owner: url[1], name: url[2], pr: Number(url[3]) };
}
