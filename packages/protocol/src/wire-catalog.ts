/**
 * Wire catalog — every message the Mitzo clients (web and iOS) exchange with
 * the server, with the schema its recorded fixtures must satisfy.
 *
 * Channels:
 * - `chat`: the session stream. Client → server commands travel over the v2
 *   WebSocket or as POST /api/chat/* bodies (same schemas). Server → client
 *   events travel over the v2 WebSocket or the SSE stream at /api/chat/events.
 * - `events`: named SSE broadcasts consumed through the client EventBus.
 *
 * Server → client schemas describe what the client reads. They are test-only:
 * the client still accepts unknown shapes at runtime. See
 * docs/protocol/wire-fixtures.md for how to change a message.
 */

import { z } from 'zod';
import {
  HelloMessage,
  ReconnectMessage,
  ReconnectSnapshotAppliedMessage,
  SessionEventAppliedMessage,
  WatchMessage,
  UnwatchMessage,
  SwitchSessionMessage,
  SessionSuspendMessage,
  SessionCloseMessage,
  V2SendMessage,
  V2InterruptMessage,
  V2StopMessage,
  V2PermissionResponseMessage,
  V2SetModeMessage,
} from './ws-schemas-v2.js';
import { AgentMessageProjectionSchema } from './agent-communication.js';
import { MessageReplyContextSchema } from './message-reply.js';
import { MessageRetractionSchema } from './message-retraction.js';

export type WireChannel = 'chat' | 'events';
export type WireDirection = 'client-to-server' | 'server-to-client';
/** `legacy`: only the v1 handler sends it; the current clients never receive it. */
export type WireStatus = 'current' | 'legacy';

export interface WireMessageEntry {
  channel: WireChannel;
  direction: WireDirection;
  type: string;
  status: WireStatus;
  schema: z.ZodType;
}

// ─── Server → client chat stream ───────────────────────────────────────────

const id = z.string().min(1);
const seq = z.number().int().nonnegative();
const blockType = z.enum(['text', 'thinking', 'redacted_thinking', 'tool_use']);
const mode = z.enum(['ask', 'agent', 'auto']);

/** Fields any session event may carry: routing, ordering and Symposium attribution. */
const envelope = {
  sessionId: id.optional(),
  seq: seq.optional(),
  prevSessionSeq: seq.optional(),
  seatId: z.string().optional(),
  symposiumProvenance: z.unknown().optional(),
};

function event<T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.looseObject({ type: z.literal(type), ...envelope, ...shape });
}

const subagent = {
  parentBlockId: id,
  messageId: id.optional(),
  backgroundTask: z.unknown().optional(),
};

