import type { ModelTokenLimits } from './token-limits.js';
import type { SourceSnapshot } from './source-snapshot.js';
import type { AccountBinding } from './account-binding.js';
import type { AgentLibraryVersion } from './agent-library.js';
import type { AgentContextSnapshot } from './agent-context-recipe.js';
import type { SessionType, SymposiumProvenance } from './symposium.js';
import type { SessionSeatRetired } from './seat.js';
export type { AccountBinding } from './account-binding.js';
// Unified protocol types — single source of truth for both server and frontends.
// Previously duplicated between server/session-registry.ts, server/tool-summary.ts,
// server/event-store.ts, and frontend/src/types/chat.ts.

// --- Modes & enums ---

export type MitzoMode = 'ask' | 'agent' | 'auto';
export type BlockType = 'text' | 'thinking' | 'redacted_thinking' | 'tool_use';
export type ToolTier = 'safe' | 'standard' | 'elevated' | 'unknown';
export type AgentDefinitionSource = 'contexgin' | 'local' | 'fallback';

export type ProviderFailureCategory =
  | 'overloaded'
  | 'rate_limited'
  /** A subscription plan's usage window is used up until it resets. Credit,
   * billing and spend caps do not reset on their own; they stay non-retryable
   * `rate_limited` account limits with billing guidance. */
  | 'usage_exhausted'
  | 'timeout'
  | 'transport'
  | 'policy'
  | 'context'
  | 'authentication'
  /** The selected model cannot accept part of the request's input content
   * (e.g. images for a text-only model). */
  | 'input_modality'
  | 'unknown';

/** Reviewed provider limit windows. Unknown native values are never persisted. */
export type ProviderUsageLimitType =
  | 'five_hour'
  | 'seven_day'
  | 'seven_day_opus'
  | 'seven_day_sonnet'
  | 'seven_day_overage_included'
  | 'overage'
  | 'credits'
  | 'spend_limit';

/** Sanitized provider failure data that is safe to persist and replay. */
export interface ProviderFailure {
  category: ProviderFailureCategory;
  code?: string;
  retryable: boolean;
  /** A retry may repeat work whose provider-side outcome is not known. */
  ambiguous: boolean;
  attempt: number;
  correlationId: string;
  retryAfterMs?: number;
  /** usage_exhausted: provider-reported reset (epoch milliseconds), when known. */
  resetsAt?: number;
  /** Which reviewed limit was reached, when known: a plan window on
   * usage_exhausted, or credits/spend_limit on a non-retryable rate_limited. */
  limitType?: ProviderUsageLimitType;
  /** usage_exhausted or account limit: the operator's own label for the account. */
  accountLabel?: string;
  message: string;
}

// --- Agent definition (shared between agent-loader and session-registry) ---

export interface AgentIdentity {
  name: string;
  description: string;
  mode?: 'narrow' | 'dynamic';
  role?: string;
}

export interface AgentProviderTiering {
  fast?: string | null;
  standard?: string | null;
  capable?: string | null;
}

export interface AgentProvider {
  default: string;
  tiering?: AgentProviderTiering;
}

export interface AgentContextConfig {
  budget?: number;
  sources?: { hubs?: Array<{ path: string; spokes?: string[] }> };
  priority?: string[];
  exclude?: string[];
  profile?: string;
}

export interface GovernanceBoundary {
  spoke: string;
  access: 'none' | 'read' | 'write';
}

export interface GovernanceApproval {
  required_for?: string[];
  auto_allow?: string[];
}

export interface AgentGovernance {
  boundaries?: GovernanceBoundary[];
  approval?: GovernanceApproval;
}

export interface AgentMemoryConfig {
  scope: 'none' | 'read' | 'read-write';
  vault?: string;
}

export interface AgentOutputConventions {
  commit_style?: string;
  response_format?: string | null;
}

export interface AgentOutput {
  conventions?: AgentOutputConventions;
  guides?: string[];
}

export interface AgentDefinition {
  identity: AgentIdentity;
  provider: AgentProvider;
  context?: AgentContextConfig;
  governance?: AgentGovernance;
  memory?: AgentMemoryConfig;
  output?: AgentOutput;
}

// --- Tool input ---

export interface RawToolInput {
  type: 'write' | 'diff' | 'command' | 'read' | 'agent';
  path?: string;
  contents?: string;
  old_string?: string;
  new_string?: string;
  command?: string;
  /** Language hint derived from file extension (e.g. 'typescript', 'python'). */
  language?: string;
  /** Agent tool: description of what the subagent is doing. */
  description?: string;
  /** Agent tool: the type of subagent (e.g. 'Explore', 'Plan'). */
  subagent_type?: string;
  /** Spawning command identity, authored by the native adapter after admission. */
  nativeSubagentCommandId?: string;
  /** Agent tool: the full prompt sent to the subagent. */
  prompt?: string;
}

