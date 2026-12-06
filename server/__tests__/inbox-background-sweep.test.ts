import './fixtures/offline-user-home.js';
import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const diagnostics = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: diagnostics.warn, error: vi.fn(), debug: vi.fn() }),
}));

import { login, authMiddleware } from '../auth.js';
import { NotificationStore } from '../notification-store.js';
import { NotificationCenter } from '../notification-center.js';
import { UnifiedInbox } from '../unified-inbox.js';
import { unifiedInboxRouter } from '../unified-inbox-routes.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close());
  diagnostics.warn.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function center() {
  const store = new NotificationStore(':memory:');
  const changed = vi.fn();
  const owner = new NotificationCenter(store, {
    push: vi.fn(async () => ({ status: 'unavailable' as const, acceptedDevices: [] })),
    changed,
    configured: () => false,
    devices: () => 0,
    sessionTitle: () => undefined,
  });
  cleanup.push(() => store.close());
  cleanup.push(() => owner.close());
  return { store, owner, changed };
}

it('prewarms at startup, refreshes every 30 s, rescans fully every 20th tick and stops on close', async () => {
  vi.useFakeTimers();
  const { owner, changed } = center();
  const reconcile = vi.fn(async () => true);
  const refresh = vi.fn(async () => false);
  owner.setAsyncInboxReconciler(reconcile, refresh);
  owner.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(18 * 30_000);
  expect(refresh).toHaveBeenCalledTimes(19);
  expect(reconcile).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(19);
  owner.close();
  await vi.advanceTimersByTimeAsync(10 * 30_000);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(19);
});

it('prewarms a reconciler registered after startup', async () => {
  vi.useFakeTimers();
  const { owner } = center();
  owner.start();
  const reconcile = vi.fn(async () => false);
  owner.setAsyncInboxReconciler(
    reconcile,
    vi.fn(async () => false),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcile).toHaveBeenCalledTimes(1);
});

it('reports a failed background sweep without the filesystem message', async () => {
  vi.useFakeTimers();
  const { owner } = center();
  const failure = Object.assign(new Error("EACCES: permission denied, stat '/private/x.md'"), {
    code: 'EACCES',
  });
  owner.setAsyncInboxReconciler(
    vi.fn(async () => Promise.reject(failure)),
    vi.fn(async () => false),
  );
  owner.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(diagnostics.warn).toHaveBeenCalledWith('Inbox background reconciliation failed', {
    stage: 'inbox_background_reconcile',
    code: 'inbox_background_reconcile_failed',
    full: true,
    errorName: 'Error',
    errorCode: 'EACCES',
  });
  expect(JSON.stringify(diagnostics.warn.mock.calls)).not.toContain('/private/x.md');
});

it('answers 503 and reports a failed read refresh with its stage and code', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-refresh-failure-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { owner } = center();
  const app = express();
  app.use(authMiddleware);
  app.use(
    '/api/inbox',
    unifiedInboxRouter(owner, () => root),
  );
  const token = await login(process.env.AUTH_PASSPHRASE!);
  vi.spyOn(UnifiedInbox.prototype, 'refresh').mockRejectedValue(
    Object.assign(new Error(`EIO: i/o error, scandir '${root}'`), { code: 'EIO' }),
  );
  const response = await request(app)
    .get('/api/inbox/feed?view=needs')
    .set('Authorization', 'Bearer ' + token);
  expect(response.status).toBe(503);
  expect(response.body).toEqual({ error: 'Inbox temporarily unavailable' });
  expect(diagnostics.warn).toHaveBeenCalledWith('Inbox refresh failed', {
    stage: 'inbox_refresh',
    code: 'inbox_refresh_failed',
    route: '/api/inbox/feed',
    method: 'GET',
    errorName: 'Error',
    errorCode: 'EIO',
  });
  expect(JSON.stringify(diagnostics.warn.mock.calls)).not.toContain(root);
});

it('serves unchanged sources while a background full sweep is in flight', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-sweep-overlap-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'one.md'), '---\naction: review\n---\n# One');
  const { store } = center();
  const inbox = new UnifiedInbox(store, () => root);
  await inbox.reconcileAsync();
  // Hold the next full sweep's ledger commit open.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const scan = (inbox as unknown as { scanner: { scan: (dir: string) => Promise<unknown> } })
    .scanner;
  const originalScan = scan.scan.bind(scan);
  scan.scan = async (dir: string) => {
    await gate;
    return originalScan(dir);
  };
  const sweep = inbox.reconcileAsync();
  let refreshed = false;
  const read = inbox.refresh().then(() => (refreshed = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(refreshed).toBe(true);
  // A changed source still waits for current reconciliation.
  writeFileSync(join(root, 'two.md'), '---\naction: review\n---\n# Two');
  let current = false;
  const changedRead = inbox.refresh().then(() => (current = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(current).toBe(false);
  release();
  await Promise.all([sweep, read, changedRead]);
  expect(store.get('inbox:two.md')?.inbox?.needsAttention).toBe(true);
});

it('runs an owed full pass after an in-flight partial reconciliation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-owed-full-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'one.md'), '# One');
  const { store } = center();
  const inbox = new UnifiedInbox(store, () => root);
  await inbox.reconcileAsync();
  const scanned: string[] = [];
  const scanner = (inbox as unknown as { scanner: { scan: (dir: string) => Promise<unknown> } })
    .scanner;
  const originalScan = scanner.scan.bind(scanner);
  scanner.scan = async (dir: string) => {
    scanned.push(dir);
    return originalScan(dir);
  };
  const partial = inbox.reconcileAsync(false);
  const full = inbox.reconcileAsync(true);
  await Promise.all([partial, full]);
  // Partial: active only (archive snapshot reused); then the owed full pass.
  expect(scanned).toEqual([root, root, join(root, 'archive')]);
});
