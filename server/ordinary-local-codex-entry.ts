import { findReportableRuntimeFailure, SessionRuntimeError } from './session-runtime-error.js';
import { findProviderFailure, providerFailureTelemetry } from './provider-failure.js';
import { codexRuntimeErrorTelemetry } from './codex-runtime-diagnostics.js';
import {
  annotateAuthorityFailure,
  runtimeFailureDiagnostics,
  recordRuntimeFailure,
} from './runtime-failure-diagnostics.js';
import {
  capturePostAdoptionWire,
  observePostAdoptionWire,
  ordinaryWireFingerprint,
  isKnownPostAdoptionCapability,
} from './post-adoption-wire-admission.js';
import { dispatchOwnedOrdinaryCommand } from './ordinary-scoped-command.js';
import { RetainedLocalCodexRecovery } from './retained-local-codex-recovery.js';
import { context, trace } from '@opentelemetry/api';
import { contextFromTraceparent } from './trace-context.js';
import { startCommandTimingSpan, finishCommandTimingSpan } from './command-timing-trace.js';
import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import { sessionHarnessForProvider } from './session-harness-routing.js';
import { prepareDefaultOpenShellCommand } from './ordinary-openshell-default-workspace.js';
import { ordinaryWorkspaceTaskRoot } from './ordinary-workspace-runtime.js';
import type { OrdinaryWorkspaceRecord } from './ordinary-workspace-custody.js';
import {
  assertOrdinaryHistoricalAcknowledgement,
  assertOrdinaryWorkspaceHistoricalAcknowledgement,
} from './ordinary-command-historical-ack.js';
import {
  OrdinaryLocalVertexTarget,
  localVertexCapabilities,
} from './ordinary-local-vertex-capabilities.js';
import { canResumeOwnedLocalVertexDriver } from './ordinary-local-vertex-entry.js';
import { assertOrdinaryCodexContextIdentity } from './ordinary-codex-agent-context.js';
import {
  readOrdinaryCodexAgentProfile,
  ordinaryCodexAgentProfiles,
  ordinaryCodexAgentProfileRouteProjection,
} from './ordinary-codex-agent-profile.js';
import { composeOrdinaryRuntimeCapabilities } from './ordinary-runtime-capability-composition.js';
import {
  OrdinaryLocalResponsesTarget,
  localResponsesCapabilities,
  newLocalResponsesCapabilities,
} from './ordinary-local-responses-capabilities.js';
import { canResumeOwnedLocalResponsesDriver } from './chat.js';
import { createHash, randomUUID } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import {
  ORDINARY_COMMAND_STARTUP_TIMEOUT_MS,
  OrdinaryCodexFirstCommandSchema,
  OrdinaryWorkspaceFirstCommandSchema,
  OrdinaryWorkspaceContinuationCommandSchema,
  LocalCodexFirstCommandSchema,
  LocalCodexContinuationCommandSchema,
  OrdinaryRuntimeFirstCommandSchema,
  OrdinaryRuntimeContinuationCommandSchema,
  type AccountBinding,
  type SessionRuntimeBindingV2,
  type OrdinarySdkSettledCommand,
  runtimeFailureMessage,
} from '@mitzo/protocol';
export { LocalCodexFirstCommandSchema, type LocalCodexFirstCommand } from '@mitzo/protocol';
import { operatorAuthMiddleware, isAuthSessionCurrent, type AuthSession } from './auth.js';
import { requireSameOriginJson } from './connections-router.js';
import {
  bindAgentLibraryTransport,
  captureAgentLibraryAuthorization,
} from './agent-library-transport.js';
import { retainAgentContextAuthority } from './agent-context-authority.js';
import { loadAccountProfiles } from './account-profiles.js';
import { getAgentLibrary } from './agent-library-runtime.js';
import {
  getRepositoryWorkspaces,
  getOrdinaryWorkspaces,
  getLocalRepositoryWorkspaces,
} from './repository-workspace-runtime.js';
import {
  OrdinaryLocalCodexCapabilityCatalog,
  loadOrdinaryLocalCodexTarget,
} from './ordinary-local-codex-capabilities.js';
import { custodianControllerMode, custodianOwnerMode } from './symposium-custodian-mode.js';
import {
  BASE_REPO,
  eventStore,
  detachChatIfCurrentTransport,
  canResumeOwnedLocalCodexDriver,
} from './chat.js';
import { loadOrdinaryOpenShellCodexTarget } from './ordinary-openshell-codex-entry-owner.js';
import { projectOrdinaryOpenShellCodexCapabilities } from './ordinary-openshell-codex-route.js';
import { resolveOrdinarySessionRuntime } from './ordinary-session-runtime.js';
import {
  canResumeOwnedOpenShellCodexDriver,
  ownedOpenShellCodexContinuationTarget,
} from './ordinary-openshell-codex-entry.js';
import { getCodexConversationStore } from './codex-chat-session.js';
import { createLogger } from './logger.js';
import { observeLocalCodexPhase } from './local-codex-observation.js';
import { nativeStartupSessionId, reserveRepositoryStartup } from './ordinary-repository-startup.js';
import { liveTransportAuthSessionId } from './transport-auth-ownership.js';
import type { SessionSseRegistry } from './session-sse-registry.js';
import type { V2HandlerContext } from './ws-handler-v2.js';
import { withWorkspaceCheckScope } from './workspace-check-scope.js';

const unavailable = 'Local Codex entry unavailable';
const log = createLogger('local-codex-entry');

/** Whether a Local Mac engine is turned on for this host, by the same flags
 * the capabilities composition uses. Off is an expected absence, not a failure. */
export function ordinaryLocalEngineEnabled(harness: 'codex' | 'claude-sdk'): boolean {
  return (
    (harness === 'codex'
      ? process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED
      : process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED) === '1'
  );
}

