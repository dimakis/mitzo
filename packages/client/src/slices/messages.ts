/**
 * Messages slice — pure state management for chat messages.
 *
 * Extracted from frontend/src/hooks/useChatMessages.ts.
 * Framework-agnostic: no React, no hooks, no DOM.
 */

import type {
  FinishedMessage,
  SourceSnapshot,
  FinishedBlock,
  StreamingMessage,
  StreamingBlock,
  PermissionRequest,
  RawToolInput,
  BlockType,
  StreamingSubagentState,
  FinishedSubagentState,
  ToolResultImage,
  ClientSessionState,
  SymposiumProvenance,
} from '@mitzo/protocol';
import { messageIdentity } from '../message-identity.js';
import { agentMessageTranscriptRow, sameBackgroundTask } from '@mitzo/protocol';
import { isWaitingPrompt, waitedPromptPosition } from '@mitzo/protocol';
import {
  projectMessageRetractions,
  retractToolResult,
  type MessageRetraction,
} from '@mitzo/protocol';
import {
  interruptUnansweredToolBlocks,
  splitContextPrompt,
  type ContextInjection,
} from '@mitzo/protocol';

function sameInjections(left: ContextInjection[] | undefined, right: ContextInjection[]) {
  return (
    left?.length === right.length &&
    left.every(
      (item, index) =>
        item.name === right[index].name &&
        item.source === right[index].source &&
        item.content === right[index].content,
    )
  );
}

/** History can repair missed receipts without replacing a newer live transition. */
export function mergeAgentMessageReceipt(
  live: FinishedMessage | undefined,
  durable: FinishedMessage,
): Pick<FinishedMessage, 'agentMessage' | 'agentMessageSeq'> {
  const selected =
    !durable.agentMessage ||
    (live?.agentMessage && (live.agentMessageSeq ?? -1) > (durable.agentMessageSeq ?? -1))
      ? live
      : durable;
  return selected?.agentMessage
    ? { agentMessage: selected.agentMessage, agentMessageSeq: selected.agentMessageSeq }
    : {};
}

function projectUserContext(message: FinishedMessage): FinishedMessage {
  if (message.role !== 'user') return message;
  const textBlock = message.blocks.find((block) => block.blockType === 'text');
  const context = textBlock && splitContextPrompt(textBlock.content);
  if (!context) return message;
  return {
    ...message,
    contextInjections: context.injections,
    contextBlocks: context.injections.map((item) => item.name),
    blocks: message.blocks.map((block) =>
      block === textBlock ? { ...block, content: context.text } : block,
    ),
  };
}

// ─── State ───────────────────────────────────────────────────────────────────

export interface ActiveWorktree {
  repoName: string;
  path: string;
}

export interface BootSourceMeta {
  path: string;
  kind: string;
}

export interface SectionMeta {
  source: string;
  heading: string;
  tokens: number;
  content: string;
}

export interface BootContextMeta {
  receipt?: import('@mitzo/protocol').AgentContextReceipt;
  source: 'contexgin' | 'local-fallback' | 'sandbox';
  sourceCount: number;
  tokenCount: number;
  tokenBudget: number;
  sources: BootSourceMeta[];
  included: SectionMeta[];
  trimmed: SectionMeta[];
  fullMarkdown?: string;
}

export interface MessagesState {
  messageRetractions?: MessageRetraction[];
  replySources?: Record<string, string>;
  userReplies?: Record<string, import('@mitzo/protocol').MessageReplyContext>;
  nativeCommands?: boolean;
  commandStates?: Record<string, import('@mitzo/protocol').CommandState>;
  commandStateSequences?: Record<string, number>;
  messages: FinishedMessage[];
  current: StreamingMessage | null;
  /** Simultaneous attributed seat turns, keyed by seat, generation, and provider message ID. */
  currentByMessage: Record<string, StreamingMessage>;
  /** A wire event could not be safely applied; transport must request a resync. */
  resyncRequired: boolean;
  running: boolean;
  permission: PermissionRequest | null;
  permissionQueue?: PermissionRequest[];
  branch: string | null;
  isWorktree: boolean;
  wtId: string | null;
  activeWorktrees: ActiveWorktree[];
  sessionContext: string | null;
  bootContext: BootContextMeta | null;
}

export const INITIAL_MESSAGES_STATE: MessagesState = {
  messages: [],
  current: null,
  currentByMessage: {},
  resyncRequired: false,
  running: false,
  permission: null,
  branch: null,
  isWorktree: false,
  wtId: null,
  activeWorktrees: [],
  sessionContext: null,
  bootContext: null,
};

// ─── Actions ─────────────────────────────────────────────────────────────────

type MessagesCoreAction =
  | ({ type: 'MESSAGE_RETRACTED' } & MessageRetraction)
  | { type: 'REPLY_SOURCE'; messageId: string; replyToMessageId: string; seq?: number }
  | {
      type: 'COMMAND_STATE';
      messageId: string;
      seq?: number;
      commandState: import('@mitzo/protocol').CommandState;
      behindTurn?: boolean;
    }
  | { type: 'COMMAND_EDITED'; messageId: string; text: string; seq?: number }

  // v2 content events
  | { type: 'MESSAGE_START'; messageId: string; startedSeq?: number }
  | {
      type: 'BLOCK_START';
      messageId: string;
      blockId: string;
      blockType: BlockType;
      toolName?: string;
    }
  | { type: 'BLOCK_DELTA'; messageId: string; blockId: string; blockType: BlockType; delta: string }
  | {
      type: 'BLOCK_END';
      messageId: string;
      blockId: string;
      blockType: BlockType;
      toolName?: string;
      toolId?: string;
      input?: string;
      rawInput?: RawToolInput;
    }
  | {
      type: 'TOOL_RESULT';
      toolId: string;
      result: string;
      isError: boolean;
      images?: ToolResultImage[];
    }
  | { type: 'MESSAGE_END'; messageId: string; sessionId?: string }
  | { type: 'SESSION_END'; sessionId?: string }
  // Subagent events
  | {
      type: 'SUBAGENT_START';
      parentBlockId: string;
      subagentMessageId: string;
      backgroundTask?: import('@mitzo/protocol').BackgroundTaskObservation;
    }
  | {
      type: 'SUBAGENT_BLOCK_START';
      parentBlockId: string;
      blockId: string;
      blockType: BlockType;
      toolName?: string;
    }
  | { type: 'SUBAGENT_BLOCK_DELTA'; parentBlockId: string; blockId: string; delta: string }
  | {
      type: 'SUBAGENT_BLOCK_END';
      parentBlockId: string;
      blockId: string;
      toolName?: string;
      toolId?: string;
      input?: string;
      rawInput?: RawToolInput;
    }
  | {
      type: 'SUBAGENT_TOOL_RESULT';
      parentBlockId: string;
      toolId: string;
      result: string;
      isError: boolean;
      images?: ToolResultImage[];
    }
  | {
      type: 'SUBAGENT_END';
      stopReason?: 'process_restart';
      parentBlockId: string;
      status?: import('@mitzo/protocol').SubagentStatus;
      diagnostic?: import('@mitzo/protocol').SubagentDiagnostic;
      summary?: string;
      usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
      };
    }
  // Reattach snapshot
  | {
      type: 'MESSAGE_SNAPSHOT';
      messageId: string;
      replyToMessageId?: string;
      startedSeq?: number;
      blocks: FinishedBlock[];
    }
  // Session / UI lifecycle
  | { type: 'ERROR'; error: string; retainedFailureSeq?: number }
  | { type: 'CONTROL_REJECTED'; error: string; clientMsgId?: string; retainedFailureSeq?: number }
  | { type: 'SESSION_INFO'; branch: string; isWorktree: boolean; wtId?: string }
  | {
      type: 'USER_SEND';
      text: string;
      clientMsgId: string;
      images?: string[];
      contextBlocks?: string[];
      sourceSnapshots?: SourceSnapshot[];
      /** Handed to the server's durable queue, so a running turn makes it wait. */
      queueHandoff?: boolean;
    }
  | { type: 'SESSION_STATE_CHANGED'; state: ClientSessionState }
  | { type: 'CONNECTION_LOST' }
  | { type: 'PERMISSION_REQUEST'; payload: PermissionRequest }
  | { type: 'PERMISSION_REJECTED'; permId: string; error: string }
  | { type: 'PERMISSION_RESPONDING'; permId: string }
  | { type: 'PERMISSION_TIMEOUT'; permId: string }
  | { type: 'PERMISSION_SNAPSHOT'; permissions: PermissionRequest[] }
  | { type: 'CLEAR_PERMISSIONS' }
  | { type: 'RESTORE'; messages: FinishedMessage[]; interrupted?: boolean }
  | {
      type: 'AGENT_MESSAGE';
      projection: import('@mitzo/protocol').AgentMessageProjection;
      seq: number;
    }
  | {
      type: 'USER_MESSAGE_RECEIVED';
      messageId: string;
      steersMessageId?: string;
      startedSeq?: number;
      text: string;
      images?: string[];
      contextBlocks?: string[];
      sourceSnapshots?: SourceSnapshot[];
    }
  | { type: 'WORKTREE_OPENED'; repoName: string; path: string }
  | { type: 'NATIVE_COMMAND_RESULT'; command: string; content: string }
  | { type: 'SET_SESSION_CONTEXT'; context: string }
  | { type: 'SET_BOOT_CONTEXT'; bootContext: BootContextMeta }
  | {
      type: 'MESSAGE_REPLY';
      messageId: string;
      context: import('@mitzo/protocol').MessageReplyContext;
    }
  | { type: 'CLEAR' };

