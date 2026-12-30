import {
  AgentMessageProjectionSchema,
  MessageReplyContextSchema,
  parseBackgroundTaskObservation,
} from '@mitzo/protocol';
import { AgentContextReceiptSchema, SourceSnapshotsSchema } from '@mitzo/protocol';
import { MessageRetractionSchema } from '@mitzo/protocol';
/**
 * Protocol parser — maps ServerMessage → store actions.
 *
 * Extracted from frontend/src/hooks/useChatMessages.ts handleWsMessage.
 * Framework-agnostic: no React, no hooks, no DOM.
 *
 * The parser receives a WsMsg and calls the appropriate store dispatch.
 * Side-effect callbacks (session assignment, reattach recovery) are injected
 * via the Callbacks interface so the store factory can wire them.
 */

import type {
  MitzoMode,
  FinishedMessage,
  FinishedBlock,
  BlockType,
  ToolTier,
  RawToolInput,
  ToolResultImage,
  ClientSessionState,
  PermissionRequest,
} from '@mitzo/protocol';
import { SymposiumProvenanceSchema, ModelTokenLimitsSchema } from '@mitzo/protocol';
import type { MessagesAction } from './slices/messages.js';
import type { WsMsg } from './server-messages.js';
import type { Task, LoopStatus } from './slices/tasks.js';
import type { WorkloadItem } from './slices/workload.js';
import type { TokensState } from './slices/tokens.js';
import type { ProgressUpdate } from './slices/progress.js';
import type { ProgressItem, ProgressItemStatus } from '@mitzo/protocol';

// ─── Callback interface ──────────────────────────────────────────────────────

export interface ProtocolCallbacks {
  /** Called when the server assigns or confirms a session ID. */
  onSessionAssigned(sessionId: string): void;

  /** Called when the server reports "No conversation found". */
  onSessionExpired(sessionId: string): void;

  /** Called after reattach_failed recovery restores messages from API. */
  onMessagesRestored?(messages: FinishedMessage[]): void;

  /** Called when the server renames a session. */
  onSessionRenamed?(name: string): void;

  /** Called to fetch messages from REST API for reattach recovery. */
  fetchMessages?(sessionId: string): Promise<FinishedMessage[]>;

  /** @deprecated v1 only — called to mark the WS pool entry as running/not-running. */
  setWsRunning?(poolKey: string, running: boolean): void;

  /** v2: Called with token data from session_switched response. */
  onTokensHydrated?(tokens: Record<string, unknown>): void;

  /** v2: Called after WS reconnect completes — triggers message re-fetch. */
  onReconnected?(): void;

  /** Restore the transcript prefix at the exact durable reconnect cursor. */
  onReconnectSnapshot?(
    sessionId: string,
    cursor: number,
    cursorValid: boolean,
    offerId?: string,
  ): void;
}

// ─── Parser state ────────────────────────────────────────────────────────────

export interface ProtocolParserState {
  /** Currently tracked session ID (used for expiry detection). */
  currentSessionId: string | undefined;
}

// ─── Parser result ───────────────────────────────────────────────────────────

export interface ParseResult {
  /** Refuse this event and request an authoritative replay; do not acknowledge it. */
  resyncRequired?: boolean;
  /** Server-confirmed permission mode for the current session. */
  modeUpdate?: MitzoMode;
  /** Messages actions to dispatch to the messages slice. */
  messagesActions: MessagesAction[];

  /** Tasks state update, if any. */
  tasksUpdate?:
    | { type: 'task_state'; tasks: Task[] }
    | { type: 'task_updated'; task: Task }
    | { type: 'task_deleted'; taskId: string }
    | { type: 'loop_status'; status: LoopStatus };

  /** Connection state update, if any. */
  connectionUpdate?: { status: 'connected' | 'disconnected' | 'reconnecting' };

  /** Token usage update, if any. */
  tokensUpdate?: Partial<TokensState>;

  /** Progress tracking update, if any. */
  progressUpdate?: ProgressUpdate;

  /** Inbox refresh signal. */
  inboxRefresh?: boolean;