// --- Snapshot (server-side current message state) ---

export interface SnapshotBlock {
  blockId: string;
  blockType: BlockType;
  content: string;
  done: boolean;
  toolName?: string;
  toolId?: string;
  toolInput?: string;
  rawInput?: RawToolInput;
}

export interface MessageSnapshot {
  messageId: string;
  blocks: SnapshotBlock[];
}

// --- Streaming message (frontend in-flight state) ---

export interface StreamingBlock {
  blockId: string;
  blockType: BlockType;
  content: string;
  done: boolean;
  toolName?: string;
  toolId?: string;
  toolInput?: string;
  rawInput?: RawToolInput;
  toolResult?: string;
  toolResultImages?: ToolResultImage[];
  toolError?: boolean;
  /** Owning execution ended without a result; no tool success/failure is implied. */
  toolInterrupted?: boolean;
  subagent?: StreamingSubagentState | FinishedSubagentState;
}

export type CommandState =
  | 'sending'
  | 'queued'
  | 'running'
  | 'completed'
  | 'ended'
  | 'interrupted'
  | 'failed'
  | 'cancelled'
  | 'steering'
  | 'steered'
  | 'uncertain';

export interface StreamingMessage {
  /** Public command identity only; provider thread and turn identifiers stay private. */
  replyToMessageId?: string;
  messageId: string;
  /** Durable message_start cursor, when known. */
  startedSeq?: number;
  /** Immutable seat execution snapshot; absent for ordinary chat. */
  symposiumProvenance?: SymposiumProvenance;
  blocks: Map<string, StreamingBlock>;
  blockOrder: string[];
}

// --- Finished message (persisted state) ---

export interface FinishedBlock {
  blockId: string;
  blockType: BlockType;
  content: string;
  toolName?: string;
  toolId?: string;
  toolInput?: string;
  rawInput?: RawToolInput;
  toolResult?: string;
  toolResultImages?: ToolResultImage[];
  toolError?: boolean;
  /** Display-only terminal observation; an actual late result takes precedence. */
  toolInterrupted?: boolean;
  subagent?: FinishedSubagentState;
}

export interface FinishedMessage {
  agentMessage?: import('./agent-communication.js').AgentMessageProjection;
  agentMessageSeq?: number;
  inReplyTo?: import('./message-reply.js').MessageReplyContext;
  replyToMessageId?: string;
  commandState?: CommandState;
  commandStateSeq?: number;
  steersMessageId?: string;
  messageId: string;
  /** Durable user_message or message_start cursor, when known. */
  startedSeq?: number;
  /** Exact durable completed message anchor; absent for interrupted or synthetic history. */
  completedSeq?: number;
  symposiumProvenance?: SymposiumProvenance;
  role: 'user' | 'assistant';
  blocks: FinishedBlock[];
  images?: string[];
  contextBlocks?: string[];
  /** Display projection of context already included in this message's prompt. */
  contextInjections?: import('./context-injection.js').ContextInjection[];
  sourceSnapshots?: SourceSnapshot[];
  timestamp?: number;
}

// --- Permission ---

export interface UserQuestion {
  allowFreeform?: boolean;
  isSecret?: boolean;
  id: string;
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
}

export type QuestionAnswers = Record<string, string[]>;

export interface PermissionRequest {
  /** Host-required source review; generic tool/session allowance is insufficient. */
  reviewKind?: 'telos_source';
  /** Continue only a previously approved immutable save; never new consent. */
  recoveryOnly?: true;
  permId: string;
  sessionId?: string;
  expiresAt?: number;
  questions?: UserQuestion[];
  toolName: string;
  toolInput: string;
  title?: string;
  description?: string;
  displayName?: string;
  tier?: ToolTier;
  approvalScope?: 'session' | 'conversation' | 'request';
  /** Display restriction only; absence preserves legacy retained-scope choices.
   * Never grants or changes the server's retained approval authority. */
  allowSessionGrant?: boolean;
  /** Server-supplied human description of the retained session scope. */
  sessionGrantDescription?: string;
  responseError?: string;
}

// --- Image attachment ---

export interface ImageAttachment {
  /** Source filename and PDF page label, retained with local drafts. */
  name?: string;
  data: string;
  mediaType: string;
  preview: string;
}