/** Pure configured projection. Every dispatch still qualifies the actual host/account. */
function inventory(
  location: 'local' | 'openshell' = 'local',
  harness: 'codex' | 'responses' | 'claude-sdk' | 'gemini' = 'codex',
  retainedBinding?: SessionRuntimeBindingV2,
  continuation?: { conversationId: string; workspaceId: string },
) {
  const profiles = loadAccountProfiles();
  if (harness === 'claude-sdk') {
    if (location !== 'local' || process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED !== '1')
      throw Error(unavailable);
    const catalog = localVertexCapabilities(
      profiles,
      new OrdinaryLocalVertexTarget(),
      getAgentLibrary().list('user').versions,
      retainedBinding,
    );
    return { profiles, catalog, result: catalog.inventory() };
  }
  if (harness === 'responses' || harness === 'gemini') {
    if (
      location !== 'local' ||
      (harness === 'gemini'
        ? process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED
        : process.env.MITZO_ORDINARY_LOCAL_RESPONSES_ENABLED) !== '1'
    )
      throw Error(unavailable);
    const source = (retainedBinding ? localResponsesCapabilities : newLocalResponsesCapabilities)(
      profiles,
      new OrdinaryLocalResponsesTarget(process.env, harness),
      retainedBinding,
    );
    const catalog = {
      inventory: source.inventory,
      resolve(request: unknown) {
        const result = source.resolve(request);
        return retainedBinding &&
          result.status === 'compatible' &&
          !isDeepStrictEqual(result.binding, retainedBinding)
          ? { status: 'rejected' as const, code: 'account_identity_mismatch' as const }
          : result;
      },
    };
    return { profiles, catalog, result: catalog.inventory() };
  }
  if (location === 'openshell') {
    if (process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED !== '1') throw Error(unavailable);
    const configured = loadOrdinaryOpenShellCodexTarget();
    if (!configured) throw Error(unavailable);
    const projection = projectOrdinaryOpenShellCodexCapabilities({
      profiles,
      target: configured.target,
      deployment: 'ordinary',
    });
    if (
      retainedBinding &&
      continuation &&
      retainedBinding.execution.targetRevision !== configured.target.targetRevision
    ) {
      const meta = eventStore.getSession(continuation.conversationId);
      if (
        !meta?.accountBinding ||
        !isDeepStrictEqual(
          eventStore.getSessionRuntimeBinding(continuation.conversationId),
          retainedBinding,
        )
      )
        throw Error(unavailable);
      const custody = getCodexConversationStore().readOpenShellCustody(
        continuation.conversationId,
        meta.accountBinding,
      );
      if (
        !custody ||
        custody.workspace.workspaceId !== continuation.workspaceId ||
        !isDeepStrictEqual(custody.binding, retainedBinding)
      )
        throw Error(unavailable);
      const retainedTarget = ownedOpenShellCodexContinuationTarget(
        continuation.conversationId,
        custody.authSessionId,
        configured,
      );
      projection.catalog.targets = [retainedTarget];
    }
    return {
      profiles,
      agentContextPresets: configured.config.agentContextPresets,
      catalog: {
        inventory: () => projection.inventory,
        resolve: (request: unknown) => resolveOrdinarySessionRuntime(request, projection.catalog),
      },
      result: {
        ...projection.inventory,
        targets: [
          {
            targetId: configured.target.targetId,
            targetRevision: configured.target.targetRevision,
            label: 'OpenShell',
            location: 'openshell' as const,
            harness: 'codex' as const,
          },
        ],
        locations: [
          {
            location: 'openshell' as const,
            status: projection.inventory.routes.length
              ? ('configured' as const)
              : ('unavailable' as const),
            ...(projection.inventory.routes.length
              ? {}
              : { reason: 'No compatible OpenShell account is configured.' }),
          },
        ],
      },
    };
  }
  const target = loadOrdinaryLocalCodexTarget();
  const catalog = new OrdinaryLocalCodexCapabilityCatalog(profiles, target, 'ordinary');
  const result = catalog.inventory();
  result.accounts = result.accounts.filter(({ account, models }) => {
    try {
      const selected = profiles.localCodexProfile(
        profiles.resolve(account.accountId, models[0]?.id),
      );
      return selected.workspaceId === undefined && selected.nativeAuth === undefined;
    } catch {
      return false;
    }
  });
  const accounts = new Set(result.accounts.map(({ account }) => JSON.stringify(account)));
  result.routes = result.routes.filter(({ account }) => accounts.has(JSON.stringify(account)));
  if (!result.routes.length)
    result.locations = result.locations.map((location) =>
      location.location === 'local'
        ? { location: 'local', status: 'unavailable', reason: 'accounts_unavailable' }
        : location,
    );
  return { profiles, catalog, result, agentContextPresets: undefined };
}

export const ordinaryRepositoryRuntimeInventory = inventory;

/** Composes the accepted projections; never creates another selection registry. */
export function ordinaryCodexCapabilities() {
  const availableInventory = (
    location: 'local' | 'openshell',
    harness: 'codex' | 'responses' | 'claude-sdk' | 'gemini' = 'codex',
  ) => {
    try {
      return inventory(location, harness).result;
    } catch {
      // An unavailable route must not hide another configured environment.
      return undefined;
    }
  };
  const local =
    process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED === '1'
      ? availableInventory('local')
      : undefined;
  const responses =
    process.env.MITZO_ORDINARY_LOCAL_RESPONSES_ENABLED === '1'
      ? availableInventory('local', 'responses')
      : undefined;
  const vertex =
    process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED === '1'
      ? availableInventory('local', 'claude-sdk')
      : undefined;
  const gemini =
    process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED === '1'
      ? availableInventory('local', 'gemini')
      : undefined;
  const shell =
    process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED === '1'
      ? availableInventory('openshell')
      : undefined;
  const { accounts, routes } = composeOrdinaryRuntimeCapabilities(
    [local, shell, responses, vertex, gemini].map(
      (source) =>
        source && {
          ...source,
          routes: source.routes.map((route) => {
            const candidates = source.targets.filter(
              (target) => target.targetId === route.targetId && target.harness === route.harness,
            );
            if (candidates.length !== 1) throw Error(unavailable);
            return { ...route, location: candidates[0].location };
          }),
        },
    ),
  );
  const result = {
    version: 1,
    authority: 'configuration-only',
    defaultLocation: 'openshell',
    defaultLocalRepository: !!BASE_REPO && isAbsolute(BASE_REPO),
    capabilityRevision: createHash('sha256')
      .update(
        JSON.stringify([
          local?.capabilityRevision ?? null,
          shell?.capabilityRevision ?? null,
          responses?.capabilityRevision ?? null,
          vertex?.capabilityRevision ?? null,
          gemini?.capabilityRevision ?? null,
        ]),
      )
      .digest('hex'),
    accounts,
    targets: [
      ...(local?.targets ?? []),
      ...(shell?.targets ?? []),
      ...(responses?.targets ?? []),
      ...(vertex?.targets ?? []),
      ...(gemini?.targets ?? []),
    ],
    routes,
    locations: [
      [local, responses, vertex, gemini]
        .find((source) =>
          source?.locations.some(
            (entry) => entry.location === 'local' && entry.status === 'configured',
          ),
        )
        ?.locations.find((entry) => entry.location === 'local') ??
        local?.locations.find((entry) => entry.location === 'local') ??
        responses?.locations[0] ??
        vertex?.locations[0] ??
        gemini?.locations[0] ?? {
          location: 'local',
          status: 'unavailable',
          reason: [
            process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED,
            process.env.MITZO_ORDINARY_LOCAL_RESPONSES_ENABLED,
            process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED,
            process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED,
          ].includes('1')
            ? 'The configured Local Mac route is unavailable.'
            : 'Local Mac is not enabled.',
        },
      shell?.locations[0] ?? {
        location: 'openshell',
        status: 'unavailable',
        reason:
          process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED === '1'
            ? 'The configured OpenShell route is unavailable.'
            : 'OpenShell is not enabled.',
      },
    ],
  };
  if (result.accounts.length > 64 || Buffer.byteLength(JSON.stringify(result), 'utf8') > 1048576)
    throw Error(unavailable);
  return result;
}

