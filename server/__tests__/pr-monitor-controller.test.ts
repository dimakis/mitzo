import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import { createPrMonitorController } from '../pr-monitor-controller.js';
import { createPrBranchDiscovery, PR_DISCOVERY_SCAN_MS } from '../pr-monitor-branch-discovery.js';
import { createPrWatchCoverage } from '../pr-watch-coverage.js';
import { authLoginRef, createInteractiveAuth } from '../interactive-auth-core.js';
import { describePrMonitor, type PrMonitorSubscription } from '@mitzo/protocol';
import express from 'express';
import request from 'supertest';
import { capabilityFixture } from './fixtures/session-capabilities.js';
import { SessionCapabilityGrants } from '../session-capability-grants.js';
import { createSessionCapabilityRouter } from '../session-capability-router.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { SessionPromptService } from '../session-prompt-service.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SeatStore } from '../seat-store.js';
import { createSeatPrFeed } from '../seat-pr-feed.js';

/** PR Watch warnings, recorded while still written through the real logger. */
const prMonitorWarn = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      if (module !== 'pr-monitor') return logger;
      return {
        ...logger,
        warn: (message: string, ctx?: Record<string, unknown>) => {
          prMonitorWarn.calls.push({ message, ...ctx });
          logger.warn(message, ctx);
        },
        info: (message: string, ctx?: Record<string, unknown>) => {
          prMonitorWarn.calls.push({ message, level: 'info', ...ctx });
          logger.info(message, ctx);
        },
        error: (message: string, ctx?: Record<string, unknown>) => {
          prMonitorWarn.calls.push({ message, level: 'error', ...ctx });
          logger.error(message, ctx);
        },
      };
    },
  };
});