// --- Tool result image ---

/** Raw image extracted from SDK tool result content blocks (base64 data). */
export interface RawToolResultImage {
  data: string;
  mediaType: string;
}

/** Reference to a server-stored image (sent over WS / persisted in blocks). */
export interface ToolResultImage {
  id: string;
  mediaType: string;
}

// --- Session (client-facing) ---

export type SessionClosedBy = 'user' | 'auto' | 'abandoned';
/**
 * A retired chat (the operator's Retire, or the seat closing a worker's row):
 * it accepts no timers, queued prompts, PR wakes or peer messages and leaves
 * the default chat list until Reopen. History is kept. Not removal
 * (`isHidden`) and not a runtime close (`closedBy`).
 */
export interface SessionRetirement {
  at: number;
  by: 'operator' | 'seat';
}

export type SessionState =
  'CREATED' | 'STARTING' | 'ACTIVE' | 'DETACHED' | 'SUSPENDED' | 'CLOSING' | 'ENDED';

/**
 * Client-facing session state derived from the internal 7-state machine.
 * Mirrors Anthropic SDK convention: idle | running | requires_action.
 */
export type ClientSessionState = 'idle' | 'running' | 'requires_action';

/** Durable phase of one accepted execution, independent of transport connectivity. */
export type ExecutionPhase = 'RUNNING' | 'REQUIRES_ACTION' | 'STOPPING' | 'TERMINAL';

/** Closed set of replay-safe terminal outcomes. */
export type ExecutionTerminalReason =
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'interrupted'
  | 'closed'
  | 'abandoned'
  | 'server_restart'
  | 'startup_failed';

/** Immutable identity for one execution generation within a session. */
export interface ExecutionToken {
  sessionId: string;
  executionId: string;
  generation: number;
}

/** Canonical durable event emitted for each applied execution transition. */
export interface ExecutionStateChangedPayload extends ExecutionToken {
  type: 'execution_state_changed';
  phase: ExecutionPhase;
  clientState: ClientSessionState;
  terminalReason?: ExecutionTerminalReason;
  timestamp: number;
}

/** Durable lifecycle of one provider dispatch owned by an execution token. */
export type ProviderAttemptPhase = 'RUNNING' | 'TERMINAL';

/** Closed outcomes for provider work, including side-effect uncertainty. */
export type ProviderAttemptTerminalReason =
  'completed' | 'failed' | 'ambiguous' | 'cancelled' | 'server_restart';

/** Immutable identity for one provider dispatch within an execution. */
export interface ProviderAttemptToken extends ExecutionToken {
  providerAttemptId: string;
  attempt: number;
}

/** Canonical durable event emitted for each applied provider-attempt transition. */
export interface ProviderAttemptStateChangedPayload extends ProviderAttemptToken {
  type: 'provider_attempt_state_changed';
  phase: ProviderAttemptPhase;
  terminalReason?: ProviderAttemptTerminalReason;
  timestamp: number;
}

/** Server-authoritative state event emitted on every lifecycle transition. */
export interface SessionStateEvent {
  type: 'session_state_changed';
  sessionId: string;
  state: ClientSessionState;
  /** Internal lifecycle state for debugging (not used for UI). */
  internalState: SessionState;
  timestamp: number;
}

export interface SessionContextUsage {
  used: number | null;
  measuredAt: number;
  limits: ModelTokenLimits | null;
}

/** Read-only identity from canonical membership, independent of transcript/runtime state. */
export interface SharedConversationSummary {
  collaborationId: string;
  sourceConversationId: string;
  membershipRevision: number;
  participantSessionIds: string[];
  unavailableParticipantSessionIds: string[];
}

