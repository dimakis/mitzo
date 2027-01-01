// Fail before application imports can create stores, routes or recovery owners.
import { telosStores } from './telos-stores.js';
import './deployment-maintenance-entry.js';
import { bindTelosWorkUpdateBroadcast } from './telos-work-updates.js';
import { bindToolLibraryStatusBroadcast } from './tool-library-status.js';
import { bindStartupContextStatusBroadcast } from './startup-context-status.js';
import { installHostKnowledgeStore } from './published-host-knowledge.js';
import { knowledgePrewarmDiagnostic, localKnowledgeStore } from './knowledge-store-config.js';
import { createDeploymentRuntime } from './deployment-runtime.js';
import { createDeploymentRouter } from './deployment-routes.js';
import { getLocalCommit } from './git-version.js';
import {
  assertQueueOperator,
  notificationCenter,
  prMonitorController,
  startSeatRotation,
  stopSeatRotation,
} from './app.js';
import { setSessionActivityObserver } from './session-activity-events.js';
import { closeTelosMainPublicationRuntime } from './telos-main-publication-runtime.js';
import { startKnowledgePrewarming } from './knowledge-prewarming.js';
import { startWarmPoolHost } from './openshell-warm-pool-host.js';
import { codexPrivateDirectory } from './codex-private-path.js';
import {
  assertLegacyOwnedControlAllowed,
  legacyChatOwnsAttachment,
} from './owned-local-codex-control.js';
import { SessionControlRejected } from './ordinary-contributor-execution.js';
import {
  deliverLegacyChatMessage,
  routeLegacyChatSend,
  startLegacyChat,
} from './legacy-chat-delivery.js';
import {
  createTerminalPlanAdviserHost,
  setTerminalPlanAdviserHost,
} from './terminal-plan-adviser.js';
import { bindAgentLibraryTransport } from './agent-library-transport.js';
import { configuredGithubSeedBaselinePaths } from './github-seed-baselines.js';
import { configureCredentialConnectionsRuntime } from './app.js';
import { custodianControllerMode, custodianOwnerMode } from './symposium-custodian-mode.js';
import { finishAppShutdown } from './symposium-app-exit.js';
import { closeCapabilityOperationStores } from './capability-operation-owner.js';
import { createSymposiumShutdown, settleSymposiumCleanup } from './symposium-shutdown.js';
import { closeClaudeAccountLogin } from './claude-account-router.js';
import { bootstrapConfiguredSymposiumHost } from './symposium-owned-config.js';
import { loadAccountProfiles } from './account-profiles.js';
import dns from 'node:dns';

// Force IPv4-first DNS resolution. Works around undici's broken happy-eyeballs
// (RFC 8305) that fails to fall back from IPv6 on networks with Tailscale ULA.
dns.setDefaultResultOrder('ipv4first');
const terminalPlanAdviserHost = createTerminalPlanAdviserHost(process.env);
setTerminalPlanAdviserHost(terminalPlanAdviserHost);

import './tracing.js';
import { startRuntimePerformanceMonitor } from './runtime-performance.js';
let stopRuntimePerformanceMonitor: (() => void) | undefined;
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { createServer } from 'http';
import { createServer as createHttpsServer } from 'https';
import type { Socket } from 'net';
import { basename, isAbsolute, join, relative } from 'path';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'url';
import { localHttpBaseUrl, localServerUsesTls } from './local-server-url.js';
import { WebSocket } from 'ws';
import { createChatWebSocketServer, superviseChatSocket } from './chat-websocket.js';
import { WsTransport } from './ws-transport.js';
import { authenticateWs, registerAuthSession, setAuthRevocationStore } from './auth.js';
import {
  claimTransportConnection,
  releaseTransportConnection,
} from './transport-auth-ownership.js';
import {
  startChat,
  sendToChat,
  interruptChat,
  stopOrdinaryChat,
  detachChat,
  detachChatIfCurrentTransport,
  reattachChat,
  isActive,
  BASE_REPO,
  registry,
  eventStore,
  getRepoConfig,
  setConnectionRegistry,
  setSessionChangeCallback,
  setSessionsChangedCallback,
  setTurnInterruptionObserver,
  reconcileSessionsBackground,
} from './chat.js';
setAuthRevocationStore(eventStore);
import { cleanupStaleWorktrees, countWorktrees } from './worktree.js';
import { bindOrdinaryTaskWorkerSession } from './ordinary-task-worker.js';
import {
  getLocalRepositoryWorkspaces,
  getRepositoryWorkspaces,
} from './repository-workspace-runtime.js';
import { setDiskStatusProviders, startDiskUsageMonitor } from './disk-guard.js';
import { resolveRetentionPolicy, startDiskRetention } from './disk-retention.js';
import {
  assertRetentionOwnerIdle,
  collectRetentionTargets,
  type RetentionOwnerFacts,
  type RetentionRoot,
} from './disk-retention-targets.js';
import type { WorkspaceLifecycleClaim } from './workspace-lifecycle.js';
import {
  assertOrdinaryTaskRetirement,
  assertRepositoryTaskRetirement,
} from './repository-task-retirement.js';
import { getCodexConversationStore } from './codex-chat-session.js';
import { ordinaryWorkspaceTaskRoot } from './ordinary-workspace-runtime.js';
import { getWorktreeGuardStats, resetWorktreeGuardStats } from '@mitzo/harness';
import { storedEventToClientMessage } from '@mitzo/protocol';
import {
  HEARTBEAT_INTERVAL_MS,
  PORT_DEFAULT,
  GUARD_STATS_INTERVAL_MS,
  WORKTREE_CLEANUP_INTERVAL_MS,
} from './constants.js';
import { createLogger } from './logger.js';
import { recoverAfterRestart } from './restart-interruption.js';
import {
  app,
  installSymposiumProductionHost,
  beginSymposiumShutdown,
  drainSymposiumRuntimes,
  getSymposiumBootstrapDependencies,
  sseRegistry,
  chatSseRegistry,
  setUpdateBroadcast,
  setInboxBroadcast,
  setTaskBroadcast,
  setWorkloadBroadcast,
  setOrchestrator,
  setTemplateStore,
  setSignalProcessor,
  setOverviewEmitter,
  setHealthMonitor,
  setOpenShellLifecycleService,
  setSkillWatcher,
  setConnectionsRuntime as setAppConnectionsRuntime,
  runUpdateCheck,
  buildSkillRegistry,
  invalidateSkillRegistries,
  BUNDLED_SKILLS_DIR,
  USER_SKILLS_DIR,
  NATIVE_COMMAND_NAMES,
  isAllowedPath,
  yapperWsProxy,
  terminalService,
  taskStore,
  workloadStore,
  stoppedChatFollowUp,
  installAgentMessageOutcomeNotices,
} from './app.js';
import { createConnectionsRuntime } from './connections-runtime.js';
import { readCodexLifecycleQueue } from './codex-chat-session.js';
import {
  initializeOpenShellLifecycle,
  openShellLifecyclePhaseCounts,
} from './openshell-lifecycle-controller.js';
import { openShellRuntimeConfig } from './openshell-runtime.js';
import { openShellLifecycleEnabled } from './openshell-lifecycle.js';
import {
  OpenShellLifecycleObservability,
  openShellLifecycleObservabilityThresholds,
} from './openshell-lifecycle-observability.js';
import { SkillWatcher } from './skill-watcher.js';
import { WorkflowTemplateStore, seedBuiltInTemplates } from './workflow-templates.js';
import { SignalProcessor } from './signal-processor.js';
import { TaskOrchestrator } from './task-orchestrator.js';
import { assertTelosWorkExecutionAuthority } from './telos-work-execution-authority.js';
import type { TelosWorkStore } from './telos-work-store.js';
import { telosDatabasePath } from './telos-database.js';
import { isValidInternalToken } from './internal-token.js';
import { startWorkItemsGateway } from './work-items-gateway.js';
import { ensureTelosRuntimeStorage } from './telos-runtime-storage.js';
import { isAvailableTelosWorkConversation } from './telos-work-conversation.js';
import { SessionOverviewEmitter } from './session-overview.js';
import { HealthMonitor } from './health-monitor.js';
import { IncomingWsMessage } from './ws-schemas.js';
import { getPendingSessionId, resolvePending } from './permissions.js';
import { resolveSlashCommand } from './slash-commands.js';
import { executableSkillResolution } from './skill-runtime-support.js';
import { routeLegacySkillMessage } from './legacy-skill-routing.js';
import { NativeCommandRegistry } from './native-commands.js';
import { setSkillPolicy, clearSkillPolicy } from './skill-policy.js';
import { ConnectionRegistry } from '@mitzo/harness';
import {
  isHelloHandshake,
  handleHello,
  scheduleV2Message,
  handleLegacySetMode,
  type V2HandlerContext,
} from './ws-handler-v2.js';
import { withSpan, withSpanAsync } from './tracing.js';
import {
  resolveWorktreeCleanupPolicy,
  startupRepositoryMaintenanceEnabled,
} from './development-isolation.js';
import {
  collectSessionWorkspaceClaims,
  dedupeRepoEntriesByPath,
  reportWorkspaceLifecycleInventory,
  runWorktreeCleanupForRepos,
} from './repository-maintenance.js';
import { contextFromTraceparent } from './trace-context.js';
import { mountApplicationChatTransport } from './chat-rest-handler.js';
import {
  initializeSessionPrompts,
  closeSessionPrompts,
  stopSessionPromptDispatch,
} from './session-prompt-runtime.js';
import { initializeTaskExecution, closeTaskExecution } from './task-execution-runtime.js';
import { persistPermissionAudit } from './permission-audit.js';
import { createSessionPromptRouter } from './session-prompt-router.js';
import { initializeSymposiumNativeHost } from './symposium-native-host.js';
import { singleFlightReconciliation } from './single-flight-reconciliation.js';
import { installFatalErrorDiagnostics } from './process-failure-diagnostics.js';

