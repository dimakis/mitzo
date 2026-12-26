import { MessageActions } from './MessageActions';
import { ReplyQuote, REPLY_NAVIGATION_EVENT } from './ReplyQuote';
import { SessionLaunchCards } from './SessionLaunchCards';
import type { SessionLaunchRecord } from '@mitzo/protocol';
import type { MessageReplyContext } from '@mitzo/protocol';
import './ChatCommandMetadata.css';
import { useTelosCreatedItems } from '../hooks/useTelosCreatedItems';
import { TelosCreatedItemCard } from './TelosCreatedItemCard';
import { matchesTelosSourceBoundary } from '../lib/telos-source-boundary';
import { useTelosSourceNavigation } from '../hooks/useTelosSourceNavigation';
import { SeatLabel } from './SeatLabel';
import { UiIcon } from './UiIcon';
import { CompactionMarker } from './CompactionMarker';
import type { ContextCompaction } from '@mitzo/protocol';
import { seatAccentColor } from '../lib/seat-color';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Fragment,
  type ReactNode,
} from 'react';
import { UserBubble, TextBubble } from './MessageBubble';
import { AgentMessageCard } from './AgentMessageCard';
import { ThinkingBlock } from './ThinkingBlock';
import { ToolPill } from './ToolPill';
import { telosWorkerReceipt } from './TelosWorkerReceiptCard';
import { AgentActivity } from './AgentActivity';
import { completedWebsiteRead } from '../lib/web-access-outcome';
import { PermissionBanner } from './PermissionBanner';
import { ProgressWidget } from './ProgressWidget';
import { groupActivityRows, type ActivityRow } from '../lib/groupActivityRows';
import type { ChatBlock } from '../lib/groupMessages';
import { SCROLL_NEAR_BOTTOM_PX } from '../lib/constants';
import type { FinishedMessage, StreamingMessage, PermissionRequest } from '../types/chat';
import type { ProgressBlock } from '@mitzo/protocol';
import type { SymposiumProvenance } from '@mitzo/protocol';
import { progressToolLookupKey } from '@mitzo/client';
import type { UseVoiceReturn } from '../hooks/useVoice';
import { EarlierMessages, type EarlierMessagesState } from './EarlierMessages';
import { useMessageReactions, useMessageViews } from '../lib/message-reactions';

export type ChatAreaVoice = Pick<
  UseVoiceReturn,
  'ttsAvailable' | 'speak' | 'stopSpeaking' | 'speaking'
>;

export interface SymposiumContextItem {
  eventSeq: number;
  deliveryId: string;
  attemptId: number;
  recipientSeatId: string;
  sourceSeatId: string | null;
  sourceMessageId: string | null;
  content: string;
  receipt: 'received' | 'uncertain';
}

export interface ChatAreaProps {
  launchRequests?: SessionLaunchRecord[];
  onLaunchUpdate?(): void;
  launchDisabled?: boolean;
  onReply?: (message: MessageReplyContext) => void;
  compactions?: ContextCompaction[];
  sessionId?: string;
  /** Only ordinary conversation identities may discover durable Telos origins. */
  discoverTelosOrigins?: boolean;
  messages: FinishedMessage[];
  current: StreamingMessage | null;
  currentByMessage?: Record<string, StreamingMessage>;
  /** Caller has composed independent durable sources; their cursors are incomparable. */
  preserveMessageOrder?: boolean;
  /** Explicit merged order for finished and live rows from independent sources. */
  messageOrder?: readonly string[];
  contextItems?: SymposiumContextItem[];
  /** Presentation-only metadata keyed by the displayed message identity. */
  renderMessageAttribution?(messageId: string): ReactNode;
  messageSpeaker?(messageId: string): { id: string; name: string } | undefined;
  renderMessageOutcome?(messageId: string): ReactNode;
  /** Source-bound previews for shared messages; ordinary callers use sessionId. */
  messageSessionId?(messageId: string): string | undefined;
  messageAliases?: Readonly<Record<string, string>>;
  /** Present while older history exists on the server only. */
  earlierMessages?: EarlierMessagesState;
  /** Reply originals outside the loaded range, used only to resolve quotes. */
  replyOriginals?: readonly FinishedMessage[];
  /** Additional transcript cards inside the same scroll area. */
  beforeMessages?: ReactNode;
  /** Suppress the empty prompt while history is loading or has failed. */
  hideEmptyState?: boolean;
  afterMessages?: ReactNode;
  onShareMessage?: (messageId: string, provenance?: SymposiumProvenance) => void;
  canShareMessage?: (message: FinishedMessage) => boolean;
  shareInActions?: boolean;
  compactAttribution?: boolean;
  running: boolean;
  permission: PermissionRequest | null;
  onPermissionExpire?: (permId: string) => void;
  onPermissionRespond: (
    permId: string,
    decision: 'once' | 'always' | 'deny',
    toolName: string,
    answers?: import('@mitzo/protocol').QuestionAnswers,
  ) => void;
  /** External ref for scroll container — caller can use for forceScrollToBottom */
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  /** Progress blocks indexed by toolId for ordinary turns or seat/message/tool for Symposium. */
  progressByToolId?: Record<string, ProgressBlock>;
  /** Voice capabilities for per-block read-aloud */
  voice?: ChatAreaVoice;
}

