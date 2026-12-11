import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PrMonitorSubscription, AccountBinding } from '@mitzo/protocol';
import type { SessionRegistry } from '@mitzo/harness';
import type { EventStore } from './event-store.js';
import type { ConnectionStore } from './connections-store.js';
import { createPrMonitorController } from './pr-monitor-controller.js';
import { createPrMonitorDelivery } from './pr-monitor-delivery.js';
import {
  createPrBranchDiscovery,
  readPushedBranches,
  type PrBranchDiscoveryPorts,
} from './pr-monitor-branch-discovery.js';
import { createPrWatchCoverage, type PrWatchCoveragePorts } from './pr-watch-coverage.js';
import { createLogger } from './logger.js';

const log = createLogger('pr-monitor');

class PrMonitorTransient extends Error {}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Reuse the retained ordinary admission as a read fence, never as permission to
 * reopen a stopped chat or start a provider. No attached browser is required. */
export function readPrMonitorExecution(
  store: EventStore,
  registry: SessionRegistry,
  accounts: { resume(binding: AccountBinding): AccountBinding },
  id: string,
): PrMonitorSubscription['execution'] {
  try {
    store.removals.assertAdmissible(id);
    const meta = store.getSession(id),
      binding = store.getSessionRuntimeBinding(id),
      admission = store.getLatestOrdinaryCommandAdmission(id);
    const live = registry.findBySessionId(id);
    // A turn in flight keeps its admission reserved/uncertain until it completes.
    // That is the normal state while working on the PR in this chat: retry later
    // instead of ending the Watch.
    if (
      meta &&
      !meta.isHidden &&
      admission &&
      (admission.state === 'reserved' || admission.state === 'uncertain')
    )
      throw new PrMonitorTransient('conversation_busy');
    if (
      !meta ||
      meta.isHidden ||
      meta.sessionType === 'symposium' ||
      meta.symposiumConfig ||
      !meta.accountBinding ||
      binding?.version !== 2 ||
      !admission ||
      admission.state !== 'consumed' ||
      !isDeepStrictEqual(binding, admission.binding) ||
      meta.mode !== admission.selection.permission.mode ||
      meta.cwd !== admission.workspace.cwd ||
      (meta.ordinaryWorkspaceId ?? meta.repositoryWorkspaceId) !==
        admission.workspace.workspaceId ||
      (!live && meta.closedBy === 'user') ||
      (live && (registry.isUserClose(live.clientId) || registry.isClosingOut(live.clientId)))
    )
      throw Error('conversation_unavailable');
    const account = accounts.resume(meta.accountBinding);
    if (
      account.accountId !== binding.account.accountId ||
      account.provider !== binding.account.provider ||
      account.profileRevision !== binding.account.profileRevision
    )
      throw Error('conversation_unavailable');
    return {
      binding: structuredClone(binding),
      workspaceId: admission.workspace.workspaceId,
      selectionRevision: digest(admission.selection),
      profileRevision: digest(admission.selection.agent),
    };
  } catch (error) {
    if (error instanceof PrMonitorTransient) throw Error(error.message, { cause: error });
    throw Error('conversation_unavailable', { cause: error });
  }
}
type ControllerOptions = Parameters<typeof createPrMonitorController>[0];
export function createApplicationPrMonitor(options: {
  eventStore: EventStore;
  registry: SessionRegistry;
  accounts(): { resume(binding: AccountBinding): AccountBinding };
  connections(): { store: ConnectionStore } | null;
  auth: ControllerOptions['auth'];
  read: ControllerOptions['read'];
  eligibleAuthors: ControllerOptions['eligibleAuthors'];
  centaurStatusLogin?: ControllerOptions['centaurStatusLogin'];
  /** Each published observation (seat merge-queue feed). */
  published?: ControllerOptions['published'];
  /** Delivery receipts from the ordinary prompt queue, when it is running. */
  deliveryReceipt?: ControllerOptions['deliveryReceipt'];
  /** Current authenticated operator login by ID (agent-publish auto-start). */
  operatorSession?(id: string): ReturnType<NonNullable<ControllerOptions['ownerLogin']>>;
  /** Pushed-branch reader for a chat directory (tests substitute git). */
  pushedBranches?: PrBranchDiscoveryPorts['pushedBranches'];
  /** Add one repository to a read-only GitHub connection (the audited
   * additive Connections operation). Absent: approval cards are not raised. */
  extendConnection?: PrWatchCoveragePorts['extend'];
  /** Approval card notices (Needs you, push). */
  coverageNotices?: PrWatchCoveragePorts['notify'];
  now?(): number;
}) {
  const execution = (id: string) =>
    readPrMonitorExecution(options.eventStore, options.registry, options.accounts(), id);
  const controller = createPrMonitorController({
    ...options,
    // The chat's own operator login: the live ordinary runtime owner, else the
    // login that owns the local session. Never a new identity.
    ownerLogin: (conversationId) => {
      const session = options.registry.findBySessionId(conversationId)?.session;
      const id = session?.ordinaryRuntimeOwner?.authSessionId ?? session?.ownedLocalAuthSessionId;
      return id ? options.operatorSession?.(id) : undefined;
    },
    // Only read-only GitHub connections are PR Watch candidates.
    connectionIds: () =>
      options
        .connections()
        ?.store.list('operator')
        .filter((c) => c.templateId === 'github-readonly' && c.archivedAt === null)
        .map((c) => c.id) ?? [],
    connectionUnfenced: (id) => options.connections()?.store.get(id) ?? undefined,
    conversationAccountId: (id) =>
      options.eventStore.getSessionRuntimeBinding(id)?.account.accountId,
    execution,
    connection: (id) => {
      const runtime = options.connections();
      if (!runtime) return undefined;
      // A pending assignment, probe or candidate is a change in progress, not a
      // lost connection: retry later rather than ending the Watch.
      if (
        runtime.store.pendingAssignments().some((r) => r.connectionId === id) ||
        runtime.store.pendingProbes().some((r) => r.connectionId === id) ||
        runtime.store.candidates().some((r) => r.connectionId === id)
      )
        throw Error('connection_busy');
      return runtime.store.get(id) ?? undefined;
    },
    connectionAudit: (id) => options.connections()?.store.audit(id) ?? [],
  });
  /** Watches stranded by an earlier additive scope change (before this
   * release, or a restart between the change and its re-pin) resume once the
   * connection store is available. Retried while a connection is mid-change. */
  let startupScopeReconciled = false;
  const reconcileStartupScope = () => {
    if (startupScopeReconciled || !options.connections()) return;
    const result = controller.reconcileConnectionScope('startup');
    startupScopeReconciled = !result.refused.some((r) => r.reason === 'connection_busy');
    log.info('PR Watch connection pins reconciled', {
      stage: 'scope_repin',
      code: 'pr_watch_scope_reconciled',
      trigger: 'startup',
      repinned: result.repinned.length,
      resumed: result.resumed.length,
      refused: result.refused.length,
      complete: startupScopeReconciled,
    });
  };
  // One operator approval per repository the read-only connection omits.
  const extend = options.extendConnection;
  const coverage = createPrWatchCoverage({
    store: options.eventStore.prWatchCoverage,
    coverage: (conversationId, repository) =>
      controller.repositoryCoverage(conversationId, repository),
    extend: (input) => {
      if (!extend) throw Error('connections_unavailable');
      return extend(input);
    },
    notify: options.coverageNotices,
    covered: (repository) => discovery.retryRepository(repository),
    now: options.now,
  });
  // Route-agnostic auto-Watch for branches the chat pushed natively (git/gh,
  // TaskExecution) as well as through the managed publisher.
  const discovery = createPrBranchDiscovery({
    liveChats: () =>
      typeof options.registry.getActiveSessions === 'function'
        ? options.registry
            .getActiveSessions()
            .flatMap((s) => (s.sessionId ? [{ conversationId: s.sessionId, cwd: s.cwd }] : []))
        : [],
    eligible: (id) => {
      const meta = options.eventStore.getSession(id);
      return Boolean(
        meta && !meta.isHidden && meta.sessionType !== 'symposium' && !meta.symposiumConfig,
      );
    },
    pushedBranches: options.pushedBranches ?? readPushedBranches,
    watched: (id, repository) => controller.watchedRepository(id, repository),
    refreshSoon: (id, subscriptionId) => controller.refreshSoon(id, subscriptionId),
    discover: (input) => controller.discoverBranch(input),
    ...(extend
      ? {
          requestCoverage: (input: {
            conversationId: string;
            repository: string;
            headSha: string;
          }) => void coverage.request(input),
        }
      : {}),
    covered: (repository) => coverage.satisfied(repository),
    ...(options.now ? { now: options.now } : {}),
  });
  const observe = controller.reconcileDue;
  const closeController = controller.close;
  return Object.assign(controller, {
    discovery,
    coverage,
    /** One passive tick: expire overdue approval cards, start a (coalesced,
     * self-throttled) branch scan without letting it delay due observations,
     * then observe what is due. */
    reconcileDue: async () => {
      try {
        reconcileStartupScope();
      } catch (error) {
        startupScopeReconciled = true; // Logged once; never retried every tick.
        log.error('PR Watch connection pins could not be reconciled', {
          stage: 'scope_repin',
          code: 'pr_watch_scope_reconcile_failed',
          trigger: 'startup',
          cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
        });
      }
      try {
        coverage.sweep();
      } catch (error) {
        log.warn('PR Watch approval sweep failed', {
          stage: 'coverage',
          code: 'pr_watch_coverage_sweep_failed',
          cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
        });
      }
      void discovery.tick();
      await observe();
    },
    close: async () => {
      await discovery.close();
      await closeController();
    },
    wakes: createPrMonitorDelivery({
      store: options.eventStore.prMonitor,
      execution,
      hasPersistentRevocationAuthority: () => options.auth.hasPersistentRevocationAuthority(),
      isLoginCurrent: (auth) => options.auth.isLoginCurrent(auth),
      // Reuse the consent owner's fence; never a second scope implementation.
      fence: (conversationId, subscriptionId, terminal) =>
        controller.consent.capture(conversationId, subscriptionId, terminal)(),
    }),
  });
}
