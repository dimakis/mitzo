import { randomUUID } from 'node:crypto';
import {
  isRegisteredConversation,
  TelosAdoptionCandidatesSchema,
  type TelosAdoptionCandidate,
  type TelosAdoptionCandidates,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type { RepositoryWorkspaces } from './repository-workspaces.js';
import {
  observeTelosAdoptionTarget,
  TelosAdoptionRefusal,
  telosAdoptionSettings,
  type TelosAdoptionRuntime,
} from './telos-existing-chat-adoption.js';
import { TelosWorkError, type TelosWorkStore } from './telos-work-store.js';
import { createLogger } from './logger.js';

const log = createLogger('telos-adoption-candidates');
const LIMIT = 100;
const HAS_ROLE_MESSAGE =
  'This chat already owns other Telos work. A chat can hold one work role at a time.';

/** Read-only listing of the operator's recent chats for the existing-chat
 * picker. It applies the same adoption checks as review and approval, but grants
 * nothing: the reviewed setup owner rechecks everything under its hold. */
export function listTelosAdoptionCandidates(deps: {
  events: EventStore;
  workspaces: RepositoryWorkspaces;
  work: Pick<TelosWorkStore, 'assertConversationAvailableForAdoption'>;
  runtime: Pick<TelosAdoptionRuntime, 'assertQuiescent'>;
  ordinaryConversation(id: string): boolean;
  operatorAuthSessionId: string;
}): TelosAdoptionCandidates {
  const visible = deps.events
    .listSessions()
    .filter(
      (meta) =>
        !meta.isHidden &&
        isRegisteredConversation(meta) &&
        !meta.symposiumConfig &&
        meta.sessionType !== 'symposium' &&
        meta.conversationSource !== 'external_import' &&
        meta.accountBinding,
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // One probe identity per listing; it only distinguishes retained retirement owners.
  const probe = randomUUID();
  const unexpected: { conversationId: string; errorName: string }[] = [];
  const candidates = visible.slice(0, LIMIT).map((meta): TelosAdoptionCandidate => {
    const binding = deps.events.getSessionRuntimeBinding(meta.sessionId);
    const implementation = binding?.version === 2 ? binding.harness.implementation : null;
    const row = {
      conversationId: meta.sessionId,
      title: (meta.summary || 'Untitled chat').slice(0, 1000),
      updatedAt: Math.max(0, Math.trunc(meta.updatedAt)),
      engine:
        implementation === 'claude-sdk'
          ? ('claude' as const)
          : implementation === 'codex'
            ? ('codex' as const)
            : null,
      accountLabel: meta.accountBinding?.accountLabel.slice(0, 200) ?? null,
      model: (meta.selectedModel ?? meta.accountBinding?.model ?? null)?.slice(0, 200) ?? null,
      location: binding?.version === 2 ? binding.execution.location : null,
    };
    const refused = (refusal: TelosAdoptionRefusal): TelosAdoptionCandidate => ({
      ...row,
      reason: refusal.startupBlocker,
      message: refusal.message.slice(refusal.startupBlocker.length + 2).slice(0, 500),
    });
    try {
      const adoption = observeTelosAdoptionTarget(
        deps.events,
        deps.workspaces,
        meta.sessionId,
        deps.operatorAuthSessionId,
      );
      if (!deps.ordinaryConversation(meta.sessionId))
        return refused(new TelosAdoptionRefusal('existing_chat_incompatible'));
      try {
        deps.work.assertConversationAvailableForAdoption(meta.sessionId);
      } catch (error) {
        if (!(error instanceof TelosWorkError)) throw error;
        // Expected for chats that already own work; the reason is the result.
        return { ...row, reason: 'existing_chat_has_role', message: HAS_ROLE_MESSAGE };
      }
      deps.runtime.assertQuiescent(meta.sessionId, probe);
      const settings = telosAdoptionSettings(deps.events, meta.sessionId);
      if (!settings) return refused(new TelosAdoptionRefusal('existing_chat_incompatible'));
      return { ...row, adoption, settings };
    } catch (error) {
      if (error instanceof TelosAdoptionRefusal) return refused(error);
      if (error instanceof TelosWorkError)
        return refused(new TelosAdoptionRefusal('existing_chat_incompatible'));
      // The proposal path also reports an unexpected idle check as busy. Keep it
      // conservative here, but make the underlying failure observable.
      unexpected.push({
        conversationId: meta.sessionId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return refused(new TelosAdoptionRefusal('existing_chat_busy'));
    }
  });
  if (unexpected.length)
    log.warn('Telos adoption candidate checks failed unexpectedly', {
      stage: 'adoption_candidates',
      code: 'telos_adoption_candidate_check_failed',
      count: unexpected.length,
      failures: unexpected.slice(0, 5),
    });
  return TelosAdoptionCandidatesSchema.parse({ candidates, truncated: visible.length > LIMIT });
}