function SeatAttribution({
  provenance,
  compact = false,
}: {
  provenance?: SymposiumProvenance;
  compact?: boolean;
}) {
  if (!provenance) return null;
  if (!('version' in provenance) || (provenance.version !== 2 && provenance.version !== 3)) {
    return (
      <div className="chat-seat-attribution">
        <SeatLabel
          seatId={provenance.seatId}
          name={`${provenance.seatId.charAt(0).toUpperCase() + provenance.seatId.slice(1)} seat · account and model unknown`}
        />
      </div>
    );
  }
  if (compact)
    return (
      <details className="conversation-message-provenance">
        <summary
          className="chat-seat-attribution"
          aria-label={`Message details for ${provenance.seatLabel}`}
        >
          <strong>
            <SeatLabel seatId={provenance.seatId} name={provenance.seatLabel} />
          </strong>
          <span>{provenance.seatRole}</span>
        </summary>
        <div className="conversation-message-provenance-details">
          <span>{provenance.accountBinding.accountLabel}</span>
          <span>{provenance.accountBinding.model}</span>
          <span>{provenance.reasoningEffort ?? 'effort unspecified'}</span>
          {provenance.version === 3 && (
            <span>Artifact {provenance.artifact.artifactGenerationId}</span>
          )}
        </div>
      </details>
    );
  return (
    <div className="chat-seat-attribution" aria-label={`Seat ${provenance.seatLabel}`}>
      <strong>
        <SeatLabel seatId={provenance.seatId} name={provenance.seatLabel} />
      </strong>
      <span>{provenance.seatRole}</span>
      <span>{provenance.accountBinding.accountLabel}</span>
      <span>{provenance.accountBinding.model}</span>
      <span>{provenance.reasoningEffort ?? 'effort unspecified'}</span>
      {provenance.version === 3 && <span>Artifact {provenance.artifact.artifactGenerationId}</span>}
    </div>
  );
}

function MessageShareAction({ inActions, onShare }: { inActions: boolean; onShare(): void }) {
  const share = (
    <button
      type="button"
      className="symposium-share-action"
      onClick={(event) => {
        const disclosure = event.currentTarget.closest('details');
        if (disclosure) {
          disclosure.open = false;
          disclosure.querySelector('summary')?.focus();
        }
        onShare();
      }}
    >
      Share excerpt
    </button>
  );
  return inActions ? (
    <details
      className="conversation-message-actions"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }
      }}
    >
      <summary aria-label="Message actions">
        <UiIcon name="more" />
      </summary>
      {share}
    </details>
  ) : (
    share
  );
}

function turnKey(messageId: string, provenance?: SymposiumProvenance): string {
  return provenance
    ? `symposium:${JSON.stringify([provenance.seatId, provenance.membershipGeneration ?? null, messageId])}`
    : messageId;
}

