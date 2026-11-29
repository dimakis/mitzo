import { useOrdinaryWorkspacePreparation } from '../hooks/useOrdinaryWorkspacePreparation';
import './RepositoryChatPicker.css';
// The approval dialog reuses the launch review form and its button styles.
import './SessionLaunchCards.css';
import { TelosLinkedContext } from './TelosLinkedContext';
import { TelosExistingChatPicker } from './TelosExistingChatPicker';
import { HomeDialog } from './HomeDialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CollaborationSettingsSchema,
  OrdinaryWorkspaceSettingsSchema,
  OrdinaryWorkspacePreparationRequestSchema,
  type TelosAdoptionCandidate,
} from '@mitzo/protocol';
import { TelosWorkApiClient } from '@mitzo/client';
import { useTelosRoleSetup, type TelosRoleRouteIntent } from '../hooks/useTelosRoleSetup';
import type { useExplicitLocalChat } from '../hooks/useExplicitLocalChat';
import {
  prepareLocalFirstCommand,
  prepareOrdinaryWorkspaceSelection,
} from '../lib/explicit-local-chat';
import { apiFetch } from '../lib/api-fetch';
import { createBrowserId } from '../lib/browser-crypto';

export function TelosRoleSetup({
  intent,
  runtime,
  repositoryWorkspaceId,
  mode,
  draftId,
  onBound,
  onLocked,
  onExistingChange,
  beforeConfirm,
}: {
  intent: TelosRoleRouteIntent;
  runtime: ReturnType<typeof useExplicitLocalChat>;
  repositoryWorkspaceId?: string;
  mode: 'ask' | 'agent' | 'auto';
  draftId: string;
  /** `adopted` is true when an existing chat was assigned rather than created. */
  onBound(id: string, adopted?: boolean): void;
  onLocked(value: boolean): void;
  /** The host hides the new-chat composer while an existing chat is chosen. */
  onExistingChange?(existing: boolean): void;
  beforeConfirm(): boolean;
}) {
  const validationId = useRef<string | null>(null);
  validationId.current ??= createBrowserId();
  const api = useMemo(() => new TelosWorkApiClient(apiFetch), []);
  const ownerRole =
    intent.mode === 'assign' && (intent.role === 'lead' || intent.role === 'worker');
  const [source, setSource] = useState<'new' | 'existing'>('new');
  const [candidate, setCandidate] = useState<TelosAdoptionCandidate | null>(null);
  const [confirming, setConfirming] = useState(false);
  const existing = ownerRole && source === 'existing';
  useEffect(() => {
    onExistingChange?.(existing);
    return () => onExistingChange?.(false);
  }, [existing, onExistingChange]);
  const loadCandidates = useCallback(
    (signal: AbortSignal) => api.adoptionCandidates(signal),
    [api],
  );
  const [preparationLocked, setPreparationLocked] = useState(true);
  const ordinarySelection = useMemo(
    () =>
      existing || repositoryWorkspaceId || runtime.reason
        ? null
        : prepareOrdinaryWorkspaceSelection(runtime.intent, runtime.inventory, {
            clientMsgId: validationId.current!,
            mode,
            text: 'Review role chat settings',
          }),
    [existing, repositoryWorkspaceId, runtime.reason, runtime.intent, runtime.inventory, mode],
  );
  const ordinaryRequest = ordinarySelection?.request
    ? OrdinaryWorkspacePreparationRequestSchema.parse({
        version: 1,
        model: ordinarySelection.request.selection.model,
        runOn: ordinarySelection.request.runOn,
        runtime: {
          account: ordinarySelection.request.runtime.account,
          harness: ordinarySelection.request.runtime.harness,
          targetId: ordinarySelection.request.runtime.targetId,
        },
      })
    : null;
  const ordinaryKey = JSON.stringify({
    request: ordinaryRequest,
    selection: ordinarySelection?.request?.selection,
    capabilityRevision: ordinarySelection?.request?.capabilityRevision,
    targets: runtime.inventory?.targets,
  });
  const ordinary = useOrdinaryWorkspacePreparation({
    draftId,
    enabled: !existing && !repositoryWorkspaceId && !!ordinaryRequest,
    request: ordinaryRequest,
    selectionKey: ordinaryKey,
    blocked: preparationLocked,
  });
  const settings = useMemo(() => {
    if (existing) return candidate?.settings ?? null;
    if (runtime.reason) return null;
    if (!repositoryWorkspaceId) {
      if (!ordinary.receipt || !ordinarySelection?.request) return null;
      const parsed = OrdinaryWorkspaceSettingsSchema.safeParse({
        version: 2,
        binding: ordinary.receipt.runtimeBinding,
        selection: ordinarySelection.request.selection,
        workspace: { kind: 'ordinary', preparationId: ordinary.receipt.preparationId },
      });
      return parsed.success ? parsed.data : null;
    }
    const prepared = prepareLocalFirstCommand(runtime.intent, runtime.inventory, {
      clientMsgId: validationId.current!,
      repositoryWorkspaceId,
      mode,
      text: 'Review role chat settings',
    });
    if (!prepared.request) return null;
    const request = prepared.request;
    const targets = runtime.inventory?.targets.filter(
      (target) =>
        target.targetId === request.runtime.targetId &&
        target.harness === request.runtime.harness &&
        target.location === request.runOn,
    );
    if (targets?.length !== 1) return null;
    const parsed = CollaborationSettingsSchema.safeParse({
      binding: {
        version: 2,
        account: request.runtime.account,
        harness: { implementation: request.runtime.harness },
        execution: {
          location: request.runOn,
          targetId: targets[0].targetId,
          targetRevision: targets[0].targetRevision,
        },
      },
      selection: request.selection,
      repositoryWorkspaceId,
    });
    return parsed.success ? parsed.data : null;
  }, [
    existing,
    candidate,
    runtime.intent,
    runtime.inventory,
    runtime.reason,
    repositoryWorkspaceId,
    mode,
    ordinary.receipt,
    ordinarySelection,
  ]);
  const adoption = existing ? (candidate?.adoption ?? null) : null;
  const setup = useTelosRoleSetup({ draftId, intent, settings, adoption, api, onBound });
  // Existing callers see the original one-argument call for newly created chats.
  const openBound = useCallback(
    (id: string, adopted: boolean) => (adopted ? onBound(id, true) : onBound(id)),
    [onBound],
  );
  useEffect(() => setPreparationLocked(setup.locked), [setup.locked]);
  // A reloaded draft that retains an existing-chat request keeps describing it
  // as one; switching away is already disabled while it is locked.
  const retainedAdoption = setup.adopted && (setup.locked || !!setup.boundConversationId);
  useEffect(() => {
    if (retainedAdoption) setSource('existing');
  }, [retainedAdoption]);
  const existingRecovery =
    !!setup.boundConversationId ||
    setup.uncertain ||
    setup.rejectedBeforeAllocation ||
    (!!setup.error && !setup.canConfirm);
  const reopened = useRef<string | null>(null);
  useEffect(() => {
    const key = setup.boundConversationId ? `${draftId}:${setup.boundConversationId}` : null;
    if (reopened.current === key) return;
    reopened.current = key;
    if (setup.boundConversationId) openBound(setup.boundConversationId, setup.adopted);
  }, [setup.boundConversationId, setup.adopted, draftId, openBound]);
  const { pending, locked, uncertain, rejectedBeforeAllocation, review } = setup;
  const reviewKey = JSON.stringify({ intent, settings, adoption });
  const reviewed = useRef<string | null>(null);
  useEffect(() => {
    onLocked(setup.locked);
    return () => onLocked(false);
  }, [setup.locked, onLocked]);
  useEffect(() => {
    if (
      !settings ||
      pending ||
      locked ||
      uncertain ||
      rejectedBeforeAllocation ||
      reviewed.current === reviewKey
    )
      return;
    reviewed.current = reviewKey;
    void review();
  }, [reviewKey, settings, pending, locked, uncertain, rejectedBeforeAllocation, review]);
  const label =
    intent.mode === 'assign' && intent.role === 'lead'
      ? 'Assign lead & open chat'
      : intent.mode === 'assign' && intent.role === 'worker'
        ? 'Assign worker & open chat'
        : 'Start chat';
  const claudeSelected = runtime.intent.accountReference?.provider?.startsWith('anthropic');
  const confirm = () => {
    if (setup.boundConversationId) openBound(setup.boundConversationId, setup.adopted);
    else if (beforeConfirm()) {
      // Explicit review already owns this settings key. Do not immediately
      // repeat it when the terminal-rejection state becomes reviewed.
      if (setup.rejectedBeforeAllocation) reviewed.current = reviewKey;
      void (setup.uncertain || setup.error ? setup.retry() : setup.confirm());
    }
  };
  const roleName = intent.role === 'lead' ? 'lead' : 'worker';
  return (
    <section
      className="repository-chat-picker chat-launch-prompt"
      aria-label="Work conversation setup"
    >
      <p>
        <Link to={`/todos/${encodeURIComponent(intent.itemId)}`}>Work item</Link> ·{' '}
        {intent.role === 'advisor'
          ? intent.purpose === 'child'
            ? 'Add child'
            : 'Refine item'
          : intent.role[0].toUpperCase() + intent.role.slice(1)}
      </p>
      {ownerRole && (
        <div
          className="telos-role-source"
          role="radiogroup"
          aria-label={`Chat for this ${roleName}`}
        >
          {(['new', 'existing'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={source === value}
              disabled={setup.locked || !!setup.pending}
              onClick={() => {
                setSource(value);
                setConfirming(false);
              }}
            >
              {value === 'new' ? 'New chat' : 'Existing chat'}
            </button>
          ))}
        </div>
      )}
      {setup.replacing && !existing && (
        <p>
          Choose a replacement using ordinary chat settings. The previous conversation stays linked.
        </p>
      )}
      {intent.mode === 'additional' && (
        <p>
          Start another conversation for this same item. Its assigned worker and existing chats stay
          linked.
        </p>
      )}
      {intent.role === 'lead' && !existing && (
        <p>
          Collaborate on the plan, maintain the brief, delegate each slice to its own worker chat,
          coordinate dependencies and review returned evidence.
        </p>
      )}
      {existing ? (
        <TelosExistingChatPicker
          role={roleName}
          load={loadCandidates}
          selectedId={candidate?.conversationId ?? null}
          disabled={setup.locked || !!setup.pending}
          onSelect={setCandidate}
        />
      ) : (
        <p>Choose the ordinary chat settings above. Opening this chat does not send a message.</p>
      )}
      {setup.context && (
        <TelosLinkedContext
          context={setup.context}
          presentation={setup.presentation}
          presentationRef={setup.presentationRef}
          summary="Linked work context"
        />
      )}
      {setup.error && <p role="alert">{setup.error}</p>}
      {!existing && ordinary.error && <p role="alert">{ordinary.error}</p>}
      {!existing && !settings && (
        <p role="status">
          {ordinary.pending
            ? 'Checking workspace readiness…'
            : ownerRole && claudeSelected
              ? `New ${roleName} chats need a Local Mac Codex account. To use a Claude chat, choose Existing chat above.`
              : (runtime.reason ??
                ordinarySelection?.reason ??
                'Choose supported chat settings to continue.')}
        </p>
      )}
      {setup.pending && (
        <p role="status">
          {setup.pending === 'review'
            ? 'Loading linked context…'
            : existing
              ? 'Assigning chat…'
              : 'Preparing chat…'}
        </p>
      )}
      {existing ? (
        <button
          className="btn-primary"
          type="button"
          disabled={
            !!setup.pending ||
            (!setup.boundConversationId &&
              !setup.uncertain &&
              !setup.canConfirm &&
              !(setup.error && settings))
          }
          onClick={() =>
            // Recovery (bound, uncertain, rejected or failed review) re-runs
            // the original request or review; only a fresh review opens approval.
            existingRecovery ? confirm() : setConfirming(true)
          }
        >
          {setup.rejectedBeforeAllocation
            ? 'Review updated brief'
            : setup.uncertain
              ? 'Check assignment'
              : setup.error && !setup.canConfirm
                ? 'Retry review'
                : `Review & assign ${roleName}`}
        </button>
      ) : (
        <button
          className="btn-primary"
          type="button"
          disabled={
            !!setup.pending ||
            ordinary.pending ||
            (!setup.boundConversationId &&
              !setup.uncertain &&
              !setup.canConfirm &&
              !(setup.error && settings) &&
              !(ordinary.error && ordinaryRequest && !setup.locked))
          }
          onClick={() => {
            if (
              !setup.boundConversationId &&
              !settings &&
              ordinary.error &&
              ordinaryRequest &&
              !setup.locked
            )
              ordinary.retry();
            else confirm();
          }}
        >
          {setup.rejectedBeforeAllocation
            ? 'Review updated brief'
            : ordinary.error && !settings
              ? 'Check chat settings'
              : label}
        </button>
      )}
      {existing && candidate && confirming && (
        <HomeDialog
          title={
            setup.replacing ? 'Review owner replacement' : `Assign existing chat as ${roleName}`
          }
          onClose={() => setConfirming(false)}
          className="session-launch-dialog"
        >
          <div className="session-launch-form">
            <p>
              Review this existing chat and the selected work. The chat keeps its history,
              workspace, drafts and settings. Approval starts no command.
            </p>
            <p className="telos-role-first-owner">
              {setup.replacing ? (
                <>
                  <strong>Replaces the current {roleName}.</strong> The previous chat stays linked
                  with its history and attribution.
                </>
              ) : (
                <>
                  <strong>First {roleName}.</strong> This item has no current {roleName}. Approving
                  makes <strong>{candidate.title}</strong> its {roleName}.
                </>
              )}
            </p>
            <p>
              Existing chat:{' '}
              <Link to={`/chat/${encodeURIComponent(candidate.conversationId)}`}>
                {candidate.title}
              </Link>
            </p>
            <p>
              Settings kept:{' '}
              {[candidate.accountLabel, candidate.model, 'Local Mac'].filter(Boolean).join(' · ')}
            </p>
            {setup.error && <p role="alert">{setup.error}</p>}
            <footer className="home-inline-actions">
              <button
                type="button"
                className="home-primary home-secondary"
                disabled={!!setup.pending || !setup.canConfirm}
                onClick={() => {
                  setConfirming(false);
                  confirm();
                }}
              >
                {setup.replacing ? 'Approve & replace owner' : `Approve & assign ${roleName}`}
              </button>
              <button type="button" className="home-secondary" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </footer>
          </div>
        </HomeDialog>
      )}
    </section>
  );
}