/** Mounted inside the existing authenticated chat router. No legacy send claim or fallback. */
function createOwnedCodexEntryRouter(
  sse: SessionSseRegistry,
  ctx: Pick<V2HandlerContext, 'connRegistry' | 'sessionRegistry' | 'eventStore'>,
  general = false,
  ordinary = false,
): { router: Router; firstCommand: import('express').RequestHandler } {
  const router = Router();
  const unavailable = general
    ? 'Conversation runtime unavailable'
    : 'Local Codex entry unavailable';
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (
      (process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED !== '1' &&
        ((!general && !ordinary) ||
          (process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED !== '1' &&
            process.env.MITZO_ORDINARY_LOCAL_RESPONSES_ENABLED !== '1' &&
            process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED !== '1' &&
            process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED !== '1'))) ||
      custodianControllerMode ||
      custodianOwnerMode
    )
      return res.status(503).json({ ok: false, code: 'entry_disabled', error: unavailable });
    next();
  });
  router.use(operatorAuthMiddleware);
  router.get('/capabilities', async (req, res) => {
    try {
      const auth = res.locals.authSession as AuthSession | undefined;
      if (!auth || auth.expiresAt <= Date.now())
        return res
          .status(401)
          .json({ ok: false, code: 'interactive_auth_required', error: unavailable });
      if (req.query.modelAccount !== undefined) {
        const accountId = req.query.modelAccount;
        if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId))
          throw Error('Invalid model account');
        const profiles = loadAccountProfiles();
        if (!profiles.catalog().some((account) => account.id === accountId))
          throw Error('Model account unavailable');
        await profiles.refresh(req.query.refreshModels === '1', { accountId });
        if (!isAuthSessionCurrent(auth))
          return res
            .status(401)
            .json({ ok: false, code: 'interactive_auth_required', error: unavailable });
      }
      let result = general ? ordinaryCodexCapabilities() : inventory().result;
      let retainedAccount: SessionRuntimeBindingV2['account'] | undefined;
      if (general && req.query?.sessionId !== undefined) {
        const sessionId = req.query.sessionId;
        if (typeof sessionId !== 'string' || !/^\S{1,200}$/.test(sessionId))
          throw Error(unavailable);
        const binding = ctx.eventStore.getSessionRuntimeBinding(sessionId);
        const meta = ctx.eventStore.getSession(sessionId);
        // Prepared first commands may have workspace metadata before an event
        // binding exists. They keep the strict new-work projection above.
        if (binding?.version === 2 && binding.harness.implementation === 'responses') {
          if (!meta) throw Error(unavailable);
          const live = ctx.sessionRegistry.findBySessionId(sessionId)?.session;
          if (
            binding.execution.location !== 'local' ||
            (live
              ? live.ordinaryRuntimeOwner?.authSessionId !== auth.id ||
                live.ordinaryRuntimeOwner?.location !== 'local'
              : !canResumeOwnedLocalResponsesDriver(sessionId, auth.id))
          )
            throw Error(unavailable);
          const retained = inventory('local', 'responses', binding);
          if (
            retained.catalog.resolve({
              account: binding.account,
              harness: 'responses',
              targetId: binding.execution.targetId,
              mode: meta.mode,
            }).status !== 'compatible'
          )
            throw Error(unavailable);
          // Read-only metadata for this exact saved owner; new admission still
          // rejects Responses even if a client copies this retained revision.
          const projected = retained.result;
          retainedAccount = binding.account;
          result = projected;
        }
      }
      const agentProfiles = ordinaryCodexAgentProfiles(getAgentLibrary().list('user').versions);
      let shell: ReturnType<typeof loadOrdinaryOpenShellCodexTarget>;
      if (
        general &&
        result.routes.some((route) => 'location' in route && route.location === 'openshell')
      ) {
        try {
          shell = loadOrdinaryOpenShellCodexTarget();
        } catch {
          // A stale preset declaration must not erase another environment's inventory.
          // OpenShell recipes remain unavailable without their exact preset authority.
        }
      }
      const response = {
        ...result,
        accounts: result.accounts.filter(
          (entry) => !retainedAccount || isDeepStrictEqual(entry.account, retainedAccount),
        ),
        ...(req.query?.workspaceDefaults === '1'
          ? {
              defaultOpenShellWorkspace: result.routes.some(
                (route) =>
                  'location' in route &&
                  route.location === 'openshell' &&
                  route.harness === 'codex',
              ),
            }
          : {}),
        agentProfiles,
        routes: result.routes
          .filter((route) => !retainedAccount || isDeepStrictEqual(route.account, retainedAccount))
          .map((route) => {
            const location = 'location' in route ? route.location : 'local';
            const candidates = result.targets.filter(
              (target) =>
                target.targetId === route.targetId &&
                target.location === location &&
                target.harness === route.harness,
            );
            if (candidates.length !== 1) throw Error(unavailable);
            const target = candidates[0];
            const presets =
              target?.location === 'openshell' &&
              shell?.target.targetId === target.targetId &&
              shell?.target.targetRevision === target.targetRevision
                ? shell.config.agentContextPresets
                : undefined;
            return {
              ...route,
              ...ordinaryCodexAgentProfileRouteProjection(
                agentProfiles,
                route.account.provider,
                target.location,
                presets,
                ['responses', 'gemini', 'claude-sdk', 'codex'].includes(route.harness)
                  ? {
                      contextRecipes: route.harness === 'codex' ? 'supported' : 'none',
                      toolSelection:
                        ['responses', 'gemini', 'codex', 'claude-sdk'].includes(route.harness) &&
                        target.location === 'local',
                      toolRoute:
                        route.harness === 'codex'
                          ? 'codex-owned-local'
                          : route.harness === 'claude-sdk'
                            ? 'claude-sdk'
                            : 'local-api',
                    }
                  : undefined,
              ),
            };
          }),
      };
      if (Buffer.byteLength(JSON.stringify(response), 'utf8') > 1048576) throw Error(unavailable);
      return res.json(response);
    } catch (cause) {
      log.warn('Runtime model inventory unavailable', {
        code: 'runtime_model_inventory_unavailable',
        stage: 'capability_projection',
        errorType: cause instanceof Error ? cause.name : 'unknown',
      });
      return res.status(409).json({ ok: false, code: 'entry_unavailable', error: unavailable });
    }
  });
  // In-process early starts. A durable 'preparing' row without one here was
  // interrupted by a restart and is reported as a failed start.
  const earlyStarts = new Map<string, Promise<void>>();
  /** A not-yet-admitted early start keeps its original repository across a new
   * login of the same operator; another identity derives its own, unrelated one. */
  const retainedEarlyStartWorkspace = (clientMsgId: string, authSessionId: string) => {
    const retained = ctx.eventStore.ordinaryEarlyStarts.get(clientMsgId);
    return retained && ordinaryOperatorOwnsConversation(retained.authSessionId, authSessionId)
      ? retained.workspaceId
      : undefined;
  };
  const executeCommand =
    (
      continuation: boolean,
      observeOnly = false,
      withdrawOnly = false,
    ): import('express').RequestHandler =>
    async (req, res) => {
      // Workspace normalization and provider startup consume the same request
      // budget. A second phase must not restart the clock after preparation.
      const startupDeadline = performance.now() + ORDINARY_COMMAND_STARTUP_TIMEOUT_MS;
      const abortAtStartupDeadline = (controller: AbortController) => {
        const remaining = Math.max(0, startupDeadline - performance.now());
        if (remaining === 0) controller.abort();
        return setTimeout(() => controller.abort(), remaining);
      };
      const auth = res.locals.authSession as AuthSession | undefined;
      const connectionId = req.headers['x-connection-id'];
      const transport =
        typeof connectionId === 'string'
          ? ctx.connRegistry.get(connectionId)?.transport
          : undefined;
      if (!auth || auth.expiresAt <= Date.now())
        return res
          .status(401)
          .json({ ok: false, code: 'interactive_auth_required', error: unavailable });
      if (
        typeof connectionId !== 'string' ||
        !sse.isOpen(connectionId) ||
        !sse.isOwnedBy(connectionId, auth.id) ||
        !transport?.isOpen() ||
        liveTransportAuthSessionId(connectionId) !== auth.id
      )
        return res
          .status(403)
          .json({ ok: false, code: 'connection_unavailable', error: unavailable });
      const parsed = (
        ordinary
          ? continuation
            ? OrdinaryWorkspaceContinuationCommandSchema
            : OrdinaryWorkspaceFirstCommandSchema
          : general
            ? continuation
              ? OrdinaryRuntimeContinuationCommandSchema
              : OrdinaryRuntimeFirstCommandSchema
            : continuation
              ? LocalCodexContinuationCommandSchema
              : LocalCodexFirstCommandSchema
      ).safeParse(req.body);
      if (!parsed.success)
        return res.status(400).json({
          ok: false,
          code: 'invalid_request',
          error: general ? 'Invalid conversation command' : 'Invalid local first command',
        });
      let input = structuredClone(parsed.data);
      if (
        withdrawOnly &&
        (!continuation || input.runOn !== 'local' || input.runtime.harness !== 'claude-sdk')
      )
        return res.status(409).json({ ok: false, code: 'withdrawal_unavailable' });
      if (
        !withdrawOnly &&
        /^\s*\/(?:deliberate|fuse)(?:\s|$)/.test(input.payload.text) &&
        !ctx.eventStore.getSendCommand(input.clientMsgId)
      )
        return res.status(409).json({
          ok: false,
          code: 'paid_reasoning_entry_required',
          error:
            'Choose the account, model, target and output policy for every reasoning role, then use the paid reasoning action. Your ordinary draft has not been dispatched.',
          action: { endpoint: '/api/chat/send', selection: 'phaseSelections', preserveDraft: true },
          clientMsgId: input.clientMsgId,
        });

      const automaticLocalRepository =
        !ordinary &&
        !continuation &&
        input.runOn === 'local' &&
        (!('repositoryWorkspaceId' in input) || input.repositoryWorkspaceId === undefined);
      if (automaticLocalRepository) {
        const id =
          (
            (input.runtime.harness === 'codex'
              ? ctx.eventStore.observePreparedRepositoryCommandRouting(input.clientMsgId, true)
              : undefined
            )?.originalAdmission ?? ctx.eventStore.getOrdinaryCommandAdmission(input.clientMsgId)
          )?.workspace.workspaceId ||
          retainedEarlyStartWorkspace(input.clientMsgId, auth.id) ||
          nativeStartupSessionId(
            `local-repository:${auth.id}:${input.runtime.account.accountId}:${input.clientMsgId}`,
          );
        // Normalize through the same public shape so exact retries retain the
        // original canonical reservation and command fingerprints.
        input = (general ? OrdinaryRuntimeFirstCommandSchema : LocalCodexFirstCommandSchema).parse({
          ...input,
          repositoryWorkspaceId: id,
        });
      }
      let ordinaryInput = ordinary ? OrdinaryWorkspaceFirstCommandSchema.parse(input) : undefined;
      const defaultOpenShell =
        !ordinary &&
        general &&
        !continuation &&
        input.runOn === 'openshell' &&
        !('repositoryWorkspaceId' in input && input.repositoryWorkspaceId);
      if (defaultOpenShell) {
        const receipt = ctx.eventStore.getOrdinaryCommandAdmission(input.clientMsgId);
        if (observeOnly || receipt) {
          const send = ctx.eventStore.getSendCommand(input.clientMsgId);
          const meta = send?.sessionId ? ctx.eventStore.getSession(send.sessionId) : undefined;
          if (
            !receipt ||
            !send ||
            !meta?.ordinaryWorkspaceId ||
            meta.repositoryWorkspaceId != null ||
            receipt.workspace.workspaceId !== meta.ordinaryWorkspaceId
          )
            return res
              .status(409)
              .json({ ok: false, code: 'receipt_pending', clientMsgId: input.clientMsgId });
          // Recover only retained identity. Creating-login allocation provenance
          // comes from its original durable owners, never the current login.
          ordinaryInput = OrdinaryWorkspaceFirstCommandSchema.parse({
            ...input,
            version: 2,
            sessionId: send.sessionId,
            workspace: { kind: 'ordinary', workspaceId: meta.ordinaryWorkspaceId },
          });
          input = ordinaryInput;
        }
      }
      if (
        !observeOnly &&
        !ordinaryInput &&
        !ordinary &&
        general &&
        !continuation &&
        input.runOn === 'openshell' &&
        !('repositoryWorkspaceId' in input && input.repositoryWorkspaceId)
      ) {
        const controller = new AbortController();
        let authority: ReturnType<typeof retainAgentContextAuthority> | undefined;
        const timer = abortAtStartupDeadline(controller);
        try {
          const captured = captureAgentLibraryAuthorization(connectionId);
          captured.assertCurrent();
          if (captured.auth.id !== auth.id) throw Error(unavailable);
          authority = retainAgentContextAuthority({ ...captured.auth }, controller);
          const request = OrdinaryCodexFirstCommandSchema.parse(input);
          ordinaryInput = await prepareDefaultOpenShellCommand({
            input: request,
            authSessionId: auth.id,
            workspaces: getOrdinaryWorkspaces(),
            events: ctx.eventStore,
            taskRoot: () => ordinaryWorkspaceTaskRoot(true),
            signal: controller.signal,
            qualify: () => {
              authority!.assertCurrent();
              const { profiles, catalog, result, agentContextPresets } = inventory('openshell');
              const resolved = catalog.resolve(request.runtime);
              const account = result.accounts.find((a) =>
                isDeepStrictEqual(a.account, request.runtime.account),
              );
              const model = account?.models.find((m) => m.id === request.selection.model);
              const profile = readOrdinaryCodexAgentProfile(
                getAgentLibrary(),
                request.selection.agent,
              );
              if (
                result.capabilityRevision !== request.capabilityRevision ||
                resolved.status !== 'compatible' ||
                !account ||
                account.modelDiscovery.stale ||
                !model ||
                !profile ||
                profile.definition.contextRecipe ||
                request.selection.context.source !== 'none' ||
                !result.routes.some(
                  (r) =>
                    isDeepStrictEqual(r.account, request.runtime.account) &&
                    r.targetId === request.runtime.targetId &&
                    r.modes.some((mode) => mode === request.runtime.mode),
                ) ||
                (request.selection.thinking === null
                  ? !!model.reasoningEfforts?.length
                  : !model.reasoningEfforts?.includes(request.selection.thinking)) ||
                ordinaryCodexAgentProfileRouteProjection(
                  [profile],
                  account.account.provider,
                  'openshell',
                  agentContextPresets,
                  {
                    contextRecipes: 'supported',
                    toolSelection: false,
                    toolRoute: 'codex-owned-local',
                  },
                ).agentProfileRejections.length
              )
                throw Error(unavailable);
              assertOrdinaryCodexContextIdentity(
                profile,
                request.selection,
                undefined,
                account.account.provider,
              );
              return {
                binding: profiles.resolve(
                  request.runtime.account.accountId,
                  request.selection.model,
                ),
                agentProfile: profile,
              };
            },
          });
          authority.assertCurrent();
          input = ordinaryInput;
        } catch {
          return res.status(409).json({ ok: false, code: 'entry_unavailable', error: unavailable });
        } finally {
          clearTimeout(timer);
          authority?.release();
        }
      }
      // Keep the frozen browser body separate from its privately qualified
      // execution namespace. Receipt observation can use only a stored bridge.
      const originalLocalWire =
        continuation && !ordinary && input.runOn === 'local' && input.runtime.harness === 'codex'
          ? LocalCodexContinuationCommandSchema.parse(input)
          : undefined;
      let postAdoptionWire: ReturnType<typeof capturePostAdoptionWire> | undefined;
      let storedPostAdoptionWire: ReturnType<typeof observePostAdoptionWire>;
      let historicalCapabilityQualified = false;
      if (originalLocalWire) {
        try {
          storedPostAdoptionWire = observePostAdoptionWire(ctx.eventStore, originalLocalWire);
          if (storedPostAdoptionWire)
            input = {
              ...originalLocalWire,
              repositoryWorkspaceId:
                storedPostAdoptionWire.executionAdmission.workspace.workspaceId,
            };
          else if (
            !observeOnly &&
            !ctx.eventStore.getSendCommand(originalLocalWire.clientMsgId) &&
            ctx.eventStore.getSession(originalLocalWire.sessionId)?.repositoryWorkspaceId !==
              originalLocalWire.repositoryWorkspaceId
          ) {
            postAdoptionWire = capturePostAdoptionWire(ctx.eventStore, originalLocalWire, auth.id);
            input = {
              ...originalLocalWire,
              repositoryWorkspaceId: postAdoptionWire.target.executionWorkspace.workspaceId,
            };
          }
          const wirePrimary = postAdoptionWire?.target ?? storedPostAdoptionWire?.bridge;
          historicalCapabilityQualified =
            !!wirePrimary &&
            isKnownPostAdoptionCapability(
              ctx.eventStore,
              originalLocalWire,
              wirePrimary.primaryCommandId,
            );
        } catch {
          return res.status(409).json({
            ok: false,
            code: 'retained_command',
            error: unavailable,
            clientMsgId: originalLocalWire.clientMsgId,
            sessionId: originalLocalWire.sessionId,
          });
        }
      }
      const repositoryWorkspaceId =
        'repositoryWorkspaceId' in input ? input.repositoryWorkspaceId : undefined;
      let ordinaryWorkspace: OrdinaryWorkspaceRecord | undefined;
      if (input.selection.context.source === 'packs')
        return res.status(409).json({
          ok: false,
          code: 'native_context_unavailable',
          error:
            'Reusable context packs require a trusted native continuation barrier; native Codex context admission is unavailable.',
        });
      if (
        (input.runOn === 'local'
          ? input.runtime.harness === 'claude-sdk'
            ? process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED
            : ['responses', 'gemini'].includes(input.runtime.harness)
              ? input.runtime.harness === 'gemini'
                ? process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED
                : process.env.MITZO_ORDINARY_LOCAL_RESPONSES_ENABLED
              : process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED
          : process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED) !== '1'
      )
        return res.status(503).json({ ok: false, code: 'entry_disabled', error: unavailable });
      const sessionId = ordinaryInput
        ? ordinaryInput.sessionId
        : continuation
          ? (general
              ? OrdinaryRuntimeContinuationCommandSchema
              : LocalCodexContinuationCommandSchema
            ).parse(req.body).sessionId
          : nativeStartupSessionId(`repository:${repositoryWorkspaceId}`);
      const existingOwner = ctx.sessionRegistry.findBySessionId(sessionId);
      let recoverRetained = false;
      // Frozen browser identity remains original; only validated canonical
      // adoption evidence may select the current execution workspace.
      let retainedRouting: ReturnType<
        typeof ctx.eventStore.observePreparedRepositoryCommandRouting
      >;
      const assertRetainedRouting = () => {
        if (!retainedRouting) return;
        const current = ctx.eventStore.observePreparedRepositoryCommandRouting(
          input.clientMsgId,
          true,
        );
        if (!isDeepStrictEqual(current, retainedRouting)) throw Error(unavailable);
      };
      if (
        existingOwner &&
        !(['codex', 'claude-sdk'].includes(input.runtime.harness)
          ? ordinaryOperatorOwnsConversation(existingOwner.session.ownedLocalAuthSessionId, auth.id)
          : existingOwner.session.ownedLocalAuthSessionId === auth.id)
      )
        return res
          .status(403)
          .json({ ok: false, code: 'connection_unavailable', error: unavailable });
      try {
        const captured = captureAgentLibraryAuthorization(connectionId);
        captured.assertCurrent();
        if (captured.auth.id !== auth.id) throw Error(unavailable);
        // A settled Claude command can never run. Report its terminal outcome to
        // its own operator so the device retires its retained copy; refusing it as
        // an unconfirmed receipt would block every later message indefinitely.
        const settled =
          input.runOn === 'local' && input.runtime.harness === 'claude-sdk'
            ? ctx.eventStore.getSettledOrdinarySdkCommand(sessionId, input.clientMsgId)
            : undefined;
        if (
          settled &&
          ordinaryOperatorOwnsConversation(
            ctx.eventStore.getOrdinaryLocalVertexCustody(sessionId)?.authSessionId,
            auth.id,
          )
        ) {
          captured.assertCurrent();
          log.info('Retained Claude command already settled', {
            code: 'ordinary_sdk_command_settled',
            stage: observeOnly ? 'receipt' : withdrawOnly ? 'withdrawal' : 'dispatch',
            sessionId,
            clientMsgId: input.clientMsgId,
            settlement: settled.outcome,
          });
          return res.status(409).json({
            ok: false,
            code: 'command_settled',
            settlement: settled.outcome,
            error: settled.notice,
            clientMsgId: input.clientMsgId,
            sessionId,
          } satisfies OrdinarySdkSettledCommand);
        }
        if (input.runOn === 'local' && input.runtime.harness === 'codex') {
          retainedRouting = ctx.eventStore.observePreparedRepositoryCommandRouting(
            input.clientMsgId,
            true,
          );
          if (
            retainedRouting &&
            (retainedRouting.original.kind !== (ordinaryInput ? 'ordinary' : 'repository') ||
              retainedRouting.original.workspaceId !==
                (ordinaryInput ? ordinaryInput.workspace.workspaceId : repositoryWorkspaceId) ||
              ctx.eventStore.getSendCommand(input.clientMsgId)?.sessionId !== sessionId)
          )
            throw Error(unavailable);
        }
        if (
          !observeOnly &&
          continuation &&
          input.runOn === 'local' &&
          input.runtime.harness === 'codex' &&
          ctx.eventStore.getSendCommand(input.clientMsgId)
        ) {
          try {
            const native = getCodexConversationStore();
            const meta = ctx.eventStore.getSession(sessionId);
            if (
              meta?.accountBinding &&
              (!existingOwner || native.read(sessionId, meta.accountBinding).recovery)
            ) {
              RetainedLocalCodexRecovery.capture(ctx.eventStore, native, sessionId, auth.id, {
                clientMsgId: input.clientMsgId,
                capabilityRevision: input.capabilityRevision,
                runtime: input.runtime,
                selection: input.selection,
                payload: input.payload,
              });
              recoverRetained = true;
            }
          } catch {
            // A missing or possibly dispatched native row grants no recovery.
          }
        }
        if (ordinaryInput && !retainedRouting) {
          ordinaryWorkspace = getOrdinaryWorkspaces(true).getOrdinaryWorkspace(
            ordinaryInput.workspace.workspaceId,
          );
          const meta = ctx.eventStore.getSession(sessionId);
          const prepared = ctx.eventStore.getOrdinaryWorkspaceSessionPreparation(
            ordinaryWorkspace.allocationOperationId,
          );
          if (
            ordinaryWorkspace.conversationId !== sessionId ||
            !meta ||
            meta.ordinaryWorkspaceId !== ordinaryWorkspace.id ||
            meta.repositoryWorkspaceId != null ||
            meta.isHidden ||
            meta.cwd !== ordinaryWorkspace.directory ||
            prepared?.sessionId !== sessionId ||
            prepared.workspaceId !== ordinaryWorkspace.id ||
            prepared.preparationFingerprint !== ordinaryWorkspace.preparationFingerprint
          )
            throw Error(unavailable);
        }
        if (
          !recoverRetained &&
          (ordinaryInput
            ? assertOrdinaryWorkspaceHistoricalAcknowledgement(
                ctx.eventStore,
                sessionId,
                auth.id,
                ordinaryInput,
                !continuation,
              )
            : assertOrdinaryHistoricalAcknowledgement(
                ctx.eventStore,
                sessionId,
                auth.id,
                (general
                  ? continuation
                    ? OrdinaryRuntimeContinuationCommandSchema
                    : OrdinaryRuntimeFirstCommandSchema
                  : continuation
                    ? LocalCodexContinuationCommandSchema
                    : LocalCodexFirstCommandSchema
                ).parse(input),
                !continuation,
              ))
        ) {
          captured.assertCurrent();
          return res.status(202).json({
            ok: true,
            clientMsgId: input.clientMsgId,
            sessionId,
            dispatched: false,
            state: 'consumed',
          });
        }
      } catch {
        return res.status(409).json({
          ok: false,
          code: 'retained_command',
          error: unavailable,
          clientMsgId: input.clientMsgId,
          sessionId,
        });
      }
      const retainedEarlyStart = !continuation
        ? ctx.eventStore.ordinaryEarlyStarts.get(input.clientMsgId)
        : undefined;
      if (retainedEarlyStart && !ctx.eventStore.getSendCommand(input.clientMsgId)) {
        if (
          retainedEarlyStart.sessionId !== sessionId ||
          retainedEarlyStart.wireFingerprint !== ordinaryWireFingerprint(parsed.data)
        )
          return res.status(409).json({
            ok: false,
            code: 'retained_command',
            error: unavailable,
            clientMsgId: input.clientMsgId,
            sessionId,
          });
        if (earlyStarts.has(input.clientMsgId))
          return observeOnly
            ? res.status(409).json({
                ok: false,
                code: 'receipt_pending',
                clientMsgId: input.clientMsgId,
                sessionId,
              })
            : res.status(202).json({
                ok: true,
                clientMsgId: input.clientMsgId,
                sessionId,
                dispatched: false,
                state: 'preparing',
              });
        if (observeOnly) {
          const failure =
            retainedEarlyStart.runtimeFailure ??
            new SessionRuntimeError('runtime_unavailable').telemetry();
          return res.status(409).json({
            ok: false,
            code: 'entry_unavailable',
            error: runtimeFailureMessage(failure),
            runtimeFailure: failure,
            clientMsgId: input.clientMsgId,
            sessionId,
          });
        }
        // A deliberate resend of a failed start reruns the same reservation.
      }
      // This endpoint observes exact durable acceptance only. In particular it
      // cannot reserve workspaces, bootstrap a provider or dispatch a retry.
      if (observeOnly)
        return res
          .status(409)
          .json({ ok: false, code: 'receipt_pending', clientMsgId: input.clientMsgId, sessionId });
      if (
        !continuation &&
        input.runtime.harness !== sessionHarnessForProvider(input.runtime.account.provider)
      )
        return res.status(409).json({
          ok: false,
          code: 'new_work_harness_unsupported',
          error: 'The selected account does not support this harness for new work.',
          clientMsgId: input.clientMsgId,
          sessionId,
        });
      const savedBinding = ctx.eventStore.getSessionRuntimeBinding(sessionId);
      const retainedRuntimeBinding = savedBinding?.version === 2 ? savedBinding : undefined;
      if (continuation) {
        const meta = ctx.eventStore.getSession(sessionId);
        const binding = retainedRuntimeBinding;
        if (
          (!existingOwner &&
            !recoverRetained &&
            !(input.runOn === 'local'
              ? input.runtime.harness === 'claude-sdk'
                ? canResumeOwnedLocalVertexDriver(sessionId, auth.id)
                : ['responses', 'gemini'].includes(input.runtime.harness)
                  ? canResumeOwnedLocalResponsesDriver(sessionId, auth.id)
                  : canResumeOwnedLocalCodexDriver(sessionId, auth.id)
              : canResumeOwnedOpenShellCodexDriver(sessionId, auth.id))) ||
          !meta ||
          !binding ||
          (retainedRouting
            ? meta.repositoryWorkspaceId !== retainedRouting.execution.workspaceId ||
              meta.ordinaryWorkspaceId != null ||
              meta.cwd !== retainedRouting.execution.cwd
            : ordinaryInput
              ? meta.ordinaryWorkspaceId !== ordinaryInput.workspace.workspaceId ||
                meta.repositoryWorkspaceId != null
              : meta.repositoryWorkspaceId !== repositoryWorkspaceId ||
                meta.ordinaryWorkspaceId != null) ||
          binding.execution.location !== input.runOn ||
          binding.harness.implementation !== input.runtime.harness ||
          binding.version !== 2 ||
          binding.execution.targetId !== input.runtime.targetId ||
          !isDeepStrictEqual(binding.account, input.runtime.account)
        )
          return res
            .status(409)
            .json({ ok: false, code: 'bound_route_unavailable', error: unavailable });
      }
      if (withdrawOnly) {
        try {
          const captured = captureAgentLibraryAuthorization(connectionId);
          captured.assertCurrent();
          if (captured.auth.id !== auth.id) throw Error(unavailable);
          const wireFingerprint = ordinaryWireFingerprint(parsed.data);
          if (
            !ctx.eventStore.withdrawUnadmittedOrdinaryCommand({
              clientMsgId: input.clientMsgId,
              sessionId,
              wireFingerprint,
            })
          )
            return res.status(409).json({ ok: false, code: 'withdrawal_unavailable' });
          return res.status(200).json({
            ok: true,
            code: 'command_withdrawn',
            clientMsgId: input.clientMsgId,
            sessionId,
            wireFingerprint,
          });
        } catch (cause) {
          log.warn('Ordinary command withdrawal unavailable', {
            sessionId,
            clientMsgId: input.clientMsgId,
            ...runtimeFailureDiagnostics(annotateAuthorityFailure(cause, 'command_withdrawal')),
          });
          return res.status(409).json({ ok: false, code: 'withdrawal_unavailable' });
        }
      }
      const controller = new AbortController();
      let authority: ReturnType<typeof retainAgentContextAuthority> | undefined;
      let releaseBinding: (() => void) | undefined;
      let releaseStartup: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let preparationCheck = 'operator_authority';
      let detached = false;
      const describeFailure = (error: unknown) => {
        const preparationFailure = annotateAuthorityFailure(error, preparationCheck);
        // A reviewed provider refusal in the chain (e.g. image input the
        // selected model cannot read) keeps its stable code and message instead
        // of collapsing into the generic runtime-unavailable text.
        const providerFailure = findProviderFailure(preparationFailure);
        // A free-space floor refusal is reported by name: it is the actionable cause.
        const retainedFailure =
          findReportableRuntimeFailure(preparationFailure) ??
          new SessionRuntimeError('runtime_unavailable', { cause: preparationFailure });
        const span = trace.getActiveSpan();
        // The span names the reported failure and keeps the failing stage from the
        // original chain (for example claude.owned_startup), as the log line does.
        if (span) recordRuntimeFailure(span, preparationFailure, retainedFailure);
        let state: string | undefined;
        let receiptObservationUnavailable = false;
        try {
          if (ctx.eventStore.getSendCommand(input.clientMsgId)?.sessionId === sessionId)
            state = (
              input.runOn === 'local' && input.runtime.harness === 'codex'
                ? ctx.eventStore.getOrdinaryLocalCommandExecutionAdmission(input.clientMsgId)
                : ctx.eventStore.getOrdinaryCommandAdmission(input.clientMsgId)
            )?.state;
        } catch {
          receiptObservationUnavailable = true;
        }
        log.warn('Ordinary command preparation failed', {
          sessionId,
          clientMsgId: input.clientMsgId,
          ...codexRuntimeErrorTelemetry(error instanceof Error ? error : retainedFailure),
          ...retainedFailure.telemetry(),
          ...(providerFailure ? providerFailureTelemetry(providerFailure) : {}),
          ...runtimeFailureDiagnostics(preparationFailure),
          state: state ?? (receiptObservationUnavailable ? 'unavailable' : 'not_admitted'),
          ...(receiptObservationUnavailable ? { receiptObservationUnavailable: true } : {}),
        });
        return {
          body: {
            ok: false,
            code: state ? 'retained_command' : 'entry_unavailable',
            error: providerFailure?.message ?? retainedFailure.publicMessage(),
            ...(providerFailure ? { providerFailure } : {}),
            runtimeFailure: retainedFailure.telemetry(),
            clientMsgId: input.clientMsgId,
            sessionId,
            ...(state ? { state } : {}),
          },
        };
      };

      const cleanup = () => {
        try {
          if (!transport.isOpen()) {
            const current = ctx.sessionRegistry.findBySessionId(sessionId);
            if (current) detachChatIfCurrentTransport(current.clientId, transport);
          }
        } catch {
          log.warn('Local chat attachment cleanup remains unconfirmed', { sessionId });
        }
        if (timer) clearTimeout(timer);
        releaseStartup?.();
        releaseBinding?.();
        authority?.release();
      };
      try {
        const captured = captureAgentLibraryAuthorization(connectionId);
        captured.assertCurrent();
        if (captured.auth.id !== auth.id) throw Error(unavailable);
        authority = retainAgentContextAuthority({ ...captured.auth }, controller);
        // Detach does not revoke login authority. This server-only binding survives
        // source preparation awaits; the driver separately retains the same subject.
        const operatorConnectionId = `owned-local-entry:${randomUUID()}`;
        releaseBinding = bindAgentLibraryTransport(operatorConnectionId, { ...captured.auth });
        releaseStartup = reserveRepositoryStartup(sessionId);
        timer = abortAtStartupDeadline(controller);
        authority.assertCurrent();
        preparationCheck = 'runtime_inventory';
        const { profiles, catalog, result, agentContextPresets } = inventory(
          input.runOn,
          input.runtime.harness,
          continuation ? retainedRuntimeBinding : undefined,
        );
        preparationCheck = 'capability_revision';
        if (
          !recoverRetained &&
          result.capabilityRevision !== input.capabilityRevision &&
          !historicalCapabilityQualified
        )
          throw Error(unavailable);
        preparationCheck = 'runtime_route';
        if (
          !result.routes.some(
            (route) =>
              isDeepStrictEqual(route.account, input.runtime.account) &&
              route.targetId === input.runtime.targetId &&
              route.modes.some((mode) => mode === input.runtime.mode),
          ) ||
          catalog.resolve(input.runtime).status !== 'compatible'
        )
          throw Error(unavailable);
        preparationCheck = 'model_selection';
        const account = result.accounts.find((entry) =>
          isDeepStrictEqual(entry.account, input.runtime.account),
        );
        const model = account?.models.find((entry) => entry.id === input.selection.model);
        if (
          !account ||
          account.modelDiscovery.stale ||
          !model ||
          (input.selection.thinking === null
            ? !!model.reasoningEfforts?.length
            : !model.reasoningEfforts?.includes(input.selection.thinking))
        )
          throw Error(unavailable);
        preparationCheck = 'account_binding';
        const binding: AccountBinding = profiles.resolve(
          input.runtime.account.accountId,
          input.selection.model,
        );
        const { accountId, provider, profileRevision } = binding;
        if (!isDeepStrictEqual({ accountId, provider, profileRevision }, input.runtime.account))
          throw Error(unavailable);
        if (input.runOn === 'local' && input.runtime.harness === 'codex') {
          const selected = profiles.localCodexProfile(binding);
          if (selected.nativeAuth !== undefined || selected.workspaceId !== undefined)
            throw Error(unavailable);
        }
        preparationCheck = 'agent_profile';
        const profile = readOrdinaryCodexAgentProfile(getAgentLibrary(), input.selection.agent);
        if (!profile || profile.definition.contextRecipe?.source === 'packs')
          throw Error(unavailable);
        preparationCheck = 'agent_context';
        assertOrdinaryCodexContextIdentity(profile, input.selection, undefined, binding.provider);
        preparationCheck = 'agent_profile_route';
        if (
          ordinaryCodexAgentProfileRouteProjection(
            [profile],
            binding.provider,
            input.runOn,
            agentContextPresets,
            {
              contextRecipes: 'supported',
              toolSelection:
                input.runOn === 'local' &&
                ['responses', 'gemini', 'codex', 'claude-sdk'].includes(input.runtime.harness),
              toolRoute:
                input.runtime.harness === 'codex'
                  ? 'codex-owned-local'
                  : input.runtime.harness === 'claude-sdk'
                    ? 'claude-sdk'
                    : 'local-api',
            },
          ).agentProfileRejections.length
        )
          throw Error(unavailable);
        preparationCheck = 'workspace_selection';
        if (!ordinaryInput && (!BASE_REPO || !isAbsolute(BASE_REPO))) throw Error(unavailable);
        if (automaticLocalRepository) {
          authority.assertCurrent();
          await observeLocalCodexPhase('repository_selection', () =>
            getLocalRepositoryWorkspaces().selectLocalRepository(
              binding,
              'primary',
              {
                runOn: 'local',
                runtime: {
                  account: input.runtime.account,
                  harness: input.runtime.harness,
                  targetId: input.runtime.targetId,
                },
              },
              controller.signal,
              repositoryWorkspaceId!,
            ),
          );
          authority.assertCurrent();
        }
        preparationCheck = 'workspace_identity';
        const preparedRepository =
          !ordinaryInput && !continuation
            ? ctx.eventStore.getOrdinarySessionPreparationForConversation(sessionId)
            : undefined;
        const preparedRepositoryRecord = preparedRepository
          ? getRepositoryWorkspaces(true).get(preparedRepository.workspaceId)
          : undefined;
        if (preparedRepository) {
          const meta = ctx.eventStore.getSession(sessionId);
          const resolved = catalog.resolve(input.runtime);
          if (
            input.runOn !== 'local' ||
            input.runtime.harness !== 'codex' ||
            preparedRepository.workspaceId !== repositoryWorkspaceId ||
            preparedRepository.sessionId !== sessionId ||
            (preparedRepository.firstCommandId !== null &&
              preparedRepository.firstCommandId !== input.clientMsgId) ||
            resolved.status !== 'compatible' ||
            !isDeepStrictEqual(resolved.binding, preparedRepository.settings.binding) ||
            !isDeepStrictEqual(input.selection, preparedRepository.settings.selection) ||
            !meta ||
            meta.isHidden ||
            meta.ordinaryWorkspaceId != null ||
            meta.repositoryWorkspaceId !== repositoryWorkspaceId ||
            meta.cwd !== preparedRepositoryRecord?.directory ||
            !preparedRepositoryRecord?.hostReservation ||
            !preparedRepositoryRecord.ordinaryPreparation ||
            !isDeepStrictEqual(meta.accountBinding, binding)
          )
            throw Error(unavailable);
        }
        assertRetainedRouting();
        const executionRepositoryId =
          retainedRouting?.execution.workspaceId ?? repositoryWorkspaceId;
        const retainedRepository =
          (!ordinaryInput || retainedRouting) && executionRepositoryId
            ? getRepositoryWorkspaces(true).get(executionRepositoryId)
            : undefined;
        const reservation = {
          id: ordinaryWorkspace ? ordinaryWorkspace.id : executionRepositoryId!,
          binding: ordinaryWorkspace
            ? ordinaryWorkspace.binding
            : continuation
              ? ctx.eventStore.getSession(sessionId)!.accountBinding!
              : binding,
          conversationId: sessionId,
          taskRoot: ordinaryWorkspace
            ? ordinaryWorkspace.hostReservation.taskRoot
            : (retainedRepository?.hostReservation?.taskRoot ??
              (retainedRepository?.localSource
                ? join(retainedRepository.localSource.path, '.claude', 'worktrees')
                : join(BASE_REPO, '.claude', 'repository-tasks'))),
          ...(ordinaryWorkspace
            ? { commandFingerprint: ordinaryWorkspace.preparationFingerprint }
            : !continuation
              ? {
                  commandFingerprint:
                    preparedRepository?.preparationFingerprint ??
                    createHash('sha256').update(JSON.stringify(input)).digest('hex'),
                }
              : {}),
          runtimeBinding: (() => {
            const resolved = catalog.resolve(input.runtime);
            if (resolved.status !== 'compatible') throw Error(unavailable);
            return resolved.binding;
          })(),
        };
        // Reservation, worktree creation and provider startup. A new Claude chat
        // runs this behind its acknowledgement; every other command awaits it.
        // Workspace reservation and provider startup run behind the receipt for a
        // new Claude chat: its identity is fixed by the selected repository.
        const earlyStart =
          automaticLocalRepository &&
          input.runtime.harness === 'claude-sdk' &&
          !preparedRepository &&
          !originalLocalWire;
        const startupAuthority = authority;
        const completeStartup = async (phase?: (name: 'workspace' | 'starting') => void) => {
          phase?.('workspace');
          preparationCheck = 'workspace_reservation';
          startupAuthority.assertCurrent();
          if (!ordinaryInput && !continuation && input.runOn === 'local')
            await observeLocalCodexPhase('repository_reservation', () =>
              getRepositoryWorkspaces(true).reserveHostTask({
                ...reservation,
                signal: controller.signal,
              }),
            );
          else if (!ordinaryInput && !continuation)
            await getRepositoryWorkspaces(true).reserveOrdinarySandboxTask({
              ...reservation,
              signal: controller.signal,
            });
          startupAuthority.assertCurrent();
          preparationCheck = 'live_owner';
          const live = ctx.sessionRegistry.findBySessionId(sessionId);
          if (
            live &&
            !(['codex', 'claude-sdk'].includes(input.runtime.harness)
              ? ordinaryOperatorOwnsConversation(live.session.ownedLocalAuthSessionId, auth.id)
              : live.session.ownedLocalAuthSessionId === auth.id)
          )
            throw Error(unavailable);
          ctx.connRegistry.watch(connectionId, sessionId);
          ctx.connRegistry.setActive(connectionId, sessionId);
          const command = {
            clientMsgId: input.clientMsgId,
            capabilityRevision: input.capabilityRevision,
            runtime: input.runtime,
            selection: input.selection,
            payload: input.payload,
          };
          assertRetainedRouting();
          const dispatchCurrentCommand = () =>
            dispatchOwnedOrdinaryCommand({
              transport,
              clientId: `${connectionId}:${sessionId}`,
              sessionId,
              commandId: input.clientMsgId,
              command,
              reservation,
              operatorConnectionId,
              ownerConnectionId: connectionId,
              ownerAuthSessionId: auth.id,
              signal: controller.signal,
              continuation,
              recovery: recoverRetained,
              existingOwner: Boolean(existingOwner),
              workspaceKind: ordinaryInput && !retainedRouting ? 'ordinary' : 'repository',
              ...(!continuation && ordinaryWorkspace
                ? { preparationOperationId: ordinaryWorkspace.allocationOperationId }
                : preparedRepository
                  ? { preparationOperationId: preparedRepository.allocationOperationId }
                  : {}),
              profile,
              ...(input.runOn === 'openshell'
                ? { sandboxWorkdir: loadOrdinaryOpenShellCodexTarget()!.config.workdir }
                : {}),
            });
          preparationCheck = 'command_dispatch';
          phase?.('starting');
          const resultCommand = originalLocalWire
            ? await ctx.eventStore.withOrdinaryCommandWireAdmission(
                {
                  sessionId,
                  commandId: input.clientMsgId,
                  wireFingerprint: ordinaryWireFingerprint(originalLocalWire),
                  ...((postAdoptionWire?.target ?? storedPostAdoptionWire?.bridge)
                    ? { bridge: postAdoptionWire?.target ?? storedPostAdoptionWire!.bridge }
                    : {}),
                  ...(historicalCapabilityQualified
                    ? { historicalCapabilityRevision: originalLocalWire.capabilityRevision }
                    : {}),
                },
                () => {
                  startupAuthority.assertCurrent();
                  assertRetainedRouting();
                  postAdoptionWire?.assertCurrentSync();
                  if (
                    historicalCapabilityQualified &&
                    !isKnownPostAdoptionCapability(
                      ctx.eventStore,
                      originalLocalWire,
                      (postAdoptionWire?.target ?? storedPostAdoptionWire!.bridge!)
                        .primaryCommandId,
                    )
                  )
                    throw Error(unavailable);
                },
                dispatchCurrentCommand,
              )
            : await dispatchCurrentCommand();
          preparationCheck = 'command_receipt';
          startupAuthority.assertCurrent();
          const receipt =
            input.runOn === 'local' && input.runtime.harness === 'codex'
              ? ctx.eventStore.getOrdinaryLocalCommandExecutionAdmission(input.clientMsgId)
              : ctx.eventStore.getOrdinaryCommandAdmission(input.clientMsgId);
          if (!receipt || ctx.eventStore.getSendCommand(input.clientMsgId)?.sessionId !== sessionId)
            throw Error(unavailable);
          return { resultCommand, receipt };
        };
        if (earlyStart) {
          const wire = {
            clientMsgId: input.clientMsgId,
            sessionId,
            workspaceId: repositoryWorkspaceId!,
            authSessionId: auth.id,
            wireFingerprint: ordinaryWireFingerprint(parsed.data),
          };
          ctx.eventStore.ordinaryEarlyStarts.begin(wire);
          ctx.connRegistry.watch(connectionId, sessionId);
          ctx.connRegistry.setActive(connectionId, sessionId);
          const progress = (event: Record<string, unknown>) => {
            try {
              transport.send({
                type: 'ordinary_start_progress',
                sessionId,
                clientMsgId: input.clientMsgId,
                ...event,
              } as never);
            } catch {
              // The receipt endpoint retains the outcome for reconnecting clients.
            }
          };
          detached = true;
          const running = (async () => {
            try {
              await completeStartup((name) => progress({ phase: name }));
              ctx.eventStore.ordinaryEarlyStarts.complete(input.clientMsgId);
              progress({ phase: 'started' });
            } catch (error) {
              const failure = describeFailure(error);
              try {
                ctx.eventStore.ordinaryEarlyStarts.fail(
                  input.clientMsgId,
                  failure.body.runtimeFailure,
                );
              } catch (cause) {
                log.warn('Early start failure could not be retained', {
                  code: 'early_start_failure_unretained',
                  sessionId,
                  clientMsgId: input.clientMsgId,
                  ...runtimeFailureDiagnostics(cause),
                });
              }
              progress({
                phase: 'failed',
                error: failure.body.error,
                runtimeFailure: failure.body.runtimeFailure,
              });
            } finally {
              cleanup();
              earlyStarts.delete(input.clientMsgId);
            }
          })();
          earlyStarts.set(input.clientMsgId, running);
          return res.status(202).json({
            ok: true,
            clientMsgId: input.clientMsgId,
            sessionId,
            dispatched: false,
            state: 'preparing',
          });
        }
        const { resultCommand, receipt } = await completeStartup();
        return res.status(202).json({
          ok: true,
          clientMsgId: input.clientMsgId,
          sessionId: resultCommand.sessionId,
          dispatched: resultCommand.dispatched,
          state: receipt.state,
        });
      } catch (error) {
        const failure = describeFailure(error).body;
        // A Claude startup that failed before any SDK query settles its own
        // claim; report that terminal outcome rather than an unconfirmed receipt.
        let settled: ReturnType<typeof ctx.eventStore.getSettledOrdinarySdkCommand>;
        try {
          settled =
            input.runOn === 'local' && input.runtime.harness === 'claude-sdk'
              ? ctx.eventStore.getSettledOrdinarySdkCommand(sessionId, input.clientMsgId)
              : undefined;
        } catch (cause) {
          log.warn('Settled command observation unavailable', {
            code: 'ordinary_sdk_settlement_unobserved',
            stage: 'dispatch_failure',
            sessionId,
            clientMsgId: input.clientMsgId,
            ...runtimeFailureDiagnostics(cause),
          });
        }
        return res.status(409).json(
          settled
            ? ({
                ok: false,
                code: 'command_settled',
                settlement: settled.outcome,
                // A classified cause names what failed; otherwise the sanctioned outcome.
                error:
                  failure.runtimeFailure.runtimeFailureCode === 'runtime_unavailable'
                    ? settled.notice
                    : failure.error,
                clientMsgId: input.clientMsgId,
                sessionId,
                runtimeFailure: failure.runtimeFailure,
              } satisfies OrdinarySdkSettledCommand)
            : failure,
        );
      } finally {
        if (!detached) cleanup();
      }
    };
  const sendCommand = (
    continuation: boolean,
    observeOnly = false,
    withdrawOnly = false,
  ): import('express').RequestHandler => {
    const execute = executeCommand(continuation, observeOnly, withdrawOnly);
    return async (req, res, next) => {
      const header = req.headers.traceparent;
      const parent = typeof header === 'string' ? contextFromTraceparent(header) : context.active();
      const span = startCommandTimingSpan('codex.command.http', req.body?.clientMsgId, parent);
      try {
        // One command request is one workspace-check scope. Work it detaches
        // (an early start) outlives the scope and therefore checks afresh.
        return await withWorkspaceCheckScope(() =>
          context.with(span ? trace.setSpan(parent, span) : parent, () =>
            Promise.resolve(execute(req, res, next)),
          ),
        );
      } finally {
        finishCommandTimingSpan(span, res.statusCode);
      }
    };
  };
  router.post(ordinary ? '/first' : '/send', requireSameOriginJson, sendCommand(false));
  router.post('/continue', requireSameOriginJson, sendCommand(true));
  router.post('/continue/withdraw', requireSameOriginJson, sendCommand(true, false, true));
  router.post(
    ordinary ? '/first/receipt' : '/send/receipt',
    requireSameOriginJson,
    sendCommand(false, true),
  );
  router.post('/continue/receipt', requireSameOriginJson, sendCommand(true, true));
  return { router, firstCommand: sendCommand(false) };
}

/** Reuses the ordinary HTTP admission owner for explicitly reviewed linked
 * native continuation. The caller supplies operator auth and same-origin JSON
 * middleware; the handler still verifies current SSE ownership and capability. */
export function createOwnedCodexFirstCommandHandler(
  sse: SessionSseRegistry,
  ctx: Pick<V2HandlerContext, 'connRegistry' | 'sessionRegistry' | 'eventStore'>,
): import('express').RequestHandler {
  return createOwnedCodexEntryRouter(sse, ctx, true).firstCommand;
}

export function createOwnedLocalCodexEntryRouter(
  sse: SessionSseRegistry,
  ctx: Pick<V2HandlerContext, 'connRegistry' | 'sessionRegistry' | 'eventStore'>,
  general = false,
): Router {
  return createOwnedCodexEntryRouter(sse, ctx, general).router;
}
/** Explicit ordinary V2 wire; no repository or alternate-provider fallback. */
export function createOwnedOrdinaryWorkspaceCommandRouter(
  sse: SessionSseRegistry,
  ctx: Pick<V2HandlerContext, 'connRegistry' | 'sessionRegistry' | 'eventStore'>,
): Router {
  return createOwnedCodexEntryRouter(sse, ctx, false, true).router;
}