const connectionId = '9c6bb0d4-081f-4f55-86f8-60c703452053';
const head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const stores: EventStore[] = [];
const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  stores.splice(0).forEach((store) => store.close());
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});
async function fixture(
  path = ':memory:',
  extra: Partial<Parameters<typeof createPrMonitorController>[0]> = {},
  settings: { maxAgeHours?: number } = {},
) {
  let store = new EventStore(path);
  stores.push(store);
  store.upsertSession({ sessionId: 'chat' });
  const newAuth = () =>
    createInteractiveAuth({
      passphrase: 'offline-passphrase',
      secret: 'offline-secret-longer-than-thirty-two-characters',
      maxAgeHours: settings.maxAgeHours ?? 1,
      cookieName: 'offline',
    });
  let auth = newAuth();
  auth.setRevocationStore(store);
  const login = (await auth.authenticateToken((await auth.login('offline-passphrase'))!))!;
  const execution: PrMonitorSubscription['execution'] = {
    binding: {
      version: 2,
      account: { accountId: 'a', provider: 'openai-codex', profileRevision: '1' },
      harness: { implementation: 'codex' },
      execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
    },
    workspaceId: 'workspace',
    selectionRevision: 'selection',
    profileRevision: 'profile',
  };
  let connection: NonNullable<
    ReturnType<Parameters<typeof createPrMonitorController>[0]['connection']>
  > = {
    id: connectionId,
    ownerId: 'operator',
    templateId: 'github-readonly',
    status: 'active',
    revision: 1,
    identity: 'owner',
    verifiedAt: 1,
    archivedAt: null,
    desiredAccountIds: ['a'],
    publicConfig: { allowedRepositories: ['owner/repo'] },
    label: 'GitHub read-only',
  };
  let currentHead = head;
  const resetAt = Math.floor(Date.now() / 1000) + 3600;
  const read = vi.fn(async (endpoint: string, _signal: AbortSignal, current: () => void) => {
    current();
    return {
      status: 200,
      headers: {
        'x-ratelimit-resource': 'core',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4999',
        'x-ratelimit-reset': String(resetAt),
      },
      data:
        endpoint === '/user'
          ? { id: 42, login: 'owner' }
          : endpoint.includes('/reviews') || endpoint.includes('/comments')
            ? []
            : endpoint.includes('/check-runs')
              ? { total_count: 0, check_runs: [] }
              : endpoint.includes('/statuses?')
                ? []
                : {
                    node_id: 'pr-node',
                    number: 7,
                    title: 'PR',
                    state: 'open',
                    merged: false,
                    head: { sha: currentHead },
                    base: {
                      sha: base,
                      repo: { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } },
                    },
                  },
    };
  });
  let executionAvailable = true;
  const makeController = () =>
    createPrMonitorController({
      eventStore: store,
      execution: () => {
        if (!executionAvailable) throw Error('conversation_unavailable');
        return execution;
      },
      // The registered connection, plus a second identical one under its own ID
      // so auto-start can see an ambiguous repository match.
      connection: (id) => {
        if (connectionBusy) throw Error('connection_busy');
        if (connectionFailure) throw connectionFailure;
        return id === secondConnectionId ? { ...connection, id: secondConnectionId } : connection;
      },
      auth: {
        hasPersistentRevocationAuthority: auth.hasPersistentRevocationAuthority,
        isInteractive: auth.isAuthenticatedOperatorSessionId,
        isLoginCurrent: (a) => a.expiresAt > Date.now() && !auth.isSessionRevoked(a),
      },
      read,
      eligibleAuthors: ['owner'],
      ownerLogin: (conversationId) => (conversationId === 'chat' && ownerKnown ? login : undefined),
      connectionIds: () => connectionIds,
      connectionAudit: () => audit,
      ...extra,
    });
  const secondConnectionId = randomUUID();
  let ownerKnown = true;
  let connectionBusy = false;
  let connectionFailure: Error | undefined;
  let connectionIds = [connectionId];
  /** The connection's audit trail, as ConnectionStore.audit returns it. */
  const audit: Array<{ revision: number; operation: string; outcome: string }> = [];
  let controller = makeController();
  const input = {
    requestId: 'register',
    connectionId,
    connectionRevision: 1,
    owner: 'owner',
    name: 'repo',
    pr: 7,
    expectedExecutionDigest: controller.context(login, 'chat').executionDigest,
  };
  return {
    get store() {
      return store;
    },
    get controller() {
      return controller;
    },
    get auth() {
      return auth;
    },
    login,
    execution,
    read,
    input,
    missedPush: () => {
      currentHead = 'c'.repeat(40);
    },
    restart: async () => {
      await controller.close();
      store.close();
      stores.splice(stores.indexOf(store), 1);
      store = new EventStore(path);
      stores.push(store);
      auth = newAuth();
      auth.setRevocationStore(store);
      controller = makeController();
    },
    loseExecution: () => {
      executionAvailable = false;
    },
    restoreExecution: () => {
      executionAvailable = true;
    },
    loseConnection: () => {
      connection = { ...connection, revision: 2 };
    },
    forgetOwner: () => {
      ownerKnown = false;
    },
    /** extendGithubRepositories: one repository added, revision + 1, audited. */
    addRepository: (repository: string) => {
      const repositories = connection.publicConfig.allowedRepositories as string[];
      connection = {
        ...connection,
        revision: connection.revision + 1,
        publicConfig: { allowedRepositories: [...repositories, repository] },
      };
      audit.push({
        revision: connection.revision,
        operation: 'github_repository',
        outcome: 'added',
      });
    },
    /** Any other audited change (assignment, rotation, re-verification). */
    changeConnection: (operation: string, outcome = 'success') => {
      connection = { ...connection, revision: connection.revision + 1 };
      audit.push({ revision: connection.revision, operation, outcome });
    },
    setConnectionIds: (ids: string[]) => {
      connectionIds = ids;
    },
    /** A transient outage of the same connection (no revision change). */
    setConnectionStatus: (status: string) => {
      connection = { ...connection, status } as typeof connection;
    },
    /** A Connections change in progress (assignment, probe or candidate). */
    setConnectionBusy: (busy: boolean) => {
      connectionBusy = busy;
    },
    /** The connection port itself fails unexpectedly (e.g. a store I/O error). */
    setConnectionFailure: (error: Error | undefined) => {
      connectionFailure = error;
    },
    /** Replace the connection's repository scope (a Connections change). */
    setScope: (repositories: string[]) => {
      connection = {
        ...connection,
        revision: connection.revision + 1,
        publicConfig: { allowedRepositories: repositories },
      };
    },
    secondConnectionId,
  };
}
it('reconciles a missed push after a cold SQLite/auth restart and keeps standing observation through logout without a browser or model turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-monitor-runtime-'));
  directories.push(dir);
  const f = await fixture(join(dir, 'events.db'));
  const registered = await f.controller.register(f.login, 'chat', f.input);
  const id = registered.projection.subscription.id;
  await f.controller.reconcileDue();
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  f.missedPush();
  await f.restart();
  expect(f.auth.isAuthenticatedOperatorSessionId(f.login.id)).toBe(false);
  now += 120000;
  f.read.mockClear();
  await f.controller.reconcileDue();
  const recovered = f.store.prMonitor.read('ordinary:user', 'chat', id);
  expect(recovered.refreshState).toBe('current');
  expect(recovered.subscription.head).toMatchObject({ sha: 'c'.repeat(40), generation: 2 });
  expect(recovered.counters).toMatchObject({ observations: 2, modelTurns: 0 });
  // Principal attestation only on the opening and closing PR reads; one commit
  // status read carries the Centaur gate.
  expect(f.read).toHaveBeenCalledTimes(9);
  // Reading PR status needs no approval (v008): a standing Watch keeps
  // observing after its owner logs out. Wakes are the delivery owner's concern.
  f.store.revokeAuthSession(f.login);
  await f.restart();
  now += 120000;
  f.read.mockClear();
  await f.controller.reconcileDue();
  expect(f.read).toHaveBeenCalled();
  expect(f.store.prMonitor.read('ordinary:user', 'chat', id)).toMatchObject({
    refreshState: 'current',
    counters: { modelTurns: 0 },
  });
  await f.controller.close();
});
it('registers a canonical PR and starts standing read-only Watch at once without a model turn', async () => {
  const f = await fixture();
  await f.controller.reconcileDue();
  expect(f.read).not.toHaveBeenCalled();
  await expect(
    f.controller.register({ ...f.login, id: 'agent' }, 'chat', f.input),
  ).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
  const registered = await f.controller.register(f.login, 'chat', f.input);
  expect(f.store.githubReadQuota.inspect('github:42').charged).toBe(3);
  expect(registered.projection.subscription).toMatchObject({
    lifecycle: 'watching',
    github: { repositoryId: 'repo-node', prNodeId: 'pr-node', principalId: 'github:42' },
    watch: { revision: 1, expiresAt: null },
  });
  const id = registered.projection.subscription.id;
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toMatchObject({
    expiresAt: null,
    issuer: { realm: 'standing', grantedBy: 'operator', authSessionId: f.login.id },
  });
  // A retried registration returns the same Watch rather than starting another.
  f.read.mockClear();
  expect(await f.controller.register(f.login, 'chat', f.input)).toEqual(registered);
  expect(f.read).not.toHaveBeenCalled();
  await f.controller.reconcileDue();
  const view = f.controller.list(f.login, 'chat')[0];
  expect(view.refreshState).toBe('current');
  expect(view.counters.modelTurns).toBe(0);
  await f.controller.close();
});
it('reports the Watch owner login as delivery sees it: expiry, revocation before expiry, and renewal', async () => {
  const f = await fixture();
  const registered = await f.controller.register(f.login, 'chat', f.input);
  const id = registered.projection.subscription.id;
  const projection = () =>
    f.controller.cachedOverview(() => true).find((r) => r.projection.subscription.id === id)!
      .projection;
  expect(projection()).toMatchObject({
    watchOwnerExpiresAt: f.login.expiresAt,
    watchOwnerCurrent: true,
  });
  expect(describePrMonitor(projection(), Date.now()).watchAction.kind).toBe('stop');
  // Logged out before the login expires: wakes are refused (authority_expired),
  // so the Watch must read Expired with Renew, not On.
  f.auth.revokeAuthSession(f.login);
  expect(projection()).toMatchObject({
    watchOwnerExpiresAt: f.login.expiresAt,
    watchOwnerCurrent: false,
  });
  expect(f.login.expiresAt).toBeGreaterThan(Date.now());
  const lapsed = describePrMonitor(projection(), Date.now());
  expect(lapsed.watch.state).toBe('expired');
  expect(lapsed.watchAction).toEqual({ kind: 'renew', label: 'Renew watch' });
  // Renew under a current login: the owner moves to it and is current again.
  const renewed = (await f.auth.authenticateToken((await f.auth.login('offline-passphrase'))!))!;
  const s = projection().subscription;
  f.controller.consent.startStanding(renewed, {
    requestId: 'renew-1',
    conversationId: 'chat',
    subscriptionId: id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: s.watch!.revision,
    grantedBy: 'operator',
  });
  expect(projection()).toMatchObject({
    watchOwnerExpiresAt: renewed.expiresAt,
    watchOwnerCurrent: true,
  });
  expect(describePrMonitor(projection(), Date.now()).watch.state).toBe('on');
  await f.controller.close();
});
it('exposes no Watch owner for a subscription without a Watch', async () => {
  const f = await fixture();
  f.store.prMonitor.create('bare', {
    version: 1,
    id: randomUUID(),
    revision: 1,
    operatorId: 'ordinary:user',
    conversationId: 'chat',
    github: {
      connectionId,
      identityRevision: '1',
      principalId: 'github:42',
      repositoryId: 'repo-node',
      prNodeId: 'other-pr-node',
      owner: 'owner',
      name: 'repo',
      pr: 8,
    },
    execution: f.execution,
    head: null,
    watch: null,
    autoFix: null,
    merge: null,
    lifecycle: 'paused',
    lastAttemptAt: null,
    lastSuccessfulRefreshAt: null,
    nextRefreshAt: null,
    snapshotRevision: 0,
    eligibilityRevision: 0,
    eligibilityDigest: 'a'.repeat(64),
  });
  const bare = f.controller
    .cachedOverview(() => true)
    .find((r) => r.projection.subscription.github.pr === 8)!.projection;
  expect(bare.watchOwnerExpiresAt).toBeNull();
  expect(bare.watchOwnerCurrent).toBeUndefined();
  await f.controller.close();
});
it('does not restart a stopped Watch when the same registration is retried', async () => {
  const f = await fixture();
  const registered = await f.controller.register(f.login, 'chat', f.input);
  const s = registered.projection.subscription;
  f.controller.consent.revoke(f.login, {
    requestId: 'stop',
    conversationId: 'chat',
    subscriptionId: s.id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: 1,
  });
  const retried = await f.controller.register(f.login, 'chat', f.input);
  expect(retried.projection.subscription).toMatchObject({
    lifecycle: 'paused',
    watch: { revision: 2 },
  });
  await f.controller.close();
});
it('never auto-watches a PR a retired chat pushes', async () => {
  // A retired worker finishing its turn is no PR owner (its successor may be).
  const f = await fixture();
  f.store.setSessionRetirement('chat', { at: 1, by: 'seat' });
  await expect(
    f.controller.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 }),
  ).rejects.toThrow('conversation_retired');
  expect(f.read).not.toHaveBeenCalled();
  expect(f.store.prMonitor.list('ordinary:user', 'chat')).toEqual([]);
  await f.controller.close();
});
it('auto-watches a PR the chat agent published under its owner login, once across pushes', async () => {
  const f = await fixture();
  const first = await f.controller.autoRegister({
    conversationId: 'chat',
    repository: 'owner/repo',
    pr: 7,
  });
  expect(first.started).toBe(true);
  const s = f.store.prMonitor.read('ordinary:user', 'chat', first.subscriptionId).subscription;
  expect(s).toMatchObject({
    lifecycle: 'watching',
    github: { owner: 'owner', name: 'repo', pr: 7 },
  });
  expect(f.store.prMonitor.authority(s.id, 'pr-watch')).toMatchObject({
    expiresAt: null,
    issuer: { realm: 'standing', grantedBy: 'agent-publish', authSessionId: f.login.id },
  });
  // A later push reuses the same subscription without new GitHub reads.
  f.read.mockClear();
  expect(
    await f.controller.autoRegister({ conversationId: 'chat', repository: 'Owner/Repo', pr: 7 }),
  ).toEqual({ subscriptionId: s.id, started: false });
  expect(f.read).not.toHaveBeenCalled();
  // A Watch the operator stopped stays stopped on the next push.
  f.controller.consent.revoke(f.login, {
    requestId: 'stop',
    conversationId: 'chat',
    subscriptionId: s.id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: 1,
  });
  await f.controller.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 });
  expect(f.store.prMonitor.read('ordinary:user', 'chat', s.id).subscription.lifecycle).toBe(
    'paused',
  );
  await f.controller.close();
});
it('retires the former owner when another chat pushes the PR, and resumes it on its own next push', async () => {
  const holder: { login?: Awaited<ReturnType<typeof fixture>>['login'] } = {};
  const f = await fixture(':memory:', { ownerLogin: () => holder.login });
  holder.login = f.login;
  f.store.upsertSession({ sessionId: 'chat2' });
  const pr = { repository: 'owner/repo', pr: 7 };
  const a = await f.controller.autoRegister({ conversationId: 'chat', ...pr });
  await f.controller.reconcileDue();
  const b = await f.controller.autoRegister({ conversationId: 'chat2', ...pr });
  expect(b.started).toBe(true);
  const view = (chat: string) => f.controller.list(holder.login!, chat)[0];
  const status = (chat: string) => describePrMonitor(view(chat), Date.now());
  // The former owner neither takes wakes nor asks the operator for anything.
  expect(view('chat').supersededBy?.conversationId).toBe('chat2');
  expect(status('chat')).toMatchObject({
    watch: { state: 'superseded' },
    watchAction: { kind: 'none' },
    needsYou: false,
    attention: 'stopped',
  });
  expect(status('chat2').watch.state).toBe('on');
  // #1650's renewal pass (each tick) never revives the retired Watch, even
  // with the former owner's login lapsed and the operator signed in.
  f.auth.revokeAuthSession(f.login);
  const fresh = (await f.auth.authenticateToken((await f.auth.login('offline-passphrase'))!))!;
  holder.login = fresh;
  const renewal = f.controller.renewWatches();
  expect([...renewal.rebound, ...renewal.resumed]).not.toContain(a.subscriptionId);
  expect(f.store.prMonitor.authority(a.subscriptionId, 'pr-watch')?.revokedAt).not.toBeNull();
  expect(f.store.prMonitor.read('ordinary:user', 'chat', a.subscriptionId)).toMatchObject({
    supersededBy: { conversationId: 'chat2' },
    subscription: { lifecycle: 'paused' },
  });
  // One shared observation: the new owner sees the head read under the old one.
  expect(view('chat2').snapshot?.headSha).toBe(head);
  // The former owner pushing again makes it the owner again.
  expect(await f.controller.autoRegister({ conversationId: 'chat', ...pr })).toEqual({
    subscriptionId: a.subscriptionId,
    started: true,
  });
  expect(status('chat').watch.state).toBe('on');
  expect(status('chat2').watch.state).toBe('superseded');
  await f.controller.close();
});
it('retires another live owner when a chat that already watches the PR pushes it again', async () => {
  // mitzo-core#36: two chats kept live owner Watches because the second
  // push came from a chat whose Watch was already on.
  const holder: { login?: Awaited<ReturnType<typeof fixture>>['login'] } = {};
  const f = await fixture(':memory:', { ownerLogin: () => holder.login });
  holder.login = f.login;
  f.store.upsertSession({ sessionId: 'chat2' });
  const pr = { repository: 'owner/repo', pr: 7 };
  const a = await f.controller.autoRegister({ conversationId: 'chat', ...pr });
  const b = await f.controller.autoRegister({ conversationId: 'chat2', ...pr });
  // chat's Watch is started again outside a push: two live owner Watches.
  const retired = f.store.prMonitor.read('ordinary:user', 'chat', a.subscriptionId).subscription;
  f.controller.consent.startStanding(f.login, {
    requestId: 'restart',
    conversationId: 'chat',
    subscriptionId: a.subscriptionId,
    expectedRevision: retired.revision,
    expectedAuthorityRevision: f.store.prMonitor.authority(a.subscriptionId, 'pr-watch')!.revision,
    grantedBy: 'agent-publish',
  });
  const live = (chat: string, id: string) =>
    f.store.prMonitor.authority(id, 'pr-watch')?.revokedAt === null &&
    f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle === 'watching';
  expect([live('chat', a.subscriptionId), live('chat2', b.subscriptionId)]).toEqual([true, true]);
  expect(await f.controller.autoRegister({ conversationId: 'chat2', ...pr })).toEqual({
    subscriptionId: b.subscriptionId,
    started: false,
  });
  expect([live('chat', a.subscriptionId), live('chat2', b.subscriptionId)]).toEqual([false, true]);
  expect(
    f.store.prMonitor.read('ordinary:user', 'chat', a.subscriptionId).supersededBy?.conversationId,
  ).toBe('chat2');
  await f.controller.close();
});
it('moves the owner Watch to the chat the seat reassigned the PR to, and tells the Merge queue', async () => {
  const published: string[] = [];
  const assigned: Array<[string | undefined, string]> = [];
  const f = await fixture(':memory:', {
    published: (view) => published.push(view.subscription.conversationId),
    ownerAssigned: (view, from) => assigned.push([from, view.subscription.conversationId]),
    ownerInSeat: () => true,
  });
  f.store.upsertSession({ sessionId: 'chat2' });
  f.store.upsertSession({ sessionId: 'chat3' });
  const pr = { repository: 'owner/repo', pr: 7 };
  const a = await f.controller.autoRegister({ conversationId: 'chat', ...pr });
  published.length = 0;
  f.read.mockClear();
  const result = f.controller.transferOwner({ ...pr, to: 'chat3', seatId: 'mitzo' });
  expect(result).toMatchObject({ status: 'moved', subscriptionId: a.subscriptionId });
  expect(assigned).toEqual([['chat', 'chat3']]);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.controller.list(f.login, 'chat')).toEqual([]);
  const status = (chat: string) =>
    describePrMonitor(f.controller.list(f.login, chat)[0]!, Date.now()).watch.state;
  expect(status('chat3')).toBe('on');
  // A repeat moves nothing but still hands the Merge queue row to the owner.
  expect(f.controller.transferOwner({ ...pr, to: 'chat3', seatId: 'mitzo' }).status).toBe(
    'already_owner',
  );
  expect(assigned).toEqual([
    ['chat', 'chat3'],
    [undefined, 'chat3'],
  ]);
  // The former owner pushing again becomes the owner again: its moved
  // registration's ID is taken, so it registers under the next one.
  const again = await f.controller.autoRegister({ conversationId: 'chat', ...pr });
  expect(again.started).toBe(true);
  expect(again.subscriptionId).not.toBe(a.subscriptionId);
  expect(status('chat')).toBe('on');
  expect(status('chat3')).toBe('superseded');
  // And a later push from it reuses that row.
  expect(await f.controller.autoRegister({ conversationId: 'chat', ...pr })).toEqual({
    subscriptionId: again.subscriptionId,
    started: false,
  });
  await f.controller.close();
});
it('retries a seat reassignment while the new owner chat is not started, never dropping it', async () => {
  // Centaur CEN-D4FDE158AA87: a busy or unstarted new owner made the move
  // fail once and the wakes stayed with the former owner for good.
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const assigned: string[] = [];
  const f = await fixture(':memory:', {
    ownerAssigned: (view) => assigned.push(view.subscription.conversationId),
    ownerInSeat: (seatId, chat) => seatId === 'mitzo' && chat !== 'outsider',
  });
  f.store.upsertSession({ sessionId: 'chat3' });
  const pr = { repository: 'owner/repo', pr: 7 };
  const a = await f.controller.autoRegister({ conversationId: 'chat', ...pr });
  f.loseExecution();
  expect(f.controller.transferOwner({ ...pr, to: 'chat3', seatId: 'mitzo' })).toMatchObject({
    status: 'pending',
    reason: 'conversation_unavailable',
  });
  // Nothing moved; the former owner keeps its Watch meanwhile.
  expect(
    f.store.prMonitor.read('ordinary:user', 'chat', a.subscriptionId).subscription,
  ).toMatchObject({ conversationId: 'chat', lifecycle: 'watching' });
  // Too early, and still not started: it waits again, with a longer delay.
  f.controller.retryOwnerTransfers(now + 10_000);
  now += 31_000;
  f.controller.retryOwnerTransfers(now);
  expect(f.store.prMonitor.dueOwnerTransfers(Number.MAX_SAFE_INTEGER)).toMatchObject([
    { to: 'chat3', attempts: 2 },
  ]);
  // The chat starts: the next due retry moves the Watch and settles it.
  f.restoreExecution();
  now += 61_000;
  f.controller.retryOwnerTransfers(now);
  expect(f.store.prMonitor.list('ordinary:user', 'chat')).toEqual([]);
  expect(
    f.store.prMonitor.read('ordinary:user', 'chat3', a.subscriptionId).subscription,
  ).toMatchObject({ lifecycle: 'watching' });
  expect(assigned).toEqual(['chat3']);
  expect(f.store.prMonitor.dueOwnerTransfers(Number.MAX_SAFE_INTEGER)).toEqual([]);
  await f.controller.close();
});
it('never lets an older pending reassignment undo a newer one that succeeded at once', async () => {
  // Centaur CEN-201B2D8077E7: #7 queued for busy chat3, then the seat gives it
  // back to chat; chat3 becoming free must not take the Watch afterwards.
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture(':memory:', { ownerInSeat: () => true });
  f.store.upsertSession({ sessionId: 'chat3' });
  const pr = { repository: 'owner/repo', pr: 7 };
  const a = await f.controller.autoRegister({ conversationId: 'chat', ...pr });
  f.loseExecution();
  expect(f.controller.transferOwner({ ...pr, to: 'chat3', seatId: 'mitzo' }).status).toBe(
    'pending',
  );
  f.restoreExecution();
  expect(f.controller.transferOwner({ ...pr, to: 'chat', seatId: 'mitzo' }).status).toBe(
    'already_owner',
  );
  expect(f.store.prMonitor.dueOwnerTransfers(Number.MAX_SAFE_INTEGER)).toEqual([]);
  // Past the first retry delay (30 s); the login stays current.
  now += 61_000;
  f.controller.retryOwnerTransfers(now);
  expect(
    f.store.prMonitor.read('ordinary:user', 'chat', a.subscriptionId).subscription.lifecycle,
  ).toBe('watching');
  expect(f.store.prMonitor.list('ordinary:user', 'chat3')).toEqual([]);
  // A retry pass during shutdown leaves a pending reassignment queued.
  f.loseExecution();
  expect(f.controller.transferOwner({ ...pr, to: 'chat3', seatId: 'mitzo' })).toMatchObject({
    status: 'pending',
  });
  expect(f.store.prMonitor.dueOwnerTransfers(Number.MAX_SAFE_INTEGER)).toHaveLength(1);
  await f.controller.close();
  f.controller.retryOwnerTransfers(now + 120_000);
  expect(f.store.prMonitor.dueOwnerTransfers(Number.MAX_SAFE_INTEGER)).toMatchObject([
    { to: 'chat3' },
  ]);
});
it('retires lapsed former-owner Watches from stored state under the newest live owner only', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const signIn = async () =>
    (await f.auth.authenticateToken((await f.auth.login('offline-passphrase'))!))!;
  const watch = async (
    chat: string,
    auth: Awaited<ReturnType<typeof signIn>>,
    grantedBy: 'agent-publish' | 'operator',
  ) => {
    f.store.upsertSession({ sessionId: chat });
    now += 1000;
    const registered = await f.controller.register(
      auth,
      chat,
      { ...f.input, requestId: `register-${chat}` },
      grantedBy,
    );
    return registered.projection.subscription.id;
  };
  const view = (chat: string, id: string) => f.store.prMonitor.read('ordinary:user', chat, id);
  const [la, ld] = [await signIn(), await signIn()];
  const a = await watch('chatA', la, 'agent-publish');
  const d = await watch('chatD', ld, 'operator');
  f.auth.revokeAuthSession(la);
  f.auth.revokeAuthSession(ld);
  // Every Watch of the PR is lapsed: no live owner, so nothing is retired.
  expect(f.controller.retireLapsedFormerOwners()).toBe(0);
  const [lb, lc] = [await signIn(), await signIn()];
  const b = await watch('chatB', lb, 'agent-publish');
  const c = await watch('chatC', lc, 'agent-publish');
  expect(f.controller.retireLapsedFormerOwners()).toBe(1);
  // Only the lapsed agent-publish Watch goes, to the most recently granted owner.
  expect(view('chatA', a)).toMatchObject({
    supersededBy: { conversationId: 'chatC' },
    subscription: { lifecycle: 'paused' },
  });
  // Live owners stay (which one owns the PR is not known from stored state),
  // and an operator-granted Watch is the operator's, lapsed or not.
  for (const [chat, id] of [
    ['chatB', b],
    ['chatC', c],
    ['chatD', d],
  ] as const) {
    expect(view(chat, id).supersededBy ?? null).toBeNull();
    expect(f.store.prMonitor.authority(id, 'pr-watch')?.revokedAt).toBeNull();
  }
  expect(view('chatB', b).subscription.lifecycle).toBe('watching');
  expect(f.controller.retireLapsedFormerOwners()).toBe(0);
  // One PR's failure is logged and never stops the pass.
  prMonitorWarn.calls.length = 0;
  vi.spyOn(f.store.prMonitor, 'samePrWatches').mockImplementationOnce(() => {
    throw Error('storage_failed');
  });
  expect(f.controller.retireLapsedFormerOwners()).toBe(0);
  expect(prMonitorWarn.calls).toContainEqual(
    expect.objectContaining({
      level: 'error',
      code: 'pr_watch_retire_failed',
      cause: 'storage_failed',
      repository: 'owner/repo',
      pr: 7,
    }),
  );
  await f.controller.close();
});
it('shows a lapsed operator Watch covered by another chat as watched elsewhere, never Renew', async () => {
  const f = await fixture();
  f.store.upsertSession({ sessionId: 'chat2' });
  const other = (await f.auth.authenticateToken((await f.auth.login('offline-passphrase'))!))!;
  // The operator watches the PR in chat (not an owner push, so never retired).
  const registered = await f.controller.register(f.login, 'chat', f.input);
  const owners = { chat2: other };
  const controller = createPrMonitorController({
    eventStore: f.store,
    execution: () => f.execution,
    connection: () => ({
      id: connectionId,
      ownerId: 'operator',
      templateId: 'github-readonly',
      status: 'active',
      revision: 1,
      identity: 'owner',
      verifiedAt: 1,
      archivedAt: null,
      desiredAccountIds: ['a'],
      publicConfig: { allowedRepositories: ['owner/repo'] },
      label: 'GitHub read-only',
    }),
    auth: {
      hasPersistentRevocationAuthority: f.auth.hasPersistentRevocationAuthority,
      isInteractive: f.auth.isAuthenticatedOperatorSessionId,
      isLoginCurrent: (a) => a.expiresAt > Date.now() && !f.auth.isSessionRevoked(a),
    },
    read: f.read,
    eligibleAuthors: ['owner'],
    ownerLogin: (id) => owners[id as 'chat2'],
    connectionIds: () => [connectionId],
  });
  await controller.autoRegister({ conversationId: 'chat2', repository: 'owner/repo', pr: 7 });
  // chat's login ends (logout on that device); chat2's Watch is live.
  f.auth.revokeAuthSession(f.login);
  const covered = controller.list(other, 'chat')[0];
  expect(covered.subscription.id).toBe(registered.projection.subscription.id);
  expect(covered.coveredBy?.conversationId).toBe('chat2');
  expect(covered.supersededBy ?? null).toBeNull();
  expect(describePrMonitor(covered, Date.now())).toMatchObject({
    watch: { state: 'superseded' },
    watchAction: { kind: 'none' },
    needsYou: false,
  });
  expect(controller.list(other, 'chat2')[0].coveredBy).toBeNull();
  await controller.close();
  await f.controller.close();
});
it('auto-watches the open PR of a natively pushed branch through one shared-quota lookup', async () => {
  const f = await fixture();
  const original = f.read.getMockImplementation()!;
  const pull = (number: number, state: 'open' | 'closed', ref: string) => ({
    number,
    state,
    head: { ref, sha: head },
    base: { repo: { name: 'repo', owner: { login: 'owner' } } },
  });
  let listed = [pull(7, 'open', 'feat/x'), pull(6, 'closed', 'feat/x'), pull(9, 'open', 'other')];
  const lookup =
    '/repos/owner/repo/pulls?state=all&head=owner%3Afeat%2Fx&sort=created&direction=desc&per_page=5';
  f.read.mockImplementation(async (endpoint, signal, current) => {
    const response = await original(endpoint, signal, current);
    return endpoint === lookup ? { ...response, data: listed as never } : response;
  });
  const discover = () =>
    f.controller.discoverBranch({
      conversationId: 'chat',
      repository: 'owner/repo',
      branch: 'feat/x',
    });
  const first = await discover();
  expect(first).toMatchObject({ found: true, registered: [{ pr: 7, started: true }] });
  expect(f.read.mock.calls.filter(([e]) => e === lookup)).toHaveLength(1);
  // Every call, including the background lookup, is charged to the shared quota owner.
  expect(f.store.githubReadQuota.inspect('github:42').charged).toBe(f.read.mock.calls.length);
  const [watched] = f.controller.watchedRepository('chat', 'Owner/Repo');
  expect(watched).toMatchObject({ lifecycle: 'watching' });
  expect(f.store.prMonitor.authority(watched!.subscriptionId, 'pr-watch')).toMatchObject({
    expiresAt: null,
    issuer: { realm: 'standing', grantedBy: 'agent-publish' },
  });
  // A later push: one lookup (principal attestation is cached), no re-registration.
  f.read.mockClear();
  expect((await discover()).registered).toEqual([
    { pr: 7, subscriptionId: watched!.subscriptionId, started: false },
  ]);
  expect(f.read.mock.calls.map(([e]) => e)).toEqual([lookup]);
  // A branch whose PR does not exist yet: nothing registered, retried later.
  listed = [];
  expect(await discover()).toEqual({ found: false, registered: [] });
  // Observed: the next refresh is in the future; a push brings it forward once.
  await f.controller.reconcileDue();
  const next = () =>
    f.store.prMonitor.read('ordinary:user', 'chat', watched!.subscriptionId).subscription
      .nextRefreshAt!;
  expect(next()).toBeGreaterThan(Date.now());
  expect(f.controller.refreshSoon('chat', watched!.subscriptionId)).toBe(true);
  expect(next()).toBeLessThanOrEqual(Date.now());
  expect(f.controller.refreshSoon('chat', watched!.subscriptionId)).toBe(false);
  await expect(
    f.controller.discoverBranch({
      conversationId: 'chat',
      repository: 'owner/repo',
      branch: '../x',
    }),
  ).rejects.toThrow('invalid_pull_request');
  await f.controller.close();
});
it('registers a local-only task branch only for the PR whose head is exactly its local commit', async () => {
  const f = await fixture();
  const original = f.read.getMockImplementation()!;
  const branch = 'mitzo/repo-f1d5e93b-e95d-8ba7-9d82-ede8a894ad49';
  let prHead = 'b'.repeat(40);
  const lookup = `/repos/owner/repo/pulls?state=all&head=${encodeURIComponent(`owner:${branch}`)}&sort=created&direction=desc&per_page=5`;
  f.read.mockImplementation(async (endpoint, signal, current) => {
    const response = await original(endpoint, signal, current);
    return endpoint === lookup
      ? {
          ...response,
          data: [
            {
              number: 7,
              state: 'open',
              head: { ref: branch, sha: prHead },
              base: { repo: { name: 'repo', owner: { login: 'owner' } } },
            },
          ] as never,
        }
      : response;
  });
  const discover = () =>
    f.controller.discoverBranch({
      conversationId: 'chat',
      repository: 'owner/repo',
      branch,
      headSha: head,
    });
  // The PR's head is not this checkout's commit (an unpushed local commit, or
  // another head): nothing is attributed and the lookup keeps trying.
  expect(await discover()).toEqual({ found: false, registered: [] });
  expect(f.controller.watchedRepository('chat', 'owner/repo')).toEqual([]);
  // Pushed: the PR head is exactly the local commit, so it is watched here.
  prHead = head;
  expect(await discover()).toMatchObject({ found: true, registered: [{ pr: 7, started: true }] });
  expect(f.controller.watchedRepository('chat', 'owner/repo')).toHaveLength(1);
  await expect(
    f.controller.discoverBranch({
      conversationId: 'chat',
      repository: 'owner/repo',
      branch,
      headSha: 'not-a-sha',
    }),
  ).rejects.toThrow('invalid_pull_request');
  await f.controller.close();
});
it('finishes an auto-Watch start that failed after the PR was registered', async () => {
  const f = await fixture();
  // A registration whose standing start failed (e.g. connection_busy) is left
  // paused with no Watch. The next push must finish it, not skip it.
  const stranded = randomUUID();
  f.store.prMonitor.create('stranded', {
    version: 1,
    id: stranded,
    revision: 1,
    operatorId: 'ordinary:user',
    conversationId: 'chat',
    github: {
      connectionId,
      identityRevision: '1',
      principalId: 'github:42',
      repositoryId: 'repo-node',
      prNodeId: 'pr-node',
      owner: 'owner',
      name: 'repo',
      pr: 7,
    },
    execution: f.execution,
    head: null,
    watch: null,
    autoFix: null,
    merge: null,
    lifecycle: 'paused',
    lastAttemptAt: null,
    lastSuccessfulRefreshAt: null,
    nextRefreshAt: null,
    snapshotRevision: 0,
    eligibilityRevision: 0,
    eligibilityDigest: 'a'.repeat(64),
  });
  f.read.mockClear();
  expect(
    await f.controller.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 }),
  ).toEqual({ subscriptionId: stranded, started: true });
  expect(f.read).not.toHaveBeenCalled();
  expect(f.store.prMonitor.read('ordinary:user', 'chat', stranded).subscription).toMatchObject({
    lifecycle: 'watching',
    watch: { revision: 1, expiresAt: null },
  });
  expect(f.store.prMonitor.authority(stranded, 'pr-watch')).toMatchObject({
    issuer: { realm: 'standing', grantedBy: 'agent-publish' },
  });
  await f.controller.close();
});
it('names why a newly created repository is not watchable and which connection one approval would extend', async () => {
  const f = await fixture(':memory:', {
    conversationAccountId: (id) => (id === 'chat' ? 'a' : undefined),
  });
  const discover = () =>
    f.controller.discoverBranch({
      conversationId: 'chat',
      repository: 'owner/new-repo',
      branch: 'feat/x',
    });
  // The single read-only connection omits the repository: no GitHub read is
  // made and the refusal names the fix, distinct from a missing connection.
  await expect(discover()).rejects.toThrow('repository_not_in_connection_scope');
  expect(f.read).not.toHaveBeenCalled();
  expect(f.controller.repositoryCoverage('chat', 'Owner/New-Repo')).toEqual({
    state: 'repository_not_in_connection_scope',
    connectionId,
    connectionRevision: 1,
    connectionLabel: 'GitHub read-only',
    connectionIdentity: 'owner',
  });
  expect(f.controller.repositoryCoverage('chat', 'owner/repo')).toEqual({
    state: 'covered',
    connectionId,
  });
  // No retained account binding: no reason is invented.
  expect(f.controller.repositoryCoverage('other', 'owner/repo')).toBeUndefined();
  // Two assigned connections, neither covering: which to extend is ambiguous.
  f.setConnectionIds([connectionId, f.secondConnectionId]);
  expect(f.controller.repositoryCoverage('chat', 'owner/new-repo')).toEqual({
    state: 'connection_ambiguous',
  });
  f.setConnectionIds([]);
  expect(f.controller.repositoryCoverage('chat', 'owner/new-repo')).toEqual({
    state: 'connection_unavailable',
  });
  await expect(discover()).rejects.toThrow('connection_unavailable');
  // Once the scope includes it, the same lookup proceeds.
  f.setConnectionIds([connectionId]);
  f.setScope(['owner/repo', 'owner/new-repo']);
  expect(f.controller.repositoryCoverage('chat', 'owner/new-repo')).toMatchObject({
    state: 'covered',
  });
  await f.controller.close();
});
it('ignores a busy connection that could not cover the repository, and waits for one that could', async () => {
  const busyId = randomUUID();
  let unfenced: Record<string, unknown> = { templateId: 'jira-readonly' };
  const readonly = {
    id: connectionId,
    ownerId: 'operator',
    templateId: 'github-readonly',
    status: 'active',
    revision: 1,
    identity: 'owner',
    verifiedAt: 1,
    archivedAt: null,
    desiredAccountIds: ['a'],
    publicConfig: { allowedRepositories: ['owner/repo'] },
    label: 'GitHub read-only',
  } as const;
  const f = await fixture(':memory:', {
    conversationAccountId: () => 'a',
    connection: (id) => {
      if (id === busyId) throw Error('connection_busy');
      return { ...readonly, id } as never;
    },
    connectionUnfenced: (id) =>
      id === busyId ? ({ ...readonly, id, ...unfenced } as never) : undefined,
  });
  f.setConnectionIds([connectionId, busyId]);
  // An unrelated template, an archived row or another account's connection
  // being changed never stalls PR Watch for every repository.
  for (const other of [
    { templateId: 'jira-readonly' },
    { archivedAt: 5 },
    { desiredAccountIds: ['someone-else'] },
  ]) {
    unfenced = other;
    expect(f.controller.repositoryCoverage('chat', 'owner/repo')).toMatchObject({
      state: 'covered',
    });
  }
  // A read-only connection this account could use is mid-change: transient.
  unfenced = {};
  expect(() => f.controller.repositoryCoverage('chat', 'owner/repo')).toThrow('connection_busy');
  await f.controller.close();
});
it('watches a PR opened from a chat in a newly created repository after one operator approval', async () => {
  const f = await fixture(':memory:', { conversationAccountId: () => 'a' });
  const original = f.read.getMockImplementation()!;
  const lookup =
    '/repos/owner/new-repo/pulls?state=all&head=owner%3Afeat%2Fx&sort=created&direction=desc&per_page=5';
  const newRepo = { node_id: 'new-repo-node', name: 'new-repo', owner: { login: 'owner' } };
  f.read.mockImplementation(async (endpoint, signal, current) => {
    const response = await original(endpoint, signal, current);
    if (endpoint === lookup)
      return {
        ...response,
        data: [
          { number: 7, state: 'open', head: { ref: 'feat/x', sha: head }, base: { repo: newRepo } },
        ] as never,
      };
    if (endpoint === '/repos/owner/new-repo/pulls/7')
      return {
        ...response,
        data: { ...(response.data as object), base: { sha: base, repo: newRepo } } as never,
      };
    return response;
  });
  let now = 50 * 86_400_000;
  const notify = { requested: vi.fn(), resolved: vi.fn() };
  const extend = vi.fn(async (input: { repository: string }) =>
    f.setScope(['owner/repo', input.repository]),
  );
  const coverage = createPrWatchCoverage({
    store: f.store.prWatchCoverage,
    coverage: (c, r) => f.controller.repositoryCoverage(c, r),
    extend,
    notify,
    covered: (r) => discovery.retryRepository(r),
    now: () => now,
  });
  const discovery = createPrBranchDiscovery({
    liveChats: () => [{ conversationId: 'chat', cwd: '/w/chat' }],
    eligible: () => true,
    pushedBranches: async (cwd) => [
      {
        directory: cwd,
        repository: 'owner/new-repo',
        branch: 'feat/x',
        headSha: head,
        committedAt: now,
      },
    ],
    watched: (id, r) => f.controller.watchedRepository(id, r),
    refreshSoon: (id, s) => f.controller.refreshSoon(id, s),
    discover: (input) => f.controller.discoverBranch(input),
    requestCoverage: (input) => void coverage.request(input),
    covered: (r) => coverage.satisfied(r),
    now: () => now,
  });
  const tick = async (ms: number) => {
    now += ms;
    await discovery.tick();
  };
  await tick(0);
  await tick(PR_DISCOVERY_SCAN_MS);
  // Uncovered: one approval card, no GitHub read, and the reason is retained.
  const card = coverage.forRepository('owner/new-repo')!;
  expect(card).toMatchObject({ state: 'pending', conversationId: 'chat', connectionId });
  expect(notify.requested).toHaveBeenCalledTimes(1);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.controller.watchedRepository('chat', 'owner/new-repo')).toEqual([]);
  // One operator approval extends the scope and the next scan registers it.
  await coverage.approve({
    id: card.id,
    signal: AbortSignal.timeout(5000),
    assertAuthorized: () => undefined,
  });
  expect(extend).toHaveBeenCalledTimes(1);
  const approvedAt = now;
  await tick(1_000);
  const [watched] = f.controller.watchedRepository('chat', 'owner/new-repo');
  expect(watched).toMatchObject({ lifecycle: 'watching' });
  expect(now - approvedAt).toBeLessThan(120_000);
  // Owned by the pushing chat, which is where its CI and Centaur wakes go.
  expect(
    f.store.prMonitor.read('ordinary:user', 'chat', watched!.subscriptionId).subscription,
  ).toMatchObject({ conversationId: 'chat', github: { owner: 'owner', name: 'new-repo', pr: 7 } });
  expect(coverage.forRepository('owner/new-repo')?.state).toBe('approved');
  expect(notify.requested).toHaveBeenCalledTimes(1);
  await discovery.close();
  await f.controller.close();
});
it('does not auto-watch without the owner login or exactly one matching read-only connection', async () => {
  const f = await fixture();
  const publish = () =>
    f.controller.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 });
  f.setConnectionIds([]);
  await expect(publish()).rejects.toThrow('connection_unavailable');
  // An unknown ID never matches.
  f.setConnectionIds([randomUUID()]);
  await expect(publish()).rejects.toThrow('connection_unavailable');
  // Two read-only connections allow the repository: refuse rather than guess.
  f.setConnectionIds([connectionId, f.secondConnectionId]);
  await expect(publish()).rejects.toThrow('connection_ambiguous');
  f.forgetOwner();
  await expect(publish()).rejects.toThrow('owner_login_unavailable');
  await expect(
    f.controller.autoRegister({ conversationId: 'chat', repository: 'not-a-repo', pr: 7 }),
  ).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.store.prMonitor.list('ordinary:user', 'chat')).toEqual([]);
  await f.controller.close();
});
it('coalesces identical concurrent registrations and charges only the three real foreground reads', async () => {
  const f = await fixture();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => f.controller.register(f.login, 'chat', f.input)),
  );
  expect(
    results.every((r) => r.projection.subscription.id === results[0].projection.subscription.id),
  ).toBe(true);
  expect(f.read).toHaveBeenCalledTimes(3);
  expect(f.store.githubReadQuota.inspect('github:42').charged).toBe(3);
  // Registration starts standing Watch once, however many retries coalesce.
  expect(results[0].projection.subscription.watch).toMatchObject({
    revision: 1,
    expiresAt: null,
  });
  await f.controller.close();
});
it('rejects a conflicting concurrent registration retry before another authenticated read', async () => {
  const f = await fixture();
  const original = f.read.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.read.mockImplementationOnce(async (...args) => {
    await gate;
    return original(...args);
  });
  const first = f.controller.register(f.login, 'chat', f.input);
  await expect(f.controller.register(f.login, 'chat', { ...f.input, pr: 8 })).rejects.toThrow(
    'request_conflict',
  );
  expect(f.read).toHaveBeenCalledTimes(1);
  release();
  await first;
  expect(f.store.githubReadQuota.inspect('github:42').charged).toBe(3);
  await f.controller.close();
});
it('fences mutable connection/execution state and durable logout before background reads', async () => {
  const f = await fixture();
  const registered = await f.controller.register(f.login, 'chat', f.input);
  const id = registered.projection.subscription.id;
  f.loseConnection();
  f.read.mockClear();
  await f.controller.reconcileDue();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.store.prMonitor.read('ordinary:user', 'chat', id).diagnostic?.code).toBe(
    'connection_unavailable',
  );
  f.store.revokeAuthSession(f.login);
  expect(() => f.controller.list(f.login, 'chat')).toThrow('authority_unavailable');
  await f.controller.close();
});
it('rejects caller execution replacement and host identity mismatch without creating a subscription', async () => {
  const f = await fixture();
  await expect(
    f.controller.register(f.login, 'chat', { ...f.input, expectedExecutionDigest: '0'.repeat(64) }),
  ).rejects.toThrow('execution_changed');
  expect(f.read).not.toHaveBeenCalled();
  f.read.mockResolvedValue({ status: 200, headers: {}, data: { id: 43, login: 'other' } } as never);
  await expect(f.controller.register(f.login, 'chat', f.input)).rejects.toThrow(
    'connection_unavailable',
  );
  expect(f.store.prMonitor.list('ordinary:user', 'chat')).toEqual([]);
  await f.controller.close();
});
it('freezes the reviewed execution while registration reads are in flight', async () => {
  const f = await fixture();
  f.read.mockImplementationOnce(async () => {
    f.execution.selectionRevision = 'changed-during-read';
    return { status: 200, headers: {}, data: { id: 42, login: 'owner' } } as never;
  });
  await expect(f.controller.register(f.login, 'chat', f.input)).rejects.toThrow(
    'execution_changed',
  );
  expect(f.store.prMonitor.list('ordinary:user', 'chat')).toEqual([]);
  await f.controller.close();
});
it('drains cancelled registration even when transport ignores abort', async () => {
  const f = await fixture();
  vi.useFakeTimers();
  f.read.mockImplementation(() => new Promise(() => undefined));
  let error = '';
  const pending = f.controller.register(f.login, 'chat', f.input).catch((e) => {
    error = e.message;
  });
  await vi.advanceTimersByTimeAsync(20001);
  // AbortSignal.timeout uses the native clock; close must also actively abort.
  const closing = f.controller.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(error).toBe('read_aborted');
  await pending;
  await closing;
  expect(f.store.prMonitor.list('ordinary:user', 'chat')).toEqual([]);
});
it('connects the real Access registration/consent routes to the existing scheduler without model delivery', async () => {
  const f = await fixture();
  const { registry, session } = capabilityFixture();
  session.sessionId = 'chat';
  session.ownedLocalAuthSessionId = f.login.id;
  const grants = new SessionCapabilityGrants(registry, undefined, f.controller.consent);
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.authSession = f.login;
    next();
  });
  app.use(
    '/api/sessions/:id/access-grants',
    createSessionCapabilityRouter({
      grants,
      monitor: f.controller,
      hasSession: (id) => id === 'chat',
    }),
  );
  const path = '/api/sessions/chat/access-grants';
  expect((await request(app).get(`${path}/pr-monitor`)).status).toBe(200);
  const post = (route: string, body: unknown) =>
    request(app)
      .post(`${path}${route}`)
      .set('Host', '127.0.0.1')
      .set('Origin', 'http://127.0.0.1')
      .set('X-Mitzo-Access-Intent', 'manage-grants')
      .send(body as object);
  // The manage intent is still required; a passphrase capability is not.
  expect(
    (
      await request(app)
        .post(`${path}/pr-monitor`)
        .set('Host', '127.0.0.1')
        .set('Origin', 'http://127.0.0.1')
        .send(f.input)
    ).status,
  ).toBe(403);
  expect(f.read).not.toHaveBeenCalled();
  // v008: registering starts standing read-only Watch with no reauthorisation.
  const created = await post('/pr-monitor', f.input);
  expect(created.status).toBe(201);
  const s = created.body.projection.subscription;
  expect(s).toMatchObject({ lifecycle: 'watching', watch: { revision: 1, expiresAt: null } });
  // Stop, then resume, each in one request with the same body shape.
  const stopped = await post(`/pr-watch/${s.id}/revoke`, {
    requestId: 'stop-http',
    expectedRevision: s.revision,
    expectedAuthorityRevision: 1,
  });
  expect(stopped.status).toBe(200);
  expect(stopped.body.revokedAt).not.toBeNull();
  const paused = f.store.prMonitor.read('ordinary:user', 'chat', s.id).subscription;
  expect(paused.lifecycle).toBe('paused');
  const watch = await post(`/pr-watch/${s.id}`, {
    requestId: 'watch-http',
    expectedRevision: paused.revision,
    expectedAuthorityRevision: 2,
  });
  expect(watch.status).toBe(201);
  expect(watch.body).toMatchObject({
    kind: 'pr-watch',
    revision: 3,
    revokedAt: null,
    expiresAt: null,
    issuer: { realm: 'standing', grantedBy: 'operator' },
  });
  // Retired request shapes are rejected rather than silently accepted.
  expect(
    (
      await post(`/pr-watch/${s.id}`, {
        requestId: 'old-shape',
        expectedRevision: paused.revision,
        expectedAuthorityRevision: 3,
        durationMinutes: 30,
      })
    ).status,
  ).toBe(400);
  const prompts = new SessionPromptStore(':memory:');
  const deliver = vi.fn();
  const service = new SessionPromptService(
    prompts,
    {
      authorized: () => true,
      inspect: async () => ({ busy: false }),
      deliver,
      receipt: () => 'absent',
      close: () => undefined,
    },
    f.controller,
  );
  try {
    await service.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(prompts.deliveries()).toEqual([]);
    const projection = await request(app).get(`${path}/pr-monitor`);
    expect(projection.body.subscriptions[0].refreshState).toBe('current');
    expect(projection.body.subscriptions[0].counters.modelTurns).toBe(0);
    f.loseExecution();
    vi.spyOn(grants, 'list').mockImplementation(() => {
      throw Error('live context unavailable');
    });
    const retained = await request(app).get(`${path}/pr-monitor`);
    expect(retained.status).toBe(200);
    expect(retained.body.executionDigest).toBeNull();
    expect(retained.body.executionAvailable).toBe(false);
    expect(retained.body.subscriptions[0].subscription.id).toBe(s.id);
    const revoked = await request(app)
      .post(`${path}/pr-watch/${s.id}/revoke`)
      .set('Host', '127.0.0.1')
      .set('Origin', 'http://127.0.0.1')
      .set('X-Mitzo-Access-Intent', 'manage-grants')
      .send({
        requestId: 'revoke-offline',
        expectedRevision: f.store.prMonitor.read('ordinary:user', 'chat', s.id).subscription
          .revision,
        expectedAuthorityRevision: 3,
      });
    expect(revoked.status).toBe(200);
    expect(f.store.prMonitor.read('ordinary:user', 'chat', s.id).subscription.lifecycle).toBe(
      'paused',
    );
    // Removal preparation only pauses (the removal can still be kept); the
    // removal's release makes the subscription terminal.
    await service.cancelSession('chat');
    expect(f.store.prMonitor.read('ordinary:user', 'chat', s.id).subscription.lifecycle).toBe(
      'paused',
    );
    await f.controller.stopConversation('chat', 'deleted');
    expect(f.store.prMonitor.read('ordinary:user', 'chat', s.id).subscription.lifecycle).toBe(
      'removed',
    );
  } finally {
    await service.drain();
    prompts.close();
  }
});
it('attaches the queue-owned wake receipt to list and registration projections, and omits it when the queue is absent', async () => {
  const receipt = {
    id: 'delivery',
    commandId: 'session-prompt:delivery',
    eventIds: ['e'.repeat(64)],
    headSha: head,
    generation: 1,
    state: 'delivered' as const,
    reason: null,
    createdAt: 1,
    updatedAt: 2,
  };
  let available = true;
  const deliveryReceipt = vi.fn(() => (available ? { delivery: receipt, wakes: 3 } : undefined));
  const f = await fixture(':memory:', { deliveryReceipt });
  const registered = await f.controller.register(f.login, 'chat', f.input);
  const id = registered.projection.subscription.id;
  expect(registered.projection).toMatchObject({ delivery: receipt, counters: { wakes: 3 } });
  expect(f.controller.list(f.login, 'chat')[0]).toMatchObject({
    delivery: receipt,
    counters: { wakes: 3, modelTurns: 0 },
  });
  expect(deliveryReceipt).toHaveBeenCalledWith(id);
  // All pull requests reads the same view as the per-chat list.
  expect(f.controller.overview(f.login, () => true).items[0]!.projection).toMatchObject({
    delivery: receipt,
    counters: { wakes: 3 },
  });
  available = false;
  const absent = f.controller.list(f.login, 'chat')[0]!;
  expect(absent).not.toHaveProperty('delivery');
  expect(absent.counters).not.toHaveProperty('wakes');
  await f.controller.close();
});

