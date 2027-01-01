import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import { getCodexConversationStore } from './codex-chat-session.js';
import { sessionRuntimeMessage } from './session-runtime-error.js';
import { OrdinaryLocalCodexHostRuntime } from './ordinary-local-codex-host-runtime.js';
import {
  OrdinaryLocalVertexTarget,
  localVertexCapabilities,
} from './ordinary-local-vertex-capabilities.js';
import {
  canResumeOwnedLocalVertexDriver,
  ownedLocalVertexStartupInFlight,
} from './ordinary-local-vertex-entry.js';
import {
  OrdinaryLocalResponsesTarget,
  localResponsesCapabilities,
} from './ordinary-local-responses-capabilities.js';
import { isDeepStrictEqual } from 'node:util';
import {
  eventStore,
  registry,
  canResumeOwnedLocalCodexDriver,
  canResumeOwnedLocalResponsesDriver,
  retryPendingOwnedSdkSettlement,
} from './chat.js';
import {
  canResumeOwnedOpenShellCodexDriver,
  ownedOpenShellCodexContinuationTarget,
} from './ordinary-openshell-codex-entry.js';
import { loadAccountProfiles } from './account-profiles.js';
import { acceptResume, refuseResume, resumeRefusalReason } from './resume-refusal.js';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import {
  loadOrdinaryLocalCodexTarget,
  OrdinaryLocalCodexCapabilityCatalog,
} from './ordinary-local-codex-capabilities.js';
import { loadOrdinaryOpenShellCodexTarget } from './ordinary-openshell-codex-entry-owner.js';
import { projectOrdinaryOpenShellCodexCapabilities } from './ordinary-openshell-codex-route.js';
import { resolveOrdinarySessionRuntime } from './ordinary-session-runtime.js';
import { custodianControllerMode, custodianOwnerMode } from './symposium-custodian-mode.js';
import { getRepositoryWorkspaces, getOrdinaryWorkspaces } from './repository-workspace-runtime.js';
import { reconcilableLocalCodexCommand } from './retained-local-codex-effects.js';
import { canResumeUntransferredPreparedRepository } from './owned-prepared-repository-transition.js';

/** Action support; dispatch always requalifies the original authority. The one
 * write: for the original operator of a Claude SDK chat whose ended turn the
 * store refused to settle (for example a full disk), that exact retained
 * settlement is retried, so reopening the chat recovers it without a restart. */