  /** Workload update, if any. */
  workloadUpdate?:
    | { type: 'workload_item_created'; item: WorkloadItem }
    | { type: 'workload_item_updated'; item: WorkloadItem }
    | { type: 'workload_batch_updated'; items: WorkloadItem[]; created: number };
}

// ─── Constants ──────────────────────────────────────────────────────────────

const VALID_CLIENT_STATES: ReadonlySet<string> = new Set(['idle', 'running', 'requires_action']);

// ─── Parser ──────────────────────────────────────────────────────────────────

export function parseServerMessage(
  msg: WsMsg,
  state: ProtocolParserState,
  callbacks: ProtocolCallbacks,
  poolKey: string,
): ParseResult {
  const result: ParseResult = { messagesActions: [] };
  const attributedEventTypes = new Set([
    'message_start',
    'block_start',
    'block_delta',
    'block_end',
    'tool_result',
    'message_end',
    'message_snapshot',
    'session_end',
    'subagent_start',
    'subagent_block_start',
    'subagent_block_delta',
    'subagent_block_end',
    'subagent_tool_result',
    'subagent_end',
    'subagent_cancelled',
    'progress_start',
    'progress_update',
    'progress_replace',
  ]);
  const envelope = msg as Record<string, unknown>;
  let provenance: import('@mitzo/protocol').SymposiumProvenance | undefined;
  if (
    attributedEventTypes.has(msg.type) &&
    ('seatId' in envelope || 'symposiumProvenance' in envelope)
  ) {
    const parsed = SymposiumProvenanceSchema.safeParse(envelope.symposiumProvenance);
    if (!parsed.success || envelope.seatId !== parsed.data.seatId) {
      return { messagesActions: [], resyncRequired: true };
    }
    provenance = parsed.data;
  }

  if (
    ['mode_changed', 'session_switched', 'reconnected', 'session_id'].includes(msg.type) &&
    'mode' in msg &&
    (msg.mode === 'ask' || msg.mode === 'agent' || msg.mode === 'auto')
  ) {
    result.modeUpdate = msg.mode;
  }

  switch (msg.type) {
    case '_open':
      result.connectionUpdate = { status: 'connected' };
      break;
    case '_close':
      result.connectionUpdate = { status: 'disconnected' };
      break;

    // ── v2 handshake events ────────────────────────────────────────────────

    case 'reconnected':
      // Running state derived from replayed session_state_changed events,
      // not from the reconnected message payload.
      result.connectionUpdate = { status: 'connected' };
      callbacks.onReconnected?.();
      break;

    case 'session_reconnect_snapshot':
      // The snapshot closes the replay boundary with authoritative durable
      // state, including when no lifecycle event exists after the client cursor.
      if (typeof msg.state === 'string' && VALID_CLIENT_STATES.has(msg.state)) {
        result.messagesActions.push({
          type: 'SESSION_STATE_CHANGED',
          state: msg.state as ClientSessionState,
        });
      } else if (typeof msg.state === 'string') {
        console.warn('[mitzo] unknown reconnect snapshot state:', msg.state);
      }
      if (Array.isArray(msg.pendingPermissions)) {
        result.messagesActions.push({
          type: 'PERMISSION_SNAPSHOT',
          permissions: msg.pendingPermissions as PermissionRequest[],
        });
      }
      if (
        typeof msg.sessionId === 'string' &&
        typeof msg.cursor === 'number' &&
        Number.isSafeInteger(msg.cursor) &&
        msg.cursor >= 0
      ) {
        callbacks.onReconnectSnapshot?.(
          msg.sessionId,
          msg.cursor,
          msg.cursorValid !== false,
          typeof msg.offerId === 'string' ? msg.offerId : undefined,
        );
      }
      break;

    case 'session_takeover':
      // Legacy handoff notices do not end a shared conversation. Keep its
      // running state, transcript and approvals until authoritative events
      // arrive; durable replay of an old notice is equally harmless.
      break;

    case 'session_switched': {
      if (Array.isArray(msg.pendingPermissions)) {
        result.messagesActions.push({
          type: 'PERMISSION_SNAPSHOT',
          permissions: msg.pendingPermissions as PermissionRequest[],
        });
      }
      const tokens = msg.tokens as Record<string, unknown> | undefined;
      if (tokens) {
        callbacks.onTokensHydrated?.(tokens);
      }
      // Running state restored via replayed session_state_changed events
      break;
    }

    case 'session_cleared':
      break;

    // ── v1 handshake events (kept for backward compat) ─────────────────────

    case 'reattached':
      // Running state from server's session_state_changed events
      callbacks.setWsRunning?.(poolKey, true);
      result.connectionUpdate = { status: 'connected' };
      if (msg.sessionId) callbacks.onSessionAssigned(msg.sessionId as string);
      break;

    case 'reattach_failed':
      // Running state from server's session_state_changed events
      callbacks.setWsRunning?.(poolKey, false);
      result.connectionUpdate = { status: 'connected' };
      if (state.currentSessionId && callbacks.fetchMessages) {
        const sessionId = state.currentSessionId;
        callbacks
          .fetchMessages(sessionId)
          .then((msgs) => {
            if (Array.isArray(msgs) && msgs.length > 0) {
              callbacks.onMessagesRestored?.(msgs);
            }
          })
          .catch(() => {});
      }
      break;

    case 'session_info':
      result.messagesActions.push({
        type: 'SESSION_INFO',
        branch: msg.branch as string,
        isWorktree: msg.worktree as boolean,
        wtId: msg.wtId as string | undefined,
      });
      break;

    case 'boot_context': {
      const receipt =
        msg.receipt === undefined ? undefined : AgentContextReceiptSchema.safeParse(msg.receipt);
      if (receipt && !receipt.success) return { messagesActions: [], resyncRequired: true };
      const source =
        msg.source === 'contexgin' || msg.source === 'sandbox' ? msg.source : 'local-fallback';
      const sourceCount = typeof msg.sourceCount === 'number' ? msg.sourceCount : 0;
      const tokenCount = typeof msg.tokenCount === 'number' ? msg.tokenCount : 0;
      const tokenBudget = typeof msg.tokenBudget === 'number' ? msg.tokenBudget : 0;

      // Parse rich source metadata — accept objects with path+kind, fall back to string-only
      const rawSources = Array.isArray(msg.sources) ? msg.sources : [];
      const sources: Array<{ path: string; kind: string }> = [];
      for (const s of rawSources) {
        if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).path === 'string') {
          const obj = s as Record<string, unknown>;
          sources.push({
            path: obj.path as string,
            kind: typeof obj.kind === 'string' ? obj.kind : 'reference',
          });
        } else if (typeof s === 'string') {
          sources.push({ path: s, kind: 'reference' });
        }
      }

      // Parse section metadata (shared shape for included + trimmed)
      const parseSections = (
        raw: unknown[],
      ): Array<{ source: string; heading: string; tokens: number; content: string }> => {
        const sections: Array<{
          source: string;
          heading: string;
          tokens: number;
          content: string;
        }> = [];
        for (const t of raw) {
          if (t && typeof t === 'object') {
            const obj = t as Record<string, unknown>;
            sections.push({
              source: typeof obj.source === 'string' ? obj.source : '',
              heading: typeof obj.heading === 'string' ? obj.heading : '',
              tokens: typeof obj.tokens === 'number' ? obj.tokens : 0,
              content: typeof obj.content === 'string' ? obj.content : '',
            });
          }
        }
        return sections;
      };

      const included = parseSections(Array.isArray(msg.included) ? msg.included : []);
      const trimmed = parseSections(Array.isArray(msg.trimmed) ? msg.trimmed : []);
      const fullMarkdown = typeof msg.fullMarkdown === 'string' ? msg.fullMarkdown : undefined;

      result.messagesActions.push({
        type: 'SET_BOOT_CONTEXT',
        bootContext: {
          source,
          sourceCount,
          tokenCount,
          tokenBudget,
          sources,
          included,
          trimmed,
          fullMarkdown,
          ...(receipt?.success ? { receipt: receipt.data } : {}),
        },
      });
      break;
    }

    case 'worktree_opened':
      result.messagesActions.push({
        type: 'WORKTREE_OPENED',
        repoName: msg.repoName as string,
        path: msg.path as string,
      });
      break;

    case 'session_id':
      callbacks.onSessionAssigned(msg.sessionId as string);
      break;

    case 'session_renamed':
      callbacks.onSessionRenamed?.(msg.name as string);
      break;

    case 'session_state_changed': {
      // Server-authoritative state — derive running from this event only
      if (typeof msg.state === 'string' && VALID_CLIENT_STATES.has(msg.state)) {
        result.messagesActions.push({
          type: 'SESSION_STATE_CHANGED',
          state: msg.state as ClientSessionState,
        });
      } else if (typeof msg.state === 'string') {
        console.warn('[mitzo] unknown session state:', msg.state);
      }
      break;
    }

    case 'message_reply_context': {
      const context = MessageReplyContextSchema.safeParse(msg.context);
      if (typeof msg.messageId === 'string' && context.success)
        result.messagesActions.push({
          type: 'MESSAGE_REPLY',
          messageId: msg.messageId,
          context: context.data,
        });
      break;
    }
    case 'ordinary_reply_source':
      if (typeof msg.messageId === 'string' && typeof msg.replyToMessageId === 'string')
        result.messagesActions.push({
          type: 'REPLY_SOURCE',
          ...(typeof msg.seq === 'number' ? { seq: msg.seq } : {}),
          messageId: msg.messageId,
          replyToMessageId: msg.replyToMessageId,
        });
      break;
    case 'ordinary_provider_dispatch_started':
      if (typeof msg.messageId === 'string')
        result.messagesActions.push({
          type: 'COMMAND_STATE',
          seq: typeof msg.seq === 'number' ? msg.seq : undefined,
          messageId: msg.messageId,
          commandState: 'running',
        });
      break;
    case 'ordinary_command_state':
      if (
        typeof msg.messageId === 'string' &&
        [
          'queued',
          'running',
          'completed',
          'interrupted',
          'failed',
          'cancelled',
          'steering',
          'steered',
          'uncertain',
        ].includes(String(msg.commandState))
      )
        result.messagesActions.push({
          type: 'COMMAND_STATE',
          seq: typeof msg.seq === 'number' ? msg.seq : undefined,
          messageId: msg.messageId,
          commandState: msg.commandState as import('@mitzo/protocol').CommandState,
          ...(msg.behindTurn === true ? { behindTurn: true } : {}),
        });
      break;
    case 'ordinary_command_edited':
      if (typeof msg.messageId === 'string' && typeof msg.text === 'string')
        result.messagesActions.push({
          type: 'COMMAND_EDITED',
          seq: typeof msg.seq === 'number' ? msg.seq : undefined,
          messageId: msg.messageId,
          text: msg.text,
        });
      break;
    case 'ordinary_command_completed':
      if (
        typeof msg.messageId === 'string' &&
        ['completed', 'interrupted', 'failed'].includes(String(msg.status))
      )
        result.messagesActions.push({
          type: 'COMMAND_STATE',
          seq: typeof msg.seq === 'number' ? msg.seq : undefined,
          messageId: msg.messageId,
          commandState: msg.status as 'completed' | 'interrupted' | 'failed',
        });
      break;
    case 'message_retracted': {
      const target = MessageRetractionSchema.safeParse(msg);
      if (
        !target.success ||
        typeof msg.sessionId !== 'string' ||
        msg.sessionId !== state.currentSessionId ||
        'seatId' in msg ||
        'symposiumProvenance' in msg
      )
        return { messagesActions: [], resyncRequired: true };
      result.messagesActions.push({ type: 'MESSAGE_RETRACTED', ...target.data });
      break;
    }
    case 'message_start':
      result.messagesActions.push({
        type: 'MESSAGE_START',
        messageId: msg.messageId as string,
        ...(typeof msg.seq === 'number' && Number.isSafeInteger(msg.seq)
          ? { startedSeq: msg.seq }
          : {}),
      });
      break;

    case 'block_start':
      result.messagesActions.push({
        type: 'BLOCK_START',
        messageId: msg.messageId as string,
        blockId: msg.blockId as string,
        blockType: msg.blockType as BlockType,
        toolName: msg.toolName as string | undefined,
      });
      break;

    case 'block_delta':
      result.messagesActions.push({
        type: 'BLOCK_DELTA',
        messageId: msg.messageId as string,
        blockId: msg.blockId as string,
        blockType: msg.blockType as BlockType,
        delta: msg.delta as string,
      });
      break;

    case 'block_end':
      result.messagesActions.push({
        type: 'BLOCK_END',
        messageId: msg.messageId as string,
        blockId: msg.blockId as string,
        blockType: msg.blockType as BlockType,
        toolName: msg.toolName as string | undefined,
        toolId: msg.toolId as string | undefined,
        input: msg.input as string | undefined,
        rawInput: msg.rawInput as RawToolInput | undefined,
      });
      break;

    case 'tool_result':
      result.messagesActions.push({
        type: 'TOOL_RESULT',
        toolId: msg.toolId as string,
        result: msg.result as string,
        isError: (msg.isError as boolean) ?? false,
        images: Array.isArray(msg.images) ? (msg.images as ToolResultImage[]) : undefined,
      });
      break;

    case 'message_end':
      result.messagesActions.push({
        type: 'MESSAGE_END',
        messageId: msg.messageId as string,
        sessionId: msg.sessionId as string | undefined,
      });
      if (msg.sessionId && !state.currentSessionId) {
        callbacks.onSessionAssigned(msg.sessionId as string);
      }
      break;

    case 'message_snapshot':
      if (Array.isArray(msg.blocks)) {
        result.messagesActions.push({
          type: 'MESSAGE_SNAPSHOT',
          messageId: msg.messageId as string,
          ...(typeof msg.replyToMessageId === 'string'
            ? { replyToMessageId: msg.replyToMessageId }
            : {}),
          ...(typeof msg.startedSeq === 'number' && Number.isSafeInteger(msg.startedSeq)
            ? { startedSeq: msg.startedSeq }
            : {}),
          blocks: msg.blocks as FinishedBlock[],
        });
      }
      break;

    case 'session_end': {
      result.messagesActions.push({
        type: 'SESSION_END',
        sessionId: msg.sessionId as string | undefined,
      });
      if (!provenance) callbacks.setWsRunning?.(poolKey, false);
      if (msg.sessionId && !state.currentSessionId) {
        callbacks.onSessionAssigned(msg.sessionId as string);
      }
      break;
    }

    case 'permission_request':
      result.messagesActions.push({
        type: 'PERMISSION_REQUEST',
        payload: {
          permId: msg.permId as string,
          sessionId: msg.sessionId as string | undefined,
          expiresAt: msg.expiresAt as number | undefined,
          questions: msg.questions as import('@mitzo/protocol').UserQuestion[] | undefined,
          toolName: msg.toolName as string,
          toolInput: msg.toolInput as string,
          title: msg.title as string | undefined,
          description: msg.description as string | undefined,
          displayName: msg.displayName as string | undefined,
          tier: msg.tier as ToolTier | undefined,
          approvalScope: msg.approvalScope as 'session' | 'conversation' | 'request' | undefined,
          ...(typeof msg.allowSessionGrant === 'boolean'
            ? { allowSessionGrant: msg.allowSessionGrant }
            : {}),
          ...(msg.reviewKind === 'telos_source' ? { reviewKind: 'telos_source' as const } : {}),
          ...(msg.recoveryOnly === true ? { recoveryOnly: true as const } : {}),
          ...(typeof msg.sessionGrantDescription === 'string'
            ? { sessionGrantDescription: msg.sessionGrantDescription }
            : {}),
        },
      });
      break;

    case 'permission_resolved':
    case 'permission_timeout':
      result.messagesActions.push({
        type: 'PERMISSION_TIMEOUT',
        permId: msg.permId as string,
      });
      break;

    case 'permission_response_rejected':
      if (Array.isArray(msg.pendingPermissions)) {
        result.messagesActions.push({
          type: 'PERMISSION_SNAPSHOT',
          permissions: msg.pendingPermissions as PermissionRequest[],
        });
      }
      result.messagesActions.push({
        type: 'PERMISSION_REJECTED',
        permId: msg.permId as string,
        error: msg.error as string,
      });
      break;

    case 'native_command_result':
      result.messagesActions.push({
        type: 'NATIVE_COMMAND_RESULT',
        command: msg.command as string,
        content: msg.content as string,
      });
      break;

    case 'reasoning_event':
      // Reasoning events stream during /deliberate and /fuse execution.
      // v1: no-op (final result arrives as native_command_result).
      // v2: ReasoningThread component will consume these for live streaming.
      break;

    case 'session_close_ack':
      if (msg.accepted) {
        result.messagesActions.push({
          type: 'NATIVE_COMMAND_RESULT',
          command: 'close',
          content: 'Session closing... The agent will commit work and write a summary.',
        });
        // Safety net: server's 'no active agent' path may not emit
        // session_state_changed, so clear running inline.
        result.messagesActions.push({ type: 'SESSION_STATE_CHANGED', state: 'idle' });
      }
      break;

    case 'skill_invoked':
      break;

    case 'subscribed':
      // Running state from session_state_changed events, not subscribed payload
      if (msg.running) {
        callbacks.setWsRunning?.(poolKey, true);
      }
      break;

    case 'agent_message': {
      const projection = AgentMessageProjectionSchema.safeParse(msg.projection);
      if (!projection.success || typeof msg.seq !== 'number' || !Number.isSafeInteger(msg.seq)) {
        result.resyncRequired = true;
        break;
      }
      result.messagesActions.push({
        type: 'AGENT_MESSAGE',
        projection: projection.data,
        seq: msg.seq,
      });
      break;
    }
    case 'user_message':
      if (MessageReplyContextSchema.safeParse(msg.inReplyTo).success)
        result.messagesActions.push({
          type: 'MESSAGE_REPLY',
          messageId: msg.messageId as string,
          context: MessageReplyContextSchema.parse(msg.inReplyTo),
        });
      result.messagesActions.push({
        type: 'USER_MESSAGE_RECEIVED',
        messageId: msg.messageId as string,
        ...(typeof msg.steersMessageId === 'string'
          ? { steersMessageId: msg.steersMessageId }
          : {}),
        ...(typeof msg.seq === 'number' && Number.isSafeInteger(msg.seq)
          ? { startedSeq: msg.seq }
          : {}),
        text: msg.text as string,
        images: Array.isArray(msg.images) ? (msg.images as string[]) : undefined,
        sourceSnapshots: SourceSnapshotsSchema.safeParse(msg.sourceSnapshots).data,
        contextBlocks: Array.isArray(msg.contextBlocks)
          ? (msg.contextBlocks as string[])
          : undefined,
      });
      if (msg.commandState === 'steering')
        result.messagesActions.push({
          type: 'COMMAND_STATE',
          messageId: msg.messageId as string,
          commandState: 'steering',
        });
      break;

    case 'session_control_rejected': {
      if (
        typeof msg.sessionId === 'string' &&
        typeof msg.control === 'string' &&
        ['stop', 'send', 'interrupt', 'close'].includes(msg.control) &&
        typeof msg.error === 'string'
      )
        result.messagesActions.push({
          type: 'CONTROL_REJECTED',
          error: msg.error,
          ...(typeof msg.clientMsgId === 'string' ? { clientMsgId: msg.clientMsgId } : {}),
        });
      break;
    }

    case 'error': {
      const errorMsg = msg.error as string;

      if (msg.nonfatal !== true) callbacks.setWsRunning?.(poolKey, false);
      result.messagesActions.push({
        type: msg.nonfatal === true ? 'CONTROL_REJECTED' : 'ERROR',
        error: errorMsg || 'Unknown error',
        ...(msg.nonfatal === true && typeof msg.seq === 'number'
          ? { retainedFailureSeq: msg.seq }
          : {}),
      });
      break;
    }

    // Task system messages
    case 'task_state':
      result.tasksUpdate = { type: 'task_state', tasks: msg.tasks as Task[] };
      break;

    case 'task_updated':
      result.tasksUpdate = { type: 'task_updated', task: msg.task as Task };
      break;

    case 'task_deleted':
      result.tasksUpdate = { type: 'task_deleted', taskId: msg.taskId as string };
      break;

    case 'loop_status':
      result.tasksUpdate = {
        type: 'loop_status',
        status: {
          state: msg.state as LoopStatus['state'],
          goalId: (msg.goalId as string | null) ?? null,
          activeTaskId: (msg.activeTaskId as string | null) ?? null,
          progress: (msg.progress as LoopStatus['progress']) ?? null,
          specMode: (msg.specMode as boolean) ?? false,
          awaitingApproval: (msg.awaitingApproval as boolean) ?? false,
          spawnEnabled: (msg.spawnEnabled as boolean) ?? false,
        },
      };
      break;

    case 'workload_item_created':
      result.workloadUpdate = { type: 'workload_item_created', item: msg.item as WorkloadItem };
      break;

    case 'workload_item_updated':
      result.workloadUpdate = { type: 'workload_item_updated', item: msg.item as WorkloadItem };
      break;

    case 'workload_batch_updated':
      result.workloadUpdate = {
        type: 'workload_batch_updated',
        items: msg.items as WorkloadItem[],
        created: (msg.created as number) ?? 0,
      };
      break;

    case 'token_update': {
      // Build partial update, omitting undefined fields so the store spread
      // does not clobber existing values (mid-turn updates lack sessionTotal).
      const tu: Partial<TokensState> = {
        agentContext: msg.agentContext as number,
        turnIndex: msg.turnIndex as number,
      };
      if (Object.hasOwn(msg, 'tokenLimits')) {
        const limits = ModelTokenLimitsSchema.safeParse(msg.tokenLimits);
        tu.tokenLimits = limits.success ? limits.data : null;
      }
      if (msg.contextCeiling != null) tu.contextCeiling = msg.contextCeiling as number;
      if (msg.sessionTotal != null) tu.sessionTotal = msg.sessionTotal as number;
      if (msg.sessionTotalStatus === 'observed' || msg.sessionTotalStatus === 'unknown')
        tu.sessionTotalStatus = msg.sessionTotalStatus;
      if (msg.numTurns != null) tu.numTurns = msg.numTurns as number;
      if (msg.numCompactions != null) tu.numCompactions = msg.numCompactions as number;
      if (
        msg.compactionPhase === 'compacting' ||
        msg.compactionPhase === 'completed' ||
        msg.compactionPhase === 'failed' ||
        msg.compactionPhase === 'interrupted' ||
        msg.compactionPhase === 'unknown'
      )
        tu.compactionPhase = msg.compactionPhase;
      result.tokensUpdate = tu;
      break;
    }

    // Progress tracking messages
    case 'progress_start':
      result.progressUpdate = {
        type: 'start',
        progressId: msg.progressId as string,
        messageId: msg.messageId as string,
        ...(provenance ? { symposiumProvenance: provenance } : {}),
        sourceToolId: msg.sourceToolId as string | undefined,
        items: msg.items as ProgressItem[],
      };
      break;

    case 'progress_update':
      result.progressUpdate = {
        type: 'update',
        progressId: msg.progressId as string,
        ...(provenance ? { symposiumProvenance: provenance } : {}),
        itemId: msg.itemId as string,
        status: msg.status as ProgressItemStatus,
      };
      break;

    case 'progress_replace':
      result.progressUpdate = {
        type: 'replace',
        progressId: msg.progressId as string,
        ...(provenance ? { symposiumProvenance: provenance } : {}),
        sourceToolId: msg.sourceToolId as string | undefined,
        items: msg.items as ProgressItem[],
      };
      break;

    case 'inbox_updated':
      result.inboxRefresh = true;
      break;

    // Subagent lifecycle messages
    case 'subagent_start':
      result.messagesActions.push({
        type: 'SUBAGENT_START',
        parentBlockId: msg.parentBlockId as string,
        subagentMessageId: msg.subagentMessageId as string,
        backgroundTask: parseBackgroundTaskObservation(msg.backgroundTask),
      });
      break;

    case 'subagent_block_start':
      result.messagesActions.push({
        type: 'SUBAGENT_BLOCK_START',
        parentBlockId: msg.parentBlockId as string,
        blockId: msg.blockId as string,
        blockType: msg.blockType as BlockType,
        toolName: msg.toolName as string | undefined,
      });
      break;

    case 'subagent_block_delta':
      result.messagesActions.push({
        type: 'SUBAGENT_BLOCK_DELTA',
        parentBlockId: msg.parentBlockId as string,
        blockId: msg.blockId as string,
        delta: msg.delta as string,
      });
      break;

    case 'subagent_block_end':
      result.messagesActions.push({
        type: 'SUBAGENT_BLOCK_END',
        parentBlockId: msg.parentBlockId as string,
        blockId: msg.blockId as string,
        toolName: msg.toolName as string | undefined,
        toolId: msg.toolId as string | undefined,
        input: msg.input as string | undefined,
        rawInput: msg.rawInput as RawToolInput | undefined,
      });
      break;

    case 'subagent_tool_result':
      result.messagesActions.push({
        type: 'SUBAGENT_TOOL_RESULT',
        parentBlockId: msg.parentBlockId as string,
        toolId: msg.toolId as string,
        result: msg.result as string,
        isError: (msg.isError as boolean) ?? false,
        images: Array.isArray(msg.images) ? (msg.images as ToolResultImage[]) : undefined,
      });
      break;

    case 'subagent_end':
      result.messagesActions.push({
        type: 'SUBAGENT_END',
        parentBlockId: msg.parentBlockId as string,
        ...(msg.status === 'cancelled' && msg.stopReason === 'process_restart'
          ? { stopReason: 'process_restart' as const }
          : {}),
        status: msg.status as import('@mitzo/protocol').SubagentStatus | undefined,
        diagnostic: msg.diagnostic as import('@mitzo/protocol').SubagentDiagnostic | undefined,
        summary: msg.summary as string | undefined,
        usage: msg.usage as
          | {
              inputTokens: number;
              outputTokens: number;
              cacheReadTokens: number;
              cacheCreationTokens: number;
            }
          | undefined,
      });
      break;

    case 'subagent_cancelled':
      result.messagesActions.push({
        type: 'SUBAGENT_END',
        parentBlockId: msg.parentBlockId as string,
        summary: 'Cancelled',
        status: 'cancelled',
      });
      break;
  }

  if (typeof envelope.type === 'string' && envelope.type.startsWith('subagent_')) {
    result.messagesActions = result.messagesActions.map((action) => ({
      ...action,
      backgroundTask: parseBackgroundTaskObservation(envelope.backgroundTask),
      ...(Number.isSafeInteger(envelope.seq) && (envelope.seq as number) > 0
        ? { subagentEventSeq: envelope.seq as number }
        : {}),
    }));
  }
  if (
    typeof envelope.type === 'string' &&
    envelope.type.startsWith('subagent_') &&
    typeof envelope.messageId === 'string'
  ) {
    result.messagesActions = result.messagesActions.map((action) => ({
      ...action,
      attributedMessageId: envelope.messageId as string,
    }));
  }
  if (provenance) {
    result.messagesActions = result.messagesActions.map((action) => ({
      ...action,
      symposiumProvenance: provenance,
      ...(typeof envelope.messageId === 'string' && envelope.messageId.length > 0
        ? { attributedMessageId: envelope.messageId }
        : {}),
    }));
  }
  return result;
}