/** Several chats watching the same PR through one connection (revision 1). */
async function watchedInChats(f: Awaited<ReturnType<typeof fixture>>, chats: string[]) {
  const ids: Array<[string, string]> = [];
  for (const chat of chats) {
    f.store.upsertSession({ sessionId: chat });
    const registered = await f.controller.register(f.login, chat, {
      ...f.input,
      requestId: `register-${chat}`,
    });
    ids.push([chat, registered.projection.subscription.id]);
  }
  return ids;
}
/** Observe every due subscription (the store hands out two per tick). */
async function observeAll(f: Awaited<ReturnType<typeof fixture>>, rounds = 3) {
  for (let i = 0; i < rounds; i++) await f.controller.reconcileDue();
}
it('keeps every Watch on a connection live when a repository is added to it, and Renew still works', async () => {
  // The observer keeps the Date.now it was built with: mock it first.
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const ids = await watchedInChats(f, ['chat', 'chat2', 'chat3']);
  await observeAll(f);
  // The deploy-9 incident: one repository added to the shared connection.
  f.addRepository('owner/other');
  const result = f.controller.reconcileConnectionScope('scope_extended', connectionId);
  expect(result.repinned.sort()).toEqual(ids.map(([, id]) => id).sort());
  expect(result.refused).toEqual([]);
  expect(result.resumed).toEqual([]);
  for (const [chat, id] of ids) {
    const view = f.store.prMonitor.read('ordinary:user', chat, id);
    expect(view.subscription).toMatchObject({
      lifecycle: 'watching',
      github: { identityRevision: '2' },
      watch: { revision: 2 },
    });
    expect(f.store.prMonitor.authority(id, 'pr-watch')).toMatchObject({
      revision: 2,
      revokedAt: null,
      expiresAt: null,
      scope: { connectionId, connectionRevision: '2' },
    });
  }
  // Observation continues on the new revision.
  now += 20 * 60_000;
  f.read.mockClear();
  await observeAll(f);
  expect(f.read).toHaveBeenCalled();
  for (const [chat, id] of ids)
    expect(f.store.prMonitor.read('ordinary:user', chat, id)).toMatchObject({
      refreshState: 'current',
      diagnostic: null,
      subscription: { lifecycle: 'watching' },
    });
  // Renew is admitted under the current connection (no scope_changed).
  const [chat, id] = ids[0]!;
  const s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  expect(
    f.controller.consent.startStanding(f.login, {
      requestId: 'renew-after-add',
      conversationId: chat,
      subscriptionId: id,
      expectedRevision: s.revision,
      expectedAuthorityRevision: s.watch!.revision,
      grantedBy: 'operator',
    }),
  ).toMatchObject({ revision: 3, scope: { connectionRevision: '2' } });
  // Idempotent: nothing left to re-pin.
  expect(f.controller.reconcileConnectionScope('scope_extended', connectionId)).toEqual({
    repinned: [],
    resumed: [],
    refused: [],
  });
  await f.controller.close();
});
it('resumes a Watch stranded by an earlier repository addition at startup', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  // Added before this release (no re-pin): the next observation strands it.
  f.addRepository('owner/other');
  f.addRepository('owner/third');
  now += 20 * 60_000;
  await observeAll(f, 1);
  const stranded = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(stranded.subscription.lifecycle).toBe('unavailable');
  expect(stranded.diagnostic).toMatchObject({
    code: 'connection_unavailable',
    cause: 'connection_revision_changed',
  });
  // The UI names the cause instead of offering a Renew that cannot work, and
  // keeps Stop so the operator can still revoke the Watch.
  const lost = describePrMonitor(f.controller.cachedOverview(() => true)[0]!.projection, now);
  expect(lost.watch).toMatchObject({ state: 'unavailable', label: 'Connection changed' });
  expect(lost.watchAction.kind).toBe('stop');
  expect(lost.needsYouReason).toContain('Connections');
  const result = f.controller.reconcileConnectionScope('startup');
  expect(result).toEqual({ repinned: [id], resumed: [id], refused: [] });
  expect(f.store.prMonitor.read('ordinary:user', chat, id)).toMatchObject({
    diagnostic: null,
    failureCount: 0,
    subscription: { lifecycle: 'watching', github: { identityRevision: '3' } },
  });
  f.read.mockClear();
  await observeAll(f, 1);
  expect(f.read).toHaveBeenCalled();
  expect(f.store.prMonitor.read('ordinary:user', chat, id).refreshState).toBe('current');
  await f.controller.close();
});
// Incident pr-watch-dropped-on-connection-scope-change-2026-12-15: adding a
// repository stranded every Watch of the shared connection and the Merge queue
// closed the rows of PRs that were still open.
it('keeps an open PR’s Merge queue row through a repository addition, strand and re-pin', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const dir = mkdtempSync(join(tmpdir(), 'pr-watch-scope-queue-'));
  directories.push(dir);
  const seats = new SeatStore(join(dir, 'seats.db'), () => now);
  try {
    seats.seedDefaultSeats();
    seats.registerWorker({
      seatId: 'mitzo',
      chatId: 'chat',
      role: 'implementer',
      requestId: randomUUID(),
    });
    const feed = createSeatPrFeed({ seats });
    const f = await fixture(':memory:', { published: (view) => feed.observed(view) });
    const row = () => seats.ledger('mitzo', 'merge_queue').entries[0];
    const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
    await observeAll(f, 1);
    expect(row()?.data).toMatchObject({ ownerChatId: 'chat', pr: { number: 7 } });
    // The repository is added and an observation runs before the re-pin.
    f.addRepository('owner/other');
    now += 20 * 60_000;
    await observeAll(f, 1);
    expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe(
      'unavailable',
    );
    // The open PR keeps its row, as watch-lost and never gate-ready.
    expect(row()?.data).toMatchObject({ ownerChatId: 'chat', gateReady: false });
    expect(row()?.data.gateLabel).toMatch(/^PR Watch lost/);
    // The re-pin resumes it and the next observation restores the row.
    expect(f.controller.reconcileConnectionScope('scope_extended', connectionId)).toMatchObject({
      resumed: [id],
    });
    now += 20 * 60_000;
    await observeAll(f, 1);
    expect(row()?.data).toMatchObject({ ownerChatId: 'chat' });
    expect(row()?.data.gateLabel).not.toMatch(/^PR Watch lost/);
    await f.controller.close();
  } finally {
    seats.close();
  }
});
it('still refuses a Watch whose connection changed by more than an added repository', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  f.addRepository('owner/other');
  f.changeConnection('assign');
  const refused = f.controller.reconcileConnectionScope('startup');
  expect(refused).toEqual({
    repinned: [],
    resumed: [],
    refused: [{ subscriptionId: id, connectionId, reason: 'non_additive_change' }],
  });
  // A repeated reconcile (a startup retry) reports the same refusal once.
  const refusalWarnings = () =>
    prMonitorWarn.calls.filter(
      (c) => c.code === 'pr_watch_scope_repin_refused' && c.subscriptionId === id,
    );
  expect(refusalWarnings()).toHaveLength(1);
  expect(f.controller.reconcileConnectionScope('startup').refused).toHaveLength(1);
  expect(refusalWarnings()).toHaveLength(1);
  // An unaudited revision (a gap in the trail) is refused too.
  const g = await fixture();
  const [[gChat, gId]] = (await watchedInChats(g, ['chat'])) as [[string, string]];
  g.setScope(['owner/repo', 'owner/other']);
  expect(g.controller.reconcileConnectionScope('startup').refused).toEqual([
    { subscriptionId: gId, connectionId, reason: 'non_additive_change' },
  ]);
  expect(
    g.store.prMonitor.read('ordinary:user', gChat, gId).subscription.github.identityRevision,
  ).toBe('1');
  await g.controller.close();
  // The original strict check stands: observation stops and Renew is refused.
  now += 20 * 60_000;
  await observeAll(f, 1);
  const view = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(view.subscription).toMatchObject({
    lifecycle: 'unavailable',
    github: { identityRevision: '1' },
  });
  expect(() =>
    f.controller.consent.startStanding(f.login, {
      requestId: 'renew-after-change',
      conversationId: chat,
      subscriptionId: id,
      expectedRevision: view.subscription.revision,
      expectedAuthorityRevision: view.subscription.watch!.revision,
      grantedBy: 'operator',
    }),
  ).toThrow('connection_unavailable');
  expect(f.store.prMonitor.authority(id, 'pr-watch')!.scope.connectionRevision).toBe('1');
  // Stop stays available: the UI offers it, and revocation needs no connection.
  expect(
    describePrMonitor(f.controller.cachedOverview(() => true)[0]!.projection, now),
  ).toMatchObject({ watch: { label: 'Connection changed' }, watchAction: { kind: 'stop' } });
  f.controller.consent.revoke(f.login, {
    requestId: 'stop-after-change',
    conversationId: chat,
    subscriptionId: id,
    expectedRevision: view.subscription.revision,
    expectedAuthorityRevision: view.subscription.watch!.revision,
  });
  expect(f.store.prMonitor.authority(id, 'pr-watch')!.revokedAt).not.toBeNull();
  await f.controller.close();
});
it('re-pins a stopped Watch without resuming it, so Watch this PR works after a repository is added', async () => {
  const f = await fixture();
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  let s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  f.controller.consent.revoke(f.login, {
    requestId: 'stop',
    conversationId: chat,
    subscriptionId: id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: s.watch!.revision,
  });
  f.addRepository('owner/other');
  expect(f.controller.reconcileConnectionScope('scope_extended', connectionId)).toEqual({
    repinned: [id],
    resumed: [],
    refused: [],
  });
  s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  expect(s).toMatchObject({ lifecycle: 'paused', github: { identityRevision: '2' } });
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toMatchObject({
    revokedAt: expect.any(Number),
    scope: { connectionRevision: '2' },
  });
  expect(
    f.controller.consent.startStanding(f.login, {
      requestId: 'watch-again',
      conversationId: chat,
      subscriptionId: id,
      expectedRevision: s.revision,
      expectedAuthorityRevision: s.watch!.revision,
      grantedBy: 'operator',
    }),
  ).toMatchObject({ revokedAt: null, scope: { connectionRevision: '2' } });
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe('watching');
  await f.controller.close();
});