const log = createLogger('server');
installFatalErrorDiagnostics(process, log);
ensureTelosRuntimeStorage(BASE_REPO);

// Host-only state. No remote recovery runs at boot: unsettled claims remain
// quarantined until the exact controller marker is obtained separately.
export const symposiumNativeHost = process.env.SYMPOSIUM_NATIVE_ATTEMPT_DIR
  ? initializeSymposiumNativeHost(process.env.SYMPOSIUM_NATIVE_ATTEMPT_DIR)
  : undefined;
if (symposiumNativeHost?.quarantinedClaims.length)
  log.warn('native Symposium sandboxes quarantined after restart', {
    count: symposiumNativeHost.quarantinedClaims.length,
  });

const PORT = parseInt(process.env.PORT || String(PORT_DEFAULT), 10);
const BIND_HOST = process.env.MITZO_BIND_HOST;
if (BIND_HOST !== undefined && !['127.0.0.1', '::1'].includes(BIND_HOST))
  throw new Error('MITZO_BIND_HOST must be an explicit loopback address');

/**
 * Connections is intentionally opt-in.  The disabled route remains visible as
 * an actionable 503, while an enabled runtime is created only from server-owned
 * OpenShell settings and the account catalog.  Browser payloads cannot select
 * any of these values.
 */
