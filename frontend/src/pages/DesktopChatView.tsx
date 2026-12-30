import { useLocalCommandRecovery } from '../components/LocalCommandRecovery';
import { localCommandInFlight, localCommandStatusMessage } from '@mitzo/client';
import type { MessageReplyContext } from '@mitzo/protocol';
import { SessionLaunchConfigSchema, supportsUserTurnSteering } from '@mitzo/protocol';
import { SessionLaunchDefaultsControl } from '../components/SessionLaunchDefaultsControl';
import { QuickSettingsSupplement } from '../components/QuickChatSettings';
import {
  sessionLaunchRuntime,
  savedRepositorySelectionReason,
  unsupportedSessionExtraToolsReason,
  unsupportedSessionContextReason,
} from '../lib/session-launch-defaults';
import { SessionLaunchOrigin } from '../components/SessionLaunchCards';
import { useSessionLaunch } from '../hooks/useSessionLaunch';
import { useTurnSteering } from '../hooks/useTurnSteering';
import { chatStorage } from '../lib/large-chat-storage';
import { chatModelSettings } from '../lib/chat-model-settings';
import { LegacyNativeContinuation } from '../components/LegacyNativeContinuation';
import { reviewedBriefingLaunch } from '../lib/launch-draft-delivery';
import { localCommandSessionId } from '@mitzo/client';
import { useTelosChatRoute } from '../hooks/useTelosChatRoute';
import { TelosChatRouteLayout } from '../components/TelosChatRouteLayout';
import { TelosWorkControls } from '../components/TelosWorkControls';
import { ChatStatusMessage } from '../components/ChatStatusMessage';
import { ComposerStatusProvider } from '../components/ComposerStatus';
import { TelosAdvisorDraft } from '../components/TelosAdvisorDraft';
import { bindChatDraftToSession, getSessionChatDraft } from '../lib/chat-drafts';
import { TelosRoleSetup } from '../components/TelosRoleSetup';
import { readTelosRoleIntent } from '../hooks/useTelosRoleSetup';
import { AgentLibraryChatLink } from '../components/AgentLibraryChatSource';
import { markAgentBuilderAssigned } from '../lib/agent-builder-chat';
import { TelosSourceWorkLink } from '../components/TelosSourceWorkLink';
import { SeatChatRow } from '../components/SeatChatRow';
import { useChatSeats, useSeatLedgerParam } from '../hooks/useSeatChat';
import { SeatLedgersPanelHost } from '../components/SeatChatLedgers';
import { SharedConversationAgents as ConversationAgents } from '../components/SharedConversation';
import { conversationRepositoryLabel } from '../lib/conversation-repository-label';
import { useCompactionHistory } from '../hooks/useCompactionHistory';
import { ChatWelcome } from '../components/ChatWelcome';
import {
  runtimeModelAccounts,
  preparedRuntimeModelEditable,
  selectedRuntimeRoute,
} from '../lib/chat-runtime-route';
import { useExplicitLocalChat } from '../hooks/useExplicitLocalChat';
import { useWaitingPrompts } from '../hooks/useWaitingPrompts';
import { chatComposerCapabilities } from '../lib/chat-composer-capabilities';
import { modelAcceptsImageAttachments } from '../lib/model-image-input';
import { isChatExecutionLocked } from '../lib/chat-runtime-selection';
import { AgentSettingsFields } from '../components/AgentSettingsPicker';
import { ChatExecutionPicker } from '../components/ChatExecutionPicker';
import {
  buildLocalFirstCommand,
  defaultOpenShellWorkspaceReason,
  prepareLocalFirstCommand,
  prepareLocalContinuationCommand,
  prepareOrdinaryWorkspaceCommand,
} from '../lib/explicit-local-chat';
import { createBrowserId } from '../lib/browser-crypto';
import { useNewChatDraft, useChatDraftSearch } from '../hooks/useNewChatDraft';
import {
  newChatPathWithDraft,
  CHAT_DRAFTS_CHANGED,
  getChatDraft,
  chatDraftStorageKey,
  chatDraftTextKey,
} from '../lib/chat-drafts';
import { useBriefingChat } from '../hooks/useBriefingChat';
import { BriefingChatBanner } from '../components/BriefingChatBanner';
import { ChatAgentProfilePicker } from '../components/ChatAgentProfilePicker';
import {
  PROFILE_BUILDER_ID,
  profileBuilderDefinitionForRevision,
  type AgentProfileSelection,
} from '@mitzo/protocol';
import { UiIcon } from '../components/UiIcon';
import {
  savedRepositoryDraft,
  repositoryDraftKey,
  consumeRepositoryDraft,
  repositoryPromptDraftKey,
} from '../lib/repository-draft';
import {
  RepositoryChatPicker,
  type RepositoryChatSelection,
} from '../components/RepositoryChatPicker';
import { usePendingLaunch } from '../hooks/usePendingLaunch';
import {
  useRepositoryChatPreparation,
  repositoryChatSendDisabledReason,
} from '../hooks/useRepositoryChatPreparation';
import { RepositoryChatDraftNotice } from '../components/RepositoryChatDraftNotice';
import { SymposiumReviewEntry } from '../components/SymposiumReviewPanel';
import { AddAgentSheet } from '../components/AddReviewerSheet';
import { OrdinaryCollaborationEntry } from '../components/OrdinaryCollaborationEntry';
import { PermissionModePicker } from '../components/PermissionModePicker';
import { SessionAccess } from '../components/SessionAccess';
import { WorkspaceControls } from '../components/WorkspaceControls';
import type { WorkspaceSummary } from '../types/workspace';
import { AccountModelPicker, type AccountSelection } from '../components/AccountModelPicker';
import { CodexQueueStatus } from '../components/CodexQueueStatus';
import { ToolLibraryStatus } from '../components/ToolLibraryStatus';
import { StartupContextStatus } from '../components/StartupContextStatus';
import { WebSearchConsent } from '../components/WebSearchConsent';
import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { DesktopShell } from '../components/DesktopShell';
import { SessionPanel } from '../components/SessionPanel';
import { CommandCenter } from '../components/CommandCenter';
import { SymposiumConversation } from '../components/SymposiumConversation';
import { SymposiumDirectorPanel } from '../components/SymposiumDirectorPanel';
import { ChatInput, type ChatInputDraftControl } from '../components/ChatInput';
import { ScrollFab } from '../components/ScrollFab';
import { StatusBar } from '../components/StatusBar';
import { VoiceSettings } from '../components/VoiceSettings';
import { useMessages, useConnection, useTokens, useMitzoStore } from '@mitzo/client/hooks';
import { useHistoryPages } from '../hooks/useHistoryPages';
import { LAST_SESSION_KEY } from '../lib/constants';
import { getPreferredModel, setPreferredModel } from '../lib/model-preference';
import { useVoice } from '../hooks/useVoice';
import { useProgressByToolId } from '../hooks/useProgress';
import type { ImageAttachment } from '../types/chat';
import type { FinishedMessage } from '@mitzo/protocol';

const NO_MESSAGES: FinishedMessage[] = [];

export function DesktopChatView() {
  return (
    <ComposerStatusProvider>
      <DesktopChatViewContent />
    </ComposerStatusProvider>
  );
}