/** A further real sign-in of the same operator (another device). */
async function signIn(f: Awaited<ReturnType<typeof fixture>>) {
  return (await f.auth.authenticateToken((await f.auth.login('offline-passphrase'))!))!;
}
/** The Watch row as the PR Watch UI and the agent PrStatus tool render it. */
function watchState(f: Awaited<ReturnType<typeof fixture>>, now = Date.now()) {
  return describePrMonitor(f.controller.cachedOverview(() => true)[0]!.projection, now).watch;
}
type Login = Awaited<ReturnType<typeof fixture>>['login'];
it('renews a standing Watch whose sign-in ended under a current sign-in of the same operator, with no operator card', async () => {
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  const before = f.store.prMonitor.authority(id, 'pr-watch')!;
  expect(before.issuer).toMatchObject({ realm: 'standing', authSessionId: f.login.id });
  // The chat's own sign-in ends (expiry, logout on that device, rotation).
  f.auth.revokeAuthSession(f.login);
  expect(watchState(f)).toMatchObject({ state: 'expired', label: 'Expired' });
  // Nobody signed in yet: it waits, says why once, and changes nothing.
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'owner_login_unavailable' }],
  });
  f.controller.renewWatches();
  expect(
    prMonitorWarn.calls.filter(
      (c) => c.code === 'pr_watch_renew_waiting' && c.subscriptionId === id,
    ),
  ).toHaveLength(1);
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(before);
  // Only an authenticated operator login (the verified `user` subject) counts:
  // a session that the auth owner never authenticated is refused.
  signedIn.login = { id: 'forged-or-other-subject', expiresAt: Date.now() + 3_600_000 };
  expect(f.controller.renewWatches().waiting).toEqual([
    { subscriptionId: id, reason: 'owner_login_unavailable' },
  ]);
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(before);
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([]);
  // The operator signs in again (any device): the Watch follows that sign-in.
  const current = await signIn(f);
  signedIn.login = current;
  const s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  expect(f.controller.renewWatches()).toEqual({ rebound: [id], resumed: [], waiting: [] });
  const after = f.store.prMonitor.authority(id, 'pr-watch')!;
  expect(after).toEqual({
    ...before,
    revision: before.revision + 1,
    issuer: { ...before.issuer, authSessionId: current.id, authExpiresAt: current.expiresAt },
  });
  // Audited durably with the Watch, both logins and the reason, and logged
  // with hashed login references (never the session IDs).
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([
    {
      kind: 'watch_renewed',
      subscriptionId: id,
      conversationId: chat,
      authorityId: before.id,
      fromRevision: before.revision,
      toRevision: after.revision,
      reason: 'login_revoked',
      trigger: 'tick',
      fromIssuer: before.issuer,
      toIssuer: after.issuer,
      fromExpiresAt: null,
      scope: before.scope,
      at: expect.any(Number),
    },
  ]);
  const renewedLog = prMonitorWarn.calls.find(
    (c) => c.code === 'pr_watch_renewed' && c.subscriptionId === id,
  );
  expect(renewedLog).toMatchObject({
    level: 'info',
    reason: 'login_revoked',
    trigger: 'tick',
    fromLoginRef: authLoginRef(f.login.id),
    toLoginRef: authLoginRef(current.id),
    authorityId: before.id,
    fromRevision: before.revision,
    toRevision: after.revision,
  });
  expect(JSON.stringify(renewedLog)).not.toContain(current.id);
  const renewed = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(renewed.subscription).toMatchObject({
    lifecycle: 'watching',
    watch: { id: before.id, revision: after.revision },
    revision: s.revision + 1,
  });
  // Same scope, same baseline: evidence and pending events are kept, so the
  // wakes that were blocked are delivered under the new watch revision.
  expect(renewed.baselinePending).toBe(false);
  expect(watchState(f)).toMatchObject({ state: 'on' });
  // Idempotent.
  expect(f.controller.renewWatches()).toEqual({ rebound: [], resumed: [], waiting: [] });
  await f.controller.close();
});
it('prefers the chat’s own current sign-in when renewing a Watch', async () => {
  const logins: { chat?: Login; newest?: Login } = {};
  const f = await fixture(':memory:', {
    operatorLogin: () => logins.newest,
    ownerLogin: () => logins.chat,
  });
  const [[, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  f.auth.revokeAuthSession(f.login);
  const own = await signIn(f);
  logins.chat = own;
  logins.newest = await signIn(f);
  expect(f.controller.renewWatches().rebound).toEqual([id]);
  expect(f.store.prMonitor.authority(id, 'pr-watch')!.issuer.authSessionId).toBe(own.id);
  await f.controller.close();
});
it('never renews a stopped Watch or a Watch whose connection changed', async () => {
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  signedIn.login = await signIn(f);
  const [[chat, id], [chat2, id2]] = (await watchedInChats(f, ['chat', 'chat2'])) as [
    [string, string],
    [string, string],
  ];
  const s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  f.controller.consent.revoke(f.login, {
    requestId: 'stop',
    conversationId: chat,
    subscriptionId: id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: s.watch!.revision,
  });
  const stopped = f.store.prMonitor.authority(id, 'pr-watch');
  f.auth.revokeAuthSession(f.login);
  // A connection change other than an added repository is the operator's.
  f.changeConnection('assign');
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id2, reason: 'connection_unavailable' }],
  });
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(stopped);
  expect(f.store.prMonitor.authority(id2, 'pr-watch')!.issuer.authSessionId).toBe(f.login.id);
  expect(f.store.prMonitor.read('ordinary:user', chat2, id2).subscription.lifecycle).toBe(
    'watching',
  );
  await f.controller.close();
});
it('resumes a Watch parked by a transient connection outage by itself, with a bounded backoff', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  f.setConnectionStatus('unverified');
  now += 20 * 60_000;
  await observeAll(f, 1);
  const parked = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(parked.subscription.lifecycle).toBe('unavailable');
  expect(parked.diagnostic).toMatchObject({ code: 'connection_unavailable' });
  // The next recovery check is scheduled and visible, never "no next refresh".
  expect(parked.subscription.nextRefreshAt).toBe(now + 60_000);
  expect(parked.diagnostic!.nextRefreshAt).toBe(now + 60_000);
  // While a check is scheduled, the view says it resumes by itself.
  expect(watchState(f, now)).toMatchObject({
    label: 'Connection unavailable',
    detail: expect.stringContaining('resumes by itself'),
  });
  expect(f.controller.renewWatches().waiting).toEqual([]);
  // Still down at the check: it waits, says why, and moves the next check
  // forward, so it is never displayed as due when nothing will run.
  now += 60_000;
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'connection_unavailable' }],
  });
  const deferred = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(deferred.subscription.nextRefreshAt).toBe(now + 60_000);
  expect(deferred.diagnostic).toMatchObject({
    code: 'connection_unavailable',
    nextRefreshAt: now + 60_000,
  });
  expect(deferred.failureCount).toBe(1);
  expect(f.controller.renewWatches().waiting).toEqual([]);
  // The connection is back on the same revision, at the next check.
  now += 60_000;
  f.setConnectionStatus('active');
  expect(f.controller.renewWatches().resumed).toEqual([id]);
  expect(f.store.prMonitor.read('ordinary:user', chat, id)).toMatchObject({
    diagnostic: null,
    subscription: { lifecycle: 'watching', nextRefreshAt: now },
  });
  f.read.mockClear();
  await observeAll(f, 1);
  expect(f.read).toHaveBeenCalled();
  expect(f.store.prMonitor.read('ordinary:user', chat, id)).toMatchObject({
    refreshState: 'current',
    failureCount: 0,
    subscription: { lifecycle: 'watching' },
  });
  await f.controller.close();
});
it('backs off a Watch whose connection keeps failing, up to 30 minutes', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  // The backoff (and the day after it) outlasts a one-hour login.
  const f = await fixture(':memory:', {}, { maxAgeHours: 7 * 24 });
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  // The connection looks usable, but the authenticated identity check fails.
  f.read.mockImplementation(async (endpoint: string, _signal: AbortSignal, current: () => void) => {
    current();
    throw Error('connection_unavailable');
  });
  now += 20 * 60_000;
  const delays: number[] = [];
  for (let i = 0; i < 7; i++) {
    await observeAll(f, 1);
    const view = f.store.prMonitor.read('ordinary:user', chat, id);
    expect(view.subscription.lifecycle).toBe('unavailable');
    delays.push(view.subscription.nextRefreshAt! - now);
    // Before the backoff: nothing resumes.
    expect(f.controller.renewWatches().resumed).toEqual([]);
    now = view.subscription.nextRefreshAt!;
    expect(f.controller.renewWatches().resumed).toEqual([id]);
  }
  expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]);
  // PR_MONITOR_AUTO_RESUME_LIMIT (8) failed reads: no further automatic
  // retries (each costs a GitHub read), shown honestly as not scheduled.
  f.read.mockClear();
  await observeAll(f, 1);
  const exhausted = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(exhausted).toMatchObject({
    failureCount: 8,
    subscription: { lifecycle: 'unavailable', nextRefreshAt: null },
    diagnostic: { code: 'connection_unavailable', nextRefreshAt: null },
  });
  // The view no longer promises an automatic resume: it names Renew and the
  // chat's next push instead.
  const shown = watchState(f, now);
  expect(shown).toMatchObject({ state: 'unavailable', label: 'Connection unavailable' });
  expect(shown.detail).toContain('stopped retrying');
  expect(shown.detail).toContain('Renew resumes it');
  expect(shown.detail).not.toContain('resumes by itself');
  now += 24 * 3_600_000;
  expect(f.controller.renewWatches()).toEqual({ rebound: [], resumed: [], waiting: [] });
  await observeAll(f, 1);
  expect(f.read).toHaveBeenCalledTimes(1);
  // The chat's agent pushing the PR again resumes it once.
  await f.controller.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 });
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe('watching');
  await f.controller.close();
});
it('stops scheduling checks for a parked Watch whose connection changed by more than an added repository', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  f.setConnectionStatus('unverified');
  now += 20 * 60_000;
  await observeAll(f, 1);
  f.setConnectionStatus('active');
  f.changeConnection('assign');
  now += 60_000;
  expect(f.controller.renewWatches().waiting).toEqual([
    { subscriptionId: id, reason: 'connection_unavailable' },
  ]);
  const view = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(view.subscription).toMatchObject({ lifecycle: 'unavailable', nextRefreshAt: null });
  expect(view.diagnostic).toMatchObject({
    code: 'connection_unavailable',
    cause: 'connection_revision_changed',
    nextRefreshAt: null,
  });
  // The view agrees: Renew cannot resume it; review it in Connections or stop.
  expect(watchState(f, now)).toMatchObject({ state: 'unavailable', label: 'Connection changed' });
  // No check is pending, so later passes do nothing and report nothing new
  // (within the fixture login's lifetime).
  now += 10 * 60_000;
  expect(f.controller.renewWatches()).toEqual({ rebound: [], resumed: [], waiting: [] });
  await f.controller.close();
});
it('waits for a connection change in progress, and never renews a Watch with a Stop in progress', async () => {
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  const next = await signIn(f);
  signedIn.login = next;
  const [[chat, id], [chat2, id2]] = (await watchedInChats(f, ['chat', 'chat2'])) as [
    [string, string],
    [string, string],
  ];
  // Stop begun but not completed (its second write failed).
  const s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  f.store.prMonitor.beginWatchRevocation({
    requestId: 'stop-in-progress',
    fingerprint: 'stop-in-progress',
    operatorId: 'ordinary:user',
    conversationId: chat,
    subscriptionId: id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: s.watch!.revision,
    assertCurrent: () => undefined,
  });
  const stopping = f.store.prMonitor.authority(id, 'pr-watch');
  f.auth.revokeAuthSession(f.login);
  f.setConnectionBusy(true);
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id2, reason: 'connection_busy' }],
  });
  f.setConnectionBusy(false);
  expect(f.controller.renewWatches()).toEqual({ rebound: [id2], resumed: [], waiting: [] });
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(stopping);
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe('paused');
  expect(f.store.prMonitor.authority(id2, 'pr-watch')!.issuer.authSessionId).toBe(next.id);
  expect(f.store.prMonitor.read('ordinary:user', chat2, id2).subscription.lifecycle).toBe(
    'watching',
  );
  await f.controller.close();
});
it('leaves a former owner’s lapsed Watch alone while another chat holds a live Watch on the same PR', async () => {
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  // The PR moved: a new owner chat watches it under a newer login.
  const newer = await signIn(f);
  signedIn.login = newer;
  f.store.upsertSession({ sessionId: 'owner2' });
  const moved = await f.controller.register(newer, 'owner2', {
    ...f.input,
    requestId: 'register-owner2',
  });
  const id2 = moved.projection.subscription.id;
  f.auth.revokeAuthSession(f.login);
  const lapsed = f.store.prMonitor.authority(id, 'pr-watch');
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'covered_by_other_chat' }],
  });
  f.controller.renewWatches();
  expect(
    prMonitorWarn.calls.filter(
      (c) => c.code === 'pr_watch_renew_skipped_covered' && c.subscriptionId === id,
    ),
  ).toEqual([
    expect.objectContaining({
      level: 'info',
      coveredBySubscriptionId: id2,
      coveredByConversationId: 'owner2',
    }),
  ]);
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(lapsed);
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([]);
  // The former owner's own publish or push reclaims it.
  await f.controller.autoRegister({ conversationId: chat, repository: 'owner/repo', pr: 7 });
  expect(f.store.prMonitor.authority(id, 'pr-watch')!.issuer.authSessionId).toBe(newer.id);
  await f.controller.close();
});
it('schedules a recovery check for a Watch parked before recovery checks existed, and resumes it', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  f.setConnectionStatus('unverified');
  now += 20 * 60_000;
  await observeAll(f, 1);
  // Parked by the previous release: its fail() never scheduled a check.
  (
    f.store.prMonitor as unknown as {
      db: { prepare(sql: string): { run(...args: unknown[]): unknown } };
    }
  ).db
    .prepare(
      `UPDATE pr_monitor_subscriptions SET data=json_set(data,
         '$.subscription.nextRefreshAt', json('null'),
         '$.diagnostic.nextRefreshAt', json('null')) WHERE id=?`,
    )
    .run(id);
  const legacy = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(legacy).toMatchObject({
    failureCount: 1,
    subscription: { lifecycle: 'unavailable', nextRefreshAt: null },
    diagnostic: { code: 'connection_unavailable', nextRefreshAt: null },
  });
  // Still down at the first pass: it gets a scheduled check (never left unscheduled).
  now += 60_000;
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'connection_unavailable' }],
  });
  const scheduled = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(scheduled.subscription.nextRefreshAt).toBe(now + 60_000);
  expect(scheduled.diagnostic).toMatchObject({ nextRefreshAt: now + 60_000 });
  expect(watchState(f, now).detail).toContain('resumes by itself');
  // Back at that check: it resumes by itself.
  now += 60_000;
  f.setConnectionStatus('active');
  expect(f.controller.renewWatches().resumed).toEqual([id]);
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe('watching');
  await f.controller.close();
});
it('still checks and resumes a former owner’s parked connection while another chat covers the PR, without renewing its login', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  // The former owner's Watch is parked by an outage ...
  f.setConnectionStatus('unverified');
  now += 20 * 60_000;
  await observeAll(f, 1);
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription).toMatchObject({
    lifecycle: 'unavailable',
    nextRefreshAt: now + 60_000,
  });
  // ... then the PR moves to a new owner chat, watching under a newer login,
  // and the former owner's login lapses.
  f.setConnectionStatus('active');
  const newer = await signIn(f);
  signedIn.login = newer;
  f.store.upsertSession({ sessionId: 'owner2' });
  const moved = await f.controller.register(newer, 'owner2', {
    ...f.input,
    requestId: 'register-owner2',
  });
  expect(moved.projection.subscription.lifecycle).toBe('watching');
  f.auth.revokeAuthSession(f.login);
  const lapsed = f.store.prMonitor.authority(id, 'pr-watch');
  // Due while the connection is down again: covered skips the renewal, but
  // the check moves forward instead of staying in the past ('Due now').
  f.setConnectionStatus('unverified');
  now += 60_000;
  const down = f.controller.renewWatches();
  expect(down.rebound).toEqual([]);
  expect(down.waiting).toContainEqual({ subscriptionId: id, reason: 'connection_unavailable' });
  const deferred = f.store.prMonitor.read('ordinary:user', chat, id);
  expect(deferred.subscription.nextRefreshAt).toBe(now + 60_000);
  expect(deferred.diagnostic).toMatchObject({ nextRefreshAt: now + 60_000 });
  // Not due yet: only reported as covered, nothing changes.
  expect(f.controller.renewWatches().waiting).toContainEqual({
    subscriptionId: id,
    reason: 'covered_by_other_chat',
  });
  expect(f.store.prMonitor.read('ordinary:user', chat, id)).toEqual(deferred);
  // Back at the check: the connection resumes; the lapsed login stays lapsed.
  now += 60_000;
  f.setConnectionStatus('active');
  const back = f.controller.renewWatches();
  expect(back.resumed).toContain(id);
  expect(back.rebound).toEqual([]);
  expect(back.waiting).toContainEqual({ subscriptionId: id, reason: 'covered_by_other_chat' });
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe('watching');
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(lapsed);
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([]);
  await f.controller.close();
});
it('keeps renewing the other Watches when one renewal fails, and reports that failure once', async () => {
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  signedIn.login = await signIn(f);
  const [[, id], [, id2]] = (await watchedInChats(f, ['chat', 'chat2'])) as [
    [string, string],
    [string, string],
  ];
  f.auth.revokeAuthSession(f.login);
  // The first read of one Watch fails (before any other check), so the
  // outcome does not depend on the order the two Watches are visited in.
  const find = f.store.prMonitor.find.bind(f.store.prMonitor);
  const spy = vi
    .spyOn(f.store.prMonitor, 'find')
    .mockImplementation((operatorId, conversationId, subscriptionId) => {
      if (subscriptionId === id) throw Error('disk_io');
      return find(operatorId, conversationId, subscriptionId);
    });
  const failures = () =>
    prMonitorWarn.calls.filter(
      (c) => c.code === 'pr_watch_renew_failed' && c.subscriptionId === id,
    );
  expect(f.controller.renewWatches()).toEqual({
    rebound: [id2],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'renew_failed' }],
  });
  expect(f.controller.renewWatches().waiting).toEqual([
    { subscriptionId: id, reason: 'renew_failed' },
  ]);
  expect(failures()).toEqual([
    expect.objectContaining({ level: 'error', cause: 'disk_io', errorName: 'Error' }),
  ]);
  spy.mockRestore();
  // Both chats watch the same PR, and the other one now holds a live Watch.
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'covered_by_other_chat' }],
  });
  await f.controller.close();
});
it('reports an unexpected connection-port failure as a renewal failure, not an outage, and changes nothing', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', { operatorLogin: () => signedIn.login });
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  await observeAll(f, 1);
  // Parked by a transient outage and now due for its check ...
  f.setConnectionStatus('unverified');
  now += 20 * 60_000;
  await observeAll(f, 1);
  f.setConnectionStatus('active');
  now += 60_000;
  // ... and lapsed, with a current sign-in of the same operator available.
  signedIn.login = await signIn(f);
  f.auth.revokeAuthSession(f.login);
  const snapshot = () => ({
    authority: f.store.prMonitor.authority(id, 'pr-watch'),
    view: f.store.prMonitor.find('ordinary:user', chat, id),
  });
  const before = snapshot();
  expect(before.view!.subscription.lifecycle).toBe('unavailable');
  // The connection port throws a store I/O error carrying free text.
  const io = Object.assign(new Error('disk I/O error at /private/path/mitzo.db'), {
    code: 'SQLITE_IOERR',
  });
  io.name = 'SqliteError';
  f.setConnectionFailure(io);
  const logged = prMonitorWarn.calls.length;
  expect(f.controller.renewWatches()).toEqual({
    rebound: [],
    resumed: [],
    waiting: [{ subscriptionId: id, reason: 'renew_failed' }],
  });
  // Sanitized structured diagnostic: class and stable code, never the text.
  const calls = prMonitorWarn.calls.slice(logged);
  const failures = calls.filter(
    (c) => c.code === 'pr_watch_renew_failed' && c.subscriptionId === id,
  );
  expect(failures).toEqual([
    expect.objectContaining({
      level: 'error',
      stage: 'renew',
      errorName: 'SqliteError',
      errorCode: 'SQLITE_IOERR',
      cause: 'unexpected_error',
      conversationId: chat,
    }),
  ]);
  expect(JSON.stringify(failures)).not.toContain('/private/path');
  // Not misreported as an outage: no wait logged, no authority change, and
  // the parked Watch's next check is not deferred.
  expect(calls.filter((c) => c.code === 'pr_watch_renew_waiting')).toEqual([]);
  expect(snapshot()).toEqual(before);
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([]);
  // Once the port recovers, the next pass renews and resumes as usual.
  f.setConnectionFailure(undefined);
  expect(f.controller.renewWatches()).toEqual({ rebound: [id], resumed: [id], waiting: [] });
  await f.controller.close();
});
it('turns an expired legacy time-boxed Watch into a standing Watch only when its chat pushes the PR again', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture(':memory:', { operatorLogin: () => undefined });
  const [[chat, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  let s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  // Before v008 a Watch was time-boxed consent (at most 8 hours).
  f.controller.consent.issue(f.login, {
    requestId: 'legacy',
    conversationId: chat,
    subscriptionId: id,
    expectedRevision: s.revision,
    expectedAuthorityRevision: s.watch!.revision,
    durationMinutes: 1,
    reviewedScope: f.store.prMonitor.authority(id, 'pr-watch')!.scope,
  });
  await observeAll(f, 1);
  now += 2 * 60_000;
  await observeAll(f, 1);
  expect(f.store.prMonitor.read('ordinary:user', chat, id).subscription.lifecycle).toBe(
    'unavailable',
  );
  expect(watchState(f, now)).toMatchObject({ label: 'Expired' });
  const legacy = f.store.prMonitor.authority(id, 'pr-watch')!;
  // The passive tick never extends the operator's explicitly bounded consent.
  expect(f.controller.renewWatches()).toEqual({ rebound: [], resumed: [], waiting: [] });
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toEqual(legacy);
  // The chat's agent publishing or pushing the PR again is the same trigger
  // that starts a standing Watch on a new PR (v008).
  await expect(
    f.controller.autoRegister({ conversationId: chat, repository: 'owner/repo', pr: 7 }),
  ).resolves.toEqual({ subscriptionId: id, started: false });
  expect(f.store.prMonitor.authority(id, 'pr-watch')).toMatchObject({
    id: legacy.id,
    revision: legacy.revision + 1,
    scope: legacy.scope,
    expiresAt: null,
    revokedAt: null,
    issuer: {
      realm: 'standing',
      subject: 'pr-owner-chat',
      grantedBy: 'agent-publish',
      authSessionId: f.login.id,
    },
  });
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([
    expect.objectContaining({
      reason: 'legacy_time_box_expired',
      trigger: 'agent_activity',
      fromIssuer: legacy.issuer,
      fromExpiresAt: legacy.expiresAt,
    }),
  ]);
  s = f.store.prMonitor.read('ordinary:user', chat, id).subscription;
  expect(s).toMatchObject({ lifecycle: 'watching', watch: { expiresAt: null } });
  await observeAll(f, 1);
  expect(f.store.prMonitor.read('ordinary:user', chat, id).refreshState).toBe('current');
  expect(watchState(f, now)).toMatchObject({ state: 'on' });
  await f.controller.close();
});
it('renews a lapsed Watch when the chat’s agent publishes or pushes its PR again', async () => {
  const signedIn: { login?: Login } = {};
  const f = await fixture(':memory:', {
    operatorLogin: () => signedIn.login,
    // The chat still runs under the sign-in that ended.
    ownerLogin: () => undefined,
  });
  const [[, id]] = (await watchedInChats(f, ['chat'])) as [[string, string]];
  f.auth.revokeAuthSession(f.login);
  const next = await signIn(f);
  signedIn.login = next;
  await expect(
    f.controller.autoRegister({ conversationId: 'chat', repository: 'owner/repo', pr: 7 }),
  ).resolves.toEqual({ subscriptionId: id, started: false });
  expect(f.store.prMonitor.authority(id, 'pr-watch')!.issuer.authSessionId).toBe(next.id);
  expect(f.store.prMonitor.authorityAudit(id)).toEqual([
    expect.objectContaining({ reason: 'login_revoked', trigger: 'agent_activity' }),
  ]);
  await f.controller.close();
});
