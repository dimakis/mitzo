import { useMemo } from 'react';
import type {
  CollaborationDelivery,
  CollaborationProgress,
  StreamingMessage,
} from '@mitzo/protocol';
import type { CollaborationProjection } from '@mitzo/client';
import { conversationAuthor, conversationMessages } from '../lib/conversation-presentation';
import { ChatArea, type ChatAreaProps } from './ChatArea';
import { SeatLabel } from './SeatLabel';
import { SeatColorProvider } from './SeatColorProvider';
import './ConversationAgents.css';
import './CollaborationTranscript.css';

type Props = Omit<
  ChatAreaProps,
  | 'sessionId'
  | 'discoverTelosOrigins'
  | 'messages'
  | 'current'
  | 'running'
  | 'permission'
  | 'onPermissionRespond'
  | 'renderMessageAttribution'
  | 'renderMessageOutcome'
> & {
  projection?: CollaborationProjection;
  /** Original authorized rich source, using its ordinary identity and controls. */
  ordinary?: ChatAreaProps;
  names?: Readonly<Record<string, string>>;
  onRefresh?(): void;
  progress?: CollaborationProgress;
} & Partial<Pick<ChatAreaProps, 'current' | 'running' | 'permission' | 'onPermissionRespond'>>;

function receiptLabel(delivery: CollaborationDelivery) {
  if (delivery.purpose === 'reply' && delivery.outcome)
    return {
      completed: 'Reply completed',
      failed: 'Reply failed',
      interrupted: 'Reply stopped',
      uncertain: 'Outcome uncertain · do not resend',
    }[delivery.outcome];
  if (delivery.status === 'uncertain') return 'Outcome uncertain · do not resend';
  if (delivery.purpose === 'context') {
    if (delivery.status === 'pending') return 'Context pending · no response requested';
    return {
      delivered: 'Context accepted',
      queued: 'Context queued',
      failed: 'Context failed',
      unavailable: 'Context unavailable',
    }[delivery.status];
  }
  return {
    pending: 'Prompt pending',
    delivered: 'Prompt accepted',
    queued: 'Prompt queued',
    failed: 'Prompt failed',
    unavailable: 'Prompt unavailable',
  }[delivery.status];
}

/** Actual collaboration schema -> ordinary transcript. This owns no reads, mutations or delivery.
 * Successful bodies remain visible independently of other recipients' receipts or refresh failures.
 */
export function CollaborationTranscript(props: Props) {
  return (
    <SeatColorProvider roster={props.projection?.view.seatOrder}>
      <CollaborationTranscriptContent {...props} />
    </SeatColorProvider>
  );
}

