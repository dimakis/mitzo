import { loadAccountProfiles } from './account-profiles.js';
import { reopenClaudeSdkCredentials } from './claude-sdk-credentials.js';
import { registerWorkspaceRuntimeAuthorityPaths } from './workspace-runtime-private-paths.js';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SessionTransport, ManagedSession } from '@mitzo/harness';
import { hasPersistentRevocationAuthority } from './auth.js';
import { captureAgentLibraryAuthorization } from './agent-library-transport.js';
import { retainNativeHostToolOperator } from './native-host-tool-operator.js';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import { getAgentLibrary } from './agent-library-runtime.js';
import { getRepositoryWorkspaces } from './repository-workspace-runtime.js';
import type { HostRepositoryReservationInput } from './repository-workspaces.js';
import { eventStore, registry, startChat, BASE_REPO, getConnectionRegistry } from './chat.js';
import {
  OrdinaryLocalVertexOwnedRuntime,
  type OrdinaryLocalVertexOwnedDispatch,
} from './ordinary-local-vertex-owned-runtime.js';
import { OrdinaryLocalVertexSdkAuthority } from './ordinary-local-vertex-sdk-authority.js';
import { OrdinaryLocalVertexCommandOwner } from './ordinary-local-vertex-command-owner.js';
import { OrdinarySdkTurnEvidence } from './ordinary-sdk-turn-evidence.js';
import { deliverRetainedSessionEvent } from './query-loop.js';
import type { OrdinarySdkCommandToolAuthority } from './ordinary-local-vertex-sdk-query.js';
import type { OrdinaryTurnLifecycle } from './ordinary-turn-lifecycle.js';
import { OrdinaryLocalVertexCommandRequestSchema } from './ordinary-local-codex-admission.js';
import { assertOwnedVertexQueueControl } from './ordinary-local-vertex-queue.js';
import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import { SharedAuthorityProof } from './shared-authority-proof.js';
import type { AuthSession } from './auth.js';
import { acceptResume, refuseResume } from './resume-refusal.js';
const unavailable = () => Error('Owned Local Claude runtime unavailable');
/**
 * Startup dispatches currently owned by this process. A command is durably
 * `uncertain` from its dispatch claim until the SDK accepts its input, which
 * spans workspace preparation and SDK startup. Read-only status uses this to
 * tell that expected in-flight window apart from an orphaned dispatch (for
 * example after a restart). It grants no dispatch or admission authority.
 */
const startupDispatches = new Map<
  string,
  { commandId: string; owner: OrdinaryLocalVertexOwnedRuntime }
