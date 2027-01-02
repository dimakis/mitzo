import {
  hasHostKnowledgeStore,
  prepareHostKnowledge,
  hostKnowledgeReceipt,
  observeHostKnowledgeSelection,
  recordHostKnowledgeSelectionSkipped,
} from './published-host-knowledge.js';
import { closeMcpAfterFailure } from './codex-mcp-tools.js';
import {
  observeTelosSessionCoordination,
  renderTelosSessionCoordination,
} from './telos-session-coordination.js';
import { copyCallbackOutcome, retainCallbackOutcome } from './turn-callbacks.js';
import { retainedApplicationEffectObserver } from './retained-application-effects.js';
import { steerNativeAgentMessage } from './agent-message-runtime.js';
import { agentContextRuntimeError } from './agent-context-authority.js';
import {
  RepositoryMaterializationSchema,
  repositoryMaterializationMigrationMatches,
} from './repository-materialization.js';
import {
  assembleCommandPrompt,
  assembleReplyText,
  captureMessageReply,
} from './message-reply-context.js';
import { sessionLocalServiceTools } from './session-local-service-tools.js';
import { gwsBrokerForSession, gwsShellGuidance } from './gws-broker.js';
import { sessionGoogleWorkspaceTools } from './session-google-workspace-tools.js';
import { captureTelosProgressConsent } from './telos-progress-consent.js';
import { decideTelosApproval } from './telos-approval-policy.js';
import { AdviserTaskScope } from './adviser-task-scope.js';
import { reportRetainedRuntimeFailure } from './retained-runtime-failure.js';
import type { CodexToolResult } from './codex-tool-result.js';
import { projectToolOutput, readToolOutputPage } from './tool-output-projection.js';
import { findSessionRuntimeError } from './session-runtime-error.js';
import {
  localEfficiencyToolDefinitions,
  OPENSHELL_EFFICIENCY_INSTRUCTIONS,
  LOCAL_EFFICIENCY_INSTRUCTIONS,
  ReadToolOutputInput,
  SearchSkillsInput,
  assembleInstructionSections,
} from './local-agent-efficiency.js';
import { CodexToolFailure, codexToolFailureResult } from './codex-tool-failure.js';
import {
  localRepositoryPreparationDefinition,
  LOCAL_REPOSITORY_PREPARATION_INSTRUCTIONS,
} from './local-repository-preparation-tool.js';
import { executeNativeLocalRepositoryPreparation } from './native-local-repository-preparation.js';
import {
  sessionLocalRepositoryTools,
  nativeRepositoryReadRootUnion,
  localRepositoryToolDefinitions,
  LOCAL_REPOSITORY_TOOL_INSTRUCTIONS,
} from './session-local-repository-tools.js';
import { captureNativeLocalRepositoryReader } from './local-repository-native-read.js';
import {
  admissionPhase,
  admissionLifecycle,
  prepareKnowledgeAndCapabilities,
} from './codex-admission-preparation.js';
import { executeNativeTelosArtifactOperation } from './native-telos-artifact-operations.js';
import { executeNativeTelosItemOperation } from './native-telos-item-operations.js';
import { TELOS_WORKFLOW_INSTRUCTIONS } from './telos-workflow-instructions.js';
import {
  sessionLearningGuidance,
  parseSessionLearningPolicy,
  ToolFailureSchema,
  toolFailure,
  toolFailureAction,
} from '@mitzo/protocol';
import {
  telosBacklogDefinitions,
  isTelosBacklogTool,
  executeTelosBacklogOperation,
  telosBacklogInstructions,
  type TelosBacklogContext,
} from './telos-backlog-tools.js';
import {
  captureAgentLibraryAuthorization,
  captureAgentLibraryOperation,
} from './agent-library-transport.js';
import {
  captureNativeHostReadOwner,
  captureNativeHostToolContext,
} from './native-host-tool-context.js';
import { getTelosMainPublicationRuntime } from './telos-main-publication-runtime.js';
import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import { githubMainPublicationTool } from './telos-main-publication.js';
import type { OrdinaryWorkspaceRecord } from './ordinary-workspace-custody.js';
import { TelosCreateSessionInputSchema, TelosWorkControlToolInputSchema } from '@mitzo/protocol';
import {
  TELOS_WORK_CONTROL_TOOL,
  telosWorkControlDefinitions,
  executeTelosWorkControlTool,
} from './telos-work-control-tools.js';
import { sessionAgentTaskTools, agentTaskToolDefinitions } from './session-agent-task-tools.js';
import { sessionPromptTools } from './session-prompt-tools.js';
import { peekSessionPrompts } from './session-prompt-runtime.js';
import { classifyTurnTrigger } from './turn-usage-telemetry.js';
import { sessionToolOperatorConnection } from './native-host-tool-operator.js';
import { watchAgentMessageTranscript } from './agent-message-transcript.js';
import { createAgentMessageApprover } from './agent-communication-permission.js';
import { sessionPromptDefinitions } from './session-prompt-definitions.js';
import {
  SessionAccountsInputSchema,
  sessionAccountsResult,
  sessionLaunchDefinitions,
  sessionLaunchTools,
} from './session-launch-tools.js';
import { SessionLaunchError } from './session-launch-store.js';
import { retainTelosSessionProposalFailure } from './telos-session-proposal-failure.js';
import {
  reportTelosSessionRefusal,
  TelosSessionProposalRefusal,
} from './telos-session-proposal-refusal.js';
import { retainTelosDiagnosticFailure } from './telos-operation-failure.js';
import {
  AGENT_COMMUNICATION_TOOL,
  agentCommunicationDefinitions,
  cancelCommandWithAgentReceipt,
  recordAgentMessageAcceptance,
  recordAgentMessageCommandOutcome,
  sessionAgentCommunicationTools,
  executeAgentCommunicationTool,
} from './agent-communication-tools.js';
import {
  assertAgentToolRoute,
  assertAgentToolSelected,
  agentToolAllowed,
  bindAgentToolSelection,
  bindConfiguredAgentTools,
  assertAgentToolAvailability,
  configuredMcpSourcesForAgentSelection,
  filterAgentTools,
  hasAgentToolSelection,
  nativeExecutionToolsAllowed,
} from './agent-tool-selection.js';
import { admitApiTools } from './api-tool-execution.js';
import { getApiToolCatalog } from './api-tool-runtime.js';
import { getCredentialConnectionsRuntime } from './credential-connections-runtime.js';
import { resolveTelosWorkRoleContext } from './telos-work-role-context.js';
import {
  executeTelosWorkerTaskTool,
  isTelosWorkerTaskTool,
  telosWorkerTaskDefinitions,
  telosWorkerTaskRegistration,
} from './telos-worker-task-tools.js';
import {
  executeTelosWorkTool,
  TelosStartSliceInputSchema,
  TELOS_START_SLICE_TOOL,
  telosWorkDefinitions,
} from './telos-work-tools.js';
import {
  captureOrdinaryReplyExecution,
  recordOrdinaryReplySource,
} from './collaboration-ordinary-replies.js';
import { assertNativeCodexContextAdmission } from './native-codex-context-admission.js';
import { OwnedOpenShellCodexChatAdmission } from './owned-openshell-codex-chat-admission.js';
import { OwnedLocalCodexChatAdmission } from './owned-local-codex-chat-admission.js';
import {
  composeOwnedLocalNativeExecutionPolicy,
  NATIVE_MAC_EXECUTION_INSTRUCTIONS,
} from './owned-local-codex-native-policy.js';
import {
  createCodexNativeApprovalHandler,
  type ApprovePreparedWorkspaceGrant,
} from './codex-native-approvals.js';
import {
  assertNativeExecutionRefresh,
  assertNativeExecutionCurrent,
  NativeExecutionPolicyChangedError,
  type CodexNativeExecutionPolicy,
} from './codex-native-execution-policy.js';
import type { HostGithubCredentialResolver } from './host-github-credential.js';
import { withPreparedRepositoryBarrierReadScope } from './prepared-repository-barrier-read.js';
import {
  assertQualifiedNativeMacExecutionArtifact,
  NATIVE_MAC_ARTIFACT_UNAVAILABLE,
} from './codex-native-artifact-qualification.js';
import type { OrdinaryTurnLifecycle } from './ordinary-turn-lifecycle.js';
import type { RepositoryChatWorkspace } from './repository-chat-startup.js';
import {
  configuredLocalRepositoryDiscovery,
  getRepositoryWorkspaces,
} from './repository-workspace-runtime.js';
import { authorizeNativeLocalRepositoryRemote } from './native-local-repository-remote.js';
import { toolInputError } from './tool-input-error.js';
import { sessionCredentialTools, SESSION_TOOL_INSTRUCTIONS } from './session-credential-tools.js';
import {
  OPENSHELL_REPOSITORY_CHECKOUT_REFUSAL,
  REPOSITORY_CHECKOUT_TOOL,
} from './repository-checkout-tool.js';
import {
  createGithubPublishingTool,
  githubPublishingDefinition,
  GITHUB_PUBLISHING_INSTRUCTIONS,
  REQUEST_GITHUB_PUBLISH,
  hostGithubPublishingSource,
} from './github-publishing-tool.js';
import { KnowledgePublicationUnavailableError } from './knowledge-publication-bridge.js';
import { prepareRetainedRuntimeMigration } from './openshell-runtime-migration-adapter.js';
import { knowledgeFreshnessNotice } from './knowledge-last-known-good.js';
import {
  executeTelosArtifactTool,
  isTelosArtifactTool,
  telosArtifactDefinitions,
  ordinaryNativeTelosArtifactTools,
  telosArtifactSchemas,
  telosArtifactInstructions,
} from './telos-artifact-tools.js';
import { requireCustodianOrdinaryRuntime } from './custodian-ordinary-runtime.js';
import { custodianControllerMode, custodianOwnerMode } from './symposium-custodian-mode.js';
import { JIRA_API_ENDPOINT } from './connections-gateway.js';
import { HOST_TOOL_INSTRUCTIONS, TOOL_FAILURE_INSTRUCTIONS } from './session-permission-policy.js';
import { createNativeHooks } from './native-hooks.js';
import { requestCodexUserInput } from './codex-user-input.js';
import { loadAccountProfiles } from './account-profiles.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  authorizeGitHubRead,
  githubReadApproval,
  type GitHubReadInput,
} from './github-read-approval.js';
import { isDeepStrictEqual } from 'node:util';
import { codexPrivateDirectory } from './codex-private-path.js';
import type { AccountBinding, ProviderAttemptToken } from '@mitzo/protocol';
import type { AgentLibraryVersion, AgentContextSnapshot } from '@mitzo/protocol';
import { AgentLibraryVersionSchema, buildClientCapabilitiesPrompt } from '@mitzo/protocol';
import {
  resolveSandboxAgentContext,
  SandboxAgentContextAdmissionError,
  sandboxAgentContextAdmissionFailure,
} from './agent-context-sandbox.js';
import { contextDigest } from './agent-context-compiler.js';
import {
  buildPermissionHandler,
  permissionRefusalContent,
  throwIfApprovalExpired,
  checkSkillPolicy,
  type ManagedSession,
  type SessionRegistry,
} from '@mitzo/harness';
import {
  webAccessDefinition,
  REQUEST_WEB_ACCESS,
  WEB_ACCESS_INSTRUCTIONS,
} from './request-web-access.js';
import { sessionProfileTools, profileToolDefinitions } from './session-profile-tools.js';
import { SPECIALIST_INSTRUCTIONS } from './specialist-consultation-contract.js';
import { sessionHistoryTools, sessionHistoryToolDefinitions } from './session-history-tools.js';
import { captureSessionHistoryAuthorization } from './session-history-authorization.js';
import { createWebAccessTool } from './web-access-tool.js';
import { connectCodexMcpTools } from './codex-mcp-tools.js';
import { createIntegrationToolDiscovery } from './integration-tool-discovery.js';
import {
  combineMcpToolPeers,
  connectSelectedTaskMcpTools,
  selectedTaskMcpReferences,
} from './task-mcp-selection.js';
import { admitConfiguredTools } from './configured-tool-admission.js';
import { getConfiguredToolCatalog } from './configured-tool-runtime.js';
import type { ConfiguredCatalogOptions } from './configured-tool-catalog.js';
import { AsyncQueue } from './async-queue.js';
import {
  captureOrdinaryFirstCommandAuthority,
  type OrdinaryFirstCommandAuthority,
} from './ordinary-first-command-authority.js';
import {
  CodexAppServerClient,
  CodexTransportError,
  SUPPORTED_CODEX_CLI_VERSION,
  type OpenShellCodexOptions,
} from './codex-app-server-client.js';
import { CodexConversation, type CodexConversationOptions } from './codex-conversation.js';
import {
  ordinaryCollaborationContextHooks,
  type OrdinaryCollaborationDelivery,
} from './collaboration-ordinary-delivery.js';
import { seatContextCodexHooks } from './seat-context.js';
import { taskRuntimeGuidance, meetingPrepGuidance } from './task-runtime-guidance.js';
import {
  CodexConversationStore,
  type KnowledgeAdoptionSelection,
  type CodexCommandInput,
} from './codex-conversation-store.js';
import type { CodexAccountProfile } from './codex-account.js';
import {
  createNativeToolExecutor,
  nativeToolDefinitions,
  type NativeToolOptions,
} from './native-tool-executor.js';
import { loadMcpServers, type McpServerConfig } from './mcp-config.js';
import {
  OpenShellRuntimeManager,
  sandboxNameForConversation,
  openShellCodexRuntimeConfig,
  openShellRuntimeConfig,
  type OpenShellAccountRoute,
  type OpenShellRuntime,
  type OpenShellBootContext,
} from './openshell-runtime.js';
import type { Connection } from './connections-store.js';
import { getConnectionsRuntime } from './connections-runtime.js';
import { connectionTemplateRegistry } from './connections/registry.js';
import { capabilityApprovalForConversation } from './connections/capabilities/approval.js';
import {
  bindLiveCapabilityConversation,
  getLiveCapabilityConversationBinding,
  clearLiveCapabilityConversationBinding,
} from './capability-conversation-binding.js';
import { sharedOpenShellLifecycleCoordinator } from './openshell-lifecycle.js';
import {
  registerOpenShellLifecycle,
  registerMigratedOpenShellLifecycle,
  registerOpenShellLifecycleProvisional,
  restoreOpenShellLifecycleIfNeeded,
  touchOpenShellLifecycle,
  markOpenShellLifecycleIdle,
} from './openshell-lifecycle-controller.js';
import { requestedIntegrationProviders } from './integration-intent.js';
import { createLogger } from './logger.js';
import { canonicalJson } from './connections/capabilities/input-validation.js';
import { ProviderFailureError } from './provider-failure.js';
import { codexRuntimeDiagnostic, codexRuntimeErrorTelemetry } from './codex-runtime-diagnostics.js';
import { createCodexContextSnapshotAdapter } from './codex-context-snapshot.js';
import type { ContextSnapshotLifecycle } from './context-snapshot-lifecycle.js';
import { CodexStartupError, duringCodexStartup } from './codex-startup-error.js';
import {
  effectiveCommandPayload,
  type EventStore,
  type QueuedCommandEdit,
  type QueuedCommandEditResult,
} from './event-store.js';
import { codexRolloverHistory, codexRolloverSources } from './codex-rollover-context.js';
import type { ProviderDispatchAdmission } from './provider-execution.js';
import { INTERNAL_TOKEN } from './internal-token.js';
import { localHttpBaseUrl, localServerUsesTls } from './local-server-url.js';
import {
  executeTelosItemTool,
  isTelosItemTool,
  telosItemDefinitions,
  telosItemSchemas,
} from './telos-item-tools.js';
import {
  executeTelosCreateOutcome,
  telosCreateOutcomeDefinition,
  telosAdoptSourceDefinition,
  TelosAdoptSourceInput,
  executeTelosAdoptSource,
  TELOS_ADOPT_SOURCE_TOOL,
  TelosOutcomeInput,
  TELOS_CREATE_OUTCOME_TOOL,
  formatTelosPermissionDenial,
} from './telos-tool.js';

/** Assigned GitHub connections replace the legacy credential fallback. Retained
 * runtimes supply only their already attached managed connections here. */
export function ordinaryRuntimeServiceProviders(
  configured: readonly string[],
  managed: readonly Pick<Connection, 'templateId' | 'gatewayProviderName'>[],
): string[] {
  const managedGithub = managed.some((connection) => connection.templateId === 'github-readonly');
  return [
    ...new Set([
      ...configured.filter((provider) => provider !== 'github' || !managedGithub),
      ...managed.map((connection) => connection.gatewayProviderName),
    ]),
  ];
}

const runtimes = new WeakMap<ManagedSession, CodexConversation>();
const runtimeOwners = new WeakMap<ManagedSession, CodexConversation>();
const contextSnapshotLifecycles = new WeakMap<SessionRegistry, ContextSnapshotLifecycle>();
/** Composition injects the very same lifecycle as the authenticated session router. */
export function setCodexContextSnapshots(
  registry: SessionRegistry,
  lifecycle: ContextSnapshotLifecycle,
) {
  contextSnapshotLifecycles.set(registry, lifecycle);
}
const finalizerDrains = new WeakMap<ManagedSession, () => Promise<void>>();
/** Exact owner proof survives removal from the live runtime map. Absence is not
 * success; callers must independently qualify cold durable/runtime custody. */
export async function drainCodexChatFinalizers(session: ManagedSession): Promise<void> {
  const drain = finalizerDrains.get(session);
  if (!drain) throw Error('Original Codex finalizer owner unavailable');
  await drain();
}
export async function retireIdleCodexChat(
  session: ManagedSession,
  assertCurrent: () => void,
): Promise<void> {
  assertCurrent();
  const owner = runtimeOwners.get(session);
  if (!owner) throw Error('Original Codex runtime owner unavailable');
  await owner.retireIdle(assertCurrent);
  await drainCodexChatFinalizers(session);
  assertCurrent();
}
interface PendingProviderAdmission {
  admission: ProviderDispatchAdmission;
  eventStore: EventStore;
  attempt?: ProviderAttemptToken;
}
const pendingAdmissions = new WeakMap<ManagedSession, Map<string, PendingProviderAdmission>>();
const log = createLogger('codex-chat-session');
/** Host-only attachment receipt shared by both integration-access tool routes. */
interface IntegrationAccessResult {
  content: string;
  isError: boolean;
  environmentChange?: { kind: 'provider-attachment'; provider: string };
}

const GRANT_INTEGRATION_TOOL = 'GrantIntegrationAccess';
const INTEGRATION_PROVIDER_LABELS: Record<string, string> = {
  'google-workspace': 'Google Workspace',
  github: 'GitHub',
};

function isValidEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function grantIntegrationTools(providers: string[]) {
  if (!providers.length) return [];
  return [
    {
      name: GRANT_INTEGRATION_TOOL,
      description:
        'Attach one administrator-reviewed integration provider to this conversation sandbox after explicit Mitzo approval. Call this before using a service that is not already attached, including before gws, Gmail, Drive, Docs, Sheets, or Calendar access. This does not change OAuth consent.',
      input_schema: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            enum: providers,
            description: 'The reviewed integration provider to attach to this chat.',
          },
        },
        required: ['provider'],
        additionalProperties: false,
      },
    },
  ];
}

type CapabilityToolBinding = {
  capabilityId: string;
  capabilityVersion: number;
  connectionId: string;
  connectionRevision: number;
};

/** Provider call IDs are only unique within a provider turn/thread. */
export function capabilityIdempotencyKey(
  conversationId: string,
  binding: CapabilityToolBinding,
  call: { turnId: string },
  input: unknown,
): string {
  return createHash('sha256')
    .update(
      `${conversationId}\u0000${binding.connectionId}\u0000${binding.connectionRevision}\u0000${binding.capabilityId}\u0000${binding.capabilityVersion}\u0000${call.turnId}\u0000${canonicalJson(input)}`,
    )
    .digest('hex');
}

/** Dynamic definitions bind a reviewed grant at startup; model input never picks an account or grant. */
function capabilityToolsForConversation(
  accountId: string,
  managedConnection: Pick<Connection, 'id' | 'revision'> | null,
) {
  const capabilityService = getConnectionsRuntime()?.capabilities;
  const bindings = new Map<string, CapabilityToolBinding>();
  if (!capabilityService || !managedConnection)
    return { definitions: [], bindings, service: undefined };
  const definitions = capabilityService
    .eligibleToolsForManagedConnection(accountId, managedConnection)
    .flatMap((grant) => {
      const template = connectionTemplateRegistry.getCapabilityTemplate(
        grant.capabilityId,
        grant.capabilityVersion,
      );
      if (!template) return [];
      const name = `Capability_${grant.capabilityId.replace(/[^A-Za-z0-9_]/g, '_')}_${grant.connectionId.replace(/[^A-Za-z0-9_]/g, '_')}_v${grant.capabilityVersion}`;
      // The dynamic tool list is provider-controlled code, but still prevent a
      // malformed persisted connection id from creating an unsafe tool name.
      if (name.length > 120 || bindings.has(name)) return [];
      bindings.set(name, grant);
      return [
        {
          name,
          description: `${template.label}. This always opens a Mitzo approval card before execution.`,
          input_schema: template.inputSchema as unknown as Record<string, unknown>,
        },
      ];
    });
  return { definitions, bindings, service: capabilityService };
}
/** Only transport safe, stable runtime diagnostics to the client. */
export function publicCodexRuntimeError(error: Error): string {
  const retained = findSessionRuntimeError(error);
  if (retained) return retained.publicMessage();
  // Command admission preserves a safe outer refusal and the typed startup
  // cause. Project that reviewed cause instead of losing its actionable reason.
  if (!(error instanceof CodexStartupError) && error.cause instanceof CodexStartupError)
    return publicCodexRuntimeError(error.cause);
  if (error.message === NATIVE_MAC_ARTIFACT_UNAVAILABLE) return error.message;
  if (error instanceof SandboxAgentContextAdmissionError)
    return error.message + ' No provider turn was started.';
  if (error instanceof CodexStartupError) {
    let cause = error.cause;
    while (cause instanceof CodexStartupError) cause = cause.cause;
    const causeDetail = cause instanceof Error ? publicCodexRuntimeError(cause) : undefined;
    // A diagnostic from a preparation hook cannot prove dispatch never happened
    // once the native turn/start boundary was crossed.
    const detail =
      error.phase === 'initial_turn_dispatch'
        ? causeDetail?.replace(' No provider turn was started.', '')
        : causeDetail;
    const inferredMigration =
      error.phase !== 'runtime_admission' &&
      detail?.startsWith('Retained sandbox migration is blocked.');
    const explanation =
      error.resourceErrorCode() ||
      inferredMigration ||
      !detail ||
      detail === 'Codex turn failed. Inspect queued work before retrying.'
        ? undefined
        : detail;
    return `${error.publicMessage(explanation)} Reference: ${error.diagnosticId}`;
  }
  const diagnostic = codexRuntimeDiagnostic(error);
  if (diagnostic) return diagnostic;
  if (error instanceof KnowledgePublicationUnavailableError)
    return 'Knowledge publication is unavailable. Check the knowledge publisher before retrying. No provider turn was started.';
  if (
    /^(Retained migration|Migration |Runtime (source|image)|OpenShell migration|Runtime migration)/.test(
      error.message,
    ) ||
    /unsupported provider state|writer is still open|execution process is still running|no space left/i.test(
      error.message,
    )
  ) {
    const reason = /no space left|capacity|disk.*full/i.test(error.message)
      ? 'There is insufficient sandbox storage capacity.'
      : /unsupported provider state|supported contract/i.test(error.message)
        ? 'The source runtime or provider layout is not supported.'
        : /policy/i.test(error.message)
          ? 'The observed sandbox policy differs from the reviewed contract.'
          : /writer|execution|activity/i.test(error.message)
            ? 'Provider activity has not reached a verified idle boundary.'
            : /blocked; inspect/i.test(error.message)
              ? 'A preserved migration diagnostic requires inspection or its retry interval has not elapsed.'
              : 'Runtime identity or checkpoint verification has not completed.';
    return `Retained sandbox migration is blocked. ${reason} Its task files and provider thread are preserved.`;
  }

  if (error instanceof ProviderFailureError) return error.failure.message;
  if (error.message === 'Codex transport disconnected; recovery is available')
    return 'The Codex connection was interrupted. The turn outcome is unknown; inspect saved work before continuing.';
  const message = error.message;
  if (
    message ===
      'OpenShell denied the provider request because its credential-bearing body could not be inspected.' ||
    message === 'The provider stream disconnected before completion.' ||
    message === 'The provider rejected the turn because its context is too large.' ||
    message === 'The provider request timed out.' ||
    message === 'Connection permissions changed. Start a new conversation.'
  )
    return message;
  return 'Codex turn failed. Inspect queued work before retrying.';
}
/** Ordinary Claude SDK startup shares this sanitizer; `engine` names the runtime
 * that failed so a Claude chat is never reported as a Codex failure. Classified
 * failures (for example tool_discovery_failed) carry their own reviewed message;
 * the fallback must not guess at a cause such as account configuration. */
