// Transport abstraction
export type { SessionTransport } from './session-transport.js';
export { getTransportAttachmentIdentity } from './session-transport.js';

// Session registry
export { SessionRegistry, effectivePermissionMode } from './session-registry.js';
export type {
  ManagedSession,
  ActiveSessionInfo,
  CloseoutEpisode,
  CloseoutHandler,
} from './session-registry.js';
export type {
  MitzoMode,
  SnapshotBlock,
  MessageSnapshot,
  RawToolInput,
} from './session-registry.js';

// Connection registry (v2 single-WS protocol)
export { ConnectionRegistry } from './connection-registry.js';
export type { Connection, EventStoreAdapter } from './connection-registry.js';

// SSE registry (broadcast events)
export { SseRegistry } from './sse-registry.js';
export type { SseClient } from './sse-registry.js';

// Permissions
export {
  ApprovalExpiredError,
  expiredApprovalResult,
  throwIfApprovalExpired,
  permissionRefusalContent,
  expiredApprovalToolResult,
  PERMISSION_EXPIRED_MESSAGE,
} from './approval-outcome.js';
export type { ApprovalPermissionResult, PermissionDenialCause } from './approval-outcome.js';
export {
  githubReadCommandRepository,
  githubCommandConsentDescription,
} from './github-command-consent.js';
export {
  assertToolGuardCurrent,
  DEFAULT_TOOL_GUARD_POLICY,
  runGuardedTool,
  runBoundedToolCleanup,
  runOutsideToolGuard,
  ToolGuardRetiredError,
  ToolGuardTimeoutError,
  withToolGuardPhase,
} from './tool-guard.js';
export type { ToolGuardObservation, ToolGuardPhase, ToolGuardPolicy } from './tool-guard.js';
export {
  onPermissionLifecycle,
  registerPending,
  resolvePending,
  removePending,
  hasPending,
  isCompletePendingBashCommand,
  isCompletePendingToolInput,
  getPendingSessionId,
  denyPendingBySession,
  getPendingCountBySession,
  getPendingRequestsBySession,
  getPendingTelosSourceReview,
  capturePendingTelosSourceReviewCurrent,
  resolveReviewedTelosSourcePermission,
  dismissReviewedTelosSourcePermission,
} from './permissions.js';
export type { PendingTelosSourceReview } from './permissions.js';
export { onPermissionAudit, recordPermissionAudit } from './permission-audit.js';
export type { PermissionAuditEvent } from './permission-audit.js';

// Tool tiers
export type { ToolTier } from './tool-tiers.js';
export {
  applyTierOverrides,
  getToolTier,
  shouldAutoAllow,
  getAllowedToolsForMode,
} from './tool-tiers.js';

// Skill policy
export {
  setSkillPolicy,
  clearSkillPolicy,
  checkSkillPolicy,
  checkSkillTool,
} from './skill-policy.js';

// Worktree guard
export {
  checkWorktreePolicy,
  getWorktreeGuardStats,
  resetWorktreeGuardStats,
} from './worktree-guard.js';
export type {
  OnDemandCreateFn,
  CheckWorktreePolicyOptions,
  PathCreationProbe,
} from './worktree-guard.js';

// Notifications
export {
  registerPermissionNotificationOwner,
  hasPermissionNotificationOwner,
} from './permission-notification-owner.js';
export * as ntfy from './notify.js';
export * as pushover from './pushover.js';

// Notification helpers
export { extractSnippet } from './notification-helpers.js';

// Constants
export {
  DETACHED_TTL_MS,
  CLOSEOUT_LEAD_MS,
  CLOSEOUT_TIMEOUT_MS,
  USER_CLOSEOUT_TIMEOUT_MS,
  PERMISSION_TIMEOUT_MS,
  NTFY_NOTIFICATION_DELAY_MS,
} from './constants.js';

// Permission handler
export {
  UserQuestionsSchema,
  buildPermissionHandler,
  onPermissionWaitSettled,
  PERMISSION_INPUT_MAX_CHARS,
  permissionDisplayInput,
  serializePermissionDisplayInput,
} from './permission-handler.js';

// Auto-rename
export {
  shouldAutoRename,
  extractRecentPrompts,
  generateSessionName,
  generateSessionNameFallback,
  isGenericSessionName,
  createAnthropicClient,
  setClientFactory,
  resetClientFactory,
  AUTO_RENAME_INTERVAL,
  AUTO_RENAME_MODEL,
} from './auto-rename.js';

// Logger
export { createLogger } from './logger.js';

// Providers — multi-model adapter layer
export { createProvider, createProviders } from './providers/index.js';
export type {
  ModelProvider,
  CostRate,
  ProviderMessage,
  ProviderResponse,
  CallOptions,
} from './providers/index.js';
export { MODEL_COSTS, calculateCost } from './providers/index.js';

// Agentic session — provider-agnostic streaming model interface
export type {
  ModelSession,
  ModelSessionConfig,
  ModelSessionFactory,
  StreamEvent,
  ConversationMessage,
  ContentBlock,
  ToolDefinition,
} from './providers/index.js';

// SDK adapter — bridges ModelSession to query-loop.ts event shapes
export { sdkWrapperEmitter, runDeferredGeminiLoop } from './providers/index.js';
export type {
  SdkWrapperEvent,
  SdkAssistantEvent,
  SdkStreamEvent,
  SdkUserEvent,
  SdkResultEvent,
  SdkSystemEvent,
  SdkUsage,
  AgenticLoopOptions,
  ToolUseBlock,
  ToolResultBlock,
} from './providers/index.js';

// Reasoning — deliberation + fusion orchestrators
export {
  DeliberationOrchestrator,
  DEFAULT_DELIBERATION_CONFIG,
  FusionOrchestrator,
  DEFAULT_FUSION_CONFIG,
  SELF_FUSION_CONFIG,
  buildDeliberationConfig,
  buildDeliberationConfigFromAgent,
  buildFusionConfig,
} from './reasoning/index.js';
export type {
  AgentDeliberationBlock,
  AgentDefinitionInput,
  BuildDeliberationConfigOptions,
  BuildFusionConfigOptions,
  DeliberationConfig,
  DeliberationResult,
  FusionConfig,
  FusionResult,
  JudgeAnalysis,
  ReasoningEvent,
  ReasoningEventHandler,
} from './reasoning/index.js';

export type { ResponsesCheckpoint } from './providers/index.js';