export type MessagesAction = MessagesCoreAction & {
  backgroundTask?: import('@mitzo/protocol').BackgroundTaskObservation;
  subagentEventSeq?: number;
  symposiumProvenance?: SymposiumProvenance;
  /** Optional parent turn identity for seat-scoped tool and subagent events. */
  attributedMessageId?: string;
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Narrow a block's subagent to StreamingSubagentState, or null if already finished. */
function getStreamingSubagent(block: StreamingBlock): StreamingSubagentState | null {
  const sub = block.subagent;
  if (!sub || (sub.status && ['completed', 'failed', 'cancelled'].includes(sub.status)))
    return null;
  if ('blockOrder' in sub) return sub;
  if (sub.status !== 'running' && sub.status !== 'unavailable') return null;
  return {
    ...sub,
    running: true,
    blocks: new Map(sub.blocks.map((nested) => [nested.blockId, { ...nested, done: true }])),
    blockOrder: sub.blocks.map((nested) => nested.blockId),
  };
}

function finishSubagent(
  sub: StreamingSubagentState | FinishedSubagentState,
): FinishedSubagentState {
  // Already finished (SUBAGENT_END already fired)
  if (Array.isArray(sub.blocks)) return sub as FinishedSubagentState;

  // Still streaming — convert Map<string, StreamingBlock> to FinishedBlock[]
  const streaming = sub as StreamingSubagentState;
  return {
    messageId: streaming.messageId,
    ...(streaming.stopReason ? { stopReason: streaming.stopReason } : {}),
    ...(streaming.backgroundTask ? { backgroundTask: streaming.backgroundTask } : {}),
    ...(streaming.lastEventSeq !== undefined ? { lastEventSeq: streaming.lastEventSeq } : {}),
    status: streaming.status ?? 'running',
    ...(streaming.diagnostic ? { diagnostic: streaming.diagnostic } : {}),
    ...(streaming.summary ? { summary: streaming.summary } : {}),
    ...(streaming.usage ? { usage: streaming.usage } : {}),
    blocks: streaming.blockOrder
      .map((blockId) => streaming.blocks.get(blockId))
      .filter((b): b is StreamingBlock => b != null)
      .map((b) => ({
        blockId: b.blockId,
        blockType: b.blockType,
        content: b.content,
        toolName: b.toolName,
        toolId: b.toolId,
        toolInput: b.toolInput,
        rawInput: b.rawInput,
        toolResult: b.toolResult,
        toolResultImages: b.toolResultImages,
        toolError: b.toolError,
        ...(b.toolInterrupted !== undefined ? { toolInterrupted: b.toolInterrupted } : {}),
      })),
  };
}

export function finishCurrent(current: StreamingMessage): FinishedMessage {
  const blocks: FinishedBlock[] = current.blockOrder.map((blockId) => {
    const b = current.blocks.get(blockId)!;
    return {
      blockId: b.blockId,
      blockType: b.blockType,
      content: b.content,
      toolName: b.toolName,
      toolId: b.toolId,
      toolInput: b.toolInput,
      rawInput: b.rawInput,
      toolResult: b.toolResult,
      toolResultImages: b.toolResultImages,
      toolError: b.toolError,
      ...(b.toolInterrupted !== undefined ? { toolInterrupted: b.toolInterrupted } : {}),
      subagent: b.subagent ? finishSubagent(b.subagent) : undefined,
    };
  });
  return {
    messageId: current.messageId,
    ...(current.replyToMessageId ? { replyToMessageId: current.replyToMessageId } : {}),
    role: 'assistant',
    blocks,
    timestamp: Date.now(),
    ...(current.startedSeq !== undefined ? { startedSeq: current.startedSeq } : {}),
    ...(current.symposiumProvenance ? { symposiumProvenance: current.symposiumProvenance } : {}),
  };
}

/** Insert a sequenced turn before later durable turns, preserving legacy array order. */
function insertByStartedSeq(
  messages: FinishedMessage[],
  message: FinishedMessage,
): FinishedMessage[] {
  const index =
    message.startedSeq === undefined
      ? -1
      : messages.findIndex(
          (existing) =>
            existing.startedSeq !== undefined && existing.startedSeq > message.startedSeq!,
        );
  const result = [...messages];
  result.splice(index < 0 ? result.length : index, 0, message);
  return result;
}

/** Move a prompt that waited behind another turn to where its own turn starts.
 * The server projection applies the same rule, so a reload keeps this order. */
function placeStartedPrompt(
  previous: MessagesState,
  action: { messageId: string; commandState: string; seq?: number },
  messages: FinishedMessage[],
): FinishedMessage[] {
  if (action.commandState !== 'running' || action.seq === undefined) return messages;
  const waiting = previous.messages.find((message) => message.messageId === action.messageId);
  if (!waiting?.queuedBehindTurn || !isWaitingPrompt(waiting)) return messages;
  const position = waitedPromptPosition(waiting.startedSeq, action.seq, [
    ...previous.messages,
    previous.current,
  ]);
  const started = messages.find((message) => message.messageId === action.messageId);
  if (position === undefined || !started) return messages;
  return insertByStartedSeq(
    messages.filter((message) => message !== started),
    { ...started, startedSeq: position },
  );
}

export function patchToolResult(
  messages: FinishedMessage[],
  current: StreamingMessage | null,
  toolId: string,
  result: string,
  isError: boolean,
  images?: ToolResultImage[],
): { messages: FinishedMessage[]; current: StreamingMessage | null } {
  const imgPatch = images && images.length > 0 ? { toolResultImages: images } : {};
  // Check current first (tool result may arrive before message_end in edge cases).
  if (current) {
    for (const block of current.blocks.values()) {
      if (block.toolId === toolId) {
        const newBlocks = new Map(current.blocks);
        newBlocks.set(block.blockId, {
          ...block,
          toolResult: result,
          toolError: isError,
          ...imgPatch,
        });
        return { messages, current: { ...current, blocks: newBlocks } };
      }
    }
  }
  // Search finished messages.
  const newMessages = messages.map((msg) => {
    const idx = msg.blocks.findIndex((b) => b.toolId === toolId);
    if (idx === -1) return msg;
    const newBlocks = [...msg.blocks];
    newBlocks[idx] = { ...newBlocks[idx], toolResult: result, toolError: isError, ...imgPatch };
    return { ...msg, blocks: newBlocks };
  });
  return { messages: newMessages, current };
}

// ─── Reducer ─────────────────────────────────────────────────────────────────

function provenanceFields(value: SymposiumProvenance): unknown[] {
  const legacy = [
    value.seatId,
    value.configRevision,
    value.membershipGeneration,
    value.accountProfileRevision,
    value.seatProfileRevision,
    value.contextGrantRevision,
    value.authorityGrantRevision,
    value.isolationDomainId,
    value.isolationDomainRevision,
  ];
  if (!('version' in value) || value.version !== 2) return [1, ...legacy];
  return [
    2,
    ...legacy,
    value.seatLabel,
    value.seatRole,
    value.capturedAt,
    value.accountBinding.accountId,
    value.accountBinding.accountLabel,
    value.accountBinding.provider,
    value.accountBinding.model,
    value.accountBinding.profileRevision,
    value.reasoningEffort,
    value.profileBinding.profileId,
    value.profileBinding.profileRevision,
    value.contextGrant.grantId,
    value.contextGrant.revision,
    value.authorityGrant.grantId,
    value.authorityGrant.revision,
  ];
}

function sameProvenance(a: SymposiumProvenance, b: SymposiumProvenance): boolean {
  return JSON.stringify(provenanceFields(a)) === JSON.stringify(provenanceFields(b));
}

function refuseAttributedEvent(state: MessagesState): MessagesState {
  return state.resyncRequired ? state : { ...state, resyncRequired: true };
}

function projectTerminalTools(
  state: MessagesState,
  provenance?: SymposiumProvenance,
): MessagesState {
  let changed = false;
  const messages = state.messages.map((message) => {
    if (
      provenance &&
      (!message.symposiumProvenance || !sameProvenance(message.symposiumProvenance, provenance))
    )
      return message;
    const blocks = interruptUnansweredToolBlocks(message.blocks);
    if (blocks === message.blocks) return message;
    changed = true;
    return { ...message, blocks };
  });
  return changed ? { ...state, messages } : state;
}

function reduceAttributed(state: MessagesState, action: MessagesAction): MessagesState {
  const provenance = action.symposiumProvenance!;
  const active = state.currentByMessage;
  const messageId = 'messageId' in action ? action.messageId : action.attributedMessageId;
  const key = messageId ? messageIdentity(messageId, provenance) : undefined;
  if (action.type === 'MESSAGE_START') {
    const prior = active[key!];
    if (prior) {
      return prior.symposiumProvenance && sameProvenance(prior.symposiumProvenance, provenance)
        ? state
        : refuseAttributedEvent(state);
    }
    const finished = state.messages.find(
      (message) => messageIdentity(message.messageId, message.symposiumProvenance) === key,
    );
    if (finished) {
      return finished.symposiumProvenance &&
        sameProvenance(finished.symposiumProvenance, provenance)
        ? state
        : refuseAttributedEvent(state);
    }
    if (
      Object.values(active).some(
        (current) =>
          current.symposiumProvenance?.seatId === provenance.seatId &&
          current.symposiumProvenance.membershipGeneration === provenance.membershipGeneration,
      )
    ) {
      return refuseAttributedEvent(state);
    }
    return {
      ...state,
      currentByMessage: {
        ...active,
        [key!]: {
          messageId: action.messageId,
          startedSeq: action.startedSeq,
          symposiumProvenance: provenance,
          blocks: new Map(),
          blockOrder: [],
        },
      },
    };
  }

  let toolCurrent: StreamingMessage | undefined;
  if (action.type === 'TOOL_RESULT') {
    const liveMatches = Object.values(active).flatMap((candidate) =>
      candidate.symposiumProvenance &&
      sameProvenance(candidate.symposiumProvenance, provenance) &&
      (!messageId || candidate.messageId === messageId)
        ? [...candidate.blocks.values()]
            .filter((block) => block.toolId === action.toolId)
            .map(() => candidate)
        : [],
    );
    const finishedMatches = state.messages.flatMap((candidate, index) =>
      candidate.symposiumProvenance &&
      sameProvenance(candidate.symposiumProvenance, provenance) &&
      (!messageId || candidate.messageId === messageId)
        ? candidate.blocks.filter((block) => block.toolId === action.toolId).map(() => index)
        : [],
    );
    if (liveMatches.length + finishedMatches.length !== 1) return refuseAttributedEvent(state);
    if (finishedMatches.length === 1) {
      const index = finishedMatches[0];
      const existing = state.messages[index];
      const patched = patchToolResult(
        [existing],
        null,
        action.toolId,
        action.result,
        action.isError,
        action.images,
      ).messages[0];
      const messages = [...state.messages];
      messages[index] = patched;
      return { ...state, messages };
    }
    toolCurrent = liveMatches[0];
  }

  let current: StreamingMessage | undefined;
  if (messageId) {
    current = active[key!];
  } else if (action.type === 'TOOL_RESULT') {
    current = toolCurrent;
  } else if ('parentBlockId' in action) {
    const candidates = Object.values(active).filter(
      (candidate) =>
        candidate.symposiumProvenance &&
        sameProvenance(candidate.symposiumProvenance, provenance) &&
        candidate.blocks.has(action.parentBlockId),
    );
    if (candidates.length > 1) return refuseAttributedEvent(state);
    current = candidates[0];
  } else if (action.type === 'SESSION_END') {
    const candidates = Object.values(active).filter(
      (candidate) =>
        candidate.symposiumProvenance && sameProvenance(candidate.symposiumProvenance, provenance),
    );
    if (candidates.length > 1) return refuseAttributedEvent(state);
    current = candidates[0];
  }

  if (action.type === 'MESSAGE_SNAPSHOT') {
    const finished = state.messages.find(
      (message) => messageIdentity(message.messageId, message.symposiumProvenance) === key,
    );
    if (finished) {
      return finished.symposiumProvenance &&
        sameProvenance(finished.symposiumProvenance, provenance)
        ? state
        : refuseAttributedEvent(state);
    }
    if (
      !current &&
      Object.values(active).some(
        (candidate) =>
          candidate.symposiumProvenance?.seatId === provenance.seatId &&
          candidate.symposiumProvenance.membershipGeneration === provenance.membershipGeneration,
      )
    )
      return refuseAttributedEvent(state);
    if (current?.symposiumProvenance && !sameProvenance(current.symposiumProvenance, provenance))
      return refuseAttributedEvent(state);
  } else if (!current) {
    // Replayed terminal events for an already restored message are harmless.
    if (
      action.type === 'MESSAGE_END' &&
      state.messages.some(
        (message) =>
          messageIdentity(message.messageId, message.symposiumProvenance) === key &&
          message.symposiumProvenance &&
          sameProvenance(message.symposiumProvenance, provenance),
      )
    )
      return state;
    if (
      action.type === 'SESSION_END' &&
      !Object.values(active).some(
        (candidate) =>
          candidate.symposiumProvenance?.seatId === provenance.seatId &&
          candidate.symposiumProvenance.membershipGeneration === provenance.membershipGeneration,
      ) &&
      state.messages.some(
        (message) =>
          message.symposiumProvenance && sameProvenance(message.symposiumProvenance, provenance),
      )
    )
      return state;
    return refuseAttributedEvent(state);
  } else if (
    !current.symposiumProvenance ||
    !sameProvenance(current.symposiumProvenance, provenance)
  ) {
    return refuseAttributedEvent(state);
  }

  // The existing one-turn reducer owns block/subagent semantics. Run it on the
  // selected seat turn, then restore the ordinary chat adapter unchanged.
  const scoped = reduceLegacyMessages({ ...state, current: current ?? null }, action);
  const currentByMessage = { ...active };
  if (scoped.current) {
    currentByMessage[messageIdentity(scoped.current.messageId, provenance)] = {
      ...scoped.current,
      symposiumProvenance: provenance,
    };
  } else if (current) {
    delete currentByMessage[messageIdentity(current.messageId, provenance)];
  }
  return {
    ...scoped,
    current: state.current,
    currentByMessage,
    // A seat terminal does not make another seat or the conversation idle.
    running: action.type === 'SESSION_END' ? state.running : scoped.running,
  };
}

export function messagesReducer(state: MessagesState, action: MessagesAction): MessagesState {
  if (action.type === 'MESSAGE_RETRACTED') {
    if (action.symposiumProvenance) return refuseAttributedEvent(state);
    const previous = state.messageRetractions ?? [];
    if (previous.some((r) => r.messageId === action.messageId && r.toolId === action.toolId))
      return state;
    // Keep receipts with this conversation's message identities, including across
    // a stale REST restore. CLEAR drops both; a restore cannot resurrect output.
    state = {
      ...state,
      messageRetractions: [
        ...previous,
        { messageId: action.messageId, ...(action.toolId ? { toolId: action.toolId } : {}) },
      ],
    };
  }
  const next = reduceMessages(state, action);
  const retractions = next.messageRetractions;
  if (!retractions?.length) return next;
  let current = next.current;
  if (current && !current.symposiumProvenance) {
    const targets = retractions.filter((r) => r.messageId === current!.messageId);
    if (targets.some((r) => !r.toolId)) {
      const blocks = new Map(
        [...current.blocks].filter(([, block]) => block.blockType === 'tool_use'),
      );
      current = blocks.size
        ? { ...current, blocks, blockOrder: current.blockOrder.filter((id) => blocks.has(id)) }
        : null;
    }
    if (current && targets.length) {
      const tools = new Set(targets.map((r) => r.toolId));
      current = {
        ...current,
        blocks: new Map(
          [...current.blocks].map(([id, block]) => [
            id,
            block.toolId && tools.has(block.toolId) ? retractToolResult(block) : block,
          ]),
        ),
      };
    }
  }
  return { ...next, current, messages: projectMessageRetractions(next.messages, retractions) };
}

function reduceMessages(state: MessagesState, action: MessagesAction): MessagesState {
  if (
    action.symposiumProvenance &&
    (action.type === 'MESSAGE_START' ||
      action.type === 'BLOCK_START' ||
      action.type === 'BLOCK_DELTA' ||
      action.type === 'BLOCK_END' ||
      action.type === 'TOOL_RESULT' ||
      action.type === 'MESSAGE_END' ||
      action.type === 'MESSAGE_SNAPSHOT' ||
      action.type === 'SESSION_END' ||
      action.type.startsWith('SUBAGENT_'))
  ) {
    const next = reduceAttributed(state, action);
    return action.type === 'SESSION_END' && !next.resyncRequired
      ? projectTerminalTools(next, action.symposiumProvenance)
      : next;
  }
  const next = action.type.startsWith('SUBAGENT_')
    ? reduceRetainedSubagent(state, action)
    : reduceLegacyMessages(state, action);
  if (action.type === 'SESSION_END' && Object.keys(state.currentByMessage).length > 0) {
    let messages = next.messages;
    for (const current of Object.values(state.currentByMessage)) {
      if (
        !messages.some(
          (message) =>
            messageIdentity(message.messageId, message.symposiumProvenance) ===
            messageIdentity(current.messageId, current.symposiumProvenance),
        )
      )
        messages = insertByStartedSeq(messages, finishCurrent(current));
    }
    return projectTerminalTools({ ...next, messages, currentByMessage: {} });
  }
  if (action.type === 'RESTORE') {
    const finishedIds = new Set(
      next.messages.map((message) =>
        messageIdentity(message.messageId, message.symposiumProvenance),
      ),
    );
    const currentByMessage = state.resyncRequired
      ? {}
      : Object.fromEntries(
          Object.entries(state.currentByMessage).filter(([id]) => !finishedIds.has(id)),
        );
    return { ...next, currentByMessage, resyncRequired: false };
  }
  return action.type === 'SESSION_END' ? projectTerminalTools(next) : next;
}

/** Background child events belong to the turn that opened the tool, even after
 * that turn is finalized. Never guess between reused/ambiguous block IDs. */
function reduceRetainedSubagent(state: MessagesState, action: MessagesAction): MessagesState {
  if (!('parentBlockId' in action)) return state;
  const owns = (message: { messageId: string }) =>
    !action.attributedMessageId || message.messageId === action.attributedMessageId;
  const candidates = state.messages.filter(
    (message) =>
      !message.symposiumProvenance &&
      owns(message) &&
      message.blocks.some((block) => block.blockId === action.parentBlockId),
  );
  if (state.current && owns(state.current) && state.current.blocks.has(action.parentBlockId))
    return candidates.length === 0 ? reduceLegacyMessages(state, action) : state;
  if (candidates.length !== 1) return state;
  const message = candidates[0];
  const current: StreamingMessage = {
    ...message,
    blocks: new Map(
      message.blocks.map((block) => {
        const sub = block.subagent;
        return [
          block.blockId,
          {
            ...block,
            done: true,
            ...(sub
              ? {
                  subagent: {
                    ...sub,
                    running: true as const,
                    blocks: new Map(
                      sub.blocks.map((nested) => [nested.blockId, { ...nested, done: true }]),
                    ),
                    blockOrder: sub.blocks.map((nested) => nested.blockId),
                  },
                }
              : {}),
          },
        ];
      }),
    ),
    blockOrder: message.blocks.map((block) => block.blockId),
  };
  const reduced = reduceLegacyMessages({ ...state, current }, action);
  if (reduced.current === current || !reduced.current) return state;
  const updated = finishCurrent(reduced.current);
  return {
    ...state,
    messages: state.messages.map((candidate) =>
      candidate === message ? { ...message, blocks: updated.blocks } : candidate,
    ),
  };
}

function reduceLegacyMessages(state: MessagesState, action: MessagesAction): MessagesState {
  if (!action.type.startsWith('SUBAGENT_') || !('parentBlockId' in action))
    return reduceLegacyMessagesUnchecked(state, action);
  const sub = state.current?.blocks.get(action.parentBlockId)?.subagent;
  if (
    sub &&
    ((action.backgroundTask &&
      sub.backgroundTask &&
      !sameBackgroundTask(action.backgroundTask, sub.backgroundTask)) ||
      (action.subagentEventSeq !== undefined &&
        sub.lastEventSeq !== undefined &&
        action.subagentEventSeq <= sub.lastEventSeq))
  )
    return state;
  const next = reduceLegacyMessagesUnchecked(state, action);
  if (next === state || !next.current || action.subagentEventSeq === undefined) return next;
  const block = next.current.blocks.get(action.parentBlockId);
  if (!block?.subagent) return next;
  const blocks = new Map(next.current.blocks);
  blocks.set(action.parentBlockId, {
    ...block,
    subagent: { ...block.subagent, lastEventSeq: action.subagentEventSeq },
  });
  return { ...next, current: { ...next.current, blocks } };
}

function retainNewerSubagent(
  incoming: StreamingSubagentState | FinishedSubagentState | undefined,
  retained: StreamingSubagentState | FinishedSubagentState | undefined,
) {
  if (
    retained &&
    incoming?.messageId === retained.messageId &&
    ((retained.status && ['completed', 'failed', 'cancelled'].includes(retained.status)) ||
      (retained.lastEventSeq !== undefined &&
        retained.lastEventSeq > (incoming.lastEventSeq ?? -1)))
  )
    return retained;
  return incoming;
}

function reduceLegacyMessagesUnchecked(
  state: MessagesState,
  action: MessagesAction,
): MessagesState {
  switch (action.type) {
    case 'MESSAGE_REPLY':
      return {
        ...state,
        userReplies: { ...state.userReplies, [action.messageId]: action.context },
        messages: state.messages.map((message) =>
          message.messageId === action.messageId && message.role === 'user'
            ? { ...message, inReplyTo: action.context }
            : message,
        ),
      };
    case 'COMMAND_STATE':
      return {
        ...state,
        nativeCommands: true,
        commandStates: { ...state.commandStates, [action.messageId]: action.commandState },
        ...(action.seq !== undefined
          ? {
              commandStateSequences: {
                ...state.commandStateSequences,
                [action.messageId]: action.seq,
              },
            }
          : {}),
        messages: placeStartedPrompt(
          state,
          action,
          state.messages.map((message) =>
            message.messageId === action.messageId && message.role === 'user'
              ? {
                  ...message,
                  commandState: action.commandState,
                  ...(action.seq !== undefined ? { commandStateSeq: action.seq } : {}),
                  ...(action.behindTurn ? { queuedBehindTurn: true } : {}),
                }
              : message,
          ),
        ),
      };
    case 'COMMAND_EDITED':
      return {
        ...state,
        messages: state.messages.map((message) =>
          message.messageId === action.messageId &&
          message.role === 'user' &&
          !message.symposiumProvenance &&
          (message.editedSeq ?? -1) < (action.seq ?? Infinity)
            ? {
                ...message,
                ...(action.seq !== undefined ? { editedSeq: action.seq } : {}),
                blocks: message.blocks.map((block) =>
                  block.blockType === 'text' ? { ...block, content: action.text } : block,
                ),
              }
            : message,
        ),
      };
    case 'REPLY_SOURCE': {
      const previous = state.replySources?.[action.messageId];
      if (previous && previous !== action.replyToMessageId)
        return { ...state, resyncRequired: true };
      // A reply proves a waiting prompt started, even without its running state
      // (for example after an owner restart). The server projection agrees.
      const answered = state.messages.find(
        (message) => message.messageId === action.replyToMessageId,
      );
      if (answered && isWaitingPrompt(answered))
        state = messagesReducer(state, {
          type: 'COMMAND_STATE',
          messageId: action.replyToMessageId,
          commandState: 'running',
          seq: action.seq,
        });
      return {
        ...state,
        nativeCommands: true,
        replySources: { ...state.replySources, [action.messageId]: action.replyToMessageId },
        messages: state.messages.map((message) =>
          message.role === 'assistant' && message.messageId === action.messageId
            ? { ...message, replyToMessageId: action.replyToMessageId }
            : message,
        ),
        current:
          state.current?.messageId === action.messageId
            ? { ...state.current, replyToMessageId: action.replyToMessageId }
            : state.current,
      };
    }
    case 'MESSAGE_START': {
      // Dedup: skip if this message was already restored (e.g. WS replay after RESTORE)
      if (
        state.messages.some(
          (m) =>
            messageIdentity(m.messageId, m.symposiumProvenance) ===
            messageIdentity(action.messageId, action.symposiumProvenance),
        )
      ) {
        return state;
      }
      const base = state.current
        ? { ...state, messages: insertByStartedSeq(state.messages, finishCurrent(state.current)) }
        : state;
      return {
        ...base,
        current: {
          messageId: action.messageId,
          ...(state.replySources?.[action.messageId]
            ? { replyToMessageId: state.replySources[action.messageId] }
            : {}),
          ...(action.startedSeq !== undefined ? { startedSeq: action.startedSeq } : {}),
          blocks: new Map<string, StreamingBlock>(),
          blockOrder: [],
        },
      };
    }

    case 'BLOCK_START': {
      if (!state.current) return state;
      const newBlock: StreamingBlock = {
        blockId: action.blockId,
        blockType: action.blockType,
        content: '',
        done: false,
        ...(action.toolName ? { toolName: action.toolName } : {}),
      };
      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.blockId, newBlock);
      return {
        ...state,
        current: {
          ...state.current,
          blocks: newBlocks,
          blockOrder: [...state.current.blockOrder, action.blockId],
        },
      };
    }

    case 'BLOCK_DELTA': {
      if (!state.current) return state;
      const block = state.current.blocks.get(action.blockId);
      if (!block) return state;
      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.blockId, { ...block, content: block.content + action.delta });
      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    case 'BLOCK_END': {
      if (!state.current) return state;
      const block = state.current.blocks.get(action.blockId);
      if (!block) return state;
      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.blockId, {
        ...block,
        done: true,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.toolId ? { toolId: action.toolId } : {}),
        ...(action.input ? { toolInput: action.input } : {}),
        ...(action.rawInput ? { rawInput: action.rawInput } : {}),
      });
      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    case 'TOOL_RESULT': {
      const { messages, current } = patchToolResult(
        state.messages,
        state.current,
        action.toolId,
        action.result,
        action.isError,
        action.images,
      );
      return { ...state, messages, current };
    }

    case 'MESSAGE_END': {
      if (!state.current) return state;
      // Dedup: if this message was already restored, discard the streaming copy
      if (
        state.messages.some(
          (m) =>
            messageIdentity(m.messageId, m.symposiumProvenance) ===
            messageIdentity(state.current!.messageId, state.current!.symposiumProvenance),
        )
      ) {
        return { ...state, current: null };
      }
      const finished = finishCurrent(state.current);
      return { ...state, messages: insertByStartedSeq(state.messages, finished), current: null };
    }

    case 'SESSION_END': {
      if (state.current) {
        const finished = finishCurrent(state.current);
        return {
          ...state,
          running: false,
          messages: insertByStartedSeq(state.messages, finished),
          current: null,
        };
      }
      return { ...state, running: false };
    }

    case 'MESSAGE_SNAPSHOT': {
      const snapshotBlocks = action.blocks ?? [];
      if (!Array.isArray(action.blocks)) return state;
      const blocks = new Map<string, StreamingBlock>();
      const blockOrder: string[] = [];
      for (const b of snapshotBlocks) {
        const nested = b.subagent as unknown as
          | {
              messageId: string;
              running?: boolean;
              blocks: Array<FinishedBlock & { done?: boolean }>;
            }
          | undefined;
        let subagent: StreamingSubagentState | FinishedSubagentState | undefined =
          nested?.running && Array.isArray(nested.blocks)
            ? {
                ...nested,
                messageId: nested.messageId,
                blocks: new Map(
                  nested.blocks.map((block) => [
                    block.blockId,
                    {
                      ...block,
                      done: block.done ?? false,
                    },
                  ]),
                ),
                blockOrder: nested.blocks.map((block) => block.blockId),
                running: true as const,
              }
            : b.subagent;
        const retained =
          state.current?.messageId === action.messageId
            ? state.current.blocks.get(b.blockId)?.subagent
            : undefined;
        subagent = retainNewerSubagent(subagent, retained);
        blocks.set(b.blockId, {
          blockId: b.blockId,
          blockType: b.blockType as BlockType,
          content: b.content ?? '',
          done: (b as unknown as { done?: boolean }).done ?? false,
          toolName: b.toolName,
          toolId: b.toolId,
          toolInput: b.toolInput,
          rawInput: b.rawInput,
          toolResult: b.toolResult,
          toolResultImages: b.toolResultImages,
          toolError: b.toolError,
          ...(subagent ? { subagent } : {}),
        });
        blockOrder.push(b.blockId);
      }
      return {
        ...state,
        current: {
          messageId: action.messageId,
          ...((action.replyToMessageId ?? state.replySources?.[action.messageId])
            ? {
                replyToMessageId: action.replyToMessageId ?? state.replySources?.[action.messageId],
              }
            : {}),
          ...(action.startedSeq !== undefined ? { startedSeq: action.startedSeq } : {}),
          blocks,
          blockOrder,
        },
      };
    }

    case 'PERMISSION_REQUEST': {
      if (state.permission?.permId === action.payload.permId)
        return { ...state, permission: action.payload };
      const queue = state.permissionQueue ?? [];
      if (queue.some((p) => p.permId === action.payload.permId)) return state;
      return state.permission
        ? { ...state, permissionQueue: [...queue, action.payload] }
        : { ...state, permission: action.payload };
    }

    case 'PERMISSION_SNAPSHOT': {
      const valid = action.permissions.filter(
        (request) => request && typeof request.permId === 'string',
      );
      return { ...state, permission: valid[0] ?? null, permissionQueue: valid.slice(1) };
    }

    case 'PERMISSION_RESPONDING': {
      const clear = (permission: PermissionRequest) =>
        permission.permId === action.permId && permission.responseError !== undefined
          ? { ...permission, responseError: undefined }
          : permission;
      return {
        ...state,
        permission: state.permission ? clear(state.permission) : null,
        permissionQueue: state.permissionQueue?.map(clear),
      };
    }

    case 'PERMISSION_REJECTED': {
      const update = (permission: PermissionRequest) =>
        permission.permId === action.permId
          ? { ...permission, responseError: action.error }
          : permission;
      return {
        ...state,
        permission: state.permission ? update(state.permission) : null,
        permissionQueue: state.permissionQueue?.map(update),
      };
    }

    case 'PERMISSION_TIMEOUT': {
      const queue = (state.permissionQueue ?? []).filter((p) => p.permId !== action.permId);
      if (state.permission?.permId !== action.permId) return { ...state, permissionQueue: queue };
      return { ...state, permission: queue[0] ?? null, permissionQueue: queue.slice(1) };
    }

    case 'CLEAR_PERMISSIONS':
      return { ...state, permission: null, permissionQueue: [] };

    case 'CONTROL_REJECTED':
    case 'ERROR': {
      const retainedSeq =
        typeof action.retainedFailureSeq === 'number' &&
        Number.isSafeInteger(action.retainedFailureSeq) &&
        action.retainedFailureSeq > 0
          ? action.retainedFailureSeq
          : undefined;
      let insertion = state.messages.length;
      if (action.type === 'CONTROL_REJECTED' && action.clientMsgId) {
        const owner = state.messages.findIndex(
          (message) => message.role === 'user' && message.messageId === action.clientMsgId,
        );
        const next = state.messages.findIndex(
          (message, index) => index > owner && message.role === 'user',
        );
        // Keep a delayed failure with its exact command group. Appending it
        // after a newer input would look like that newer command's response.
        if (owner >= 0 && next >= 0) insertion = next;
      }
      return {
        ...state,
        messages: [
          ...state.messages.slice(0, insertion),
          {
            // Match the host transcript projection so a valid-cursor merge
            // recognizes the live failure instead of appending a second copy.
            messageId:
              retainedSeq === undefined ? `err-${Date.now()}` : `runtime-error-${retainedSeq}`,
            role: 'assistant',
            timestamp: Date.now(),
            ...(retainedSeq === undefined ? {} : { startedSeq: retainedSeq }),
            blocks: [
              {
                blockId:
                  retainedSeq === undefined
                    ? `err-${Date.now()}`
                    : `runtime-error-text-${retainedSeq}`,
                blockType: 'text',
                content: `**Error:** ${action.error}`,
              },
            ],
          },
          ...state.messages.slice(insertion),
        ],
        ...(action.type === 'ERROR' ? { running: false, current: null } : {}),
      };
    }

    case 'SESSION_INFO':
      return {
        ...state,
        branch: action.branch,
        isWorktree: action.isWorktree,
        wtId: action.isWorktree ? (action.wtId ?? state.wtId) : null,
      };

    case 'WORKTREE_OPENED': {
      const already = state.activeWorktrees.some((w) => w.repoName === action.repoName);
      if (already) return state;
      return {
        ...state,
        activeWorktrees: [
          ...state.activeWorktrees,
          { repoName: action.repoName, path: action.path },
        ],
      };
    }

    case 'NATIVE_COMMAND_RESULT': {
      const cmdMsg: FinishedMessage = {
        messageId: `native-${Date.now()}`,
        role: 'assistant',
        timestamp: Date.now(),
        blocks: [
          {
            blockId: `native-b-${Date.now()}`,
            blockType: 'text',
            content: action.content,
          },
        ],
      };
      return {
        ...state,
        messages: [...state.messages, cmdMsg],
      };
    }

    case 'SET_SESSION_CONTEXT':
      return { ...state, sessionContext: action.context };

    case 'SET_BOOT_CONTEXT':
      return { ...state, bootContext: action.bootContext };

    case 'CLEAR':
      return { ...INITIAL_MESSAGES_STATE };

    case 'RESTORE': {
      const existingById = new Map(
        state.messages.map((m) => [messageIdentity(m.messageId, m.symposiumProvenance), m]),
      );
      const valid = action.messages
        .filter((m) => m && typeof m.messageId === 'string' && Array.isArray(m.blocks))
        .map((m) => {
          let projected = projectUserContext(m);
          const live = existingById.get(messageIdentity(m.messageId, m.symposiumProvenance));
          const current =
            state.current &&
            messageIdentity(state.current.messageId, state.current.symposiumProvenance) ===
              messageIdentity(m.messageId, m.symposiumProvenance)
              ? finishCurrent(state.current)
              : undefined;
          const retainedBlocks = new Map(
            (live ?? current)?.blocks.map((block) => [block.blockId, block]) ?? [],
          );
          projected = {
            ...projected,
            blocks: projected.blocks.map((block) => {
              const retained = retainedBlocks.get(block.blockId)?.subagent;
              const subagent = retainNewerSubagent(block.subagent, retained);
              return subagent && subagent !== block.subagent
                ? { ...block, subagent: finishSubagent(subagent) }
                : block;
            }),
          };
          return projected.agentMessage || live?.agentMessage
            ? { ...projected, ...mergeAgentMessageReceipt(live, projected) }
            : projected;
        });
      state = {
        ...state,
        userReplies: {
          ...state.userReplies,
          ...Object.fromEntries(
            valid
              .filter((message) => !message.symposiumProvenance && message.inReplyTo)
              .map((message) => [message.messageId, message.inReplyTo!]),
          ),
        },
      };
      const restoredSources = Object.fromEntries(
        valid
          .filter((message) => !message.symposiumProvenance && message.replyToMessageId)
          .map((message) => [message.messageId, message.replyToMessageId!]),
      );
      const restoredStates = Object.fromEntries(
        valid
          .filter((message) => message.commandState)
          .map((message) => [message.messageId, message.commandState!]),
      );
      const restoredSequences = Object.fromEntries(
        valid
          .filter((message) => message.commandStateSeq !== undefined)
          .map((message) => [message.messageId, message.commandStateSeq!]),
      );
      if (Object.keys(restoredSources).length || Object.keys(restoredStates).length)
        state = {
          ...state,
          nativeCommands: true,
          replySources: { ...restoredSources, ...state.replySources },
          commandStates: { ...state.commandStates, ...restoredStates },
          commandStateSequences: { ...state.commandStateSequences, ...restoredSequences },
        };
      if (!action.interrupted) {
        const hasNewMessages = valid.some(
          (m) => !existingById.has(messageIdentity(m.messageId, m.symposiumProvenance)),
        );
        const hasNewAttribution = valid.some((message) => {
          const existing = existingById.get(
            messageIdentity(message.messageId, message.symposiumProvenance),
          );
          return (
            existing &&
            (message.replyToMessageId !== existing.replyToMessageId ||
              message.commandState !== existing.commandState ||
              message.commandStateSeq !== existing.commandStateSeq ||
              message.editedSeq !== existing.editedSeq ||
              message.agentMessageSeq !== existing.agentMessageSeq ||
              message.steersMessageId !== existing.steersMessageId ||
              JSON.stringify(message.inReplyTo) !== JSON.stringify(existing.inReplyTo))
          );
        });
        const hasNewSequence = valid.some(
          (m) =>
            m.startedSeq !== undefined &&
            existingById.get(messageIdentity(m.messageId, m.symposiumProvenance))?.startedSeq !==
              m.startedSeq,
        );
        if (!hasNewMessages && !hasNewSequence && !hasNewAttribution && state.messages.length > 0) {
          const contexts = new Map(
            valid.map((message) => [
              messageIdentity(message.messageId, message.symposiumProvenance),
              message,
            ]),
          );
          const messages = state.messages.map((message) => {
            const durable = contexts.get(
              messageIdentity(message.messageId, message.symposiumProvenance),
            );
            if (
              !durable?.contextInjections ||
              sameInjections(message.contextInjections, durable.contextInjections)
            )
              return message;
            return {
              ...message,
              contextInjections: durable.contextInjections,
              contextBlocks: durable.contextBlocks ?? message.contextBlocks,
            };
          });
          return messages.some((message, index) => message !== state.messages[index])
            ? { ...state, messages }
            : state;
        }
      }
      if (action.interrupted) {
        const restoredIds = new Set(
          valid.map((m) => messageIdentity(m.messageId, m.symposiumProvenance)),
        );
        const optimisticUserMsgs = state.messages.filter(
          (m) =>
            m.role === 'user' &&
            m.messageId.startsWith('user-') &&
            !restoredIds.has(messageIdentity(m.messageId, m.symposiumProvenance)),
        );
        const notice: FinishedMessage = {
          messageId: `notice-${Date.now()}`,
          role: 'assistant',
          timestamp: Date.now(),
          blocks: [
            {
              blockId: `notice-text-${Date.now()}`,
              blockType: 'text',
              content:
                '**Session interrupted.** Messages above were restored from history — some recent content may be missing.',
            },
          ],
        };
        const merged: FinishedMessage[] = [...valid];
        for (const opt of optimisticUserMsgs) {
          const localIdx = state.messages.indexOf(opt);
          let insertAfter = -1;
          for (let i = localIdx - 1; i >= 0; i--) {
            const precedingId = state.messages[i].messageId;
            const restoredIdx = merged.findIndex((m) => m.messageId === precedingId);
            if (restoredIdx !== -1) {
              insertAfter = restoredIdx;
              break;
            }
          }
          merged.splice(insertAfter + 1, 0, opt);
        }
        merged.push(notice);
        const currentStale =
          state.current &&
          merged.some(
            (m) =>
              messageIdentity(m.messageId, m.symposiumProvenance) ===
              messageIdentity(state.current!.messageId, state.current!.symposiumProvenance),
          );
        return { ...state, messages: merged, current: currentStale ? null : state.current };
      }
      // Clear current if the restored set already contains it (prevents
      // MESSAGE_END from re-inserting a message that RESTORE already has).
      const currentStale =
        state.current &&
        valid.some(
          (m) =>
            messageIdentity(m.messageId, m.symposiumProvenance) ===
            messageIdentity(state.current!.messageId, state.current!.symposiumProvenance),
        );
      return { ...state, messages: valid, current: currentStale ? null : state.current };
    }

    case 'AGENT_MESSAGE': {
      const row = agentMessageTranscriptRow(action.projection, action.seq);
      const index = state.messages.findIndex((message) => message.messageId === row.messageId);
      if (index < 0) return { ...state, messages: [...state.messages, row] };
      const previous = state.messages[index];
      if (!previous.agentMessage || (previous.agentMessageSeq ?? -1) >= action.seq) return state;
      const messages = [...state.messages];
      messages[index] = { ...row, startedSeq: previous.startedSeq, timestamp: previous.timestamp };
      return { ...state, messages };
    }
    case 'USER_MESSAGE_RECEIVED': {
      const context = splitContextPrompt(action.text);
      const existingIndex = state.messages.findIndex((m) => m.messageId === action.messageId);
      if (existingIndex !== -1) {
        const existing = state.messages[existingIndex];
        if (existing.role !== 'user') return state;
        // A re-delivered original never moves a started prompt back in time.
        const startedSeq =
          action.startedSeq !== undefined && existing.startedSeq !== undefined
            ? Math.max(action.startedSeq, existing.startedSeq)
            : (action.startedSeq ?? existing.startedSeq);
        const images = action.images ?? existing.images;
        const contextBlocks = action.contextBlocks ?? existing.contextBlocks;
        const sourceSnapshots = action.sourceSnapshots ?? existing.sourceSnapshots;
        const contextInjections =
          context && !sameInjections(existing.contextInjections, context.injections)
            ? context.injections
            : existing.contextInjections;
        if (
          startedSeq === existing.startedSeq &&
          images === existing.images &&
          contextBlocks === existing.contextBlocks &&
          sourceSnapshots === existing.sourceSnapshots &&
          contextInjections === existing.contextInjections
        )
          return state;
        const messages = [...state.messages];
        messages[existingIndex] = {
          ...existing,
          startedSeq,
          images,
          contextBlocks,
          sourceSnapshots,
          contextInjections,
        };
        return { ...state, messages };
      }
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            messageId: action.messageId,
            ...(action.startedSeq !== undefined ? { startedSeq: action.startedSeq } : {}),
            role: 'user',
            ...(state.userReplies?.[action.messageId]
              ? { inReplyTo: state.userReplies[action.messageId] }
              : {}),
            ...(state.nativeCommands
              ? {
                  commandState: state.commandStates?.[action.messageId] ?? ('queued' as const),
                  ...(state.commandStateSequences?.[action.messageId] !== undefined
                    ? { commandStateSeq: state.commandStateSequences[action.messageId] }
                    : {}),
                }
              : {}),
            ...('steersMessageId' in action && action.steersMessageId
              ? { steersMessageId: action.steersMessageId }
              : {}),
            timestamp: Date.now(),
            images: action.images,
            contextBlocks: context?.injections.map((item) => item.name) ?? action.contextBlocks,
            ...(context ? { contextInjections: context.injections } : {}),
            sourceSnapshots: action.sourceSnapshots,
            blocks: [
              {
                blockId: `user-text-${action.messageId}`,
                blockType: 'text' as BlockType,
                content: context?.text ?? action.text,
              },
            ],
          },
        ],
      };
    }

    case 'USER_SEND':
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            messageId: action.clientMsgId,
            role: 'user',
            ...(action.queueHandoff && state.running ? { handedOffMidTurn: true } : {}),
            ...(state.userReplies?.[action.clientMsgId]
              ? { inReplyTo: state.userReplies[action.clientMsgId] }
              : {}),
            ...(state.nativeCommands
              ? {
                  commandState: state.commandStates?.[action.clientMsgId] ?? ('sending' as const),
                  ...(state.commandStateSequences?.[action.clientMsgId] !== undefined
                    ? { commandStateSeq: state.commandStateSequences[action.clientMsgId] }
                    : {}),
                }
              : {}),
            timestamp: Date.now(),
            blocks: [],
            images: action.images,
            contextBlocks: action.contextBlocks,
            sourceSnapshots: action.sourceSnapshots,
            ...(action.text
              ? {
                  blocks: [
                    {
                      blockId: `user-text-${action.clientMsgId}`,
                      blockType: 'text' as BlockType,
                      content: action.text,
                    },
                  ],
                }
              : {}),
          },
        ],
        running: true,
      };

    case 'SESSION_STATE_CHANGED':
      return { ...state, running: action.state !== 'idle' };

    case 'CONNECTION_LOST':
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            messageId: `conn-${Date.now()}`,
            role: 'assistant',
            timestamp: Date.now(),
            blocks: [
              {
                blockId: `conn-text-${Date.now()}`,
                blockType: 'text',
                content: '**Connection lost.** Reconnecting — try again in a moment.',
              },
            ],
          },
        ],
      };

    // Subagent reducer cases
    case 'SUBAGENT_START': {
      if (!state.current) return state;
      const block = state.current.blocks.get(action.parentBlockId);
      if (!block) return state;
      if (block.subagent) {
        if (!action.backgroundTask || block.subagent.backgroundTask) return state;
        const blocks = new Map(state.current.blocks);
        blocks.set(action.parentBlockId, {
          ...block,
          subagent: { ...block.subagent, backgroundTask: action.backgroundTask },
        });
        return { ...state, current: { ...state.current, blocks } };
      }

      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.parentBlockId, {
        ...block,
        subagent: {
          messageId: action.subagentMessageId,
          ...(action.backgroundTask ? { backgroundTask: action.backgroundTask } : {}),
          blocks: new Map(),
          blockOrder: [],
          running: true,
          status: 'running',
        },
      });

      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    case 'SUBAGENT_BLOCK_START': {
      if (!state.current) return state;
      const parentBlock = state.current.blocks.get(action.parentBlockId);
      if (!parentBlock) return state;
      const sub = getStreamingSubagent(parentBlock);
      if (!sub) return state;

      const newBlock: StreamingBlock = {
        blockId: action.blockId,
        blockType: action.blockType,
        content: '',
        done: false,
        ...(action.toolName ? { toolName: action.toolName } : {}),
      };

      const newSubBlocks = new Map(sub.blocks);
      newSubBlocks.set(action.blockId, newBlock);

      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.parentBlockId, {
        ...parentBlock,
        subagent: {
          ...sub,
          blocks: newSubBlocks,
          blockOrder: [...sub.blockOrder, action.blockId],
        },
      });

      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    case 'SUBAGENT_BLOCK_DELTA': {
      if (!state.current) return state;
      const parentBlock = state.current.blocks.get(action.parentBlockId);
      if (!parentBlock) return state;
      const sub = getStreamingSubagent(parentBlock);
      if (!sub) return state;

      const subBlock = sub.blocks.get(action.blockId);
      if (!subBlock) return state;

      const newSubBlocks = new Map(sub.blocks);
      newSubBlocks.set(action.blockId, {
        ...subBlock,
        content: subBlock.content + action.delta,
      });

      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.parentBlockId, {
        ...parentBlock,
        subagent: { ...sub, blocks: newSubBlocks },
      });

      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    case 'SUBAGENT_BLOCK_END': {
      if (!state.current) return state;
      const parentBlock = state.current.blocks.get(action.parentBlockId);
      if (!parentBlock) return state;
      const sub = getStreamingSubagent(parentBlock);
      if (!sub) return state;

      const subBlock = sub.blocks.get(action.blockId);
      if (!subBlock) return state;

      const newSubBlocks = new Map(sub.blocks);
      newSubBlocks.set(action.blockId, {
        ...subBlock,
        done: true,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.toolId ? { toolId: action.toolId } : {}),
        ...(action.input ? { toolInput: action.input } : {}),
        ...(action.rawInput ? { rawInput: action.rawInput } : {}),
      });

      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.parentBlockId, {
        ...parentBlock,
        subagent: { ...sub, blocks: newSubBlocks },
      });

      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    case 'SUBAGENT_TOOL_RESULT': {
      if (!state.current) return state;
      const parentBlock = state.current.blocks.get(action.parentBlockId);
      if (!parentBlock) return state;
      const sub = getStreamingSubagent(parentBlock);
      if (!sub) return state;

      // Find the tool block with matching toolId
      const imgPatch =
        action.images && action.images.length > 0 ? { toolResultImages: action.images } : {};
      for (const [blockId, subBlock] of sub.blocks) {
        if (subBlock.toolId === action.toolId) {
          const newSubBlocks = new Map(sub.blocks);
          newSubBlocks.set(blockId, {
            ...subBlock,
            toolResult: action.result,
            toolError: action.isError,
            ...imgPatch,
          });

          const newBlocks = new Map(state.current.blocks);
          newBlocks.set(action.parentBlockId, {
            ...parentBlock,
            subagent: { ...sub, blocks: newSubBlocks },
          });

          return { ...state, current: { ...state.current, blocks: newBlocks } };
        }
      }

      return state;
    }

    case 'SUBAGENT_END': {
      if (!state.current) return state;
      const parentBlock = state.current.blocks.get(action.parentBlockId);
      if (!parentBlock) return state;
      const sub = parentBlock.subagent;
      if (!sub) return state;
      if (sub.status && ['completed', 'failed', 'cancelled'].includes(sub.status)) return state;

      const finished: FinishedSubagentState = {
        ...finishSubagent(sub),
        status: action.status ?? 'completed',
        ...(action.status === 'cancelled' && action.stopReason
          ? { stopReason: action.stopReason }
          : {}),
        diagnostic: action.diagnostic,
        summary: action.summary ?? sub.summary,
        usage: action.usage ?? sub.usage,
      };

      const newBlocks = new Map(state.current.blocks);
      newBlocks.set(action.parentBlockId, { ...parentBlock, subagent: finished });

      return { ...state, current: { ...state.current, blocks: newBlocks } };
    }

    default:
      return state;
  }
}