function configureConnectionsRuntime(): void {
  setAppConnectionsRuntime(null);
  if (process.env.MITZO_CONNECTIONS_ENABLED !== '1') return;
  try {
    const openShell = openShellRuntimeConfig(process.env);
    const probeImage = process.env.MITZO_CONNECTIONS_PROBE_IMAGE;
    const probePolicy = process.env.MITZO_CONNECTIONS_PROBE_POLICY;
    const githubProbePolicy = process.env.MITZO_CONNECTIONS_GITHUB_PROBE_POLICY;
    const githubProfileFingerprint = process.env.MITZO_CONNECTIONS_GITHUB_PROFILE_FINGERPRINT;
    const customProbePolicy = process.env.MITZO_CONNECTIONS_CUSTOM_REST_PROBE_POLICY;
    const profilePath = process.env.MITZO_CONNECTIONS_JIRA_PROFILE_PATH;
    if (!openShell || !probeImage || !probePolicy || !profilePath) {
      log.error(
        'Connections disabled: OpenShell and reviewed Jira probe configuration are required',
      );
      return;
    }
    const runtime = createConnectionsRuntime({
      directory: join(BASE_REPO, '.mitzo'),
      githubSeedBaselinePaths: configuredGithubSeedBaselinePaths(openShell.seed),
      eligibleAccountIds: (templateId) => loadAccountProfiles().connectionEligibleIds(templateId),
      cli: openShell.cli,
      workspace: openShell.workspace,
      gateway: openShell.gateway,
      ...(openShell.gatewayEndpoint ? { gatewayEndpoint: openShell.gatewayEndpoint } : {}),
      gatewayInsecure: openShell.gatewayInsecure,
      legacyProviders: [...openShell.serviceProviders, ...openShell.grantableServiceProviders],
      openAIKeyAccounts: () => loadAccountProfiles().openAIKeyManagementAccounts(),
      openAIKeyResourceAccounts: () => loadAccountProfiles().openAIKeyResourceAccounts(),
      configuredAccountIds: () => loadAccountProfiles().configuredAccountIds(),
      ...(process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB
        ? { openAIEnrollmentDatabase: process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB }
        : {}),
      openAIAccountEnrollmentEnabled: process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_ENABLED === '1',
      ...(process.env.MITZO_OPENAI_KEY_MANAGEMENT_ACCOUNT_IDS
        ? {
            managedOpenAIAccountIds: process.env.MITZO_OPENAI_KEY_MANAGEMENT_ACCOUNT_IDS.split(',')
              .map((id) => id.trim())
              .filter(Boolean),
          }
        : {}),
      profilePath,
      probeImage,
      probePolicy,
      ...(githubProbePolicy ? { githubProbePolicy } : {}),
      ...(githubProfileFingerprint ? { githubProfileFingerprint } : {}),
      ...(customProbePolicy ? { customProbePolicy } : {}),
      resolveConversationBinding: (conversationId) => {
        const live = registry.findBySessionId(conversationId, true)?.session;
        const accountId = eventStore.getSession(conversationId)?.accountBinding?.accountId;
        return accountId && live?.accountBinding?.accountId === accountId
          ? { accountId }
          : undefined;
      },
    });
    setAppConnectionsRuntime(runtime);
    // Only ambiguous post-write operations recover. The executor contract is
    // read-after-write verification only, so startup never replays a mutation.
    void runtime.capabilities.recoverPending(AbortSignal.timeout(120_000)).catch((error) => {
      log.warn('Capability operation recovery pending', {
        error: error instanceof Error ? error.message : 'unknown',
      });
    });
    const reconcileConnections = singleFlightReconciliation(
      () => runtime.service.reconcile(AbortSignal.timeout(120_000)),
      (error) => {
        log.warn('Connections reconciliation pending', {
          error: error instanceof Error ? error.message : 'unknown',
        });
      },
    );
    const reconcile = () => {
      void runtime.openAIKeys?.recover(AbortSignal.timeout(120_000)).catch(() => {
        log.warn('OpenAI key synchronization needs attention');
      });
      // Reconciliation can need Podman's 45-second stop/delete timeout while
      // draining a quarantined sandbox, plus gateway polling overhead.
      reconcileConnections();
    };
    reconcile();
    setInterval(reconcile, 30_000).unref();
  } catch (error) {
    log.error('Connections disabled: invalid server configuration', {
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}
configureConnectionsRuntime();
configureCredentialConnectionsRuntime();

const nativeCommands = new NativeCommandRegistry();
const connRegistry = new ConnectionRegistry();
setConnectionRegistry(connRegistry);

// Lifecycle construction happens only after the authoritative session, event,
// task and queue readers exist. It is still inert unless OpenShell is enabled.
const configuredOpenShellRuntime = openShellRuntimeConfig(process.env);
const localKnowledge = localKnowledgeStore(process.env, configuredOpenShellRuntime?.knowledgeStore);
if (localKnowledge) installHostKnowledgeStore(localKnowledge);
const prewarmedKnowledge = configuredOpenShellRuntime?.knowledgeStore ?? localKnowledge;
const knowledgePrewarming = startKnowledgePrewarming(prewarmedKnowledge, {
  // A persistent cause (a failing publisher stage or a deleted builder) must be
  // distinguishable from a transient one; only bounded, allowlisted fields are logged.
  onError: (error) =>
    log.warn('Knowledge conversion prewarming unavailable; commands use the last verified bundle', {
      stage: 'knowledge_prewarm',
      code: 'knowledge_prewarm_failed',
      ...knowledgePrewarmDiagnostic(error),
      freshness: prewarmedKnowledge?.freshness?.(),
    }),
});
const warmPoolHost = startWarmPoolHost(configuredOpenShellRuntime, {
  root: codexPrivateDirectory(),
  enrolled: process.env.MITZO_OPENSHELL_WARM_POOL_ENABLED === '1',
  onError: (error) =>
    log.warn('Warm sandbox pool reconciliation failed', {
      error: error instanceof Error ? error.message : String(error),
    }),
});
const lifecycleEnabled = configuredOpenShellRuntime && openShellLifecycleEnabled(process.env);
const lifecycleObservability = lifecycleEnabled
  ? new OpenShellLifecycleObservability({
      ...openShellLifecycleObservabilityThresholds(process.env),
      log: {
        warn: (data, message) => log.warn(message, data as Record<string, unknown>),
        info: (data, message) => log.info(message, data as Record<string, unknown>),
      },
    })
  : undefined;
const openShellLifecycle = initializeOpenShellLifecycle(configuredOpenShellRuntime, {
  registry,
  eventStore,
  taskStore,
  queue: (record) => {
    if (!record.identity) return { queued: 0, running: 0, recovery: true };
    return readCodexLifecycleQueue(record.conversationId, {
      accountId: record.identity.accountId,
      accountLabel: 'lifecycle',
      provider: record.identity.provider,
      model: record.identity.model,
      profileRevision: record.identity.profileRevision,
    });
  },
  accountProviders: () => loadAccountProfiles().openShellSandboxProviders(),
  onOutcome: (action) => lifecycleObservability?.recordOutcome(action),
});
setOpenShellLifecycleService(openShellLifecycle?.service ?? null);
const lifecycleAbort = new AbortController();
let lifecycleReconciling = false;
const lifecycleReconcile = () => {
  if (!openShellLifecycle || lifecycleReconciling || lifecycleAbort.signal.aborted) return;
  lifecycleReconciling = true;
  void openShellLifecycle.service
    .reconcile(lifecycleAbort.signal)
    .then(async () => {
      if (!lifecycleObservability) return;
      const metrics = await lifecycleObservability.collect(lifecycleAbort.signal);
      if (!metrics.available) {
        lifecycleObservability.observe(metrics);
        return;
      }
      try {
        const inventory = await openShellLifecyclePhaseCounts(lifecycleAbort.signal);
        metrics.phaseCounts = inventory.phaseCounts;
        if (Object.keys(inventory.providerErrors).length) {
          log.warn('OpenShell sandbox inventory telemetry partially unavailable', {
            providerErrors: inventory.providerErrors,
          });
        }
      } catch (error) {
        lifecycleObservability.observe({ available: false });
        log.warn('OpenShell sandbox inventory telemetry unavailable', {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      lifecycleObservability.observe(metrics);
    })
    .catch((error) => {
      lifecycleObservability?.recordOutcome('reconcile_failed');
      log.error('OpenShell lifecycle reconciliation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      lifecycleReconciling = false;
    });
};
const lifecycleTimer = openShellLifecycle
  ? setInterval(lifecycleReconcile, openShellLifecycle.policy.reconcileMs)
  : undefined;
lifecycleTimer?.unref();
lifecycleReconcile();

// Wire up EventStore for periodic sync (enables delivery guarantee).
// Provide isSessionActive so periodic sync skips ended sessions (P1: use state, not is_active).
connRegistry.setEventStore({
  getEventsAfter: (sessionId, afterSeq, limit) =>
    eventStore.getEventsAfter(sessionId, afterSeq, limit),
  getSessionPredecessorSeq: (sessionId, seq) => eventStore.getSessionPredecessorSeq(sessionId, seq),
  isSessionActive: (sessionId) => {
    const state = eventStore.getSessionState(sessionId);
    return state !== null && state !== 'ENDED' && state !== 'CLOSING';
  },
});

// Resolve cert paths relative to the project root (where package.json lives)
const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = join(__filename, '..', '..');
const CERT_PATH = join(PROJECT_ROOT, 'certs', 'cert.pem');
const KEY_PATH = join(PROJECT_ROOT, 'certs', 'key.pem');
const USE_TLS = localServerUsesTls();

// WebSocket for chat — use HTTPS when certs are available
const server = USE_TLS
  ? createHttpsServer({ cert: readFileSync(CERT_PATH), key: readFileSync(KEY_PATH) }, app)
  : createServer(app);
const wss = createChatWebSocketServer();

// Declared early so broadcast closures can reference it safely (assigned after orchestrator init)
// eslint-disable-next-line prefer-const
let overviewEmitter: SessionOverviewEmitter;

setUpdateBroadcast(() => {
  const data = { type: 'update_available' };
  const msg = JSON.stringify(data);
  wss.clients.forEach((client) => {
    if (v2Sockets.has(client)) return;
    if (client.readyState === client.OPEN) client.send(msg);
  });
  connRegistry.broadcastAll(data);
  sseRegistry.broadcast('update_available', {});
});

setInboxBroadcast(() => {
  const data = { type: 'inbox_updated' };
  const msg = JSON.stringify(data);
  wss.clients.forEach((client) => {
    if (v2Sockets.has(client)) return;
    if (client.readyState === client.OPEN) client.send(msg);
  });
  connRegistry.broadcastAll(data);
  sseRegistry.broadcast('inbox_updated', {});
});

setTaskBroadcast((event) => {
  const msg = JSON.stringify(event);
  wss.clients.forEach((client) => {
    if (v2Sockets.has(client)) return;
    if (client.readyState === client.OPEN) client.send(msg);
  });
  connRegistry.broadcastAll(event as Record<string, unknown>);
  sseRegistry.broadcast('task_state', event);
  overviewEmitter.scheduleBroadcast();
});

setWorkloadBroadcast((event) => {
  const msg = JSON.stringify(event);
  wss.clients.forEach((client) => {
    if (v2Sockets.has(client)) return;
    if (client.readyState === client.OPEN) client.send(msg);
  });
  connRegistry.broadcastAll(event as Record<string, unknown>);
  sseRegistry.broadcast('todo_update', { action: 'refresh' });
});
const releaseTelosWorkUpdates = bindTelosWorkUpdateBroadcast(sseRegistry);
const releaseToolLibraryStatus = bindToolLibraryStatusBroadcast(sseRegistry);
const releaseStartupContextStatus = bindStartupContextStatusBroadcast(sseRegistry);

// --- Workflow layer ---
const wfTemplateStore = new WorkflowTemplateStore(taskStore.getDatabase());
seedBuiltInTemplates(wfTemplateStore);
setTemplateStore(wfTemplateStore);

// SignalProcessor + orchestrator have a circular dep: signal resolution triggers tick(),
// tick() registers watches. Break the cycle with a late-bound callback.
let orchestratorRef: TaskOrchestrator | null = null;
const signalProc = new SignalProcessor(
  taskStore,
  () => {
    orchestratorRef?.tick();
  },
  process.env.CENTAUR_URL || 'http://localhost:8642',
  process.env.MITZO_URL || localHttpBaseUrl(PORT, USE_TLS),
);
setSignalProcessor(signalProc);

// --- Task Orchestrator ---
const orchestrator = new TaskOrchestrator({
  store: taskStore,
  assertTaskExecutionScope: (clientId, taskId) => {
    const id = registry.get(clientId)?.sessionId;
    if (!id) {
      if (taskStore.getTelosExecutionBinding(taskId))
        throw new Error('Mapped Telos task requires its retained worker session');
      return;
    }
    let work: TelosWorkStore | undefined;
    try {
      assertTelosWorkExecutionAuthority(
        {
          events: eventStore,
          tasks: taskStore,
          work: () =>
            (work ??= telosStores.work(telosDatabasePath(BASE_REPO), {
              ordinaryConversation: (conversationId) =>
                isAvailableTelosWorkConversation(eventStore.getSession(conversationId)),
            })),
        },
        id,
        eventStore.getSession(id)?.accountBinding ?? undefined,
        taskId,
      );
    } finally {
      work?.close();
    }
  },
  workloadStore,
  watchSignal: (taskId, gateConfig) => signalProc.watch(taskId, gateConfig),
  getClientId: () => {
    // A background workflow has no owner chat. Never choose an arbitrary
    // attached conversation as the recipient of an automated task.
    return null;
  },
  setTaskContext: (taskId, goalId) => {
    // Set task context on the pinned client's session
    const clientId = orchestrator.getPinnedClientId();
    if (clientId) {
      const session = registry.get(clientId);
      if (session) {
        session.taskContext = { currentTaskId: taskId, goalId };
      }
    }
  },
  clearTaskContext: () => {
    for (const [clientId] of registry.entries()) {
      const session = registry.get(clientId);
      if (session) session.taskContext = null;
    }
  },
  broadcastStatus: (status) => {
    const data = { type: 'loop_status', ...status };
    const msg = JSON.stringify(data);
    wss.clients.forEach((client) => {
      if (v2Sockets.has(client)) return;
      if (client.readyState === client.OPEN) client.send(msg);
    });
    connRegistry.broadcastAll(data);
    sseRegistry.broadcast('loop_status', status);
    overviewEmitter.scheduleBroadcast();
  },
  broadcastTasks: () => {
    const tree = taskStore.getTree();
    const data = { type: 'task_state', tasks: tree };
    const msg = JSON.stringify(data);
    wss.clients.forEach((client) => {
      if (v2Sockets.has(client)) return;
      if (client.readyState === client.OPEN) client.send(msg);
    });
    connRegistry.broadcastAll(data as Record<string, unknown>);
    sseRegistry.broadcast('task_state', data);
  },
  getActiveSessionIds: () => {
    // Return clientIds — task.session_id stores clientId, not SDK sessionId.
    // Using sessionId here caused every spawned task to look orphaned (ID namespace mismatch).
    const ids = new Set<string>();
    for (const [clientId] of registry.entries()) {
      ids.add(clientId);
    }
    return ids;
  },
  bindWorkerSession: (sourceClientId, operatorAuth) =>
    bindOrdinaryTaskWorkerSession(
      {
        events: eventStore,
        tasks: taskStore,
        workspaces: getLocalRepositoryWorkspaces(),
        source: (clientId) => registry.get(clientId),
        sourceForSession: (sessionId) => registry.findBySessionId(sessionId)?.session,
        taskRoot: () => ordinaryWorkspaceTaskRoot(true),
        stop: (clientId, conversationId) =>
          stopOrdinaryChat(
            (conversationId && registry.findBySessionId(conversationId)?.clientId) || clientId,
          ),
      },
      sourceClientId,
      operatorAuth,
    ),
});
orchestratorRef = orchestrator;
setOrchestrator(orchestrator);

// --- Session Overview Emitter (SSE broadcast) ---
overviewEmitter = new SessionOverviewEmitter({
  registry,
  sseRegistry,
  getLoopStatus: () => orchestrator.getStatus(),
  taskStore,
  eventStore,
  getSessionTitle: (id: string) => eventStore.getSession(id)?.summary ?? undefined,
  isSessionHidden: (id: string) => eventStore.getSession(id)?.isHidden ?? false,
});
setOverviewEmitter(overviewEmitter);
setSessionActivityObserver((clientId, event) => overviewEmitter.observeEvent(clientId, event));

// --- Health Monitor (SSE broadcast) ---
const healthMonitor = new HealthMonitor(sseRegistry);
setHealthMonitor(healthMonitor);
healthMonitor.start();

// Hook session lifecycle events into the overview emitter
setSessionChangeCallback((clientId, event, sessionId) => {
  overviewEmitter.sessionChanged(clientId, event, sessionId);
});

setTurnInterruptionObserver(stoppedChatFollowUp);
// Undelivered peer messages owe their sender a wake (incident 2026-12-17).
installAgentMessageOutcomeNotices();

setSessionsChangedCallback(() => {
  sseRegistry.broadcast('sessions_changed', {});
});

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url || '', `http://${req.headers.host}`);

  // Yapper WebSocket proxy — no auth required (voice is local-only)
  if (url.pathname.startsWith('/api/yapper-ws')) {
    yapperWsProxy.upgrade(req, socket as Socket, head);
    return;
  }

  if (!url.pathname.startsWith('/ws/chat')) {
    socket.destroy();
    return;
  }

  const authSession = await authenticateWs(req.headers.cookie, url.searchParams.get('token'));
  if (!authSession) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    const connId = `conn-${crypto.randomUUID()}`;
    claimTransportConnection(connId, authSession.id);
    const releaseLibrary = bindAgentLibraryTransport(connId, authSession);
    const unregisterAuth = registerAuthSession(authSession, (reason) => {
      ws.close(4401, reason === 'expired' ? 'Authentication expired' : 'Logged out');
    });
    ws.once('close', () => {
      releaseLibrary();
      unregisterAuth();
      releaseTransportConnection(connId, authSession.id);
    });
    log.info('chat connected', { connectionId: connId });
    superviseChatSocket(ws, socket, {
      connectionId: connId,
      intervalMs: HEARTBEAT_INTERVAL_MS,
      log,
    });
    routeWsClient(ws, connId);
  });
});

/**
 * Route a new WebSocket to v1 or v2 protocol based on the first message.
 * v2 clients send { type: 'hello', protocolVersion: 2 } immediately.
 * v1 clients send a regular message (send, reattach, etc.).
 *
 * Dead sockets (no message within 1s) and invalid JSON are closed
 * immediately instead of falling through to v1. This prevents reconnect
 * storms from stale/dead connections consuming resources.
 */
function routeWsClient(ws: WebSocket, assignedId: string) {
  const HANDSHAKE_TIMEOUT_MS = 1_000;

  const timer = setTimeout(() => {
    ws.removeListener('message', onFirstMessage);
    log.info('no hello received, closing dead connection', { connectionId: assignedId });
    ws.close(4000, 'No hello received');
  }, HANDSHAKE_TIMEOUT_MS);

  const onFirstMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
    clearTimeout(timer);
    ws.removeListener('message', onFirstMessage);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString());
    } catch {
      ws.close(4001, 'Invalid handshake');
      return;
    }

    if (isHelloHandshake(parsed)) {
      handleChatWsV2(ws, assignedId);
    } else {
      handleChatWs(ws, assignedId, raw);
    }
  };

  ws.on('message', onFirstMessage);
}