function CollaborationTranscriptContent({
  projection,
  ordinary,
  names = {},
  onRefresh,
  progress,
  afterMessages,
  current = null,
  running = false,
  permission = null,
  onPermissionRespond = () => {},
  ...chat
}: Props) {
  const sourceSessionId = ordinary?.sessionId;
  const sourceMessages = ordinary?.messages;
  const sourceCurrent = ordinary?.current;
  const sourceStreams = ordinary?.currentByMessage;
  // Draft/toolbar updates must not look like transcript updates to ChatArea's
  // follow-scroll effects. Only actual durable or streaming inputs rebuild it.
  const composed = useMemo(() => {
    if (!projection) return;
    const source = {
      sessionId: sourceSessionId,
      messages: sourceMessages,
      current: sourceCurrent,
      currentByMessage: sourceStreams,
    };
    const view = {
      ...projection.view,
      messages: [...(projection.earlierMessages ?? []), ...projection.view.messages],
    };
    // Native start sequence is comparable only within this ordinary source.
    // Completion and reload can deliver the same rows in different array order.
    const sequenced = (source.messages ?? [])
      .filter((row) => row.startedSeq !== undefined)
      .sort((a, b) => a.startedSeq! - b.startedSeq!);
    let nextSequenced = 0;
    const ordinaryMessages = (source.messages ?? []).map((row) =>
      row.startedSeq === undefined ? row : sequenced[nextSequenced++],
    );
    const displayedIds = new Map<string, string>();
    const claimed = new Set<string>();
    // A native user row is the encoded delivery packet, potentially containing
    // several retained operator messages. Its command identifies an echo to hide;
    // it must never replace those messages' bodies or projection identities.
    const commandAnchors = new Map<string, number>();
    const ambiguousCommands = new Set<string>();
    view.messages.forEach((message, index) => {
      if (message.author !== 'operator') return;
      for (const delivery of message.deliveries)
        if (delivery.sessionId === source?.sessionId && delivery.commandId) {
          if (commandAnchors.has(delivery.commandId)) ambiguousCommands.add(delivery.commandId);
          commandAnchors.set(delivery.commandId, index);
        }
    });
    const sourceMatches = (
      sourceIdentity: { conversationId: string; messageId: string; commandId?: string },
      message: { messageId: string; replyToMessageId?: string },
    ) =>
      sourceIdentity.conversationId === sourceSessionId &&
      sourceIdentity.messageId === message.messageId &&
      (!message.replyToMessageId ||
        !sourceIdentity.commandId ||
        sourceIdentity.commandId === message.replyToMessageId);
    const shared = conversationMessages(view).map((projected, index) => {
      const message = view.messages[index];
      const source = message.source;
      const rich = source
        ? ordinaryMessages.find((candidate) => sourceMatches(source, candidate))
        : undefined;
      const id = rich?.messageId ?? projected.messageId;
      displayedIds.set(message.projectionId, id);
      if (rich) claimed.add(rich.messageId);
      return rich
        ? {
            ...rich,
            ...(projected.inReplyTo
              ? { inReplyTo: projected.inReplyTo, replyToMessageId: projected.replyToMessageId }
              : {}),
          }
        : projected;
    });
    // Source finalization and shared reconciliation arrive independently. Place
    // unreconciled source rows after their exact shared command (and preceding
    // source rows), never ahead of the prompt as an assumed historical prefix.
    const sharedPositions = new Map(shared.map((message, index) => [message.messageId, index]));
    const sourceRows = new Map<number, typeof ordinaryMessages>();
    let anchor = -1;
    for (const message of ordinaryMessages) {
      const commandAnchor = commandAnchors.get(
        message.role === 'user' ? message.messageId : (message.replyToMessageId ?? ''),
      );
      if (commandAnchor !== undefined) anchor = Math.max(anchor, commandAnchor);
      if (claimed.has(message.messageId)) {
        anchor = Math.max(anchor, sharedPositions.get(message.messageId)!);
      } else if (!(message.role === 'user' && commandAnchor !== undefined)) {
        const rows = sourceRows.get(anchor) ?? [];
        rows.push(message);
        sourceRows.set(anchor, rows);
      }
    }
    const integratedMessages = [
      ...(sourceRows.get(-1) ?? []),
      ...shared.flatMap((message, index) => [message, ...(sourceRows.get(index) ?? [])]),
    ];
    const messages = new Map(
      view.messages.map((message) => [displayedIds.get(message.projectionId)!, message]),
    );
    const live =
      progress?.collaborationId === view.collaborationId &&
      progress.membershipRevision === view.membershipRevision
        ? progress
        : undefined;
    const streams: Record<string, StreamingMessage> = { ...source?.currentByMessage };
    if (source.current) streams[source.current.messageId] = source.current;
    for (const [id, stream] of Object.entries(streams)) {
      if (
        ordinaryMessages.some(
          (message) =>
            message.messageId === stream.messageId &&
            message.replyToMessageId === stream.replyToMessageId,
        ) ||
        view.messages.some((message) => message.source && sourceMatches(message.source, stream))
      )
        delete streams[id];
    }
    const liveSource = (reply: CollaborationProgress['replies'][number]) => ({
      conversationId: reply.sessionId,
      messageId: reply.sourceMessageId,
      commandId:
        view.messages
          .flatMap((message) => message.deliveries)
          .find(
            (delivery) =>
              delivery.deliveryId === reply.deliveryId && delivery.sessionId === reply.sessionId,
          )?.commandId ?? undefined,
    });
    const liveReplies =
      live?.replies.filter(
        (reply) =>
          view.participantSessionIds.includes(reply.sessionId) &&
          !view.unavailableParticipantSessionIds.includes(reply.sessionId) &&
          !ordinaryMessages.some((message) => sourceMatches(liveSource(reply), message)) &&
          !view.messages.some(
            (message) =>
              message.replyToDeliveryId === reply.deliveryId &&
              message.source?.conversationId === reply.sessionId &&
              message.source.messageId === reply.sourceMessageId,
          ),
      ) ?? [];
    for (const reply of liveReplies) {
      const rich = Object.values(streams).find((stream) =>
        sourceMatches(liveSource(reply), stream),
      );
      if (rich) {
        displayedIds.set(reply.projectionId, rich.messageId);
        continue;
      }
      const blockId = `${reply.projectionId}:text`;
      const origin = view.messages.find((message) =>
        message.deliveries.some((delivery) => delivery.deliveryId === reply.deliveryId),
      );
      streams[reply.projectionId] = {
        messageId: reply.projectionId,
        ...(origin ? { replyToMessageId: origin.projectionId } : {}),
        blocks: new Map([
          [blockId, { blockId, blockType: 'text', content: reply.text, done: false }],
        ]),
        blockOrder: [blockId],
      };
    }
    // Interleave native live rows with their own native start sequence. Shared
    // projection sequences are a different domain and never enter that comparison.
    const messageOrder = integratedMessages.map((message) => message.messageId);
    const nativeRows = [
      ...ordinaryMessages,
      ...Object.values(source.currentByMessage ?? {}),
      ...(source.current ? [source.current] : []),
    ]
      .filter((row) => row.startedSeq !== undefined)
      .sort((a, b) => a.startedSeq! - b.startedSeq!);
    for (const stream of Object.values(streams)) {
      const native = nativeRows.findIndex((row) => row.messageId === stream.messageId);
      const following =
        native >= 0
          ? nativeRows.slice(native + 1).find((row) => messageOrder.includes(row.messageId))
          : undefined;
      if (following)
        messageOrder.splice(messageOrder.indexOf(following.messageId), 0, stream.messageId);
      else {
        const previous =
          native >= 0
            ? nativeRows
                .slice(0, native)
                .reverse()
                .find((row) => messageOrder.includes(row.messageId))
            : undefined;
        const commandAnchor = commandAnchors.get(stream.replyToMessageId ?? '');
        const replyAnchorId =
          commandAnchor !== undefined ? shared[commandAnchor].messageId : stream.replyToMessageId;
        const position = (id: string | undefined) =>
          id ? messageOrder.indexOf(displayedIds.get(id) ?? id) : -1;
        // A preceding native row orders live output among native history, but a
        // reply can never be placed above the exact prompt it answers.
        const anchorPosition = Math.max(position(previous?.messageId), position(replyAnchorId));
        messageOrder.splice(
          anchorPosition < 0 ? messageOrder.length : anchorPosition + 1,
          0,
          stream.messageId,
        );
      }
    }
    return {
      view,
      ordinaryMessages,
      displayedIds,
      integratedMessages,
      messages,
      live,
      streams,
      liveReplies,
      messageOrder,
      aliases: Object.fromEntries([
        ...[...commandAnchors]
          .filter(([command]) => !ambiguousCommands.has(command))
          .map(([command, index]) => [command, shared[index].messageId] as const),
        ...displayedIds,
        ...view.messages
          .filter((message) => message.source && message.source.conversationId === sourceSessionId)
          .map(
            (message) =>
              [message.source!.messageId, displayedIds.get(message.projectionId)!] as const,
          ),
        ...view.messages.map((m) => [m.messageId, displayedIds.get(m.projectionId)!] as const),
      ]),
    };
  }, [projection, sourceSessionId, sourceMessages, sourceCurrent, sourceStreams, progress]);
  // Keep the same ChatArea mounted before and after the first shared participant.
  if (!projection || !composed)
    return (
      <ChatArea
        {...(ordinary ?? { ...chat, messages: [] })}
        current={current}
        running={running}
        permission={permission}
        onPermissionRespond={onPermissionRespond}
        afterMessages={afterMessages}
      />
    );
  const {
    view,
    ordinaryMessages,
    displayedIds,
    integratedMessages,
    messages,
    live,
    streams,
    liveReplies,
  } = composed;
  const name = (id: string) => {
    const label = names[id] || `Agent · ${id}`;
    return names[id] &&
      Object.values(names).filter((other) => other.toLowerCase() === label.toLowerCase()).length > 1
      ? `${label} · ${id}`
      : label;
  };
  return (
    <ChatArea
      {...chat}
      discoverTelosOrigins={ordinary ? undefined : false}
      sessionId={ordinary?.sessionId ?? view.collaborationId}
      preserveMessageOrder
      messageOrder={composed.messageOrder}
      messageSessionId={(id) => messages.get(id)?.source?.conversationId ?? ordinary?.sessionId}
      messages={integratedMessages}
      messageAliases={composed.aliases}
      onShareMessage={
        chat.onShareMessage
          ? (id, provenance) => chat.onShareMessage?.(messages.get(id)?.messageId ?? id, provenance)
          : undefined
      }
      canShareMessage={(message) =>
        chat.canShareMessage
          ? chat.canShareMessage(message)
          : !!messages.get(message.messageId)?.text.trim()
      }
      current={null}
      currentByMessage={streams}
      running={running}
      permission={permission}
      onPermissionRespond={onPermissionRespond}
      messageSpeaker={(id) => {
        const message = messages.get(id);
        const liveReply = liveReplies.find(
          (reply) => (displayedIds.get(reply.projectionId) ?? reply.projectionId) === id,
        );
        const source = ordinaryMessages.find((m) => m.messageId === id);
        const sessionId =
          liveReply?.sessionId ??
          (message && conversationAuthor(message)
            ? conversationAuthor(message)
            : source?.role === 'assistant' || streams[id]
              ? ordinary?.sessionId
              : undefined);
        return sessionId ? { id: sessionId, name: name(sessionId) } : undefined;
      }}
      renderMessageAttribution={(id) => {
        const message = messages.get(id);
        const streaming = liveReplies.find(
          (reply) => (displayedIds.get(reply.projectionId) ?? reply.projectionId) === id,
        );
        const original =
          ordinaryMessages.some((message) => message.messageId === id) || !!streams[id];
        if (!streaming && (!message || !conversationAuthor(message)))
          return original &&
            ordinary?.sessionId &&
            ordinaryMessages.find((m) => m.messageId === id)?.role !== 'user' ? (
            <strong className="chat-seat-attribution">
              <SeatLabel seatId={ordinary.sessionId} name={name(ordinary.sessionId)} />
            </strong>
          ) : null;
        const sessionId = streaming?.sessionId ?? conversationAuthor(message!)!;
        const origin = view.messages.find((prompt) =>
          prompt.deliveries.some(
            (delivery) =>
              delivery.deliveryId === (streaming?.deliveryId ?? message?.replyToDeliveryId) &&
              delivery.sessionId === sessionId &&
              delivery.purpose === 'reply',
          ),
        );
        const settings = origin?.settings[sessionId];
        return (
          <details className="conversation-message-provenance">
            <summary
              className="chat-seat-attribution"
              aria-label={`Message details for ${name(sessionId)}`}
            >
              <strong>
                <SeatLabel seatId={sessionId} name={name(sessionId)} />
              </strong>
            </summary>
            <div className="conversation-message-provenance-details">
              <span>Session {sessionId}</span>
              {message?.origin && (
                <span>
                  Agent-authored · Authorized by operator · Request {message.origin.requestId}
                </span>
              )}
              <span>
                {settings
                  ? `${settings.binding.account.accountId} · ${settings.selection.model}`
                  : 'Original account and model not retained in this page'}
              </span>
            </div>
          </details>
        );
      }}
      renderMessageOutcome={(id) => {
        const message = messages.get(id);
        if (!message?.deliveries.length) return null;
        const readers = message.readers.filter((reader) => !message.responders.includes(reader));
        const failed = message.deliveries.filter(
          (delivery) =>
            delivery.purpose === 'reply' &&
            (delivery.outcome === 'failed' || ['failed', 'unavailable'].includes(delivery.status)),
        ).length;
        return (
          <details
            className="conversation-delivery-details"
            data-message-deliveries={message.projectionId}
          >
            <summary>
              {[
                message.responders.length ? `To ${message.responders.map(name).join(', ')}` : '',
                readers.length ? `Context for ${readers.map(name).join(', ')}` : '',
                failed
                  ? `${failed} ${failed === 1 ? 'recipient needs' : 'recipients need'} attention`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </summary>
            <ul>
              {message.deliveries.map((delivery) => (
                <li key={delivery.deliveryId}>
                  <strong>{name(delivery.sessionId)}</strong>
                  <span>{receiptLabel(delivery)}</span>
                  {delivery.reason && <span>{delivery.reason}</span>}
                </li>
              ))}
            </ul>
          </details>
        );
      }}
      afterMessages={
        <>
          {live?.refusals.map((refusal) => (
            <p role="alert" key={refusal.deliveryId}>
              {name(refusal.sessionId)}:{' '}
              {refusal.code === 'capacity_refused'
                ? 'The live reply is too large to display. Check the original request.'
                : refusal.code === 'reply_projection_failed'
                  ? 'A finished reply could not be added to this conversation. Open the agent’s own chat to read it.'
                  : 'The live reply could not be verified. Check the original request.'}
            </p>
          ))}
          {view.hasEarlierMessages && !projection.historyComplete && (
            <p className="conversation-replay-status">
              Earlier messages are outside this retained page.
            </p>
          )}
          {projection.needsRefresh && (
            <div className="conversation-replay-status" role="status">
              <p>
                Refresh this conversation to check its latest state. Retained replies stay here.
              </p>
              {onRefresh && (
                <button type="button" className="home-secondary" onClick={onRefresh}>
                  Refresh conversation
                </button>
              )}
            </div>
          )}
          {afterMessages}
        </>
      }
    />
  );
}