function DesktopChatViewContent() {
  const [profileToolsTarget, setProfileToolsTarget] = useState<HTMLDivElement | null>(null);
  const { sessionId } = useParams<{ sessionId?: string }>();
  const searchParams = useChatDraftSearch(!sessionId);
  const [agentProfile, setAgentProfile] = useState<AgentProfileSelection | null>(null);
  const [agentProfileBlocked, setAgentProfileBlocked] = useState<string | undefined>();
  const onAgentProfileChange = useCallback(
    (selection: AgentProfileSelection | null, reason?: string) => {
      setAgentProfile(selection);
      setAgentProfileBlocked(reason);
    },
    [],
  );
  const navigate = useNavigate();

  // Store state
  const messages = useMessages();
  const sendError = useMitzoStore((s) => s.sendError);
  const sendStatus = useMitzoStore((s) => s.sendStatus);
  const historyLoading = useMitzoStore((s) => s.historyLoading);
  const historyError = useMitzoStore((s) => s.historyError);
  const connection = useConnection();
  const tokens = useTokens();
  const activeSessionId = useMitzoStore((s) => s.sessions.active);
  // The seat chat shows its ledgers in the right panel (mockup v002).
  const { summaries: chatSeats, seat: chatSeat } = useChatSeats(activeSessionId);
  const seatLedgerParam = useSeatLedgerParam();
  const historyPages = useHistoryPages(activeSessionId);
  const sessionMetadataRevision = useMitzoStore((s) => s.sessionMetadataRevision);
  const isSessionMetadataCurrent = useMitzoStore((s) => s.isSessionMetadataCurrent);
  const telosRoute = useTelosChatRoute(activeSessionId);
  const conversationTitle = useMitzoStore(
    (s) => s.sessions.list?.find((item) => item.id === s.sessions.active)?.summary,
  );
  const preparationId = searchParams.get('repositoryPreparation');
  const repositoryHandoff = useRepositoryChatPreparation(preparationId, sessionId);
  const [replySelection, setReplySelection] = useState<{
    session: string;
    message: MessageReplyContext;
  } | null>(null);
  const repositoryDraftControl = useRef<ChatInputDraftControl | null>(null);
  const [launchDraftError, setLaunchDraftError] = useState<string | null>(null);
  const modeChangeReady = useMitzoStore((s) => s.modeChangeReady);

  // Select individual action functions — stable references, no new-object trap
  const storeInterruptMessage = useMitzoStore((s) => s.interruptMessage);
  const storeStopGeneration = useMitzoStore((s) => s.stopGeneration);
  const storeRespondToPermission = useMitzoStore((s) => s.respondToPermission);
  const storeExpirePermission = useMitzoStore((s) => s.expirePermission);
  const storeSwitchSession = useMitzoStore((s) => s.switchSession);
  const chatDraftRevision = useMitzoStore((s) => s.chatDraftRevision);
  const storeNewSession = useMitzoStore((s) => s.newSession);
  const storeCloseSession = useMitzoStore((s) => s.closeSession);
  const storeSetMode = useMitzoStore((s) => s.setMode);
  const storeSetModel = useMitzoStore((s) => s.setModel);
  const connectionId = useMitzoStore((s) => s.connection.clientId);
  const storeFetchSessionMeta = useMitzoStore((s) => s.fetchSessionMeta);
  const sessionContext = useMitzoStore((s) => s.messages.sessionContext);
  const bootContext = useMitzoStore((s) => s.messages.bootContext);
  const progressByToolId = useProgressByToolId();

  const {
    launch,
    briefingLaunchReason,
    sendBriefingCommand,
    launchSending,
    launchDeliveryPending,
    launchAccountError,
    saveLaunchAccount,
    dismissLaunch,
    sendMessage: storeSendMessage,
    sendLaunch,
    registrationError,
    registrationSaving,
    retryRegistration,
  } = usePendingLaunch(sessionId ? null : searchParams.get('draft'), searchParams.toString());
  useEffect(() => {
    setLaunchDraftError(null);
  }, [activeSessionId, sessionId, launch?.draftId]);
  const briefingChat = useBriefingChat(activeSessionId, launch);

  const savedLaunch = searchParams.get('draft')
    ? getChatDraft(searchParams.get('draft')!)?.settings.launch
    : undefined;
  const briefingOwnedDraft = !!(launch?.briefing || savedLaunch?.briefing);
  const pinnedBriefingAccount = (launch ?? savedLaunch)?.accountSelection;
  const draftEnabled =
    !sessionId &&
    !activeSessionId &&
    !repositoryHandoff.present &&
    (!launch || briefingOwnedDraft) &&
    (!savedLaunch || briefingOwnedDraft) &&
    !briefingLaunchReason &&
    !launchDeliveryPending;
  const newChatDraft = useNewChatDraft(searchParams.get('draft'), chatDraftRevision, draftEnabled);
  const markDraftEdited = newChatDraft.markEdited;
  const retainedLocalCommand = useMitzoStore((s) => s.localCommand);
  const selectLocalCommandDraft = useMitzoStore((s) => s.selectLocalCommandDraft);
  const selectLocalCommandSession = useMitzoStore((s) => s.selectLocalCommandSession);
  const commandSessionId = sessionId || activeSessionId;
  const ownsLocalCommand =
    retainedLocalCommand?.state === 'blocked' ||
    (draftEnabled
      ? retainedLocalCommand?.originDraftId === newChatDraft.draft.id
      : commandSessionId
        ? localCommandSessionId(
            retainedLocalCommand?.request,
            retainedLocalCommand?.preparedSessionId ?? retainedLocalCommand?.sessionId,
          ) === commandSessionId
        : true);
  const localCommand = ownsLocalCommand ? retainedLocalCommand : null;
  useEffect(() => {
    if (draftEnabled || (briefingOwnedDraft && !!launch?.draftId && !commandSessionId))
      selectLocalCommandDraft(newChatDraft.draft.id);
    else if (commandSessionId) selectLocalCommandSession(commandSessionId);
  }, [
    draftEnabled,
    briefingOwnedDraft,
    launch?.draftId,
    newChatDraft.draft.id,
    commandSessionId,
    selectLocalCommandDraft,
    selectLocalCommandSession,
  ]);
  const localTransportAvailable = useMitzoStore((s) => s.localFirstCommandTransportAvailable);
  const sendLocalFirstCommand = useMitzoStore((s) => s.sendLocalFirstCommand);
  const sendPreparedRepositoryCommand = useMitzoStore((s) => s.sendPreparedRepositoryCommand);
  const sendOrdinaryWorkspaceCommand = useMitzoStore((s) => s.sendOrdinaryWorkspaceCommand);
  const recoverLocalCommand = useMitzoStore((s) => s.recoverLocalCommand);
  const localRuntime = useExplicitLocalChat(
    newChatDraft.draft.id,
    newChatDraft.draft.settings.runtimeSelection,
    activeSessionId,
    (!launch || briefingOwnedDraft) && !briefingLaunchReason && !repositoryHandoff.present,
    searchParams.toString(),
    newChatDraft.restored ? newChatDraft.draft.settings.selection : undefined,
    JSON.stringify([messages.branch, sessionMetadataRevision]),
    markDraftEdited,
  );
  const withdrawLocalCommand = useMitzoStore((s) => s.withdrawLocalCommand);

  const explicitNew = localRuntime.visible && !activeSessionId;
  const [clearedExtraToolsScope, setClearedExtraToolsScope] = useState<string | null>(null);
  const currentExtraTools =
    clearedExtraToolsScope === newChatDraft.draft.id
      ? undefined
      : (searchParams.get('extraTools') ??
        new URLSearchParams(newChatDraft.draft.settings.search).get('extraTools') ??
        undefined);
  const extraToolsReason = unsupportedSessionExtraToolsReason(currentExtraTools, explicitNew);
  const [clearedDefaultContextScope, setClearedDefaultContextScope] = useState<string | null>(null);
  const currentDefaultContext = useMemo(
    () =>
      clearedDefaultContextScope === newChatDraft.draft.id
        ? []
        : ((explicitNew ? getChatDraft(newChatDraft.draft.id)?.contextBlocks : undefined) ??
          newChatDraft.draft.contextBlocks),
    [
      clearedDefaultContextScope,
      newChatDraft.draft.id,
      newChatDraft.draft.contextBlocks,
      explicitNew,
    ],
  );
  const defaultContextReason = unsupportedSessionContextReason(currentDefaultContext, explicitNew);
  const conversationRepository = conversationRepositoryLabel({
    routeConversationId: sessionId,
    conversationId: activeSessionId,
    repositoryWorkspaceId: localRuntime.repositoryWorkspaceId,
    repositoryContext: localRuntime.repositoryContext,
    metadataPending: localRuntime.metadataPending,
    repoNames: messages.activeWorktrees.map(({ repoName }) => repoName),
  });
  const localBound =
    localRuntime.bound || (!!activeSessionId && localCommand?.sessionId === activeSessionId);
  const localFirstCommand = explicitNew || localRuntime.preparedFirst;
  const steerTarget = messages.messages
    .filter((message) => message.role === 'user' && message.commandState === 'running')
    .at(-1)?.messageId;
  const supportsSteering = localBound && supportsUserTurnSteering(localRuntime.binding);
  const turnSteering = useTurnSteering(
    activeSessionId,
    steerTarget,
    !!supportsSteering,
    messages.commandStates,
  );

  const defaultWorkspaceAvailable =
    localRuntime.intent.execution.location === 'local'
      ? localRuntime.inventory?.defaultLocalRepository === true
      : localRuntime.inventory?.defaultOpenShellWorkspace === true;
  const refreshedFirstCommand = useRef<string | null>(null);
  const { preparedFirst, refresh: refreshRuntimeMetadata } = localRuntime;
  useEffect(() => {
    const request = localCommand?.request;
    if (
      !preparedFirst ||
      localCommand?.ordinaryPhase !== 'first' ||
      localCommand.state !== 'consumed' ||
      localCommand.sessionId !== activeSessionId ||
      !request ||
      !(
        ('workspace' in request && request.version === 2) ||
        localCommand.preparedSessionId === activeSessionId
      )
    )
      return;
    const key = JSON.stringify([activeSessionId, request.clientMsgId]);
    if (refreshedFirstCommand.current === key) return;
    refreshedFirstCommand.current = key;
    refreshRuntimeMetadata();
  }, [activeSessionId, localCommand, preparedFirst, refreshRuntimeMetadata]);
  const roleSearch = searchParams.toString();
  const roleIntent = useMemo(
    () => (!sessionId ? readTelosRoleIntent(new URLSearchParams(roleSearch)) : null),
    [sessionId, roleSearch],
  );
  const roleSetupRequested = !sessionId && searchParams.has('telosRoleItem');
  const invalidRoleSetup = roleSetupRequested && !roleIntent;
  const [roleSetupLocked, setRoleSetupLocked] = useState(false);
  const [roleExistingChat, setRoleExistingChat] = useState(false);
  const [roleDraftError, setRoleDraftError] = useState<string | null>(null);
  const flushRoleDraft = useCallback(() => {
    if (repositoryDraftControl.current?.flush?.() !== true) {
      setRoleDraftError('Could not preserve this draft. Keep this chat open and retry.');
      return false;
    }
    setRoleDraftError(null);
    return true;
  }, []);
  const conversationScopeBlocked =
    roleSetupLocked ||
    localRuntime.metadataPending ||
    (!!sessionId && sessionId !== activeSessionId);
  const controlsBlocked =
    conversationScopeBlocked || (localBound && !localRuntime.commandAvailable);

  const [builderLinkError, setBuilderLinkError] = useState('');
  const builderSources = activeSessionId
    ? messages.messages.flatMap((message) => message.sourceSnapshots ?? [])
    : newChatDraft.draft.settings.sourceSnapshots;
  const builderSourceReason =
    !activeSessionId && builderSources?.some((source) => source.kind === 'agent-library')
      ? searchParams.get('agentProfile') !== PROFILE_BUILDER_ID ||
        searchParams.get('agentProfileKind') !== 'builtin' ||
        !profileBuilderDefinitionForRevision(Number(searchParams.get('profileRevision')))
        ? 'Choose Agent Builder to use this reviewed Library context, or start a new chat.'
        : undefined
      : undefined;
  const missingDraftReason = newChatDraft.missing
    ? 'This draft is unavailable. Open Drafts or start a new chat.'
    : undefined;
  const defaultsReason =
    draftEnabled && !newChatDraft.restored && !newChatDraft.edited
      ? newChatDraft.defaults.loading
        ? 'Loading saved agent configuration…'
        : newChatDraft.defaults.error
          ? 'Saved agent configuration is unavailable. Retry session defaults or choose settings explicitly.'
          : undefined
      : undefined;
  const draftSearch = new URLSearchParams(searchParams);
  draftSearch.delete('draft');
  draftSearch.delete('prompt');
  if (explicitNew) {
    const profile = localRuntime.intent.agentProfile;
    if (profile) {
      draftSearch.set('agentProfile', profile.profileId);
      draftSearch.set('profileRevision', String(profile.revision));
      if (profile.kind) draftSearch.set('agentProfileKind', profile.kind);
      else draftSearch.delete('agentProfileKind');
    } else
      for (const key of ['agentProfile', 'profileRevision', 'agentProfileKind'])
        draftSearch.delete(key);
    if (currentExtraTools) draftSearch.set('extraTools', currentExtraTools);
  }
  if (clearedExtraToolsScope === newChatDraft.draft.id) draftSearch.delete('extraTools');
  const settingsSearch = draftSearch.toString();

  const connected = connection.status === 'connected';
  const deliveryRecovery = useLocalCommandRecovery({
    command: localCommand,
    connected,
    recover: recoverLocalCommand,
    withdraw: withdrawLocalCommand,
    refresh: localRuntime.refresh,
    scope: commandSessionId || newChatDraft.draft.id,
  });

  // Local model state — persisted to localStorage, sent in payload
  const [summaryForSession, setSummaryForSession] = useState<{
    sessionId: string | null;
    summary: WorkspaceSummary | null;
  } | null>(null);
  const workspaceSummary =
    summaryForSession?.sessionId === (activeSessionId ?? newChatDraft.draft.id)
      ? summaryForSession.summary
      : null;
  const [sessionTypeForScope, setSessionTypeForScope] = useState<{
    scope: string;
    type: 'chat' | 'symposium';
  } | null>(null);
  const currentSettingsScope = activeSessionId ?? newChatDraft.draft.id;
  const trustedSessionType =
    (!sessionId || sessionId === activeSessionId) &&
    sessionTypeForScope?.scope === currentSettingsScope
      ? sessionTypeForScope.type
      : undefined;
  const setWorkspaceSummary = useCallback(
    (summary: WorkspaceSummary | null) => {
      const scope = activeSessionId ?? newChatDraft.draft.id;
      setSummaryForSession({ sessionId: scope, summary });
      // A loading picker can clear its display summary, but cannot revoke the
      // current session's authoritative classification while moving surfaces.
      if (summary?.sessionType) setSessionTypeForScope({ scope, type: summary.sessionType });
    },
    [activeSessionId, newChatDraft.draft.id],
  );
  const isSymposium = trustedSessionType === 'symposium';
  const conversationMessages =
    sessionId && sessionId !== activeSessionId ? NO_MESSAGES : messages.messages;
  // Prompts the server holds for later turns belong in "Up next", not the transcript.
  const waitingPrompts = useWaitingPrompts(
    activeSessionId,
    isSymposium ? NO_MESSAGES : conversationMessages,
    messages.replySources,
  );
  const sessionLaunch = useSessionLaunch(
    sessionId || activeSessionId,
    !isSymposium && (!sessionId || sessionId === activeSessionId),
  );
  const ordinaryControls = !activeSessionId || trustedSessionType === 'chat';
  const accountScope = !sessionId && !activeSessionId ? newChatDraft.draft.id : activeSessionId;
  const [accountChoice, setAccountChoice] = useState<{
    scope: string | null;
    selection: AccountSelection | null;
  } | null>(null);
  const accountSelection =
    explicitNew || localRuntime.commandAvailable
      ? localRuntime.intent.account
      : accountChoice?.scope === accountScope
        ? accountChoice.selection
        : null;
  const [stagedAccountChoice, setStagedAccountChoice] = useState<{
    scope: string | null;
    selection: AccountSelection;
  } | null>(null);
  const stagedAccountSelection =
    stagedAccountChoice?.scope === accountScope ? stagedAccountChoice.selection : null;
  const saveStagedAccount = useCallback(
    (selection: AccountSelection) => {
      setStagedAccountChoice({ scope: accountScope, selection });
    },
    [accountScope],
  );
  const retainedDraftAccount = useRef<{ scope: string | null; selection: AccountSelection | null }>(
    { scope: accountScope, selection: newChatDraft.draft.settings.selection },
  );
  if (retainedDraftAccount.current.scope !== accountScope)
    retainedDraftAccount.current = {
      scope: accountScope,
      selection: newChatDraft.draft.settings.selection,
    };
  if (accountSelection) retainedDraftAccount.current.selection = accountSelection;
  const repositoryAccountSelection = draftEnabled
    ? (accountSelection ?? stagedAccountSelection ?? retainedDraftAccount.current.selection)
    : accountSelection;
  const repositoryScope = `${repositoryHandoff.present ? repositoryHandoff.scope : newChatDraft.draft.id}:${chatDraftRevision}:${repositoryAccountSelection?.accountId ?? ''}:${explicitNew ? '' : (repositoryAccountSelection?.model ?? '')}`;
  const [repositoryChoice, setRepositoryChoice] = useState<{
    scope: string;
    selection: RepositoryChatSelection | null;
  } | null>(null);
  const [repositoryAccountError, setRepositoryAccountError] = useState<{
    scope: string;
    message: string;
  } | null>(null);
  const [clearedSavedRepositoryScope, setClearedSavedRepositoryScope] = useState<string | null>(
    null,
  );
  const savedRepositoryId = newChatDraft.draft.settings.savedRepositoryWorkspaceId;
  const savedRepositoryReason = draftEnabled
    ? savedRepositorySelectionReason(
        savedRepositoryId,
        repositoryChoice?.scope === repositoryScope ? repositoryChoice.selection : null,
        clearedSavedRepositoryScope === newChatDraft.draft.id,
      )
    : undefined;
  const repositoryAccountReason =
    repositoryAccountError?.scope === newChatDraft.draft.id
      ? repositoryAccountError.message
      : savedRepositoryReason;
  const [removedRepositoryScope, setRemovedRepositoryScope] = useState<string | null>(null);
  const initialRepositoryId =
    draftEnabled && removedRepositoryScope !== newChatDraft.draft.id
      ? newChatDraft.draft.settings.repositoryWorkspaceId
      : undefined;
  const repositorySelection =
    repositoryChoice?.scope === repositoryScope
      ? repositoryChoice.selection
      : repositoryHandoff.present
        ? { blocked: true }
        : draftEnabled
          ? initialRepositoryId
            ? { blocked: true, repositoryWorkspaceId: initialRepositoryId }
            : null
          : accountSelection?.accountId &&
              savedRepositoryDraft(accountSelection.accountId, accountSelection.model)
            ? { blocked: true }
            : null;
  const defaultWorkspaceReason = explicitNew
    ? defaultOpenShellWorkspaceReason(
        localRuntime.intent,
        localRuntime.inventory,
        repositorySelection?.repositoryWorkspaceId,
      )
    : undefined;
  const preparedModelEditable =
    explicitNew &&
    !localCommand?.request &&
    preparedRuntimeModelEditable(
      localRuntime.intent,
      localRuntime.inventory,
      repositorySelection?.ordinaryRuntime ?? repositoryHandoff.preparation?.ordinaryRuntime,
    );
  const preparedExecutionLocked = !!repositorySelection?.repositoryWorkspaceId;
  const repositoryHandoffReason =
    (repositoryHandoff.present && (messages.running || sendStatus)
      ? 'Waiting for repository conversation confirmation…'
      : undefined) ??
    repositoryChatSendDisabledReason(
      repositoryHandoff,
      activeSessionId,
      accountSelection,
      repositorySelection,
      preparedModelEditable,
    );

  const [modelState, setModelState] = useState(getPreferredModel);
  const setModel = useCallback(
    (id: string) => {
      setModelState(id);
      setPreferredModel(id);
      storeSetModel(id);
    },
    [storeSetModel],
  );

  const restoredRepositoryBinding = useRef<string | null>(null);
  const hydrateAccount = useCallback(
    (selection: AccountSelection, hydratedSessionId: string) => {
      if (
        repositoryHandoff.present ||
        hydratedSessionId !== activeSessionId ||
        (sessionId && sessionId !== hydratedSessionId)
      )
        return;
      if (hydratedSessionId === repositoryHandoff.lastAssignedConversationId)
        restoredRepositoryBinding.current = hydratedSessionId;
      setAccountChoice({ scope: hydratedSessionId, selection });
      setModelState(selection.model);
      storeSetModel(selection.model);
    },
    [
      activeSessionId,
      sessionId,
      storeSetModel,
      repositoryHandoff.present,
      repositoryHandoff.lastAssignedConversationId,
    ],
  );
  const selectAccount = useCallback(
    (selection: AccountSelection | null) => {
      if (controlsBlocked || (repositoryHandoff.present && activeSessionId)) return;
      if (
        briefingOwnedDraft &&
        (!selection ||
          selection.accountId !== pinnedBriefingAccount?.accountId ||
          selection.model !== pinnedBriefingAccount?.model)
      )
        return;
      const binding = repositoryAccountSelection ?? newChatDraft.draft.settings.selection;
      if (
        draftEnabled &&
        repositorySelection?.repositoryWorkspaceId &&
        selection &&
        binding &&
        (binding.accountId !== selection.accountId ||
          (!preparedModelEditable && binding.model !== selection.model))
      ) {
        setRepositoryAccountError({
          scope: newChatDraft.draft.id,
          message: 'Remove the repository preparation before changing account or model.',
        });
        return;
      }
      if (selection) setRepositoryAccountError(null);
      if (selection && launch && !saveLaunchAccount(selection)) return;
      setAccountChoice({ scope: accountScope, selection });
      if (selection) {
        if (
          !!launch?.briefing ||
          briefingChat.selectionLocked ||
          repositoryHandoff.present ||
          (activeSessionId !== null &&
            activeSessionId === repositoryHandoff.lastAssignedConversationId &&
            restoredRepositoryBinding.current !== activeSessionId)
        ) {
          // Preserve browser defaults once while the assigned binding hydrates.
          // Later explicit model choices use the ordinary preference path.
          if (!repositoryHandoff.present) restoredRepositoryBinding.current = activeSessionId;
          setModelState(selection.model);
          storeSetModel(selection.model);
        } else setModel(selection.model);
      }
    },
    [
      controlsBlocked,
      briefingOwnedDraft,
      pinnedBriefingAccount,
      launch,
      saveLaunchAccount,
      accountScope,
      repositoryAccountSelection,
      draftEnabled,
      newChatDraft.draft,
      repositorySelection?.repositoryWorkspaceId,
      preparedModelEditable,
      setModel,
      storeSetModel,
      activeSessionId,
      repositoryHandoff.present,
      repositoryHandoff.lastAssignedConversationId,
      briefingChat.selectionLocked,
    ],
  );

  const storeMode = useMitzoStore((s) => s.config.mode);
  const initialDraftMode =
    newChatDraft.restored || newChatDraft.defaultsApplied
      ? newChatDraft.draft.settings.mode
      : searchParams.get('extraTools')
        ? 'auto'
        : storeMode;
  const [draftOptions, setDraftOptions] = useState({
    id: newChatDraft.draft.id,
    mode: initialDraftMode,
    isolation:
      newChatDraft.restored || newChatDraft.defaultsApplied
        ? newChatDraft.draft.settings.isolation
        : true,
  });
  const mode = !draftEnabled
    ? storeMode
    : draftOptions.id === newChatDraft.draft.id
      ? draftOptions.mode
      : initialDraftMode;
  const isolation =
    draftOptions.id === newChatDraft.draft.id
      ? draftOptions.isolation
      : newChatDraft.restored || newChatDraft.defaultsApplied
        ? newChatDraft.draft.settings.isolation
        : true;
  const setIsolation = useCallback(
    (value: boolean | ((old: boolean) => boolean)) => {
      markDraftEdited();
      setDraftOptions({
        id: newChatDraft.draft.id,
        mode,
        isolation: typeof value === 'function' ? value(isolation) : value,
      });
    },
    [newChatDraft.draft.id, mode, isolation, markDraftEdited],
  );
  const restoredOptionsScope = useRef<string | null>(null);
  useEffect(() => {
    const optionsScope = `${newChatDraft.draft.id}:${newChatDraft.defaultsRevision}`;
    if (!draftEnabled || restoredOptionsScope.current === optionsScope) return;
    restoredOptionsScope.current = optionsScope;
    setDraftOptions({
      id: newChatDraft.draft.id,
      mode: initialDraftMode,
      isolation: newChatDraft.defaultsApplied ? newChatDraft.draft.settings.isolation : isolation,
    });
    if (initialDraftMode !== storeMode && modeChangeReady !== false) storeSetMode(initialDraftMode);
  }, [
    newChatDraft.draft.id,
    newChatDraft.defaultsRevision,
    newChatDraft.defaultsApplied,
    newChatDraft.draft.settings.isolation,
    draftEnabled,
    initialDraftMode,
    isolation,
    storeMode,
    modeChangeReady,
    storeSetMode,
  ]);
  // The route owns the composer immediately, before the session store hydrates.
  const [boundDraftOwner, setBoundDraftOwner] = useState<{
    sessionId: string | null;
    draftId: string | null;
  }>({ sessionId: null, draftId: null });
  useEffect(() => {
    const refresh = () => {
      const draftId = commandSessionId ? (getSessionChatDraft(commandSessionId)?.id ?? null) : null;
      setBoundDraftOwner((previous) =>
        previous.sessionId === commandSessionId && previous.draftId === draftId
          ? previous
          : { sessionId: commandSessionId, draftId },
      );
    };
    refresh();
    window.addEventListener(CHAT_DRAFTS_CHANGED, refresh);
    return () => window.removeEventListener(CHAT_DRAFTS_CHANGED, refresh);
  }, [commandSessionId]);
  const savedChatDraft = useMemo(
    () =>
      draftEnabled && !newChatDraft.missing
        ? {
            ...newChatDraft.draft,
            settings: {
              launch: reviewedBriefingLaunch(
                newChatDraft.draft,
                localRuntime.intent,
                localRuntime.inventory,
              ),
              sourceSnapshots: newChatDraft.draft.settings.sourceSnapshots,
              retainRuntimeIntent: newChatDraft.draft.settings.retainRuntimeIntent,
              runtimeSelection: explicitNew
                ? localRuntime.intent
                : newChatDraft.draft.settings.runtimeSelection,
              selection: explicitNew
                ? localRuntime.intent.account
                : (repositoryAccountSelection ?? newChatDraft.draft.settings.selection),
              summary: workspaceSummary ?? newChatDraft.draft.settings.summary,
              mode,
              isolation,
              repositoryWorkspaceId: repositorySelection?.repositoryWorkspaceId ?? null,
              savedRepositoryWorkspaceId:
                clearedSavedRepositoryScope === newChatDraft.draft.id ? null : savedRepositoryId,
              search: settingsSearch,
            },
          }
        : commandSessionId &&
            (boundDraftOwner.sessionId !== commandSessionId || boundDraftOwner.draftId !== null)
          ? (getSessionChatDraft(commandSessionId) ?? undefined)
          : undefined,
    [
      commandSessionId,
      boundDraftOwner,
      draftEnabled,
      newChatDraft.draft,
      newChatDraft.missing,
      repositoryAccountSelection,
      workspaceSummary,
      mode,
      isolation,
      repositorySelection?.repositoryWorkspaceId,
      clearedSavedRepositoryScope,
      savedRepositoryId,
      explicitNew,
      localRuntime.intent,
      localRuntime.inventory,
      settingsSearch,
    ],
  );
  const saveDraftSettings = newChatDraft.saveSettings;
  useEffect(() => {
    if (savedChatDraft) saveDraftSettings(savedChatDraft.settings);
  }, [savedChatDraft, saveDraftSettings]);
  const releaseDraftReference = newChatDraft.releaseReference;
  const ownsDraftUrl = newChatDraft.ownsUrl;
  useEffect(() => {
    if (!draftEnabled || newChatDraft.missing) return;
    const retainUrl = () => {
      if (!ownsDraftUrl()) return;
      const saved = getChatDraft(newChatDraft.draft.id);
      const referencedId = searchParams.get('draft');
      if (saved && referencedId === newChatDraft.draft.id) return;
      if (!saved && referencedId !== newChatDraft.draft.id) return;
      const params = new URLSearchParams(searchParams);
      if (saved) params.set('draft', newChatDraft.draft.id);
      else {
        // An emptied draft has no persistent owner. Keep this mounted composer’s
        // settings, but reload must open a blank chat rather than a missing ID.
        releaseDraftReference();
        params.delete('draft');
        params.delete('prompt');
      }
      const query = params.toString();
      navigate(`/chat${query ? `?${query}` : ''}`, { replace: true });
    };
    retainUrl();
    window.addEventListener(CHAT_DRAFTS_CHANGED, retainUrl);
    return () => window.removeEventListener(CHAT_DRAFTS_CHANGED, retainUrl);
  }, [
    draftEnabled,
    newChatDraft.draft.id,
    newChatDraft.missing,
    searchParams,
    navigate,
    releaseDraftReference,
    ownsDraftUrl,
  ]);

  const voice = useVoice();
  const scrollRef = useRef<HTMLDivElement>(null);

  const forceScrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
    });
  }, []);

  const awaitingNewSession = useRef(false);
  const clearedSessionId = useRef<string | null>(null);
  const resetFailedDraftOnMount = useRef(
    !sessionId && !activeSessionId && !messages.running && messages.messages.length > 0,
  );

  // Sync route param → store session
  useEffect(() => {
    awaitingNewSession.current = !sessionId;
    clearedSessionId.current = !sessionId ? activeSessionId : null;
    if (sessionId && sessionId !== activeSessionId) {
      storeSwitchSession(sessionId);
    } else if (
      !sessionId &&
      (preparationId !== null || activeSessionId || resetFailedDraftOnMount.current) &&
      !launch?.draftId
    ) {
      storeNewSession();
    }
  }, [sessionId, preparationId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Persist active session to localStorage
  useEffect(() => {
    if (activeSessionId) {
      localStorage.setItem(LAST_SESSION_KEY, activeSessionId);
    }
  }, [activeSessionId]);

  // Navigate away when session expires (store clears active while route still has :id)
  const hadSession = useRef(false);
  useEffect(() => {
    if (activeSessionId) hadSession.current = true;
    if (sessionId && !activeSessionId && hadSession.current) {
      hadSession.current = false;
      localStorage.removeItem(LAST_SESSION_KEY);
      navigate('/chat', { replace: true });
    }
  }, [activeSessionId, sessionId, navigate]);

  // When store assigns a session (new conversation), update URL
  useEffect(() => {
    if (!sessionId && !activeSessionId) awaitingNewSession.current = true;
    if (
      activeSessionId &&
      activeSessionId !== clearedSessionId.current &&
      !sessionId &&
      awaitingNewSession.current &&
      (!repositoryHandoff.present || repositoryHandoff.assignedConversationId === activeSessionId)
    ) {
      awaitingNewSession.current = false;
      navigate(`/chat/${activeSessionId}`, { replace: true, state: { chatAssignment: true } });
    }
  }, [
    activeSessionId,
    sessionId,
    navigate,
    repositoryHandoff.present,
    repositoryHandoff.assignedConversationId,
  ]);

  // Hydrate branch/worktree/token state from persisted metadata
  useEffect(() => {
    if (sessionId) {
      storeFetchSessionMeta(sessionId);
    }
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Actions ──────────────────────────────────────────────────────────────

  function prepareOrdinaryCommand(
    text: string,
    images?: ImageAttachment[],
    replyTo?: MessageReplyContext,
    queuedCommandId?: string,
  ) {
    if (!activeSessionId || !localRuntime.ordinaryWorkspaceId)
      return { request: null, reason: 'Conversation workspace settings are unavailable.' };
    return prepareOrdinaryWorkspaceCommand(localRuntime.intent, localRuntime.inventory, {
      sessionId: activeSessionId,
      ordinaryWorkspaceId: localRuntime.ordinaryWorkspaceId,
      clientMsgId: queuedCommandId ?? createBrowserId(),
      mode: localRuntime.mode ?? 'agent',
      retainedAgentProfile: localRuntime.agentProfile,
      retainedAgentContext: localRuntime.agentContext,
      text,
      replyToMessageId: replyTo?.messageId,
      images: images?.map(({ data, mediaType }) => ({ data, mediaType })),
    });
  }

  function handleSend(
    text: string,
    images?: ImageAttachment[],
    ctxBlocks?: string[],
    launching = false,
    onDelivery?: import('@mitzo/client').SendMessageOptions['onDelivery'],
    onSessionAssigned?: import('@mitzo/client').SendMessageOptions['onSessionAssigned'],
    composerDraft?: import('@mitzo/client').SendMessageOptions['composerDraft'],
    replyTo?: MessageReplyContext,
    queuedCommandId?: string,
  ): boolean {
    if (defaultsReason || extraToolsReason || defaultContextReason) return false;
    if (
      (activeSessionId && !isSessionMetadataCurrent(activeSessionId, sessionMetadataRevision)) ||
      roleSetupRequested ||
      controlsBlocked ||
      builderSourceReason ||
      briefingLaunchReason ||
      (launch?.briefing && !explicitNew)
    )
      return false;
    if (launching) {
      if (repositoryDraftControl.current?.flush?.() !== true) {
        setLaunchDraftError('Could not preserve this draft. Keep this chat open and retry.');
        return false;
      }
      setLaunchDraftError(null);
    }
    if (localRuntime.ordinaryWorkspaceId && localRuntime.commandAvailable && activeSessionId) {
      if (ctxBlocks?.length || launching || localRuntime.reason) return false;
      const command = prepareOrdinaryCommand(text, images, replyTo, queuedCommandId);
      return (
        !!command.request &&
        sendOrdinaryWorkspaceCommand(
          command.request,
          localRuntime.preparedFirst ? 'first' : 'continue',
          {
            onDelivery,
            composerDraft,
            ...(boundDraftOwner.sessionId === activeSessionId && boundDraftOwner.draftId
              ? { draftId: boundDraftOwner.draftId }
              : {}),
          },
        )
      );
    }
    if (localRuntime.preparedFirst && localRuntime.repositoryWorkspaceId && activeSessionId) {
      if (ctxBlocks?.length || launching || localRuntime.reason) return false;
      const command = prepareLocalFirstCommand(localRuntime.intent, localRuntime.inventory, {
        clientMsgId: queuedCommandId ?? createBrowserId(),
        repositoryWorkspaceId: localRuntime.repositoryWorkspaceId,
        mode: localRuntime.mode ?? 'agent',
        retainedAgentProfile: localRuntime.agentProfile,
        retainedAgentContext: localRuntime.agentContext,
        text,
        replyToMessageId: replyTo?.messageId,
        images: images?.map(({ data, mediaType }) => ({ data, mediaType })),
      });
      return (
        !!command.request &&
        sendPreparedRepositoryCommand(command.request, activeSessionId, {
          onDelivery,
          composerDraft,
        })
      );
    }
    if (localRuntime.continuation && activeSessionId) {
      if (
        ctxBlocks?.length ||
        launching ||
        localRuntime.reason ||
        !localRuntime.repositoryWorkspaceId
      )
        return false;
      const command = prepareLocalContinuationCommand(localRuntime.intent, localRuntime.inventory, {
        sessionId: activeSessionId,
        clientMsgId: queuedCommandId ?? createBrowserId(),
        repositoryWorkspaceId: localRuntime.repositoryWorkspaceId,
        mode: localRuntime.mode ?? 'agent',
        retainedAgentProfile: localRuntime.agentProfile,
        retainedAgentContext: localRuntime.agentContext,
        nativeConstraint: localRuntime.nativeConstraint,
        text,
        replyToMessageId: replyTo?.messageId,
        images: images?.map(({ data, mediaType }) => ({ data, mediaType })),
      });
      return (
        !!command.request && sendLocalFirstCommand(command.request, { onDelivery, composerDraft })
      );
    }
    if (explicitNew) {
      if (
        !localFirstCommand ||
        localRuntime.reason ||
        defaultWorkspaceReason ||
        (localCommand && localCommand.state !== 'consumed') ||
        (!defaultWorkspaceAvailable && !repositorySelection?.repositoryWorkspaceId) ||
        repositorySelection?.blocked ||
        ctxBlocks?.length ||
        (launching && !briefingOwnedDraft) ||
        (briefingOwnedDraft && !launching) ||
        missingDraftReason ||
        repositoryAccountReason
      )
        return false;
      const command = buildLocalFirstCommand(localRuntime.intent, localRuntime.inventory, {
        clientMsgId: queuedCommandId ?? createBrowserId(),
        repositoryWorkspaceId: repositorySelection?.repositoryWorkspaceId,
        mode,
        text,
        sourceSnapshots: launch?.briefing
          ? launch.sourceSnapshots
          : newChatDraft.draft.settings.sourceSnapshots,
        images: images?.map(({ data, mediaType }) => ({ data, mediaType })),
      });
      if (!command) return false;
      return (briefingOwnedDraft ? sendBriefingCommand : sendLocalFirstCommand)(command, {
        draftId: newChatDraft.draft.id,
        onDelivery,
        composerDraft,
        onSessionAssigned: (assignedId) => {
          try {
            markAgentBuilderAssigned(newChatDraft.draft, assignedId);
          } catch {
            setBuilderLinkError(
              'The conversation opened, but its Agent Library return link could not be saved. Keep this conversation open.',
            );
          }
          if (accountSelection?.accountId && repositorySelection?.repositoryWorkspaceId)
            consumeRepositoryDraft(
              repositoryDraftKey(accountSelection.accountId, accountSelection.model),
              repositorySelection.repositoryWorkspaceId!,
            );
          onSessionAssigned?.(assignedId);
        },
      });
    }
    if (localRuntime.reason) return false;
    if (
      missingDraftReason ||
      repositoryAccountReason ||
      repositoryHandoffReason ||
      (repositoryHandoff.present && launching)
    )
      return false;
    if (launch?.briefing && !launching) return false;
    if (!activeSessionId && agentProfileBlocked) return false;
    if (launching && activeSessionId) return sendLaunch();
    if (!activeSessionId && (!accountSelection || repositorySelection?.blocked)) return false;
    // Prompt delivery has its own authenticated outbox and acknowledgement;
    // event-stream recovery must not block an existing conversation's input.
    voice.stopSpeaking();
    const options = {
      images,
      replyToMessageId: replyTo?.messageId,
      clientMsgId: queuedCommandId,
      contextBlocks: ctxBlocks,
      ...(!activeSessionId ? { sourceSnapshots: newChatDraft.draft.settings.sourceSnapshots } : {}),
      ...(onDelivery ? { onDelivery } : {}),
      ...(composerDraft ? { composerDraft } : {}),
      ...(accountSelection ?? {}),
      ...(!activeSessionId && repositorySelection?.repositoryWorkspaceId
        ? {
            repositoryWorkspaceId: repositorySelection.repositoryWorkspaceId,
            onSessionAssigned: (assignedId: string) => {
              if (repositoryHandoff.present) {
                if (!repositoryHandoff.markAssigned(assignedId)) return;
                const promptKey = repositoryPromptDraftKey(repositoryHandoff.id!);
                if (repositoryDraftControl.current?.storageKey === promptKey)
                  repositoryDraftControl.current.clear();
                else {
                  try {
                    chatStorage.removeItem(promptKey);
                  } catch {
                    /* Optional browser storage. */
                  }
                }
              }
              if (accountSelection?.accountId)
                consumeRepositoryDraft(
                  repositoryDraftKey(accountSelection.accountId, accountSelection.model),
                  repositorySelection.repositoryWorkspaceId!,
                );
            },
          }
        : {}),
      mode,
      cwd: searchParams.get('cwd') ?? undefined,
      extraTools: currentExtraTools,
      ...(!activeSessionId && agentProfile ? { agentProfile } : {}),
      ...(!activeSessionId && !isolation ? { isolation: false } : {}),
    };
    if (onSessionAssigned || newChatDraft.draft.settings.sourceSnapshots?.length) {
      const originalAssignment = options.onSessionAssigned;
      options.onSessionAssigned = (assignedId: string) => {
        originalAssignment?.(assignedId);
        try {
          markAgentBuilderAssigned(newChatDraft.draft, assignedId);
        } catch {
          setBuilderLinkError(
            'The conversation opened, but its Agent Library return link could not be saved. Keep this conversation open.',
          );
        }
        onSessionAssigned?.(assignedId);
      };
    }
    try {
      const queued = launching ? sendLaunch(options) : storeSendMessage(text, options);
      forceScrollToBottom();
      // The legacy wrapper reports queued even when the transport rejects it.
      // Keep the reviewed prompt until this exact launch assigns a conversation.
      return repositoryHandoff.present ? false : queued;
    } catch (error) {
      if (!repositoryHandoff.present) throw error;
      // A thrown transport may already have sent bytes; retain its pending fence.
      return false;
    }
  }

  function handleInterrupt(
    text: string,
    images?: ImageAttachment[],
    ctxBlocks?: string[],
    onDelivery?: import('@mitzo/client').SendMessageOptions['onDelivery'],
    replyTo?: MessageReplyContext,
    queuedCommandId?: string,
    retainedSteeringTarget?: string,
    onDefinitiveRefusal?: () => void,
  ): void {
    if (controlsBlocked || explicitNew) {
      onDelivery?.('failed');
      return;
    }
    if (localBound) {
      if (!supportsSteering || ctxBlocks?.length || repositoryHandoff.present) {
        onDelivery?.('failed');
        return;
      }
      voice.stopSpeaking();
      turnSteering.submit(
        text,
        onDelivery,
        replyTo?.messageId,
        queuedCommandId,
        retainedSteeringTarget,
        onDefinitiveRefusal,
        images?.map(({ data, mediaType }) => ({ data, mediaType })),
      );
      return;
    }
    if (repositoryHandoff.present) {
      onDelivery?.('failed');
      return;
    }
    voice.stopSpeaking();
    storeInterruptMessage(text, {
      images,
      replyToMessageId: replyTo?.messageId,
      clientMsgId: queuedCommandId,
      contextBlocks: ctxBlocks,
      onDelivery,
      ...(accountSelection ?? {}),
    });
    forceScrollToBottom();
  }

  const handleStop = useCallback(() => {
    storeStopGeneration();
    // Only server state confirms completion; a rejected Stop must retain the active turn.
  }, [storeStopGeneration]);

  function handlePermission(
    permId: string,
    decision: 'once' | 'always' | 'deny',
    _toolName: string,
    answers?: import('@mitzo/protocol').QuestionAnswers,
  ) {
    storeRespondToPermission(permId, decision, answers);
  }

  function handleModeChange(newMode: 'ask' | 'agent' | 'auto') {
    if (controlsBlocked) return;
    markDraftEdited();
    if (draftEnabled) setDraftOptions({ id: newChatDraft.draft.id, mode: newMode, isolation });
    storeSetMode(newMode);
  }

  const handleSelectSession = useCallback((id: string) => navigate(`/chat/${id}`), [navigate]);
  const handleNewChat = useCallback(() => {
    storeNewSession();
    navigate('/chat');
  }, [navigate, storeNewSession]);

  const compactionHistory = useCompactionHistory(
    activeSessionId,
    `${tokens.numCompactions}:${tokens.compactionPhase ?? ''}:${messages.running}`,
    tokens.agentContext,
    tokens.turnIndex,
  );
  const [agentLabel, setAgentLabel] = useState<string | undefined>(undefined);
  const modelSettings = chatModelSettings({
    activeSessionId,
    sessionId,
    roleSetupLocked,
    localBound,
    metadataPending: localRuntime.metadataPending,
    metadataUnavailable: localRuntime.metadataUnavailable,
    metadataMismatch: localRuntime.metadataMismatch,
    commandAvailable: localRuntime.commandAvailable,
    preparedFirst: localRuntime.preparedFirst,
    runtimeReason: localRuntime.reason,
    nativeConstraintReason: localRuntime.nativeConstraint?.reason,
    modelSettingsReadOnlyReason: localRuntime.modelSettingsReadOnlyReason,
    repositoryLoading: repositoryHandoff.loading,
    briefingLocked: briefingChat.selectionLocked && !briefingOwnedDraft,
    briefingLoading: briefingChat.loading,
    briefingError: briefingChat.error,
    briefingLaunchReason,
    launchSending,
    starting: messages.running && !activeSessionId,
  });
  const retryModelSettings = localRuntime.metadataUnavailable
    ? localRuntime.metadataMismatch
      ? undefined
      : localRuntime.refresh
    : briefingChat.error && !briefingOwnedDraft
      ? briefingChat.retry
      : undefined;
  const accountModelControl =
    !repositoryHandoff.present || activeSessionId || repositoryHandoff.preparation ? (
      <AccountModelPicker
        presentation="settings"
        defaultsControl={
          !activeSessionId
            ? (() => {
                const runtime = sessionLaunchRuntime(localRuntime.intent);
                const configuration = SessionLaunchConfigSchema.safeParse({
                  version: 1,
                  runtime,
                  mode,
                  isolation,
                  repositoryWorkspaceId:
                    repositorySelection?.repositoryWorkspaceId ??
                    (clearedSavedRepositoryScope === newChatDraft.draft.id
                      ? null
                      : savedRepositoryId) ??
                    null,
                  contextBlocks:
                    clearedDefaultContextScope === newChatDraft.draft.id
                      ? []
                      : (getChatDraft(newChatDraft.draft.id)?.contextBlocks ??
                        newChatDraft.draft.contextBlocks),
                  extraTools: (currentExtraTools ?? '').split(',').filter(Boolean),
                });
                return (
                  <>
                    <SessionLaunchDefaultsControl
                      configuration={configuration.success ? configuration.data : null}
                      defaults={newChatDraft.defaults}
                      disabled={controlsBlocked || messages.running}
                    />
                    {extraToolsReason && (
                      <QuickSettingsSupplement page="defaults">
                        <p role="status">{extraToolsReason}</p>
                        <button
                          type="button"
                          className="home-secondary"
                          onClick={() => {
                            markDraftEdited();
                            setClearedExtraToolsScope(newChatDraft.draft.id);
                          }}
                        >
                          Clear additional tools for this chat
                        </button>
                      </QuickSettingsSupplement>
                    )}
                    {defaultContextReason && (
                      <QuickSettingsSupplement page="defaults">
                        <p role="status">{defaultContextReason}</p>
                        <button
                          type="button"
                          className="home-secondary"
                          onClick={() => {
                            markDraftEdited();
                            setClearedDefaultContextScope(newChatDraft.draft.id);
                          }}
                        >
                          Clear saved context for this chat
                        </button>
                      </QuickSettingsSupplement>
                    )}
                  </>
                );
              })()
            : undefined
        }
        controlled={
          explicitNew || localRuntime.commandAvailable
            ? {
                accounts: runtimeModelAccounts(localRuntime.intent, localRuntime.inventory)
                  .filter(
                    (account) =>
                      !briefingOwnedDraft || account.id === pinnedBriefingAccount?.accountId,
                  )
                  .map((account) =>
                    briefingOwnedDraft
                      ? {
                          ...account,
                          models: account.models.filter(
                            (model) => model.id === pinnedBriefingAccount?.model,
                          ),
                        }
                      : account,
                  ),
                accountNeedsConfirmation: localRuntime.accountNeedsConfirmation,
                accountReference: localRuntime.intent.accountReference ?? null,
                onRefresh: localRuntime.refreshModels,
                selection: localRuntime.intent.account,
                onAccountChange: (selection) =>
                  (!briefingOwnedDraft ||
                    (selection.accountId === pinnedBriefingAccount?.accountId &&
                      selection.model === pinnedBriefingAccount?.model)) &&
                  localRuntime.update(
                    {
                      ...localRuntime.intent,
                      account: selection,
                      capabilityRevision: null,
                    },
                    true,
                  ),
                onChange: (selection) =>
                  (!briefingOwnedDraft ||
                    (selection.accountId === pinnedBriefingAccount?.accountId &&
                      selection.model === pinnedBriefingAccount?.model)) &&
                  localRuntime.update({
                    ...localRuntime.intent,
                    account: selection,
                    capabilityRevision: null,
                  }),
              }
            : undefined
        }
        key={`${chatDraftRevision}:${newChatDraft.draft.id}`}
        initialSelection={
          launch && !launch.briefing
            ? launch.accountSelection
            : draftEnabled
              ? (newChatDraft.draft.settings.selection ?? undefined)
              : undefined
        }
        lockAccount={
          (localBound || preparedExecutionLocked) &&
          (!briefingOwnedDraft || !localRuntime.accountNeedsConfirmation)
        }
        lockAccountModel={
          (localRuntime.preparedFirst ||
            (draftEnabled && preparedExecutionLocked && !preparedModelEditable)) &&
          (!briefingOwnedDraft || !localRuntime.accountNeedsConfirmation)
        }
        requiredSelection={
          !activeSessionId && repositoryHandoff.preparation && !preparedModelEditable
            ? {
                accountId: repositoryHandoff.preparation.accountId,
                model: repositoryHandoff.preparation.model,
              }
            : !activeSessionId
              ? launch?.briefing
                ? launch.accountSelection
                : undefined
              : undefined
        }
        sessionId={activeSessionId}
        preferredModel={modelState}
        onDraftSelectionChange={
          draftEnabled
            ? saveStagedAccount
            : launch && !launch.briefing
              ? saveLaunchAccount
              : undefined
        }
        onChange={selectAccount}
        onSessionHydrated={hydrateAccount}
        onSummaryChange={setWorkspaceSummary}
        disabled={!!modelSettings.disabledReason}
        disabledReason={modelSettings.disabledReason}
        notice={modelSettings.notice}
        onRetry={retryModelSettings}
      />
    ) : (
      <span>Waiting for repository preparation…</span>
    );
  const agentControl = (
    <ChatAgentProfilePicker
      label="Agent"
      onLabelChange={setAgentLabel}
      controlled={
        explicitNew || localRuntime.commandAvailable
          ? {
              versions: localRuntime.inventory?.agentProfiles ?? [],
              selection: localRuntime.intent.agentProfile,
              onChange: (agentProfile) =>
                localRuntime.update({
                  ...localRuntime.intent,
                  agentProfile,
                  capabilityRevision: null,
                }),
            }
          : undefined
      }
      key={`agent-profile:${chatDraftRevision}`}
      sessionId={activeSessionId}
      search={searchParams.toString()}
      onChange={onAgentProfileChange}
      disabled={messages.running || controlsBlocked || localBound}
    />
  );
  const executionControl = (
    <ChatExecutionPicker
      presentation="settings"
      executionLocked={preparedExecutionLocked}
      runtime={localRuntime}
      disabled={isChatExecutionLocked({
        draftId: draftEnabled ? newChatDraft.draft.id : null,
        running: messages.running,
        continuation: localRuntime.continuation,
        command: localCommand,
      })}
    />
  );
  const runtimeModelLabel =
    runtimeModelAccounts(localRuntime.intent, localRuntime.inventory)
      .find((account) => account.id === localRuntime.intent.account?.accountId)
      ?.models.find((model) => model.id === localRuntime.intent.account?.model)?.label ??
    localRuntime.intent.account?.model;
  const runtimeModelAccount = runtimeModelAccounts(
    localRuntime.intent,
    localRuntime.inventory,
  ).find((account) => account.id === localRuntime.intent.account?.accountId);
  const modelImageInput = modelAcceptsImageAttachments({
    provider:
      localRuntime.intent.accountReference?.provider ?? runtimeModelAccount?.account.provider,
    modelId: localRuntime.intent.account?.model,
    models: runtimeModelAccount?.models,
  });
  const agentHarness = localRuntime.bound
    ? localRuntime.binding?.harness.implementation
    : selectedRuntimeRoute(localRuntime.intent, localRuntime.inventory)?.harness;
  const agentSoftware =
    agentHarness === 'codex'
      ? 'Codex'
      : agentHarness === 'responses'
        ? 'Mitzo Responses'
        : agentHarness === 'claude-sdk'
          ? 'Claude'
          : agentHarness === 'gemini'
            ? 'Gemini'
            : undefined;
  const repositoryControl = !activeSessionId &&
    repositoryAccountSelection?.accountId &&
    (!repositoryHandoff.present ||
      (repositoryHandoff.preparation &&
        repositoryAccountSelection.accountId === repositoryHandoff.preparation.accountId &&
        repositoryAccountSelection.model === repositoryHandoff.preparation.model)) && (
      <RepositoryChatPicker
        presentation="settings"
        key={repositoryScope}
        accountId={repositoryAccountSelection.accountId}
        model={repositoryAccountSelection.model}
        draftScoped={draftEnabled}
        preparationNote={
          draftEnabled && repositorySelection?.repositoryWorkspaceId
            ? preparedModelEditable
              ? 'The prepared checkout keeps its account and environment. Model and thinking apply to the first message.'
              : 'Remove the repository preparation to change account or model.'
            : undefined
        }
        ordinaryRuntime={
          explicitNew &&
          localRuntime.intent.accountReference &&
          localRuntime.intent.execution.targetId &&
          selectedRuntimeRoute(localRuntime.intent, localRuntime.inventory)
            ? {
                runOn: localRuntime.intent.execution.location,
                runtime: {
                  account: localRuntime.intent.accountReference,
                  harness: selectedRuntimeRoute(localRuntime.intent, localRuntime.inventory)!
                    .harness,
                  targetId: localRuntime.intent.execution.targetId,
                },
              }
            : undefined
        }
        initialPreparationId={repositoryHandoff.preparation?.id ?? initialRepositoryId ?? undefined}
        onChange={(selection) => {
          setRepositoryChoice({ scope: repositoryScope, selection });
          if (!selection) {
            setRepositoryAccountError(null);
            setRemovedRepositoryScope(newChatDraft.draft.id);
          }
          if (repositoryHandoff.present && !selection) navigate('/chat', { replace: true });
        }}
      />
    );

  const settings = !isSymposium ? (
    <AgentSettingsFields
      repository={
        <>
          {repositoryControl}
          {savedRepositoryReason && (
            <QuickSettingsSupplement page="repository">
              <p role="status">{savedRepositoryReason}</p>
              <button
                type="button"
                className="home-secondary"
                onClick={() => {
                  markDraftEdited();
                  setClearedSavedRepositoryScope(newChatDraft.draft.id);
                }}
              >
                Use default repository
              </button>
            </QuickSettingsSupplement>
          )}
        </>
      }
      agent={agentControl}
      accountModel={accountModelControl}
      execution={executionControl}
      details={
        activeSessionId ? (
          <details className="composer-session-details" open>
            <summary>Session details</summary>
            <SessionLaunchOrigin origin={sessionLaunch.origin} />
            <dl>
              <dt>Account</dt>
              <dd>
                {localRuntime.bound
                  ? (localRuntime.inventory?.accounts.find(
                      (item) => item.account.accountId === localRuntime.intent.account?.accountId,
                    )?.label ?? 'Unavailable')
                  : (workspaceSummary?.profile ?? 'Unavailable')}
              </dd>
              <dt>Agent</dt>
              <dd>{agentLabel ?? 'Unavailable'}</dd>
              <dt>Model</dt>
              <dd>
                {localRuntime.bound
                  ? (runtimeModelLabel ?? 'Unavailable')
                  : (workspaceSummary?.model ?? 'Unavailable')}
              </dd>
              <dt>Thinking level</dt>
              <dd>
                {localRuntime.bound
                  ? (localRuntime.intent.account?.reasoningEffort ?? 'Unavailable')
                  : (workspaceSummary?.thinking ?? 'Unavailable')}
              </dd>
              <dt>Run on</dt>
              <dd>
                {(explicitNew || localRuntime.commandAvailable
                  ? localRuntime.intent.execution.location
                  : workspaceSummary?.location) === 'local'
                  ? 'Local Mac'
                  : (explicitNew || localRuntime.commandAvailable
                        ? localRuntime.intent.execution.location
                        : workspaceSummary?.location) === 'openshell'
                    ? 'OpenShell'
                    : 'Unavailable'}
              </dd>
              <dt>Agent software</dt>
              <dd>{agentSoftware ?? 'Unavailable'}</dd>
              <dt>Workspace</dt>
              <dd>
                {localRuntime.ordinaryWorkspaceId
                  ? 'Conversation files'
                  : (localRuntime.repositoryWorkspaceId ?? messages.wtId ?? 'Unavailable')}
              </dd>
              <dt>Branch</dt>
              <dd>
                {localRuntime.ordinaryWorkspaceId
                  ? 'Not applicable'
                  : messages.branch || 'Unavailable'}
              </dd>
            </dl>
          </details>
        ) : undefined
      }
    />
  ) : undefined;

  const workspaceControls = (
    <WorkspaceControls
      leading={
        telosRoute.back ? (
          <Link
            to={telosRoute.back.path}
            state={telosRoute.back.state}
            className="chat-top-action"
            aria-label="Back"
          >
            <UiIcon name="back" />
          </Link>
        ) : undefined
      }
      title={
        !activeSessionId
          ? 'New chat'
          : briefingChat.isBriefing
            ? briefingChat.name
            : conversationTitle || 'Chat'
      }
      settings={settings}
      agent={!isSymposium ? (agentLabel ?? 'Mitzo') : undefined}
      scopeKey={activeSessionId ?? newChatDraft.draft.id}
      onDone={explicitNew || localRuntime.commandAvailable ? localRuntime.review : undefined}
      actions={
        <>
          {activeSessionId && !isSymposium && !controlsBlocked && (
            <ConversationAgents
              compact
              repository={conversationRepository}
              scope={activeSessionId}
              agents={[
                {
                  id: activeSessionId,
                  name: agentLabel ?? 'Mitzo',
                  account: workspaceSummary?.profile,
                  model: workspaceSummary?.model,
                  thinking: workspaceSummary?.thinking,
                  profile: agentLabel,
                  mode,
                  location:
                    workspaceSummary?.location === 'local'
                      ? 'Local Mac'
                      : workspaceSummary?.location === 'openshell'
                        ? 'OpenShell'
                        : undefined,
                  state: 'Current conversation',
                },
              ]}
              messages={messages.messages}
            />
          )}
          <SessionAccess
            launches={isSymposium ? undefined : sessionLaunch}
            disabled={controlsBlocked || localRuntime.metadataPending}
            sessionId={repositoryHandoff.present ? undefined : (activeSessionId ?? undefined)}
            selection={accountSelection}
            connected={connected}
          />
        </>
      }
      attention={!!roleIntent || !!launch || repositoryHandoff.present || !!localRuntime.reason}
      summary={
        explicitNew || localRuntime.commandAvailable
          ? {
              profile:
                localRuntime.inventory?.accounts.find(
                  (a) => a.account.accountId === localRuntime.intent.account?.accountId,
                )?.label ?? 'Choose account',
              model: runtimeModelLabel,
              thinking: localRuntime.intent.account?.reasoningEffort ?? undefined,
              location: localRuntime.intent.execution.location,
            }
          : workspaceSummary
      }
      status={
        explicitNew
          ? localRuntime.reason
            ? 'Needs review'
            : 'First command'
          : localBound
            ? localRuntime.continuation
              ? 'Conversation'
              : 'First command'
            : localRuntime.metadataPending
              ? localRuntime.metadataUnavailable
                ? 'Needs review'
                : 'Loading conversation settings'
              : isSymposium
                ? 'Agent chat'
                : activeSessionId && !ordinaryControls
                  ? 'Loading conversation settings'
                  : !connected
                    ? 'Reconnecting'
                    : messages.running
                      ? 'Working'
                      : activeSessionId
                        ? 'Ready'
                        : 'New chat'
      }
    >
      <header className="desktop-chat-header">
        {!connected && (
          <span
            className="chat-header-offline"
            title={messages.running ? 'Reconnecting — session still active' : 'Reconnecting...'}
          >
            !
          </span>
        )}
        {isSymposium && accountModelControl}
        {ordinaryControls && (
          <>
            <PermissionModePicker
              mode={mode}
              onChange={handleModeChange}
              disabled={controlsBlocked || localBound || modeChangeReady === false}
            />
            {!activeSessionId && !explicitNew && (
              <button
                className={`isolation-toggle${isolation ? ' isolation-toggle--active' : ''}`}
                onClick={() => setIsolation((v) => !v)}
                title={isolation ? 'Worktree isolation: ON' : 'Worktree isolation: OFF'}
              >
                {isolation ? '\u{1f512}' : '\u{1f513}'}
              </button>
            )}
            {activeSessionId && !controlsBlocked && (
              <button
                className="session-close-btn"
                onClick={() => {
                  if (ordinaryControls && !controlsBlocked) storeCloseSession();
                }}
                title="Close session"
              >
                <UiIcon name="close" size={16} />
              </button>
            )}
            <VoiceSettings
              ttsAvailable={voice.ttsAvailable}
              voices={voice.voices}
              selectedVoice={voice.selectedVoice}
              onVoiceChange={voice.setVoice}
            />
          </>
        )}
      </header>

      <div className="workspace-session-settings">
        {isSymposium && agentControl}
        {isSymposium && executionControl}
        {localCommand?.state === 'consumed' && (
          <div className="chat-agent-profile" role="status">
            <span>
              {localCommand.state === 'consumed'
                ? localRuntime.continuation
                  ? 'Message accepted. It may still be queued.'
                  : `Original ${localCommand.request?.runOn === 'openshell' ? 'OpenShell' : 'Local'} command accepted. It may still be queued.`
                : `${localCommand.request?.runOn === 'openshell' ? 'OpenShell' : 'Local'} command retained. Review its original choices before recovery.`}
            </span>
            {localCommand.request && (
              <span>
                {localRuntime.continuation && localCommand.state === 'consumed'
                  ? 'Last submitted command: '
                  : ''}
                Account: {localCommand.request.runtime.account.accountId} · Model:{' '}
                {localCommand.request.selection.model} · Thinking:{' '}
                {localCommand.request.selection.thinking ?? 'not configurable'} · Agent revision:{' '}
                {localCommand.request.selection.agent.revision} · Execution target:{' '}
                {localCommand.request.runtime.targetId}
              </span>
            )}
            {localCommand.originDraftId && (
              <Link to={`/chat?draft=${encodeURIComponent(localCommand.originDraftId)}`}>
                Open original draft
              </Link>
            )}
            {localCommand.sessionId && (
              <Link to={`/chat/${localCommand.sessionId}`}>Open retained conversation</Link>
            )}
            <button
              type="button"
              disabled={
                !connected ||
                localCommand.state === 'consumed' ||
                localCommand.state === 'blocked' ||
                localCommandInFlight(localCommand.state)
              }
              onClick={() => recoverLocalCommand()}
            >
              Recover original {localCommand.request?.runOn === 'openshell' ? 'OpenShell' : 'Local'}{' '}
              command
            </button>
          </div>
        )}

        {ordinaryControls && !explicitNew && !controlsBlocked && !localBound && (
          <WebSearchConsent
            key={activeSessionId ?? 'new'}
            sessionId={activeSessionId}
            mode={mode}
            connected={connected}
            connectionId={connectionId}
            running={messages.running}
          />
        )}
        <div className="workspace-session-actions">
          {activeSessionId &&
            !controlsBlocked &&
            !localBound &&
            (ordinaryControls ? null : isSymposium ? (
              <AddAgentSheet sessionId={activeSessionId} />
            ) : null)}
          {activeSessionId && isSymposium && (
            <SymposiumReviewEntry
              key={activeSessionId}
              sessionId={activeSessionId}
              readOnly={controlsBlocked || localBound}
            />
          )}
        </div>
        {activeSessionId && isSymposium && !controlsBlocked && !localBound && (
          <SymposiumDirectorPanel sessionId={activeSessionId} />
        )}
        <div ref={setProfileToolsTarget} />
      </div>
    </WorkspaceControls>
  );

  return (
    <DesktopShell
      rightDefaultCollapsed
      left={
        <SessionPanel
          activeSessionId={activeSessionId ?? undefined}
          onSelectSession={handleSelectSession}
          onNewChat={handleNewChat}
        />
      }
      center={
        <div
          className={`desktop-chat-center workspace-chat${!activeSessionId ? ' chat-page--new' : ''}`}
        >
          {deliveryRecovery.dialog}
          <TelosChatRouteLayout
            route={telosRoute}
            conversationId={activeSessionId}
            header={
              <>
                {briefingChat.isBriefing && <h1>{briefingChat.name}</h1>}
                <BriefingChatBanner
                  name={briefingChat.name}
                  initialSelection={
                    accountSelection ??
                    launch?.accountSelection ??
                    (briefingChat.binding
                      ? {
                          accountId: briefingChat.binding.accountId,
                          model: briefingChat.binding.model,
                        }
                      : undefined)
                  }
                  source={briefingChat.source}
                  registrationError={registrationError}
                  registrationSaving={registrationSaving}
                  retryRegistration={retryRegistration}
                  lookupError={briefingChat.error}
                  retryLookup={briefingChat.retry}
                  lookupLoading={briefingChat.loading}
                />
                {!isSymposium && workspaceControls}
              </>
            }
          >
            <TelosSourceWorkLink
              conversationId={activeSessionId ?? undefined}
              hideItemLink={!!telosRoute.data}
            />
            {!isSymposium && (
              <SeatChatRow
                chatId={activeSessionId}
                summaries={chatSeats}
                onOpenLedgers={() => seatLedgerParam.open(seatLedgerParam.ledger ?? 'needs_you')}
              />
            )}
            <AgentLibraryChatLink sources={builderSources} />
            {builderLinkError && <p role="alert">{builderLinkError}</p>}
            {isSymposium && (
              <ChatStatusMessage status={sendStatus} error={launchDraftError ?? sendError} busy />
            )}

            {(historyLoading || (sessionId && sessionId !== activeSessionId)) && (
              <ChatStatusMessage status="Loading conversation…" busy />
            )}
            {historyError && (
              <ChatStatusMessage
                error={historyError}
                action={{
                  label: 'Retry loading conversation',
                  disabled: !sessionId || historyLoading,
                  onClick: () => {
                    if (sessionId) void storeSwitchSession(sessionId);
                  },
                }}
              />
            )}
            <ScrollFab scrollRef={scrollRef} />
            {!roleIntent && (
              <ChatWelcome
                active={
                  !activeSessionId &&
                  !briefingChat.isBriefing &&
                  !messages.running &&
                  messages.messages.length === 0 &&
                  !messages.current
                }
              />
            )}
            <SymposiumConversation
              onContinueInNewChat={(text) => {
                const path = newChatPathWithDraft(text);
                storeNewSession();
                navigate(path);
              }}
              conversationLayout={{
                repository: conversationRepository,
                settings: workspaceControls,
                showHeader: isSymposium,
                actions: (
                  <SessionAccess
                    launches={isSymposium ? undefined : sessionLaunch}
                    disabled={controlsBlocked || localRuntime.metadataPending}
                    sessionId={activeSessionId ?? undefined}
                    selection={accountSelection}
                    connected={connected}
                  />
                ),
              }}
              ordinaryConfirmed={
                (!sessionId || sessionId === activeSessionId) && !isSymposium && localRuntime.bound
              }
              ordinaryAssigned={
                (!sessionId || sessionId === activeSessionId) && !isSymposium && localBound
              }
              ordinaryExcluded={isSymposium}
              ordinaryProfileProposalReview={
                localRuntime.bound &&
                !localRuntime.metadataPending &&
                (!sessionId || sessionId === activeSessionId) &&
                !isSymposium
              }
              profileToolsTarget={profileToolsTarget}
              readOnly={controlsBlocked || localBound}
              sessionId={sessionId ?? activeSessionId}
              chat={{
                launchRequests: !isSymposium ? sessionLaunch.requests : undefined,
                onLaunchUpdate: sessionLaunch.refresh,
                launchDisabled:
                  controlsBlocked || localRuntime.metadataPending || Boolean(sessionLaunch.error),
                onReply:
                  !isSymposium && activeSessionId && !controlsBlocked
                    ? (message) => setReplySelection({ session: activeSessionId, message })
                    : undefined,
                hideEmptyState: historyLoading || !!historyError,
                ...historyPages,
                beforeMessages: !isSymposium ? (
                  <SessionLaunchOrigin origin={sessionLaunch.origin} />
                ) : undefined,
                afterMessages: !isSymposium ? (
                  <>
                    {sessionLaunch.error && (
                      <p role="alert">
                        {sessionLaunch.error}
                        <button
                          type="button"
                          className="session-links-new"
                          onClick={sessionLaunch.refresh}
                        >
                          Refresh links
                        </button>
                      </p>
                    )}
                    <TelosAdvisorDraft conversationId={activeSessionId ?? undefined} />
                    <TelosWorkControls data={telosRoute.data} conversationId={activeSessionId} />
                  </>
                ) : undefined,
                compactions: compactionHistory.records,
                sessionId: sessionId || activeSessionId || undefined,
                messages: isSymposium ? conversationMessages : waitingPrompts.transcript,
                current: sessionId && sessionId !== activeSessionId ? null : messages.current,
                currentByMessage:
                  sessionId && sessionId !== activeSessionId ? {} : messages.currentByMessage,
                running: messages.running,
                permission: messages.permission,
                onPermissionRespond: handlePermission,
                onPermissionExpire: storeExpirePermission,
                scrollRef,
                progressByToolId,
                voice,
              }}
              pendingFeedback={
                !isSymposium ? (
                  <ChatStatusMessage
                    status={sendStatus}
                    error={launchDraftError ?? sendError}
                    busy
                  />
                ) : undefined
              }
              ordinaryComposer={
                <div
                  className={`conversation-composer${!activeSessionId ? ' conversation-composer--new' : ''}`}
                >
                  <RepositoryChatDraftNotice handoff={repositoryHandoff} />
                  {missingDraftReason && <div role="alert">{missingDraftReason}</div>}
                  {repositoryAccountReason && <div role="alert">{repositoryAccountReason}</div>}
                  {newChatDraft.settingsError && (
                    <div role="alert">Draft settings could not be saved on this device.</div>
                  )}
                  {launch && !repositoryHandoff.present && (
                    <div role="status" className="chat-account-bar">
                      <p>
                        Which account and model should handle this task? Check Agent settings, then
                        send.
                      </p>
                      <details className="chat-launch-prompt">
                        <summary>Review launch prompt</summary>
                        <p>{launch.prompt}</p>
                      </details>
                      <button
                        disabled={
                          launchSending ||
                          !!briefingLaunchReason ||
                          (briefingOwnedDraft &&
                            (!explicitNew || !!localRuntime.reason || !!defaultWorkspaceReason)) ||
                          (!activeSessionId &&
                            (!accountSelection || messages.running || repositorySelection?.blocked))
                        }
                        onClick={() => handleSend(launch.prompt, undefined, undefined, true)}
                      >
                        {activeSessionId ? 'Review launch in new chat' : 'Send launch prompt'}
                      </button>
                      <button onClick={dismissLaunch}>Dismiss launch</button>
                    </div>
                  )}

                  {activeSessionId && !isSymposium && (
                    <LegacyNativeContinuation
                      sourceSessionId={activeSessionId}
                      binding={localRuntime.binding}
                      model={localRuntime.intent.account?.model ?? accountSelection?.model ?? ''}
                      thinking={localRuntime.intent.account?.reasoningEffort ?? null}
                      mode={localRuntime.mode ?? mode}
                      beforeOpenNative={() => repositoryDraftControl.current?.flush?.() === true}
                      onStop={handleStop}
                    />
                  )}
                  <ChatStatusMessage
                    error={turnSteering.error}
                    status={turnSteering.busy ? 'Sending correction…' : undefined}
                    busy={turnSteering.busy}
                    action={
                      turnSteering.retry
                        ? {
                            label: 'Retry correction',
                            onClick: turnSteering.retry,
                            disabled: turnSteering.busy || !connected,
                          }
                        : undefined
                    }
                  />
                  <ToolLibraryStatus
                    sessionId={conversationScopeBlocked ? null : activeSessionId}
                    initial={localRuntime.toolLibrary}
                  />
                  <StartupContextStatus
                    sessionId={conversationScopeBlocked ? null : activeSessionId}
                    initial={localRuntime.startupContext}
                  />
                  <CodexQueueStatus
                    sessionId={conversationScopeBlocked ? null : activeSessionId}
                    deliveryStatus={
                      (retainedLocalCommand && !ownsLocalCommand) ||
                      (localCommand && localCommand.state !== 'consumed')
                        ? null
                        : sendStatus
                    }
                    deliveryError={sendError}
                    deliveryBusy={
                      localCommand ? localCommandInFlight(localCommand.state) : messages.running
                    }
                  />
                  {invalidRoleSetup && (
                    <p role="alert">
                      This work conversation setup is unavailable. Return to the work item and
                      choose a supported role.
                    </p>
                  )}
                  {roleIntent && roleDraftError && <p role="alert">{roleDraftError}</p>}
                  {roleIntent && (
                    <TelosRoleSetup
                      intent={roleIntent}
                      runtime={localRuntime}
                      repositoryWorkspaceId={repositorySelection?.repositoryWorkspaceId}
                      mode={mode}
                      draftId={newChatDraft.draft.id}
                      onLocked={setRoleSetupLocked}
                      onExistingChange={setRoleExistingChat}
                      beforeConfirm={flushRoleDraft}
                      onBound={(id, adopted) => {
                        if (!flushRoleDraft()) return;
                        // An adopted chat keeps its own drafts and settings.
                        if (adopted || getSessionChatDraft(id)) {
                          newChatDraft.releaseUrlOwnership();
                          navigate(`/chat/${encodeURIComponent(id)}`);
                          return;
                        }
                        const result = bindChatDraftToSession(newChatDraft.draft.id, id);
                        if (result === 'failed') {
                          setRoleDraftError(
                            'Could not preserve this draft. Keep this chat open and retry.',
                          );
                          return;
                        }
                        setRoleDraftError(null);
                        newChatDraft.releaseUrlOwnership();
                        navigate(`/chat/${encodeURIComponent(id)}`);
                      }}
                    />
                  )}
                  <div
                    className="conversation-composer-slot"
                    hidden={!!roleIntent && roleExistingChat}
                  >
                    {newChatDraft.defaultsHydrating ? (
                      <ChatStatusMessage status="Loading saved agent configuration…" busy />
                    ) : (
                      <ChatInput
                        composerCapabilities={chatComposerCapabilities({
                          ordinary: explicitNew || localBound,
                          location:
                            localRuntime.binding?.execution.location ??
                            localRuntime.intent.execution.location,
                          sessionId: activeSessionId,
                          draftId: newChatDraft.draft.id,
                          blocked: controlsBlocked || repositoryHandoff.present || isSymposium,
                        })}
                        imageInput={modelImageInput}
                        waitingPrompts={waitingPrompts}
                        steeringTargetCommandId={steerTarget}
                        replyTarget={
                          replySelection?.session === activeSessionId
                            ? replySelection?.message
                            : undefined
                        }
                        onClearReply={() =>
                          setReplySelection((current) =>
                            current?.session === activeSessionId ? null : current,
                          )
                        }
                        collaboration={
                          activeSessionId && !controlsBlocked && !localBound && ordinaryControls ? (
                            <OrdinaryCollaborationEntry sessionId={activeSessionId} compact />
                          ) : undefined
                        }
                        compactions={compactionHistory.records}
                        compactionError={compactionHistory.error}
                        compactionTruncated={compactionHistory.truncated}
                        sendLabel={
                          !activeSessionId && ordinaryControls ? 'Start session' : undefined
                        }
                        boundedFirstCommand={localFirstCommand || controlsBlocked}
                        guardedConversation={localRuntime.commandAvailable}
                        cwd={localRuntime.cwd}
                        skillWorkspaceId={
                          activeSessionId ? undefined : repositorySelection?.repositoryWorkspaceId
                        }
                        validateSend={
                          localRuntime.ordinaryWorkspaceId && localRuntime.commandAvailable
                            ? (text, images) => prepareOrdinaryCommand(text, images).reason
                            : localRuntime.continuation &&
                                activeSessionId &&
                                localRuntime.repositoryWorkspaceId
                              ? (text, images) =>
                                  prepareLocalContinuationCommand(
                                    localRuntime.intent,
                                    localRuntime.inventory,
                                    {
                                      sessionId: activeSessionId,
                                      clientMsgId: createBrowserId(),
                                      repositoryWorkspaceId: localRuntime.repositoryWorkspaceId!,
                                      mode: localRuntime.mode ?? 'agent',
                                      retainedAgentProfile: localRuntime.agentProfile,
                                      retainedAgentContext: localRuntime.agentContext,
                                      nativeConstraint: localRuntime.nativeConstraint,
                                      text,
                                      images: images?.map(({ data, mediaType }) => ({
                                        data,
                                        mediaType,
                                      })),
                                    },
                                  ).reason
                              : localFirstCommand &&
                                  (repositorySelection?.repositoryWorkspaceId ||
                                    defaultWorkspaceAvailable)
                                ? (text, images) =>
                                    prepareLocalFirstCommand(
                                      localRuntime.intent,
                                      localRuntime.inventory,
                                      {
                                        clientMsgId: createBrowserId(),
                                        repositoryWorkspaceId:
                                          repositorySelection?.repositoryWorkspaceId,
                                        mode,
                                        text,
                                        sourceSnapshots:
                                          newChatDraft.draft.settings.sourceSnapshots,
                                        images: images?.map(({ data, mediaType }) => ({
                                          data,
                                          mediaType,
                                        })),
                                      },
                                    ).reason
                                : undefined
                        }
                        savedChatDraft={launch || savedLaunch ? undefined : savedChatDraft}
                        externalContextBlocks={explicitNew ? currentDefaultContext : undefined}
                        onExternalContextBlockToggle={
                          explicitNew ? newChatDraft.removeContextBlock : undefined
                        }
                        acceptedComposerDraft={
                          localCommand?.state === 'consumed' &&
                          localCommand.sessionId === activeSessionId
                            ? localCommand.composerDraft
                            : undefined
                        }
                        composerGeneration={chatDraftRevision}
                        key={
                          repositoryHandoff.present
                            ? `${repositoryHandoff.scope}:${repositoryHandoff.preparation ? 'loaded' : 'loading'}`
                            : undefined
                        }
                        sendDisabledAction={
                          localCommand &&
                          !localCommandInFlight(localCommand.state) &&
                          localCommand.state !== 'consumed'
                            ? deliveryRecovery.action
                            : undefined
                        }
                        sendDisabledReason={
                          (invalidRoleSetup
                            ? 'This work conversation setup is unavailable. Return to the work item and choose a supported role.'
                            : roleIntent
                              ? 'Open the bound work chat before sending a message.'
                              : undefined) ??
                          defaultsReason ??
                          extraToolsReason ??
                          defaultContextReason ??
                          builderSourceReason ??
                          briefingLaunchReason ??
                          localRuntime.reason ??
                          defaultWorkspaceReason ??
                          (controlsBlocked ? 'Loading conversation settings…' : undefined) ??
                          (localRuntime.commandAvailable &&
                          localCommand &&
                          localCommand.state !== 'consumed'
                            ? localCommandStatusMessage(localCommand.state)
                            : undefined) ??
                          (explicitNew && localCommand && localCommand.state !== 'consumed'
                            ? localCommandStatusMessage(localCommand.state)
                            : undefined) ??
                          (localFirstCommand && (!localTransportAvailable || !connected)
                            ? 'Execution connection is unavailable. Reconnect before sending.'
                            : undefined) ??
                          (explicitNew &&
                          !defaultWorkspaceAvailable &&
                          !repositorySelection?.repositoryWorkspaceId
                            ? 'Prepare a repository before sending the command.'
                            : undefined) ??
                          (launchDeliveryPending
                            ? 'Waiting for this launch’s delivery confirmation. Its draft is retained.'
                            : undefined) ??
                          (launchAccountError || undefined) ??
                          missingDraftReason ??
                          repositoryAccountReason ??
                          (launch?.briefing
                            ? 'Send the reviewed briefing prompt first, then ask a follow-up.'
                            : undefined) ??
                          repositoryHandoffReason ??
                          (!activeSessionId && !explicitNew ? agentProfileBlocked : undefined) ??
                          (!activeSessionId && repositorySelection?.blocked
                            ? 'Prepare or remove the repository before sending.'
                            : !activeSessionId && !accountSelection
                              ? 'Select an account before sending.'
                              : undefined)
                        }
                        onSend={(
                          text,
                          images,
                          context,
                          onDelivery,
                          onSessionAssigned,
                          composerDraft,
                          replyTo,
                          queuedCommandId,
                        ) =>
                          handleSend(
                            text,
                            images,
                            context,
                            false,
                            onDelivery,
                            onSessionAssigned,
                            composerDraft,
                            replyTo,
                            queuedCommandId,
                          )
                        }
                        onStop={handleStop}
                        onInterrupt={localBound && !supportsSteering ? undefined : handleInterrupt}
                        interruptLabel={supportsSteering ? 'Steer current turn' : undefined}
                        interruptDisabledReason={
                          supportsSteering
                            ? !steerTarget
                              ? 'Waiting for the active turn to be confirmed.'
                              : undefined
                            : localBound
                              ? 'Steering is unavailable for this engine and runtime. Your prompt remains queued.'
                              : undefined
                        }
                        running={repositoryHandoff.present ? false : messages.running}
                        awaitingApproval={
                          !explicitNew && !repositoryHandoff.present && !!messages.permission
                        }
                        draftControl={repositoryDraftControl}
                        draftStorageKey={
                          repositoryHandoff.present
                            ? repositoryPromptDraftKey(repositoryHandoff.id ?? '')
                            : launch?.draftId
                              ? chatDraftTextKey(launch.draftId)
                              : newChatDraft.missing
                                ? chatDraftStorageKey(newChatDraft.draft.id)
                                : undefined
                        }
                        initialText={
                          repositoryHandoff.present
                            ? repositoryHandoff.preparation?.prompt
                            : searchParams.get('prompt') || undefined
                        }
                        voice={voice}
                        branch={messages.branch || undefined}
                        isolation={isolation}
                        onIsolationChange={
                          !activeSessionId && !explicitNew ? setIsolation : undefined
                        }
                        isWorktree={messages.isWorktree}
                        wtId={messages.wtId || undefined}
                        sessionId={
                          repositoryHandoff.present ? undefined : (commandSessionId ?? undefined)
                        }
                        tokenState={tokens}
                        messages={
                          sessionId && sessionId !== activeSessionId ? [] : messages.messages
                        }
                        current={
                          sessionId && sessionId !== activeSessionId ? null : messages.current
                        }
                        bootContext={bootContext}
                        sessionContext={sessionContext}
                      />
                    )}
                  </div>
                </div>
              }
            />
          </TelosChatRouteLayout>
        </div>
      }
      right={
        chatSeat && !isSymposium ? <SeatLedgersPanelHost summary={chatSeat} /> : <CommandCenter />
      }
      rightOpenRequest={chatSeat ? seatLedgerParam.ledger : null}
      statusBar={
        <StatusBar
          connected={connected}
          sessionId={activeSessionId ?? undefined}
          branch={messages.branch || undefined}
          isWorktree={messages.isWorktree}
          wtId={messages.wtId || undefined}
        />
      }
    />
  );
}
