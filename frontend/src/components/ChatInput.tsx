import { apiFetch } from '../lib/api-fetch';
import { ReplyQuote } from './ReplyQuote';
import type { QueuedMessage } from '../hooks/useQueuedMessages';
import { QueuedDraftTray } from './QueuedDraftTray';
import type { MessageReplyContext } from '@mitzo/protocol';
import { chatStorage, CHAT_STORAGE_CHANGED } from '../lib/large-chat-storage';
import {
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_IMAGE_BYTES,
  chatAttachmentBytes,
  base64DecodedBytes,
} from '@mitzo/protocol';
import { ChatStatusMessage, type ChatStatusAction } from './ChatStatusMessage';
import { DiskFloorNotice } from './DiskFloorNotice';
import { MotionPresence } from './MotionPresence';
import { ComposerResponders, type ComposerResponderSelection } from './ComposerResponders';
import { SharedConversationComposerContext } from '../lib/shared-conversation-composer';
import { ChatInputMountContext } from '../lib/chat-input-mount';
import { ChatInputStatusBridge } from './ChatInputHost';
import { ActiveContext } from '../lib/composer-status-context';
import {
  useState,
  useContext,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useImperativeHandle,
  type RefObject,
  type ReactNode,
  type KeyboardEvent,
  type ChangeEvent,
  type SetStateAction,
} from 'react';
import type { BootContextMeta, SendMessageOptions } from '@mitzo/client';
import type { FinishedMessage, ImageAttachment, StreamingMessage } from '../types/chat';
import { resizeImage } from '../lib/resizeImage';
import { extractImageFiles } from '../lib/paste-images';
import { MAX_IMAGE_ATTACHMENTS } from '../lib/constants';
import { SlashPicker } from './SlashPicker';
import { SessionResourcesDialog } from './SessionResourcesDialog';
import { ImageAttachmentEditor } from './ImageAttachmentEditor';
import type { ChatComposerCapabilities } from '../lib/chat-composer-capabilities';
import { SessionTimersDialog } from './SessionTimersDialog';
import { Link, useInRouterContext } from 'react-router-dom';
import { UiIcon } from './UiIcon';
import { ComposerStatusProvider, ComposerStatusRail } from './ComposerStatus';
import { useComposerStatusSink } from '../lib/composer-status-context';
import { MicButton } from './MicButton';
import { impactMedium } from '../lib/haptics';
import { TokenBar } from './TokenBar';
import { ConversationContextUsage } from './ConversationContextUsage';
import { insertComposerCommand } from '../lib/composer-command';
import type { UseVoiceReturn } from '../hooks/useVoice';
import type { TokensState as TokenState } from '@mitzo/client';
import { useDraft, type DraftSessionAssignment } from '../hooks/useDraft';
import { useQueuedMessages } from '../hooks/useQueuedMessages';
import { useEnterSteers } from '../hooks/useEnterSteers';
import {
  type ChatDraft,
  chatDraftStorageKey,
  getChatDraft,
  saveChatDraft,
} from '../lib/chat-drafts';
import './SymposiumComposer.css';

function attachmentPrompt(text: string, images: ImageAttachment[]): string {
  const pages = images.flatMap((image, index) =>
    image.name ? [`Attachment ${index + 1}: ${image.name.replace(/[\r\n]/g, ' ')}`] : [],
  );
  const prompt =
    text || (pages.length ? 'Please read the attached PDF.' : 'What do you see in this image?');
  return pages.length
    ? `${prompt}\n\nPDF pages are attached as images in this order:\n${pages.join('\n')}`
    : prompt;
}

export interface ChatInputDraftControl {
  storageKey: string | undefined;
  clear: () => void;
  /** Read the current edited text without waiting for debounced persistence. */
  readText?: () => string;
  flush?: () => boolean;
}

interface Props {
  composerCapabilities?: ChatComposerCapabilities;
  steeringTargetCommandId?: string;
  replyTarget?: MessageReplyContext;
  replyAuthor?: string;
  onClearReply?: () => void;
  responders?: ComposerResponderSelection;
  /** This route can resolve its supplied refusal by changing recipients. */
  recipientRecovery?: boolean;
  /** A retained delivery route may support text and voice but no attachments. */
  textOnly?: boolean;
  settings?: ReactNode;
  sendLabel?: string;
  interruptLabel?: string;
  interruptDisabledReason?: string;
  onSend: (
    text: string,
    images?: ImageAttachment[],
    contextBlocks?: string[],
    onDelivery?: SendMessageOptions['onDelivery'],
    onSessionAssigned?: SendMessageOptions['onSessionAssigned'],
    composerDraft?: SendMessageOptions['composerDraft'],
    replyTo?: MessageReplyContext,
    queuedCommandId?: string,
  ) => boolean;
  /** Shared queue admission owns the same exact draft receipt as Send. */
  onQueue?: Props['onSend'];
  onStop: () => void;
  /** Ordinary source operation, separate from a retained shared send's Stop. */
  sourceStop?: () => void;
  sharedControl?: { label: string; sourceSelected: boolean; sourceHandled: boolean };
  targetedSteering?: boolean;
  onInterrupt?: (
    text: string,
    images?: ImageAttachment[],
    contextBlocks?: string[],
    onDelivery?: SendMessageOptions['onDelivery'],
    replyTo?: MessageReplyContext,
    queuedCommandId?: string,
    retainedSteeringTarget?: string,
    onDefinitiveRefusal?: () => void,
  ) => void;
  running: boolean;
  awaitingApproval?: boolean;
  initialText?: string;
  /** Prompt storage ownership independent of the provider session identity. */
  draftStorageKey?: string;
  savedChatDraft?: ChatDraft;
  /** Supplied only after the exact command's authenticated consumed receipt. */
  acceptedComposerDraft?: SendMessageOptions['composerDraft'];
  draftControl?: RefObject<ChatInputDraftControl | null>;
  sendDisabledReason?: string;
  sendDisabledAction?: ChatStatusAction;
  boundedFirstCommand?: boolean;
  /** Admit queued commands immediately with frozen settings through the owning runtime. */
  guardedConversation?: boolean;
  /** Validate the actual edited payload against the selected route before sending. */
  validateSend?: (text: string, images?: ImageAttachment[]) => string | undefined;
  cwd?: string;
  skillWorkspaceId?: string;
  voice?: UseVoiceReturn;
  branch?: string;
  isWorktree?: boolean;
  isolation?: boolean;
  onIsolationChange?: (enabled: boolean) => void;
  wtId?: string;
  sessionId?: string;
  /** Advances for a genuine New/reset, independently of authenticated assignment. */
  composerGeneration?: number;
  /** When provided, uses these context blocks instead of internal state. Hides @ picker. */
  externalContextBlocks?: string[];
  onExternalContextBlockToggle?: (name: string) => void;
  tokenState?: TokenState;
  /** Display label for this wheel's existing source usage, independent of reply recipients. */
  tokenOwnerName?: string;
  tokenParticipants?: { id: string; name: string; unavailable?: boolean }[];
  collaboration?: ReactNode;
  compactions?: import('@mitzo/protocol').ContextCompaction[];
  compactionError?: string;
  compactionTruncated?: boolean;
  messages?: FinishedMessage[];
  current?: StreamingMessage | null;
  bootContext?: BootContextMeta | null;
  sessionContext?: string | null;
}

const EMPTY_MESSAGES: FinishedMessage[] = [];

export function ChatInput(props: Props) {
  const sink = useComposerStatusSink();
  const statusActive = useContext(ActiveContext);
  const host = useContext(ChatInputMountContext);
  const slot = useRef<HTMLDivElement>(null);
  const shared = useContext(SharedConversationComposerContext);
  const content = <ChatInputOwner {...props} />;
  const mounted = host && host.sessionId === props.sessionId ? host : null;
  const latestContent = useRef({ content, shared });
  latestContent.current = { content, shared };
  useLayoutEffect(() => {
    if (mounted && slot.current)
      return mounted.attach(
        slot.current,
        latestContent.current.content,
        latestContent.current.shared,
      );
    // Updates publish separately; changing handlers must not detach the DOM.
  }, [mounted]);
  useLayoutEffect(() => {
    if (mounted && slot.current) {
      mounted.update(slot.current, content, shared);
      mounted.updateStatus(slot.current, sink, statusActive);
    }
  });
  return mounted ? (
    <div className="chat-input-mount" ref={slot}>
      <ChatInputStatusBridge target={slot} host={mounted} />
    </div>
  ) : (
    content
  );
}

function ChatInputOwner(props: Props) {
  const sink = useComposerStatusSink();
  const shared = useContext(SharedConversationComposerContext);
  const routed =
    shared && shared.sourceConversationId === props.sessionId
      ? {
          ...props,
          ...shared.props,
          // These are independent operation owners. A retained shared request
          // (for example Reviewer's uncertain send) cannot hide source control.
          // Routing that only gates sending (setup checks, retained history)
          // keeps the ordinary Stop, so a second source Stop would duplicate it.
          sourceStop:
            !shared.props.sharedControl &&
            props.running &&
            shared.props.onStop &&
            shared.props.onStop !== props.onStop
              ? props.onStop
              : undefined,
          ...(shared.props.sharedControl
            ? {
                running:
                  shared.props.running ||
                  (shared.props.sharedControl.sourceSelected && props.running),
                onStop: () => {
                  shared.props.onStop?.();
                  if (
                    shared.props.sharedControl?.sourceSelected &&
                    !shared.props.sharedControl.sourceHandled &&
                    props.running
                  )
                    props.onStop();
                },
              }
            : {}),
        }
      : props;
  return sink ? (
    <ChatInputContent {...routed} />
  ) : (
    <ComposerStatusProvider>
      <ChatInputContent {...routed} />
    </ComposerStatusProvider>
  );
}