export function ChatArea({
  launchRequests = [],
  onLaunchUpdate,
  launchDisabled,
  onReply,
  messageAliases,
  compactions = [],
  sessionId,
  discoverTelosOrigins = true,
  messages,
  current,
  currentByMessage = {},
  preserveMessageOrder = false,
  messageOrder,
  contextItems = [],
  earlierMessages,
  replyOriginals,
  beforeMessages,
  hideEmptyState = false,
  afterMessages,
  renderMessageAttribution,
  messageSpeaker,
  renderMessageOutcome,
  messageSessionId,
  onShareMessage,
  canShareMessage,
  shareInActions = false,
  compactAttribution = false,
  running,
  permission,
  onPermissionRespond,
  onPermissionExpire,
  scrollRef: externalScrollRef,
  progressByToolId,
  voice,
}: ChatAreaProps) {
  // Reactions are per ordinary conversation; multi-source views have none.
  const reactionSession = messageSessionId ? undefined : sessionId;
  const messageReactions = useMessageReactions(reactionSession);
  const observeMessageView = useMessageViews(reactionSession);
  const internalScrollRef = useRef<HTMLDivElement>(null);
  const scrollRef = externalScrollRef ?? internalScrollRef;
  const prevMessageCount = useRef(0);
  const [replyReturn, setReplyReturn] = useState<{
    source: HTMLElement;
    reply: HTMLButtonElement;
    sessionId?: string;
  } | null>(null);
  const [replyNotice, setReplyNotice] = useState('');
  useEffect(() => {
    replyReturn?.source.classList.add('chat-reply-target');
    return () => replyReturn?.source.classList.remove('chat-reply-target');
  }, [replyReturn]);
  const navigateReply = useCallback(
    (messageId: string, opener: HTMLButtonElement) => {
      const target = Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>('[data-reply-source]') ?? [],
      ).find(
        (element) => element.dataset.replySource === (messageAliases?.[messageId] ?? messageId),
      );
      if (!target) {
        setReplyNotice('Original message is not loaded in this conversation.');
        return;
      }
      setReplyNotice('');
      setReplyReturn({ source: target, reply: opener, sessionId });
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
    },
    [scrollRef, sessionId, messageAliases],
  );
  useEffect(() => {
    if (!sessionId) return;
    const navigate = (event: Event) => {
      if (
        !(event instanceof CustomEvent) ||
        event.detail?.sessionId !== sessionId ||
        !(event.detail.opener instanceof HTMLButtonElement) ||
        typeof event.detail.messageId !== 'string'
      )
        return;
      navigateReply(event.detail.messageId, event.detail.opener);
    };
    window.addEventListener(REPLY_NAVIGATION_EVENT, navigate);
    return () => window.removeEventListener(REPLY_NAVIGATION_EVENT, navigate);
  }, [sessionId, navigateReply]);
  const replySources = useMemo(
    () =>
      new Map(
        // Loaded rows come last so they supersede an out-of-range original.
        [...(replyOriginals ?? []), ...messages]
          .filter((message) => !message.symposiumProvenance)
          .flatMap((message) => [
            [message.messageId, message] as const,
            ...Object.entries(messageAliases ?? {})
              .filter(([, id]) => id === message.messageId)
              .map(([alias]) => [alias, message] as const),
            ...(message.agentMessage
              ? [[message.agentMessage.message.commandId, message] as const]
              : []),
          ]),
      ),
    [messages, messageAliases, replyOriginals],
  );
  const requests = useMemo(
    () =>
      new Map(
        messages
          .filter((message) => message.role === 'user' && !message.symposiumProvenance)
          .map((message) => [message.messageId, message]),
      ),
    [messages],
  );
  const commandLabels: Record<string, string> = {
    sending: 'Sending…',
    queued: 'Queued — waiting for the current turn',
    running: 'Agent is answering',
    completed: 'Response complete',
    ended: 'Turn ended',
    interrupted: 'Turn stopped',
    failed: 'Turn failed',
    cancelled: 'Cancelled',
    steering: 'Sending correction…',
    steered: 'Correction sent to current turn',
    uncertain: 'Message delivery not confirmed',
  };
  function quote(reply: MessageReplyContext, author?: string) {
    const original = replySources.get(reply.messageId);
    const name =
      author ??
      original?.agentMessage?.senderName ??
      messageSpeaker?.(original?.messageId ?? reply.messageId)?.name ??
      (reply.role === 'user' ? 'You' : 'Mitzo');
    return <ReplyQuote reply={reply} author={name} onNavigate={navigateReply} />;
  }
  function withActions(
    message: Pick<FinishedMessage, 'messageId' | 'role' | 'timestamp' | 'symposiumProvenance'> & {
      blocks: ChatBlock[];
    },
    children: ReactNode,
    complete = true,
  ) {
    const text = message.blocks
      .filter((block) => block.blockType === 'text')
      .map((block) => block.content)
      .join('\n\n');
    // Keep the message DOM stable while session metadata enables reply controls.
    // Replacing the text subtree here loses retained source and scroll anchors.
    if (message.symposiumProvenance || !text.trim()) return children;
    const reactable = complete && !!reactionSession && message.role === 'assistant';
    return (
      <MessageActions
        authorName={messageSpeaker?.(message.messageId)?.name}
        reaction={
          reactable
            ? {
                current: messageReactions.reactions[message.messageId],
                failed: messageReactions.failed === message.messageId,
                unavailable: messageReactions.loadState === 'failed',
                onRetry: messageReactions.reload,
                onReact: (change) => void messageReactions.react(message.messageId, change),
              }
            : undefined
        }
        observeView={reactable ? observeMessageView : undefined}
        message={{
          messageId: message.messageId,
          role: message.role,
          text,
          timestamp: message.timestamp,
        }}
        onReply={complete ? onReply : undefined}
        onForward={
          complete &&
          shareInActions &&
          onShareMessage &&
          messages.some(
            (m) => m.messageId === message.messageId && (!canShareMessage || canShareMessage(m)),
          )
            ? () => onShareMessage(message.messageId, message.symposiumProvenance)
            : undefined
        }
        readAloud={
          complete && voice?.ttsAvailable
            ? {
                active: speakingBlockId === message.messageId,
                onSpeak: (text) => speakBlock(message.messageId, text),
                onStop: stopBlock,
              }
            : undefined
        }
      >
        {children}
      </MessageActions>
    );
  }
  function replyLabel(message: FinishedMessage | StreamingMessage) {
    if (message.symposiumProvenance || !message.replyToMessageId) return null;
    const original = replySources.get(message.replyToMessageId);
    if ('inReplyTo' in message && message.inReplyTo)
      return quote(
        message.inReplyTo,
        original ? messageSpeaker?.(original.messageId)?.name : undefined,
      );
    const text =
      original?.agentMessage?.message.text ??
      original?.blocks
        .filter((block) => block.blockType === 'text')
        .map((block) => block.content)
        .join('\n\n');
    if (!original || !text)
      return (
        <div className="chat-reply-unavailable">
          <span>Original message unavailable</span>
          <small>Reference: {message.replyToMessageId}</small>
        </div>
      );
    return quote(
      {
        messageId: original.agentMessage?.message.commandId ?? original.messageId,
        role: original.role === 'user' ? 'user' : 'assistant',
        text,
        ...((original.agentMessage?.timestamp ?? original.timestamp) != null
          ? { timestamp: original.agentMessage?.timestamp ?? original.timestamp }
          : {}),
      },
      original.agentMessage?.senderName ??
        messageSpeaker?.(original.messageId)?.name ??
        (original.role === 'user' ? 'You' : 'Mitzo'),
    );
  }
  const source = useTelosSourceNavigation();
  const sourceAnchor = (message: FinishedMessage) => {
    if (source?.status !== 'ready' || source.conversationId !== sessionId) return false;
    return matchesTelosSourceBoundary(message, source.packet!);
  };
  const createdItems = useTelosCreatedItems(discoverTelosOrigins ? sessionId : undefined);
  function createdItemCards(message: FinishedMessage) {
    if (!discoverTelosOrigins || !sessionId) return null;
    // The explicit inspected snapshot stays with its own validation owner;
    // ordinary discovery must not override a pending or unavailable inspection.
    const items = createdItems.filter(
      (item) => !source || item.itemId !== source.itemId || item.snapshotId !== source.snapshotId,
    );
    if (
      source?.status === 'ready' &&
      source.conversationId === sessionId &&
      source.packet?.creation
    )
      items.push({ itemId: source.itemId, snapshotId: source.snapshotId, packet: source.packet });
    return items
      .filter((item) => matchesTelosSourceBoundary(message, item.packet))
      .map((item) => (
        <TelosCreatedItemCard key={JSON.stringify([item.itemId, item.snapshotId])} item={item} />
      ));
  }
  const restoredBoundary = messages.find(sourceAnchor);
  // Only visible public text can anchor a finished assistant. Historical blank
  // or activity-only boundaries retain their normal rendering without owning
  // ordinary scrolling. A pending or not-yet-restored boundary still owns it.
  const unanchorableBoundary =
    restoredBoundary?.role === 'assistant' &&
    !restoredBoundary.blocks.some((block) => block.blockType === 'text' && block.content?.trim());
  const sourceKey =
    source && source.status !== 'unavailable' && !unanchorableBoundary
      ? JSON.stringify([source.conversationId, source.itemId, source.snapshotId])
      : '';
  const prevSourceKey = useRef(sourceKey);
  const jumpedSource = useRef('');
  useEffect(() => {
    if (!sourceKey) {
      jumpedSource.current = '';
      return;
    }
    if (source?.status !== 'ready' || jumpedSource.current === sourceKey) return;
    const anchor = scrollRef.current?.querySelector<HTMLElement>(
      '[data-telos-source-anchor="true"]',
    );
    if (!anchor) return;
    shouldFollowStreamRef.current = false;
    anchor.scrollIntoView({ block: 'start' });
    jumpedSource.current = sourceKey;
  }, [sourceKey, source, messages, scrollRef]);
  // Keep the reader's intent independently of the DOM height. By the time an
  // effect runs for a streamed chunk, the new content is already in the DOM,
  // so measuring then can incorrectly decide that a reader who scrolled up is
  // still close enough to the bottom to follow.
  const shouldFollowStreamRef = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const updateFollowState = () => {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      shouldFollowStreamRef.current = distanceFromBottom <= SCROLL_NEAR_BOTTOM_PX;
    };

    // A mounted transcript can already contain restored history while a source
    // lookup owns its position. Initial geometry is not a reader scroll-away;
    // retain follow intent until an actual scroll or source jump changes it.
    el.addEventListener('scroll', updateFollowState, { passive: true });
    return () => el.removeEventListener('scroll', updateFollowState);
  }, [scrollRef]);

  // Async work context can resize the transcript after session restore. Keep
  // following only when the reader already chose to follow; a retained source
  // boundary and a reader scrolled away from the bottom remain authoritative.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!sourceKey && shouldFollowStreamRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, sourceKey]);

  // Track which block is currently being read aloud
  const [speakingBlockId, setSpeakingBlockId] = useState<string | null>(null);

  // Clear speakingBlockId when voice stops
  useEffect(() => {
    if (voice && !voice.speaking) {
      setSpeakingBlockId(null);
    }
    // Only re-run when the speaking boolean changes, not when the voice object reference changes
  }, [voice?.speaking]); // eslint-disable-line react-hooks/exhaustive-deps

  const speakBlock = useCallback(
    (blockId: string, text: string) => {
      if (!voice) return;
      setSpeakingBlockId(blockId);
      voice.speak(text);
    },
    [voice],
  );

  const stopBlock = useCallback(() => {
    if (!voice) return;
    voice.stopSpeaking();
    setSpeakingBlockId(null);
  }, [voice]);

  // Scroll to bottom on session restore (messages jump from 0 to N)
  useEffect(() => {
    const wasEmpty = prevMessageCount.current === 0;
    const releasedSource = !!prevSourceKey.current && !sourceKey;
    prevMessageCount.current = messages.length;
    prevSourceKey.current = sourceKey;
    if (
      messages.length > 0 &&
      !sourceKey &&
      (wasEmpty || (releasedSource && shouldFollowStreamRef.current))
    ) {
      shouldFollowStreamRef.current = true;
      let frame = requestAnimationFrame(() => {
        if (!shouldFollowStreamRef.current) return;
        scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
        // Restoring a deferred source can reveal the existing scroll controls.
        // Settle their viewport change without overriding newer reader intent.
        if (releasedSource)
          frame = requestAnimationFrame(() => {
            if (shouldFollowStreamRef.current)
              scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
          });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [messages, scrollRef, sourceKey]);

  // Settle the new content before paint, avoiding a visible old-position frame.
  // Keyboard and composer resizing use the same retained follow intent above.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && (!sourceKey || jumpedSource.current === sourceKey) && shouldFollowStreamRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, current, currentByMessage, scrollRef, sourceKey]);

  const progressFor = useCallback(
    (messageId: string, provenance: SymposiumProvenance | undefined, toolId?: string) =>
      toolId ? progressByToolId?.[progressToolLookupKey(messageId, toolId, provenance)] : undefined,
    [progressByToolId],
  );
  const orderedTurns = useMemo(() => {
    const turns = [
      ...messages.map((value, index) => ({
        kind: 'finished' as const,
        value,
        startedSeq: value.startedSeq,
        index,
      })),
      ...[...(current ? [current] : []), ...Object.values(currentByMessage)].map(
        (value, index) => ({
          kind: 'streaming' as const,
          value,
          startedSeq: value.startedSeq,
          index: messages.length + index,
        }),
      ),
      ...contextItems.map((value, index) => ({
        kind: 'context' as const,
        value,
        startedSeq: value.eventSeq,
        index: messages.length + Object.keys(currentByMessage).length + (current ? 1 : 0) + index,
      })),
    ];
    if (messageOrder) {
      const positions = new Map(messageOrder.map((id, index) => [id, index]));
      return turns.sort(
        (a, b) =>
          (a.kind === 'context'
            ? Number.MAX_SAFE_INTEGER
            : (positions.get(a.value.messageId) ?? Number.MAX_SAFE_INTEGER)) -
            (b.kind === 'context'
              ? Number.MAX_SAFE_INTEGER
              : (positions.get(b.value.messageId) ?? Number.MAX_SAFE_INTEGER)) || a.index - b.index,
      );
    }
    if (preserveMessageOrder) return turns;
    // Keep unsequenced optimistic rows in place while sorting durable turns.
    const sequenced = turns
      .filter((turn) => turn.startedSeq !== undefined)
      .sort((a, b) => a.startedSeq! - b.startedSeq! || a.index - b.index);
    let nextSequenced = 0;
    return turns.map((turn) => (turn.startedSeq === undefined ? turn : sequenced[nextSequenced++]));
  }, [messages, current, currentByMessage, contextItems, preserveMessageOrder, messageOrder]);

  // An older page is inserted above the reader. WebKit has no scroll
  // anchoring, so keep the same content in view by restoring the reader's
  // distance from the bottom whenever rows appear before the previous first row.
  const prependAnchor = useRef<{ first?: string; fromBottom: number }>({ fromBottom: 0 });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const record = () => {
      prependAnchor.current.fromBottom = el.scrollHeight - el.scrollTop;
    };
    el.addEventListener('scroll', record, { passive: true });
    return () => el.removeEventListener('scroll', record);
  }, [scrollRef]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const keys = orderedTurns.map((turn) =>
      turn.kind === 'context'
        ? `context:${turn.value.deliveryId}:${turn.value.attemptId}`
        : turnKey(turn.value.messageId, turn.value.symposiumProvenance),
    );
    const previous = prependAnchor.current;
    if (
      previous.first !== undefined &&
      keys[0] !== previous.first &&
      keys.indexOf(previous.first) > 0 &&
      !shouldFollowStreamRef.current
    )
      el.scrollTop = el.scrollHeight - previous.fromBottom;
    prependAnchor.current = { first: keys[0], fromBottom: el.scrollHeight - el.scrollTop };
  }, [orderedTurns, scrollRef]);

  const touchStart = useRef<{ x: number; y: number } | null>(null);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    touchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, []);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (!touchStart.current) return;
    const dx = e.changedTouches[0].clientX - touchStart.current.x;
    const dy = e.changedTouches[0].clientY - touchStart.current.y;
    touchStart.current = null;
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
      const target = e.target as HTMLElement;
      if (!target.closest('button, a, select, input, textarea, [role="button"]')) {
        (document.activeElement as HTMLElement)?.blur?.();
      }
    }
  }, []);

  const launchRows = launchRequests.map((request) => ({
    before: orderedTurns.find(
      (turn) =>
        turn.kind === 'finished' &&
        turn.value.timestamp != null &&
        turn.value.timestamp >= request.createdAt,
    ),
    key: `launch:${request.proposalId}`,
    scope: 'launch',
    value: (
      <SessionLaunchCards
        requests={[request]}
        onUpdate={onLaunchUpdate ?? (() => {})}
        disabled={launchDisabled}
      />
    ),
  }));
  const transcriptRows: ActivityRow<ReactNode>[] = orderedTurns.flatMap(
    (turn): ActivityRow<ReactNode>[] => {
      const renderRows = (): ActivityRow<ReactNode>[] => {
        if (turn.kind === 'context') {
          const item = turn.value;
          return [
            {
              key: `context:${item.deliveryId}:${item.attemptId}`,
              scope: 'context',
              value: (
                <article
                  key={`context:${item.deliveryId}:${item.attemptId}`}
                  className="msg-turn symposium-context-card"
                  style={{ borderLeft: `3px solid ${seatAccentColor(item.recipientSeatId)}` }}
                >
                  <strong>
                    {item.receipt === 'received'
                      ? `Received context: ${item.sourceSeatId ?? 'you'} to ${item.recipientSeatId}`
                      : `Dispatch uncertain for ${item.recipientSeatId}`}
                  </strong>
                  {item.sourceMessageId && (
                    <small>Excerpt from {item.sourceSeatId ?? 'your message'}</small>
                  )}
                  <p>{item.content}</p>
                </article>
              ),
            },
          ];
        }
        if (turn.kind === 'finished') {
          const msg = turn.value;
          if (msg.agentMessage)
            return [
              {
                key: `agent:${msg.messageId}`,
                scope: 'context',
                value: <AgentMessageCard projection={msg.agentMessage} />,
              },
            ];
          if (msg.role === 'user') {
            const textBlock = msg.blocks.find((b) => b.blockType === 'text');
            return [
              {
                key: turnKey(msg.messageId, msg.symposiumProvenance),
                scope: 'user',
                endsTurn: true,
                value: (
                  <>
                    {renderMessageAttribution?.(msg.messageId)}
                    <div
                      className="chat-user-request"
                      data-command-request={msg.messageId}
                      data-reply-source={msg.messageId}
                      tabIndex={-1}
                    >
                      {msg.inReplyTo && quote(msg.inReplyTo)}
                      {withActions(
                        msg,
                        <UserBubble
                          key={turnKey(msg.messageId, msg.symposiumProvenance)}
                          sourceAnchor={sourceAnchor(msg)}
                          text={textBlock?.content}
                          images={msg.images}
                          contextBlocks={msg.contextBlocks}
                          contextInjections={msg.contextInjections}
                          timestamp={msg.timestamp}
                          readAloud={
                            voice?.ttsAvailable
                              ? {
                                  active: speakingBlockId === msg.messageId,
                                  onSpeak: (text) => speakBlock(msg.messageId, text),
                                  onStop: stopBlock,
                                }
                              : undefined
                          }
                        />,
                      )}
                      {!msg.symposiumProvenance &&
                        msg.commandState &&
                        !['running', 'completed', 'ended', 'steered'].includes(
                          msg.commandState,
                        ) && (
                          <div className="chat-command-meta chat-command-meta--user" role="status">
                            {msg.steersMessageId && msg.commandState === 'failed'
                              ? 'Correction not accepted'
                              : commandLabels[msg.commandState]}
                          </div>
                        )}
                    </div>
                    {createdItemCards(msg)}
                    {renderMessageOutcome?.(msg.messageId)}
                    {onShareMessage &&
                      (!shareInActions || !!msg.symposiumProvenance) &&
                      (!canShareMessage || canShareMessage(msg)) && (
                        <MessageShareAction
                          inActions={shareInActions}
                          onShare={() => onShareMessage(msg.messageId, msg.symposiumProvenance)}
                        />
                      )}
                  </>
                ),
              },
            ];
          }
        }
        const streaming = turn.kind === 'streaming';
        const msg = turn.value;
        const blocks: ChatBlock[] =
          turn.kind === 'streaming'
            ? turn.value.blockOrder.flatMap((id) => {
                const block = turn.value.blocks.get(id);
                return block ? [block] : [];
              })
            : turn.value.blocks;
        const ownerKey = `${sessionId ?? 'chat'}:${turnKey(msg.messageId, msg.symposiumProvenance)}`;
        const provenance = msg.symposiumProvenance;
        const speaker = messageSpeaker?.(msg.messageId);
        const attribution = renderMessageAttribution ? (
          renderMessageAttribution(msg.messageId)
        ) : (
          <SeatAttribution provenance={msg.symposiumProvenance} compact={compactAttribution} />
        );
        const scope = JSON.stringify([
          sessionId ?? null,
          speaker?.id,
          provenance?.seatId,
          provenance?.membershipGeneration,
          provenance?.configRevision,
          provenance && 'accountBinding' in provenance ? provenance.accountBinding : null,
        ]);
        // Filter non-visible text before assigning first/last-row controls so
        // speaker attribution and sharing stay attached to retained content.
        const firstVisibleText = blocks.find(
          (block) => block.blockType === 'text' && block.content?.trim(),
        );
        const finished = turn.kind === 'finished' ? turn.value : undefined;
        const actionMessage = finished ?? {
          messageId: msg.messageId,
          role: 'assistant' as const,
          symposiumProvenance: msg.symposiumProvenance,
          blocks,
        };
        const share =
          finished &&
          onShareMessage &&
          (!shareInActions || !!finished.symposiumProvenance) &&
          (!canShareMessage || canShareMessage(finished)) ? (
            <MessageShareAction
              inActions={shareInActions}
              onShare={() => onShareMessage(finished.messageId, finished.symposiumProvenance)}
            />
          ) : null;
        const footer = finished ? (
          <>
            {createdItemCards(finished)}
            {renderMessageOutcome?.(msg.messageId)}
            {share}
          </>
        ) : null;
        const visibleBlocks = blocks.filter(
          (block) => block.blockType !== 'text' || block.content?.trim(),
        );
        const rows = visibleBlocks.map((block, index): ActivityRow<ReactNode> => {
          const progress = progressFor(msg.messageId, msg.symposiumProvenance, block.toolId);
          const keepVisible =
            Boolean(block.rawInput?.nativeSubagentCommandId) ||
            Boolean(progress) ||
            Boolean(telosWorkerReceipt(block, sessionId)) ||
            (!completedWebsiteRead(block) &&
              ['RequestWebAccess', 'mcp__mitzo-web-access__RequestWebAccess'].includes(
                block.toolName ?? '',
              ));
          const bid = block.blockId || `text-${index}`;
          let content: ReactNode;
          if (block.blockType === 'thinking' || block.blockType === 'redacted_thinking') {
            content = (
              <ThinkingBlock
                block={block}
                streaming={streaming}
                defaultExpanded={false}
                autoCollapse={false}
              />
            );
          } else if (block.blockType === 'tool_use') {
            content = progress ? (
              <ProgressWidget items={progress.items} />
            ) : (
              <ToolPill block={block} sessionId={sessionId} showSetupCard={keepVisible} />
            );
          } else {
            content = (
              <TextBubble
                speaker={speaker}
                attribution={speaker ? attribution : undefined}
                sourceAnchor={
                  !streaming &&
                  turn.kind === 'finished' &&
                  block === firstVisibleText &&
                  sourceAnchor(turn.value)
                }
                content={block.content ?? ''}
                streaming={streaming}
                timestamp={turn.kind === 'finished' ? turn.value.timestamp : undefined}
                artifactSessionId={
                  !streaming && messageSessionId ? messageSessionId(msg.messageId) : sessionId
                }
                readAloud={
                  !streaming && voice?.ttsAvailable
                    ? {
                        active: speakingBlockId === bid,
                        onSpeak: (text) => speakBlock(bid, text),
                        onStop: stopBlock,
                      }
                    : undefined
                }
              />
            );
          }
          return {
            key: `${ownerKey}:${bid}`,
            scope,
            attribution,
            speaker,
            requestStatus: msg.replyToMessageId
              ? commandLabels[requests.get(msg.replyToMessageId)?.commandState ?? '']
              : undefined,
            block,
            streaming,
            keepVisible,
            value: (
              <>
                <div
                  data-reply-source={block === firstVisibleText ? msg.messageId : undefined}
                  tabIndex={-1}
                  className={`msg-turn${streaming ? ' msg-turn--streaming' : ''}`}
                >
                  {index === 0 &&
                    !speaker &&
                    (keepVisible || block.blockType === 'text') &&
                    attribution}
                  {block === firstVisibleText && replyLabel(msg)}
                  {block.blockType === 'text'
                    ? withActions(actionMessage, content, !streaming)
                    : content}
                </div>
                {index === visibleBlocks.length - 1 && footer}
              </>
            ),
          };
        });
        if (!rows.length && share)
          rows.push({
            key: `${ownerKey}:share`,
            scope,
            activityControl: true,
            value: (
              <div className="msg-turn">
                <SeatAttribution
                  provenance={msg.symposiumProvenance}
                  compact={compactAttribution}
                />
                {share}
              </div>
            ),
          });
        return rows;
      };
      return [...launchRows.filter((row) => row.before === turn), ...renderRows()];
    },
  );

  // The lifecycle carries the last app message identity. Unknown positions stay
  // explicit at the end rather than being attributed to an invented message.
  const rowsWithCompactions = [...transcriptRows, ...launchRows.filter((row) => !row.before)];
  for (const record of [...compactions].reverse()) {
    let position = -1;
    if (record.afterMessageId)
      for (let index = 0; index < rowsWithCompactions.length; index++) {
        const key = rowsWithCompactions[index].key;
        if (key === record.afterMessageId || key.includes(`:${record.afterMessageId}:`))
          position = index;
      }
    // Its message is probably in a page not loaded yet: show it with that page
    // rather than misplacing it at the end as position-unknown.
    if (record.afterMessageId && position < 0 && earlierMessages) continue;
    const marker = {
      key: `compaction:${record.id}`,
      scope: 'compaction',
      value: <CompactionMarker record={record} positionKnown={position >= 0} />,
    };
    rowsWithCompactions.splice(position < 0 ? rowsWithCompactions.length : position + 1, 0, marker);
  }

  return (
    <>
      <div
        className="chat-messages"
        ref={scrollRef}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        {earlierMessages && <EarlierMessages {...earlierMessages} scrollRoot={scrollRef} />}
        {beforeMessages}
        {!hideEmptyState &&
          messages.length === 0 &&
          !current &&
          Object.keys(currentByMessage).length === 0 &&
          contextItems.length === 0 &&
          !running && <p className="chat-empty">Send a message to start</p>}

        {groupActivityRows(rowsWithCompactions).map((item) =>
          item.type === 'activity' ? (
            <AgentActivity
              key={item.key}
              rows={item.rows}
              sessionId={sessionId}
              replied={item.replied}
            />
          ) : (
            <Fragment key={item.row.key}>{item.row.value}</Fragment>
          ),
        )}
        {afterMessages}
        {replyNotice && <p role="status">{replyNotice}</p>}
        {replyReturn && replyReturn.sessionId === sessionId && (
          <button
            type="button"
            className="chat-reply-return"
            onClick={() => {
              if (replyReturn.reply.isConnected) {
                replyReturn.reply.scrollIntoView({ block: 'center' });
                replyReturn.reply.focus({ preventScroll: true });
              } else setReplyNotice('The reply is no longer loaded in this conversation.');
              setReplyReturn(null);
            }}
          >
            <UiIcon name="undo" size={16} />
            Back to reply
          </button>
        )}
      </div>

      {permission && (
        <PermissionBanner
          key={permission.permId}
          permId={permission.permId}
          sessionId={sessionId ?? permission.sessionId}
          reviewKind={permission.reviewKind}
          recoveryOnly={permission.recoveryOnly}
          questions={permission.questions}
          expiresAt={permission.expiresAt}
          toolName={permission.toolName}
          toolInput={permission.toolInput}
          title={permission.title}
          description={permission.description}
          displayName={permission.displayName}
          tier={permission.tier}
          approvalScope={permission.approvalScope}
          allowSessionGrant={permission.allowSessionGrant}
          sessionGrantDescription={permission.sessionGrantDescription}
          responseError={permission.responseError}
          onRespond={onPermissionRespond}
          onExpire={onPermissionExpire}
        />
      )}
    </>
  );
}