>();
export function ownedLocalVertexStartupInFlight(sessionId: string, authSessionId: string): boolean {
  const startup = startupDispatches.get(sessionId);
  return (
    !!startup &&
    !startup.owner.signal.aborted &&
    ordinaryOperatorOwnsConversation(startup.owner.authSessionId, authSessionId) &&
    // Any other uncertain command is not this startup's and keeps its warning.
    !eventStore.hasUncertainOrdinaryCommand(sessionId, startup.commandId)
  );
}
export async function continueOwnedLocalVertexQueue(
  sessionId: string,
  authorization: AuthSession | undefined,
  connectionId?: string,
) {
  assertOwnedVertexQueueControl(eventStore, sessionId, authorization);
  if (!connectionId) throw unavailable();
  const captured = captureAgentLibraryAuthorization(connectionId);
  captured.assertCurrent();
  const owner = registry.findBySessionId(sessionId)?.session.ordinaryRuntimeOwner;
  if (
    !owner?.sdkTurns ||
    !ordinaryOperatorOwnsConversation(owner.authSessionId, authorization?.id) ||
    captured.auth.id !== authorization?.id
  )
    throw unavailable();
  await owner.sdkTurns.resumeQueue();
}
export function canResumeOwnedLocalVertexDriver(sessionId: string, authSessionId: string): boolean {
  let check = 'resume.route';
  try {
    if (
      process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED !== '1' ||
      !hasPersistentRevocationAuthority()
    )
      throw unavailable();
    check = 'resume.custody';
    const meta = eventStore.getSession(sessionId),
      custody = eventStore.getOrdinaryLocalVertexCustody(sessionId);
    if (
      !meta?.accountBinding ||
      !custody ||
      !isDeepStrictEqual(custody.binding, eventStore.getSessionRuntimeBinding(sessionId)) ||
      !isDeepStrictEqual(
        {
          accountId: meta.accountBinding.accountId,
          provider: meta.accountBinding.provider,
          profileRevision: meta.accountBinding.profileRevision,
        },
        custody.binding.account,
      )
    )
      throw unavailable();
    check = 'resume.account';
    const profiles = loadAccountProfiles();
    profiles.resumeRouting(meta.accountBinding);
    const env = profiles.sdkEnv(
      meta.accountBinding,
      Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    );
    check = 'resume.credential';
    reopenClaudeSdkCredentials(custody.credentialAuthority, env);
    check = 'resume.operator_login';
    if (!ordinaryOperatorOwnsConversation(custody.authSessionId, authSessionId))
      throw unavailable();
    check = 'resume.previous_turn';
    if (
      eventStore.hasUncertainOrdinaryCommand(sessionId) ||
      (meta.executionPhase && meta.executionPhase !== 'TERMINAL')
    )
      throw unavailable();
    return acceptResume(sessionId);
  } catch (error) {
    return refuseResume(sessionId, annotateAuthorityFailure(error, check));
  }
}
export async function sendOwnedLocalVertexCommand(input: {
  sessionId: string;
  command: unknown;
  operatorConnectionId: string;
  signal?: AbortSignal;
  ordinaryTurnLifecycle?: OrdinaryTurnLifecycle;
  sdkRetrySourceCommandId?: string;
  assertCurrent?(): void;
}) {
  const captured = captureAgentLibraryAuthorization(input.operatorConnectionId);
  captured.assertCurrent();
  const owner = registry.findBySessionId(input.sessionId)?.session.ordinaryRuntimeOwner;
  if (
    !owner ||
    !ordinaryOperatorOwnsConversation(owner.authSessionId, captured.auth.id) ||
    eventStore.getSessionRuntimeBinding(input.sessionId)?.harness.implementation !== 'claude-sdk'
  )
    throw unavailable();
  input.assertCurrent?.();
  return {
    ...(await owner.admit(
      input.command,
      input.signal,
      input.assertCurrent,
      input.ordinaryTurnLifecycle,
      input.sdkRetrySourceCommandId,
    )),
    sessionId: input.sessionId,
  };
}
export async function startOwnedLocalVertexCommand(
  transport: SessionTransport,
  clientId: string,
  options: {
    command: unknown;
    reservation: Omit<HostRepositoryReservationInput, 'signal'>;
    operatorConnectionId: string;
    ownerConnectionId?: string;
    ownerAuthSessionId: string;
    resume?: boolean;
    signal?: AbortSignal;
    ordinaryTurnLifecycle?: OrdinaryTurnLifecycle;
    sdkRetrySourceCommandId?: string;
    preparationOperationId?: string;
    onSessionPrepared?(session: ManagedSession): void;
  },
) {
  options.signal?.throwIfAborted();
  const command = options.command as { clientMsgId: string },
    sessionId = options.reservation.conversationId;
  const live = registry.findBySessionId(sessionId)?.session.ordinaryRuntimeOwner;
  if (live) {
    const captured = captureAgentLibraryAuthorization(options.operatorConnectionId);
    captured.assertCurrent();
    if (
      !ordinaryOperatorOwnsConversation(live.authSessionId, captured.auth.id) ||
      captured.auth.id !== options.ownerAuthSessionId ||
      live.initialCommandId !== command.clientMsgId ||
      options.resume ||
      eventStore.getSessionRuntimeBinding(sessionId)?.harness.implementation !== 'claude-sdk'
    )
      throw unavailable();
    return { ...(await live.retryInitial(options.command)), sessionId };
  }
  const profileFiles = process.env.MITZO_ACCOUNT_PROFILES_FILE
    ? [process.env.MITZO_ACCOUNT_PROFILES_FILE]
    : [];
  registerWorkspaceRuntimeAuthorityPaths(
    [join(BASE_REPO, '.mitzo'), ...profileFiles],
    [join(BASE_REPO, '.mitzo'), ...profileFiles],
  );
  const controller = new AbortController();
  const turnLifecycles = new Map<string, OrdinaryTurnLifecycle>();
  if (options.ordinaryTurnLifecycle)
    turnLifecycles.set(command.clientMsgId, options.ordinaryTurnLifecycle);
  let queue: OrdinaryLocalVertexCommandOwner | undefined;
  let started = false;
  const dispatch = async (selected: OrdinaryLocalVertexOwnedDispatch) => {
    await selected.owner.assertSetup(selected.commandId);
    if (started) {
      if (!queue) throw unavailable();
      await queue.enqueue(
        selected.commandId,
        selected.preparationSignal,
        selected.sdkRetrySourceCommandId,
      );
      return;
    }
    if (selected.resume) await owner.restoreAcknowledgedQueue();
    const custody = eventStore.getOrdinaryLocalVertexCustody(sessionId);
    if (
      !custody ||
      !ordinaryOperatorOwnsConversation(custody.authSessionId, options.ownerAuthSessionId) ||
      !isDeepStrictEqual(custody.binding, selected.expected.binding)
    )
      throw unavailable();
    const ownerProof = new SharedAuthorityProof();
    // Synchronous fences run on every call. Concurrent callers of the same
    // depth join one in-flight proof for the command; a settled proof is never
    // reused, so later boundaries prove again. The deep proof (workspace
    // reservation and repository credential digest) runs at admission and
    // prompt release; per-tool callbacks use the Codex tool check.
    const prove = async (signal: AbortSignal, depth: 'deep' | 'tool') => {
      signal.throwIfAborted();
      const active = queue?.activeCommandId();
      if (active || !queue) {
        const commandId = active ?? selected.commandId;
        owner.assertStart(commandId);
        await ownerProof.run(
          `${depth}:effect:${commandId}`,
          depth === 'deep'
            ? () => owner.assertEffect(commandId)
            : () => owner.assertToolEffect(commandId),
          signal,
        );
      } else {
        const commandId = owner.activeCommandId() ?? selected.commandId;
        owner.assertIdleSync(commandId);
        await ownerProof.run(
          `${depth}:idle:${commandId}`,
          depth === 'deep'
            ? () => owner.assertIdle(commandId)
            : () => owner.assertToolIdle(commandId),
          signal,
        );
      }
    };
    const authority = new OrdinaryLocalVertexSdkAuthority({
      store: eventStore,
      signal: owner.signal,
      custody,
      commandId: selected.commandId,
      ownerAuthSessionId: owner.authSessionId,
      environment: () => owner.environment(),
      assertCurrent: (signal) => prove(signal, 'deep'),
      assertToolCurrent: (signal) => prove(signal, 'tool'),
      assertCurrentSync: (signal) => {
        signal.throwIfAborted();
        const active = queue?.activeCommandId();
        if (active || !queue) owner.assertStart(active ?? selected.commandId);
        else owner.assertIdleSync(owner.activeCommandId() ?? selected.commandId);
      },
      sourceWriteRoots: process.env.MITZO_ACCOUNT_PROFILES_FILE
        ? [process.env.MITZO_ACCOUNT_PROFILES_FILE]
        : [],
    });
    const oldest = selected.sdkRetrySourceCommandId
      ? selected.commandId
      : eventStore.getPendingOrdinaryLocalVertexCommandIds(sessionId)[0];
    const firstSelection = oldest
      ? eventStore.getOrdinaryLocalVertexCommandAdmission(oldest)!.selection
      : selected.expected.selection;
    started = true;
    const admission = new Promise<void>((resolve, reject) => {
      const task = startChat(transport, clientId, selected.payload.text, {
        ...(selected.resume && !selected.startWithoutHistory
          ? { resume: sessionId }
          : { initialSessionId: sessionId }),
        repositoryWorkspaceId: selected.workspace.id,
        cwd: selected.workspace.directory,
        accountId: selected.binding.accountId,
        model: firstSelection.model,
        reasoningEffort: firstSelection.thinking,
        mode: selected.expected.selection.permission.mode,
        agentProfile: selected.expected.selection.agent,
        images: selected.payload.images,
        sourceSnapshots: selected.payload.sourceSnapshots,
        replyToMessageId: selected.payload.replyToMessageId,
        clientMsgId: selected.commandId,
        // Authority stays with the login-bound operator retained for this
        // operation. The sending stream is only an attachment: the phone reopens
        // it under a new ID during startup, which must not end the start.
        operatorConnectionId: options.operatorConnectionId,
        ownerConnectionId: options.ownerConnectionId ?? null,
        ordinarySdkAuthority: authority,
        ordinarySdkRetrySourceCommandId: selected.sdkRetrySourceCommandId,
        ordinarySdkCommandOwner: (nativeQuery, push, reopen, control) => {
          queue = new OrdinaryLocalVertexCommandOwner({
            store: eventStore,
            sessionId,
            assertCurrent: () => authority.assertCurrent(owner.signal, 'command_owner'),
            assertCurrentSync: () => authority.assertCurrentSync(owner.signal),
            turnEvidence: new OrdinarySdkTurnEvidence(
              eventStore,
              sessionId,
              authority.sdkSessionId(),
            ),
            turnLifecycle: (id) => turnLifecycles.get(id),
            // Live delivery of a just-appended display state through the normal
            // session path (watchers, suspend buffer), so it arrives in sequence.
            publish: (event) =>
              deliverRetainedSessionEvent(
                event,
                clientId,
                registry,
                getConnectionRegistry() ?? undefined,
              ),
            ownsClaim: (id) => owner.hasPendingCommand(id),
            onTerminal: (id) => {
              owner.commandTerminal(id);
              turnLifecycles.delete(id);
            },
            settings: (selection) => ({ model: selection.model, thinkingTokens: null }),
            query: {
              applySettings: reopen,
              ...(control.bindCommandToolAuthority
                ? {
                    bindCommandToolAuthority: (authority: OrdinarySdkCommandToolAuthority) =>
                      control.bindCommandToolAuthority!(authority),
                  }
                : {}),
              captureInterruptTarget: () => control.captureInterruptTarget(),
              interruptIfCurrent: (target) => control.interruptIfCurrent(target),
              setModel: (model) => nativeQuery.setModel(model),
              setMaxThinkingTokens: (tokens) => nativeQuery.setMaxThinkingTokens(tokens),
              push,
              abort: () => {
                registry.findBySessionId(sessionId)?.session.abortController.abort();
                owner.close();
              },
            },
          });
          const session = registry.findBySessionId(sessionId)?.session;
          if (!session) throw unavailable();
          session.ownedLocalAuthSessionId = owner.authSessionId;
          retainNativeHostToolOperator(session, options.operatorConnectionId);
          session.ordinaryRuntimeOwner = {
            supportsTurnLifecycle: true,
            location: 'local',
            authSessionId: owner.authSessionId,
            authorityFailure: () => owner.authorityFailure(),
            identity: owner,
            initialCommandId: command.clientMsgId,
            admit: (input, signal, current, lifecycle, retrySource) => {
              const parsed = OrdinaryLocalVertexCommandRequestSchema.parse(input);
              if (lifecycle) {
                const old = turnLifecycles.get(parsed.clientMsgId);
                if (old && old !== lifecycle)
                  throw Error('Original SDK turn observer already retained');
                turnLifecycles.set(parsed.clientMsgId, lifecycle);
              }
              return owner.admitContinuation(input, signal, current, retrySource).catch((error) => {
                if (!eventStore.getSendCommand(parsed.clientMsgId))
                  turnLifecycles.delete(parsed.clientMsgId);
                throw error;
              });
            },
            sdkTurns: {
              stop: (requestId) => queue!.stop(requestId),
              stopBeforeInput: (commandId, requestId) =>
                queue!.stopBeforeInput(commandId, requestId),
              escalateStop: () => queue!.escalateStop(),
              resumeQueue: () => queue!.resumeQueue(),
              drainingQueue: () => queue!.drainingQueue(),
              captureInterruptTarget: () => queue!.captureInterruptTarget(),
              interruptIfCurrent: (requestId, target) =>
                queue!.interruptIfCurrent(requestId, target),
            },
            retryInitial: (input) => owner.admit(input),
            close: () => {
              session.abortController.abort();
              owner.close();
              turnLifecycles.clear();
            },
          };
          options.onSessionPrepared?.(session);
          return queue;
        },
        onStartupAdmission: (error) => (error ? reject(error) : resolve()),
      });
      void task.catch((error) => reject(error)).finally(() => owner.close());
    });
    await admission;
  };
  const owner = new OrdinaryLocalVertexOwnedRuntime({
    enabled: process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED === '1',
    eventStore,
    library: getAgentLibrary(),
    workspace: getRepositoryWorkspaces(true),
    reservation: options.reservation,
    commandId: command.clientMsgId,
    ...(!options.resume && options.preparationOperationId
      ? { preparationOperationId: options.preparationOperationId }
      : {}),
    operatorConnectionId: options.operatorConnectionId,
    signal: controller.signal,
    dispatch,
    dispatchContinuation: dispatch,
  });
  owner.signal.addEventListener(
    'abort',
    () => registry.findBySessionId(sessionId)?.session.abortController.abort(),
    { once: true },
  );
  // Entry cancellation governs preparation only; the admitted owner retains its
  // existing lifetime after a successful HTTP acknowledgement.
  const abortPreparation = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abortPreparation, { once: true });
  if (options.signal?.aborted) abortPreparation();
  let release: (() => void) | undefined;
  const startup = { commandId: command.clientMsgId, owner };
  try {
    release = eventStore.reserveOrdinaryStartup([sessionId]);
    startupDispatches.set(sessionId, startup);
    const result = await (options.resume
      ? owner.admitResume(options.command, options.sdkRetrySourceCommandId)
      : owner.admit(options.command));
    if (!result.dispatched && !started) owner.close();
    return { ...result, sessionId };
  } catch (cause) {
    owner.close();
    throw annotateAuthorityFailure(
      Error('Owned Local Claude runtime unavailable', { cause }),
      'claude.owned_startup',
    );
  } finally {
    if (startupDispatches.get(sessionId) === startup) startupDispatches.delete(sessionId);
    options.signal?.removeEventListener('abort', abortPreparation);
    release?.();
  }
}