function ChatInputContent({
  recipientRecovery = false,
  steeringTargetCommandId,
  replyTarget,
  replyAuthor,
  onClearReply,
  responders,
  textOnly = false,
  settings,
  sendLabel = 'Send message',
  interruptLabel = 'Interrupt and send now',
  interruptDisabledReason,
  onSend,
  onQueue,
  onStop,
  sourceStop,
  sharedControl,
  targetedSteering = false,
  onInterrupt,
  running,
  awaitingApproval,
  initialText,
  draftStorageKey: suppliedDraftStorageKey,
  savedChatDraft,
  acceptedComposerDraft,
  draftControl,
  sendDisabledReason: suppliedSendDisabledReason,
  sendDisabledAction,
  boundedFirstCommand = false,
  guardedConversation = false,
  composerCapabilities,
  validateSend,
  cwd,
  skillWorkspaceId,
  voice,
  branch,
  isWorktree,
  wtId,
  isolation,
  onIsolationChange,
  sessionId,
  composerGeneration = 0,
  externalContextBlocks,
  onExternalContextBlockToggle,
  tokenState,
  tokenOwnerName,
  tokenParticipants,
  collaboration,
  compactions,
  compactionError,
  compactionTruncated,
  messages = EMPTY_MESSAGES,
  current,
  bootContext,
  sessionContext,
}: Props) {
  const commandMode =
    composerCapabilities?.commands ??
    (boundedFirstCommand || guardedConversation ? 'unavailable' : 'legacy');
  const commandsDisabled = commandMode === 'unavailable' || textOnly;
  const draftStorageKey = savedChatDraft
    ? chatDraftStorageKey(savedChatDraft.id)
    : suppliedDraftStorageKey;
  const sendPending = useRef<{ assignedSessionId?: string } | null>(null);
  const [pendingText, setPendingText] = useState<{
    pending: object;
    scope: number;
    textRevision: number;
    images: ImageAttachment[];
    composerGeneration: number;
  } | null>(null);
  // Acceptance can precede the routed render. Keep its exact assignment until
  // that ownership transfer is applied, independently of the pending receipt.
  const assignedDraft = useRef<{
    assignment: DraftSessionAssignment;
    composerGeneration: number;
  } | null>(null);
  const inputHost = useContext(ChatInputMountContext);
  const proof = assignedDraft.current;
  if (
    proof &&
    (proof.composerGeneration !== composerGeneration ||
      (sessionId !== proof.assignment.fromSessionId && sessionId !== proof.assignment.toSessionId))
  )
    assignedDraft.current = null;
  const assignment =
    draftStorageKey === undefined ? (assignedDraft.current?.assignment ?? null) : null;
  const [text, setText, clearDraft, flushDraft, draftReceipt] = useDraft(
    sessionId,
    initialText ?? savedChatDraft?.text,
    draftStorageKey,
    assignment,
  );

  const [images, setImages] = useState<ImageAttachment[]>(savedChatDraft?.images ?? []);
  const [attachmentImport, setAttachmentImport] = useState<{
    scope: number;
    error?: string;
    busy: boolean;
  } | null>(null);
  const importPending = useRef<{ scope: number } | null>(null);
  const [preview, setPreview] = useState<{
    image: ImageAttachment;
    sessionId: string | undefined;
    composerGeneration: number;
    draftStorageKey: string | undefined;
  } | null>(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const previewScope = useRef({ sessionId, composerGeneration, draftStorageKey });
  previewScope.current = { sessionId, composerGeneration, draftStorageKey };
  const imageKeys = useRef(new WeakMap<ImageAttachment, number>());
  const nextImageKey = useRef(0);
  const previewOpen =
    preview !== null &&
    preview.sessionId === sessionId &&
    preview.composerGeneration === composerGeneration &&
    preview.draftStorageKey === draftStorageKey &&
    images.includes(preview.image);
  if (preview && !previewOpen) setPreview(null);
  const [showSlashPicker, setShowSlashPicker] = useState(false);
  const [contextBlocks, setContextBlocks] = useState<string[]>(savedChatDraft?.contextBlocks ?? []);
  const {
    queue: queuedMessages,
    enqueuePersisted,
    ensureDispatchIds,
    acknowledgeSubmission,
    prepareSubmission,
    releaseSubmission,
    update: updateQueued,
    retryPersistence,
    dequeue,
    restoreRejected,
    removeSubmitted,
    remove: removeQueued,
  } = useQueuedMessages(sessionId, 32, assignment);
  const [enterSteers] = useEnterSteers();
  useEffect(() => ensureDispatchIds(), [sessionId, queuedMessages, ensureDispatchIds]);
  useEffect(() => {
    for (const row of queuedMessages) {
      if (!row.dispatchPending || !row.queueEntryId) continue;
      const message = messages.find(
        (message) => message.role === 'user' && message.messageId === row.queueEntryId,
      );
      if (!message?.commandState) continue;
      if (
        row.dispatchKind === 'steer'
          ? message.commandState === 'steered'
          : ['queued', 'running', 'completed', 'ended', 'cancelled'].includes(message.commandState)
      )
        acknowledgeSubmission(row.queueEntryId);
    }
  }, [queuedMessages, messages, acknowledgeSubmission]);

  useEffect(() => {
    if (
      assignment &&
      sessionId === assignment.toSessionId &&
      assignedDraft.current?.assignment === assignment
    )
      assignedDraft.current = null;
  }, [assignment, sessionId]);
  const useExternal = externalContextBlocks !== undefined;
  const [respondersOpen, setRespondersOpen] = useState(false);
  const activeContextBlocks = useExternal ? externalContextBlocks : contextBlocks;
  const previousSavedId = useRef(savedChatDraft?.id);
  const savedOwnerChanging = previousSavedId.current !== savedChatDraft?.id;
  useLayoutEffect(() => {
    if (!savedOwnerChanging) return;
    previousSavedId.current = savedChatDraft?.id;
    setImages(savedChatDraft?.images ?? []);
    if (!useExternal) setContextBlocks(savedChatDraft?.contextBlocks ?? []);
  }, [savedChatDraft, savedOwnerChanging, useExternal]);
  const {
    capture: captureDraft,
    captureVolatile: captureVolatileDraft,
    recordAcceptance: recordDraftAcceptance,
    consume: consumeDraftReceipt,
    ownsCurrent: ownsCurrentDraft,
    revise: reviseDraft,
  } = draftReceipt;
  const consumedRevision = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const revision = draftReceipt.consumedRevision;
    if (!revision || consumedRevision.current === revision) return;
    consumedRevision.current = revision;
    setImages([]);
    // Clear the consumed owner's shadow even while the parent controls context;
    // assignment may hand this composer back to its internal state next render.
    setContextBlocks([]);
  }, [draftReceipt.consumedRevision]);
  const settingsSignature = JSON.stringify(savedChatDraft?.settings);
  const volatileClearedDraft = useRef<{
    settingsSignature: string;
    externalContextBlocks?: string[];
  } | null>(null);
  const attachmentRevision = useRef({
    images,
    contextBlocks: activeContextBlocks,
    settingsSignature,
    composerGeneration,
  });
  useLayoutEffect(() => {
    const previous = attachmentRevision.current;
    if (
      previous.images !== images ||
      previous.contextBlocks !== activeContextBlocks ||
      previous.settingsSignature !== settingsSignature ||
      // Genuine New may reuse both the storage key and identical text.
      previous.composerGeneration !== composerGeneration
    )
      reviseDraft();
    attachmentRevision.current = {
      images,
      contextBlocks: activeContextBlocks,
      settingsSignature,
      composerGeneration,
    };
  }, [images, activeContextBlocks, settingsSignature, composerGeneration, reviseDraft]);
  useLayoutEffect(() => {
    // This also handles a verified receipt arriving before the composer mounts.
    // Durable revision equality protects edits from earlier mounts and other tabs.
    if (!acceptedComposerDraft || !consumeDraftReceipt(acceptedComposerDraft)) return;
    setImages([]);
    if (!useExternal) setContextBlocks([]);
  }, [acceptedComposerDraft, consumeDraftReceipt, useExternal]);
  useImperativeHandle(
    draftControl,
    () => ({
      storageKey: draftStorageKey,
      clear: clearDraft,
      readText: () => text,
      flush: () => {
        const flushed = flushDraft();
        if (!savedChatDraft) return flushed;
        if (!flushed) {
          try {
            // Empty rich drafts intentionally release their storage record.
            // Reuse only that absent owner's seed, never overwrite an unreadable
            // or failed existing revision. saveChatDraft still fences revocation.
            if (chatStorage.getItem(chatDraftStorageKey(savedChatDraft.id)) !== null) return false;
          } catch {
            return false;
          }
        }
        const current = getChatDraft(savedChatDraft.id) ?? savedChatDraft;
        return saveChatDraft({
          ...current,
          settings: savedChatDraft.settings,
          text,
          images,
          contextBlocks: activeContextBlocks,
        });
      },
    }),
    [draftStorageKey, clearDraft, text, flushDraft, savedChatDraft, images, activeContextBlocks],
  );
  const selectedResponderIds =
    responders?.responders?.kind === 'selected'
      ? responders.responders.sessionIds
      : (responders?.selectedIds ?? []);
  const responderTrigger = useRef<HTMLDivElement>(null);
  const chooseResponders = () =>
    responderTrigger.current?.querySelector<HTMLButtonElement>('button')?.click();
  const needsRecipients =
    !!responders &&
    (!selectedResponderIds.length ||
      selectedResponderIds.some(
        (id) => !responders.members.some((m) => m.id === id && !m.unavailableReason),
      ));
  const retainedPayloadUnsupported =
    textOnly && !!(images.length || activeContextBlocks.length || replyTarget);
  const sendDisabledReason =
    suppliedSendDisabledReason ??
    (respondersOpen ? 'Choose who replies, or close the picker to keep your draft.' : undefined) ??
    (responders?.responders?.kind === 'selected' && !responders.responders.sessionIds.length
      ? 'Use @ to choose who replies before sending.'
      : undefined) ??
    (responders &&
    selectedResponderIds.some(
      (id) => !responders.members.some((m) => m.id === id && !m.unavailableReason),
    )
      ? 'A selected agent is unavailable. Choose who replies before sending.'
      : undefined) ??
    (retainedPayloadUnsupported
      ? 'This shared route supports text and reviewed prompt context. Remove retained attachments, ordinary context and reply quotes before sending.'
      : undefined) ??
    ((boundedFirstCommand || guardedConversation) && activeContextBlocks.length
      ? boundedFirstCommand
        ? 'Remove attached context before sending the Local command.'
        : 'Remove attached context before sending this conversation command.'
      : undefined) ??
    validateSend?.(
      text.trim() || 'What do you see in this image?',
      images.length ? images : undefined,
    );
  const [, updateStorageStatus] = useState(0);
  useEffect(() => {
    const changed = () => updateStorageStatus((version) => version + 1);
    window.addEventListener(CHAT_STORAGE_CHANGED, changed);
    return () => window.removeEventListener(CHAT_STORAGE_CHANGED, changed);
  }, []);
  const [saveResult, setSaveResult] = useState<{
    draft: ChatDraft;
    failed: boolean;
    stored: boolean;
  } | null>(null);
  // Keep the save acknowledgement and composer geometry settled before paint.
  useLayoutEffect(() => {
    if (!savedChatDraft || savedOwnerChanging) return;
    if (
      volatileClearedDraft.current?.settingsSignature === settingsSignature &&
      !text &&
      !images.length &&
      (volatileClearedDraft.current.externalContextBlocks
        ? volatileClearedDraft.current.externalContextBlocks === activeContextBlocks
        : !activeContextBlocks.length)
    )
      return;
    volatileClearedDraft.current = null;
    const current = getChatDraft(savedChatDraft.id) ?? savedChatDraft;
    const draft = {
      ...current,
      settings: savedChatDraft.settings,
      text,
      images,
      contextBlocks: activeContextBlocks,
    };
    const saved = saveChatDraft(draft);
    setSaveResult({ draft, failed: !saved, stored: saved && getChatDraft(draft.id) !== null });
  }, [savedChatDraft, savedOwnerChanging, settingsSignature, text, images, activeContextBlocks]);
  // A prior revision's successful write cannot confirm current edits or a new owner.
  const currentSave =
    savedChatDraft &&
    !savedOwnerChanging &&
    saveResult?.draft.id === savedChatDraft.id &&
    saveResult.draft.settings === savedChatDraft.settings &&
    saveResult.draft.text === text &&
    saveResult.draft.images === images &&
    saveResult.draft.contextBlocks === activeContextBlocks
      ? saveResult
      : null;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const initialApplied = useRef(false);
  const prevRunning = useRef({ running, sessionId, composerGeneration, draftStorageKey });
  if (
    prevRunning.current.sessionId !== sessionId ||
    prevRunning.current.composerGeneration !== composerGeneration ||
    prevRunning.current.draftStorageKey !== draftStorageKey
  ) {
    // A deferred completion authorizes only the queue owned by that draft.
    prevRunning.current = { running, sessionId, composerGeneration, draftStorageKey };
  }
  const sendGuard = useRef(false);
  const interruptPending = useRef<object | null>(null);
  const mounted = useRef(true);
  const voiceOperation = useRef<{ scope: number } | null>(null);
  const latestDraft = useRef({
    text,
    images,
    contextBlocks: activeContextBlocks,
    sessionId,
    composerGeneration,
    draftStorageKey,
    scope: 0,
    revision: 0,
    textRevision: 0,
  });
  const previous = latestDraft.current;
  const generationChanged = previous.composerGeneration !== composerGeneration;
  const scopeChanged =
    previous.sessionId !== sessionId ||
    previous.draftStorageKey !== draftStorageKey ||
    generationChanged;
  if (scopeChanged) {
    interruptPending.current = null;
    if (generationChanged || sendPending.current?.assignedSessionId !== sessionId)
      sendPending.current = null;
    if (generationChanged) sendGuard.current = false;
  }
  latestDraft.current = {
    text,
    images,
    contextBlocks: activeContextBlocks,
    sessionId,
    composerGeneration,
    draftStorageKey,
    scope: previous.scope + (scopeChanged ? 1 : 0),
    textRevision: previous.textRevision + (previous.text !== text || scopeChanged ? 1 : 0),
    revision:
      previous.revision +
      (previous.text !== text ||
      previous.images !== images ||
      previous.contextBlocks !== activeContextBlocks ||
      scopeChanged
        ? 1
        : 0),
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const composerScope = latestDraft.current.scope;
  const replyRef = useRef(replyTarget);
  replyRef.current = replyTarget;
  const [expanded, setExpanded] = useState(false);
  const [timerScope, setTimerScope] = useState<{ sessionId: string; prompt: string } | null>(null);
  const [queueEditorOpen, setQueueEditorOpen] = useState(false);
  const inRouter = useInRouterContext();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [showWorkspaceDetails, setShowWorkspaceDetails] = useState(false);
  const [deliveryRevision, settleDelivery] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const queueOperation = useRef<object | null>(null);
  const [queueError, setQueueError] = useState<{ scope: number; text: string } | null>(null);
  const pauseKey = `mitzo-queue-paused:${sessionId ?? 'new'}`;
  const [pauseState, setPauseState] = useState(() => {
    try {
      return { key: pauseKey, paused: chatStorage.getItem(pauseKey) === 'true' };
    } catch {
      return { key: pauseKey, paused: true };
    }
  });
  let queuePaused = pauseState.paused;
  if (pauseState.key !== pauseKey) {
    try {
      queuePaused = chatStorage.getItem(pauseKey) === 'true';
    } catch {
      queuePaused = true;
    }
    setPauseState({ key: pauseKey, paused: queuePaused });
  }
  useEffect(() => {
    const changed = () => {
      try {
        setPauseState({ key: pauseKey, paused: chatStorage.getItem(pauseKey) === 'true' });
      } catch {
        setPauseState({ key: pauseKey, paused: true });
      }
    };
    window.addEventListener(CHAT_STORAGE_CHANGED, changed);
    window.addEventListener('storage', changed);
    return () => {
      window.removeEventListener(CHAT_STORAGE_CHANGED, changed);
      window.removeEventListener('storage', changed);
    };
  }, [pauseKey]);
  const setQueuePaused = useCallback(
    (paused: boolean) => {
      setPauseState({ key: pauseKey, paused });
      try {
        chatStorage.setItem(pauseKey, String(paused));
      } catch {
        setPauseState({ key: pauseKey, paused: true });
        setQueueError({
          scope: composerScope,
          text: 'Could not save the queue setting. Your queue is paused.',
        });
      }
    },
    [pauseKey, composerScope],
  );

  const pendingAssignment =
    pendingText !== null &&
    pendingText.composerGeneration === composerGeneration &&
    sendPending.current?.assignedSessionId !== undefined &&
    sendPending.current.assignedSessionId === sessionId &&
    composerScope === pendingText.scope + 1;
  // The outbox already owns the visible user message. Retain this exact draft
  // for receipt recovery without leaving its submitted text in the input.
  const hideSubmittedText =
    pendingText !== null &&
    sendPending.current === pendingText.pending &&
    (composerScope === pendingText.scope || pendingAssignment) &&
    latestDraft.current.textRevision === pendingText.textRevision + (pendingAssignment ? 1 : 0);
  const displayedText = hideSubmittedText ? '' : text;
  const submittedImages =
    pendingText &&
    sendPending.current === pendingText.pending &&
    (composerScope === pendingText.scope || pendingAssignment)
      ? pendingText.images
      : [];
  const displayedImages = images.filter((image) => !submittedImages.includes(image));
  const displayedDraft = useRef<{ pending?: object; text: string; images: ImageAttachment[] }>({
    text,
    images: [],
  });
  displayedDraft.current = {
    pending: hideSubmittedText ? pendingText.pending : undefined,
    text,
    images: submittedImages,
  };
  const editText = useCallback(
    (update: SetStateAction<string>) => {
      const pending = displayedDraft.current.pending;
      const submittedText = displayedDraft.current.text;
      const editingSubmitted = pending !== undefined && pending === sendPending.current;
      if (editingSubmitted) {
        const submittedImages = displayedDraft.current.images;
        // The outbox retains this exact payload. A new draft must not inherit
        // its attachments when the user starts typing before the receipt.
        setImages((current) => current.filter((image) => !submittedImages.includes(image)));
        displayedDraft.current.pending = undefined;
        setPendingText(null);
        // Pasting an identical next message is still a new draft revision.
        latestDraft.current = {
          ...latestDraft.current,
          revision: latestDraft.current.revision + 1,
          textRevision: latestDraft.current.textRevision + 1,
        };
      }
      setText((previous) =>
        typeof update === 'function'
          ? update(editingSubmitted && submittedText === previous ? '' : previous)
          : update,
      );
    },
    [setText],
  );
  const importing = attachmentImport?.scope === composerScope && attachmentImport.busy;
  const attachmentError =
    attachmentImport?.scope === composerScope ? attachmentImport.error : undefined;
  const cancelRecording = voice?.cancelRecording;
  useEffect(
    () => () => {
      if (voiceOperation.current?.scope === composerScope) voiceOperation.current = null;
      // This also invalidates pending microphone permission and aborts STT.
      cancelRecording?.();
    },
    [composerScope, cancelRecording],
  );

  const autoResize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height =
      Math.min(Math.max(el.scrollHeight, expanded ? 240 : 0), expanded ? 480 : 160) + 'px';
  }, [expanded]);

  useEffect(() => {
    // Returning routes may mount after a user has focused a file control.
    if (
      !window.matchMedia?.('(max-width: 767px), (pointer: coarse)').matches &&
      document.activeElement === document.body
    )
      textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    if (initialText && !initialApplied.current) {
      initialApplied.current = true;
      requestAnimationFrame(() => {
        autoResize();
        if (!window.matchMedia?.('(max-width: 767px), (pointer: coarse)').matches)
          textareaRef.current?.focus();
      });
    }
  }, [initialText, autoResize]);

  // A passive resize can paint the new text at the previous draft’s height.
  useLayoutEffect(() => {
    autoResize();
  }, [displayedText, autoResize]);

  const sendOrdinary = useCallback(
    async (
      payload: QueuedMessage,
      queued = false,
      recovering = false,
      dispatch = onSend,
    ): Promise<boolean> => {
      if (queued && (boundedFirstCommand || sendDisabledReason)) return false;
      const submitted = latestDraft.current;
      const submittedSavedDraft = savedChatDraft ? getChatDraft(savedChatDraft.id) : null;
      const composerDraft = queued ? undefined : captureDraft();
      const consumeVolatile = !queued && !composerDraft ? captureVolatileDraft() : undefined;
      const pending: { assignedSessionId?: string } = {};
      sendPending.current = pending;
      if (!queued)
        setPendingText({
          pending,
          scope: submitted.scope,
          textRevision: submitted.textRevision,
          images: payload.images,
          composerGeneration: submitted.composerGeneration,
        });
      // Keep dequeued input under the existing explicit-retry fence until a
      // definitive receipt. A missing receipt must never resume automatic drain.
      const retained = queued
        ? await prepareSubmission({ ...payload, dispatchKind: 'send' })
        : undefined;
      if (
        queued &&
        (!retained || !mounted.current || latestDraft.current.scope !== submitted.scope)
      ) {
        if (retained && !recovering) releaseSubmission(retained, payload);
        if (sendPending.current === pending) sendPending.current = null;
        if (mounted.current && latestDraft.current.scope === submitted.scope) {
          setQueuePaused(true);
          setQueueError({
            scope: submitted.scope,
            text: 'Could not retain this queued dispatch. Your prompt is kept; review it before sending.',
          });
          settleDelivery((n) => n + 1);
        }
        return false;
      }
      let settled = false;
      const onDelivery: NonNullable<SendMessageOptions['onDelivery']> = (status) => {
        if (settled) return;
        if (displayedDraft.current.pending === pending) displayedDraft.current.pending = undefined;
        if (mounted.current)
          setPendingText((current) => (current?.pending === pending ? null : current));
        if (status === 'uncertain') return;
        settled = true;
        if (sendPending.current === pending) sendPending.current = null;
        if (mounted.current) settleDelivery((n) => n + 1);
        if (queued) {
          if (status === 'accepted' && retained) removeSubmitted(retained);
          else if (retained) {
            if (!recovering) releaseSubmission(retained, payload);
            else if (mounted.current && latestDraft.current.scope === submitted.scope)
              setQueueError({
                scope: submitted.scope,
                text: 'Delivery is still unconfirmed. Check the existing dispatch notice or retry this same message.',
              });
            if (mounted.current && latestDraft.current.scope === submitted.scope)
              setQueuePaused(true);
          }
          return;
        }
        const latest = latestDraft.current;
        const assigned =
          latest.composerGeneration === submitted.composerGeneration &&
          pending.assignedSessionId !== undefined &&
          pending.assignedSessionId === latest.sessionId &&
          latest.scope === submitted.scope + 1;
        const ownsDraft = latest.scope === submitted.scope || assigned;
        const draftEdited = latest.revision !== submitted.revision + (assigned ? 1 : 0);
        const textEdited = latest.textRevision !== submitted.textRevision + (assigned ? 1 : 0);
        if (status === 'accepted') {
          if (mounted.current && ownsDraft && replyRef.current === payload.replyTo)
            onClearReply?.();
          // The original callback remains attached to the exact command even
          // after navigation. A replacement consumes only its matching token.
          if (composerDraft && (!mounted.current || !ownsDraft)) {
            recordDraftAcceptance(composerDraft);
            return;
          }
          if (!mounted.current || !ownsDraft) return;
          if (!composerDraft) {
            if (!draftEdited && consumeVolatile?.()) {
              volatileClearedDraft.current = {
                settingsSignature,
                externalContextBlocks: useExternal ? activeContextBlocks : undefined,
              };
              setImages([]);
              setContextBlocks([]);
            }
            return;
          }
          if (!draftEdited) {
            // Warm callbacks use the same durable revision fence as cold
            // recovery. Another editor may have changed this storage owner
            // without changing any of this mount's in-memory draft refs.
            consumeDraftReceipt(composerDraft);
            return;
          }
          if (!mounted.current || textEdited || !ownsCurrentDraft(composerDraft)) return;
          if (submittedSavedDraft) {
            const persisted = getChatDraft(submittedSavedDraft.id);
            if (
              !persisted ||
              JSON.stringify({
                text: persisted.text,
                images: persisted.images.map(({ data, mediaType, preview, name }) => [
                  data,
                  mediaType,
                  preview,
                  name,
                ]),
                contextBlocks: persisted.contextBlocks,
                settings: persisted.settings,
              }) !==
                JSON.stringify({
                  text: latest.text,
                  images: latest.images.map(({ data, mediaType, preview, name }) => [
                    data,
                    mediaType,
                    preview,
                    name,
                  ]),
                  contextBlocks: latest.contextBlocks,
                  settings: submittedSavedDraft.settings,
                })
            )
              return;
          }
          // Only this mount's attachment/context edits remain. Consume the
          // accepted text while retaining that independently edited rich draft.
          setText('');
          return;
        }
        if (mounted.current && ownsDraft && draftEdited) restoreRejected(payload);
      };
      const sent = dispatch(
        attachmentPrompt(payload.text, payload.images),
        payload.images.length ? payload.images : undefined,
        payload.contextBlocks.length ? payload.contextBlocks : undefined,
        onDelivery,
        (assignedSessionId) => {
          if (
            mounted.current &&
            sendPending.current === pending &&
            latestDraft.current.scope === submitted.scope
          ) {
            pending.assignedSessionId = assignedSessionId;
            inputHost?.recordAssignment(
              submitted.sessionId,
              assignedSessionId,
              () => mounted.current && latestDraft.current.scope === submitted.scope,
            );
            if (draftStorageKey === undefined)
              assignedDraft.current = {
                composerGeneration: submitted.composerGeneration,
                assignment: {
                  fromSessionId: submitted.sessionId,
                  toSessionId: assignedSessionId,
                },
              };
          }
        },
        composerDraft,
        ...((queued
          ? [payload.replyTo, payload.queueEntryId ?? retained?.queueEntryId]
          : payload.replyTo
            ? [payload.replyTo]
            : []) as [MessageReplyContext?, string?]),
      );
      if (!sent) onDelivery('failed');
      return sent;
    },
    [
      inputHost,
      onSend,
      onClearReply,
      restoreRejected,
      prepareSubmission,
      releaseSubmission,
      setQueuePaused,
      removeSubmitted,
      setText,
      draftStorageKey,
      savedChatDraft,
      captureDraft,
      captureVolatileDraft,
      recordDraftAcceptance,
      consumeDraftReceipt,
      ownsCurrentDraft,
      settingsSignature,
      useExternal,
      activeContextBlocks,
      boundedFirstCommand,
      sendDisabledReason,
    ],
  );

  // Guarded conversations hand each queued prompt to the server's durable FIFO
  // straight away, even mid-turn. The server then runs it when the current turn
  // ends, ahead of timer and peer prompts, whether or not this page is still
  // open (a backgrounded phone or a reload onto an idle chat no longer strands
  // it). Other conversations still send on this page's turn-end edge.
  const serverQueue = !!guardedConversation && !sharedControl;
  useEffect(() => {
    if (
      (serverQueue || (prevRunning.current.running && !running)) &&
      !sendPending.current &&
      !interruptPending.current &&
      !previewOpen &&
      !boundedFirstCommand &&
      !queuePaused &&
      !queueBusy &&
      !queueEditorOpen &&
      !sendDisabledReason &&
      queuedMessages.length > 0
    ) {
      const q = dequeue();
      if (q) {
        prevRunning.current.running = false;
        void sendOrdinary(q, true);
      }
    }
    // Keep completion pending through temporary send blockers as well as modal
    // editing. Clearing a blocker does not produce another running-to-idle edge.
    if (
      (!previewOpen &&
        !queueEditorOpen &&
        !queueBusy &&
        !sendDisabledReason &&
        !sendPending.current &&
        !interruptPending.current) ||
      running
    )
      prevRunning.current.running = running;
  }, [
    running,
    serverQueue,
    queuedMessages,
    sendOrdinary,
    dequeue,
    previewOpen,
    boundedFirstCommand,
    deliveryRevision,
    queuePaused,
    queueBusy,
    queueEditorOpen,
    sendDisabledReason,
  ]);

  // Show/hide slash picker based on input
  // TODO: Verify picker reopens correctly on backspace after space (e.g. "/simplify " → "/simplify")
  useEffect(() => {
    if (commandsDisabled) {
      setShowSlashPicker(false);
      return;
    }
    const trimmed = displayedText.trimStart();
    if (trimmed.startsWith('/') && !/\s/.test(trimmed)) {
      setShowSlashPicker(true);
    } else {
      setShowSlashPicker(false);
    }
  }, [displayedText, commandsDisabled]);

  function handleSlashSelect(name: string) {
    editText((draft) => insertComposerCommand(draft, name));
    setShowSlashPicker(false);
    textareaRef.current?.focus();
  }

  async function submitDraft(dispatch = onSend) {
    if (importPending.current?.scope === composerScope) return;
    if (
      previewOpen ||
      queueOperation.current ||
      sendGuard.current ||
      sendPending.current ||
      interruptPending.current ||
      sendDisabledReason
    )
      return;
    const trimmed = text.trim();
    if (!trimmed && images.length === 0) return;
    sendGuard.current = true;
    try {
      if (draftStorageKey !== undefined) flushDraft();
      const sent = await sendOrdinary(
        {
          text:
            trimmed ||
            (images.some((image) => image.name)
              ? 'Please read the attached PDF.'
              : 'What do you see in this image?'),
          images: [...images],
          contextBlocks: [...activeContextBlocks],
          replyTo: replyTarget,
        },
        false,
        false,
        dispatch,
      );
      if (sent) {
        impactMedium();
        autoResize();
        textareaRef.current?.focus();
      }
    } finally {
      sendGuard.current = false;
    }
  }

  function handleSend() {
    return submitDraft();
  }

  function handleSharedQueue() {
    if (onQueue) return submitDraft(onQueue);
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (respondersOpen && ['ArrowDown', 'Enter', 'Escape'].includes(e.key) && !e.shiftKey) {
      e.preventDefault();
      const panel = textareaRef.current
        ?.closest('.chat-input')
        ?.querySelector<HTMLElement>('.composer-responder-picker');
      if (e.key === 'Escape') panel?.querySelector<HTMLButtonElement>('button:last-child')?.click();
      else {
        const choice = panel?.querySelector<HTMLInputElement | HTMLButtonElement>(
          '[data-responder-choice]:not(:disabled)',
        );
        if (e.key === 'Enter') choice?.click();
        else choice?.focus();
      }
      return;
    }
    if (previewOpen) {
      if (e.key === 'Enter') e.preventDefault();
      return;
    }
    if (showSlashPicker && ['Enter', 'ArrowDown', 'Escape'].includes(e.key) && !e.shiftKey) {
      e.preventDefault();
      if (e.key === 'Escape') setShowSlashPicker(false);
      else {
        const choice = textareaRef.current
          ?.closest('.chat-input')
          ?.querySelector<HTMLButtonElement>('.slash-picker-item');
        if (e.key === 'Enter') choice?.click();
        else choice?.focus();
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // Guarded turns queue on Enter unless the device opted into Enter-to-steer;
      // then Cmd/Ctrl+Enter queues, and Enter still queues when steering is refused.
      const steer = enterSteers && steerOnEnter && !e.metaKey && !e.ctrlKey;
      if (running && sharedControl && (!steer || !onInterrupt)) handleSharedQueue();
      else if (running && guardedConversation && !steer) handleQueue();
      else if (running && onInterrupt) handleInterrupt();
      else handleSend();
    }
  }

  async function importFiles(files: File[]) {
    if (textOnly || importPending.current?.scope === composerScope) return;
    const operation = { scope: composerScope };
    importPending.current = operation;
    setAttachmentImport({ scope: composerScope, busy: true });
    const isCurrent = () =>
      mounted.current &&
      latestDraft.current.scope === operation.scope &&
      importPending.current === operation;
    let remaining = MAX_IMAGE_ATTACHMENTS - displayedImages.length;
    let remainingBytes = CHAT_MAX_ATTACHMENT_BYTES - chatAttachmentBytes(displayedImages);
    try {
      for (const file of files) {
        if (!isCurrent()) return;
        if (remaining <= 0)
          throw new Error(
            `Up to ${MAX_IMAGE_ATTACHMENTS} images or PDF pages can be attached per message.`,
          );
        const attachments =
          file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
            ? await (
                await import('../lib/pdf-to-images')
              ).pdfToImages(file, remaining, remainingBytes)
            : [await resizeImage(file)];
        if (!isCurrent()) return;
        const bytes = chatAttachmentBytes(attachments);
        if (attachments.some((image) => base64DecodedBytes(image.data) > CHAT_MAX_IMAGE_BYTES))
          throw new Error('Each image must be 10 MiB or smaller.');
        if (bytes > remainingBytes)
          throw new Error(
            'Images and PDF pages must fit within 64 MiB combined. Remove attachments or split the files.',
          );
        remainingBytes -= bytes;
        remaining -= attachments.length;
        setImages((prev) =>
          mounted.current && latestDraft.current.scope === operation.scope
            ? [...prev.filter((image) => !submittedImages.includes(image)), ...attachments]
            : prev,
        );
      }
    } catch (error: unknown) {
      if (isCurrent())
        setAttachmentImport({
          scope: operation.scope,
          busy: false,
          error: error instanceof Error ? error.message : 'Could not import the attachment.',
        });
    } finally {
      if (isCurrent()) {
        importPending.current = null;
        setAttachmentImport((state) =>
          state?.scope === operation.scope ? { ...state, busy: false } : state,
        );
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  }

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    if (e.target.files) await importFiles(Array.from(e.target.files));
  }

  async function handlePaste(e: React.ClipboardEvent) {
    if (textOnly) return;
    const remaining = MAX_IMAGE_ATTACHMENTS - displayedImages.length;
    if (remaining <= 0) return;
    const files = extractImageFiles(e.clipboardData.items, remaining);
    if (!files.length) return;
    e.preventDefault();
    await importFiles(files);
  }

  function removeImage(index: number) {
    setImages((prev) => prev.filter((_, i) => i !== index));
  }

  function previewImage(image: ImageAttachment) {
    setPreview({ image, sessionId, composerGeneration, draftStorageKey });
  }

  function savePreview(updated: ImageAttachment) {
    const selected = preview;
    const scope = previewScope.current;
    if (
      !selected ||
      previewRef.current !== selected ||
      selected.sessionId !== scope.sessionId ||
      selected.composerGeneration !== scope.composerGeneration ||
      selected.draftStorageKey !== scope.draftStorageKey ||
      !latestDraft.current.images.includes(selected.image)
    )
      return;
    if (selected.image.name) updated = { ...updated, name: selected.image.name };
    imageKeys.current.set(updated, imageKey(selected.image));
    setImages((draft) => draft.map((image) => (image === selected.image ? updated : image)));
    setPreview(null);
  }

  function imageKey(image: ImageAttachment) {
    let key = imageKeys.current.get(image);
    if (key === undefined) {
      key = nextImageKey.current++;
      imageKeys.current.set(image, key);
    }
    return key;
  }

  const canSend = displayedText.trim() || displayedImages.length > 0;
  const sheetBadgeCount =
    displayedImages.length +
    activeContextBlocks.length +
    (needsRecipients ? 1 : 0) +
    (replyTarget ? 1 : 0) +
    (isolation ? 1 : 0) +
    (timerScope && timerScope.sessionId === sessionId ? 1 : 0);
  const closeSheet = useCallback(() => {
    setSheetOpen(false);
    textareaRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!sheetOpen) return;
    const sheet = document.getElementById('composer-sheet');
    const first = sheet?.querySelector('button, a') as HTMLElement | null;
    first?.focus();
  }, [sheetOpen]);

  useEffect(() => {
    if (!sheetOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (
        target.closest('.composer-sheet') ||
        target.closest('.composer-sheet-toggle') ||
        target.closest('.home-dialog') ||
        target.closest('.composer-responder-picker')
      )
        return;
      setSheetOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        setSheetOpen(false);
        textareaRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown as unknown as EventListener);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown as unknown as EventListener);
    };
  }, [sheetOpen]);

  const micProps = voice
    ? {
        available: voice.available,
        recording: voice.recording,
        transcribing: voice.transcribing,
        micBlocked: voice.micBlocked,
        onRecordStart: () => {
          if (!mounted.current || latestDraft.current.scope !== composerScope) return;
          voiceOperation.current = { scope: composerScope };
          voice.stopSpeaking();
          return voice.startRecording();
        },
        onRecordStop: async () => {
          if (!mounted.current || latestDraft.current.scope !== composerScope) return;
          const operation = { scope: composerScope };
          voiceOperation.current = operation;
          const transcript = await voice.stopRecording();
          const ownsTranscript = () =>
            mounted.current &&
            latestDraft.current.scope === composerScope &&
            voiceOperation.current === operation;
          if (transcript && ownsTranscript()) {
            editText((prev) =>
              ownsTranscript() ? (prev ? `${prev} ${transcript}` : transcript) : prev,
            );
            textareaRef.current?.focus();
          }
        },
        onRecordCancel: () => {
          if (!mounted.current || latestDraft.current.scope !== composerScope) return;
          voiceOperation.current = null;
          voice.cancelRecording();
        },
      }
    : null;

  async function handleQueue() {
    if (
      importPending.current?.scope === composerScope ||
      boundedFirstCommand ||
      sendDisabledReason ||
      previewOpen ||
      sendPending.current ||
      interruptPending.current ||
      queueOperation.current
    )
      return;
    const submitted = latestDraft.current,
      reply = replyTarget;
    const trimmed = text.trim();
    if (!trimmed && !images.length) return;
    const operation = {};
    queueOperation.current = operation;
    setQueueBusy(true);
    setQueueError(null);
    try {
      const added = await enqueuePersisted({
        text:
          trimmed ||
          (images.some((image) => image.name)
            ? 'Please read the attached PDF.'
            : 'What do you see in this image?'),
        images: [...images],
        contextBlocks: [...activeContextBlocks],
        replyTo: reply,
      });
      if (!added) {
        if (latestDraft.current.scope === submitted.scope)
          setQueueError({
            scope: submitted.scope,
            text: 'Could not save this queued prompt. Your draft is kept; free some storage or shorten the queue.',
          });
        return;
      }
      if (
        mounted.current &&
        latestDraft.current.scope === submitted.scope &&
        latestDraft.current.revision === submitted.revision
      ) {
        impactMedium();
        editText('');
        setImages([]);
        if (!useExternal) setContextBlocks([]);
        if (replyRef.current === reply) onClearReply?.();
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    } finally {
      if (queueOperation.current === operation) queueOperation.current = null;
      if (mounted.current) setQueueBusy(false);
    }
  }

  async function fireQueuedAsInterrupt(index: number) {
    if (
      boundedFirstCommand ||
      sendDisabledReason ||
      previewOpen ||
      queueOperation.current ||
      queueEditorOpen
    )
      return;
    const q = queuedMessages[index];
    if (!q || sendPending.current || interruptPending.current || sendDisabledReason) return;
    if (q.dispatchPending && q.dispatchKind === 'interrupt') {
      if (!sessionId || !q.queueEntryId) return;
      const submitted = latestDraft.current,
        controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const operation = {};
      queueOperation.current = operation;
      setQueueBusy(true);
      try {
        const response = await apiFetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/queued-receipts/${encodeURIComponent(q.queueEntryId)}`,
          { signal: controller.signal },
        );
        const receipt = await response.json();
        if (!mounted.current || latestDraft.current.scope !== submitted.scope) return;
        if (response.ok && receipt.messageId === q.queueEntryId && receipt.received === true)
          acknowledgeSubmission(q.queueEntryId);
        else
          setQueueError({
            scope: submitted.scope,
            text: 'Original interrupt delivery is still unconfirmed. Your saved prompt is kept. Check the conversation and delivery notices.',
          });
      } catch {
        if (mounted.current && latestDraft.current.scope === submitted.scope)
          setQueueError({
            scope: submitted.scope,
            text: 'Could not check the original interrupt. Your saved prompt is kept.',
          });
      } finally {
        clearTimeout(timer);
        if (queueOperation.current === operation) queueOperation.current = null;
        if (mounted.current) setQueueBusy(false);
      }
      return;
    }
    const recovering = !!q.dispatchPending;
    if ((recovering && q.dispatchKind === 'send') || (!recovering && !running)) {
      if (!recovering) removeQueued(index);
      void sendOrdinary(q, true, recovering);
      return;
    }
    if (!onInterrupt || (interruptLabel === 'Steer current turn' && q.contextBlocks.length)) return;
    const pending = {};
    interruptPending.current = pending;
    if (!recovering) removeQueued(index);
    const submitted = latestDraft.current;
    const target = recovering ? q.steeringTargetCommandId : steeringTargetCommandId;
    const retained = await prepareSubmission({
      ...q,
      dispatchKind: interruptLabel === 'Steer current turn' ? 'steer' : 'interrupt',
      ...(target ? { steeringTargetCommandId: target } : {}),
    });
    if (!retained || !mounted.current || latestDraft.current.scope !== submitted.scope) {
      if (retained && !recovering) releaseSubmission(retained, q);
      if (interruptPending.current === pending) interruptPending.current = null;
      if (mounted.current && latestDraft.current.scope === submitted.scope) {
        setQueuePaused(true);
        setQueueError({
          scope: submitted.scope,
          text: 'Could not retain this correction. Your queued prompt is kept.',
        });
        settleDelivery((n) => n + 1);
      }
      return;
    }
    let settled = false;
    let definitiveRefusal = false;
    onInterrupt(
      attachmentPrompt(q.text, q.images),
      q.images.length > 0 ? q.images : undefined,
      q.contextBlocks.length > 0 ? q.contextBlocks : undefined,
      (status) => {
        if (settled) return;
        if (status === 'uncertain') {
          if (interruptLabel === 'Steer current turn' && interruptPending.current === pending)
            interruptPending.current = null;
          return;
        }
        settled = true;
        if (interruptPending.current === pending) interruptPending.current = null;
        if (status === 'accepted') removeSubmitted(retained);
        else {
          if (!recovering || definitiveRefusal) releaseSubmission(retained, q);
          else if (mounted.current && latestDraft.current.scope === submitted.scope)
            setQueueError({
              scope: submitted.scope,
              text: 'Correction delivery is still unconfirmed. Its original identity and target are kept.',
            });
          if (mounted.current && latestDraft.current.scope === submitted.scope)
            setQueuePaused(true);
        }
        if (mounted.current) settleDelivery((n) => n + 1);
      },
      q.replyTo,
      q.queueEntryId ?? retained.queueEntryId,
      target,
      () => {
        definitiveRefusal = true;
      },
    );
  }

  const correctionReason =
    interruptDisabledReason ??
    (interruptLabel === 'Steer current turn' && activeContextBlocks.length
      ? 'Queue context changes as a new message. Corrections keep the active turn’s context.'
      : undefined);
  const steerOnEnter =
    interruptLabel === 'Steer current turn' &&
    !!onInterrupt &&
    !correctionReason &&
    (!boundedFirstCommand || targetedSteering) &&
    (targetedSteering || !sendDisabledReason);

  function handleInterrupt() {
    if (importPending.current?.scope === composerScope) return;
    if (
      (boundedFirstCommand && !targetedSteering) ||
      previewOpen ||
      queueOperation.current ||
      sendGuard.current ||
      sendPending.current ||
      interruptPending.current ||
      (!targetedSteering && sendDisabledReason) ||
      !onInterrupt ||
      correctionReason
    )
      return;
    const trimmed = text.trim();
    if (!trimmed && images.length === 0) return;
    sendGuard.current = true;
    const pending = {};
    interruptPending.current = pending;
    const submitted = { ...latestDraft.current, replyTo: replyTarget };
    try {
      onInterrupt(
        attachmentPrompt(trimmed, images),
        images.length > 0 ? images : undefined,
        activeContextBlocks.length > 0 ? activeContextBlocks : undefined,
        (status) => {
          if (status === 'uncertain') {
            if (interruptLabel === 'Steer current turn' && interruptPending.current === pending)
              interruptPending.current = null;
            return;
          }
          if (interruptPending.current === pending) interruptPending.current = null;
          if (mounted.current) settleDelivery((n) => n + 1);
          if (!mounted.current || latestDraft.current.scope !== submitted.scope) return;
          if (
            latestDraft.current.revision !== submitted.revision ||
            replyRef.current !== submitted.replyTo
          ) {
            if (status === 'failed')
              restoreRejected({ ...submitted, text: trimmed || 'What do you see in this image?' });
            return;
          }
          if (status === 'accepted') {
            clearDraft();
            if (replyRef.current === replyTarget) onClearReply?.();
            setImages([]);
            if (!useExternal) setContextBlocks([]);
          }
        },
        ...(replyTarget ? ([replyTarget] as const) : ([] as const)),
      );
    } finally {
      // Dispatch must not depend on painting: iOS can suspend animation frames.
      // interruptPending owns duplicate prevention until the delivery receipt.
      sendGuard.current = false;
    }
    // Local transport acceptance cannot confirm an interrupt. Keep its exact input
    // until an authoritative receipt, and protect edits made while it is pending.
    autoResize();
    textareaRef.current?.focus();
  }

  return (
    <div
      className={`chat-input chat-input--compact chat-input--bar${expanded ? ' chat-input--expanded' : ''}`}
      data-sheet-open={sheetOpen ? '' : undefined}
    >
      <ComposerStatusRail
        sessionId={sessionId}
        running={running}
        scope={composerScope}
        awaitingApproval={awaitingApproval}
        // A disabled responder picker cannot open; keep the plain recipients text.
        onRecipientsClick={responders && !responders.disabled ? chooseResponders : undefined}
        recipients={
          responders
            ? `To ${selectedResponderIds.map((id) => responders.members.find((m) => m.id === id)?.name ?? 'Unavailable agent').join(', ') || 'no agents'}`
            : undefined
        }
      />
      <DiskFloorNotice />
      {currentSave && (currentSave.failed || chatStorage.failed) && (
        <ChatStatusMessage error="Couldn’t save this draft on this device. Keep it open and free some storage before leaving." />
      )}
      {attachmentError && <ChatStatusMessage error={attachmentError} />}
      {importing && (
        <ChatStatusMessage
          status={`Importing attachment… PDFs become page images (up to ${MAX_IMAGE_ATTACHMENTS} pages per message).`}
          busy
        />
      )}
      {displayedImages.length > 0 && (
        <div className="chat-input-previews">
          {displayedImages.map((image, index) => (
            <div key={imageKey(image)} className="chat-input-preview">
              <button
                type="button"
                className="chat-input-preview-open"
                aria-label={
                  image.name ? `Preview ${image.name}` : `Preview attachment ${index + 1}`
                }
                title={image.name}
                onClick={(event) => {
                  event.currentTarget.focus();
                  previewImage(image);
                }}
              >
                <img src={image.preview} alt={image.name ?? `Attachment ${index + 1}`} />
              </button>
              <button
                type="button"
                className="chat-input-preview-remove"
                aria-label={`Remove attachment ${index + 1}`}
                onClick={() => removeImage(images.indexOf(image))}
              >
                <UiIcon name="close" size={16} />
              </button>
            </div>
          ))}
        </div>
      )}
      {previewOpen && preview && (
        <ImageAttachmentEditor
          key={`attachment-preview:${imageKey(preview.image)}`}
          image={preview.image}
          onSave={savePreview}
          onClose={() => setPreview(null)}
        />
      )}
      <MotionPresence open={showSlashPicker} kind="popover" appear={false}>
        <SlashPicker
          runtime={commandMode === 'ordinary' ? 'ordinary' : 'legacy'}
          query={displayedText.trimStart()}
          onSelect={handleSlashSelect}
          onClose={(reason) => {
            if (reason === 'escape') textareaRef.current?.focus();
            setShowSlashPicker(false);
          }}
          cwd={cwd}
          workspaceId={skillWorkspaceId}
          sessionId={sessionId}
        />
      </MotionPresence>
      {voice?.recording && voice.partialTranscript && (
        <div
          className="voice-partial"
          role="status"
          aria-live="polite"
          aria-label="Live transcription"
        >
          <em>{voice.partialTranscript}</em>
        </div>
      )}
      {(queuedMessages.length > 0 || queueEditorOpen) && (
        <QueuedDraftTray
          key={`queued-drafts:${composerScope}`}
          queue={queuedMessages}
          paused={queuePaused}
          busy={queueBusy}
          running={running}
          blocked={
            !!sendDisabledReason ||
            boundedFirstCommand ||
            importing ||
            (running && !!interruptDisabledReason) ||
            (running && !onInterrupt)
          }
          blockedReason={
            sendDisabledReason ||
            (boundedFirstCommand
              ? 'Finish preparing this chat before sending queued drafts.'
              : importing
                ? 'Wait for the attachment import to finish.'
                : running
                  ? interruptDisabledReason ||
                    (!onInterrupt
                      ? 'Steering is unavailable for this engine or runtime. Your queued drafts are kept.'
                      : undefined)
                  : undefined)
          }
          recoveryBlocked={
            !!sendDisabledReason ||
            boundedFirstCommand ||
            importing ||
            !!sendPending.current ||
            !!interruptPending.current
          }
          nativeSteer={interruptLabel === 'Steer current turn'}
          onPause={() => {
            const paused = !queuePaused;
            setQueuePaused(paused);
            if (
              !paused &&
              !running &&
              !queueBusy &&
              !queueEditorOpen &&
              !sendPending.current &&
              !interruptPending.current &&
              !sendDisabledReason &&
              !boundedFirstCommand
            ) {
              const q = dequeue();
              if (q) sendOrdinary(q, true);
            }
          }}
          onSend={fireQueuedAsInterrupt}
          onUpdate={updateQueued}
          onRetryOrder={retryPersistence}
          onRemove={removeQueued}
          onEditingChange={setQueueEditorOpen}
        />
      )}
      {queueError?.scope === composerScope && <ChatStatusMessage error={queueError.text} />}
      <ChatStatusMessage
        status={sendDisabledReason}
        action={
          needsRecipients &&
          (!suppliedSendDisabledReason || recipientRecovery) &&
          responders.maximum !== 1 &&
          !responders.disabled
            ? { label: 'Choose who replies', onClick: chooseResponders }
            : retainedPayloadUnsupported && !suppliedSendDisabledReason
              ? undefined
              : sendDisabledAction
        }
      />
      {replyTarget && (
        <div className="chat-reply-draft">
          <ReplyQuote reply={replyTarget} author={replyAuthor} sessionId={sessionId} />
          <button
            type="button"
            className="chat-input-btn"
            aria-label="Cancel reply"
            title="Cancel reply"
            onClick={onClearReply}
          >
            <UiIcon name="close" size={16} />
          </button>
        </div>
      )}
      {settings && <div className="chat-input-settings">{settings}</div>}
      {responders && (
        <div ref={responderTrigger} className="composer-responders-inline">
          <ComposerResponders
            selection={responders}
            text={displayedText}
            onTextChange={editText}
            input={textareaRef}
            onOpenChange={setRespondersOpen}
          />
        </div>
      )}
      <div className="composer-bar chat-input-row">
        <textarea
          ref={textareaRef}
          className="chat-input-field"
          aria-label="Message Mitzo"
          value={displayedText}
          aria-busy={hideSubmittedText || undefined}
          onChange={(e) => editText(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={responders ? 'Message… @ to choose who replies' : 'Message Mitzo...'}
          rows={1}
          data-testid="composer-input"
        />
        <button
          type="button"
          className="chat-input-btn composer-sheet-toggle"
          aria-label={
            sheetBadgeCount > 0
              ? `More composer actions, ${sheetBadgeCount} active`
              : 'More composer actions'
          }
          aria-expanded={sheetOpen}
          aria-controls="composer-sheet"
          data-testid="composer-plus"
          onClick={() => setSheetOpen((v) => !v)}
        >
          <UiIcon name="plus" size={16} />
          {sheetBadgeCount > 0 && (
            <span className="composer-sheet-badge" aria-hidden="true">
              {sheetBadgeCount}
            </span>
          )}
        </button>
        <div className="composer-primary">
          {sourceStop && (
            <button
              type="button"
              className="chat-input-btn chat-input-btn--stop"
              aria-label="Stop original agent"
              title="Stop original agent"
              onClick={sourceStop}
            >
              <UiIcon name="stop" />
            </button>
          )}
          {running ? (
            <button
              className="chat-input-btn chat-input-btn--stop"
              aria-label={sharedControl ? `Stop ${sharedControl.label}` : 'Stop generation'}
              title={sharedControl ? `Stop ${sharedControl.label}` : 'Stop generation'}
              data-testid="composer-stop"
              onClick={() => {
                setQueuePaused(true);
                onStop();
              }}
            >
              <UiIcon name="stop" />
            </button>
          ) : (
            <button
              className={`chat-input-btn chat-input-btn--send${sendLabel === 'Start session' ? ' chat-input-btn--start' : ''}`}
              onClick={handleSend}
              aria-label={sendLabel}
              data-testid="composer-send"
              disabled={!canSend || !!sendDisabledReason || importing}
            >
              <UiIcon name="sendPrompt" />
            </button>
          )}
        </div>
      </div>
      {(voice?.recording || voice?.transcribing) && micProps && (
        <div
          className="composer-voice-bar"
          role="status"
          aria-live="polite"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 8px',
            background: 'var(--color-surface)',
            borderTop: '1px solid var(--color-border)',
          }}
        >
          <MicButton {...micProps} />
          <span>{voice.recording ? 'Recording — tap to stop' : 'Transcribing…'}</span>
        </div>
      )}
      {running && (
        <div className="composer-pills">
          {(canSend || !!sharedControl) &&
            onInterrupt &&
            (!boundedFirstCommand || targetedSteering) && (
              <button
                type="button"
                className="composer-pill composer-pill--steer"
                aria-label={sharedControl ? `Steer ${sharedControl.label}` : interruptLabel}
                title={
                  correctionReason ??
                  (sharedControl
                    ? `Steer ${sharedControl.label}`
                    : (sendDisabledReason ?? interruptLabel))
                }
                disabled={
                  !canSend ||
                  (!targetedSteering && !!sendDisabledReason) ||
                  !!correctionReason ||
                  importing
                }
                data-testid="composer-steer"
                onClick={handleInterrupt}
              >
                <UiIcon name="interrupt" size={16} />
              </button>
            )}
          {(canSend || !!sharedControl) && (!boundedFirstCommand || !!sharedControl) && (
            <button
              className="composer-pill composer-pill--queue"
              aria-label="Queue message"
              disabled={!canSend || !!sendDisabledReason || importing || queueBusy}
              data-testid="composer-queue"
              onClick={sharedControl ? handleSharedQueue : handleQueue}
              title={
                sharedControl
                  ? `Queue for ${sharedControl.label} after the current turn`
                  : 'Queue — send after current turn'
              }
            >
              <UiIcon name="queue" size={16} /> Queue
            </button>
          )}
        </div>
      )}
      {/* Hidden file input + timer dialog stay outside sheet but accessible */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/gif,image/webp,application/pdf,.pdf"
        multiple
        onChange={handleFileChange}
        className="sr-only"
        data-testid="composer-file-input"
      />
      {timerScope && timerScope.sessionId === sessionId && (
        <SessionTimersDialog
          sessionId={timerScope.sessionId}
          initialPrompt={timerScope.prompt}
          initiallyCreating
          onClose={() => setTimerScope(null)}
        />
      )}
      {/* Sheet always in DOM so legacy tests find context/terminal even when visually closed; hidden overlay must not block clicks */}
      <div
        className="composer-sheet-overlay"
        hidden={!sheetOpen}
        aria-hidden={!sheetOpen || undefined}
        style={sheetOpen ? undefined : { display: 'none' }}
        onClick={(e) => {
          if (e.target === e.currentTarget) closeSheet();
        }}
      >
        <div
          id="composer-sheet"
          className="composer-sheet"
          role={sheetOpen ? 'dialog' : undefined}
          aria-label={sheetOpen ? 'More actions' : undefined}
          aria-modal={sheetOpen ? true : undefined}
          aria-hidden={!sheetOpen || undefined}
        >
          <button
            type="button"
            aria-label="Attach images or PDF"
            title="Attach images or PDF"
            data-testid="composer-attach"
            disabled={textOnly || importing || displayedImages.length >= MAX_IMAGE_ATTACHMENTS}
            onClick={() => {
              fileInputRef.current?.click();
              closeSheet();
              textareaRef.current?.focus();
            }}
          >
            <span className="sheet-icon">
              <UiIcon name="plus" size={16} />
            </span>{' '}
            Attach <span className="sheet-label">Images or PDF</span>
          </button>
          {(!useExternal || onExternalContextBlockToggle) && (
            <div className="composer-sheet-cell">
              <SessionResourcesDialog
                sourceSnapshots={savedChatDraft?.settings.sourceSnapshots}
                sessionId={sessionId}
                compactions={compactions}
                compactionError={compactionError}
                compactionTruncated={compactionTruncated}
                placement="toolbar"
                contextRemovalOnly={boundedFirstCommand || guardedConversation}
                messages={messages}
                current={current}
                bootContext={bootContext}
                sessionContext={sessionContext}
                selectedContextBlocks={activeContextBlocks}
                draftImages={displayedImages}
                onToggleContextBlock={
                  onExternalContextBlockToggle ??
                  ((name) =>
                    setContextBlocks((prev) =>
                      prev.includes(name)
                        ? prev.filter((value) => value !== name)
                        : [...prev, name],
                    ))
                }
                onAddImages={() => fileInputRef.current?.click()}
                onRemoveImage={(index) => removeImage(images.indexOf(displayedImages[index]))}
                onPreviewImage={previewImage}
                getDraftImageKey={imageKey}
              />
              <span className="sheet-label" aria-hidden="true">
                Context
              </span>
            </div>
          )}
          {responders && (
            <div className="composer-sheet-cell">
              <button
                type="button"
                aria-label="To"
                onClick={() => {
                  closeSheet();
                  chooseResponders();
                }}
              >
                <UiIcon name="agents" size={16} /> To
              </button>
            </div>
          )}
          <div className="composer-sheet-cell" onClick={collaboration ? closeSheet : undefined}>
            {collaboration ? (
              <>
                {collaboration}
                <span className="sheet-label" aria-hidden="true">
                  Symposium
                </span>
              </>
            ) : (
              <button
                type="button"
                aria-label="Symposium collaboration"
                disabled
                title="Start a supported chat to use Symposium collaboration"
              >
                <UiIcon name="agents" size={16} /> Agents{' '}
                <span className="sheet-label">Symposium</span>
              </button>
            )}
          </div>
          {sessionId && !responders && (
            <button
              type="button"
              aria-label="Schedule prompt"
              data-testid="composer-schedule"
              onClick={() => {
                setTimerScope({ sessionId, prompt: displayedText });
                closeSheet();
              }}
            >
              <UiIcon name="clock" size={16} /> Schedule <span className="sheet-label">Later</span>
            </button>
          )}
          {(() => {
            const href = composerCapabilities
              ? composerCapabilities.terminalHref
              : sessionId && !boundedFirstCommand && !guardedConversation
                ? `/terminal?sessionId=${encodeURIComponent(sessionId)}&returnTo=${encodeURIComponent(`/chat/${sessionId}`)}`
                : undefined;
            return href ? (
              inRouter ? (
                <Link
                  to={href}
                  aria-label="Terminal"
                  data-testid="composer-terminal"
                  onClick={closeSheet}
                >
                  <UiIcon name="terminal" size={16} /> Terminal{' '}
                  <span className="sheet-label">Open</span>
                </Link>
              ) : (
                <a
                  href={href}
                  aria-label="Terminal"
                  data-testid="composer-terminal"
                  onClick={closeSheet}
                >
                  <UiIcon name="terminal" size={16} /> Terminal{' '}
                  <span className="sheet-label">Open</span>
                </a>
              )
            ) : (
              <button
                type="button"
                aria-label="Terminal"
                disabled
                title={
                  boundedFirstCommand
                    ? 'Terminal unavailable during setup'
                    : guardedConversation
                      ? 'Terminal unavailable for this runtime'
                      : !sessionId
                        ? 'Terminal unavailable before a supported session'
                        : 'Terminal unavailable for this runtime'
                }
              >
                <UiIcon name="terminal" size={16} /> Terminal{' '}
                <span className="sheet-label">Unavailable</span>
              </button>
            );
          })()}
          {micProps && (
            <div className="composer-sheet-cell">
              <MicButton {...micProps} />
              <span className="sheet-label" aria-hidden="true">
                Voice
              </span>
            </div>
          )}
          {!micProps && (
            <button type="button" aria-label="Voice" disabled>
              <UiIcon name="mic" size={16} /> Voice <span className="sheet-label">Unavailable</span>
            </button>
          )}
          {tokenParticipants && tokenParticipants.length > 1 ? (
            <div className="composer-sheet-cell">
              <ConversationContextUsage participants={tokenParticipants} />
              <span className="sheet-label" aria-hidden="true">
                Participants
              </span>
            </div>
          ) : tokenState ? (
            <div className="composer-sheet-cell">
              <TokenBar
                sessionId={sessionId}
                tokenState={tokenState}
                ownerName={tokenOwnerName}
                alwaysVisible
                userTurns={messages.filter((message) => message.role === 'user').length}
              />
              <span className="sheet-label" aria-hidden="true">
                Usage
              </span>
            </div>
          ) : (
            <button type="button" disabled>
              <UiIcon name="running" size={16} /> Usage <span className="sheet-label">No data</span>
            </button>
          )}
          <button
            type="button"
            aria-label="Commands"
            title="Commands"
            aria-expanded={showSlashPicker}
            data-testid="composer-commands"
            disabled={commandsDisabled}
            onClick={() => {
              if (!displayedText.trim()) editText('/');
              setShowSlashPicker(true);
              textareaRef.current?.focus();
              closeSheet();
            }}
          >
            <UiIcon name="command" size={16} /> Commands <span className="sheet-label">Slash</span>
          </button>
          <button
            type="button"
            aria-label={expanded ? 'Shrink input' : 'Expand input'}
            aria-pressed={expanded}
            onClick={() => {
              setExpanded((v) => !v);
              closeSheet();
            }}
          >
            <UiIcon name={expanded ? 'fullscreenExit' : 'fullscreen'} size={16} />{' '}
            {expanded ? 'Shrink' : 'Expand'}{' '}
            <span className="sheet-label">{expanded ? 'Collapse' : 'Grow'}</span>
          </button>
          {onIsolationChange && (
            <button
              type="button"
              aria-label="Worktree isolation"
              aria-pressed={!!isolation}
              onClick={() => {
                onIsolationChange(!isolation);
                closeSheet();
              }}
            >
              <UiIcon name="worktree" size={16} /> Isolation{' '}
              <span className="sheet-label">{isolation ? 'On' : 'Off'}</span>
            </button>
          )}
          {(branch || isWorktree || wtId) && (
            <>
              <button
                type="button"
                aria-label="Workspace details"
                aria-expanded={showWorkspaceDetails}
                onClick={() => setShowWorkspaceDetails((v) => !v)}
              >
                <UiIcon name="worktree" size={16} /> Workspace{' '}
                <span className="sheet-label">{branch || wtId || 'Details'}</span>
              </button>
              {showWorkspaceDetails && (
                <div
                  className="composer-sheet-details"
                  role="region"
                  aria-label="Workspace details"
                  style={{ gridColumn: '1 / -1' }}
                >
                  <dl>
                    {branch && (
                      <>
                        <dt>Branch</dt>
                        <dd>{branch}</dd>
                      </>
                    )}
                    {wtId && (
                      <>
                        <dt>Worktree</dt>
                        <dd>{wtId}</dd>
                      </>
                    )}
                    {isWorktree && (
                      <>
                        <dt>Type</dt>
                        <dd>Isolated workspace</dd>
                      </>
                    )}
                  </dl>
                </div>
              )}
            </>
          )}
          <button
            type="button"
            className="sheet-close"
            aria-label="Close sheet"
            onClick={closeSheet}
          >
            <UiIcon name="close" size={16} /> Close
          </button>
        </div>
      </div>
    </div>
  );
}