/** v2 handler context — shared across all v2 connections. */
const v2Ctx: V2HandlerContext = {
  connRegistry,
  sessionRegistry: registry,
  eventStore,
  nativeCommands,
};

// ─── SSE Chat Transport ──────────────────────────────────────────────────────
// SSE (server→client) + HTTP POST (client→server) transport for chat events.
// Runs alongside WS during migration. Feature-flagged on the client side.

mountApplicationChatTransport(app, chatSseRegistry, v2Ctx);
const sessionPrompts = initializeSessionPrompts(
  join(BASE_REPO, '.mitzo', 'events.db'),
  // Codex queue reads let timers and peer prompts wait behind operator prompts.
  { ...v2Ctx, ordinaryCommands: getCodexConversationStore },
  prMonitorController,
);
// After the prompt queue: rotation moves check-ins and routes seat messages in it.
startSeatRotation(sessionPrompts);
const deploymentCommit = getLocalCommit();
const deploymentRuntime = createDeploymentRuntime(v2Ctx, {
  commit: () => {
    if (!deploymentCommit) throw Error('Release identity unavailable');
    return deploymentCommit;
  },
  healthy: () => {
    const snapshot = healthMonitor.getSnapshot();
    return (
      snapshot.checkedAt > Date.now() - 60_000 &&
      snapshot.services.length === 2 &&
      snapshot.services.every((service) => service.ok)
    );
  },
  backgroundIdle: () =>
    orchestrator.getStatus().state !== 'running' &&
    !eventStore
      .listSessions()
      .some(
        (session) =>
          session.symposiumConfig &&
          session.executionPhase &&
          session.executionPhase !== 'TERMINAL',
      ),
  authorizeSession: assertQueueOperator,
});
app.use('/api/deployment', createDeploymentRouter(deploymentRuntime.coordinator));

initializeTaskExecution(join(BASE_REPO, '.mitzo', 'events.db'));
const releasePermissionAudit = persistPermissionAudit(eventStore);
app.use('/api/session-timers', createSessionPromptRouter(sessionPrompts));

/**
 * Handle a v2 WebSocket connection (after hello handshake detected).
 * connectionId is immutable for the lifetime of this WS — never changes.
 */
function handleChatWsV2(ws: WebSocket, connectionId: string) {
  const transport = getTransport(ws);
  v2Sockets.add(ws);
  handleHello(connectionId, transport, v2Ctx);

  // Per-connection promise chain ensures FIFO ordering even when individual
  // dispatches are async (e.g. switch_session awaits SDK discovery).
  let dispatchChain = Promise.resolve();

  ws.on('message', (raw) => {
    dispatchChain = scheduleV2Message(
      dispatchChain,
      connectionId,
      transport,
      raw.toString(),
      v2Ctx,
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'Unknown error';
        log.warn('v2 message dispatch error', { connectionId, error: message });
        transport.send({ type: 'error', error: message });
      },
    );
  });

  ws.on('close', (code, reason) => {
    v2Sockets.delete(ws);

    // Snapshot watched sessions before removing the connection — we need to
    // detach ALL sessions this connection was driving, not just the most recent.
    const conn = connRegistry.get(connectionId);
    const watchedSessions = conn ? [...conn.watchedSessions] : [];

    connRegistry.remove(connectionId);
    registry.removeObserver(transport);
    transportMap.delete(ws);
    log.info('v2 disconnected', { connectionId, code, reason: reason?.toString() });

    for (const sessionId of watchedSessions) {
      const found = registry.findBySessionId(sessionId);
      if (!found) continue;

      // If the session was proactively suspended (iOS backgrounding), the
      // WS close is expected — don't transition to detach. The suspend
      // grace timer manages the lifecycle instead.
      if (registry.isSuspended(found.clientId)) {
        log.info('v2 WS closed for suspended session (expected)', { connectionId, sessionId });
        continue;
      }

      withSpan(
        'session.detach',
        { 'session.sessionId': sessionId, 'ws.connectionId': connectionId },
        () => {
          if (detachChatIfCurrentTransport(found.clientId, transport)) {
            log.info('v2 session detached (surviving)', { connectionId, sessionId });
          }
        },
      );
    }
  });
}

