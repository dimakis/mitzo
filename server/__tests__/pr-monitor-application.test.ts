import { expect, it, vi } from 'vitest';
import { readPrMonitorExecution } from '../pr-monitor-application.js';
const binding = {
  version: 2,
  account: { accountId: 'a', provider: 'openai-codex', profileRevision: '1' },
  harness: { implementation: 'codex' },
  execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
} as const;
function fixture() {
  const meta = {
    sessionId: 'chat',
    cwd: '/task',
    mode: 'agent',
    repositoryWorkspaceId: 'w',
    accountBinding: { ...binding.account, accountLabel: 'Personal', model: 'm' },
  };
  const admission = {
    binding,
    selection: {
      permission: { mode: 'agent' },
      agent: { profileId: 'default', revision: 1 },
      model: 'm',
    },
    workspace: { workspaceId: 'w', cwd: '/task' },
    state: 'consumed',
  };
  const store = {
    getSession: () => meta,
    getSessionRuntimeBinding: () => binding,
    getLatestOrdinaryCommandAdmission: () => admission,
    removals: { assertAdmissible: vi.fn() },
  };
  const registry = {
    findBySessionId: () => undefined,
    isUserClose: () => false,
    isClosingOut: () => false,
  };
  const accounts = { resume: vi.fn((b) => b) };
  return {
    meta,
    admission,
    store,
    registry,
    accounts,
    read: () =>
      readPrMonitorExecution(store as never, registry as never, accounts as never, 'chat'),
  };
}
it('uses retained ordinary admission without needing an attached browser or starting a runtime', () => {
  const f = fixture();
  expect(f.read()).toMatchObject({ binding, workspaceId: 'w' });
  expect(f.accounts.resume).toHaveBeenCalledWith(f.meta.accountBinding);
  expect(f.store.removals.assertAdmissible).toHaveBeenCalledWith('chat');
});
it.each(['reserved', 'uncertain'] as const)(
  'reports a turn in flight (%s admission) as transient, not unavailable',
  (state) => {
    const f = fixture();
    f.admission.state = state;
    expect(() => f.read()).toThrow('conversation_busy');
  },
);
it.each(['workspace', 'mode', 'account', 'stopped', 'removed'] as const)(
  'rejects a changed %s owner before a background read',
  (reason) => {
    const f = fixture();
    if (reason === 'workspace') f.meta.cwd = '/other';
    if (reason === 'mode') f.meta.mode = 'ask';
    if (reason === 'account')
      f.accounts.resume.mockImplementation(() => {
        throw Error('account gone');
      });
    if (reason === 'stopped') Object.assign(f.meta, { closedBy: 'user' });
    if (reason === 'removed')
      f.store.removals.assertAdmissible.mockImplementation(() => {
        throw Error('removal pending');
      });
    expect(() => f.read()).toThrow('conversation_unavailable');
  },
);

it('binds agent-publish auto-Watch to the chat owner login, live runtime owner first', async () => {
  const { createApplicationPrMonitor } = await import('../pr-monitor-application.js');
  const { EventStore } = await import('../../packages/protocol/src/event-store.js');
  const eventStore = new EventStore(':memory:');
  let session: {
    ordinaryRuntimeOwner?: { authSessionId: string };
    ownedLocalAuthSessionId?: string;
  } = {};
  const operatorSession = vi.fn((id: string) =>
    id === 'unknown' ? undefined : { id, expiresAt: Date.now() + 60000 },
  );
  const monitor = createApplicationPrMonitor({
    eventStore,
    registry: { findBySessionId: () => ({ session }) } as never,
    accounts: () => ({ resume: (b) => b }),
    // No connection runtime: once a login resolves, auto-start stops at the
    // connection lookup without any GitHub read.
    connections: () => null,
    auth: {
      hasPersistentRevocationAuthority: () => true,
      isLoginCurrent: () => true,
      isInteractive: () => true,
    },
    read: vi.fn(),
    eligibleAuthors: ['owner'],
    operatorSession,
  });
  const publish = () =>
    monitor.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 });
  try {
    await expect(publish()).rejects.toThrow('owner_login_unavailable');
    expect(operatorSession).not.toHaveBeenCalled();
    session = { ordinaryRuntimeOwner: { authSessionId: 'live' }, ownedLocalAuthSessionId: 'local' };
    await expect(publish()).rejects.not.toThrow('owner_login_unavailable');
    expect(operatorSession).toHaveBeenLastCalledWith('live');
    session = { ownedLocalAuthSessionId: 'local' };
    await expect(publish()).rejects.not.toThrow('owner_login_unavailable');
    expect(operatorSession).toHaveBeenLastCalledWith('local');
    session = { ownedLocalAuthSessionId: 'unknown' };
    await expect(publish()).rejects.toThrow('owner_login_unavailable');
  } finally {
    await monitor.close();
    eventStore.close();
  }
});