const serverToClientChat: Record<string, { schema: z.ZodType; status?: WireStatus }> = {
  // Connection and replay
  welcome: { schema: event('welcome', { connectionId: id }) },
  reconnected: {
    schema: event('reconnected', {
      sessions: z
        .array(z.looseObject({ sessionId: id, replayed: z.number().int().nonnegative() }))
        .optional(),
    }),
  },
  session_reconnect_snapshot: {
    schema: event('session_reconnect_snapshot', {
      sessionId: id,
      cursor: seq,
      offerId: z.string().optional(),
      cursorValid: z.boolean().optional(),
      state: z.string().optional(),
      pendingPermissions: z.array(z.unknown()).optional(),
    }),
  },
  reconnect_snapshot_confirmed: {
    schema: event('reconnect_snapshot_confirmed', { sessionId: id, cursor: seq, offerId: id }),
  },
  session_resumed: { schema: event('session_resumed', { sessionId: id }) },
  session_switched: {
    schema: event('session_switched', {
      pendingPermissions: z.array(z.unknown()).optional(),
      tokens: z.record(z.string(), z.unknown()).optional(),
      mode: mode.optional(),
    }),
  },
  session_takeover: { schema: event('session_takeover', {}) },
  session_cleared: { schema: event('session_cleared', {}) },
  auth_expired: { schema: event('auth_expired', { reason: z.string().optional() }) },
  _probe: { schema: event('_probe', { nonce: id }) },
  update_available: { schema: event('update_available', {}) },
  inbox_updated: { schema: event('inbox_updated', {}) },
  // Session metadata
  session_id: { schema: event('session_id', { sessionId: id, mode: mode.optional() }) },
  session_info: {
    // The server omits `branch` for a workspace without a feature branch.
    schema: event('session_info', { branch: z.string().optional(), worktree: z.boolean() }),
  },
  boot_context: {
    schema: event('boot_context', {
      source: z.string().optional(),
      sourceCount: z.number().optional(),
      tokenCount: z.number().optional(),
      tokenBudget: z.number().optional(),
      sources: z.array(z.unknown()).optional(),
      included: z.array(z.unknown()).optional(),
      trimmed: z.array(z.unknown()).optional(),
    }),
  },
  worktree_opened: { schema: event('worktree_opened', { repoName: z.string(), path: z.string() }) },
  session_renamed: { schema: event('session_renamed', { name: z.string() }) },
  session_state_changed: { schema: event('session_state_changed', { state: z.string() }) },
  mode_changed: { schema: event('mode_changed', { mode }) },
  token_update: {
    schema: event('token_update', {
      agentContext: z.number().optional(),
      turnIndex: z.number().optional(),
    }),
  },
  session_close_ack: { schema: event('session_close_ack', { accepted: z.boolean() }) },
  session_control_rejected: {
    schema: event('session_control_rejected', {
      sessionId: id,
      control: z.enum(['stop', 'send', 'interrupt', 'close']),
      error: z.string(),
      clientMsgId: z.string().optional(),
    }),
  },
  error: {
    schema: event('error', { error: z.string(), nonfatal: z.boolean().optional() }),
  },
  // Turns and transcript
  user_message: {
    schema: event('user_message', {
      messageId: id,
      text: z.string(),
      steersMessageId: z.string().optional(),
      images: z.array(z.unknown()).optional(),
      contextBlocks: z.array(z.string()).optional(),
      sourceSnapshots: z.unknown().optional(),
      inReplyTo: z.unknown().optional(),
      commandState: z.string().optional(),
    }),
  },
  message_start: { schema: event('message_start', { messageId: id }) },
  block_start: {
    schema: event('block_start', {
      messageId: id,
      blockId: id,
      blockType,
      toolName: z.string().optional(),
    }),
  },
  block_delta: {
    schema: event('block_delta', { messageId: id, blockId: id, blockType, delta: z.string() }),
  },
  block_end: {
    schema: event('block_end', {
      messageId: id,
      blockId: id,
      blockType,
      toolName: z.string().optional(),
      toolId: z.string().optional(),
      input: z.string().optional(),
      rawInput: z.unknown().optional(),
    }),
  },
  tool_result: {
    schema: event('tool_result', {
      toolId: id,
      result: z.string(),
      isError: z.boolean().optional(),
      images: z.array(z.unknown()).optional(),
    }),
  },
  message_end: { schema: event('message_end', { messageId: id }) },
  message_snapshot: {
    schema: event('message_snapshot', {
      messageId: id,
      blocks: z.array(z.unknown()),
      replyToMessageId: z.string().optional(),
      startedSeq: seq.optional(),
    }),
  },
  session_end: { schema: event('session_end', {}) },
  message_reply_context: {
    schema: event('message_reply_context', { messageId: id, context: MessageReplyContextSchema }),
  },
  // The client forces a resync for a retraction carrying Symposium attribution.
  message_retracted: {
    schema: event('message_retracted', {
      sessionId: id,
      ...MessageRetractionSchema.shape,
      seatId: z.never().optional(),
      symposiumProvenance: z.never().optional(),
    }),
  },
  agent_message: {
    schema: event('agent_message', { seq, projection: AgentMessageProjectionSchema }),
  },
  native_command_result: {
    schema: event('native_command_result', { command: z.string(), content: z.string() }),
  },
  reasoning_event: { schema: event('reasoning_event', {}) },
  skill_invoked: {
    schema: event('skill_invoked', {
      name: id,
      source: z.string().optional(),
      arguments: z.string().optional(),
    }),
  },
  // Ordinary command lifecycle
  ordinary_reply_source: {
    schema: event('ordinary_reply_source', { messageId: id, replyToMessageId: id }),
  },
  ordinary_provider_dispatch_started: {
    schema: event('ordinary_provider_dispatch_started', { messageId: id }),
  },
  /** The operator reworded a command that still waited behind a turn. */
  ordinary_command_edited: {
    schema: event('ordinary_command_edited', { messageId: id, text: z.string() }),
  },
  ordinary_command_state: {
    schema: event('ordinary_command_state', {
      messageId: id,
      commandState: z.enum([
        'queued',
        'running',
        'completed',
        'interrupted',
        'failed',
        'cancelled',
        'steering',
        'steered',
        'uncertain',
      ]),
      /** With `queued`: another command was active or ahead of this one. */
      behindTurn: z.boolean().optional(),
    }),
  },
  ordinary_command_completed: {
    schema: event('ordinary_command_completed', {
      messageId: id,
      status: z.enum(['completed', 'interrupted', 'failed']),
    }),
  },
  ordinary_start_progress: {
    schema: event('ordinary_start_progress', {
      clientMsgId: id,
      phase: z.enum(['workspace', 'starting', 'started', 'failed']),
    }),
  },
  codex_queue: { schema: event('codex_queue', {}) },
  // Approvals
  permission_request: {
    schema: event('permission_request', {
      permId: id,
      toolName: z.string(),
      toolInput: z.string(),
      expiresAt: z.number().optional(),
      questions: z.array(z.unknown()).optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      displayName: z.string().optional(),
      tier: z.enum(['safe', 'standard', 'elevated', 'unknown']).optional(),
      approvalScope: z.enum(['session', 'conversation', 'request']).optional(),
    }),
  },
  permission_resolved: { schema: event('permission_resolved', { permId: id }) },
  permission_timeout: { schema: event('permission_timeout', { permId: id }) },
  permission_response_rejected: {
    schema: event('permission_response_rejected', {
      permId: id,
      error: z.string(),
      pendingPermissions: z.array(z.unknown()).optional(),
    }),
  },
  // Progress
  progress_start: {
    schema: event('progress_start', {
      progressId: id,
      messageId: id,
      items: z.array(z.unknown()),
      sourceToolId: z.string().optional(),
    }),
  },
  progress_update: {
    schema: event('progress_update', {
      progressId: id,
      itemId: id,
      status: z.enum(['pending', 'in_progress', 'done']),
    }),
  },
  progress_replace: {
    schema: event('progress_replace', { progressId: id, items: z.array(z.unknown()) }),
  },
  // Subagents
  subagent_start: { schema: event('subagent_start', { ...subagent, subagentMessageId: id }) },
  subagent_block_start: {
    schema: event('subagent_block_start', {
      ...subagent,
      blockId: id,
      blockType,
      toolName: z.string().optional(),
    }),
  },
  subagent_block_delta: {
    schema: event('subagent_block_delta', { ...subagent, blockId: id, delta: z.string() }),
  },
  subagent_block_end: {
    schema: event('subagent_block_end', {
      ...subagent,
      blockId: id,
      toolName: z.string().optional(),
      toolId: z.string().optional(),
    }),
  },
  subagent_tool_result: {
    schema: event('subagent_tool_result', { ...subagent, toolId: id, result: z.string() }),
  },
  subagent_end: {
    schema: event('subagent_end', {
      ...subagent,
      status: z.enum(['running', 'completed', 'failed', 'cancelled', 'unavailable']).optional(),
      summary: z.string().optional(),
    }),
  },
  subagent_cancelled: { schema: event('subagent_cancelled', subagent) },
  // Task board and workload
  task_state: { schema: event('task_state', { tasks: z.array(z.unknown()) }) },
  task_updated: { schema: event('task_updated', { task: z.record(z.string(), z.unknown()) }) },
  task_deleted: { schema: event('task_deleted', { taskId: id }) },
  loop_status: { schema: event('loop_status', { state: z.string() }) },
  workload_item_created: {
    schema: event('workload_item_created', { item: z.record(z.string(), z.unknown()) }),
  },
  workload_item_updated: {
    schema: event('workload_item_updated', { item: z.record(z.string(), z.unknown()) }),
  },
  workload_batch_updated: {
    schema: event('workload_batch_updated', {
      items: z.array(z.unknown()),
      created: z.number().optional(),
    }),
  },
  // v1 handler only. The parser still handles them; the v2 and SSE clients never receive them.
  client_id: { status: 'legacy', schema: event('client_id', { clientId: id }) },
  reattached: { status: 'legacy', schema: event('reattached', {}) },
  reattach_failed: { status: 'legacy', schema: event('reattach_failed', {}) },
  subscribed: {
    status: 'legacy',
    schema: event('subscribed', { running: z.boolean().optional() }),
  },
};

