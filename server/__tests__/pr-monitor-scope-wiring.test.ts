import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectionStore } from '../connections-store.js';
import {
  createStartupScopeReconciler,
  installPrWatchScopeRepin,
} from '../pr-monitor-application.js';
import type { PrMonitorScopeReconcile } from '../pr-monitor-controller.js';

/**
 * The wiring around PR Watch's connection re-pin: the startup reconcile that
 * resumes Watches stranded before the re-pin existed, and the listener that
 * re-pins after a repository is added through the real connection store.
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

const result = (
  refused: PrMonitorScopeReconcile['refused'] = [],
  repinned: string[] = [],
): PrMonitorScopeReconcile => ({ repinned, resumed: repinned, refused });
const busy = (connectionId: string, subscriptionId = `sub-${connectionId}`) => ({
  subscriptionId,
  connectionId,
  reason: 'connection_busy',
});

function reconciler(available = true) {
  let now = 1_000;
  const reconcile = vi.fn<(trigger: 'startup', connectionId?: string) => PrMonitorScopeReconcile>(
    () => result(),
  );
  const startup = createStartupScopeReconciler({
    available: () => available,
    reconcile,
    now: () => now,
    windowMs: 60_000,
  });
  return {
    startup,
    reconcile,
    advance: (ms: number) => (now += ms),
    setAvailable: (value: boolean) => (available = value),
  };
}

it('runs one full pass once the connection store is available, then stops', () => {
  const r = reconciler(false);
  r.startup.tick();
  expect(r.reconcile).not.toHaveBeenCalled();
  r.setAvailable(true);
  r.startup.tick();
  expect(r.reconcile).toHaveBeenCalledExactlyOnceWith('startup');
  expect(r.startup.state).toBe('done');
  r.startup.tick();
  expect(r.reconcile).toHaveBeenCalledOnce();
});

it('retries only the connections that were busy, not every pin', () => {
  const r = reconciler();
  r.reconcile.mockReturnValueOnce(
    result([
      busy('conn-a'),
      busy('conn-a', 'sub-a2'),
      { subscriptionId: 'sub-b', connectionId: 'conn-b', reason: 'non_additive_change' },
    ]),
  );
  r.startup.tick();
  expect(r.startup.state).toBe('retrying');
  r.reconcile.mockReturnValueOnce(result([], ['sub-a', 'sub-a2']));
  r.startup.tick();
  // One targeted retry for the busy connection; the refused one is not re-read.
  expect(r.reconcile.mock.calls).toEqual([['startup'], ['startup', 'conn-a']]);
  expect(r.startup.state).toBe('done');
});

it('stops retrying a connection still mid-change after the bounded window', () => {
  const r = reconciler();
  r.reconcile.mockReturnValue(result([busy('conn-a')]));
  r.startup.tick();
  r.advance(30_000);
  r.startup.tick();
  expect(r.startup.state).toBe('retrying');
  r.advance(30_000);
  r.startup.tick();
  expect(r.startup.state).toBe('done');
  const calls = r.reconcile.mock.calls.length;
  r.advance(30_000);
  r.startup.tick();
  expect(r.reconcile).toHaveBeenCalledTimes(calls);
});

it('latches after a failed reconcile instead of retrying every tick', () => {
  const r = reconciler();
  r.reconcile.mockImplementation(() => {
    throw Error('audit read failed');
  });
  expect(() => r.startup.tick()).not.toThrow();
  expect(r.startup.state).toBe('done');
  r.startup.tick();
  expect(r.reconcile).toHaveBeenCalledOnce();
});

it('re-pins through the installed listener when a repository is added in the real store', () => {
  const root = mkdtempSync(join(tmpdir(), 'pr-watch-scope-wiring-'));
  const store = new ConnectionStore(join(root, 'connections.db'));
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const created = store.create({
    ownerId: 'operator',
    templateId: 'github-readonly',
    templateVersion: 1,
    label: 'GitHub',
    endpoint: 'https://api.github.com',
    publicConfig: { allowedRepositories: ['dimakis/mgmt'], allowedBaseBranches: ['main'] },
    gatewayProviderName: 'mitzo-conn-retained',
    desiredAccountIds: ['personal'],
  });
  const connection = store.transition(
    created.id,
    created.revision,
    { status: 'active', gatewayProviderId: 'provider', identity: 'dimakis', verifiedAt: 10 },
    { actor: 'operator', operation: 'provision', outcome: 'success' },
  );
  const controller = {
    reconcileConnectionScope: vi.fn(
      (_trigger: 'scope_extended', _connectionId: string): PrMonitorScopeReconcile => {
        // The scope change is committed before PR Watch re-pins to it.
        expect(store.get(connection.id)!.revision).toBe(connection.revision + 1);
        return result([], ['sub']);
      },
    ),
  };
  cleanups.push(installPrWatchScopeRepin(controller));
  store.extendGithubRepositories(
    connection.id,
    connection.revision,
    ['dimakis/mgmt', 'dimakis/mitzo'],
    'operator',
    'connections',
  );
  expect(controller.reconcileConnectionScope).toHaveBeenCalledExactlyOnceWith(
    'scope_extended',
    connection.id,
  );
  // Uninstalled: a later addition reaches no stale controller.
  cleanups.pop()!();
  store.extendGithubRepositories(
    connection.id,
    connection.revision + 1,
    ['dimakis/mgmt', 'dimakis/mitzo', 'dimakis/centaur'],
    'operator',
  );
  expect(controller.reconcileConnectionScope).toHaveBeenCalledOnce();
});