it('renews lapsed and parked Watches on every passive tick, and a failed pass never stops observation', async () => {
  const { createApplicationPrMonitor } = await import('../pr-monitor-application.js');
  const { EventStore } = await import('../../packages/protocol/src/event-store.js');
  const eventStore = new EventStore(':memory:');
  const monitor = createApplicationPrMonitor({
    eventStore,
    registry: { findBySessionId: () => undefined } as never,
    accounts: () => ({ resume: (b) => b }),
    connections: () => null,
    auth: {
      hasPersistentRevocationAuthority: () => true,
      isLoginCurrent: () => true,
      isInteractive: () => true,
    },
    read: vi.fn(),
    eligibleAuthors: ['owner'],
    operatorLogin: () => undefined,
  });
  const renew = vi.spyOn(monitor, 'renewWatches');
  try {
    await monitor.reconcileDue();
    expect(renew).toHaveBeenCalledTimes(1);
    renew.mockImplementationOnce(() => {
      throw Error('store_unavailable');
    });
    await expect(monitor.reconcileDue()).resolves.toBeUndefined();
    expect(renew).toHaveBeenCalledTimes(2);
  } finally {
    await monitor.close();
    eventStore.close();
  }
});

it('scans live chats for pushed branches on the passive tick and looks them up as the owner', async () => {
  const { createApplicationPrMonitor } = await import('../pr-monitor-application.js');
  const { EventStore } = await import('../../packages/protocol/src/event-store.js');
  const eventStore = new EventStore(':memory:');
  eventStore.upsertSession({ sessionId: 'chat' });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const operatorSession = vi.fn((id: string) => ({ id, expiresAt: now + 60000 }));
  const pushedBranches = vi.fn(async (cwd: string) => [
    {
      directory: cwd,
      repository: 'owner/repo',
      branch: 'feat/x',
      headSha: 'a'.repeat(40),
      committedAt: now,
    },
  ]);
  const monitor = createApplicationPrMonitor({
    eventStore,
    registry: {
      findBySessionId: () => ({ session: { ordinaryRuntimeOwner: { authSessionId: 'live' } } }),
      getActiveSessions: () => [{ sessionId: 'chat', cwd: 'workspace-dir' }],
    } as never,
    accounts: () => ({ resume: (b) => b }),
    connections: () => null,
    auth: {
      hasPersistentRevocationAuthority: () => true,
      isLoginCurrent: () => true,
      isInteractive: () => true,
    },
    read: vi.fn(),
    eligibleAuthors: ['owner'],
    operatorSession,
    pushedBranches,
  });
  try {
    await monitor.reconcileDue();
    await monitor.discovery.tick();
    expect(pushedBranches).toHaveBeenCalledWith('workspace-dir');
    expect(operatorSession).not.toHaveBeenCalled();
    now += 60_000;
    await monitor.reconcileDue();
    await monitor.discovery.tick();
    // The lookup runs under the chat's own operator login, then stops at the
    // missing connection runtime without any GitHub read.
    expect(operatorSession).toHaveBeenCalledWith('live');
  } finally {
    clock.mockRestore();
    await monitor.close();
    eventStore.close();
  }
});

it('runs the former-owner retirement pass at the first tick and then every ten minutes, never blocking observation', async () => {
  const { createApplicationPrMonitor } = await import('../pr-monitor-application.js');
  const { EventStore } = await import('../../packages/protocol/src/event-store.js');
  const eventStore = new EventStore(':memory:');
  let now = 1_000_000;
  const monitor = createApplicationPrMonitor({
    eventStore,
    registry: { findBySessionId: () => undefined, getActiveSessions: () => [] } as never,
    accounts: () => ({ resume: (b) => b }),
    connections: () => null,
    auth: {
      hasPersistentRevocationAuthority: () => true,
      isLoginCurrent: () => true,
      isInteractive: () => true,
    },
    read: vi.fn(),
    eligibleAuthors: ['owner'],
    now: () => now,
  });
  const retire = vi.spyOn(monitor, 'retireLapsedFormerOwners');
  const observe = vi.spyOn(eventStore.prMonitor, 'due');
  try {
    await monitor.reconcileDue();
    now += 5 * 60_000;
    await monitor.reconcileDue();
    expect(retire).toHaveBeenCalledTimes(1);
    now += 6 * 60_000;
    await monitor.reconcileDue();
    expect(retire).toHaveBeenCalledTimes(2);
    // A failed pass is reported and the tick still observes what is due.
    retire.mockImplementationOnce(() => {
      throw Error('storage_failed');
    });
    now += 10 * 60_000;
    observe.mockClear();
    await expect(monitor.reconcileDue()).resolves.toBeUndefined();
    expect(retire).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenCalled();
  } finally {
    await monitor.close();
    eventStore.close();
  }
});