/** Map raw WebSocket → WsTransport wrapper, so removeObserver can look up the transport. */
const transportMap = new Map<WebSocket, WsTransport>();

/** v2 WebSockets — tracked so wss.clients broadcasts skip them (v2 gets events via connRegistry). */
const v2Sockets = new Set<WebSocket>();

/**
 * Get or create a WsTransport wrapper for a raw WebSocket.
 * Ensures each WebSocket maps to exactly one transport instance.
 */
function getTransport(ws: WebSocket): WsTransport {
  let transport = transportMap.get(ws);
  if (!transport) {
    transport = new WsTransport(ws);
    transportMap.set(ws, transport);
  }
  return transport;
}

/**
 * Replay missed v2 events from the durable event store and send the
 * current snapshot if the session is still streaming. Used by both the
 * reattach handler and the subscribe-to-reattach promotion path.
 */
function replayMissedEvents(
  session: NonNullable<ReturnType<typeof registry.get>>,
  transport: WsTransport,
  lastSeq: number | undefined,
): number {
  if (!session.sessionId || lastSeq == null) return 0;
  const missed = eventStore.getEventsAfter(session.sessionId, lastSeq);
  for (const evt of missed) {
    if (evt.type === 'worktree_opened') {
      const p = evt.payload as { path?: string; repoName?: string };
      if (p.path && !existsSync(p.path)) continue;
      if (p.path && p.repoName && !session.worktreePaths.has(p.repoName)) {
        const match = p.path.match(/session-(wt-[^/]+)$/);
        if (match) {
          session.worktreePaths.set(p.repoName, { path: p.path, wtId: match[1] });
        }
      }
    }
    transport.send(storedEventToClientMessage(evt));
  }
  return missed.length;
}

function sendSnapshot(
  session: NonNullable<ReturnType<typeof registry.get>>,
  transport: WsTransport,
): void {
  if (session.currentSnapshot) {
    transport.send({
      v: 2,
      type: 'message_snapshot',
      ts: Date.now(),
      messageId: session.currentSnapshot.messageId,
      blocks: session.currentSnapshot.blocks,
    });
  }
}

function sendToActiveChat(
  transport: WsTransport,
  clientId: string,
  prompt: string,
  images?: Array<{ data: string; mediaType: string }>,
  contextBlocks?: string[],
  clientMsgId?: string,
  userIntent?: string,
): void {
  void deliverLegacyChatMessage(
    transport,
    () =>
      sendToChat(
        clientId,
        prompt,
        images,
        contextBlocks,
        clientMsgId,
        undefined,
        undefined,
        undefined,
        userIntent ?? prompt,
      ),
    clientMsgId,
    (err) =>
      log.error('active legacy send failed', {
        clientId,
        error: err instanceof Error ? err.message : 'Send failed',
      }),
    (deliveryError) => {
      log.warn('active legacy send error delivery failed', {
        clientId,
        error: String(deliveryError),
      });
    },
  ).then((accepted) => {
    if (accepted === false) log.warn('active legacy send was not accepted', { clientId });
  });
}

/** v1 startup: a rejected startChat is logged and reported to the client, never left unhandled. */
function startLegacyChatReported(
  transport: WsTransport,
  clientId: string,
  prompt: string,
  options: Parameters<typeof startChat>[3],
): void {
  void startLegacyChat(
    transport,
    () => startChat(transport, clientId, prompt, options),
    { clientId, clientMsgId: options.clientMsgId },
    log,
  );
}

/**
 * If `resume` targets a session that's already active, subscribe the caller
 * as an observer and inject the message into the running session.
 * Returns the driver's clientId if handled, null to fall through to startChat.
 */
function tryRouteToActiveSession(
  ws: WebSocket,
  resume: string | undefined,
  prompt: string,
  images?: Array<{ data: string; mediaType: string }>,
  contextBlocks?: string[],
  clientMsgId?: string,
  userIntent?: string,
): string | null {
  if (!resume) return null;
  const found = registry.findBySessionId(resume);
  if (!found) return null;
  // Session is active — subscribe as observer instead of starting a duplicate query
  const transport = getTransport(ws);
  const driverId = registry.addObserver(resume, transport);
  if (!driverId) return null; // observer cap reached
  // Send snapshot so observer sees the current streaming state
  if (found.session.currentSnapshot) {
    transport.send({
      v: 2,
      type: 'message_snapshot',
      ts: Date.now(),
      messageId: found.session.currentSnapshot.messageId,
      blocks: found.session.currentSnapshot.blocks,
    });
  }
  sendToActiveChat(
    transport,
    found.clientId,
    prompt,
    images,
    contextBlocks,
    clientMsgId,
    userIntent,
  );
  log.info('routed observer message to active session', {
    sessionId: resume,
    driverClientId: found.clientId,
  });
  return found.clientId;
}