export function publicCodexStartupError(
  error: Error,
  engine: 'Codex' | 'Claude' = 'Codex',
): string {
  const diagnostic = publicCodexRuntimeError(error);
  return diagnostic === 'Codex turn failed. Inspect queued work before retrying.'
    ? `${engine} could not start this chat. The conversation and saved messages are retained; retry to start it again.`
    : diagnostic;
}
let privateStore: CodexConversationStore | undefined;
function store() {
  if (!privateStore) {
    const dir = codexPrivateDirectory();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    privateStore = new CodexConversationStore(join(dir, 'conversations.db'), {
      requireOwner: custodianControllerMode || custodianOwnerMode,
    });
    if (!custodianOwnerMode)
      privateStore.recoverAtStartup(custodianControllerMode ? 'ordinary' : undefined);
  }
  return privateStore;
}
/** Reuse the private native command ledger for session-scoped Symposium threads. */
export function getCodexConversationStore(): CodexConversationStore {
  return store();
}
/** Peer discovery never creates private native state on another runtime's behalf. */
export function existingCodexConversationStore() {
  return privateStore;
}
export function getCodexRuntime(session: ManagedSession) {
  return runtimes.get(session);
}
export function trackCodexProviderAdmission(
  session: ManagedSession,
  messageId: string,
  admission: ProviderDispatchAdmission,
  eventStore: EventStore,
): void {
  let pending = pendingAdmissions.get(session);
  if (!pending) {
    pending = new Map();
    pendingAdmissions.set(session, pending);
  }
  pending.set(messageId, { admission, eventStore });
}

function beginTrackedProviderAttempt(session: ManagedSession, messageId: string): void {
  const pending = pendingAdmissions.get(session)?.get(messageId);
  if (!pending || pending.attempt) return;
  const attempt = pending.eventStore.beginProviderAttempt(
    pending.admission.token,
    pending.admission.providerAttemptId,
  );
  if (attempt.duplicate) throw new Error('Closeout provider attempt was already dispatched');
  pending.attempt = attempt.token;
}

function finishTrackedProviderAttempt(
  session: ManagedSession,
  messageId: string,
  status: 'completed' | 'interrupted' | 'failed',
): void {
  const tracked = pendingAdmissions.get(session)?.get(messageId);
  if (!tracked) return;
  const providerReason =
    status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'ambiguous';
  const executionReason =
    status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed';
  if (tracked.attempt)
    tracked.eventStore.transitionProviderAttempt(tracked.attempt, 'TERMINAL', providerReason);
  tracked.eventStore.transitionExecution(tracked.admission.token, 'TERMINAL', executionReason);
  pendingAdmissions.get(session)?.delete(messageId);
}

function cancelTrackedProviderAdmissions(session: ManagedSession): void {
  for (const messageId of pendingAdmissions.get(session)?.keys() ?? [])
    finishTrackedProviderAttempt(session, messageId, 'interrupted');
}
/** Cold reconnect creates the session before its app-server runtime is ready.
 * Bound queue continuation waits briefly for that registration instead of
 * exposing a timing-dependent 409 to the client. */
export async function waitForCodexRuntime(
  session: ManagedSession,
  timeoutMs = 5000,
  signal?: AbortSignal,
) {
  const deadline = Date.now() + timeoutMs;
  let runtime = getCodexRuntime(session);
  while (!runtime && Date.now() < deadline && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (signal?.aborted) break;
    runtime = getCodexRuntime(session);
  }
  return runtime;
}
export async function waitForCodexRuntimeBySessionId(
  registry: SessionRegistry,
  sessionId: string,
  timeoutMs = 5000,
  signal?: AbortSignal,
) {
  const deadline = Date.now() + timeoutMs;
  let session = registry.findBySessionId(sessionId)?.session;
  let runtime = session ? getCodexRuntime(session) : undefined;
  while (!runtime && Date.now() < deadline && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (signal?.aborted) break;
    session = registry.findBySessionId(sessionId)?.session;
    runtime = session ? getCodexRuntime(session) : undefined;
  }
  return runtime;
}
export function readCodexQueueOverview(conversationId: string, binding: AccountBinding) {
  return store().queueOverview(conversationId, binding);
}
/** The queue as the operator reads it: a waiting command keeps its original
 * input until it starts, so its latest wording comes from the send ledger. */
export function readEditableCodexQueueOverview(
  events: EventStore,
  conversationId: string,
  binding: AccountBinding,
  native: Pick<CodexConversationStore, 'queueOverview' | 'unstartedCommandIds'> = store(),
) {
  const overview = native.queueOverview(conversationId, binding);
  const unstarted = native.unstartedCommandIds(conversationId, binding);
  return {
    ...overview,
    queued: overview.queued.map((row) => {
      const editable =
        unstarted.has(row.id) &&
        !!events.getOrdinaryLocalCommandExecutionAdmission(row.id) &&
        events.isQueuedCommandEditable(conversationId, row.id);
      const preview = editable && events.ordinaryCommandPreview(row.id, conversationId);
      return { ...row, ...(preview ? { preview } : {}), editable };
    }),
  };
}
/** The command in the operator's latest wording, or undefined when unedited.
 * Refuses rather than run a prompt whose original it cannot reproduce. */
export function editedCodexCommand(
  events: EventStore,
  conversationId: string,
  command: CodexCommandInput,
): CodexCommandInput | undefined {
  const receipt = events.getSendCommand(command.id);
  if (receipt?.sessionId !== conversationId || receipt.editedText === undefined) return undefined;
  const prompt = (payload: Record<string, unknown>) =>
    assembleCommandPrompt(
      events,
      conversationId,
      command.id,
      payload as Parameters<typeof assembleCommandPrompt>[3],
    );
  const edited = prompt(effectiveCommandPayload(receipt));
  // A start that failed before the provider was reached keeps the edited input.
  if (command.prompt === edited) return undefined;
  if (command.prompt !== prompt(receipt.payload))
    throw Error('Edited command no longer matches its original admission');
  return {
    ...command,
    prompt: edited,
    ...(command.intent === undefined ? {} : { intent: receipt.editedText }),
  };
}
/** Only owned local conversations: their claim takes the same lock as this edit.
 * Only a command no start has claimed: one that came back to the queue may have
 * reached the provider, so its wording is settled. */
export function editCodexQueuedCommand(
  events: EventStore,
  binding: AccountBinding,
  edit: QueuedCommandEdit,
  native: Pick<CodexConversationStore, 'read' | 'unstartedCommandIds'> = store(),
): QueuedCommandEditResult {
  const { sessionId, commandId } = edit;
  native.read(sessionId, binding);
  if (!events.getOrdinaryLocalCommandExecutionAdmission(commandId))
    return { status: events.getSendCommand(commandId) ? 'not_editable' : 'not_found' };
  return events.editQueuedCommand(edit, () =>
    native.unstartedCommandIds(sessionId, binding).has(commandId),
  );
}
export function cancelCodexQueuedCommand(
  events: EventStore,
  conversationId: string,
  binding: AccountBinding,
  commandId: string,
  session?: ManagedSession,
) {
  // Verify the persisted binding even when the live runtime is available.
  store().read(conversationId, binding);
  const live = session ? getCodexRuntime(session) : undefined;
  return cancelCommandWithAgentReceipt(events, store(), conversationId, binding, commandId, () =>
    live ? live.cancelQueued(commandId) : store().cancelQueued(conversationId, binding, commandId),
  );
}
type CodexQueueStatus = Pick<
  ReturnType<CodexConversationStore['queueSummary']>,
  'queued' | 'interrupted' | 'failed'
> &
  Partial<
    Pick<
      ReturnType<CodexConversationStore['queueSummary']>,
      | 'model'
      | 'reasoningEffort'
      | 'retryAvailableAt'
      | 'retryable'
      | 'requiresRetryConfirmation'
      | 'capacityRecovery'
      | 'operation'
    >
  > & {
    paused: boolean;
    connected: boolean;
    canContinue?: boolean;
    recovering: boolean;
    recoveryPhase?: ReturnType<CodexConversation['getRecoveryPhase']>;
  };
export function readCodexQueue(
  conversationId: string,
  binding: AccountBinding,
  session?: ManagedSession,
): CodexQueueStatus | undefined {
  if (binding.provider !== 'openai-codex' && binding.provider !== 'openai') return undefined;
  try {
    const live = session ? getCodexRuntime(session) : undefined;
    const summary = store().queueSummary(conversationId, binding);
    const guarded = !!(
      store().readHostCustody(conversationId, binding) ||
      store().readOpenShellCustody(conversationId, binding)
    );
    return {
      ...(summary.operation ? { operation: summary.operation } : {}),
      model: summary.model,
      reasoningEffort: summary.reasoningEffort,
      paused: live?.isPaused() ?? true,
      connected: !!live,
      recovering: live?.isRecovering() ?? false,
      recoveryPhase: live?.getRecoveryPhase(),
      queued: summary.queued,
      interrupted: summary.interrupted,
      failed: summary.failed,
      retryAvailableAt: summary.retryAvailableAt,
      retryable: guarded ? false : summary.retryable,
      requiresRetryConfirmation: guarded ? false : summary.requiresRetryConfirmation,
      ...(!guarded && summary.capacityRecovery
        ? { capacityRecovery: summary.capacityRecovery }
        : {}),
    };
  } catch {
    return {
      paused: true,
      connected: false,
      recovering: false,
      queued: 0,
      interrupted: 0,
      failed: 0,
    };
  }
}
export function readCodexCapacityRecovery(conversationId: string, binding: AccountBinding) {
  return store().capacityRecovery(conversationId, binding);
}
export async function stopCodexCapacityRecovery(
  conversationId: string,
  binding: AccountBinding,
  recoveryId: string,
  sourceCommandId: string,
  session?: ManagedSession,
) {
  const runtime = session ? getCodexRuntime(session) : undefined;
  if (runtime) return runtime.stopCapacityRetry(recoveryId, sourceCommandId);
  store().stopCapacityRecovery(conversationId, binding, recoveryId, sourceCommandId);
  return 'stopped' as const;
}
/** Authoritative lifecycle snapshot. Errors deliberately escape to the caller,
 * where they become a preservation blocker. */
export function readCodexLifecycleQueue(conversationId: string, binding: AccountBinding) {
  return store().lifecycleQueue(conversationId, binding);
}
interface Options {
  /** Trusted selected execution-target read ceiling, never caller JSON. */
  nativeExecutionReadRoots?: readonly string[];
  /** Host operator's gh login for Local Mac native commands (not advisers). */
  hostGithubCredential?: HostGithubCredentialResolver;
  /** Safe-point workspace authority; roots do not retarget already queued commands. */
  resolveNativeExecutionPolicy?: CodexConversationOptions['resolveNativeExecutionPolicy'];
  assertNativeExecutionCurrent?: CodexConversationOptions['assertNativeExecutionCurrent'];
  /** Existing operator/target/source/task-storage WRITE authorization and
   * materialized reservation receipt are all required. A prompt, selected path
   * or prepared row alone cannot authorize this callback. */
  approvePreparedWorkspaceGrant?: ApprovePreparedWorkspaceGrant;
  /** Server-internal exact uncertain receipt and actual frozen client. */
  ownedLocal?: OwnedLocalCodexChatAdmission;
  /** Exact admitted ordinary OpenShell target; bypasses deployment route inference. */
  ownedOpenShell?: OwnedOpenShellCodexChatAdmission;
  ordinaryTurnLifecycle?: OrdinaryTurnLifecycle;
  ordinaryTurnLifecycleForCommand?(commandId: string): OrdinaryTurnLifecycle | undefined;
  firstCommandAuthority?: OrdinaryFirstCommandAuthority;
  /** Host-owned admitted-command context delivery; never a public execution port. */
  ordinaryCollaborationDelivery?: OrdinaryCollaborationDelivery;
  contributorGuidance?: string;
  adviserScope?: AdviserTaskScope;
  agentProfile?: AgentLibraryVersion;
  /** Captured from verified operator transport, never caller JSON; admission only. */
  assertAgentContextAuthorization?: () => void;
  /** New commands only; running tool/context continuations keep their admitted brief. */
  assertWorkTurnAdmission?: () => void;
  repositoryWorkspace?: RepositoryChatWorkspace;
  ordinaryWorkspace?: OrdinaryWorkspaceRecord;
  publishingGitStorageRoots?: readonly string[];
  resume?: boolean;
  conversationId: string;
  binding: AccountBinding;
  profile: CodexAccountProfile;
  session: ManagedSession;
  registry: SessionRegistry;
  prompt: string;
  intent?: string;
  model?: string;
  reasoningEffort?: string | null;
  images?: Array<{ data: string; mediaType: string }>;
  messageId: string;
  systemPrompt: string;
  env: Record<string, string>;
  /** Server-owned launch environment captured independently from the chat process. */
  configuredSourceEnv?: Record<string, string>;
  /** Trusted offline seams for the existing configured-tool owners, never request data. */
  configuredTools?: Pick<
    ConfiguredCatalogOptions,
    'readSources' | 'connect' | 'assertRuntimeCurrent'
  > & {
    catalog: ReturnType<typeof getConfiguredToolCatalog>;
  };
  apiTools?: { catalog: ReturnType<typeof getApiToolCatalog> };
  mcpServers: Record<string, McpServerConfig>;
  eventStore: EventStore;
  /** Normal retained-event delivery, including V2 watches and reconnect cursors. */
  deliverRetainedEvent?: (event: Record<string, unknown>) => void;
  onDemandCreate?: NativeToolOptions['onDemandCreate'];
  onBootContext?: (context: OpenShellBootContext) => void;
  /** Already resolved, authorized and persisted by common chat admission. */
  agentContext?: AgentContextSnapshot;
  prepareAgentContext?: (signal: AbortSignal) => Promise<void>;
  onAgentContextAccepted?: (
    commandId: string,
    threadId: string,
    turnId: string,
    contextSha256: string,
  ) => void;
  /** Recreate the provider runtime without admitting or replaying user intent. */
  reattachOnly?: boolean;
}

export function selectedOpenShellAccountRoute(
  options: Pick<Options, 'binding' | 'model' | 'profile'>,
): OpenShellAccountRoute {
  if (options.profile.nativeAuth)
    throw new Error('Native personal ChatGPT accounts require the isolated Symposium runtime');
  if (
    options.profile.planType !== 'api' &&
    options.profile.sandboxProviderType !== 'openai-codex-oauth'
  )
    throw new Error('ChatGPT compatibility provider binding is unavailable');
  const model = options.model ?? options.binding.model;
  const provider = options.profile.sandboxProvider!;
  if (options.profile.planType === 'api') return { kind: 'api', provider, model };
  return {
    kind: 'chatgpt-subscription',
    provider,
    providerType: 'openai-codex-oauth',
    providerId: options.profile.sandboxProviderId!,
    grantId: options.profile.sandboxGrantId!,
    model,
  };
}

