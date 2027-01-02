// @mitzo/client — shared frontend package
//
// Framework-agnostic store, protocol parser, API client, and WS connection.
// React hooks are a separate tree-shakeable export at '@mitzo/client/hooks'.

// Transport
export type { TransportAdapter, WsConnection, WsHandlers } from './types.js';
export { WS_READY_STATE } from './types.js';

// Store
export {
  CommandDeliveryDiagnosticSchema,
  commandDeliveryMessage,
  localCommandStatusMessage,
  localCommandInFlight,
} from './command-delivery-diagnostic.js';
export type {
  CommandDeliveryDiagnostic,
  CommandDeliveryDiagnosticEvent,
  CommandDeliveryObserver,
} from './command-delivery-diagnostic.js';
export { createMitzoStore } from './store.js';
export type {
  MitzoStoreState,
  MitzoStoreOptions,
  SendMessageOptions,
  PendingSession,
} from './store.js';

// Slices — state shapes and types
export type {
  MessagesState,
  MessagesAction,
  ActiveWorktree,
  BootContextMeta,
  BootSourceMeta,
  SectionMeta,
} from './slices/messages.js';
export { messagesReducer, INITIAL_MESSAGES_STATE } from './slices/messages.js';
export type { SessionsState } from './slices/sessions.js';
export type { ConnectionState, ConnectionStatus } from './slices/connection.js';
export type { PermissionsState } from './slices/permissions.js';
export type { TasksState, Task, TaskStatus, SessionPolicy, LoopStatus } from './slices/tasks.js';
export type { InboxState, InboxItem } from './slices/inbox.js';
export type { CalendarState, CalendarEvent, SprintInfo } from './slices/calendar.js';
export type { TodosState, TodoItem, TodoSource, TodoContextHints } from './slices/todos.js';
export type { ConfigState, ContextBlockEntry, SkillMetadata } from './slices/config.js';
export type { TokensState } from './slices/tokens.js';
export { INITIAL_TOKENS_STATE, DEFAULT_CONTEXT_CEILING } from './slices/tokens.js';
export type { ProgressState, ProgressUpdate } from './slices/progress.js';
export {
  INITIAL_PROGRESS_STATE,
  applyProgressUpdate,
  progressToolLookupKey,
} from './slices/progress.js';

// Protocol parser
export { parseServerMessage } from './protocol-parser.js';
export type { ProtocolCallbacks, ProtocolParserState, ParseResult } from './protocol-parser.js';

// Server messages
export type { ServerMessage, WsMsg } from './server-messages.js';

// API client
export { MitzoApiClient, parseStartupContextStatus, parseToolLibraryStatus } from './api-client.js';
export { chatRuntimeRoutes, sessionLaunchRoutes, sessionRoutes } from './session-routes.js';
export { CollaborationApiClient, CollaborationApiError } from './collaboration-api.js';
export { sessionAccessRoutes, webSearchConsentRoutes } from './access-routes.js';
export {
  ResponseValidationError,
  onResponseValidationFailure,
  parseServerResponse,
} from './response-validation.js';
export type { ResponseValidationIssue } from './response-validation.js';
export {
  createCollaborationProjection,
  applyCollaborationEvents,
  refreshCollaborationProjection,
} from './collaboration-projection.js';
export type { CollaborationProjection } from './collaboration-projection.js';
export type {
  ApiFetch,
  AppConfig,
  AuthCheckResult,
  VersionInfo,
  GitInfo,
  ClientBuildStatus,
  FileEntry,
  CalendarData,
  SessionMetaResponse,
  ToolLibraryMissingSource,
  ToolLibraryStatus,
  StartupContextStatus,
} from './api-client.js';

// WS connection (v2)
export { MitzoConnection } from './connection.js';
export type { MitzoConnectionConfig, ConnectionListener } from './connection.js';

// WS connection (v1 — legacy, used by frontend ws-pool consumers)
export { WsPool } from './ws-connection.js';
export type { WsPoolConfig, WebSocketLike, MsgListener } from './ws-connection.js';

// Chat connection interface (transport-agnostic)
export type { ChatConnection } from './chat-connection.js';

// SSE chat connection (v2 — SSE + HTTP POST transport)
export { SseConnection } from './sse-connection.js';
export type { SseConnectionConfig, TransportResetReason } from './sse-connection.js';

// SSE event bus (broadcast events)
export { EventBus } from './event-bus.js';
export type {
  EventBusListener,
  EventSourceFactory,
  ConnectionChangeCallback,
} from './event-bus.js';

export { TelosWorkApiClient, TelosWorkApiError } from './telos-work-api.js';

export { OrdinaryWorkspaceApiClient, OrdinaryWorkspaceApiError } from './ordinary-workspace-api.js';

export {
  GithubRepositoryScopeApiClient,
  GITHUB_REPOSITORY_PATTERN,
  parseGithubRepository,
} from './github-repository-scope-api.js';

export { SpecialistModelPolicyApiClient } from './specialist-model-policy-api.js';

export {
  PrWatchCoverageApiClient,
  PrWatchCoverageCardSchema,
  type PrWatchCoverageCard,
  type PrWatchCoverageDecision,
  type PrWatchCoverageOutcome,
} from './pr-watch-coverage-api.js';
export {
  NeedsYouDismissalApiClient,
  NeedsYouDismissalSchema,
  type NeedsYouDismissal,
  type NeedsYouDismissalOutcome,
} from './needs-you-dismissal-api.js';

export {
  MessageReactionsApiClient,
  type MessageReaction,
  type MessageReactionChange,
  type MessageReactionLevel,
  type MessageReactionTag,
} from './message-reactions-api.js';
export { ServerQueueApiClient, type QueuedPromptEditOutcome } from './server-queue-api.js';

// Shared validation for browser persistence of the existing local command outbox.
export { parseLocalCommandDelivery, localCommandSessionId } from './local-command-delivery.js';