// v1 WS handler — no connection-level span. Per-handler spans (ws.send,
// ws.interrupt, etc.) provide sufficient tracing. v2 handlers in
// ws-handler-v2.ts are the primary path; this is legacy.
function handleChatWs(
  ws: WebSocket,
  initialClientId: string,
  bufferedMsg?: Buffer | ArrayBuffer | Buffer[],
) {
  let clientId = initialClientId;
  const transport = getTransport(ws);

  transport.send({ type: 'client_id', clientId });

  // Hydrate task board state
  const taskTree = taskStore.getTree();
  transport.send({ type: 'task_state', tasks: taskTree });

  const processMessage = async (raw: Buffer | ArrayBuffer | Buffer[]) => {
    let clientMsgId: string | undefined;
    try {
      const parsed = JSON.parse(raw.toString());
      const result = IncomingWsMessage.safeParse(parsed);

      if (!result.success) {
        if (parsed?.type === 'permission_response' && typeof parsed.permId === 'string') {
          try {
            transport.send({
              type: 'permission_response_rejected',
              permId: parsed.permId,
              error: 'Permission response was invalid or expired. Review the prompt and try again.',
            });
          } catch (error) {
            log.warn('permission response error delivery failed', {
              clientId,
              permId: parsed.permId,
              error,
            });
          }
        }
        log.debug('unrecognized WS message', { clientId, type: parsed?.type });
        return;
      }

      const msg = result.data;
      if (msg.type === 'send' || msg.type === 'interrupt') clientMsgId = msg.clientMsgId;
      assertLegacyOwnedControlAllowed(initialClientId, clientId, transport, msg, v2Ctx);
      // traceparent is stripped by zod — extract from raw parsed object
      const traceparent = (parsed as Record<string, unknown>).traceparent as string | undefined;

      if (msg.type === 'subscribe') {
        withSpan(
          'ws.subscribe',
          { 'ws.client_id': clientId, 'ws.session_id': msg.sessionId },
          (span) => {
            const found = registry.findBySessionId(msg.sessionId);
            if (found && !registry.isAttached(found.clientId)) {
              const ok = reattachChat(found.clientId, transport);
              if (ok) {
                span.setAttribute('ws.subscribe.outcome', 'promoted_to_reattach');
                const session = registry.get(found.clientId);
                transport.send({
                  type: 'reattached',
                  clientId: found.clientId,
                  sessionId: session?.sessionId,
                  running: true,
                });
                if (session) {
                  const count = replayMissedEvents(session, transport, msg.lastSeq);
                  sendSnapshot(session, transport);
                  if (count > 0) {
                    log.info('subscribe-reattach replayed events', {
                      driverClientId: found.clientId,
                      sessionId: msg.sessionId,
                      count,
                    });
                    span.setAttribute('ws.replay.count', count);
                  }
                }
                log.info('subscribe promoted to reattach (detached session)', {
                  wsClientId: clientId,
                  driverClientId: found.clientId,
                  sessionId: msg.sessionId,
                });
              } else {
                span.setAttribute('ws.subscribe.outcome', 'observer_fallback');
                registry.addObserver(msg.sessionId, transport);
                transport.send({ type: 'subscribed', sessionId: msg.sessionId, running: true });
              }
            } else if (found) {
              span.setAttribute('ws.subscribe.outcome', 'observer');
              registry.addObserver(msg.sessionId, transport);
              transport.send({ type: 'subscribed', sessionId: msg.sessionId, running: true });
              sendSnapshot(found.session, transport);
              log.info('client subscribed to active session', {
                clientId,
                sessionId: msg.sessionId,
              });
            } else {
              span.setAttribute('ws.subscribe.outcome', 'not_found');
              transport.send({ type: 'subscribed', sessionId: msg.sessionId, running: false });
            }
          },
          contextFromTraceparent(traceparent),
        );
      } else if (msg.type === 'reattach') {
        withSpan(
          'ws.reattach',
          { 'ws.client_id': clientId, 'ws.reattach.target_client_id': msg.clientId },
          (span) => {
            const ok = reattachChat(msg.clientId, transport);
            if (ok) {
              span.setAttribute('ws.reattach.success', true);
              clientId = msg.clientId;
              const session = registry.get(clientId);
              transport.send({
                type: 'reattached',
                clientId: msg.clientId,
                sessionId: session?.sessionId,
                running: true,
              });
              if (session) {
                const count = replayMissedEvents(session, transport, msg.lastSeq);
                sendSnapshot(session, transport);
                span.setAttribute('ws.replay.count', count);
              }
              log.info('reattached', { oldClientId: msg.clientId, newClientId: initialClientId });
            } else {
              span.setAttribute('ws.reattach.success', false);
              transport.send({
                type: 'reattach_failed',
                clientId: msg.clientId,
                reason: 'Session not found or already finished',
              });
            }
          },
          contextFromTraceparent(traceparent),
        );
      } else if (msg.type === 'send') {
        withSpan(
          'ws.send',
          {
            'ws.client_id': clientId,
            'ws.client_msg_id': msg.clientMsgId ?? '',
            'ws.has_resume': !!msg.resume,
          },
          (span) => {
            const targetSessionId = isActive(clientId)
              ? registry.get(clientId)?.sessionId
              : msg.resume;
            return routeLegacyChatSend(eventStore, targetSessionId, () => {
              const requestedCwd = msg.cwd;
              const validatedCwd = requestedCwd
                ? isAllowedPath(requestedCwd)
                  ? requestedCwd
                  : BASE_REPO
                : undefined;
              const cwd = validatedCwd ?? registry.get(clientId)?.cwd ?? BASE_REPO;
              const skillRegistry = buildSkillRegistry(cwd);
              const resolution = executableSkillResolution(
                resolveSlashCommand(msg.prompt, skillRegistry, NATIVE_COMMAND_NAMES),
              );
              span.setAttribute('ws.send.resolution', resolution.type);

              if (resolution.type === 'native') {
                const commandSessionId = isActive(clientId)
                  ? (registry.get(clientId)?.sessionId ?? null)
                  : (msg.resume ?? null);
                void nativeCommands
                  .execute(resolution.name, resolution.arguments, skillRegistry, { transport })
                  .then((result) => {
                    if (result) {
                      transport.send({
                        type: 'native_command_result',
                        v: 2,
                        clientMsgId: msg.clientMsgId,
                        sessionId: commandSessionId,
                        command: result.command,
                        content: result.content,
                      });
                    }
                  })
                  .catch((err: unknown) => {
                    transport.send({
                      type: 'error',
                      error: `Command /${resolution.name} failed: ${err instanceof Error ? err.message : 'unknown'}`,
                    });
                  });
                return;
              } else if (resolution.type === 'error') {
                transport.send({
                  type: 'error',
                  error: resolution.message,
                  clientMsgId: msg.clientMsgId,
                  ...(targetSessionId ? { sessionId: targetSessionId } : {}),
                });
              } else if (resolution.type === 'skill') {
                if (resolution.allowedTools) {
                  setSkillPolicy(registry, clientId, resolution.allowedTools);
                } else {
                  clearSkillPolicy(registry, clientId);
                }
                transport.send({
                  type: 'skill_invoked',
                  v: 2,
                  name: resolution.name,
                  source: skillRegistry.get(resolution.name)?.scope || 'bundled',
                  arguments: resolution.arguments,
                  ...(resolution.collisions ? { collisions: resolution.collisions } : {}),
                });
                routeLegacySkillMessage(
                  {
                    transport,
                    ws,
                    clientId,
                    resume: msg.resume,
                    renderedPrompt: resolution.renderedPrompt,
                    userIntent: msg.prompt,
                    images: msg.images,
                    contextBlocks: msg.contextBlocks,
                    clientMsgId: msg.clientMsgId,
                    startOptions: {
                      resume: msg.resume,
                      cwd: validatedCwd,
                      model: msg.model,
                      extraTools: msg.extraTools,
                      isolation: msg.isolation,
                      mode: msg.mode,
                      images: msg.images,
                      contextBlocks: msg.contextBlocks,
                      clientMsgId: msg.clientMsgId,
                    },
                  },
                  {
                    isActive,
                    sendToActiveChat,
                    tryRouteToActiveSession,
                    startChat: startLegacyChatReported,
                  },
                );
              } else {
                clearSkillPolicy(registry, clientId);
                if (isActive(clientId)) {
                  sendToActiveChat(
                    transport,
                    clientId,
                    msg.prompt,
                    msg.images,
                    msg.contextBlocks,
                    msg.clientMsgId,
                    msg.prompt,
                  );
                } else if (
                  !tryRouteToActiveSession(
                    ws,
                    msg.resume,
                    msg.prompt,
                    msg.images,
                    msg.contextBlocks,
                    msg.clientMsgId,
                    msg.prompt,
                  )
                ) {
                  startLegacyChatReported(transport, clientId, msg.prompt, {
                    resume: msg.resume,
                    cwd: validatedCwd,
                    model: msg.model,
                    extraTools: msg.extraTools,
                    isolation: msg.isolation,
                    mode: msg.mode,
                    images: msg.images,
                    contextBlocks: msg.contextBlocks,
                    clientMsgId: msg.clientMsgId,
                    userIntent: msg.prompt,
                  });
                }
              }
            });
          },
          contextFromTraceparent(traceparent),
        );
      } else if (msg.type === 'permission_response') {
        withSpan(
          'ws.permission_response',
          {
            'ws.client_id': clientId,
            'ws.perm_id': msg.permId,
            'ws.decision': msg.decision || 'deny',
          },
          () => {
            const resolved = resolvePending(
              msg.permId,
              msg.decision || 'deny',
              msg.answers,
              getPendingSessionId(msg.permId) ?? registry.get(clientId)?.sessionId,
            );
            if (!resolved) {
              try {
                transport.send({
                  type: 'permission_response_rejected',
                  permId: msg.permId,
                  error:
                    'Permission response was invalid or expired. Review the prompt and try again.',
                });
              } catch (error) {
                log.warn('permission response error delivery failed', {
                  clientId,
                  permId: msg.permId,
                  error,
                });
              }
            }
          },
          contextFromTraceparent(traceparent),
        );
      } else if (msg.type === 'set_mode') {
        await handleLegacySetMode(clientId, transport, msg.mode, v2Ctx);
      } else if (msg.type === 'interrupt') {
        await withSpanAsync(
          'ws.interrupt',
          { 'ws.client_id': clientId, 'ws.client_msg_id': msg.clientMsgId ?? '' },
          async () => {
            await interruptChat(
              clientId,
              msg.prompt,
              msg.images,
              msg.contextBlocks,
              msg.clientMsgId,
            );
          },
          contextFromTraceparent(traceparent),
        );
      } else if (msg.type === 'stop') {
        withSpan(
          'ws.stop',
          { 'ws.client_id': clientId },
          () => {
            stopOrdinaryChat(clientId);
          },
          contextFromTraceparent(traceparent),
        );
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      log.warn('failed to handle WS message', { clientId, error: message });
      transport.send(
        err instanceof SessionControlRejected
          ? err.toMessage(clientMsgId)
          : { type: 'error', error: message },
      );
    }
  };

  ws.on('message', processMessage);
  if (bufferedMsg) processMessage(bufferedMsg);

  ws.on('close', (code, reason) => {
    registry.removeObserver(transport);
    transportMap.delete(ws);
    log.info('chat disconnected', { clientId, code, reason: reason?.toString() });

    withSpan(
      'ws.disconnect',
      {
        'ws.client_id': clientId,
        'ws.close_code': code,
        'ws.close_reason': reason?.toString() || '',
      },
      (span) => {
        if (isActive(clientId) && legacyChatOwnsAttachment(clientId, transport, v2Ctx)) {
          detachChat(clientId);
          overviewEmitter.scheduleBroadcast();
          span.setAttribute('ws.disconnect.detached', true);
          log.info('session detached (surviving)', { clientId });
        }
      },
    );
  });
}

// --- Skill file watcher ---
// Ensure user skills directory exists so the watcher can monitor it from the
// start. Plugin installs write here, and the SKILL.md promises auto-reload.
mkdirSync(USER_SKILLS_DIR, { recursive: true });
const skillWatcher = new SkillWatcher(
  [BUNDLED_SKILLS_DIR, USER_SKILLS_DIR],
  invalidateSkillRegistries,
);
setSkillWatcher(skillWatcher);

let ownedSymposiumHost: Awaited<ReturnType<typeof bootstrapConfiguredSymposiumHost>> | undefined;

let ownedSymposiumStartup: Promise<void> | undefined;
let shuttingDown = false;
const drainOwnedSymposium = createSymposiumShutdown({
  fence: () => {
    beginSymposiumShutdown();
    ownedSymposiumHost?.beginShutdown();
  },
  drain: async (signal) => {
    await ownedSymposiumStartup;
    signal.throwIfAborted();
    ownedSymposiumHost?.beginShutdown();
    await settleSymposiumCleanup([
      drainSymposiumRuntimes(signal),
      ownedSymposiumHost?.drain(signal),
    ]);
  },
  close: async (signal) => {
    await ownedSymposiumHost?.closeAfterDrain(signal);
  },
  uncertain: () => {
    ownedSymposiumHost?.markShutdownUncertain();
  },
});
let workItemsListener: Awaited<ReturnType<typeof startWorkItemsGateway>>;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  closeTelosMainPublicationRuntime();
  stopSeatRotation();
  // Stop timers and dispatch now; the prompt store stays open until live
  // turns are interrupted and settled, so their stopped-chat follow-up can
  // still queue the requester wake (#1617) for the next process to deliver.
  await stopSessionPromptDispatch();
  deploymentRuntime.close();
  closeTaskExecution();
  releasePermissionAudit();
  stopRuntimePerformanceMonitor?.();
  log.info(`${signal} received — shutting down gracefully`);

  terminalService.detachAll();
  server.close();
  workItemsListener?.close();
  // End live turns before cleanup that can wait for minutes: launchd kills the
  // server after its exit timeout, and a killed server cannot stop the detached
  // CLI process groups. Startup recovery then ends each cut turn recoverably.
  // Shutdown aborts must not read as the operator cancelling pending questions:
  // startup reconciles them as expired, so they stay unanswered in Needs you.
  notificationCenter.releasePermissionLifecycle();
  const interruptedTurns = registry.abortOrdinaryRuntimeOwners();
  if (interruptedTurns) log.info('Live turns interrupted for shutdown', { interruptedTurns });
  await terminalPlanAdviserHost?.close();
  lifecycleAbort.abort();
  await knowledgePrewarming?.close();
  if (lifecycleTimer) clearInterval(lifecycleTimer);
  try {
    await warmPoolHost?.close();
  } catch (error) {
    log.warn('Warm pool shutdown retained uncertain ownership', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  openShellLifecycle?.store.close();
  try {
    await drainOwnedSymposium();
    await closeClaudeAccountLogin();
    await closeCapabilityOperationStores(AbortSignal.timeout(120_000));
    symposiumNativeHost?.registry.close();
    await finishAppShutdown(
      custodianControllerMode,
      async () => {
        skillWatcher.destroy();
        await signalProc.unwatchAll();
        wfTemplateStore.close();
        healthMonitor.destroy();
        overviewEmitter.destroy();
        releaseTelosWorkUpdates();
        releaseToolLibraryStatus();
        releaseStartupContextStatus();
        sseRegistry.destroy();
        chatSseRegistry.destroy();
        connRegistry.dispose(); // Stop periodic sync + clear state
        // After the live turns' settlement (and its requester wakes) above.
        await closeSessionPrompts();
        registry.dispose();
        await eventStore.closeSearchIndex();
        for (const client of wss.clients) {
          client.close(1001, 'Server shutting down');
        }
      },
      () => process.exit(0),
    );
  } catch {
    log.error('Symposium shutdown incomplete; retained resources require recovery');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

import { checkPort } from './port-check.js';

checkPort(PORT).then(async (inUse) => {
  if (shuttingDown) return;
  if (inUse) {
    log.error(`Port ${PORT} already in use. Another Mitzo instance may be running.`);
    log.error('Kill it or set a different PORT in .env.');
    process.exit(1);
  }

  if (custodianOwnerMode) throw Error('Use the dedicated custodian entry point');
  if (custodianControllerMode && process.env.MITZO_SYMPOSIUM_OWNED_HOST_CONFIG)
    throw Error('Controller cannot bootstrap an owned host');
  const symposiumConfig = process.env.MITZO_SYMPOSIUM_OWNED_HOST_CONFIG;
  if (symposiumConfig) {
    try {
      ownedSymposiumStartup = bootstrapConfiguredSymposiumHost(
        symposiumConfig,
        getSymposiumBootstrapDependencies(),
      ).then((host) => {
        ownedSymposiumHost = host;
        if (shuttingDown) host.beginShutdown();
        else installSymposiumProductionHost(host);
      });
      await ownedSymposiumStartup;
      if (shuttingDown) return;
    } catch {
      ownedSymposiumHost?.stop();
      log.error(
        'Owned Symposium startup failed. Check its private config, pinned profiles, and dedicated gateway setup.',
      );
      process.exit(1);
    }
  }

  // Plain HTTP listener for watchOS (can't trust self-signed TLS certs)
  if (USE_TLS) {
    const httpServer = createServer(app);
    const HTTP_PORT = PORT + 1;
    httpServer.listen(HTTP_PORT, BIND_HOST, () => {
      log.info(`HTTP listener for watchOS on http://localhost:${HTTP_PORT}`);
    });
  }

  // The new application's Work tab: off unless its credential file is configured.
  void startWorkItemsGateway({
    credentialFile: process.env.MITZO_WORK_ITEMS_CREDENTIAL_FILE,
    port: process.env.MITZO_WORK_ITEMS_PORT,
    reservedPorts: [PORT, PORT + 1],
    dbPath: () => telosDatabasePath(BASE_REPO),
    isOtherCredential: (candidate) =>
      isValidInternalToken(candidate) || candidate === process.env.MITZO_TELOS_IMPORT_TOKEN,
  }).then((listener) => {
    workItemsListener = listener;
    if (shuttingDown) listener?.close();
  });

  server.listen(PORT, BIND_HOST, () => {
    stopRuntimePerformanceMonitor = startRuntimePerformanceMonitor((message, fields) =>
      log.warn(message, fields),
    );
    const protocol = USE_TLS ? 'https' : 'http';
    log.info(`Chat Agent running on ${protocol}://localhost:${PORT}${USE_TLS ? ' (TLS)' : ''}`);

    // Start periodic sync for connection-level delivery guarantee
    connRegistry.startPeriodicSync();

    // Recover sessions left in incomplete states after crash/restart (Transport SSOT P0).
    // Must run before reconcileSessionsBackground() so reconciliation sees ENDED states.
    // Turns the restart cut end in a named recoverable state; unconfirmed Claude
    // SDK commands are settled so the next message is admitted. Nothing replays.
    recoverAfterRestart(eventStore, { excludeSymposium: custodianControllerMode });

    const repositoryMaintenance = startupRepositoryMaintenanceEnabled();
    // Eagerly reconcile sessions so the first /api/sessions request is fast and accurate.
    if (repositoryMaintenance) reconcileSessionsBackground();
    // Reconcile all task layouts without interpreting age or an empty in-memory
    // registry as disposal authority. Explicit discard owns physical retirement.
    const inboxDir = BASE_REPO ? join(BASE_REPO, 'mgmt_lib', 'inbox') : undefined;
    const repoEntries: [string, string][] = [['primary', BASE_REPO]];
    try {
      const config = getRepoConfig();
      repoEntries.push(...Object.entries(config.repos));
    } catch (err: unknown) {
      log.warn('failed to load repo config for worktree cleanup', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
    function collectActiveWtIds(): Set<string> {
      const ids = new Set<string>();
      for (const [, session] of registry.entries()) {
        if (session.wtId) ids.add(session.wtId);
      }
      return ids;
    }

    // A repository configured under two labels (e.g. primary and its named entry)
    // must be scanned once by cleanup, inventory roots and worktree counting.
    const scanEntries = dedupeRepoEntriesByPath(repoEntries);

    const cleanupPolicy = resolveWorktreeCleanupPolicy();
    log.info('worktree cleanup policy', { policy: cleanupPolicy });
    const repositoryState = join(codexPrivateDirectory(), 'repository-sources');
    const repositoryStoreAvailable = () => existsSync(join(repositoryState, 'workspaces.db'));
    /** Owner claims for every known allocation, shared by the inventory log and
     * the disk retention sweep. The per-session lookups are synchronous SQLite
     * reads, so the collector yields to the event loop between batches. */
    const collectLifecycleClaims = async (sessionLimit: number) => {
      const sessions = eventStore.listSessions(sessionLimit + 1);
      // Worktree records are keyed by label, so every configured label is looked up
      // even when two labels name the same physical repository.
      const claims = await collectSessionWorkspaceClaims({
        claims: repositoryStoreAvailable() ? getRepositoryWorkspaces(true).lifecycleClaims() : [],
        sessions: sessions.slice(0, sessionLimit),
        repoLabels: repoEntries.map(([label]) => label),
        latestWorktreePath: (sessionId, label) =>
          eventStore.getLatestWorktreePath(sessionId, label),
      });
      return { claims, truncated: sessions.length > sessionLimit };
    };
    const runWorktreeCleanup = runWorktreeCleanupForRepos({
      repoEntries: scanEntries,
      inboxDir,
      cleanupPolicy,
      collectActiveWtIds,
      cleanup: cleanupStaleWorktrees,
      inventory: async () => {
        const correlationStarted = performance.now();
        const { claims, truncated } = await collectLifecycleClaims(2000);
        await reportWorkspaceLifecycleInventory({
          roots: [
            ...scanEntries.flatMap(([, path]) =>
              ['.claude/worktrees', '.cursor/worktrees', '.claude/repository-tasks'].map((layout) =>
                join(path, layout),
              ),
            ),
            ordinaryWorkspaceTaskRoot(),
            repositoryState,
            join(repositoryState, 'archives'),
          ],
          claims,
          sessionsTruncated: truncated,
          correlationMs: performance.now() - correlationStarted,
          log: (message, fields) => log.info(message, fields),
        });
      },
      onError: (label, phase, err) => {
        log.warn(`${phase} worktree cleanup failed for ${label}`, {
          error: err instanceof Error ? err.message : 'unknown',
        });
      },
    });

    if (repositoryMaintenance) {
      runWorktreeCleanup('startup');
    } else {
      log.warn('repository reconciliation and worktree cleanup disabled for development isolation');
    }

    // --- Disk gauge, free-space floor and retention ---
    const retentionRoots: RetentionRoot[] = [
      ...scanEntries.flatMap(([label, path]): RetentionRoot[] => [
        {
          path: join(path, '.claude', 'worktrees'),
          bucket: `${label}-worktrees`,
          retirement: 'direct',
        },
        {
          path: join(path, '.cursor', 'worktrees'),
          bucket: `${label}-cursor-worktrees`,
          retirement: 'direct',
        },
        {
          path: join(path, '.claude', 'repository-tasks'),
          bucket: `${label}-repository-tasks`,
          retirement: 'direct',
        },
      ]),
      { path: ordinaryWorkspaceTaskRoot(), bucket: 'ordinary-tasks', retirement: 'none' },
    ];
    const releaseRoot =
      process.env.MITZO_RELEASE_ROOT || join(homedir(), 'tools', 'mitzo-releases');
    const diskUsage = startDiskUsageMonitor({
      path: BASE_REPO || process.cwd(),
      buckets: () => [
        ...retentionRoots.map((root) => ({ name: root.bucket, path: root.path })),
        { name: 'repository-sources', path: repositoryState },
        {
          name: 'releases',
          path: releaseRoot,
        },
        { name: 'logs', path: join(process.cwd(), 'logs') },
      ],
    });
    const retentionFacts: RetentionOwnerFacts = {
      isRunning: (sessionId) => !!registry.findBySessionId(sessionId),
      session: (sessionId) => eventStore.getSession(sessionId),
      hasUncertainCommand: (sessionId) => eventStore.hasUncertainOrdinaryCommand(sessionId),
      liveDirectories: () => {
        const paths = new Set<string>();
        for (const [, session] of registry.entries()) {
          if (session.cwd) paths.add(session.cwd);
          for (const { path } of session.worktreePaths.values()) paths.add(path);
        }
        return paths;
      },
    };
    const taskRetirementOwners: Parameters<typeof assertRepositoryTaskRetirement>[1] = {
      events: eventStore,
      registry,
      assertNativeStopped: (task) => getCodexConversationStore().assertRepositoryTaskStopped(task),
      protectedDirectories: [process.cwd()],
    };
    /** Ordinary chats keep their directory; only checkouts inside it retire. */
    const ordinaryContentsRetirement = (claim: WorkspaceLifecycleClaim) => {
      const [conversationId, ...others] = claim.resumeReferences;
      const meta = conversationId ? eventStore.getSession(conversationId) : null;
      if (others.length || !meta?.accountBinding || meta.ordinaryWorkspaceId !== claim.id)
        return undefined;
      const task = { conversationId, directory: claim.directory, binding: meta.accountBinding };
      return () => assertOrdinaryTaskRetirement(claim.id, task, taskRetirementOwners);
    };
    /** Owned tasks retire through their store with the same stopped-owner
     * authority as explicit chat removal. */
    const ownedTaskRetirement = (id: string) => {
      if (!repositoryStoreAvailable()) return undefined;
      const store = getRepositoryWorkspaces(true);
      const record = store.retirableTask(id);
      if (!record) return undefined;
      return () =>
        store.retireTask(record.id, record.binding, {
          reason: 'disk-retention',
          assertCurrent: async (current) => {
            if (!isDeepStrictEqual(current.binding, record.binding))
              throw Error('Workspace account binding changed');
          },
          assertTaskStopped: (current) =>
            assertRepositoryTaskRetirement(current, taskRetirementOwners),
        });
    };
    const isWithin = (path: string, directory: string) => {
      const suffix = relative(directory, path);
      return suffix === '' || (!suffix.startsWith('..') && !isAbsolute(suffix));
    };
    const retentionSnapshots = join(repositoryState, 'retention-snapshots');
    const retentionPolicy = repositoryMaintenance
      ? resolveRetentionPolicy()
      : { ...resolveRetentionPolicy(), mode: 'off' as const };
    const retention = startDiskRetention({
      policy: retentionPolicy,
      snapshotRoot: retentionSnapshots,
      collectTargets: async () => {
        mkdirSync(retentionSnapshots, { recursive: true, mode: 0o700 });
        const { claims, truncated } = await collectLifecycleClaims(20000);
        const targets = await collectRetentionTargets({
          roots: retentionRoots,
          claims,
          claimsTruncated: truncated,
          // Session worktrees are named after their session.
          fallbackClaim: (directory) => {
            const meta = eventStore.getSession(basename(directory));
            return meta
              ? {
                  id: meta.sessionId,
                  directory,
                  ownership: meta.conversationSource === 'external_import' ? 'external' : 'unknown',
                  state: meta.isActive ? 'active' : 'resumable',
                  activeCommands: meta.isActive ? 1 : 0,
                  queuedCommands: 0,
                  resumeReferences: [meta.sessionId],
                  leaseState: 'unknown',
                }
              : undefined;
          },
          facts: retentionFacts,
          ownedRetirement: (claim) => ownedTaskRetirement(claim.id),
          contentsRetirement: ordinaryContentsRetirement,
        });
        // Never sweep a tree that contains the running server.
        return targets.filter((target) => !isWithin(process.cwd(), target.directory));
      },
      archivePrunes: async () =>
        repositoryStoreAvailable() ? getRepositoryWorkspaces(true).archivePruneCandidates() : [],
      assertStillEligible: async (target) => assertRetentionOwnerIdle(target, retentionFacts),
    });
    setDiskStatusProviders({
      usage: diskUsage.report,
      retention: retention.report,
      retentionPreview: retention.preview,
      releaseJournal: join(releaseRoot, '.release-retention.jsonl'),
      spacePath: BASE_REPO || process.cwd(),
      retentionMode: retentionPolicy.mode,
    });

    const UPDATE_CHECK_INTERVAL_MS = 2 * 60 * 1000;
    setInterval(runUpdateCheck, UPDATE_CHECK_INTERVAL_MS);

    // --- Worktree observability ---

    // Log worktree inventory at startup
    for (const [label, repoPath] of scanEntries) {
      const count = countWorktrees(repoPath);
      if (count > 0) {
        log.info('worktree inventory', { repo: label, count });
      }
    }

    setInterval(() => {
      const stats = getWorktreeGuardStats();
      if (stats.denied > 0 || stats.allowed > 0) {
        log.info('worktree guard stats', stats);
      }
      resetWorktreeGuardStats();
    }, GUARD_STATS_INTERVAL_MS);

    if (repositoryMaintenance)
      setInterval(() => runWorktreeCleanup('periodic'), WORKTREE_CLEANUP_INTERVAL_MS);
  });
});

// Refresh account-scoped catalogs at startup and hourly without starting model turns.
const refreshAccountModels = () => {
  try {
    void loadAccountProfiles()
      .refresh()
      .catch(() => {});
  } catch {
    /* Invalid profiles remain visible as an account configuration error. */
  }
};
refreshAccountModels();
setInterval(refreshAccountModels, 60 * 60 * 1000).unref();