export interface Session {
  id: string;
  summary: string;
  /** Search-only history destination; row identity and actions remain on id. */
  matchedSessionId?: string;
  /** Presentation membership only. Each participant retains its execution owner. */
  participantSessionIds?: string[];
  sharedConversation?: SharedConversationSummary;
  /** Navigation metadata only; never task, runtime or transcript authority. */
  parentConversationId?: string;
  parentConversationTitle?: string;
  /** Authorized navigation stubs retain ancestry beyond the current list page. */
  conversationAncestors?: Array<
    Pick<Session, 'id' | 'summary' | 'parentConversationId' | 'parentConversationTitle'>
  >;
  /** A former seat term or retired worker: hidden from the default chat list. */
  seatRetired?: SessionSeatRetired;
  /** Retired by the operator or the seat: no prompts until Reopen; hidden
   * from the default chat list once idle. */
  retired?: SessionRetirement;
  treeUnavailable?: boolean;
  parentRelationship?: 'assignment' | 'creation' | 'retained_setup';
  workRole?: {
    itemId: string;
    level: 'outcome' | 'feature' | 'slice' | null;
    role: 'lead' | 'worker' | 'advisor' | 'reviewer';
    assignment: 'current' | 'previous' | 'pending';
  };
  agentName?: string;
  engine?: 'codex' | 'claude-sdk' | 'responses' | 'gemini';
  executionLocation?: 'local' | 'openshell';
  runtimeUnavailable?: boolean;
  /** Recorded model choice, never inferred from the engine or a global default. */
  model?: string;
  /** A failed receipt read must not revive an older cached model. */
  modelUnavailable?: boolean;
  /** Server read time for display freshness only; never execution authority. */
  modelObservedAt?: number;
  accountLabel?: string;
  lastModified: number;
  branch?: string;
  isActive?: boolean;
  isAttached?: boolean;
  totalTokens?: number;
  numTurns?: number;
  telosTaskId?: string;
  cwd?: string;
  contextUsage?: SessionContextUsage;
  closedBy?: SessionClosedBy;
}

// --- Session activity types (SSE event bus) ---

export type SessionActivityState = 'init' | 'working' | 'waiting' | 'done' | 'idle' | 'paused';

export type WaitReason = 'permission' | 'review' | 'blocked';

export interface SessionActivity {
  sessionId: string;
  /** Chats destination only; sessionId remains the approval/Stop/history owner. */
  presentationConversation?: { id: string; title: string };
  /** Navigation projection only; raw participant evidence retains original IDs. */
  participantActivities?: SessionActivity[];
  clientId: string;
  title: string;
  model?: string;
  modelUnavailable?: boolean;
  modelObservedAt?: number;
  accountLabel?: string;
  repo?: string;
  state: SessionActivityState;
  flags: SessionActivityState[];
  waitReason?: WaitReason;
  progress?: { done: number; total: number };
  lastEventAt: number;
  /** Most recent observed user message; tool/status events never advance this. */
  lastUserMessageAt?: number;
  /** Observed visible user/assistant message, independent of tool traffic. */
  lastMessageAt?: number;
  /** Provider admission time. Absent when the start was not observed. */
  turnStartedAt?: number;
  completedAt?: number;
  stateChangedAt?: number;
  /** Content-free description of the current normalized provider event. */
  phase?: 'thinking' | 'reading' | 'editing' | 'command' | 'tool' | 'reply';
  taskId?: string;
  /** True when the session worktree has uncommitted changes. */
  uncommittedWork?: boolean;
  /** True when last message was from assistant and session is not actively streaming. */
  awaitingReply?: boolean;
  /** Minutes since the last speaker event (user or assistant). */
  idleMinutes?: number;
}

// --- Service health (SSE event bus) ---

export interface ServiceHealthStatus {
  name: string;
  ok: boolean;
  detail?: Record<string, unknown>;
}

export interface ServiceHealthPayload {
  services: ServiceHealthStatus[];
  checkedAt: number;
  /** Seat ledger counts per seat (REST only): open rows, retained writes, compaction. */
  seatLedgers?: Array<import('./seat.js').SeatLedgerHealth>;
}

// --- Event store types ---

/** Optional logger interface — keeps the protocol package free of server dependencies. */
export interface EventStoreLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  /** Unexpected failures; loggers without it report through info. */
  warn?(msg: string, meta?: Record<string, unknown>): void;
}

