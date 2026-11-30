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
import { reauthorize } from './connections-api';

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
  needsPassphrase: boolean;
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
export const PR_WATCH_DURATION_MINUTES = 480;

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
  snapshot = {
    inventories: {},
    overview: { data: null, error: null, loading: false },
    operations,
  };
  for (const listener of listeners) listener();
}

const base = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/access-grants`;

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
      const response = await timedFetch(`${base(sessionId)}/pr-monitor`, {}, READ_TIMEOUT_MS);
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
          message: 'Pull request added. Turn on Watch to read its status.',
          updatedAt: now,
        };
      }
      const p = projections.find((x) => x.subscription.id === op.subscriptionId);
      const priorRevision = Number(op.body.expectedAuthorityRevision ?? 0);
      if (!p?.subscription.watch || p.subscription.watch.revision <= priorRevision) return op;
      const confirmed =
        op.kind === 'watch'
          ? p.subscription.lifecycle === 'watching'
          : p.subscription.lifecycle !== 'watching' && !p.revocationPending;
      if (!confirmed) return op;
      changed = true;
      return {
        ...op,
        state: 'delivered' as const,
        message: op.kind === 'watch' ? 'Watching. Status checks are read-only.' : 'Watch stopped.',
        updatedAt: now,
      };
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
async function send(op: PrWatchOperation, passphrase: string | undefined): Promise<Outcome> {
  let csrf: string | undefined;
  if (op.needsPassphrase) {
    if (!passphrase)
      return { state: 'blocked', message: 'Enter your passphrase to confirm this change.' };
    try {
      csrf = (await reauthorize(passphrase)).csrf;
    } catch {
      return {
        state: 'blocked',
        message: 'Passphrase was not accepted. Nothing was changed.',
      };
    }
  }
  const path =
    op.kind === 'register'
      ? '/pr-monitor'
      : op.kind === 'watch'
        ? `/pr-watch/${op.subscriptionId}`
        : `/pr-watch/${op.subscriptionId}/revoke`;
  let response: Response;
  try {
    response = await timedFetch(
      `${base(op.sessionId)}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mitzo-Access-Intent': 'manage-grants' },
        body: JSON.stringify(csrf ? { ...op.body, csrf } : op.body),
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
    const code = await response
      .json()
      .then((body: { code?: string }) => body.code)
      .catch(() => undefined);
    return code === 'watch_scope_changed'
      ? {
          state: 'blocked',
          message: 'The PR, connection or chat changed. Refresh and review Watch again.',
        }
      : {
          state: 'uncertain',
          message: 'The change was not confirmed. Retry the same request after refreshing.',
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
    return { state: 'delivered', message: 'Pull request added.', result: receipt.data };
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

async function execute(op: PrWatchOperation, passphrase?: string): Promise<Outcome> {
  upsert({ ...op, state: 'queued', message: 'Sending…', updatedAt: Date.now() });
  const outcome = await send(op, passphrase);
  if (outcome.state !== 'delivered')
    console.warn('PR Watch change was not confirmed', {
      code: `pr_watch_${op.kind}_${outcome.state}`,
      stage: op.kind,
      sessionId: op.sessionId,
      subscriptionId: op.subscriptionId,
      requestId: op.requestId,
    });
  upsert({ ...op, state: outcome.state, message: outcome.message, updatedAt: Date.now() });
  void refreshSessionPrWatch(op.sessionId);
  return outcome;
}

function watchBody(p: PrMonitorProjectionView, scope: PrMonitorAuthority['scope']) {
  return {
    requestId: crypto.randomUUID(),
    expectedRevision: p.subscription.revision,
    expectedAuthorityRevision: p.subscription.watch?.revision ?? 0,
    durationMinutes: PR_WATCH_DURATION_MINUTES,
    reviewedScope: scope,
  };
}
/** Scope reviewed for Watch, derived only from the server's retained subscription. */
export function reviewedWatchScope(p: PrMonitorProjectionView): PrMonitorAuthority['scope'] | null {
  const g = p.subscription.github;
  if (!g.principalId) return null;
  return {
    connectionId: g.connectionId,
    connectionRevision: g.identityRevision,
    githubPrincipalId: g.principalId,
    repositoryId: g.repositoryId,
    prNodeId: g.prNodeId,
  };
}
const reference = (p: PrMonitorProjectionView) =>
  `${p.subscription.github.owner}/${p.subscription.github.name}#${p.subscription.github.pr}`;

export function startWatch(p: PrMonitorProjectionView, passphrase: string) {
  const scope = reviewedWatchScope(p);
  const body = scope ? watchBody(p, scope) : null;
  const op: PrWatchOperation = {
    requestId: body?.requestId ?? crypto.randomUUID(),
    kind: 'watch',
    sessionId: p.subscription.conversationId,
    subscriptionId: p.subscription.id,
    reference: reference(p),
    body: body ?? {},
    state: 'queued',
    message: '',
    needsPassphrase: true,
    updatedAt: Date.now(),
  };
  if (!body) {
    upsert({
      ...op,
      state: 'blocked',
      message: 'The GitHub identity for this PR is not verified. Re-add the PR to review Watch.',
    });
    return Promise.resolve();
  }
  return execute(op, passphrase).then(() => undefined);
}
export function stopWatch(p: PrMonitorProjectionView) {
  const requestId = crypto.randomUUID();
  return execute({
    requestId,
    kind: 'stop',
    sessionId: p.subscription.conversationId,
    subscriptionId: p.subscription.id,
    reference: reference(p),
    body: {
      requestId,
      expectedRevision: p.subscription.revision,
      expectedAuthorityRevision: p.subscription.watch?.revision ?? 0,
    },
    state: 'queued',
    message: '',
    needsPassphrase: false,
    updatedAt: Date.now(),
  }).then(() => undefined);
}
/** Add a PR (registered paused) and, after its receipt, review Watch with the same proof. */
export async function watchNewPr(
  sessionId: string,
  input: PrRegistrationInput,
  passphrase: string,
) {
  const requestId = crypto.randomUUID();
  const op: PrWatchOperation = {
    requestId,
    kind: 'register',
    sessionId,
    subscriptionId: null,
    reference: `${input.owner}/${input.name}#${input.pr}`,
    body: { requestId, ...input },
    state: 'queued',
    message: '',
    needsPassphrase: true,
    updatedAt: Date.now(),
  };
  const outcome = await execute(op, passphrase);
  if (outcome.state !== 'delivered' || !outcome.result) return;
  const receipt = outcome.result as {
    projection: PrMonitorProjectionView;
    reviewedScope: PrMonitorAuthority['scope'];
  };
  upsert({
    ...op,
    subscriptionId: receipt.projection.subscription.id,
    state: 'delivered',
    message: 'Pull request added.',
    updatedAt: Date.now(),
  });
  const body = watchBody(receipt.projection, receipt.reviewedScope);
  await execute(
    {
      requestId: body.requestId,
      kind: 'watch',
      sessionId,
      subscriptionId: receipt.projection.subscription.id,
      reference: op.reference,
      body,
      state: 'queued',
      message: '',
      needsPassphrase: true,
      updatedAt: Date.now(),
    },
    passphrase,
  );
}
/** Retry an uncertain or failed change with its original request ID and body. */
export function retryPrWatchOperation(op: PrWatchOperation, passphrase?: string) {
  return execute(op, passphrase).then(() => undefined);
}

/** Keep a session's (or the overview's) status fresh while something renders it. */
export function usePrWatchRefresh(
  target: { sessionId?: string; overview?: boolean },
  connected = true,
) {
  const { sessionId, overview } = target;
  useEffect(() => {
    if (!connected || (!sessionId && !overview)) return;
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      if (sessionId) void refreshSessionPrWatch(sessionId);
      if (overview) void refreshPrWatchOverview();
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener('online', refresh);
    window.addEventListener(AUTH_RESTORED_EVENT, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', refresh);
      window.removeEventListener(AUTH_RESTORED_EVENT, refresh);
      document.removeEventListener('visibilitychange', refresh);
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