// ─── Client → server chat commands ─────────────────────────────────────────

const clientToServerChat: z.ZodType[] = [
  HelloMessage,
  ReconnectMessage,
  ReconnectSnapshotAppliedMessage,
  SessionEventAppliedMessage,
  WatchMessage,
  UnwatchMessage,
  SwitchSessionMessage,
  SessionSuspendMessage,
  SessionCloseMessage,
  V2SendMessage,
  V2InterruptMessage,
  V2StopMessage,
  V2PermissionResponseMessage,
  V2SetModeMessage,
];

function literalType(schema: z.ZodType): string {
  // SessionEventAppliedMessage is refined; read the literal from its inner shape.
  const shape = (schema as unknown as { shape?: Record<string, z.ZodType> }).shape;
  const literal = shape?.type as unknown as { value?: unknown } | undefined;
  if (typeof literal?.value !== 'string') throw new Error('Wire schema has no literal type');
  return literal.value;
}

// ─── Server → client EventBus broadcasts ───────────────────────────────────

/** Event fixtures record `{ event, data }`, where `event` is the SSE event name. */
function broadcast<T extends string>(name: T, data: z.ZodType) {
  return z.strictObject({ event: z.literal(name), data });
}
const empty = z.looseObject({});

const serverToClientEvents: Record<string, z.ZodType> = {
  auth_expired: broadcast('auth_expired', z.looseObject({ reason: z.string() })),
  health: broadcast('health', z.looseObject({})),
  home_preferences: broadcast('home_preferences', empty),
  inbox_updated: broadcast('inbox_updated', empty),
  loop_status: broadcast('loop_status', z.looseObject({ state: z.string() })),
  notifications_changed: broadcast('notifications_changed', empty),
  seats_changed: broadcast('seats_changed', empty),
  session_activity: broadcast('session_activity', z.array(z.unknown())),
  session_launch_changed: broadcast('session_launch_changed', z.looseObject({ sessionId: id })),
  sessions_changed: broadcast('sessions_changed', empty),
  task_state: broadcast('task_state', z.looseObject({})),
  todo_update: broadcast('todo_update', z.looseObject({ action: z.string() })),
  // Content-free: a running chat's Tool Library degraded or recovered; clients
  // reread their own authorized chat's status.
  tool_library_status: broadcast(
    'tool_library_status',
    z.strictObject({ action: z.literal('refresh') }),
  ),
  // Content-free: a running chat's latest command started with reduced context
  // (or recovered); clients reread their own authorized chat's status.
  startup_context_status: broadcast(
    'startup_context_status',
    z.strictObject({ action: z.literal('refresh') }),
  ),
  update_available: broadcast('update_available', empty),
};