export interface StoredEvent {
  /** Absent for ordinary chat and director events. */
  seatId?: string;
  /** Validated immutable execution context for seat-attributed Symposium events. */
  symposiumProvenance?: SymposiumProvenance;
  seq: number;
  sessionId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface SessionSearchResult {
  sessionId: string;
  /** Exact matching history when the row represents a shared conversation. */
  matchedSessionId?: string;
  summary: string | null;
  model?: string;
  modelUnavailable?: boolean;
  modelObservedAt?: number;
  accountLabel?: string;
  snippet: string;
  matchedAt: number; // timestamp of the matching event
  updatedAt: number;
}

export interface SessionMeta {
  /** Controller-owned; changes require an explicit revision-checked policy operation. */
  learningPolicy?: import('./session-learning.js').SessionLearningPolicy;
  conversationSource?: 'mitzo' | 'external_import' | 'legacy';
  /** Persisted mode; adding/removing seats retains the session identity. */
  sessionType?: SessionType;
  /** Serialized SymposiumConfig; null when the capability is inactive. */
  symposiumConfig?: string | null;
  /** Highest configuration revision ever applied; retained after deactivation. */
  symposiumRevision?: number;
  accountBinding?: AccountBinding | null;
  /** Last picker values used by this conversation. Account routing remains immutable. */
  selectedModel: string | null;
  reasoningEffort: string | null;
  sessionId: string;
  summary: string | null;
  branch: string | null;
  /** Controller-owned source identity; absence never permits a repository resume fallback. */
  repositoryWorkspaceId?: string | null;
  /** Private ordinary custody identity; exclusive with repositoryWorkspaceId. */
  ordinaryWorkspaceId?: string | null;
  cwd: string | null;
  mode: MitzoMode;
  isActive: boolean;
  isHidden: boolean;
  promptCount: number;
  manuallyRenamed: boolean;
  /** Public text of the first user command, exactly as its user_message stores it.
   * Provider envelopes (workspace preambles, reply/source context) never belong here. */
  initialPrompt: string | null;
  /** Durable identity of that first public user_message. Recorded at startup by the
   * writer of the message; absent on legacy rows, which fall back to exact text. */
  initialMessageId?: string | null;
  /** SDK history was checked and contains conversation messages. */
  sdkTranscriptVerified?: boolean;
  wtId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalCostUsd: number;
  numTurns: number;
  durationMs: number;
  durationApiMs: number;
  goalId: string | null;
  telosTaskId: string | null;
  closedBy: SessionClosedBy | null;
  retired?: SessionRetirement | null;
  lastSpeaker: 'user' | 'assistant' | null;
  lastSpeakerAt: number | null;
  state: SessionState | null;
  lastStateChange: number | null;
  executionGeneration: number;
  executionId: string | null;
  executionPhase: ExecutionPhase | null;
  executionTerminalReason: ExecutionTerminalReason | null;
  executionUpdatedAt: number | null;
  agentName: string | null;
  /** Immutable library identity and behavior selected at chat admission. */
  agentProfile?: AgentLibraryVersion;
  /** Immutable compiled context selected before the profile's first provider dispatch. */
  agentContext?: AgentContextSnapshot;
  /** Serialized JSON of the boot_context payload (sources, tokens, sections). */
  bootContext: string | null;
  createdAt: number;
  updatedAt: number;
}

// --- Progress tracking (in-session agent progress) ---

export type ProgressItemStatus = 'pending' | 'in_progress' | 'done';

export interface ProgressItem {
  id: string;
  title: string;
  status: ProgressItemStatus;
}

export interface ProgressBlock {
  progressId: string;
  items: ProgressItem[];
  sourceToolId?: string;
  sourceMessageId?: string;
  symposiumProvenance?: import('./symposium.js').SymposiumProvenance;
}

// --- Subagent nesting (nested agent execution visibility) ---

export interface SubagentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** Task outcome is independent of whether its parent message has finished. */
export type SubagentStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unavailable';

/** Verified SDK task receipt. Display provenance only: no process/Stop authority. */
export interface BackgroundTaskObservation {
  taskId: string;
  runId?: string;
  /** Reserved for a qualified producer; the current SDK receipt has no witness. */
  processGeneration?: string;
  description?: string;
}

export interface SubagentDiagnostic {
  code:
    | 'claude_child_stop_failed'
    | 'claude_child_parent_unavailable'
    | 'claude_child_outcome_unavailable';
  correlationId: string;
}

/** Streaming subagent state — blocks in a Map, running flag set. */
export interface StreamingSubagentState {
  /** Only authoritative terminal evidence may supply this; retirement is insufficient. */
  stopReason?: 'process_restart';
  backgroundTask?: BackgroundTaskObservation;
  lastEventSeq?: number;
  status?: SubagentStatus;
  diagnostic?: SubagentDiagnostic;
  messageId: string;
  blocks: Map<string, StreamingBlock>;
  blockOrder: string[];
  running: true;
  summary?: string;
  usage?: SubagentUsage;
}

/** Finished subagent state — blocks as array, summary + usage set. */
export interface FinishedSubagentState {
  stopReason?: 'process_restart';
  backgroundTask?: BackgroundTaskObservation;
  lastEventSeq?: number;
  status?: SubagentStatus;
  diagnostic?: SubagentDiagnostic;
  messageId: string;
  blocks: FinishedBlock[];
  summary?: string;
  usage?: SubagentUsage;
  running?: never;
}

/** Union type for subagent state — streaming or finished. */
export type SubagentState = StreamingSubagentState | FinishedSubagentState;