export function ordinaryCodexContinuationStatus(
  sessionId: string,
  authSessionId?: string,
): { available: boolean; reason?: string } {
  const blocked = (reason: string) => ({ available: false, reason });
  const available = () => ({ available: acceptResume(sessionId) });
  try {
    const meta = eventStore.getSession(sessionId);
    const binding = eventStore.getSessionRuntimeBinding(sessionId);
    if (
      !binding ||
      binding.version !== 2 ||
      !['codex', 'responses', 'claude-sdk', 'gemini'].includes(binding.harness.implementation) ||
      !meta
    )
      return { available: false };
    const live = registry.findBySessionId(sessionId)?.session;
    const native =
      authSessionId &&
      meta.accountBinding &&
      binding.harness.implementation === 'codex' &&
      binding.execution.location === 'local' &&
      !live
        ? getCodexConversationStore()
        : undefined;
    const ownsNative =
      native &&
      ordinaryOperatorOwnsConversation(
        native.readHostCustody(sessionId, meta.accountBinding!)?.authSessionId,
        authSessionId,
      );
    // A new chat's first command stays durably uncertain from its dispatch claim
    // until the SDK accepts it (workspace preparation and SDK startup). While
    // this process still owns that exact startup, it is not an orphaned dispatch.
    const startupInFlight =
      !!authSessionId &&
      binding.harness.implementation === 'claude-sdk' &&
      binding.execution.location === 'local' &&
      ownedLocalVertexStartupInFlight(sessionId, authSessionId);
    if (
      !startupInFlight &&
      eventStore.hasUncertainOrdinaryCommand(sessionId) &&
      !(
        ownsNative &&
        canResumeUntransferredPreparedRepository({
          workspace: getRepositoryWorkspaces(true),
          events: eventStore,
          native,
          conversationId: sessionId,
          binding: meta.accountBinding!,
        })
      )
    )
      return blocked(
        'A previous command has an unconfirmed dispatch. Its original receipt and workspace are retained.',
      );
    if (
      ownsNative &&
      native.continuationBlocker(sessionId, meta.accountBinding!) &&
      !reconcilableLocalCodexCommand(eventStore, native, sessionId, authSessionId!, () =>
        meta.ordinaryWorkspaceId ? getOrdinaryWorkspaces(true) : getRepositoryWorkspaces(true),
      )
    )
      return blocked(sessionRuntimeMessage('unsettled_effects'));
    const location = binding.execution.location;
    if (
      custodianControllerMode ||
      custodianOwnerMode ||
      (location === 'local'
        ? binding.harness.implementation === 'claude-sdk'
          ? process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED
          : binding.harness.implementation === 'gemini'
            ? process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED
            : binding.harness.implementation === 'responses'
              ? process.env.MITZO_ORDINARY_LOCAL_RESPONSES_ENABLED
              : process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED
        : process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED) !== '1'
    )
      return blocked('This conversation’s execution route is not enabled.');
    // Match the state reported once startup finishes: the live owner attaches
    // and the same login continues. The chat may read this only once per
    // command, so a startup-only refusal would persist for the whole turn.
    // Every later command is still requalified at its own admission.
    if (startupInFlight) return available();
    const profiles = loadAccountProfiles();
    let resolved;
    const request = {
      account: binding.account,
      harness: binding.harness.implementation,
      targetId: binding.execution.targetId,
      mode: meta.mode,
    };
    if (binding.harness.implementation === 'claude-sdk')
      resolved = localVertexCapabilities(
        profiles,
        new OrdinaryLocalVertexTarget(),
        [],
        binding,
      ).resolve(request);
    else if (['responses', 'gemini'].includes(binding.harness.implementation))
      resolved = localResponsesCapabilities(
        profiles,
        new OrdinaryLocalResponsesTarget(
          process.env,
          binding.harness.implementation === 'gemini' ? 'gemini' : 'responses',
        ),
        binding,
      ).resolve(request);
    else if (location === 'local')
      resolved = new OrdinaryLocalCodexCapabilityCatalog(
        profiles,
        loadOrdinaryLocalCodexTarget(),
        'ordinary',
      ).resolve(request);
    else {
      const target = loadOrdinaryOpenShellCodexTarget();
      if (!target) return blocked('The original OpenShell target is unavailable.');
      const projection = projectOrdinaryOpenShellCodexCapabilities({
        profiles,
        target: target.target,
        deployment: 'ordinary',
      });
      resolved = resolveOrdinarySessionRuntime(request, projection.catalog);
      if (resolved.status === 'compatible' && !isDeepStrictEqual(resolved.binding, binding)) {
        if (!authSessionId)
          return blocked('Sign in with the original login to resume this conversation.');
        const retained = ownedOpenShellCodexContinuationTarget(sessionId, authSessionId, target);
        resolved = {
          ...resolved,
          binding: {
            ...resolved.binding,
            execution: { ...resolved.binding.execution, targetRevision: retained.targetRevision },
          },
        };
      }
    }
    if (
      resolved.status === 'compatible' &&
      !isDeepStrictEqual(resolved.binding, binding) &&
      location === 'local' &&
      binding.harness.implementation === 'codex'
    ) {
      // Only the independently measured host may qualify an explicit reviewed
      // legacy transition. Original receipts and native custody stay unchanged.
      try {
        const current = new OrdinaryLocalCodexHostRuntime();
        const declaration = current.continuationDeclaration(binding.execution.targetRevision);
        if (declaration.targetId === resolved.binding.execution.targetId)
          resolved = {
            ...resolved,
            binding: {
              ...resolved.binding,
              execution: {
                ...resolved.binding.execution,
                targetRevision: declaration.targetRevision,
              },
            },
          };
      } catch {
        return blocked('The original account or execution configuration has changed.');
      }
    }
    if (resolved.status !== 'compatible' || !isDeepStrictEqual(resolved.binding, binding))
      return blocked('The original account or execution configuration has changed.');
    if (!authSessionId)
      return blocked('Sign in with the original login to resume this conversation.');
    if (live)
      return (['codex', 'claude-sdk'].includes(binding.harness.implementation)
        ? ordinaryOperatorOwnsConversation(live.ordinaryRuntimeOwner?.authSessionId, authSessionId)
        : live.ordinaryRuntimeOwner?.authSessionId === authSessionId) &&
        live.ordinaryRuntimeOwner?.location === location
        ? available()
        : blocked('This conversation belongs to another login.');
    const executionPhase =
      binding.harness.implementation === 'claude-sdk' &&
      retryPendingOwnedSdkSettlement(sessionId, authSessionId)
        ? eventStore.getSession(sessionId)?.executionPhase
        : meta.executionPhase;
    if (
      ['responses', 'claude-sdk', 'gemini'].includes(binding.harness.implementation) &&
      executionPhase &&
      executionPhase !== 'TERMINAL'
    )
      return blocked(
        'The previous API turn has an unconfirmed outcome. Its original command and history are retained.',
      );
    const resumable =
      location === 'local'
        ? binding.harness.implementation === 'claude-sdk'
          ? canResumeOwnedLocalVertexDriver(sessionId, authSessionId)
          : ['responses', 'gemini'].includes(binding.harness.implementation)
            ? canResumeOwnedLocalResponsesDriver(sessionId, authSessionId)
            : canResumeOwnedLocalCodexDriver(sessionId, authSessionId)
        : canResumeOwnedOpenShellCodexDriver(sessionId, authSessionId);
    return resumable ? available() : blocked(resumeRefusalReason(sessionId));
  } catch (error) {
    refuseResume(sessionId, annotateAuthorityFailure(error, 'resume.status'));
    return blocked('The original execution route is unavailable. Retry to check again.');
  }
}