/** Only the reviewed Jira template may populate sandbox environment variables. */
export function managedJiraConnectionEnv(connection: Connection) {
  const email = connection.publicConfig.email;
  if (
    connection.templateId !== 'jira-readonly' ||
    connection.templateVersion !== 1 ||
    Object.keys(connection.publicConfig).length !== 1 ||
    typeof email !== 'string' ||
    !isValidEmailAddress(email)
  )
    throw new Error('Unsupported managed Jira connection configuration');
  return { JIRA_URL: JIRA_API_ENDPOINT as typeof JIRA_API_ENDPOINT, JIRA_EMAIL: email };
}
/** Shared chat adapter. Execution remains gated by the account catalog and unsupported capabilities fail explicitly. */
export async function openCodexChat(options: Options) {
  const retainedProfile = options.eventStore.getSession(options.conversationId)?.agentProfile;
  const selectedProfile = structuredClone(options.agentProfile ?? retainedProfile);
  const runsInOpenShell =
    !options.ownedLocal &&
    (!!options.ownedOpenShell ||
      process.env.MITZO_OPENSHELL_ENABLED === '1' ||
      !!process.env.MITZO_OPENSHELL_SANDBOX_NAME);
  const toolRoute = options.ownedLocal
    ? 'codex-owned-local'
    : runsInOpenShell
      ? 'openshell'
      : options.binding?.provider === 'openai-codex'
        ? 'codex'
        : 'openshell';
  assertAgentToolRoute(selectedProfile?.definition, toolRoute);
  if (selectedProfile?.definition.tools !== undefined) {
    const published = AgentLibraryVersionSchema.parse(selectedProfile);
    if (published.contentHash !== contextDigest(published.definition))
      throw Error('Agent profile content hash mismatch');
  }
  if (
    options.agentProfile &&
    retainedProfile &&
    !isDeepStrictEqual(selectedProfile, retainedProfile)
  )
    throw Error('Selected agent profile differs from the retained published profile');
  assertAgentToolAvailability(selectedProfile?.definition, options.conversationId);
  bindAgentToolSelection(options.session, selectedProfile?.definition, toolRoute);
  const admittedOptions = {
    ...options,
    assertCapturedContext: () => {
      const retained = options.eventStore.getSession(options.conversationId);
      assertNativeCodexContextAdmission(
        options.agentProfile?.definition.contextRecipe,
        options.agentContext,
        retained?.agentContext,
      );
      if (!isDeepStrictEqual(selectedProfile, options.agentProfile ?? retained?.agentProfile))
        throw Error('Published agent profile changed during Codex admission');
    },
    binding: structuredClone(options.binding),
    profile: structuredClone(options.profile),
    agentProfile: selectedProfile,
    agentContext: options.agentContext ? structuredClone(options.agentContext) : undefined,
    ordinaryWorkspace: options.ordinaryWorkspace
      ? structuredClone(options.ordinaryWorkspace)
      : undefined,
    repositoryWorkspace: options.repositoryWorkspace
      ? structuredClone(options.repositoryWorkspace)
      : undefined,
    images: options.images ? structuredClone(options.images) : undefined,
    mcpServers: structuredClone(options.mcpServers),
    env: { ...options.env },
    nativeExecutionReadRoots: options.nativeExecutionReadRoots
      ? Object.freeze([...options.nativeExecutionReadRoots])
      : undefined,
    configuredSourceEnv: options.configuredSourceEnv
      ? { ...options.configuredSourceEnv }
      : undefined,
  };
  return duringCodexStartup('runtime_admission', () => openCodexChatAdmitted(admittedOptions));
}
type AdmittedOptions = Options & { assertCapturedContext(): void };
async function openCodexChatAdmitted(options: AdmittedOptions) {
  if (options.ownedLocal !== undefined) {
    if (custodianControllerMode || !(options.ownedLocal instanceof OwnedLocalCodexChatAdmission))
      throw Error('Owned local Codex chat unavailable');
    options.ownedLocal.assertOptions(options);
    // Bound entry checks current authority before any effect or await.
    return openCodexChatBound(options);
  }
  if (options.ownedOpenShell !== undefined) {
    if (
      options.ownedLocal ||
      custodianControllerMode ||
      custodianOwnerMode ||
      !(options.ownedOpenShell instanceof OwnedOpenShellCodexChatAdmission)
    )
      throw Error('Owned OpenShell Codex chat unavailable');
    options.ownedOpenShell.assertOptions(options);
    await options.ownedOpenShell.assertCurrent();
  }
  if (
    !options.ownedOpenShell &&
    options.eventStore.getSessionRuntimeBinding?.(options.conversationId)
  )
    throw Error('Owned local Codex chat unavailable');
  const savedAgentContext = options.eventStore.getSession(options.conversationId)?.agentContext;
  const selectedRecipe = options.agentProfile?.definition.contextRecipe;
  assertNativeCodexContextAdmission(selectedRecipe, options.agentContext, savedAgentContext);
  if (options.profile.nativeAuth)
    throw new Error('Native personal ChatGPT accounts require the isolated Symposium runtime');
  const service = getConnectionsRuntime()?.service;
  const configuredRuntime =
    options.ownedOpenShell?.configuration() ?? openShellRuntimeConfig(process.env);
  if (
    [options.agentContext, savedAgentContext].some(
      (snapshot) => snapshot?.source === 'packs' && snapshot.sandbox,
    ) ||
    (savedAgentContext?.sandbox && (!configuredRuntime || selectedRecipe?.source === 'packs')) ||
    (configuredRuntime &&
      selectedRecipe &&
      selectedRecipe.source !== 'packs' &&
      savedAgentContext &&
      !savedAgentContext.sandbox)
  )
    throw Error('Agent context compilation scope differs; start a new chat');
  if (configuredRuntime && !options.resume)
    store().reserveStartup(options.conversationId, options.binding, options.session.cwd!);
  if (service && configuredRuntime) {
    // Setup holds the connection reservation through sandbox verification and
    // thread registration. First-turn admission reacquires it; release setup
    // before sending so the non-reentrant service gate cannot wait on itself.
    const query = await service.withAccountRuntimes(
      options.binding.accountId,
      (connections) =>
        openCodexChatBound(
          options,
          connections,
          service.onDemandForAccount(options.binding.accountId),
          true,
        ),
      options.session.abortController.signal,
      options.resume
        ? async (candidates) => {
            const routed = store().readArtifactRuntime(options.conversationId, options.binding);
            const names = routed
              ? [routed.runtime.sandboxName]
              : [
                  sandboxNameForConversation(
                    options.conversationId,
                    configuredRuntime.sandboxIdLength,
                  ),
                  `mitzo-${createHash('sha256').update(options.conversationId).digest('hex').slice(0, 24)}`,
                ];
            return service.retainedAutomaticConnections(
              names,
              candidates,
              options.session.abortController.signal,
            );
          }
        : undefined,
    );
    try {
      if (!options.reattachOnly) {
        const runtime = getCodexRuntime(options.session);
        if (!runtime) throw new Error('Codex conversation unavailable');
        await sendInitialCodexTurn(options, runtime);
      }
      return query;
    } catch (error) {
      query.close();
      throw error;
    }
  }
  return openCodexChatBound(options);
}
async function openCodexChatBound(
  options: AdmittedOptions,
  managedConnections: readonly Connection[] = [],
  onDemandConnections: readonly Connection[] = [],
  deferInitialSend = false,
) {
  const ordinaryTurnLifecycle = (commandId: string) =>
    options.ordinaryTurnLifecycleForCommand?.(commandId) ?? options.ordinaryTurnLifecycle;
  let firstCommandAuthority = captureOrdinaryFirstCommandAuthority(
    options.firstCommandAuthority,
    options.messageId,
  );
  await options.ownedLocal?.assertCurrent();
  await options.ownedOpenShell?.assertCurrent();
  options.assertCapturedContext();
  assertNativeCodexContextAdmission(
    options.agentProfile?.definition.contextRecipe,
    options.agentContext,
    options.eventStore.getSession(options.conversationId)?.agentContext,
  );
  const selectedTelosRole =
    options.ownedLocal || options.ownedOpenShell || options.contributorGuidance !== undefined
      ? resolveTelosWorkRoleContext(options.eventStore, options.conversationId, options.binding)
      : undefined;
  const mainPublicationRuntime = getTelosMainPublicationRuntime();
  const nativeBacklogTools =
    options.ownedLocal &&
    options.assertAgentContextAuthorization &&
    mainPublicationRuntime?.supportsHost(options.registry, options.eventStore)
      ? telosBacklogDefinitions.filter((tool) => agentToolAllowed(options.session, tool.name))
      : [];
  const nativeTelosTools =
    options.ownedLocal &&
    options.assertAgentContextAuthorization &&
    mainPublicationRuntime?.supportsHost(options.registry, options.eventStore)
      ? [
          telosCreateOutcomeDefinition,
          telosAdoptSourceDefinition,
          // Default profiles retain reviewed capture, just like OpenShell.
          // Progress and artifact tools keep their explicit-selection contract.
          ...(hasAgentToolSelection(options.session) && selectedTelosRole?.role === 'lead'
            ? telosItemDefinitions
            : []),
          ...ordinaryNativeTelosArtifactTools(hasAgentToolSelection(options.session)),
        ].filter((tool) => agentToolAllowed(options.session, tool.name))
      : [];
  const mainPublicationTools =
    options.ownedLocal &&
    options.assertAgentContextAuthorization &&
    selectedTelosRole &&
    ['lead', 'worker'].includes(selectedTelosRole.role) &&
    hasAgentToolSelection(options.session) &&
    agentToolAllowed(options.session, githubMainPublicationTool.name) &&
    mainPublicationRuntime?.supports(
      options.registry,
      options.eventStore,
      options.binding.accountId,
    )
      ? [githubMainPublicationTool]
      : [];
  const leadWorkTools = selectedTelosRole?.role === 'lead' ? telosWorkDefinitions : [];
  const controlWorkTools =
    selectedTelosRole && ['lead', 'worker'].includes(selectedTelosRole.role)
      ? telosWorkControlDefinitions
      : [];
  let workerTaskContext: ManagedSession['taskContext'] = null;
  if (
    options.ownedOpenShell &&
    selectedTelosRole?.role === 'worker' &&
    options.assertAgentContextAuthorization
  ) {
    options.assertAgentContextAuthorization();
    const context = options.session.taskContext;
    if (context?.currentTaskId && context.goalId === context.currentTaskId)
      workerTaskContext = structuredClone(context);
  }
  const managedConnection =
    managedConnections.find((connection) => connection.templateId === 'jira-readonly') ??
    managedConnections[0] ??
    null;
  if (custodianControllerMode) requireCustodianOrdinaryRuntime(true, options.binding.provider);
  const configuredRuntime = options.ownedLocal
    ? undefined
    : options.ownedOpenShell
      ? options.ownedOpenShell.configuration()
      : openShellRuntimeConfig(process.env);
  const connectionService = getConnectionsRuntime()?.service;
  const openShellName =
    options.ownedLocal || options.ownedOpenShell
      ? undefined
      : process.env.MITZO_OPENSHELL_SANDBOX_NAME;
  if (openShellName && process.env.NODE_ENV === 'production')
    throw new Error('Legacy shared OpenShell sandboxes are disabled in production.');
  const accountProvider = options.profile.sandboxProvider;
  const openShellRequested = !!configuredRuntime || !!openShellName;
  const ownedApiLogin =
    options.ownedLocal &&
    options.binding.provider === 'openai' &&
    options.profile.planType === 'api';
  if (!openShellRequested && !options.profile.credentialRef && !ownedApiLogin)
    throw new Error('ChatGPT host execution requires an explicit login binding.');
  const brokeredSubscription =
    options.profile.planType !== 'api' &&
    options.profile.sandboxProviderType === 'openai-codex-oauth' &&
    !!options.profile.sandboxProviderId &&
    !!options.profile.sandboxGrantId;
  if (openShellRequested && options.profile.planType !== 'api' && !brokeredSubscription)
    throw new Error('ChatGPT subscription requires a complete brokered Codex OAuth binding.');
  if (configuredRuntime && !accountProvider)
    throw new Error('OpenShell API accounts require an explicit sandbox provider binding.');
  if (openShellRequested && options.session.mode === 'ask')
    throw new Error(
      'OpenShell native tools do not yet support Mitzo Ask mode; select Agent or Auto mode.',
    );
  const routedRuntime = options.resume
    ? store().readArtifactRuntime(options.conversationId, options.binding)
    : null;
  let runtimeManager = configuredRuntime
    ? new OpenShellRuntimeManager({
        ...configuredRuntime,
        ...(options.ownedOpenShell
          ? {
              beforeSandboxCreate: () => {
                options.ownedOpenShell!.assertCurrentSync();
                configuredRuntime.beforeSandboxCreate?.();
              },
            }
          : {}),
        ...(routedRuntime ? { sandboxNameOverride: routedRuntime.runtime.sandboxName } : {}),
        serviceProviders: ordinaryRuntimeServiceProviders(
          configuredRuntime.serviceProviders,
          managedConnections,
        ),
        grantableServiceProviders: [
          ...configuredRuntime.grantableServiceProviders,
          ...onDemandConnections.map((connection) => connection.gatewayProviderName),
        ],
        account: selectedOpenShellAccountRoute(options),
        connectionAccountId: options.binding.accountId,
        enforceConnectionAttachments: !connectionService,
        connectionRuntimePolicies: connectionService
          ? (_name, signal, approvedGrantableProviders = []) =>
              connectionService.runtimePolicyContracts(
                managedConnections,
                options.binding.accountId,
                signal,
                approvedGrantableProviders,
              )
          : undefined,
        verifyConnections: connectionService
          ? (name, signal, approvedGrantableProviders = []) =>
              connectionService.verifyRuntimeSandbox(
                name,
                managedConnections,
                options.binding.accountId,
                signal,
                onDemandConnections,
                approvedGrantableProviders,
              )
          : undefined,
      })
    : undefined;
  const verifyRetainedRepository = async (
    runtime: OpenShellRuntime,
    manager: OpenShellRuntimeManager,
  ) => {
    const retained = options.repositoryWorkspace?.sandboxMaterialization;
    if (!retained) return;
    const changed =
      runtime.sandboxId !== retained.sandboxId || runtime.sandboxName !== retained.sandboxName;
    const migration = changed
      ? store().readRuntimeMigration(options.conversationId, options.binding)
      : null;
    if (
      changed &&
      !repositoryMaterializationMigrationMatches(
        retained,
        {
          ...retained,
          sandboxId: runtime.sandboxId ?? '',
          sandboxName: runtime.sandboxName,
          directory: runtime.workdir,
        },
        migration,
        options.conversationId,
        options.binding.accountId,
      )
    )
      throw Error('Retained repository physical identity changed');
    const receipt = await manager.materializeRepository(
      options.conversationId,
      runtime,
      {
        seed: '/unused/retained-repository',
        manifest: RepositoryMaterializationSchema.strip().parse(retained),
      },
      false,
      options.session.abortController.signal,
      () => {
        options.ownedOpenShell?.assertCurrentSync();
        options.assertAgentContextAuthorization?.();
      },
    );
    if (changed) {
      await getRepositoryWorkspaces(true).recordSandboxMaterialization(
        options.repositoryWorkspace!.id,
        options.binding,
        options.conversationId,
        receipt,
        options.session.abortController.signal,
        migration,
      );
      options.repositoryWorkspace = {
        ...options.repositoryWorkspace!,
        sandboxMaterialization: receipt,
      };
    }
  };
  const startupReservation = runtimeManager
    ? await sharedOpenShellLifecycleCoordinator.reserve(options.conversationId)
    : undefined;
  let managedOpenShell: OpenShellRuntime | undefined;
  try {
    if (runtimeManager) {
      store().assertStartupResumeSafe(options.conversationId, options.binding);
      const provisioning = store().startupNeedsProvisioning(
        options.conversationId,
        options.binding,
      );
      if (provisioning && options.reattachOnly) {
        // Queue attachment is observational. Keep the reserved startup for an
        // explicit send instead of creating an unacknowledged provider thread.
        const idle = new AsyncQueue<Record<string, unknown>>();
        idle.close();
        startupReservation?.();
        return {
          [Symbol.asyncIterator]: () => idle[Symbol.asyncIterator](),
          setPermissionMode: async () => {},
          interrupt: async () => {},
          close: () => {},
          stopTask: async () => {
            throw new Error('Codex subagents are unavailable');
          },
        };
      }
      if (provisioning) options = { ...options, resume: false };
      if (
        options.resume &&
        options.repositoryWorkspace &&
        (!routedRuntime?.runtime.sandboxName || !routedRuntime.runtime.sandboxId)
      )
        throw new Error('Repository sandbox identity is unavailable; preserve the conversation');
    }
    const repositoryPlan =
      runtimeManager && !options.resume && options.repositoryWorkspace
        ? await getRepositoryWorkspaces(true).startupMaterialization(
            options.repositoryWorkspace.id,
            options.binding,
            options.conversationId,
            options.session.abortController.signal,
          )
        : undefined;
    try {
      managedOpenShell =
        options.ownedOpenShell && options.resume
          ? (() => {
              if (!routedRuntime?.runtime.sandboxId)
                throw Error('Owned OpenShell retained runtime unavailable');
              return { ...routedRuntime.runtime };
            })()
          : runtimeManager
            ? await duringCodexStartup('sandbox_preparation', () =>
                runtimeManager!.ensure(
                  options.conversationId,
                  options.session.abortController.signal,
                  options.resume && options.repositoryWorkspace && routedRuntime
                    ? {
                        sandboxName: routedRuntime.runtime.sandboxName,
                        sandboxId: routedRuntime.runtime.sandboxId,
                      }
                    : undefined,
                  repositoryPlan ? { seed: repositoryPlan.seed, cleanup: () => {} } : undefined,
                  undefined,
                  !options.resume && !options.reattachOnly ? options.messageId : undefined,
                ),
              )
            : undefined;
      if (repositoryPlan && managedOpenShell && runtimeManager) {
        const assertOwner = () => {
          options.session.abortController.signal.throwIfAborted();
          options.ownedOpenShell?.assertCurrentSync();
          options.assertAgentContextAuthorization?.();
        };
        // A replacement is possible only before any provider history exists.
        const fresh =
          !store().read(options.conversationId, options.binding).threadId &&
          store().commands(options.conversationId, options.binding).length === 0;
        const receipt = await runtimeManager.materializeRepository(
          options.conversationId,
          managedOpenShell,
          repositoryPlan,
          fresh,
          options.session.abortController.signal,
          assertOwner,
        );
        assertOwner();
        await getRepositoryWorkspaces(true).recordSandboxMaterialization(
          options.repositoryWorkspace!.id,
          options.binding,
          options.conversationId,
          receipt,
          options.session.abortController.signal,
        );
        options.repositoryWorkspace = {
          ...options.repositoryWorkspace!,
          sandboxMaterialization: receipt,
        };
      }
    } finally {
      await repositoryPlan?.cleanup();
    }
    if (options.resume && runtimeManager && managedOpenShell)
      await verifyRetainedRepository(managedOpenShell, runtimeManager);
  } catch (error) {
    startupReservation?.();
    throw error;
  }
  const signal = options.session.abortController.signal;
  const selectedProfile =
    options.agentProfile ?? options.eventStore.getSession(options.conversationId)?.agentProfile;
  try {
    if (
      !options.ownedOpenShell &&
      options.resume &&
      runtimeManager &&
      managedOpenShell?.sandboxId &&
      configuredRuntime
    ) {
      const selected = await admissionPhase('retained_migration', () =>
        prepareRetainedRuntimeMigration({
          conversationId: options.conversationId,
          binding: options.binding,
          store: store(),
          source: {
            runtime: { ...managedOpenShell!, sandboxId: managedOpenShell!.sandboxId! },
            route: selectedOpenShellAccountRoute(options),
          },
          config: configuredRuntime,
          manager: runtimeManager!,
          privateDirectory: codexPrivateDirectory(),
          signal,
        }),
      );
      if (selected.runtime.sandboxId !== managedOpenShell?.sandboxId)
        await verifyRetainedRepository(
          selected.runtime,
          runtimeManager!.forSandbox(selected.runtime.sandboxName),
        );
      managedOpenShell = selected.runtime;
      runtimeManager = runtimeManager!.forSandbox(selected.runtime.sandboxName);
      const migration = store().readRuntimeMigration(options.conversationId, options.binding);
      if (migration?.phase === 'committed')
        registerMigratedOpenShellLifecycle(options.conversationId, options.binding, migration);
    }
  } catch (error) {
    startupReservation?.();
    throw error;
  }
  try {
    if (runtimeManager && managedOpenShell) {
      // A resumed conversation must validate its durable recovery record before
      // a first-launch provisional row can make a missing record look valid.
      await restoreOpenShellLifecycleIfNeeded(
        options.conversationId,
        managedOpenShell,
        signal,
        options.binding,
        selectedOpenShellAccountRoute(options),
        !!options.resume,
      );
      registerOpenShellLifecycleProvisional(
        options.conversationId,
        managedOpenShell,
        selectedOpenShellAccountRoute(options),
        options.registry.findBySessionId(options.conversationId)?.clientId,
      );
    }
  } catch (error) {
    startupReservation?.();
    throw error;
  }
  const openShell =
    managedOpenShell ??
    (openShellName
      ? {
          sandboxName: openShellName,
          workdir: process.env.MITZO_OPENSHELL_WORKDIR || '/sandbox/workspaces/mgmt',
        }
      : undefined);
  const connectedOpenShell = !!openShell;
  const openShellClient: OpenShellCodexOptions | undefined =
    openShell && managedConnection?.templateId === 'jira-readonly'
      ? { ...openShell, connectionEnv: managedJiraConnectionEnv(managedConnection) }
      : openShell;
  const grantableProviders = runtimeManager
    ? [
        ...configuredRuntime!.grantableServiceProviders,
        ...onDemandConnections.map((connection) => connection.gatewayProviderName),
      ]
    : [];
  const admitRuntime = <T>(work: () => Promise<T>) =>
    admissionLifecycle(
      (admitted) => sharedOpenShellLifecycleCoordinator.admit(options.conversationId, admitted),
      work,
    );
  const prepareProviderEnvironment = () =>
    admissionPhase('provider_environment', async () => {
      if (!runtimeManager || !managedOpenShell || !openShellClient) return;
      const observation = await runtimeManager.observeContract(
        options.conversationId,
        managedOpenShell,
        signal,
      );
      if (options.ownedOpenShell)
        await runtimeManager.verifyKnowledgeRuntime(managedOpenShell, signal);
      Object.assign(openShellClient, {
        requiredProviderEnvironment: observation.requiredServiceEnvironment,
      });
    });
  try {
    await prepareProviderEnvironment();
  } catch (error) {
    startupReservation?.();
    throw new CodexStartupError('runtime_connection', error);
  }
  const integrationTools = grantIntegrationTools(grantableProviders);
  const openShellHostTools = connectedOpenShell
    ? [
        telosCreateOutcomeDefinition,
        telosAdoptSourceDefinition,
        ...telosItemDefinitions,
        ...(mainPublicationRuntime?.supportsHost(options.registry, options.eventStore)
          ? telosBacklogDefinitions
          : []),
        ...telosArtifactDefinitions,
        ...leadWorkTools,
        ...controlWorkTools,
        ...(workerTaskContext ? telosWorkerTaskDefinitions : []),
        ...integrationTools,
      ]
    : [];
  let integrationTurn:
    | {
        id: string;
        denied: Set<string>;
        pending: Map<string, Promise<IntegrationAccessResult>>;
      }
    | undefined;
  let integrationTransportNeedsRefresh = false;
  const requestIntegrationAccess = async (
    provider: string,
    signal: AbortSignal,
    controlPlane = false,
  ): Promise<IntegrationAccessResult> => {
    // A cancelled approval can settle after the next queued turn has started.
    // Keep all coalescing and denial state bound to the initiating turn.
    const turn = integrationTurn;
    if (
      !openShell ||
      !runtimeManager ||
      !managedOpenShell ||
      (!grantableProviders.includes(provider) &&
        !managedConnections.some((connection) => connection.gatewayProviderName === provider))
    )
      return { content: 'Integration provider is not grantable', isError: true };
    if (turn?.denied.has(provider))
      return {
        content: `Integration provider ${provider} was denied for this turn`,
        isError: true,
      };
    const pending = turn?.pending.get(provider);
    if (pending) return pending;
    const request = requestIntegrationAccessInner(provider, signal, turn, controlPlane);
    turn?.pending.set(provider, request);
    try {
      return await request;
    } finally {
      turn?.pending.delete(provider);
    }
  };
  const ownedHost = options.ownedLocal ?? options.ownedOpenShell;
  const assertHostCurrentSync = () => {
    ownedHost?.assertCurrentSync();
    if (ownedHost) options.assertAgentContextAuthorization?.();
  };
  const assertHostCurrent = async () => {
    await ownedHost?.assertCurrent();
    assertHostCurrentSync();
  };
  const requestIntegrationAccessInner = async (
    provider: string,
    signal: AbortSignal,
    turn: typeof integrationTurn,
    controlPlane: boolean,
  ): Promise<IntegrationAccessResult> => {
    if (!runtimeManager || !managedOpenShell)
      return { content: 'Integration provider is not grantable', isError: true };
    const access = await runtimeManager!.hasServiceProviderAccess(
      options.conversationId,
      managedOpenShell,
      provider,
      signal,
    );
    if (access.state === 'available')
      return {
        content: `Integration provider ${provider} is already available to this chat`,
        isError: false,
      };
    if (access.state === 'indeterminate') throw access.error;
    if (!grantableProviders.includes(provider))
      return {
        content:
          'This configured connection is not currently available in the sandbox. Refresh ListConnections and inspect runtime connection status; this is not evidence that service authentication was rejected.',
        isError: true,
      };
    const providerLabel =
      INTEGRATION_PROVIDER_LABELS[provider] ??
      onDemandConnections.find((connection) => connection.gatewayProviderName === provider)
        ?.label ??
      provider;
    const attachApprovedProvider = async () => {
      try {
        await assertHostCurrent();
        const onDemand = onDemandConnections.find(
          (connection) => connection.gatewayProviderName === provider,
        );
        if (onDemand) {
          await connectionService?.grantOnDemand(
            onDemand.id,
            onDemand.revision,
            options.binding.accountId,
            signal,
            async () => {
              await assertHostCurrent();
              return runtimeManager!.grantServiceProvider(
                options.conversationId,
                managedOpenShell,
                provider,
                signal,
              );
            },
            () =>
              runtimeManager!.revokeServiceProvider(
                options.conversationId,
                managedOpenShell,
                provider,
                signal,
              ),
          );
          integrationTransportNeedsRefresh = true;
          return true;
        }
        await assertHostCurrent();
        await runtimeManager!.grantServiceProvider(
          options.conversationId,
          managedOpenShell,
          provider,
          signal,
        );
      } catch {
        signal.throwIfAborted();
        return false;
      }
      integrationTransportNeedsRefresh = true;
      return true;
    };
    if (access.state === 'approved-detached') {
      if (!(await attachApprovedProvider()))
        return { content: 'Integration provider attachment failed', isError: true };
      return {
        content: `Integration provider ${provider} is attached; a fresh transport must verify its environment before use`,
        isError: false,
        environmentChange: { kind: 'provider-attachment', provider },
      };
    }
    const approvedInput = { provider };
    const owner = options.registry.findBySessionId(options.conversationId);
    if (!owner) return { content: 'Codex session unavailable', isError: true };
    const decision = await buildPermissionHandler(owner.clientId, options.registry, {
      onDemandCreate: options.onDemandCreate,
    })(GRANT_INTEGRATION_TOOL, approvedInput, {
      signal,
      toolUseID: randomUUID(),
      forcePrompt: true,
      approvalScope: 'conversation',
      rememberSessionGrant: false,
      controlPlane,
      title: `Grant ${providerLabel} to this conversation?`,
      description: `This attaches the reviewed ${providerLabel} provider to the retained conversation sandbox across reconnects and Mitzo restarts, until the sandbox is deleted or access is revoked. It does not request or change external account consent.`,
    });
    signal.throwIfAborted();
    if (decision.behavior !== 'allow') {
      turn?.denied.add(provider);
      return { content: permissionRefusalContent(decision), isError: true };
    }
    if (!isDeepStrictEqual(decision.updatedInput, approvedInput))
      return { content: 'Provider grant changed during approval; retry', isError: true };
    if (!(await attachApprovedProvider()))
      return { content: 'Integration provider attachment failed', isError: true };
    return {
      content: `Integration provider ${provider} is attached; a fresh transport must verify its environment before use`,
      isError: false,
      environmentChange: { kind: 'provider-attachment', provider },
    };
  };
  try {
    signal.throwIfAborted();
  } catch (error) {
    startupReservation?.();
    throw error;
  }
  let privateStorage: CodexConversationStore;
  try {
    privateStorage = store();
  } catch (error) {
    startupReservation?.();
    throw new CodexStartupError('conversation_storage', error);
  }
  function persistArtifactRuntime() {
    if (!runtimeManager || !managedOpenShell) return;
    if (!managedOpenShell.sandboxId) throw new Error('OpenShell resource identity is unavailable');
    const artifact = {
      runtime: { ...managedOpenShell!, sandboxId: managedOpenShell!.sandboxId! },
      route: selectedOpenShellAccountRoute(
        options.ownedOpenShell ? { ...options, model: options.binding.model } : options,
      ),
    };
    privateStorage.setArtifactRuntime(options.conversationId, options.binding, artifact);
    if (options.ownedOpenShell) {
      const retained = privateStorage.readArtifactRuntime(options.conversationId, options.binding);
      if (!retained) throw Error('Owned OpenShell physical mapping unavailable');
      options.ownedOpenShell.adoptPhysicalRuntime(retained);
    }
  }
  const hookRuntime =
    options.adviserScope || connectedOpenShell
      ? undefined
      : createNativeHooks(options.session.cwd!, options.conversationId, options.env, {
          trustProjectHooks:
            !options.ownedLocal &&
            !hasAgentToolSelection(options.session) &&
            process.env.MITZO_TRUST_PROJECT_HOOKS === '1',
        });
  const hooks = hookRuntime?.hooks;
  const dispose = hookRuntime?.dispose ?? (() => {});
  let startup: { context?: string };
  let agentContext = options.agentContext;
  let admittingSandboxContext = false;
  try {
    const savedAgentContext = options.eventStore.getSession(options.conversationId)?.agentContext;
    admittingSandboxContext = !!(
      (options.agentProfile?.definition.contextRecipe &&
        options.agentProfile.definition.contextRecipe.source !== 'packs' &&
        connectedOpenShell) ||
      savedAgentContext?.sandbox
    );
    if (admittingSandboxContext) {
      if (!runtimeManager || !managedOpenShell || !options.assertAgentContextAuthorization)
        throw Error('Sandbox agent context requires an authenticated managed runtime');
      options.assertAgentContextAuthorization();
      // The startup reservation above already holds the owning lifecycle fence.
      agentContext = await resolveSandboxAgentContext({
        profile: options.agentProfile,
        stored: savedAgentContext,
        conversationId: options.conversationId,
        runtime: managedOpenShell!,
        manager: runtimeManager!,
        presets: configuredRuntime?.agentContextPresets,
        signal,
      });
      options.assertAgentContextAuthorization();
      signal.throwIfAborted();
      if (!agentContext?.sandbox) throw Error('Sandbox agent context snapshot is unavailable');
      if (options.ownedOpenShell) options.ownedOpenShell.adoptAgentContext(agentContext);
      else
        options.eventStore.upsertSession({
          sessionId: options.conversationId,
          agentProfile: options.agentProfile,
          agentContext,
        });
      options.onBootContext?.({ ...agentContext.context, scope: 'sandbox' });
      startup = {};
    } else if (agentContext) {
      startup = {};
    } else if (runtimeManager) {
      // Enrolled sessions receive accepted guidance through prepareSystemPrompt
      // on each turn. A retained writable checkout can contain older guidance;
      // never install that context as persistent thread developer instructions.
      if (
        options.agentContext ||
        configuredRuntime?.knowledgeStore ||
        options.repositoryWorkspace
      ) {
        startup = {};
      } else {
        const context = await runtimeManager!.compileContext(managedOpenShell!, signal);
        options.onBootContext?.(context);
        startup = { context: context.fullMarkdown };
      }
    } else if (options.ownedLocal) {
      // The first-command receipt already pins its published developer prompt.
      // Keep the empty hooks adapter for qualified native/MCP tool execution,
      // without loading project commands or adding SessionStart context.
      startup = {};
    } else {
      startup = hooks
        ? await hooks.run('SessionStart', { source: options.resume ? 'resume' : 'startup' }, signal)
        : {};
    }
    await options.ownedLocal?.assertCurrent();
  } catch (error) {
    dispose();
    startupReservation?.();
    throw new CodexStartupError(
      'context_preparation',
      admittingSandboxContext ? sandboxAgentContextAdmissionFailure(error, signal.aborted) : error,
    );
  }
  const assertMcpCurrent = () => {
    signal.throwIfAborted();
    try {
      options.ownedLocal?.assertCurrentSync();
      options.configuredTools?.assertRuntimeCurrent();
      if (options.registry.findBySessionId(options.conversationId)?.session !== options.session)
        throw new CodexToolFailure('stale_owner');
    } catch (error) {
      // This check establishes runtime custody; a rejected owner is never retried as an executor fault.
      if (options.ownedLocal) throw new CodexToolFailure('stale_owner');
      throw error;
    }
  };
  const openShellReadToolNames = new Set([
    'TelosGetItem',
    'TelosFindArtifacts',
    'TelosReadArtifact',
  ]);
  const localEfficiencyDefinitions =
    ownedHost && !options.adviserScope
      ? localEfficiencyToolDefinitions.filter((tool) =>
          tool.name === 'SearchSkills' ? agentToolAllowed(options.session, 'Read') : true,
        )
      : [];
  const configuredRefs =
    selectedProfile?.definition.tools?.filter((ref) => ref.id.startsWith('mcp:')) ?? [];
  if (configuredRefs.length && !options.configuredSourceEnv) {
    dispose();
    startupReservation?.();
    throw Error('Configured source launch environment is unavailable');
  }
  // Keep complete bounded text through existing post-tool hooks; project only after hooks.
  const projectTextOutput = options.ownedLocal
    ? (_wire: string, text: string) =>
        Buffer.byteLength(text) <= 4 * 1024 * 1024
          ? text
          : projectToolOutput(text, () => {
              throw Error('Output retention bound');
            })
    : undefined;
  const configuredOptions: ConfiguredCatalogOptions = {
    projectTextOutput,
    cwd: options.session.cwd!,
    env: { ...(options.configuredSourceEnv ?? options.env) },
    signal,
    readSources: options.configuredTools?.readSources ?? loadMcpServers,
    connect: options.configuredTools?.connect,
    assertRuntimeCurrent: assertMcpCurrent,
  };
  let configuredAdmissions: Parameters<typeof bindConfiguredAgentTools>[1] = [];
  let mcp: ReturnType<typeof combineMcpToolPeers> = connectedOpenShell
    ? {
        definitions: [],
        displayName: (name: string) => name,
        close: async () => {},
        execute: async () => {
          throw new Error('Host MCP tools are unavailable inside OpenShell');
        },
      }
    : await (
        configuredRefs.length
          ? admitConfiguredTools(
              options.configuredTools?.catalog ?? getConfiguredToolCatalog(),
              configuredRefs,
              configuredOptions,
            ).then((result) => {
              configuredAdmissions = result.admitted;
              return result;
            })
          : connectCodexMcpTools(
              configuredMcpSourcesForAgentSelection(options.session, options.mcpServers),
              {
                assertRuntimeCurrent: assertMcpCurrent,
                projectTextOutput,
                cwd: options.session.cwd!,
                env: options.env,
                signal,
              },
            )
      ).catch((error) => {
        dispose();
        startupReservation?.();
        throw error;
      });
  const taskRefs = selectedTaskMcpReferences(selectedProfile?.definition);
  // A retained lead delegates rather than executing a task. Its unchanged
  // published selection can be inherited by the separately admitted worker.
  const leadWithoutTask =
    taskRefs.length > 0 &&
    !!options.ownedLocal &&
    selectedTelosRole?.role === 'lead' &&
    !options.session.taskContext?.currentTaskId &&
    options.registry.findBySessionId(options.conversationId)?.session === options.session;
  if (taskRefs.length && !leadWithoutTask) {
    let taskPeer: Awaited<ReturnType<typeof connectSelectedTaskMcpTools>> | undefined;
    try {
      const owner = options.registry.findBySessionId(options.conversationId);
      const taskId = options.session.taskContext?.currentTaskId;
      if (!options.ownedLocal || !owner || owner.session !== options.session || !taskId)
        throw Error('Selected task tools require the original owned local task');
      const assertTaskCurrent = () => {
        assertMcpCurrent();
        if (
          options.registry.findBySessionId(options.conversationId)?.clientId !== owner.clientId ||
          options.session.taskContext?.currentTaskId !== taskId
        )
          throw Error('Original task tool scope changed');
      };
      taskPeer = await connectSelectedTaskMcpTools(
        taskRefs,
        options.mcpServers,
        { clientId: owner.clientId, sessionId: options.conversationId, taskId },
        {
          assertRuntimeCurrent: assertTaskCurrent,
          projectTextOutput,
          cwd: options.session.cwd!,
          env: options.env,
          signal,
        },
      );
      mcp = combineMcpToolPeers(mcp, taskPeer);
      configuredAdmissions.push(...taskPeer.admitted);
    } catch (error) {
      await Promise.allSettled([mcp.close(), taskPeer?.close()]);
      dispose();
      startupReservation?.();
      throw error;
    }
  }
  let apiTools: ReturnType<typeof admitApiTools> | undefined;
  try {
    const apiRefs =
      selectedProfile?.definition.tools?.filter((ref) => ref.id.startsWith('api:')) ?? [];
    if (apiRefs.length) {
      const service = getCredentialConnectionsRuntime();
      if (!service) throw Error('API tools require the existing connection runtime');
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (
          getCredentialConnectionsRuntime() !== service ||
          options.registry.findBySessionId(options.conversationId)?.session !== options.session
        )
          throw Error('API tool session ownership changed');
      };
      apiTools = admitApiTools({
        catalog: options.apiTools?.catalog ?? getApiToolCatalog(),
        service,
        sessionId: options.conversationId,
        refs: apiRefs,
        assertCurrent,
        assertRuntimeCurrent: async () => {
          await options.ownedLocal?.assertCurrent();
          await options.ownedOpenShell?.assertCurrent();
        },
        stillAllowed: (name) => {
          const owner = options.registry.findBySessionId(options.conversationId);
          return (
            !!owner &&
            (name === 'ConnectionRequest' || agentToolAllowed(options.session, name)) &&
            checkSkillPolicy(options.registry, owner.clientId, name) !== 'deny'
          );
        },
        approve: async (name, input, approveOptions) => {
          assertCurrent();
          const owner = options.registry.findBySessionId(options.conversationId);
          if (!owner) throw Error('Codex session unavailable');
          const decision = await buildPermissionHandler(owner.clientId, options.registry, {
            onDemandCreate: options.onDemandCreate,
          })(name, input, approveOptions);
          assertCurrent();
          return decision;
        },
      });
    }
    if (configuredAdmissions.length || apiTools?.admitted.length)
      bindConfiguredAgentTools(options.session, [
        ...configuredAdmissions,
        ...(apiTools?.admitted ?? []),
      ]);
  } catch (error) {
    dispose();
    startupReservation?.();
    await closeMcpAfterFailure(mcp, error);
  }
  const localTaskTools = options.ownedLocal
    ? sessionAgentTaskTools(
        options.conversationId,
        options.session,
        options.registry,
        '',
        assertHostCurrent,
        assertHostCurrentSync,
      )
    : undefined;
  const localPromptTools = options.ownedLocal
    ? sessionPromptTools(
        options.conversationId,
        options.session,
        options.registry,
        '',
        assertHostCurrent,
        assertHostCurrentSync,
      )
    : undefined;
  const communicationTools = options.ownedLocal
    ? sessionAgentCommunicationTools({
        events: options.eventStore,
        native: store(),
        registry: options.registry,
        conversationId: options.conversationId,
        session: options.session,
        assertRuntimeCurrent: assertHostCurrent,
        assertRuntimeCurrentSync: assertHostCurrentSync,
        approve: createAgentMessageApprover({
          events: options.eventStore,
          registry: options.registry,
          conversationId: options.conversationId,
          assertCurrent: assertHostCurrentSync,
          permissionOptions: { onDemandCreate: options.onDemandCreate },
        }),
        startQueued: async (session) => {
          const runtime = runtimes.get(session);
          if (!runtime) throw Error('Recipient native queue unavailable');
          await runtime.startQueued();
        },
        steer: (session, message, assertCurrent) =>
          steerNativeAgentMessage(runtimes.get(session), message, assertCurrent),
        nativeState: (session) => runtimes.get(session)?.peerMessageState() ?? 'unavailable',
      })
    : undefined;
  const launchTools = ownedHost
    ? sessionLaunchTools({
        sessionId: options.conversationId,
        session: options.session,
        registry: options.registry,
        assertCurrent: assertHostCurrent,
        assertCurrentSync: assertHostCurrentSync,
      })
    : undefined;
  const localProfileTools = options.ownedLocal
    ? sessionProfileTools(
        options.conversationId,
        options.session,
        options.registry,
        '',
        assertHostCurrent,
        assertHostCurrentSync,
      )
    : undefined;
  const localHistoryDefinitions =
    options.ownedLocal && options.assertAgentContextAuthorization
      ? sessionHistoryToolDefinitions
      : [];
  const nativeExecutionEnabled =
    !!options.ownedLocal &&
    process.platform === 'darwin' &&
    nativeExecutionToolsAllowed(options.session);
  const localRepositoryReadDefinitions: typeof localRepositoryToolDefinitions = [];
  const localRepositoryPreparationDefinitions: typeof localRepositoryToolDefinitions = [];
  const localExecutionTools = nativeExecutionEnabled
    ? nativeToolDefinitions.filter((tool) => !['Bash', 'Read', 'Write', 'Edit'].includes(tool.name))
    : nativeToolDefinitions;
  const googleWorkspaceTools = options.ownedLocal
    ? sessionGoogleWorkspaceTools({
        sessionId: options.conversationId,
        session: options.session,
        registry: options.registry,
        assertCurrent: assertHostCurrent,
        assertCurrentSync: assertHostCurrentSync,
      })
    : undefined;
  // Shell gws reaches the host login only through Mitzo's per-chat broker.
  const gwsBroker = options.ownedLocal
    ? await gwsBrokerForSession({
        key: `codex:${options.conversationId}`,
        registry: options.registry,
        lifetime: options.session.abortController.signal,
        assertCurrent: () => assertHostCurrent(),
        resolve: () => {
          const found = options.registry.findBySessionId(options.conversationId);
          return found?.session === options.session ? found : null;
        },
      })
    : undefined;
  const googleReadOutputScope = createHash('sha256').update(randomUUID()).digest('hex');
  const googleRetainedConsent = new Map<string, () => void>();
  const localServiceTools = options.ownedLocal
    ? sessionLocalServiceTools({
        sessionId: options.conversationId,
        session: options.session,
        registry: options.registry,
        assertCurrent: assertHostCurrent,
        assertCurrentSync: assertHostCurrentSync,
      })
    : undefined;
  const localServiceDefinitions = localServiceTools?.definitions ?? [];
  const ownedToolNames = options.ownedLocal
    ? new Set(
        [
          ...localExecutionTools,
          ...localServiceDefinitions,
          ...(googleWorkspaceTools?.definitions ?? []),
          ...mcp.definitions,
          ...profileToolDefinitions,
          ...agentTaskToolDefinitions,
          ...sessionPromptDefinitions,
          ...agentCommunicationDefinitions,
          ...sessionLaunchDefinitions,
          ...localHistoryDefinitions,
          ...localRepositoryReadDefinitions,
          ...localRepositoryPreparationDefinitions,
          webAccessDefinition,
          githubPublishingDefinition,
          ...leadWorkTools,
          ...controlWorkTools,
          ...mainPublicationTools,
          ...nativeTelosTools,
          ...nativeBacklogTools,
        ].map((tool) => tool.name),
      )
    : undefined;
  const executeMcpTool = async (
    name: string,
    input: Record<string, unknown>,
    callSignal: AbortSignal,
  ) => {
    assertAgentToolSelected(options.session, name);
    if (ownedToolNames && !ownedToolNames.has(name))
      throw Error('Tool unavailable for owned local Codex chat');
    assertMcpCurrent();
    if (!hooks) throw Error('Host tools are unavailable inside OpenShell');
    const result = await hooks.executeTool(
      mcp.displayName(name),
      input,
      callSignal,
      async (args, forcePrompt) => {
        try {
          const owner = options.registry.findBySessionId(options.conversationId);
          if (!owner || owner.session !== options.session) throw Error('Codex session unavailable');
          return await mcp.execute(
            name,
            args,
            async (canonical, approvedArgs, s, grant) =>
              buildPermissionHandler(owner.clientId, options.registry, {
                onDemandCreate: options.onDemandCreate,
              })(canonical, approvedArgs, {
                ...grant,
                signal: s,
                toolUseID: randomUUID(),
                forcePrompt,
              }),
            callSignal,
          );
        } catch (error) {
          const result = codexToolFailureResult(error, callSignal.aborted);
          const diagnostic = JSON.parse(result.content) as { diagnosticId: string; error: string };
          log.warn('Integration executor failed', {
            diagnosticId: diagnostic.diagnosticId,
            toolFailureCode: diagnostic.error,
            conversationId: options.conversationId,
            toolName: name,
          });
          return result;
        }
      },
    );
    // Producer projection is local-only; preserve other adapters' existing result contract.
    if (!options.ownedLocal) return result;
    callSignal.throwIfAborted();
    assertMcpCurrent();
    mcp.assertToolCurrent?.(name);
    if (result.contentItems) return result;
    const content = projectToolOutput(result.content, (full) =>
      privateStorage.retainToolOutput(
        options.conversationId,
        options.binding,
        name,
        full,
        mcp.outputScope!(name),
      ),
    );
    log.debug('Local integration output projection', {
      conversationId: options.conversationId,
      toolName: name,
      rawOutputBytes: Buffer.byteLength(result.content),
      deliveredOutputBytes: Buffer.byteLength(content),
    });
    return copyCallbackOutcome(result, { ...result, content });
  };
  const connectionTools = sessionCredentialTools(
    options.conversationId,
    options.session,
    options.registry,
    '',
    {
      providers: () => [
        ...managedConnections.map((c) => ({
          id: `openshell:${c.gatewayProviderName}`,
          label: c.label,
          endpoint: c.endpoint,
          provider: c.gatewayProviderName,
          transport: 'openshell',
          access: 'attached',
        })),
        ...grantableProviders
          .filter(
            (provider) =>
              !managedConnections.some((connection) => connection.gatewayProviderName === provider),
          )
          .map((provider) => ({
            id: `openshell:${provider}`,
            label:
              onDemandConnections.find((c) => c.gatewayProviderName === provider)?.label ??
              INTEGRATION_PROVIDER_LABELS[provider] ??
              provider,
            endpoint: onDemandConnections.find((c) => c.gatewayProviderName === provider)?.endpoint,
            provider,
            transport: 'openshell',
            access: 'request_session_access',
          })),
      ],
      request: requestIntegrationAccess,
    },
    ownedHost ? assertHostCurrent : undefined,
    ownedHost ? assertHostCurrentSync : undefined,
    !!ownedHost,
  );
  const managedCapabilityConnection = options.binding?.accountId
    ? (managedConnections.find((connection) => connection.templateId === 'github-readonly') ?? null)
    : null;
  const capabilityTools = capabilityToolsForConversation(
    options.binding?.accountId ?? '',
    managedCapabilityConnection,
  );
  const selectedGitHubReadDefinitions = options.ownedLocal
    ? filterAgentTools(
        options.session,
        localExecutionTools.filter(({ name }) => name === 'GitHubRead'),
      )
    : [];
  const selectedEfficiencyToolDefinitions = localEfficiencyDefinitions.filter(
    (tool) =>
      tool.name !== 'ReadToolOutput' ||
      filterAgentTools(options.session, mcp.definitions).length > 0 ||
      selectedGitHubReadDefinitions.length > 0 ||
      filterAgentTools(options.session, googleWorkspaceTools?.definitions ?? []).length > 0 ||
      (!!options.ownedOpenShell &&
        filterAgentTools(options.session, openShellHostTools).some(({ name }) =>
          openShellReadToolNames.has(name),
        )),
  );
  // The same selected full schemas answer explicit metadata lookups. Execution
  // remains with the original owner; repository tools are selected after admission.
  const inlineCoreDefinitions = [
    ...selectedEfficiencyToolDefinitions.filter(({ name }) => name === 'ReadToolOutput'),
    ...selectedGitHubReadDefinitions,
  ];
  const integrationDiscovery = options.adviserScope
    ? undefined
    : options.ownedLocal
      ? createIntegrationToolDiscovery({
          tools: filterAgentTools(options.session, mcp.definitions),
          directTools: [
            ...filterAgentTools(options.session, [
              ...localServiceDefinitions,
              ...(googleWorkspaceTools?.definitions ?? []),
              ...profileToolDefinitions,
              ...agentTaskToolDefinitions,
              ...sessionPromptDefinitions,
              ...agentCommunicationDefinitions,
              ...sessionLaunchDefinitions,
              ...localHistoryDefinitions,
              ...nativeTelosTools,
              ...nativeBacklogTools,
              webAccessDefinition,
            ]),
            ...inlineCoreDefinitions,
          ],
          displayName: mcp.displayName,
          assertCurrent: assertMcpCurrent,
          execute: executeMcpTool,
        })
      : options.ownedOpenShell
        ? createIntegrationToolDiscovery({
            tools: [],
            directOnly: true,
            directTools: [
              ...filterAgentTools(options.session, [
                ...connectionTools.definitions,
                ...openShellHostTools,
                ...capabilityTools.definitions,
                webAccessDefinition,
                githubPublishingDefinition,
              ]),
              ...inlineCoreDefinitions,
            ],
            displayName: (name) => name,
            assertCurrent: () => {
              signal.throwIfAborted();
              assertHostCurrentSync();
              if (
                options.registry.findBySessionId(options.conversationId)?.session !==
                options.session
              )
                throw new CodexToolFailure('stale_owner');
            },
            execute: async () => {
              throw new CodexToolFailure('invalid_input');
            },
          })
        : undefined;
  const githubPublishing = createGithubPublishingTool(
    options.conversationId,
    options.registry,
    () =>
      connectedOpenShell
        ? managedOpenShell
          ? {
              runtime: 'openshell',
              workspace: managedOpenShell.workdir,
              sandboxName: managedOpenShell.sandboxName,
            }
          : undefined
        : hostGithubPublishingSource(
            options.session,
            options.publishingGitStorageRoots,
            options.repositoryWorkspace,
          ),
    options.session,
    ownedHost ? assertHostCurrent : undefined,
    true,
  );
  const events = new AsyncQueue<Record<string, unknown>>();
  let unwatchAgentMessages: (() => void) | undefined;
  let closed = false;
  let finalization: Promise<Error | undefined> | undefined;
  finalizerDrains.set(options.session, async () => {
    if (!closed || !finalization) throw Error('Codex owner must be closed before finalizer drain');
    const failure = await finalization;
    if (failure) throw failure;
  });
  function finish() {
    if (closed) return;
    closed = true;
    const failures: Error[] = [];
    const pending: Promise<void>[] = [];
    const attempt = (stage: string, action: () => unknown) => {
      const failed = (cause: unknown) => {
        failures.push(new Error(`Codex finalizer failed during ${stage}`, { cause }));
        log.warn('Codex finalizer failed', {
          code: 'codex_finalizer_failed',
          stage,
          conversationId: options.conversationId,
        });
      };
      try {
        const completion = Promise.resolve(action()).then(() => undefined, failed);
        pending.push(completion);
        return completion;
      } catch (cause) {
        failed(cause);
        return Promise.resolve();
      }
    };
    attempt('gws_broker', () => gwsBroker?.close());
    attempt('message_subscription', () => unwatchAgentMessages?.());
    attempt('local_owner', () => options.ownedLocal?.close());
    attempt('publishing_owner', () => githubPublishing.close());
    attempt('provider_admission', () => cancelTrackedProviderAdmissions(options.session));
    attempt('session_hooks', async () => {
      try {
        await hooks?.run('SessionEnd', { reason: 'other' }, AbortSignal.timeout(5000));
      } finally {
        await attempt('hook_disposal', dispose);
      }
    });
    attempt('event_stream', () => {
      signal.removeEventListener('abort', close);
      events.close();
      runtimes.delete(options.session);
    });
    attempt('mcp_cleanup', () => mcp.close());
    attempt('capability_binding', () => {
      const livePublishingOwner = getLiveCapabilityConversationBinding(
        options.conversationId,
      )?.runtimeOwnerId;
      if (
        managedCapabilityConnection &&
        (!livePublishingOwner || livePublishingOwner === githubPublishing.runtimeOwnerId)
      )
        clearLiveCapabilityConversationBinding(options.conversationId, {
          connectionId: managedCapabilityConnection.id,
          connectionRevision: managedCapabilityConnection.revision,
        });
    });
    finalization = new Promise((resolve) => {
      const timer = setTimeout(() => {
        const failure = new Error('Codex finalizer drain is unconfirmed');
        log.warn('Codex finalizer drain is unconfirmed', {
          code: 'codex_finalizer_timeout',
          stage: 'resource_drain',
          conversationId: options.conversationId,
        });
        resolve(failures[0] ?? failure);
      }, 6000);
      void Promise.all(pending).then(() => {
        clearTimeout(timer);
        resolve(failures[0]);
      });
    });
  }
  let nativeExecution: CodexNativeExecutionPolicy | undefined;
  const selectedNativePolicy = () => {
    options.adviserScope?.assertCurrent();
    if (options.adviserScope && options.session.mode !== 'ask')
      throw Error('Adviser read-only task policy changed');
    return composeOwnedLocalNativeExecutionPolicy({
      session: options.session,
      binding: options.binding,
      readableRoots:
        options.adviserScope?.nativeReadRoots(options.session.cwd!) ??
        options.nativeExecutionReadRoots,
      assertCurrentSync: assertHostCurrentSync,
    });
  };
  const originalNativePolicyCurrent = options.assertNativeExecutionCurrent;
  const assertNativePolicyCurrent = (policy: CodexNativeExecutionPolicy, commandId: string) => {
    assertHostCurrentSync();
    if (options.assertNativeExecutionCurrent !== originalNativePolicyCurrent)
      throw new NativeExecutionPolicyChangedError(['owner']);
    assertNativeExecutionCurrent(policy, selectedNativePolicy());
    const checked: unknown = originalNativePolicyCurrent
      ? Reflect.apply(originalNativePolicyCurrent, options, [policy, commandId])
      : undefined;
    if (checked !== undefined) {
      void Promise.resolve(checked).catch(() => {});
      throw Error('Native execution policy owner must be synchronous');
    }
    assertHostCurrentSync();
  };
  const preparedRepositoryPolicyOwner = Object.freeze({
    signal,
    selectedPolicy: selectedNativePolicy,
    assertCurrentSync: assertHostCurrentSync,
    assertNativeExecutionCurrent: assertNativePolicyCurrent,
  });
  try {
    if (nativeExecutionEnabled) {
      assertQualifiedNativeMacExecutionArtifact(
        options.ownedLocal!.nativeExecutionArtifactSha256(),
      );
      nativeExecution = selectedNativePolicy();
      // The existing reader factory is qualified only for the actual '/' base.
      // Hints and host placement never widen an otherwise narrower selected policy.
      if (
        options.assertAgentContextAuthorization &&
        [...nativeExecution.readableRoots, ...nativeExecution.workspaceRoots].includes('/')
      ) {
        localRepositoryReadDefinitions.push(...localRepositoryToolDefinitions);
        for (const tool of localRepositoryReadDefinitions) ownedToolNames?.add(tool.name);
        if (agentToolAllowed(options.session, localRepositoryPreparationDefinition.name)) {
          localRepositoryPreparationDefinitions.push(localRepositoryPreparationDefinition);
          ownedToolNames?.add(localRepositoryPreparationDefinition.name);
        }
      }
    }
  } catch (error) {
    finish();
    startupReservation?.();
    throw error;
  }
  const baseSystemPrompt = options.adviserScope
    ? options.adviserScope.instructions() +
      '\nThis scoped adviser task runs on the selected Local Mac in a fresh read-only task directory. Only the explicitly reviewed conversation is task context. Terminal access, product tools, network access and permission escalation are unavailable. Suggested commands require the user to review and run them.'
    : options.ownedLocal
      ? options.systemPrompt +
        SPECIALIST_INSTRUCTIONS +
        (nativeExecution ? NATIVE_MAC_EXECUTION_INSTRUCTIONS : HOST_TOOL_INSTRUCTIONS) +
        (localServiceTools?.instructions ?? '') +
        (googleWorkspaceTools?.definitions.length
          ? '\nGoogleWorkspaceRead can also read Google Drive, Docs, Sheets, Slides and Calendar; discover its schema with DescribeIntegrationTool.\n'
          : '') +
        (gwsBroker ? `\n${gwsShellGuidance()}\n` : '') +
        WEB_ACCESS_INSTRUCTIONS +
        GITHUB_PUBLISHING_INSTRUCTIONS +
        (localRepositoryReadDefinitions.some((tool) => agentToolAllowed(options.session, tool.name))
          ? `\n${LOCAL_REPOSITORY_TOOL_INSTRUCTIONS}\n`
          : '') +
        (localRepositoryPreparationDefinitions.length
          ? `\n${LOCAL_REPOSITORY_PREPARATION_INSTRUCTIONS}\n`
          : '')
      : options.systemPrompt +
        SESSION_TOOL_INSTRUCTIONS +
        WEB_ACCESS_INSTRUCTIONS +
        GITHUB_PUBLISHING_INSTRUCTIONS +
        (connectedOpenShell ? `\n${OPENSHELL_REPOSITORY_CHECKOUT_REFUSAL}\n` : '') +
        (connectedOpenShell
          ? `\nOpenShell contains the provider loop and its built-in tools. Use those tools directly inside the supplied sandbox workspace. Current Mitzo mode: ${options.session.mode}. In Agent or Auto mode, a user request to edit that workspace is the required approval: execute it without asking again. ${options.contributorGuidance === undefined ? `${telosArtifactInstructions(!!agentContext)} Use ${TELOS_CREATE_OUTCOME_TOOL} for durable Telos capture; never use a sandbox-local todo script for persistent Telos work.` : ''}${integrationTools.length ? ` Mitzo preflights explicit requests for grantable integrations before the turn begins. If you discover that you need a grantable service which the user did not request explicitly, call ${GRANT_INTEGRATION_TOOL} before using it. A CLI being installed does not mean its provider is attached, and a tunnel error from an unattached provider is not evidence of a gateway outage.` : ''}\n`
          : HOST_TOOL_INSTRUCTIONS) +
        (managedConnection?.templateId === 'jira-readonly'
          ? '\nThis sandbox has verified read-only Jira access to https://redhat.atlassian.net. Use the scoped API base in JIRA_URL (not the browser site URL). Use the provider-approved /usr/bin/python3 or curl with JIRA_URL, JIRA_EMAIL, and the gateway-managed JIRA_API_TOKEN placeholder for Basic authorization. Never print credential values. Writes are denied by the gateway policy.\n'
          : '');
  const instructionDelivery = assembleInstructionSections([
    { source: 'profile-and-runtime', text: baseSystemPrompt },
    {
      source: 'current-telos-coordination',
      text:
        !options.adviserScope && selectedTelosRole
          ? renderTelosSessionCoordination(
              observeTelosSessionCoordination(
                options.eventStore,
                options.conversationId,
                undefined,
                (id) => !!options.registry.findBySessionId(id),
              ),
            )
          : '',
    },
    {
      source: 'tool-failure-recovery',
      text: options.adviserScope ? '' : TOOL_FAILURE_INSTRUCTIONS,
    },
    {
      source: 'tool-discovery',
      text: options.adviserScope ? '' : (integrationDiscovery?.instructions ?? ''),
    },
    {
      source: 'telos-backlog',
      text:
        !options.adviserScope &&
        (nativeBacklogTools.length ||
          (connectedOpenShell &&
            mainPublicationRuntime?.supportsHost(options.registry, options.eventStore)))
          ? telosBacklogInstructions(baseSystemPrompt)
          : !options.adviserScope &&
              selectedTelosRole &&
              !baseSystemPrompt.includes(TELOS_WORKFLOW_INSTRUCTIONS)
            ? TELOS_WORKFLOW_INSTRUCTIONS
            : '',
    },
    {
      source: 'runtime-efficiency',
      text: options.adviserScope
        ? ''
        : options.ownedLocal
          ? LOCAL_EFFICIENCY_INSTRUCTIONS
          : options.ownedOpenShell
            ? OPENSHELL_EFFICIENCY_INSTRUCTIONS
            : '',
    },
    {
      source: 'client-capabilities',
      text:
        !options.adviserScope && (options.ownedLocal || options.ownedOpenShell)
          ? buildClientCapabilitiesPrompt()
          : '',
    },
    { source: 'startup-context', text: options.adviserScope ? '' : (startup.context ?? '') },
    {
      source: 'agent-library-context',
      text:
        !options.adviserScope && options.ownedLocal && agentContext
          ? `# Agent Library context (saved recipe)\n${agentContext.context.fullMarkdown}`
          : '',
    },
  ]);
  const persistentSystemPrompt = instructionDelivery.text;
  let pendingAdditionalContext: string | undefined;
  const suppliedContextHash = (additionalContext: string | undefined) =>
    createHash('sha256')
      .update(
        JSON.stringify({
          developerInstructions: persistentSystemPrompt,
          additionalContext: additionalContext ?? null,
        }),
      )
      .digest('hex');
  let pendingKnowledge: Omit<KnowledgeAdoptionSelection, 'contextSha256'> | undefined;
  let pendingAgentContextSha256: string | undefined;
  try {
    options.assertCapturedContext();
    assertNativeCodexContextAdmission(
      options.agentProfile?.definition.contextRecipe,
      options.agentContext,
      options.eventStore.getSession(options.conversationId)?.agentContext,
      agentContext,
    );
  } catch (error) {
    finish();
    startupReservation?.();
    throw error;
  }
  if (configuredRuntime)
    store().markStartupProviderInitializing(options.conversationId, options.binding);
  const withSelectedConnections = async <T>(work: () => Promise<T>): Promise<T> => {
    if (!connectionService) return work();
    return connectionService.withAccountRuntimes(
      options.binding.accountId,
      async (current) => {
        if (
          managedConnections.some(
            (original) =>
              !current.some(
                (connection) =>
                  original.id === connection.id &&
                  original.gatewayProviderId === connection.gatewayProviderId,
              ),
          )
        )
          throw new Error('Connection permissions changed. Start a new conversation.');
        return work();
      },
      signal,
      (candidates) =>
        candidates.filter((candidate) =>
          managedConnections.some(
            (original) =>
              original.id === candidate.id &&
              original.gatewayProviderId === candidate.gatewayProviderId,
          ),
        ),
    );
  };
  const selectedDirectToolDefinitions = filterAgentTools(
    options.session,
    options.ownedLocal
      ? [
          ...localExecutionTools,
          ...localServiceDefinitions,
          ...(googleWorkspaceTools?.definitions ?? []),
          ...mcp.definitions,
          ...profileToolDefinitions,
          ...agentTaskToolDefinitions,
          ...sessionPromptDefinitions,
          ...agentCommunicationDefinitions,
          ...sessionLaunchDefinitions,
          ...localHistoryDefinitions,
          ...localRepositoryReadDefinitions,
          ...localRepositoryPreparationDefinitions,
          webAccessDefinition,
          githubPublishingDefinition,
          ...leadWorkTools,
          ...controlWorkTools,
          ...mainPublicationTools,
          ...nativeTelosTools,
          ...nativeBacklogTools,
        ]
      : connectedOpenShell
        ? [
            ...(launchTools
              ? sessionLaunchDefinitions.filter((tool) => tool.name === 'TelosCreateSession')
              : []),
            // The host repository mirror is not visible inside the OpenShell sandbox.
            ...connectionTools.definitions.filter((tool) => tool.name !== REPOSITORY_CHECKOUT_TOOL),
            ...openShellHostTools,
            ...capabilityTools.definitions,
            webAccessDefinition,
            githubPublishingDefinition,
          ]
        : [
            ...connectionTools.definitions,
            ...nativeToolDefinitions,
            ...mcp.definitions,
            ...(apiTools?.definitions ?? []),
            ...capabilityTools.definitions,
            webAccessDefinition,
            githubPublishingDefinition,
          ],
  );
  const deferredMcpNames = new Set(
    integrationDiscovery ? mcp.definitions.map(({ name }) => name) : [],
  );
  const selectedToolDefinitions = [
    ...selectedDirectToolDefinitions
      .filter(({ name }) => !deferredMcpNames.has(name))
      .map(
        (tool) =>
          integrationDiscovery?.directDefinitions.find(
            (candidate) => candidate.name === tool.name,
          ) ?? tool,
      ),
    ...selectedEfficiencyToolDefinitions,
    ...(integrationDiscovery?.definitions ?? []),
  ];
  if (ownedHost && !options.adviserScope)
    log.debug('Codex context delivery manifest', {
      conversationId: options.conversationId,
      runtime: options.ownedOpenShell ? 'openshell' : 'local',
      instructions: instructionDelivery.manifest,
      toolDefinitions: selectedToolDefinitions.length,
      toolDefinitionBytes: Buffer.byteLength(JSON.stringify(selectedToolDefinitions)),
      nativeSkillContextTokens: 1500,
    });
  const nativeHostRuntimeId = randomUUID();
  // Native credential admission has no restart-stable source receipt. Expire its output
  // references with this runtime rather than treating a fresh login as the old source.
  const githubReadOutputScope = createHash('sha256')
    .update(`GitHubRead:${nativeHostRuntimeId}`)
    .digest('hex');
  type RetainedGitHubRead = {
    input: GitHubReadInput;
    scopeKey: string;
    forcePrompt?: boolean;
  };
  const githubRetainedReads = new Map<string, RetainedGitHubRead>();
  // Retained host reads are scoped to this live sandbox owner, never sandbox MCP
  // output. Keep the original parsed read arguments so paging reuses its permission route.
  const openShellRetainedReads = new Map<
    string,
    { toolName: string; input: Record<string, unknown>; clientId: string }
  >();
  const openShellReadScope = () =>
    createHash('sha256')
      .update(
        JSON.stringify({
          runtimeId: nativeHostRuntimeId,
          physical: managedOpenShell,
          binding: options.binding,
        }),
      )
      .digest('hex');
  const assertOpenShellReadCurrent = (
    toolName: string,
    clientId: string,
    call: Parameters<CodexConversationOptions['executeTool']>[3],
    executionSignal: AbortSignal,
  ) => {
    executionSignal.throwIfAborted();
    call.assertCurrentSync?.();
    assertHostCurrentSync();
    const owner = options.registry.findBySessionId(options.conversationId);
    if (
      !options.ownedOpenShell ||
      !openShellReadToolNames.has(toolName) ||
      owner?.session !== options.session ||
      owner.clientId !== clientId
    )
      throw new CodexToolFailure('stale_owner');
    assertAgentToolSelected(options.session, toolName);
    if (checkSkillPolicy(options.registry, clientId, toolName) === 'deny')
      throw new CodexToolFailure('permission_denied');
  };
  const projectOpenShellRead = async (
    name: string,
    input: Record<string, unknown>,
    clientId: string,
    result: CodexToolResult,
    executionSignal: AbortSignal,
    call: Parameters<CodexConversationOptions['executeTool']>[3],
  ): Promise<CodexToolResult> => {
    if (!options.ownedOpenShell || !openShellReadToolNames.has(name)) return result;
    await assertHostCurrent();
    assertOpenShellReadCurrent(name, clientId, call, executionSignal);
    if (result.isError || result.contentItems) return result;
    const content = projectToolOutput(result.content, (full) => {
      const id = privateStorage.retainToolOutput(
        options.conversationId,
        options.binding,
        name,
        full,
        openShellReadScope(),
      );
      openShellRetainedReads.set(id, { toolName: name, input: structuredClone(input), clientId });
      // Match the private store's per-conversation bound. No unbounded argument cache.
      while (openShellRetainedReads.size > 8)
        openShellRetainedReads.delete(openShellRetainedReads.keys().next().value!);
      return id;
    });
    log.debug('OpenShell host read output projection', {
      conversationId: options.conversationId,
      toolName: name,
      rawOutputBytes: Buffer.byteLength(result.content),
      deliveredOutputBytes: Buffer.byteLength(content),
    });
    return copyCallbackOutcome(result, { ...result, content });
  };
  let acceptedReplyExecution: ReturnType<typeof captureOrdinaryReplyExecution> | undefined;
  const assertRecoveryCurrent = ownedHost
    ? () => {
        ownedHost.assertCurrentSync();
        options.assertAgentContextAuthorization?.();
        options.assertWorkTurnAdmission?.();
      }
    : undefined;
  const route = options.binding?.provider === 'openai' ? 'openai-api' : 'chatgpt-subscription';
  const knowledgeIdentity = { sessionId: options.conversationId, route } as const;
  const hostKnowledgeEnabled =
    !!options.ownedLocal && !options.adviserScope && hasHostKnowledgeStore();
  const runtimeOptions: CodexConversationOptions = {
    ...(selectedTelosRole && options.ownedLocal
      ? {
          providerContextRevision: createHash('sha256')
            .update(JSON.stringify(selectedTelosRole))
            .digest('hex'),
        }
      : {}),
    canStartCommand: () => options.eventStore.deployment.canDispatch(options.conversationId),
    assertSubagentControlAdmission: () => {
      if (options.eventStore.deployment.active())
        throw Error('Deployment holds new child commands');
    },
    conversationId: options.conversationId,
    cwd: options.session.cwd!,
    profile: options.profile,
    storedBinding: options.binding,
    route,
    store: privateStorage,
    // What woke each turn: session-prompt command ids carry their delivery
    // kind; collaboration and retry commands carry their own prefixes.
    turnTriggerKind: (commandId) =>
      classifyTurnTrigger(commandId, {
        deliveryKind: (id) => peekSessionPrompts()?.store.deliveryKindForCommand(id),
        agentCommunicationCommand: (id) => !!options.eventStore.agentCommunication.forCommand(id),
      }),
    deferToolSurfaceReplacement: !!runtimeManager || !!options.ownedLocal,
    enableCapacityRecovery: !options.ownedLocal && !options.ownedOpenShell,
    enableNativeSubagents: nativeExecutionEnabled && !options.adviserScope,
    ...(ownedHost && !options.adviserScope ? { skillContextTokens: 1500 } : {}),
    transportClosure: options.ownedLocal ? 'terminal' : undefined,
    recoveryReconciliation: options.ownedOpenShell ? 'exact-turn' : undefined,
    approvedSearchOnCurrentTransport: !!options.ownedLocal && !options.adviserScope,
    webSearchBackend: openShell ? 'openshell' : 'host',
    webSearchDeploymentRevision: options.ownedLocal
      ? undefined
      : openShell
        ? 'openshell-runtime-config-v1'
        : `codex-cli:${SUPPORTED_CODEX_CLI_VERSION}`,
    getMode: () => options.session.mode,
    ...(nativeExecution
      ? {
          nativeExecution,
          ...(gwsBroker ? { nativeShellEnvironment: gwsBroker.env() } : {}),
          ...(options.hostGithubCredential && !options.adviserScope
            ? { hostGithubCredential: options.hostGithubCredential }
            : {}),
          resolveNativeExecutionPolicy:
            options.resolveNativeExecutionPolicy ??
            (async ({ commandId, signal }) => {
              signal.throwIfAborted();
              await assertHostCurrent();
              signal.throwIfAborted();
              const workspace = options.ownedLocal!.nativeExecutionWorkspace(commandId);
              if (workspace.cwd !== nativeExecution!.cwd || workspace.cwd !== options.session.cwd)
                throw Error('Original command workspace policy unavailable');
              assertNativePolicyCurrent(nativeExecution!, commandId);
              return nativeExecution!;
            }),
          assertNativeExecutionCurrent: assertNativePolicyCurrent,
          beforeRuntimeAdmission: Object.freeze({
            kind: 'prepared-repository-primary' as const,
            async admit(assertConversationCurrentSync: () => void): Promise<void> {
              assertConversationCurrentSync();
              assertHostCurrentSync();
              const source = options.ownedLocal!.completedPreparedRepositorySourceTarget();
              if (!source) return;
              const adopted = await withPreparedRepositoryBarrierReadScope(
                nativeExecution,
                source.commandId,
                {
                  signal,
                  selectedPolicy: selectedNativePolicy,
                  assertCurrentSync: () => {
                    assertConversationCurrentSync();
                    assertHostCurrentSync();
                  },
                  revalidate: async () => {
                    await assertHostCurrent();
                    assertConversationCurrentSync();
                  },
                  assertNativeExecutionCurrent: assertNativePolicyCurrent,
                },
                (scope) =>
                  options.ownedLocal!.adoptPreparedRepositoryAtBoundary(
                    scope,
                    source,
                    assertConversationCurrentSync,
                    preparedRepositoryPolicyOwner,
                  ),
              );
              assertConversationCurrentSync();
              assertHostCurrentSync();
              if (!adopted) return;
              if (
                options.session.cwd !== adopted.directory ||
                adopted.repositoryWorkspace.id !== adopted.id ||
                adopted.repositoryWorkspace.directory !== adopted.directory
              )
                throw Error('Prepared repository primary handoff incomplete');
              const policy = selectedNativePolicy();
              assertNativeExecutionRefresh(nativeExecution!, policy);
              options.repositoryWorkspace = structuredClone(adopted.repositoryWorkspace);
              options.ordinaryWorkspace = undefined;
              const workspaceInfo = {
                type: 'session_info',
                sessionId: options.conversationId,
                cwd: adopted.directory,
                branch: adopted.repositoryWorkspace.featureBranch,
                worktree: false,
              };
              for (const transport of [
                options.session.transport,
                ...(options.session.observers ?? []),
              ])
                if (transport?.isOpen()) transport.send(workspaceInfo);
              nativeExecution = policy;
              runtimeOptions.nativeExecution = policy;
              runtimeOptions.cwd = policy.cwd;
              if (runtimeOptions.runtimeCwd !== undefined) runtimeOptions.runtimeCwd = policy.cwd;
            },
          }),
          requestNativeApproval: (
            method: string,
            params: Record<string, unknown>,
            signal: AbortSignal,
            context: Parameters<ReturnType<typeof createCodexNativeApprovalHandler>>[3],
          ) => {
            if (options.adviserScope) {
              options.adviserScope.assertCurrent();
              return Promise.resolve(
                method === 'item/permissions/requestApproval'
                  ? { permissions: {}, scope: 'turn' }
                  : { decision: 'decline' },
              );
            }
            const owner = options.registry.findBySessionId(options.conversationId);
            if (!owner || owner.session !== options.session)
              throw Error('Native approval session unavailable');
            return createCodexNativeApprovalHandler({
              clientId: owner.clientId,
              registry: options.registry,
              runtimeId: nativeHostRuntimeId,
              environmentId: 'local',
              policyRevision: nativeExecution!.policyRevision,
              deniedRoots: nativeExecution!.deniedRoots,
              writeProtectedRoots: nativeExecution!.writeProtectedRoots,
              approvePreparedWorkspaceGrant: options.approvePreparedWorkspaceGrant,
            })(method, params, signal, context);
          },
        }
      : {}),
    systemPrompt: persistentSystemPrompt,
    // Application context is rebuilt at every turn admission, also after compaction.
    // Never retain learning instructions as immutable provider thread instructions.
    prepareSystemPrompt: async (_signal: AbortSignal, turn?: { commandId: string }) => {
      // Every Local Codex turn records why published knowledge is absent; the
      // enrolled path below replaces this callback and records its own selection.
      if (options.ownedLocal && !hostKnowledgeEnabled)
        recordHostKnowledgeSelectionSkipped(
          options.adviserScope ? 'adviser_scope' : 'store_not_enrolled',
          { ...knowledgeIdentity, commandId: turn?.commandId },
        );
      return options.adviserScope
        ? ''
        : sessionLearningGuidance(
            options.eventStore.getSession(options.conversationId)?.learningPolicy ??
              parseSessionLearningPolicy(),
          );
    },
    startupSignal: signal,
    prepareAgentContext: ownedHost
      ? async (signal) => {
          await assertHostCurrent();
          await options.prepareAgentContext?.(signal);
          await assertHostCurrent();
        }
      : options.prepareAgentContext,
    ...(options.ownedLocal
      ? {
          enableToolFailureContinuation: !options.ordinaryTurnLifecycle && !options.adviserScope,
          toolFailureContinuationAllowed: (commandId: string) => !ordinaryTurnLifecycle(commandId),
          admitToolFailureContinuation: (input: Parameters<CodexConversation['enqueue']>[0]) => {
            options.assertWorkTurnAdmission?.();
            options.assertAgentContextAuthorization?.();
            options.ownedLocal!.admitToolFailureContinuation(input);
            return true;
          },
          canClaimCommand: (commandId: string) => options.ownedLocal!.canClaimCommand(commandId),
          editedCommand: (command: CodexCommandInput) =>
            editedCodexCommand(options.eventStore, options.conversationId, command),
          withQueueMutation: <T>(operation: () => T) =>
            options.ownedLocal!.withQueueMutation(operation),
          assertQueueCommandCurrent: (commandId: string) => {
            options.ownedLocal!.assertQueueCommandCurrent(commandId);
            // Recheck after intervening dispatch/native-policy callbacks, at the
            // final synchronous fence immediately before physical turn/start.
            if (firstCommandAuthority?.commandId === commandId)
              firstCommandAuthority.assertCurrent();
          },
          beforeThreadInitialization: (store: CodexConversationStore) =>
            options.ownedLocal!.persistCustody(store),
          beforeEnqueue: (input: Parameters<CodexConversation['enqueue']>[0]) => {
            options.adviserScope?.assertCommand(options.conversationId, input.id);
            options.assertWorkTurnAdmission?.();
            options.assertAgentContextAuthorization?.();
            options.ownedLocal!.assertBeforeEnqueue(input);
          },
          verifyBinding: async () => {
            await options.ownedLocal!.assertCurrent();
            return options.binding;
          },
          reconnectGuard: async () => {
            throw Error('Owned local Codex chat unavailable');
          },
        }
      : {}),
    ...(options.ownedOpenShell
      ? {
          enableToolFailureContinuation: !options.ordinaryTurnLifecycle && !options.adviserScope,
          admitToolFailureContinuation: (input: Parameters<CodexConversation['enqueue']>[0]) => {
            options.assertWorkTurnAdmission?.();
            options.assertAgentContextAuthorization?.();
            options.ownedOpenShell!.admitToolFailureContinuation(input);
            return true;
          },
          canClaimCommand: (commandId: string) =>
            options.ownedOpenShell!.canClaimCommand(commandId),
          beforeEnqueue: (input: Parameters<CodexConversation['enqueue']>[0]) => {
            options.adviserScope?.assertCommand(options.conversationId, input.id);
            options.assertWorkTurnAdmission?.();
            options.assertAgentContextAuthorization?.();
            options.ownedOpenShell!.assertBeforeEnqueue(input);
          },
          beforeThreadInitialization: (store: CodexConversationStore) => {
            persistArtifactRuntime();
            options.ownedOpenShell!.persistNativeCustody(store);
          },
        }
      : {}),
    agentContextSource: agentContext?.source,
    disableProjectDocuments: agentContext?.source === 'packs',
    beforeComplete:
      !connectedOpenShell && hooks?.hasMatching('Stop', { stop_hook_active: false })
        ? async (signal) => {
            await hooks.run('Stop', { stop_hook_active: false }, signal);
          }
        : undefined,
    ...(hostKnowledgeEnabled
      ? {
          prepareSystemPrompt: async (signal: AbortSignal, turn?: { commandId: string }) => {
            await options.ownedLocal?.assertCurrent();
            const selected = await observeHostKnowledgeSelection(
              { ...knowledgeIdentity, commandId: turn?.commandId },
              signal,
              () =>
                prepareHostKnowledge(
                  options.session,
                  agentContext?.source === 'packs',
                  signal,
                  () =>
                    sessionLearningGuidance(
                      options.eventStore.getSession(options.conversationId)?.learningPolicy ??
                        parseSessionLearningPolicy(),
                    ),
                ),
            );
            await options.ownedLocal?.assertCurrent();
            return selected?.context;
          },
          onApplicationContextAccepted: (
            commandId: string,
            threadId: string,
            turnId: string,
            context: string,
          ) => {
            options.eventStore.append(options.conversationId, 'published_knowledge_adopted', {
              runtime: 'local-mac',
              commandId,
              threadId,
              turnId,
              ...hostKnowledgeReceipt(options.session, context),
            });
          },
        }
      : {}),
    ...(runtimeManager
      ? {
          prepareSystemPrompt: async (signal: AbortSignal, turn?: { commandId: string }) =>
            admitRuntime(async () => {
              await options.ownedOpenShell?.assertCurrent();
              pendingKnowledge = undefined;
              pendingAdditionalContext = undefined;
              pendingAgentContextSha256 = undefined;
              if (agentContext?.sandbox) {
                const scope = await admissionPhase('agent_context', () =>
                  runtimeManager!.verifyAgentContextRuntime(
                    options.conversationId,
                    managedOpenShell!,
                    signal,
                  ),
                );
                if (
                  contextDigest({
                    ...scope,
                    effectiveRecipeHash: agentContext.sandbox.effectiveRecipeHash,
                  }) !== contextDigest(agentContext.sandbox)
                )
                  throw Error('Saved sandbox agent context runtime changed; start a new chat');
              }
              const [selected, capabilities] = await prepareKnowledgeAndCapabilities(
                () =>
                  runtimeManager!.adoptKnowledge(
                    options.conversationId,
                    managedOpenShell!,
                    signal,
                    agentContext?.source === 'packs'
                      ? { ...agentContext.context, scope: 'sandbox' as const }
                      : undefined,
                    turn?.commandId,
                  ),
                () => runtimeManager!.inspectTaskCapabilities(managedOpenShell!, signal),
              );
              await options.ownedOpenShell?.assertCurrent();
              pendingKnowledge = selected?.adoption;
              if (selected) options.onBootContext?.(selected.context);
              pendingAdditionalContext =
                (agentContext?.sandbox
                  ? `\n\n# Agent Library context (saved recipe)\n${agentContext.context.fullMarkdown}\n`
                  : '') +
                (selected
                  ? `\n\n# Published MGMT knowledge\nAccepted source: ${selected.sourceCommit}\nBundle: ${selected.payloadSha256}\n${knowledgeFreshnessNotice(selected.freshness)}Read shared project instructions from ${selected.knowledgeRoot}/AGENTS.md. Search and read accepted knowledge under ${selected.knowledgeRoot}/memory/. This published view supersedes older accepted knowledge in the task checkout${agentContext?.sandbox ? ' and saved recipe' : ''}. Keep edits and new observations in the writable task workspace; do not modify the published knowledge view. A local commit is not evidence of publication or adoption elsewhere.\n\n${agentContext?.source === 'packs' ? 'The agent profile boot context retains its separately recorded source revisions. This retrieval publication does not replace that pinned profile context.' : selected.context.fullMarkdown}`
                  : '') +
                taskRuntimeGuidance(capabilities) +
                meetingPrepGuidance +
                (options.adviserScope
                  ? ''
                  : sessionLearningGuidance(
                      options.eventStore.getSession(options.conversationId)?.learningPolicy ??
                        parseSessionLearningPolicy(),
                    ));
              if (agentContext?.sandbox)
                pendingAgentContextSha256 = createHash('sha256')
                  .update(pendingAdditionalContext)
                  .digest('hex');
              return pendingAdditionalContext;
            }),
          onApplicationContextAccepted: (commandId, threadId, turnId, context) => {
            const contextSha256 = createHash('sha256').update(context).digest('hex');
            if (agentContext?.sandbox) {
              if (pendingAgentContextSha256 !== contextSha256)
                throw Error('Agent context acknowledgement differs from prepared context');
              privateStorage.recordAgentContextAdoption(
                options.conversationId,
                options.binding,
                commandId,
                threadId,
                turnId,
                {
                  profileId: agentContext.profileId,
                  revision: agentContext.revision,
                  profileHash: agentContext.profileHash,
                  recipeHash: agentContext.recipeHash,
                  payloadHash: agentContext.payloadHash,
                  snapshotHash: contextDigest(agentContext),
                  sandbox: agentContext.sandbox,
                  contextSha256,
                },
              );
              options.onAgentContextAccepted?.(
                commandId,
                threadId,
                turnId,
                suppliedContextHash(context),
              );
            }
            if (!pendingKnowledge) return;
            privateStorage.recordKnowledgeAdoption(
              options.conversationId,
              options.binding,
              commandId,
              threadId,
              turnId,
              {
                ...pendingKnowledge,
                contextSha256: suppliedContextHash(context),
              },
            );
          },
          reconnectGuard: options.ownedOpenShell
            ? async <T>(work: () => Promise<T>): Promise<T> => {
                await options.ownedOpenShell!.assertCurrent();
                const result = await withSelectedConnections(work);
                await options.ownedOpenShell!.assertCurrent();
                return result;
              }
            : connectionService
              ? withSelectedConnections
              : undefined,
          beforeRuntimeAdmission: async (closeOwnedTransport: () => Promise<void>) => {
            if (options.ownedOpenShell)
              return admitRuntime(async () => {
                await options.ownedOpenShell!.assertCurrent();
                await prepareProviderEnvironment();
                return false;
              });
            if (!managedOpenShell?.sandboxId || !configuredRuntime) return false;
            return admitRuntime(async () => {
              const previousId = managedOpenShell!.sandboxId;
              const previousEnvironment = openShellClient?.requiredProviderEnvironment ?? [];
              const selected = await admissionPhase('retained_migration', () =>
                prepareRetainedRuntimeMigration({
                  conversationId: options.conversationId,
                  binding: options.binding,
                  store: privateStorage,
                  source: {
                    runtime: { ...managedOpenShell!, sandboxId: managedOpenShell!.sandboxId! },
                    route: selectedOpenShellAccountRoute(options),
                  },
                  config: configuredRuntime,
                  manager: runtimeManager!,
                  privateDirectory: codexPrivateDirectory(),
                  signal,
                  closeOwnedTransport,
                }),
              );
              if (selected.runtime.sandboxId !== managedOpenShell!.sandboxId)
                await verifyRetainedRepository(
                  selected.runtime,
                  runtimeManager!.forSandbox(selected.runtime.sandboxName),
                );
              Object.assign(managedOpenShell!, selected.runtime);
              if (openShellClient) Object.assign(openShellClient, selected.runtime);
              runtimeManager = runtimeManager!.forSandbox(selected.runtime.sandboxName);
              const migration = privateStorage.readRuntimeMigration(
                options.conversationId,
                options.binding,
              );
              if (migration?.phase === 'committed')
                registerMigratedOpenShellLifecycle(
                  options.conversationId,
                  options.binding,
                  migration,
                );
              await prepareProviderEnvironment();
              const environmentChanged = !isDeepStrictEqual(
                previousEnvironment,
                openShellClient?.requiredProviderEnvironment ?? [],
              );
              if (environmentChanged) await closeOwnedTransport();
              return selected.runtime.sandboxId !== previousId || environmentChanged;
            });
          },
          beforeReconnect: async () => {
            if (options.ownedOpenShell) {
              await admitRuntime(async () => {
                await options.ownedOpenShell!.assertCurrent();
                await prepareProviderEnvironment();
              });
              return;
            }
            await admitRuntime(async () => {
              const retained = options.repositoryWorkspace
                ? privateStorage.readArtifactRuntime(options.conversationId, options.binding)
                : undefined;
              if (options.repositoryWorkspace && !retained)
                throw new Error(
                  'Repository sandbox identity is unavailable; preserve the conversation',
                );
              let recovered = await runtimeManager!.ensure(
                options.conversationId,
                signal,
                retained
                  ? {
                      sandboxName: retained.runtime.sandboxName,
                      sandboxId: retained.runtime.sandboxId,
                    }
                  : undefined,
              );
              if (recovered.sandboxId && configuredRuntime) {
                const selected = await admissionPhase('retained_migration', () =>
                  prepareRetainedRuntimeMigration({
                    conversationId: options.conversationId,
                    binding: options.binding,
                    store: privateStorage,
                    source: {
                      runtime: { ...recovered, sandboxId: recovered.sandboxId! },
                      route: selectedOpenShellAccountRoute(options),
                    },
                    config: configuredRuntime,
                    manager: runtimeManager!,
                    privateDirectory: codexPrivateDirectory(),
                    signal,
                  }),
                );
                if (selected.runtime.sandboxId !== recovered.sandboxId)
                  await verifyRetainedRepository(
                    selected.runtime,
                    runtimeManager!.forSandbox(selected.runtime.sandboxName),
                  );
                recovered = selected.runtime;
                runtimeManager = runtimeManager!.forSandbox(selected.runtime.sandboxName);
                const migration = privateStorage.readRuntimeMigration(
                  options.conversationId,
                  options.binding,
                );
                if (migration?.phase === 'committed')
                  registerMigratedOpenShellLifecycle(
                    options.conversationId,
                    options.binding,
                    migration,
                  );
              }
              await restoreOpenShellLifecycleIfNeeded(
                options.conversationId,
                recovered,
                signal,
                options.binding,
                selectedOpenShellAccountRoute(options),
                true,
              );
              Object.assign(managedOpenShell!, recovered);
              if (openShellClient) Object.assign(openShellClient, recovered);
              persistArtifactRuntime();
              await prepareProviderEnvironment();
            });
            if (!options.ownedLocal && managedCapabilityConnection && options.binding?.accountId)
              await capabilityTools.service?.recoverPendingForConversation(
                options.binding.accountId,
                options.conversationId,
                signal,
                ...(ownedHost ? [assertHostCurrent] : []),
              );
          },
        }
      : {}),
    validateModel: (model, reasoningEffort) => {
      if (options.ownedLocal)
        return options.ownedLocal.assertModelSelection(model, reasoningEffort);
      if (options.ownedOpenShell)
        return options.ownedOpenShell.assertModelSelection(model, reasoningEffort);
      loadAccountProfiles().validateModel(options.binding, model, reasoningEffort);
    },
    tools: options.adviserScope ? [] : selectedToolDefinitions,
    ...(options.adviserScope
      ? {
          adviserScope: options.adviserScope,
          disableProjectDocuments: true,
          disableWebSearch: true,
        }
      : {}),
    ...(ownedHost && !options.adviserScope
      ? {
          onToolObservation: (observation: Record<string, unknown>) =>
            log.debug('Codex tool delivery', {
              runtime: options.ownedOpenShell ? 'openshell' : 'local',
              ...observation,
              conversationId: options.conversationId,
            }),
        }
      : {}),
    ...(!connectedOpenShell &&
    hasAgentToolSelection(options.session) &&
    !agentToolAllowed(options.session, REQUEST_WEB_ACCESS)
      ? { disableWebSearch: true }
      : {}),
    displayToolCall: (name, input) =>
      integrationDiscovery?.handles(name)
        ? integrationDiscovery.displayCall(name, input)
        : { name: mcp.displayName(name), input },
    createClient: (callbacks) => {
      try {
        if (options.ownedLocal) return options.ownedLocal.attach(callbacks);
        options.ownedOpenShell?.assertCurrentSync();
        const client = connectedOpenShell
          ? CodexAppServerClient.launchOpenShell(openShellClient!, process.env, callbacks)
          : CodexAppServerClient.launch(options.profile.credentialRef!, process.env, callbacks);
        integrationTransportNeedsRefresh = false;
        return client;
      } catch (cause) {
        throw new CodexStartupError('runtime_connection', cause);
      }
    },
    ...(openShell
      ? {
          runtimeCwd: openShell.workdir,
          modelProvider: 'openshell',
          runtimeConfig: managedOpenShell
            ? openShellCodexRuntimeConfig(configuredRuntime!, options.mcpServers)
            : { web_search: 'disabled' },
          turnSandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
          verifyBinding: async () => {
            await options.ownedOpenShell?.assertCurrent();
            return options.binding;
          },
        }
      : {}),
    emit: (event) => events.push(event),
    ...(assertRecoveryCurrent
      ? {
          assertRecoveryCurrent,
        }
      : {}),
    ...(options.ownedLocal && assertRecoveryCurrent
      ? {
          observeRetainedHostResult: retainedApplicationEffectObserver(
            options.eventStore,
            options.conversationId,
            options.binding!,
            assertRecoveryCurrent,
          ),
        }
      : {}),
    assertSteeringCurrent: () => {
      if (!ownedHost || !options.assertAgentContextAuthorization)
        throw Error('Steering owner unavailable');
      options.ownedLocal?.assertCurrentSync();
      options.ownedOpenShell?.assertCurrentSync();
      options.assertAgentContextAuthorization();
    },
    onCommandQueued: (messageId, behindTurn) => {
      try {
        options.eventStore.append(options.conversationId, 'ordinary_command_state', {
          messageId,
          commandState: 'queued',
          ...(behindTurn ? { behindTurn: true } : {}),
        });
      } catch {
        log.warn('Command display state could not be saved', {
          conversationId: options.conversationId,
        });
      }
    },
    prepareSteeringText: (input) =>
      assembleReplyText(
        input.text,
        input.replyToMessageId
          ? captureMessageReply(
              options.eventStore,
              options.conversationId,
              input.requestId,
              input.replyToMessageId,
            )
          : undefined,
      ),
    onSteeringUpdate: (input, status) => {
      // Peer steering already has its own attributed durable row in both chats.
      if (options.eventStore.agentCommunication.forCommand(input.requestId)) return;
      const inReplyTo =
        status === 'steering' && input.replyToMessageId
          ? captureMessageReply(
              options.eventStore,
              options.conversationId,
              input.requestId,
              input.replyToMessageId,
            )
          : undefined;
      if (status === 'steering')
        options.eventStore.append(options.conversationId, 'user_message', {
          v: 2,
          type: 'user_message',
          ts: Date.now(),
          messageId: input.requestId,
          text: input.text,
          steersMessageId: input.targetCommandId,
          ...(input.images?.length
            ? {
                images: input.images.map((image) => `data:${image.mediaType};base64,${image.data}`),
              }
            : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
          commandState: 'steering',
        });
      options.eventStore.append(options.conversationId, 'ordinary_command_state', {
        messageId: input.requestId,
        commandState: status === 'accepted' ? 'steered' : status === 'rejected' ? 'failed' : status,
      });
    },
    onProviderDispatch: (messageId) => {
      if (firstCommandAuthority?.commandId === messageId) firstCommandAuthority.assertCurrent();
      options.adviserScope?.assertCommand(options.conversationId, messageId);
      options.assertWorkTurnAdmission?.();
      if (ownedHost) options.assertAgentContextAuthorization?.();
      options.ownedLocal?.assertBeforeDispatch(messageId);
      options.ownedOpenShell?.assertBeforeDispatch(messageId);
      ordinaryTurnLifecycle(messageId)?.beforeDispatch(messageId);
      beginTrackedProviderAttempt(options.session, messageId);
      // Ordinary owned turns do not use closeout's provider-attempt ledger.
      // Persist this boundary only after every admission fence succeeds, before
      // native turn/start. Queued commands alone cannot mark a worker started.
      if (options.conversationId)
        options.eventStore.append(options.conversationId, 'ordinary_provider_dispatch_started', {
          messageId,
        });
    },
    onProviderAccepted: (messageId, threadId, turnId) => {
      // Once this first turn is acknowledged, subsequent worker commands and
      // tool continuations depend on the worker's own retained authority.
      if (firstCommandAuthority?.commandId === messageId) firstCommandAuthority = undefined;
      if (options.ownedLocal) {
        recordAgentMessageAcceptance(
          options.eventStore,
          privateStorage,
          options.conversationId,
          options.binding,
          options.session.ordinaryRuntimeOwner?.authSessionId,
          messageId,
          threadId,
          turnId,
        );
      }
      // Thread instructions already contain the retained snapshot. The exact
      // turn/start acknowledgement associates it without duplicating developer context.
      if (agentContext && !agentContext.sandbox)
        options.onAgentContextAccepted?.(
          messageId,
          threadId,
          turnId,
          suppliedContextHash(pendingAdditionalContext),
        );
      ordinaryTurnLifecycle(messageId)?.accepted(messageId, threadId, turnId);
      if (options.ownedLocal || options.ownedOpenShell) {
        try {
          acceptedReplyExecution = captureOrdinaryReplyExecution(
            options.eventStore,
            options.conversationId,
            {
              commandId: messageId,
              providerThreadId: threadId,
              providerTurnId: turnId,
            },
          );
        } catch {
          throw new CodexTransportError('connection', { reason: 'reply_provenance_failed' });
        }
      }
    },
    ...(options.ownedLocal || options.ownedOpenShell
      ? {
          onProviderMessageSource: (source: unknown) => {
            try {
              if (!acceptedReplyExecution) throw Error('Accepted reply execution is unavailable');
              recordOrdinaryReplySource(
                options.eventStore,
                options.conversationId,
                source,
                acceptedReplyExecution,
              );
            } catch {
              throw new CodexTransportError('connection', { reason: 'reply_provenance_failed' });
            }
          },
        }
      : {}),
    onProviderTerminal: (messageId, turnId, status) => {
      try {
        if (options.eventStore.getSendCommand(messageId)?.sessionId === options.conversationId)
          options.eventStore.recordOrdinaryProviderTurnTerminal(
            options.conversationId,
            messageId,
            status,
          );
      } catch (cause) {
        log.warn('Exact ordinary provider terminal outcome could not be retained', {
          err: cause,
          code: 'ordinary_provider_terminal_retention_failed',
          stage: 'provider_terminal',
          conversationId: options.conversationId,
          commandId: messageId,
        });
      }
      ordinaryTurnLifecycle(messageId)?.terminal(messageId, turnId, status);
    },
    onProviderTerminalConflict: (messageId, _threadId, turnId) =>
      ordinaryTurnLifecycle(messageId)?.terminalConflict?.(messageId, turnId),
    onProviderComplete: (messageId, status) => {
      finishTrackedProviderAttempt(options.session, messageId, status);
      try {
        options.eventStore.append(options.conversationId, 'ordinary_command_completed', {
          messageId,
          status,
        });
      } catch {
        log.warn('Command display state could not be saved', {
          conversationId: options.conversationId,
        });
      }
    },
    loadConversationHistory: () => codexRolloverHistory(options.eventStore, options.conversationId),
    loadSourceSnapshots: () => codexRolloverSources(options.eventStore, options.conversationId),
    onClosed: () => {
      if (runtimeManager) markOpenShellLifecycleIdle(options.conversationId);
      finish();
    },
    requestUserInput: async (params, signal, context) => {
      if (options.adviserScope) throw Error('Adviser interactive tools unavailable');
      await assertHostCurrent();
      const owner = options.registry.findBySessionId(options.conversationId);
      if (!owner) throw new Error('Codex session unavailable');
      const result = await requestCodexUserInput(
        params,
        signal,
        owner.clientId,
        options.registry,
        context?.observeFailure,
      );
      await assertHostCurrent();
      return result;
    },
    ...(openShell && runtimeManager && managedOpenShell && grantableProviders.length
      ? {
          refreshTransportBeforeTurn: () => integrationTransportNeedsRefresh,
          shouldContinueAfterToolResult: (_name, _input, result: IntegrationAccessResult) =>
            result.environmentChange?.kind === 'provider-attachment' &&
            !result.isError &&
            integrationTransportNeedsRefresh,
          ...(options.ordinaryTurnLifecycle
            ? {
                environmentContinuationOwner: 'external' as const,
                onEnvironmentPending: (commandId: string, providerTurnId: string) => {
                  if (!options.ordinaryTurnLifecycle?.environmentPending)
                    throw new Error(
                      'The owning controller does not support unfinished environment receipts',
                    );
                  options.ordinaryTurnLifecycle.environmentPending(commandId, providerTurnId);
                },
              }
            : {}),
          prepareTurn: async ({ providerPrompt, userIntent, turnId }, signal: AbortSignal) => {
            integrationTurn = { id: turnId, denied: new Set(), pending: new Map() };
            // Older persisted commands did not retain separate raw intent. Do
            // not infer approval from their assembled provider prompt.
            const rawUserIntent = userIntent ?? '';
            for (const provider of requestedIntegrationProviders(
              rawUserIntent,
              grantableProviders,
            )) {
              const access = await runtimeManager!.hasServiceProviderAccess(
                options.conversationId,
                managedOpenShell,
                provider,
                signal,
              );
              if (access.state === 'available') continue;
              if (access.state === 'indeterminate') throw access.error;
              const providerLabel = INTEGRATION_PROVIDER_LABELS[provider] ?? provider;
              const result = await requestIntegrationAccess(provider, signal, true);
              if (result.isError)
                return `${providerPrompt}\n\n[Mitzo did not enable ${providerLabel} for this turn. Do not run its CLI or claim a gateway outage; explain that this chat does not have access.]`;
            }
          },
        }
      : {}),
    executeTool: async (name, input, signal, callContext) => {
      if (name === 'GoogleWorkspaceRead' && googleWorkspaceTools) {
        callContext.assertCurrentSync?.();
        assertAgentToolSelected(options.session, name);
        let consentCurrent = () => {};
        const result = await googleWorkspaceTools.execute(input, signal, (current) => {
          consentCurrent = current;
          callContext.registerResponseFence?.(current);
        });
        callContext.assertCurrentSync?.();
        if (result.isError) return result;
        return {
          ...result,
          content: projectToolOutput(result.content, (full) => {
            const retained = privateStorage.retainToolOutput(
              options.conversationId,
              options.binding,
              name,
              full,
              googleReadOutputScope,
            );
            googleRetainedConsent.set(retained, consentCurrent);
            while (googleRetainedConsent.size > 8)
              googleRetainedConsent.delete(googleRetainedConsent.keys().next().value!);
            return retained;
          }),
        };
      }
      if (options.adviserScope) throw new CodexToolFailure('permission_denied');
      if (ownedHost && localEfficiencyDefinitions.some((tool) => tool.name === name)) {
        signal.throwIfAborted();
        callContext.assertCurrentSync?.();
        assertHostCurrentSync();
        if (name === 'SearchSkills') {
          const assertSkillReadCurrent = () => {
            callContext.assertCurrentSync?.();
            const owner = options.registry.findBySessionId(options.conversationId);
            if (!owner || owner.session !== options.session)
              throw new CodexToolFailure('stale_owner');
            if (
              !agentToolAllowed(options.session, 'Read') ||
              checkSkillPolicy(options.registry, owner.clientId, 'Read') === 'deny'
            )
              throw new CodexToolFailure('permission_denied');
          };
          assertSkillReadCurrent();
          const request = SearchSkillsInput.safeParse(input);
          if (!request.success)
            return toolInputError('SearchSkills input', SearchSkillsInput, request.error);
          await assertHostCurrent();
          assertSkillReadCurrent();
          const result = await runtime.searchSkills(request.data, signal, assertSkillReadCurrent);
          await assertHostCurrent();
          assertSkillReadCurrent();
          return { content: JSON.stringify(result), isError: false };
        }
        const request = ReadToolOutputInput.safeParse(input);
        if (!request.success)
          return toolInputError('ReadToolOutput input', ReadToolOutputInput, request.error);
        await assertHostCurrent();
        const output = privateStorage.readToolOutput(
          options.conversationId,
          options.binding,
          request.data.outputId,
        );
        if (!output)
          return {
            content: JSON.stringify({
              error: 'output_unavailable',
              action:
                'The output expired or is unavailable in this conversation. Inspect current state with a narrow read; do not repeat an effect.',
            }),
            isError: true,
          };
        const assertRetainedToolAuthorized = () => {
          signal.throwIfAborted();
          assertAgentToolSelected(options.session, output.toolName);
          const owner = options.registry.findBySessionId(options.conversationId);
          if (!owner || owner.session !== options.session)
            throw new CodexToolFailure('stale_owner');
          if (
            checkSkillPolicy(options.registry, owner.clientId, mcp.displayName(output.toolName)) ===
            'deny'
          )
            throw new CodexToolFailure('permission_denied');
        };
        const assertRetainedToolCurrent = () => {
          callContext.assertCurrentSync?.();
          assertRetainedToolAuthorized();
        };
        assertRetainedToolCurrent();
        callContext.registerResponseFence?.(assertRetainedToolAuthorized);
        if (options.ownedOpenShell) {
          const original = openShellRetainedReads.get(request.data.outputId);
          if (
            !original ||
            original.toolName !== output.toolName ||
            output.sourceScope !== openShellReadScope()
          )
            throw new CodexToolFailure('stale_owner');
          const current = () => {
            assertOpenShellReadCurrent(output.toolName, original.clientId, callContext, signal);
            if (output.sourceScope !== openShellReadScope())
              throw new CodexToolFailure('stale_owner');
          };
          current();
          const permission = await buildPermissionHandler(original.clientId, options.registry, {
            onDemandCreate: options.onDemandCreate,
          })(output.toolName, structuredClone(original.input), {
            signal,
            toolUseID: randomUUID(),
            forcePrompt: false,
            allowSessionGrant: true,
            title: 'Read retained Telos output',
          });
          await assertHostCurrent();
          current();
          throwIfApprovalExpired(permission);
          if (
            permission.behavior !== 'allow' ||
            !isDeepStrictEqual(permission.updatedInput, original.input)
          )
            throw new CodexToolFailure('permission_denied');
          const result = readToolOutputPage(output.content, request.data);
          current();
          return { content: JSON.stringify(result), isError: false };
        }
        if (output.toolName === 'GoogleWorkspaceRead') {
          if (!googleWorkspaceTools || output.sourceScope !== googleReadOutputScope)
            throw new CodexToolFailure('stale_owner');
          await googleWorkspaceTools.assertCurrent();
          const consent = googleRetainedConsent.get(request.data.outputId);
          if (!consent) throw new CodexToolFailure('stale_owner');
          consent();
          callContext.registerResponseFence?.(consent);
        } else if (output.toolName === 'GitHubRead') {
          assertHostCurrentSync();
          const original = githubRetainedReads.get(request.data.outputId);
          if (
            !original ||
            output.sourceScope !== githubReadOutputScope ||
            githubReadApproval(
              original.input.endpoint,
              options.session,
              nativeHostRuntimeId,
              original.input.access,
            ).sessionGrantKey !== original.scopeKey
          )
            return {
              content: JSON.stringify({
                error: 'output_unavailable',
                action:
                  'The original GitHub read scope is unavailable. Use a fresh narrow read if needed.',
              }),
              isError: true,
            };
          const owner = options.registry.findBySessionId(options.conversationId);
          if (owner?.session !== options.session) throw new CodexToolFailure('stale_owner');
          const assertCurrent = await authorizeGitHubRead(original.input, {
            clientId: owner.clientId,
            registry: options.registry,
            session: options.session,
            runtimeId: nativeHostRuntimeId,
            signal,
            toolUseID: randomUUID(),
            decide: buildPermissionHandler(owner.clientId, options.registry),
            forcePrompt: original.forcePrompt,
            assertCurrentAsync: assertHostCurrent,
            assertCurrentSync: () => {
              assertHostCurrentSync();
              assertAgentToolSelected(options.session, 'GitHubRead');
            },
          });
          callContext.registerResponseFence?.(assertCurrent);
          const result = readToolOutputPage(output.content, request.data);
          callContext.assertCurrentSync?.();
          assertCurrent();
          return { content: JSON.stringify(result), isError: false };
        } else {
          if (!mcp.assertToolCurrent) throw new CodexToolFailure('stale_owner');
          await mcp.ensureToolCurrent?.(output.toolName, signal);
          assertRetainedToolCurrent();
          mcp.assertToolCurrent(output.toolName);
          if (!mcp.outputScope || mcp.outputScope(output.toolName) !== output.sourceScope)
            throw new CodexToolFailure('stale_owner');
        }
        const result = readToolOutputPage(output.content, request.data);
        assertRetainedToolCurrent();
        return { content: JSON.stringify(result), isError: false };
      }
      if (integrationDiscovery?.handles(name)) {
        callContext.assertCurrentSync?.();
        const result = await integrationDiscovery.execute(name, input, signal);
        callContext.assertCurrentSync?.();
        return result;
      }
      assertAgentToolSelected(options.session, name);
      // Refuse an unqualified helper before any owner await, approval or effect.
      if (ownedToolNames && !ownedToolNames.has(name))
        throw Error('Tool unavailable for owned local Codex chat');
      const captureNativeContext = (executionSignal: AbortSignal = signal) => {
        if (!options.ownedLocal || !options.assertAgentContextAuthorization)
          throw Error('Original native Telos host unavailable');
        const workspace = options.ordinaryWorkspace
          ? {
              kind: 'ordinary' as const,
              id: options.ordinaryWorkspace.id,
              directory: options.ordinaryWorkspace.directory,
            }
          : options.repositoryWorkspace?.directory
            ? {
                kind: 'repository' as const,
                id: options.repositoryWorkspace.id,
                directory: options.repositoryWorkspace.directory,
              }
            : undefined;
        if (!workspace) throw Error('Original admitted workspace unavailable');
        // Capture original callback authority before interpreting any tool intent.
        return captureNativeHostToolContext({
          events: options.eventStore,
          native: store(),
          registry: options.registry,
          session: options.session,
          conversationId: options.conversationId,
          binding: options.binding,
          runtime,
          runtimeId: nativeHostRuntimeId,
          currentRuntime: () => getCodexRuntime(options.session),
          admission: options.ownedLocal,
          assertAgentContextAuthorization: options.assertAgentContextAuthorization,
          profile: options.agentProfile,
          agentContext,
          workspace,
          toolName: name,
          input,
          call: callContext,
          signal: executionSignal,
        });
      };
      const captureSignedContext = () => {
        if (!mainPublicationRuntime) throw Error('Original native Telos host unavailable');
        const context = captureNativeContext();
        try {
          return mainPublicationRuntime.bindNativeContext(context);
        } catch (error) {
          context.dispose();
          throw error;
        }
      };
      if (name === localRepositoryPreparationDefinition.name) {
        // Definitions are only eligibility. Recheck selected native scope before
        // manager lookup/capture; original signed context and approval own effects.
        if (
          !options.ownedLocal ||
          !nativeExecution ||
          !localRepositoryPreparationDefinitions.length ||
          process.platform !== 'darwin' ||
          !options.assertAgentContextAuthorization ||
          !['Bash', 'Read', 'Write', 'Edit'].every((tool) =>
            agentToolAllowed(options.session, tool),
          )
        )
          throw Error('Tool unavailable for owned local Codex chat');
        assertHostCurrentSync();
        const currentPolicy = selectedNativePolicy();
        assertNativeExecutionCurrent(nativeExecution, currentPolicy);
        if (![...currentPolicy.readableRoots, ...currentPolicy.workspaceRoots].includes('/'))
          throw Error('Original native repository preparation scope unavailable');
        return executeNativeLocalRepositoryPreparation(
          Object.freeze({
            capture: (executionSignal: AbortSignal) => captureNativeContext(executionSignal),
            events: options.eventStore,
            registry: options.registry,
            workspaces: getRepositoryWorkspaces(true),
            authorizeRemote: (context, request) =>
              authorizeNativeLocalRepositoryRemote(context, request, options.registry),
          }),
          input,
          signal,
        );
      }
      if (localRepositoryReadDefinitions.some((tool) => tool.name === name)) {
        const context = captureNativeContext();
        try {
          const readOwner = captureNativeHostReadOwner(context);
          const scope = readOwner?.scope;
          if (
            !readOwner ||
            !scope ||
            readOwner.context !== context ||
            readOwner.signal !== context.signal ||
            scope !== context.nativeBaseReadScope
          )
            throw Error('Original native read policy unavailable');
          const tools = sessionLocalRepositoryTools(
            Object.freeze({
              capture: () => context,
              captureReader: captureNativeLocalRepositoryReader,
              readPolicy: async () => ({
                limits: { timeoutMs: name === 'InspectLocalRepository' ? 60000 : 30000 },
                accessScope: {
                  kind: 'roots' as const,
                  roots: nativeRepositoryReadRootUnion([
                    ...scope.readableRoots,
                    ...scope.workspaceRoots,
                  ]),
                  deniedRoots: scope.deniedRoots,
                },
                // Configured host locations are bounded search hints only.
                // An explicit source override remains under the actual base policy.
                ...configuredLocalRepositoryDiscovery(context.workspace.directory),
                orientationHints: [context.workspace.directory],
                assertCurrentSync: () => {
                  if (
                    readOwner.context !== context ||
                    readOwner.scope !== context.nativeBaseReadScope ||
                    readOwner.signal !== context.signal
                  )
                    throw Error('Original native read projection required');
                },
              }),
            }),
          );
          const result = await tools.execute(name, input, signal);
          if (!result) throw Error('Local repository read tool unavailable');
          return result;
        } finally {
          context.dispose();
        }
      }
      if (localHistoryDefinitions.some((tool) => tool.name === name)) {
        let context: ReturnType<typeof captureNativeContext>;
        try {
          context = captureNativeContext();
        } catch (error) {
          // No history adapter has run at this boundary. A refused original
          // policy is not an unknown external effect requiring reconciliation.
          if (!(error instanceof NativeExecutionPolicyChangedError)) throw error;
          const failure = new CodexToolFailure('stale_owner', {
            stage: 'tool_execution',
            reason: 'custody_changed',
            effectStatus: 'not_started',
          });
          failure.cause = error;
          throw failure;
        }
        try {
          const tools = sessionHistoryTools({
            store: options.eventStore,
            capture: (call, toolName) =>
              captureSessionHistoryAuthorization({
                context,
                events: options.eventStore,
                call,
                toolName,
              }),
            // These durable user/text fields are the product's public transcript
            // projection; the adapter excludes reasoning/tool/config payloads.
            projectPublicText: (text) => text,
          });
          const result = await tools.execute(name, input, context.signal, callContext);
          if (!result) throw Error('History tool unavailable');
          return result;
        } finally {
          context.dispose();
        }
      }
      if (name === githubMainPublicationTool.name) {
        if (
          !options.ownedLocal ||
          !options.assertAgentContextAuthorization ||
          !mainPublicationRuntime ||
          mainPublicationTools.length !== 1
        )
          throw Error('Configured native Telos publication unavailable');
        const context = captureSignedContext();
        try {
          await context.assertCurrent();
          const result = await mainPublicationRuntime.request(context, input);
          return { content: JSON.stringify(result), isError: result.state !== 'accepted' };
        } finally {
          context.dispose();
        }
      }
      if (connectedOpenShell && isTelosWorkerTaskTool(name)) {
        const registration = telosWorkerTaskRegistration(name);
        if (!registration || !workerTaskContext || !options.assertAgentContextAuthorization)
          return { content: 'Exact mapped Telos worker task scope required', isError: true };
        const parsed = registration.schema.safeParse(input);
        if (!parsed.success)
          return toolInputError('Delegated task input', registration.schema, parsed.error);
        const owner = options.registry.findBySessionId(options.conversationId);
        if (!owner || owner.session !== options.session)
          return { content: 'Exact current Telos worker owner unavailable', isError: true };
        const assertWorkerScope = () => {
          signal.throwIfAborted();
          options.assertAgentContextAuthorization!();
          const current = options.registry.findBySessionId(options.conversationId);
          if (
            current?.clientId !== owner.clientId ||
            current.session !== owner.session ||
            !isDeepStrictEqual(options.session.taskContext, workerTaskContext) ||
            !isDeepStrictEqual(
              resolveTelosWorkRoleContext(
                options.eventStore,
                options.conversationId,
                options.binding,
              ),
              selectedTelosRole,
            )
          )
            throw new Error('Telos worker task scope or context changed');
        };
        assertWorkerScope();
        await assertHostCurrent();
        assertWorkerScope();
        const permission = await buildPermissionHandler(owner.clientId, options.registry, {
          onDemandCreate: options.onDemandCreate,
        })(name, parsed.data, { signal, toolUseID: randomUUID(), allowSessionGrant: true });
        assertWorkerScope();
        if (permission.behavior !== 'allow')
          return { content: permissionRefusalContent(permission), isError: true };
        if (!isDeepStrictEqual(permission.updatedInput, parsed.data))
          return { content: 'Delegated task input changed during approval', isError: true };
        await assertHostCurrent();
        assertWorkerScope();
        const result = await executeTelosWorkerTaskTool(
          localHttpBaseUrl(Number.parseInt(process.env.PORT || '3100', 10), localServerUsesTls()),
          owner.clientId,
          options.conversationId,
          workerTaskContext.currentTaskId,
          INTERNAL_TOKEN,
          name,
          parsed.data,
          signal,
        );
        assertWorkerScope();
        return result;
      }
      await assertHostCurrent();
      if (name === TELOS_WORK_CONTROL_TOOL) {
        if (!controlWorkTools.length)
          return { content: 'Current retained lead or worker role required', isError: true };
        const parsed = TelosWorkControlToolInputSchema.safeParse(input);
        if (!parsed.success)
          return toolInputError(
            'Scoped work control',
            TelosWorkControlToolInputSchema,
            parsed.error,
          );
        const owner = options.registry.findBySessionId(options.conversationId);
        if (!owner || owner.session !== options.session)
          return { content: 'Exact current work conversation unavailable', isError: true };
        const assertControlOwner = () => {
          signal.throwIfAborted();
          const current = options.registry.findBySessionId(options.conversationId);
          if (
            current?.clientId !== owner.clientId ||
            current.session !== owner.session ||
            !isDeepStrictEqual(
              resolveTelosWorkRoleContext(
                options.eventStore,
                options.conversationId,
                options.binding,
              ),
              selectedTelosRole,
            )
          )
            throw Error('Work control owner changed during approval');
        };
        assertControlOwner();
        const permission = await buildPermissionHandler(owner.clientId, options.registry, {
          onDemandCreate: options.onDemandCreate,
        })(name, parsed.data, { signal, toolUseID: randomUUID(), allowSessionGrant: false });
        assertControlOwner();
        if (permission.behavior !== 'allow')
          return { content: permissionRefusalContent(permission), isError: true };
        if (!isDeepStrictEqual(permission.updatedInput, parsed.data))
          return { content: 'Scoped control input changed during approval', isError: true };
        await assertHostCurrent();
        assertControlOwner();
        return executeTelosWorkControlTool(
          localHttpBaseUrl(Number.parseInt(process.env.PORT || '3100', 10), localServerUsesTls()),
          owner.clientId,
          options.conversationId,
          INTERNAL_TOKEN,
          parsed.data,
          signal,
        );
      }
      if (name === TELOS_START_SLICE_TOOL) {
        if (!leadWorkTools.length)
          return {
            content: 'Telos delegation requires this conversation’s retained lead role',
            isError: true,
          };
        const parsed = TelosStartSliceInputSchema.safeParse(input);
        if (!parsed.success)
          return toolInputError('Telos delegation input', TelosStartSliceInputSchema, parsed.error);
        const owner = options.registry.findBySessionId(options.conversationId);
        if (!owner || owner.session !== options.session)
          return { content: 'Exact current Telos lead owner unavailable', isError: true };
        const assertLead = () => {
          signal.throwIfAborted();
          const current = options.registry.findBySessionId(options.conversationId);
          if (
            current?.clientId !== owner.clientId ||
            current.session !== owner.session ||
            resolveTelosWorkRoleContext(options.eventStore, options.conversationId, options.binding)
              ?.role !== 'lead'
          )
            throw new Error('Telos lead owner changed during delegation');
        };
        assertLead();
        const permission = await buildPermissionHandler(owner.clientId, options.registry, {
          onDemandCreate: options.onDemandCreate,
        })(name, parsed.data, {
          signal,
          toolUseID: randomUUID(),
          allowSessionGrant: !parsed.data.execute,
        });
        assertLead();
        if (permission.behavior !== 'allow')
          return { content: permissionRefusalContent(permission), isError: true };
        if (!isDeepStrictEqual(permission.updatedInput, parsed.data))
          return {
            content: 'Telos delegation input changed during approval; retry the exact request',
            isError: true,
          };
        await assertHostCurrent();
        assertLead();
        return executeTelosWorkTool(
          localHttpBaseUrl(Number.parseInt(process.env.PORT || '3100', 10), localServerUsesTls()),
          owner.clientId,
          options.conversationId,
          INTERNAL_TOKEN,
          name,
          parsed.data,
          signal,
        );
      }
      const apiResult = await apiTools?.execute(name, input, signal);
      if (apiResult) return apiResult;
      if (name === AGENT_COMMUNICATION_TOOL) {
        if (!communicationTools)
          return retainCallbackOutcome(
            {
              content: 'Agent communication requires an enrolled ordinary Local Codex owner.',
              isError: true,
            },
            'settled',
          );
        return executeAgentCommunicationTool(
          () => communicationTools.execute(input, signal, callContext),
          {
            conversationId: options.conversationId,
            requestId: input.requestId,
            recipientConversationId: input.recipientConversationId,
          },
        );
      }
      if (name === 'SessionAccounts') {
        // Read-only listing for StartSession; same owned Local Mac boundary.
        if (!launchTools)
          return {
            content: 'Session creation requires an ordinary Local Mac Codex session.',
            isError: true,
          };
        const request = SessionAccountsInputSchema.safeParse(input ?? {});
        if (!request.success)
          return toolInputError('SessionAccounts input', SessionAccountsInputSchema, request.error);
        const listed = await sessionAccountsResult();
        // Same authority recheck as the Claude SDK route before returning a read.
        await assertHostCurrent();
        return { content: JSON.stringify(listed), isError: false };
      }
      if (name === 'StartSession' || name === 'TelosCreateSession') {
        if (!launchTools)
          return {
            content: 'Session creation requires an ordinary Local Mac Codex session.',
            isError: true,
          };
        try {
          return {
            content: JSON.stringify(await launchTools.execute(input, signal, callContext, name)),
            isError: false,
          };
        } catch (error) {
          if (
            name === 'TelosCreateSession' &&
            error instanceof TelosSessionProposalRefusal &&
            !signal.aborted
          )
            return retainCallbackOutcome(
              {
                content: JSON.stringify(
                  reportTelosSessionRefusal(error, {
                    requestId: String((input as { requestId?: unknown }).requestId),
                    sourceSessionId: options.conversationId,
                  }),
                ),
                isError: true,
              },
              'settled',
            );
          if (name === 'TelosCreateSession' && !(error instanceof SessionLaunchError)) {
            const parsed = TelosCreateSessionInputSchema.safeParse(input);
            const requestId = parsed.success
              ? parsed.data.requestId
              : (callContext.callId ?? randomUUID());
            retainTelosSessionProposalFailure(requestId, 'proposal', error);
            const diagnostic = {
              code: 'telos_session_proposal_failed',
              stage: 'proposal',
              requestId,
              sourceSessionId: options.conversationId,
            };
            try {
              log.error('Telos session proposal unavailable', diagnostic);
            } catch (diagnosticCause) {
              retainTelosDiagnosticFailure(error, diagnosticCause, {
                stage: 'proposal',
                operation: name,
                sessionId: options.conversationId,
              });
            }
            return {
              content: JSON.stringify({
                ...diagnostic,
                effectStatus: 'unknown',
                message:
                  'The work-bound proposal is unconfirmed. Inspect the original request before retrying the same requestId and arguments; no assignment or model command is confirmed.',
              }),
              isError: true,
            };
          }
          return {
            content:
              error instanceof SessionLaunchError
                ? error.message
                : 'The session proposal could not be saved under the current session authority. Reuse the same request ID and arguments after checking the original request. No new session is confirmed.',
            isError: true,
          };
        }
      }
      const taskResult = await localTaskTools?.execute(name, input, signal, callContext);
      const promptResult = await localPromptTools?.execute(name, input, signal, callContext);
      if (promptResult) return promptResult;
      if (taskResult) return taskResult;
      const profileResult = await localProfileTools?.execute(name, input, signal, callContext);
      if (profileResult) return profileResult;
      const keychainResult = options.ownedLocal
        ? localServiceTools?.handles(name)
          ? await localServiceTools.execute(name, input, signal, callContext)
          : undefined
        : await connectionTools.execute(name, input, signal, callContext);
      if (keychainResult) return keychainResult;
      if (name === REQUEST_GITHUB_PUBLISH) return githubPublishing(input, signal, callContext);
      const capability = capabilityTools.bindings.get(name);
      if (capability && capabilityTools.service) {
        const originalCallCurrent = callContext.assertCurrentSync;
        if (!originalCallCurrent) throw Error('Original native capability call required');
        const assertCallCurrent = () => {
          signal.throwIfAborted();
          originalCallCurrent();
        };
        const assertCapabilityCurrent = Object.assign(
          async () => {
            assertCallCurrent();
            // The ordinary publisher captures its physical owner centrally.
            if (ownedHost && capability.capabilityId !== 'github.publish-pr')
              await assertHostCurrent();
            assertCallCurrent();
          },
          { assertCurrentSync: assertCallCurrent },
        );
        const operation = await capabilityTools.service.invoke(
          {
            ...capability,
            accountId: options.binding.accountId,
            conversationId: options.conversationId,
            turnId: callContext.turnId,
            // Provider call IDs are verified by CodexConversation before this
            // callback. Hash them so a model cannot control idempotency.
            idempotencyKey: capabilityIdempotencyKey(
              options.conversationId,
              capability,
              callContext,
              input,
            ),
            input,
          },
          signal,
          capabilityApprovalForConversation(options.registry, options.conversationId),
          assertCapabilityCurrent,
        );
        const retainedResult = operation.result;
        const failure = ToolFailureSchema.safeParse(
          retainedResult && typeof retainedResult === 'object' && !Array.isArray(retainedResult)
            ? retainedResult.failure
            : undefined,
        );
        // Provider output may itself contain a schema-shaped "failure".
        // Only the host's pre-dispatch journal states establish expiry.
        const expectedExpiry =
          operation.status === 'cancelled' && operation.failureCode === 'APPROVAL_EXPIRED'
            ? toolFailure('approval_expired', 'approval', 'not_started')
            : operation.status === 'failed' &&
                operation.failureCode === 'APPROVAL_EXPIRY_CLEANUP_FAILED'
              ? toolFailure('approval_expired', 'cleanup', 'unknown')
              : undefined;
        const expired =
          expectedExpiry && failure.success && isDeepStrictEqual(failure.data, expectedExpiry);
        return {
          content: JSON.stringify({
            operationId: operation.id,
            status: operation.status,
            result: operation.result,
            ...(expired
              ? { failure: expectedExpiry, message: toolFailureAction(expectedExpiry) }
              : {}),
          }),
          isError: operation.status !== 'succeeded',
        };
      }
      if (isTelosBacklogTool(name) && (options.ownedLocal || connectedOpenShell)) {
        if (
          !mainPublicationRuntime?.supportsHost(options.registry, options.eventStore) ||
          !agentToolAllowed(options.session, name)
        )
          throw Error('Telos backlog tools unavailable');
        const owner = options.registry.findBySessionId(options.conversationId);
        if (!owner || owner.session !== options.session)
          throw Error('Original Telos session unavailable');
        let dispose: () => void;
        let context: TelosBacklogContext;
        if (options.ownedLocal) {
          const signed = captureSignedContext();
          context = signed;
          dispose = () => signed.dispose();
        } else {
          const operatorConnectionId = sessionToolOperatorConnection(owner.session, owner.clientId);
          const authorization = captureAgentLibraryAuthorization(operatorConnectionId);
          const operation = captureAgentLibraryOperation(operatorConnectionId);
          dispose = operation.dispose;
          const current = () => {
            signal.throwIfAborted();
            callContext.assertCurrentSync?.();
            operation.assertCurrent();
            authorization.assertCurrent();
            assertHostCurrentSync();
            if (checkSkillPolicy(options.registry, owner.clientId, name) === 'deny')
              throw new CodexToolFailure('permission_denied');
            if (
              !mainPublicationRuntime.supportsHost(options.registry, options.eventStore) ||
              options.registry.findBySessionId(options.conversationId)?.session !== owner.session ||
              sessionToolOperatorConnection(owner.session, owner.clientId) !==
                operatorConnectionId ||
              (owner.session.ownedLocalAuthSessionId !== undefined &&
                !ordinaryOperatorOwnsConversation(
                  owner.session.ownedLocalAuthSessionId,
                  authorization.auth.id,
                )) ||
              !agentToolAllowed(owner.session, name)
            )
              throw Error('Original Telos operator unavailable');
          };
          context = {
            operatorId: authorization.auth.id,
            conversationId: options.conversationId,
            toolName: name,
            requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
            signal: AbortSignal.any([signal, operation.signal]),
            assertCurrentSync: current,
            async assertCurrent() {
              await assertHostCurrent();
              current();
            },
          };
        }
        try {
          await context.assertCurrent();
          return await mainPublicationRuntime.withBacklog(
            context,
            (owners) =>
              executeTelosBacklogOperation(
                {
                  context: owners.context,
                  get items() {
                    return owners.items;
                  },
                  get work() {
                    return owners.work;
                  },
                  events: options.eventStore,
                  isConversationLive: (id) =>
                    !!options.registry.findBySessionId(id)?.session.ordinaryRuntimeOwner,
                  // Same mode policy as the Claude SDK route; the card stays for
                  // anything the current mode does not admit.
                  approve: (toolName, exact, permissionSignal, facts) =>
                    decideTelosApproval(
                      owner.session,
                      toolName,
                      exact,
                      (scope) =>
                        buildPermissionHandler(owner.clientId, options.registry, {
                          onDemandCreate: options.onDemandCreate,
                        })(toolName, exact, {
                          signal: permissionSignal,
                          toolUseID: randomUUID(),
                          forcePrompt: true,
                          allowSessionGrant: false,
                          approvalScope: 'request',
                          title: 'Apply this exact Telos backlog change?',
                          ...scope,
                        }),
                      { linkedParent: facts?.linkedParent },
                    ),
                },
                name,
                input,
              ),
            name !== 'TelosCreateChild' &&
              name !== 'TelosCreateFeature' &&
              (name !== 'TelosManageItem' || input.operation === 'read') &&
              (name !== 'TelosManageTeam' || input.operation === 'read'),
          );
        } finally {
          dispose();
        }
      }
      if (options.ownedLocal && isTelosItemTool(name)) {
        if (!mainPublicationRuntime || !nativeTelosTools.some((tool) => tool.name === name))
          throw Error('Original native Telos item tool unavailable');
        const context = captureSignedContext();
        const progressConsent = captureTelosProgressConsent(options.session, name, input);
        try {
          await context.assertCurrent();
          const parsed = telosItemSchemas[name].safeParse(input);
          if (!parsed.success)
            return toolInputError('Telos item input', telosItemSchemas[name], parsed.error);
          return await mainPublicationRuntime.withItems(context, (owners) =>
            executeNativeTelosItemOperation(
              {
                ...owners,
                assertProgressConsent: progressConsent,
                approve: async (toolName, parsedInput, permissionSignal) => {
                  await owners.context.assertCurrent();
                  const result = await decideTelosApproval(
                    options.session,
                    toolName,
                    parsedInput,
                    (scope) =>
                      buildPermissionHandler(context.clientId, options.registry, {
                        onDemandCreate: options.onDemandCreate,
                      })(toolName, parsedInput, {
                        signal: permissionSignal,
                        toolUseID:
                          'native:' +
                          createHash('sha256')
                            .update(JSON.stringify([context.turnId, context.callId, toolName]))
                            .digest('hex'),
                        forcePrompt: true,
                        allowSessionGrant: false,
                        approvalScope: 'request',
                        title:
                          toolName === 'TelosGetItem'
                            ? 'Read this Telos item?'
                            : 'Update this exact Telos item?',
                        ...scope,
                      }),
                    { progress: progressConsent },
                  );
                  owners.context.assertCurrentSync();
                  return result;
                },
              },
              name,
              input,
            ),
          );
        } finally {
          context.dispose();
        }
      }
      if (connectedOpenShell && isTelosItemTool(name)) {
        const parsed = telosItemSchemas[name].safeParse(input);
        if (!parsed.success)
          return toolInputError('Telos item input', telosItemSchemas[name], parsed.error);
        const owner = options.registry.findBySessionId(options.conversationId);
        if (!owner) return { content: 'Codex session unavailable', isError: true };
        const permission = await decideTelosApproval(owner.session, name, parsed.data, (scope) =>
          buildPermissionHandler(owner.clientId, options.registry, {
            onDemandCreate: options.onDemandCreate,
          })(name, parsed.data, {
            signal,
            toolUseID: randomUUID(),
            forcePrompt: name === 'TelosUpdateItem',
            allowSessionGrant: true,
            title:
              name === 'TelosUpdateItem'
                ? 'Update this item in live Telos?'
                : 'Read Telos item progress',
            description:
              'Inspect or update existing Telos work with a session-attributed evidence note.',
            ...scope,
          }),
        );
        signal.throwIfAborted();
        if (permission.behavior !== 'allow')
          return { content: permissionRefusalContent(permission), isError: true };
        if (!isDeepStrictEqual(permission.updatedInput, parsed.data))
          return { content: 'Telos input changed during approval; retry the tool', isError: true };
        if (options.registry.findBySessionId(options.conversationId)?.clientId !== owner.clientId)
          return { content: 'Session permissions changed; retry the tool', isError: true };
        await assertHostCurrent();
        const result = await executeTelosItemTool(
          localHttpBaseUrl(Number.parseInt(process.env.PORT || '3100', 10), localServerUsesTls()),
          owner.clientId,
          INTERNAL_TOKEN,
          name,
          parsed.data,
          signal,
        );
        return projectOpenShellRead(name, parsed.data, owner.clientId, result, signal, callContext);
      }
      if (options.ownedLocal && (name === 'TelosSaveArtifact' || name === 'TelosReadArtifact')) {
        if (!mainPublicationRuntime || !nativeTelosTools.some((tool) => tool.name === name))
          throw Error('Original native Telos artifact tool unavailable');
        const context = captureSignedContext();
        try {
          await context.assertCurrent();
          const parsed = telosArtifactSchemas[name].safeParse(input);
          if (!parsed.success)
            return toolInputError('Telos artifact input', telosArtifactSchemas[name], parsed.error);
          return await mainPublicationRuntime.withArtifacts(context, (owners) =>
            executeNativeTelosArtifactOperation(
              {
                ...owners,
                approve: async (toolName, parsedInput, permissionSignal, consent) => {
                  await owners.context.assertCurrent();
                  const result = await decideTelosApproval(
                    options.session,
                    toolName,
                    parsedInput,
                    (scope) =>
                      buildPermissionHandler(context.clientId, options.registry, {
                        onDemandCreate: options.onDemandCreate,
                      })(toolName, parsedInput, {
                        signal: permissionSignal,
                        toolUseID:
                          'native:' +
                          createHash('sha256')
                            .update(JSON.stringify([context.turnId, context.callId, toolName]))
                            .digest('hex'),
                        forcePrompt: true,
                        allowSessionGrant: false,
                        approvalScope: 'request',
                        title:
                          toolName === 'TelosSaveArtifact'
                            ? 'Save this document in Telos?'
                            : 'Read this exact Telos document revision?',
                        ...scope,
                      }),
                    consent,
                  );
                  owners.context.assertCurrentSync();
                  return result;
                },
              },
              name,
              input,
            ),
          );
        } finally {
          context.dispose();
        }
      }
      if (connectedOpenShell && isTelosArtifactTool(name)) {
        const parsed = telosArtifactSchemas[name].safeParse(input);
        if (!parsed.success)
          return toolInputError('Telos artifact input', telosArtifactSchemas[name], parsed.error);
        const owner = options.registry.findBySessionId(options.conversationId);
        if (!owner) return { content: 'Codex session unavailable', isError: true };
        const permission = await decideTelosApproval(owner.session, name, parsed.data, (scope) =>
          buildPermissionHandler(owner.clientId, options.registry, {
            onDemandCreate: options.onDemandCreate,
          })(name, parsed.data, {
            signal,
            toolUseID: randomUUID(),
            forcePrompt: name === 'TelosSaveArtifact',
            allowSessionGrant: true,
            title:
              name === 'TelosSaveArtifact'
                ? 'Save this document in live Telos?'
                : 'Read Telos documents',
            description:
              'Telos stores task documents on the host so future sessions can recover them.',
            ...scope,
          }),
        );
        signal.throwIfAborted();
        if (permission.behavior !== 'allow')
          return { content: permissionRefusalContent(permission), isError: true };
        if (!isDeepStrictEqual(permission.updatedInput, parsed.data))
          return { content: 'Telos input changed during approval; retry the tool', isError: true };
        if (options.registry.findBySessionId(options.conversationId)?.clientId !== owner.clientId)
          return { content: 'Session permissions changed; retry the tool', isError: true };
        await assertHostCurrent();
        const result = await executeTelosArtifactTool(
          localHttpBaseUrl(Number.parseInt(process.env.PORT || '3100', 10), localServerUsesTls()),
          owner.clientId,
          INTERNAL_TOKEN,
          name,
          parsed.data,
          signal,
        );
        return projectOpenShellRead(name, parsed.data, owner.clientId, result, signal, callContext);
      }
      if (
        (connectedOpenShell ||
          (options.ownedLocal && nativeTelosTools.some((tool) => tool.name === name))) &&
        (name === TELOS_CREATE_OUTCOME_TOOL || name === TELOS_ADOPT_SOURCE_TOOL)
      ) {
        const context = options.ownedLocal ? captureSignedContext() : undefined;
        const sourceSignal = context?.signal ?? signal;
        try {
          await context?.assertCurrent();
          if (!callContext?.turnId || !callContext.callId)
            return {
              content: 'Verified provider invocation identity required for reviewed Telos capture.',
              isError: true,
            };
          const schema =
            name === TELOS_CREATE_OUTCOME_TOOL ? TelosOutcomeInput : TelosAdoptSourceInput;
          const parsed = schema.safeParse(input);
          if (!parsed.success) return toolInputError('Telos source input', schema, parsed.error);
          const owner = options.registry.findBySessionId(options.conversationId);
          if (!owner) return { content: 'Codex session unavailable', isError: true };
          const permission = await buildPermissionHandler(owner.clientId, options.registry, {
            onDemandCreate: options.onDemandCreate,
          })(name, parsed.data, {
            ...(context
              ? {
                  nativeSourceScope: {
                    operatorId: context.operatorId,
                    assertCurrentSync: context.assertCurrentSync,
                  },
                }
              : {}),
            signal: sourceSignal,
            toolUseID:
              'native:' +
              createHash('sha256')
                .update(JSON.stringify([callContext.turnId, callContext.callId]))
                .digest('hex'),
            forcePrompt: true,
            allowSessionGrant: false,
            title:
              name === TELOS_CREATE_OUTCOME_TOOL
                ? 'Create this outcome in live Telos?'
                : 'Save source to this Telos item?',
            description:
              name === TELOS_CREATE_OUTCOME_TOOL
                ? 'This writes the approved outcome and milestones to the host Telos store linked to this Mitzo session.'
                : 'This adds the reviewed source to the selected Telos item.',
          });
          sourceSignal.throwIfAborted();
          if (permission.behavior === 'deny' && permission.failure)
            return { content: permissionRefusalContent(permission), isError: true };
          if (permission.behavior !== 'allow')
            return formatTelosPermissionDenial(
              permission.message,
              permission.decisionClassification === 'user_reject',
            );
          const { __mitzoTelosApproval, ...approvedProposal } = permission.updatedInput ?? {};
          if (
            typeof __mitzoTelosApproval !== 'string' ||
            !isDeepStrictEqual(approvedProposal, parsed.data)
          )
            return {
              content: 'Telos input changed during approval; retry the tool',
              isError: true,
            };
          if (options.registry.findBySessionId(options.conversationId)?.clientId !== owner.clientId)
            return { content: 'Session permissions changed; retry the tool', isError: true };
          await assertHostCurrent();
          const port = Number.parseInt(process.env.PORT || '3100', 10);
          return await (
            name === TELOS_CREATE_OUTCOME_TOOL ? executeTelosCreateOutcome : executeTelosAdoptSource
          )(
            localHttpBaseUrl(port, localServerUsesTls()),
            owner.clientId,
            INTERNAL_TOKEN,
            { ...parsed.data, __mitzoTelosApproval },
            sourceSignal,
          );
        } finally {
          context?.dispose();
        }
      }
      if (openShell && runtimeManager && managedOpenShell && name === GRANT_INTEGRATION_TOOL) {
        const provider = typeof input.provider === 'string' ? input.provider : '';
        return requestIntegrationAccess(provider, signal);
      }
      if (name === REQUEST_WEB_ACCESS) {
        return createWebAccessTool(
          options.conversationId,
          options.registry,
          (query, signal) => runtime.searchWeb(query, signal),
          ownedHost ? assertHostCurrent : undefined,
          callContext.registerResponseFence,
        )(input, signal);
      }
      if (mcp.definitions.some((tool) => tool.name === name))
        return executeMcpTool(name, input, signal);
      let approvedGitHubRead: RetainedGitHubRead | undefined;
      const result = await (hooks?.executeTool(
        mcp.displayName(name),
        input,
        signal,
        async (input, forcePrompt) => {
          const owner = options.registry.findBySessionId(options.conversationId);
          if (!owner) throw new Error('Codex session unavailable');
          const githubScope =
            name === 'GitHubRead' && typeof input.endpoint === 'string'
              ? githubReadApproval(
                  input.endpoint,
                  options.session,
                  nativeHostRuntimeId,
                  input.access === 'public' ? 'public' : 'authenticated',
                ).sessionGrantKey
              : undefined;
          const execute = createNativeToolExecutor(owner.clientId, options.registry, {
            githubReadRuntimeId: nativeHostRuntimeId,
            registerResponseFence: callContext.registerResponseFence,
            assertRuntimeCurrent: options.ownedLocal
              ? () => options.ownedLocal!.assertCurrentSync()
              : undefined,
            env: options.env,
            ...(gwsBroker ? { gwsBroker } : {}),
            forcePrompt,
            onDemandCreate: options.onDemandCreate,
          });
          const result = await execute({ type: 'tool_use', id: randomUUID(), name, input }, signal);
          if (githubScope && !result.is_error && typeof input.endpoint === 'string')
            approvedGitHubRead = {
              scopeKey: githubScope,
              forcePrompt,
              input: {
                endpoint: input.endpoint,
                ...(input.access === 'public' || input.access === 'authenticated'
                  ? { access: input.access }
                  : {}),
                ...(input.view === 'summary' || input.view === 'full' ? { view: input.view } : {}),
              },
            };
          return copyCallbackOutcome(result, {
            content: result.content,
            isError: !!result.is_error,
          });
        },
      ) ?? Promise.reject(new Error('Host tools are unavailable inside OpenShell')));
      if (!options.ownedLocal || name !== 'GitHubRead' || result.isError || !approvedGitHubRead)
        return result;
      signal.throwIfAborted();
      callContext.assertCurrentSync?.();
      assertHostCurrentSync();
      if (
        githubReadApproval(
          approvedGitHubRead.input.endpoint,
          options.session,
          nativeHostRuntimeId,
          approvedGitHubRead.input.access,
        ).sessionGrantKey !== approvedGitHubRead.scopeKey
      )
        throw new CodexToolFailure('stale_owner');
      // Keep hook responses and authority-bearing commit/publication receipts exact.
      return {
        ...result,
        content: projectToolOutput(result.content, (full) => {
          const outputId = privateStorage.retainToolOutput(
            options.conversationId,
            options.binding,
            name,
            full,
            githubReadOutputScope,
          );
          githubRetainedReads.set(outputId, approvedGitHubRead!);
          return outputId;
        }),
      };
    },
    onQueueChange: () => {
      const queue = runtime.queue();
      if (options.ownedLocal)
        for (const command of queue) {
          if (command.status === 'failed' || command.status === 'cancelled')
            recordAgentMessageCommandOutcome(
              options.eventStore,
              privateStorage,
              options.conversationId,
              options.binding,
              options.session.ordinaryRuntimeOwner?.authSessionId,
              command.id,
            );
        }
      const message = {
        type: 'codex_queue',
        sessionId: options.conversationId,
        items: queue.map(({ id, status }) => ({ id, status })),
      };
      if (options.session.transport?.isOpen()) options.session.transport.send(message);
    },
    ...(runtimeManager
      ? {
          onActivity: () => touchOpenShellLifecycle(options.conversationId),
          onThreadChanged: (threadId: string) => {
            persistArtifactRuntime();
            registerOpenShellLifecycle(
              options.conversationId,
              managedOpenShell!,
              options.binding,
              selectedOpenShellAccountRoute(
                options.ownedOpenShell ? { ...options, model: options.binding.model } : options,
              ),
              threadId,
              options.registry.findBySessionId(options.conversationId)?.clientId,
            );
          },
        }
      : {}),
    onTransportClosed: (diagnostic) => {
      const authorization = agentContextRuntimeError(
        new Error('Transport closed'),
        options.assertAgentContextAuthorization,
        options.ownedLocal?.authenticationFailure(),
      );
      log.info('Codex transport closed', {
        conversationId: options.conversationId,
        ...diagnostic,
        ...codexRuntimeErrorTelemetry(authorization),
      });
    },
    onError: (error) => {
      const failure = agentContextRuntimeError(
        error,
        options.assertAgentContextAuthorization,
        options.ownedLocal?.authenticationFailure(),
      );
      log.warn('Codex runtime reported an error', {
        conversationId: options.conversationId,
        ...codexRuntimeErrorTelemetry(failure),
        error: publicCodexRuntimeError(failure),
      });
      // Failed provider turns are emitted by the query loop as durable v2 error
      // events. Sending here would race replay and show the same failure twice.
      if (!(failure instanceof ProviderFailureError))
        reportRetainedRuntimeFailure({
          store: options.eventStore,
          sessionId: options.conversationId,
          session: options.session,
          error: failure,
          describe: publicCodexRuntimeError,
          deliver: options.deliverRetainedEvent,
        });
    },
  };
  Object.assign(
    runtimeOptions,
    ordinaryCollaborationContextHooks(
      options.conversationId,
      options.ordinaryCollaborationDelivery,
      runtimeOptions,
    ),
  );
  // Seat terms and workers receive their charter and ledger snapshot as host
  // application context on every turn (docs/features/cos-seat.md).
  if (!options.adviserScope)
    Object.assign(runtimeOptions, seatContextCodexHooks(options.conversationId, runtimeOptions));
  // Install the adapter before construction: context-bearing (Telos role) owners
  // copy their options in the constructor, so a later assignment would be lost.
  // The adapter reads the runtime lazily once it exists.
  const constructed: { runtime?: CodexConversation } = {};
  const contextSnapshots = contextSnapshotLifecycles.get(options.registry);
  if (options.ownedLocal && contextSnapshots) {
    runtimeOptions.contextSnapshots = createCodexContextSnapshotAdapter({
      session: options.session,
      lifecycle: contextSnapshots,
      current: () => constructed.runtime?.getContextSnapshotScope(),
      assertCurrent: () => {
        assertHostCurrentSync();
        if (
          !constructed.runtime ||
          runtimes.get(options.session) !== constructed.runtime ||
          options.registry.findBySessionId(options.conversationId)?.session !== options.session
        )
          throw Error('Original Codex context owner unavailable');
      },
    });
  }
  const runtime: CodexConversation = new CodexConversation(runtimeOptions);
  constructed.runtime = runtime;
  function close() {
    if (closed) return;
    try {
      runtime.close();
    } finally {
      finish();
    }
  }
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    await duringCodexStartup('conversation_initialization', () => runtime.initialize());
    if (!options.ownedLocal && managedCapabilityConnection && options.binding?.accountId) {
      bindLiveCapabilityConversation(options.conversationId, {
        runtimeOwnerId: githubPublishing.runtimeOwnerId,
        accountId: options.binding.accountId,
        connectionId: managedCapabilityConnection.id,
        connectionRevision: managedCapabilityConnection.revision,
        gatewayProviderId: managedCapabilityConnection.gatewayProviderId,
        ...(managedOpenShell
          ? { sandboxName: managedOpenShell.sandboxName, workspace: managedOpenShell.workdir }
          : {}),
      });
      await capabilityTools.service?.recoverPendingForConversation(
        options.binding.accountId,
        options.conversationId,
        signal,
        ...(ownedHost ? [assertHostCurrent] : []),
      );
    }
    if (runtimeManager && managedOpenShell) {
      const threadId = runtime.getDurableThreadId();
      persistArtifactRuntime();
      // New native threads are ephemeral until the first turn ACK. Keep the
      // provisional ownership row until onThreadChanged registers that identity.
      if (threadId)
        registerOpenShellLifecycle(
          options.conversationId,
          managedOpenShell,
          options.binding,
          selectedOpenShellAccountRoute(
            options.ownedOpenShell ? { ...options, model: options.binding.model } : options,
          ),
          threadId,
          options.registry.findBySessionId(options.conversationId)?.clientId,
        );
    }
    signal.throwIfAborted();
    runtimeOwners.set(options.session, runtime);
    runtimes.set(options.session, runtime);
    if (options.ownedLocal)
      unwatchAgentMessages = watchAgentMessageTranscript(
        options.eventStore,
        options.conversationId,
        (event) => {
          assertHostCurrentSync();
          const current = options.registry.findBySessionId(options.conversationId);
          if (current?.session !== options.session) return;
          if (options.deliverRetainedEvent) {
            options.deliverRetainedEvent(event);
            return;
          }
          for (const transport of new Set([
            options.session.transport,
            ...options.session.observers,
          ]))
            if (transport?.isOpen()) transport.send(event);
        },
      );
    // Startup protects ensure/restore and thread ownership registration. Initial
    // send reacquires this same coordinator for runtime and knowledge admission;
    // release setup first so neither callback waits on its own startup fence.
    startupReservation?.();
    runtime.recoverSavedQueue();
    if (!options.reattachOnly && !deferInitialSend) await sendInitialCodexTurn(options, runtime);
  } catch (error) {
    close();
    throw error;
  } finally {
    startupReservation?.();
  }
  return {
    [Symbol.asyncIterator]: () => events[Symbol.asyncIterator](),
    setPermissionMode: async (mode: ManagedSession['mode']) => {
      if (options.ownedLocal) throw Error('Owned local Codex chat unavailable');
      if (openShell && mode === 'ask')
        throw new Error(
          'OpenShell native tools do not yet support Mitzo Ask mode; select Agent or Auto mode.',
        );
      runtime.assertPermissionModeChange(mode);
    },
    setWebSearchGrant: (expectedRevision: number, grant: 'allowed' | 'denied') => {
      if (options.ownedLocal) throw Error('Owned local Codex chat unavailable');
      return runtime.setWebSearchGrant(expectedRevision, grant);
    },
    getWebSearchGrant: () => runtime.getWebSearchGrant(),
    interrupt: () => runtime.interrupt(),
    close,
    stopTask: async () => {
      throw new Error('Codex subagents are unavailable');
    },
  };
}

async function sendInitialCodexTurn(options: Options, runtime: CodexConversation) {
  const dispatchCount = runtime.getTurnDispatchCount();
  try {
    options.session.abortController.signal.throwIfAborted();
    // The command is admitted exactly as frozen: owned admission verifies the
    // prompt and images against the admitted payload, so rewriting them here
    // refuses the turn. The forward-only modality guard lives at the request
    // boundary instead (codexTurnStartParams with modelImages): image blocks a
    // text-only model cannot read never reach the Codex rollout, and the
    // omission is recorded in the outgoing prompt text.
    const input = {
      id: options.messageId,
      prompt: options.prompt,
      intent: options.intent,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      images: options.images,
    };
    // Owned admission persists consumption only after this function returns.
    // Queue first; recovery and provider dispatch belong to the post-commit owner.
    if (options.ownedLocal) await runtime.admitExplicitSend(input);
    else await runtime.send(input);
  } catch (cause) {
    throw new CodexStartupError(
      runtime.getTurnDispatchCount() === dispatchCount
        ? 'initial_turn_preparation'
        : 'initial_turn_dispatch',
      cause,
    );
  }
}