// ─── Catalog ───────────────────────────────────────────────────────────────

export const WIRE_CATALOG: readonly WireMessageEntry[] = [
  ...clientToServerChat.map((schema) => ({
    channel: 'chat' as const,
    direction: 'client-to-server' as const,
    type: literalType(schema),
    status: 'current' as const,
    schema,
  })),
  ...Object.entries(serverToClientChat).map(([type, entry]) => ({
    channel: 'chat' as const,
    direction: 'server-to-client' as const,
    type,
    status: entry.status ?? ('current' as const),
    schema: entry.schema,
  })),
  ...Object.entries(serverToClientEvents).map(([type, schema]) => ({
    channel: 'events' as const,
    direction: 'server-to-client' as const,
    type,
    status: 'current' as const,
    schema,
  })),
];

export function findWireEntry(
  channel: WireChannel,
  direction: WireDirection,
  type: string,
): WireMessageEntry | undefined {
  return WIRE_CATALOG.find(
    (entry) => entry.channel === channel && entry.direction === direction && entry.type === type,
  );
}

// ─── Fixture file format ───────────────────────────────────────────────────

/**
 * One recorded message. Stored at
 * packages/protocol/fixtures/wire/<channel>/<direction>/<type>/<name>.json.
 */
export const WireFixtureSchema = z.strictObject({
  fixtureVersion: z.literal(1),
  channel: z.enum(['chat', 'events']),
  direction: z.enum(['client-to-server', 'server-to-client']),
  type: z.string().min(1),
  /** `captured`: recorded from server code under test. `synthetic`: written by hand. */
  source: z.enum(['captured', 'synthetic']),
  /** For captured fixtures: the capture scenario that produced it. */
  capturedBy: z.string().optional(),
  description: z.string().min(1),
  message: z.unknown(),
});
export type WireFixture = z.infer<typeof WireFixtureSchema>;

// Test tooling: the scrub detector travels with the catalog subpath.
export { findSensitiveValues } from './wire-fixture-scrub.js';
