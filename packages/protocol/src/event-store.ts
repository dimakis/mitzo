import { OrdinaryCommandWithdrawals } from './ordinary-command-withdrawals.js';
import { PrMonitorStore } from './pr-monitor-store.js';
import { GitHubReadQuota } from './github-read-quota.js';
import { PrWatchCoverageStore } from './pr-watch-coverage-store.js';
export { GITHUB_READ_BACKGROUND_BURST } from './github-read-quota.js';
import { OrdinaryEarlyStarts } from './ordinary-early-starts.js';
export { DeploymentStore } from './deployment-store.js';
export {
  maintenanceFingerprint,
  readMaintenancePendingCommands,
  type DrainedMaintenancePort,
} from './deployment-maintenance-store.js';
import { DeploymentStore } from './deployment-store.js';
import {
  OrdinarySdkTurnAcceptedSchema,
  OrdinarySdkInterruptTargetSchema,
  OrdinarySdkInterruptReceiptSchema,
} from './ordinary-turn.js';
import { MessageReplyContextSchema, type MessageReplyContext } from './message-reply.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute, resolve, sep } from 'node:path';
import {
  openTelosOwnedDatabase,
  beginTelosDeletionReferenceScope,
  type TelosOwnedDatabase,
} from './telos-sqlite-owners.js';
import {
  OrdinarySessionPreparationReceiptSchema,
  OrdinarySessionPreparationReceiptV2Schema,
  type OrdinarySessionPreparationReceipt,
} from './ordinary-prepared-session.js';
import { OrdinaryWorkspaceSessionStore } from './ordinary-workspace-session-store.js';
import {
  PreparedRepositoryTransitionSchema,
  type PreparedRepositoryTransition,
} from './prepared-repository-transition.js';
import type { CollaborationSettings } from './collaboration-conversation.js';
import {
  OrdinaryLocalVertexCustodySchema,
  type OrdinaryLocalVertexCustody,
} from './ordinary-local-vertex-custody.js';
import {
  SessionMetadataStore,
  rowToSession,
  REGISTERED_CONVERSATION_SQL,
  LEGACY_CONVERSATION_EVIDENCE_SQL,
  sessionWorkspaceId,
  type SessionRow,
  type SessionUpsert,
  type SessionSummaryPage,
} from './session-metadata-store.js';
import { SessionLifecycleStore } from './session-lifecycle-store.js';
import { SessionLearningStore } from './session-learning-store.js';
import { ContextSnapshotStore } from './context-snapshot-store.js';
import type { SessionLearningMode } from './session-learning.js';
import { SessionRemovalStore } from './session-removal-store.js';
import { OrdinaryContextTransitionStore } from './ordinary-context-transition-store.js';
import {
  ConversationReplayStore,
  type ConversationTextEvent,
  type ReconnectState,
} from './conversation-replay-store.js';
export type { ConversationTextEvent, ReconnectState } from './conversation-replay-store.js';
import {
  createOrdinaryFreshPermission,
  OrdinaryLocalCommandAdmissionSchema,
  OrdinaryLocalResponsesCommandAdmissionSchema,
  type OrdinaryLocalCommandAdmission,
  type OrdinaryLocalCommandSelection,
} from './ordinary-local-admission.js';
import {
  ExecutionLedger,
  ExecutionAdmissionError,
  validateExecutionAdmission,
  type BeginExecutionResult,
  type ExecutionAdmission,
  type BeginProviderAttemptResult,
  type ProviderAttemptTransitionResult,
  type ProviderAttemptRecord,
  type ExecutionTransitionResult,
} from './execution-ledger.js';
export { ExecutionAdmissionError } from './execution-ledger.js';
export type {
  ExecutionTransitionStatus,
  ExecutionTransitionResult,
  NewExecutionResult,
  DuplicateExecutionResult,
  BeginExecutionResult,
  ExecutionAdmission,
  NewProviderAttemptResult,
  DuplicateProviderAttemptResult,
  BeginProviderAttemptResult,
  ProviderAttemptTransitionStatus,
  ProviderAttemptTransitionResult,
  ProviderAttemptRecord,
} from './execution-ledger.js';
import { OrdinaryLocalVertexCommandAdmissionSchema } from './ordinary-local-vertex-admission.js';
import { OrdinaryOpenShellCommandAdmissionSchema } from './ordinary-openshell-admission.js';
import { isRegisteredConversation } from './conversation-identity.js';
import { isDeepStrictEqual } from 'node:util';
import { parseOrdinarySkillContext, type OrdinarySkillContext } from './ordinary-skill-context.js';
import { SessionOutputReferenceStore } from './session-output-reference-store.js';
import { AgentCommunicationStore } from './agent-communication-store.js';
import { UserTurnSteeringStore } from './user-turn-steering-store.js';
import { SessionCollaborationStore } from './session-collaboration-store.js';
import { CollaborationConversationStore } from './collaboration-conversation-store.js';
import {
  captureCollaborationDurableTranscript,
  openCollaborationVisibleSource,
  readCollaborationFinalizedReply,
  readCollaborationStreamingReply,
  type CollaborationInitialCommand,
} from './collaboration-visible-source.js';
import { ordinaryRetractionEventSql } from './message-retraction-store.js';
import { CollaborationContractError } from './collaboration-conversation.js';
import { SessionCollaborationError } from './session-collaboration.js';
import {
  OutputContributorBindingSchema,
  type OutputContributorBinding,
  type SessionOutputReference,
  type SessionOutputCandidate,
} from './session-output-reference.js';
import {
  SymposiumConfigurationOperationSchema,
  SymposiumConfigurationOperationReceiptSchema,
  canonicalConfigurationOperationJson,
  type SymposiumConfigurationOperation,
  type SymposiumConfigurationOperationReceipt,
} from './symposium-configuration-operations.js';
import {
  localSymposiumLifecycleOwner,
  originalSymposiumLifecycleOwnerGone,
  type SymposiumLifecycleOwner,
} from './symposium-lifecycle-owner.js';
import { artifactReaderReference } from './symposium-artifact-reader-proof.js';
import { z } from 'zod';
import { TelosWorkRoleContextSelectionSchema } from './telos-work-role-context.js';
import { TelosWorkIdSchema } from './telos-work-api.js';
import {
  artifactAdmissionDigest,
  artifactAdmissionReference,
} from './symposium-artifact-admission-proof.js';
export {
  artifactAdmissionDigest,
  artifactAdmissionReference,
} from './symposium-artifact-admission-proof.js';
import {
  ArtifactAdmissionBindingV1Schema,
  ArtifactAdmissionReferenceV1Schema,
  ArtifactActivationReceiptV1Schema,
  type ArtifactAdmissionBindingV1,
  type ArtifactAdmissionReferenceV1,
  type ArtifactActivationReceiptV1,
} from './symposium-artifact-admission.js';
import {
  ArtifactReaderAdmissionBindingV1Schema,
  ArtifactReaderLeaseReceiptV1Schema,
  ArtifactReaderReferenceV1Schema,
  type ArtifactReaderAdmissionBindingV1,
  type ArtifactReaderLeaseReceiptV1,
  type ArtifactReaderReferenceV1,
} from './symposium-artifact-reader.js';
import { databaseBackupWatermark, backupOwnedDatabase } from './database-backup.js';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import {
  SymposiumArtifactSealSelectionSchema,
  type SymposiumArtifactSealSelection,
  type SymposiumArtifactSealIntent,
} from './symposium-artifact-seal.js';
import type {
  StoredEvent,
  SessionMeta,
  SessionSearchResult,
  SessionState,
  ClientSessionState,
  EventStoreLogger,
  AccountBinding,
  ExecutionPhase,
  ExecutionStateChangedPayload,
  ExecutionTerminalReason,
  ExecutionToken,
  ProviderAttemptPhase,
  ProviderAttemptStateChangedPayload,
  ProviderAttemptTerminalReason,
  ProviderAttemptToken,
} from './types.js';
import { AccountBindingSchema } from './account-binding.js';
import type { SessionRuntimeBinding } from './session-runtime-binding.js';
import {
  INTERRUPTED_SDK_COMMAND_ERRORS,
  ORDINARY_SDK_INTERRUPTION_TERMINAL_REASONS,
  sdkInterruptionCauseForNotice,
  type OrdinarySdkInterruptionCause,
  type RestartedOrdinarySdkCommand,
} from './restart-settlement.js';
import { SymposiumConfigSchema, SymposiumProvenanceSchema } from './symposium.js';
import type {
  SymposiumAdmissionRecord,
  SymposiumConfig,
  SymposiumDeliveryRecord,
  SymposiumDeliveryRecipient,
  SymposiumRecipientAttemptRecord,
  SymposiumIntervention,
  SymposiumInterventionRecord,
  SymposiumProvenance,
  SymposiumSeatThreadRecord,
  SymposiumMembershipRecord,
  SymposiumMembershipAction,
  SymposiumReconciliationStatus,
} from './symposium.js';

// Re-export types for consumer convenience
export type {
  StoredEvent,
  SessionMeta,
  SessionSearchResult,
  SessionState,
  ClientSessionState,
  EventStoreLogger,
  ExecutionPhase,
  ExecutionStateChangedPayload,
  ExecutionTerminalReason,
  ExecutionToken,
  ProviderAttemptPhase,
  ProviderAttemptStateChangedPayload,
  ProviderAttemptTerminalReason,
  ProviderAttemptToken,
};

const SymposiumSeatTerminalCreateReceiptV1Schema = z.strictObject({
  version: z.literal(1),
  sessionId: z.string().min(1),
  seatId: z.string().min(1),
  generation: z.number().int().positive(),
  runtimeId: z.string().min(1),
  sandboxName: z.string().min(1),
  physicalId: z.string().min(1),
  workspace: z.string().min(1),
  providerName: z.string().min(1),
  providerId: z.string().min(1),
  providerType: z.string().min(1),
  model: z.string().min(1),
  artifact: z
    .union([ArtifactAdmissionReferenceV1Schema, ArtifactReaderReferenceV1Schema])
    .nullable(),
  physicalProof: z.literal('unavailable'),
  custodyProof: z.literal('unavailable'),
  leaseProof: z
    .strictObject({
      tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
      requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
      revision: z.string().min(1).max(200).regex(/^\S+$/),
    })
    .nullable(),
});
export type SymposiumSeatTerminalCreateReceiptV1 = z.infer<
  typeof SymposiumSeatTerminalCreateReceiptV1Schema
>;

export type { RestartedOrdinarySdkCommand } from './restart-settlement.js';
/** A top-level tool call whose result was never recorded. */
export interface UnsettledToolCall {
  toolUseId: string;
  toolName: string;
  input?: string;
}

/** The identity of a started built-in sub-agent, as its subagent_start recorded it. */
export interface OpenSubagent {
  parentToolId: string;
  parentBlockId: string;
  subagentMessageId: string;
  messageId?: string;
}

export interface SymposiumSeatSandboxRecord {
  artifact?: ArtifactAdmissionReferenceV1 | ArtifactReaderReferenceV1;
  sessionId: string;
  seatId: string;
  generation: number;
  runtimeId: string;
  workspace: string;
  providerName: string;
  providerId: string;
  providerType: string;
  model: string;
  sandboxName: string | null;
  physicalId: string | null;
  creationStarted: boolean;
  creationCompleted: boolean;
  state: 'reserved' | 'ready' | 'stopped';
  creationPhase?: 'create' | 'upload' | 'provider' | 'mount' | null;
  creationFailureCode?: string | null;
}
export interface SymposiumCreationRecoveryRequest {
  sessionId: string;
  seatId: string;
  expectedGeneration: number;
  expectedRevision: number;
  actor: string;
  idempotencyKey: string;
}

export interface SymposiumCreationRecoveryHandoff {
  sessionId: string;
  seatId: string;
  expectedGeneration: number;
  expectedRevision: number;
  operationId: string;
  expectedAuthorizationRevision: number;
  actor: string;
  idempotencyKey: string;
}
export interface SymposiumCreationRecoveryClaim {
  request: SymposiumCreationRecoveryRequest;
  actor: string;
  authorizationRevision: number;
  token: string;
}

/**
 * Map internal 7-state lifecycle to client-facing 3-state.
 * Note: 'requires_action' is never returned here — it is emitted separately
 * by the permission_request handler (Phase 1), not from lifecycle transitions.
 */
export function toClientState(state: SessionState): ClientSessionState {
  switch (state) {
    case 'STARTING':
    case 'ACTIVE':
      return 'running';
    case 'CREATED':
    case 'CLOSING':
    case 'ENDED':
    case 'DETACHED':
    case 'SUSPENDED':
      return 'idle';
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

const noopLogger: EventStoreLogger = { info() {} };

// Older startup recovery compared this untransferred child against the old
// conversation workspace. This exact annotation is not a native dispatch error.
const LEGACY_UNTRANSFERRED_REPOSITORY_ERROR =
  'Recovery required: historical command workspace differs from the current conversation. Original uncertain admission retained; do not replay before reconciliation.';

function preparedRepositoryChildCommandId(
  sessionId: string,
  transition: PreparedRepositoryTransition,
) {
  return `prepared-repository-${createHash('sha256')
    .update(JSON.stringify([sessionId, transition.preparationId, transition.source]))
    .digest('hex')}`;
}

interface EventRow {
  seat_id: string | null;
  symposium_provenance: string | null;
  seq: number;
  session_id: string;
  type: string;
  payload: string;
  created_at: number;
}

export interface SendCommandReceipt {
  clientMsgId: string;
  sessionId: string | null;
  payload: Record<string, unknown>;
  error: string | null;
}

export interface InternalSdkExecutionIdentity {
  sdkSessionId: string;
  parentSessionId: string;
  operationId: string;
  purpose: 'web_search';
  cwd: string;
}
const INTERNAL_SDK_EXECUTION_SELECT = `SELECT sdk_session_id AS sdkSessionId, parent_session_id AS parentSessionId,
      operation_id AS operationId, purpose, cwd FROM internal_sdk_executions WHERE sdk_session_id = ?`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS internal_sdk_executions (
    sdk_session_id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose = 'web_search'),
    cwd TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch('now', 'subsec') * 1000)
  );

  CREATE TABLE IF NOT EXISTS send_commands (
    client_msg_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch('now', 'subsec') * 1000)
  );

  CREATE TABLE IF NOT EXISTS ordinary_execution_admissions (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT NOT NULL, transition_id TEXT NOT NULL,
    original_admission TEXT NOT NULL, execution_admission TEXT NOT NULL,
    UNIQUE(command_id,transition_id)
  );

  CREATE TABLE IF NOT EXISTS ordinary_post_adoption_wire_admissions (
    command_id TEXT PRIMARY KEY, evidence TEXT NOT NULL,
    execution_admission TEXT NOT NULL, payload_fingerprint TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS client_command_claims (
    client_msg_id TEXT PRIMARY KEY,
    request_fingerprint TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ordinary_command_withdrawals (
    client_msg_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    wire_fingerprint TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auth_revocations (
    auth_session_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS execution_admissions (
    session_id TEXT NOT NULL,
    client_msg_id TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch('now', 'subsec') * 1000),
    PRIMARY KEY (session_id, client_msg_id)
  );

  CREATE TABLE IF NOT EXISTS provider_attempts (
    session_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    attempt_number INTEGER NOT NULL,
    provider_attempt_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    terminal_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, execution_id, generation, attempt_number),
    UNIQUE (session_id, provider_attempt_id)
  );

  CREATE INDEX IF NOT EXISTS idx_provider_attempts_active
    ON provider_attempts (session_id, execution_id, generation, phase);

  -- Claude Code reported that a chat's saved agent conversation is missing
  -- (for example, the server stopped before the CLI first saved it). Until a
  -- fresh agent conversation starts, resuming can only fail the same way.
  CREATE TABLE IF NOT EXISTS agent_conversation_resets (
    session_id TEXT PRIMARY KEY,
    detected_at INTEGER NOT NULL,
    notice_seq INTEGER,
    restarted_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS events (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL,
    type        TEXT NOT NULL,
    payload     TEXT NOT NULL,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch('now', 'subsec') * 1000)
  );

  CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events (session_id, seq);
  CREATE INDEX IF NOT EXISTS idx_events_ordinary_context ON events (session_id, seq)
    WHERE type IN ('contributor_guidance', 'telos_work_role_context');
  CREATE INDEX IF NOT EXISTS idx_events_worktree_repo
    ON events (session_id, json_extract(payload, '$.repoName'), seq)
    WHERE type = 'worktree_opened';

  CREATE TABLE IF NOT EXISTS sessions (
    session_id  TEXT PRIMARY KEY,
    summary     TEXT,
    branch      TEXT,
    cwd         TEXT,
    mode        TEXT NOT NULL DEFAULT 'agent',
    is_active   INTEGER NOT NULL DEFAULT 1,
    is_hidden   INTEGER NOT NULL DEFAULT 0,
    prompt_count     INTEGER NOT NULL DEFAULT 0,
    manually_renamed INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch('now', 'subsec') * 1000),
    updated_at  INTEGER NOT NULL DEFAULT (unixepoch('now', 'subsec') * 1000)
  );
`;

const PreparedRepositoryWireTargetSchema = z.strictObject({
  kind: z.literal('post-adoption-explicit-v1'),
  sessionId: z.string().min(1).max(200).regex(/^\S+$/),
  primaryCommandId: z.string().min(1).max(200).regex(/^\S+$/),
  requestedWorkspace: OrdinaryLocalCommandAdmissionSchema.shape.workspace,
  executionWorkspace: OrdinaryLocalCommandAdmissionSchema.shape.workspace,
  binding: OrdinaryLocalCommandAdmissionSchema.shape.binding,
  agent: OrdinaryLocalCommandAdmissionSchema.shape.selection.shape.agent,
  context: OrdinaryLocalCommandAdmissionSchema.shape.selection.shape.context,
  permission: OrdinaryLocalCommandAdmissionSchema.shape.selection.shape.permission,
  lineageFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
type PreparedRepositoryWireTarget = z.infer<typeof PreparedRepositoryWireTargetSchema>;
const OrdinaryCommandWireScopeSchema = z.strictObject({
  sessionId: z.string().min(1).max(200).regex(/^\S+$/),
  commandId: z.string().min(1).max(200).regex(/^\S+$/),
  wireFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  bridge: PreparedRepositoryWireTargetSchema.optional(),
  historicalCapabilityRevision: z.string().min(1).max(200).regex(/^\S+$/).optional(),
});
type OrdinaryCommandWireScope = z.infer<typeof OrdinaryCommandWireScopeSchema>;

/** A retained provenance reference cannot select one exact execution revision.
 * Storage/identity failures use their original errors and remain observable. */
export class OrdinaryExecutionEvidenceUnavailable extends Error {
  constructor() {
    super('Exact historical execution revision required');
    this.name = 'OrdinaryExecutionEvidenceUnavailable';
  }
}

export class EventStore {
  readonly removals: SessionRemovalStore;
  readonly deployment: DeploymentStore;
  readonly contextTransitions: OrdinaryContextTransitionStore;
  /** Negative proof from the command/admission owner, under its writer fence.
   * Native runtime/effect and workspace custody require separate owner proofs. */
  assertOrdinaryContextQuiescent(sessionId: string): void {
    this.assertConversationIdentity(sessionId);
    if (
      this.db!.prepare(
        `SELECT 1 FROM send_commands WHERE session_id=? AND
        (preparing<>0 OR ordinary_admission IS NULL OR
         json_extract(ordinary_admission,'$.state') IS NOT 'consumed') LIMIT 1`,
      ).get(sessionId) ||
      this.db!.prepare(
        "SELECT 1 FROM provider_attempts WHERE session_id=? AND phase<>'TERMINAL' LIMIT 1",
      ).get(sessionId) ||
      this.db!.prepare(
        "SELECT 1 FROM sessions WHERE session_id=? AND execution_phase IS NOT NULL AND execution_phase<>'TERMINAL'",
      ).get(sessionId)
    )
      throw Error('Ordinary command admission remains active or uncertain');
  }
  private readonly ordinaryContextAdmission = new AsyncLocalStorage<{
    sessionId: string;
    epoch: number;
  }>();

  /** Host-only scope captured before asynchronous preparation, never a client
   * field. Every durable mutation rechecks it under its own writer transaction. */
  withOrdinaryContextAdmission<T>(sessionId: string, epoch: number, operation: () => T): T {
    const previous = this.ordinaryContextAdmission.getStore();
    if (previous?.sessionId === sessionId && previous.epoch !== epoch)
      throw Error('Conversation context preparation is stale');
    this.contextTransitions.assertAdmission(sessionId, epoch);
    return this.ordinaryContextAdmission.run({ sessionId, epoch }, operation);
  }
  private preparedContextEpoch(sessionId: string): number {
    const selected = this.ordinaryContextAdmission.getStore();
    return selected?.sessionId === sessionId ? selected.epoch : 0;
  }
  /** Current command identity comes from retained payload bytes, not caller fields.
   * Native claims must compose this check with their queue mutation synchronously. */
  assertOrdinaryContextCommand(sessionId: string, commandId: string): void {
    const command = this.getSendCommand(commandId);
    if (!command || command.sessionId !== sessionId)
      throw Error('Original command context identity required');
    this.contextTransitions.assertCommand({
      sessionId,
      commandId,
      requestFingerprint: createHash('sha256')
        .update(JSON.stringify(command.payload))
        .digest('hex'),
    });
  }
  /** A derived command inherits its actual consumed source, never a newer
   * ambient scope. The native primary command remains separate workspace lineage.
   * This synchronous host callback must recheck after mutable owner callbacks. */
  withOrdinaryDerivedCommandContext<T>(
    sessionId: string,
    sourceCommandId: string,
    operation: (assertSourceCurrent: () => void) => T,
  ): T {
    return this.contextTransitions.withAdmissionLock(() => {
      this.assertOrdinaryContextCommand(sessionId, sourceCommandId);
      const source = this.getSendCommand(sourceCommandId)!;
      if (source.error) throw Error('Original source admission failed');
      const payloadHash = createHash('sha256').update(JSON.stringify(source.payload)).digest('hex');
      const sourceEpoch = this.contextTransitions.readCommand(sourceCommandId)?.epoch ?? 0;
      const receipt = this.getOrdinaryCommandExecutionAdmission(sourceCommandId);
      if (receipt?.state !== 'consumed') throw Error('Original source admission required');
      const assertSourceCurrent = () => {
        this.assertOrdinaryContextCommand(sessionId, sourceCommandId);
        const current = this.getSendCommand(sourceCommandId)!;
        if (
          current.error ||
          (this.contextTransitions.readCommand(sourceCommandId)?.epoch ?? 0) !== sourceEpoch ||
          createHash('sha256').update(JSON.stringify(current.payload)).digest('hex') !==
            payloadHash ||
          !isDeepStrictEqual(this.getOrdinaryCommandExecutionAdmission(sourceCommandId), receipt)
        )
          throw Error('Original source context changed');
      };
      return this.withOrdinaryContextAdmission(sessionId, sourceEpoch, () => {
        const result = operation(assertSourceCurrent);
        assertSourceCurrent();
        return result;
      });
    });
  }
  /** The pre-input cancellation owner proved this exact failed input never ran.
   * Keep its error/consumed receipt; ordinary derived sources still reject errors. */
  withOrdinaryUnsentSdkRetryContext<T>(
    sessionId: string,
    sourceCommandId: string,
    operation: (assertSourceCurrent: () => void) => T,
  ): T {
    return this.contextTransitions.withAdmissionLock(() => {
      this.assertOrdinaryContextCommand(sessionId, sourceCommandId);
      const source = this.getSendCommand(sourceCommandId)!;
      const receipt = this.getOrdinaryLocalVertexCommandAdmission(sourceCommandId);
      const execution = this.getExecutionAdmission(sessionId, sourceCommandId);
      const epoch = this.contextTransitions.readCommand(sourceCommandId)?.epoch ?? 0;
      const assertSourceCurrent = () => {
        this.assertOrdinaryContextCommand(sessionId, sourceCommandId);
        const current = this.getSendCommand(sourceCommandId)!;
        if (
          !execution ||
          receipt?.state !== 'consumed' ||
          current.error !== 'Cancelled before SDK dispatch' ||
          this.getExecutionTerminalReason(execution.token) !== 'abandoned' ||
          this.getOrdinarySdkTurnEvents(sessionId, sourceCommandId).length !== 0 ||
          (this.contextTransitions.readCommand(sourceCommandId)?.epoch ?? 0) !== epoch ||
          !isDeepStrictEqual(current, source) ||
          !isDeepStrictEqual(this.getOrdinaryLocalVertexCommandAdmission(sourceCommandId), receipt)
        )
          throw Error('Original SDK pre-input cancellation proof unavailable');
      };
      assertSourceCurrent();
      return this.withOrdinaryContextAdmission(sessionId, epoch, () => {
        const result = operation(assertSourceCurrent);
        assertSourceCurrent();
        return result;
      });
    });
  }
  private readonly ordinaryWireAdmission = new AsyncLocalStorage<{
    scope: OrdinaryCommandWireScope;
    assertCurrentSync: () => void;
    used: boolean;
  }>();
  private db: Database.Database | null;
  /** Fixed SQL programs on the synchronous owner-fence reads, compiled once per
   * connection as the collaboration and replay stores do. Only the compiled
   * program is retained: every call still executes a fresh read and its own
   * validation. Cleared on close; a closed store still fails at `this.db!`. */
  readonly #statements = new Map<string, Database.Statement>();
  #statement(source: string): Database.Statement {
    const db = this.db!;
    let statement = this.#statements.get(source);
    if (!statement) {
      statement = db.prepare(source);
      this.#statements.set(source, statement);
    }
    return statement;
  }
  readonly prMonitor: PrMonitorStore;
  readonly githubReadQuota: GitHubReadQuota;
  readonly prWatchCoverage: PrWatchCoverageStore;
  private readonly sessionOutputs: SessionOutputReferenceStore;
  private readonly sessionCollaborations: SessionCollaborationStore;
  readonly collaborationConversation: CollaborationConversationStore;
  readonly agentCommunication: AgentCommunicationStore;
  readonly userSteering: UserTurnSteeringStore;
  /** First commands acknowledged before workspace reservation and startup. */
  readonly ordinaryEarlyStarts: OrdinaryEarlyStarts;
  private readonly conversationReplay: ConversationReplayStore<EventRow>;
  private readonly sessionMetadata: SessionMetadataStore;
  private readonly sessionLearning: SessionLearningStore;
  readonly contextSnapshots: ContextSnapshotStore;
  private readonly commandWithdrawals: OrdinaryCommandWithdrawals;
  private readonly ordinaryWorkspaceSessions: OrdinaryWorkspaceSessionStore;
  private readonly sessionLifecycle: SessionLifecycleStore;
  private readonly executionLedger: ExecutionLedger<SessionRow>;
  private log: EventStoreLogger;
  /** Auth uses the existing durable owner so logout survives a process restart.
   * JWTs and secrets never enter this table; an opaque login ID expires with it.
   */
  revokeAuthSession(session: { id: string; expiresAt: number }): void {
    if (!session.id || session.id.length > 200 || !Number.isSafeInteger(session.expiresAt))
      throw new Error('Invalid authentication revocation');
    this.db!.prepare(
      'INSERT INTO auth_revocations(auth_session_id,expires_at) VALUES (?,?) ON CONFLICT(auth_session_id) DO UPDATE SET expires_at=MAX(expires_at,excluded.expires_at)',
    ).run(session.id, session.expiresAt);
  }

  isAuthSessionRevoked(session: { id: string; expiresAt: number }): boolean {
    return Boolean(
      this.#statement(
        'SELECT 1 FROM auth_revocations WHERE auth_session_id=? AND expires_at>?',
      ).get(session.id, Date.now()),
    );
  }

  private stmts: {
    append: Database.Statement;
    hasUserMessage: Database.Statement;
    eventsAfter: Database.Statement;
    eventsAfterLimited: Database.Statement;
    sessionEvents: Database.Statement;
    latestWorktreePath: Database.Statement;
    recentConversationText: Database.Statement;
    getSession: Database.Statement;
    getInternalSdkExecution: Database.Statement;
    listSessions: Database.Statement;
    listSessionsLimited: Database.Statement;
    markInactive: Database.Statement;
    hide: Database.Statement;
    recordUsage: Database.Statement;
    updateLastSpeaker: Database.Statement;
    getAttentionSessions: Database.Statement;
    setSessionState: Database.Statement;
    getSessionState: Database.Statement;
  };

  /** Original ordinary command in this session's existing admission ledger. */
  getOrdinaryInitialCommandId(sessionId: string): string | undefined {
    return (
      this.db!.prepare(
        'SELECT client_msg_id FROM send_commands WHERE session_id=? AND ordinary_admission IS NOT NULL ORDER BY rowid LIMIT 1',
      ).get(sessionId) as { client_msg_id: string } | undefined
    )?.client_msg_id;
  }

  getSendCommand(clientMsgId: string): SendCommandReceipt | undefined {
    const row = this.#statement('SELECT * FROM send_commands WHERE client_msg_id = ?').get(
      clientMsgId,
    ) as
      | { client_msg_id: string; session_id: string; payload: string; error: string | null }
      | undefined;
    return (
      row && {
        clientMsgId: row.client_msg_id,
        sessionId: row.session_id || null,
        payload: JSON.parse(row.payload),
        error: row.error,
      }
    );
  }

  hasRecentSendCommandForSession(sessionId: string, since: number): boolean {
    return !!this.db!.prepare(
      `SELECT 1 FROM send_commands
         WHERE session_id = ? AND error IS NULL AND created_at >= ?
         LIMIT 1`,
    ).get(sessionId, since);
  }

  /** Synchronous insert before dispatch: retries can never allocate another session. */
  insertSendCommand(
    clientMsgId: string,
    sessionId: string,
    payload: Record<string, unknown>,
  ): void {
    this.assertConversationIdentity(sessionId);
    this.db!.transaction(() => {
      this.assertClientCommandNotWithdrawn(clientMsgId);
      this.removals.assertAdmissible(sessionId);
      this.deployment.assertAdmission(sessionId, clientMsgId);
      if (this.userSteering.hasRequest(clientMsgId))
        throw Error('Identity belongs to a user correction');
      this.contextTransitions.retainCommand(
        {
          sessionId,
          commandId: clientMsgId,
          requestFingerprint: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
        },
        this.preparedContextEpoch(sessionId),
      );
      this.db!.prepare(
        'INSERT INTO send_commands (client_msg_id, session_id, payload) VALUES (?, ?, ?)',
      ).run(clientMsgId, sessionId, JSON.stringify(payload));
    }).immediate();
  }

  prepareOrdinaryWorkspaceSession(...args: Parameters<OrdinaryWorkspaceSessionStore['prepare']>) {
    return this.ordinaryWorkspaceSessions.prepare(...args);
  }
  getOrdinaryWorkspaceSessionPreparation(operationId: string) {
    return this.ordinaryWorkspaceSessions.get(operationId);
  }
  getOrdinaryWorkspaceSessionPreparationForConversation(sessionId: string) {
    return this.ordinaryWorkspaceSessions.forConversation(sessionId);
  }
  getOrdinaryWorkspaceConversationSettings(sessionId: string) {
    return this.ordinaryWorkspaceSessions.settings(sessionId);
  }
  assertPreparedOrdinaryWorkspaceSession(
    ...args: Parameters<OrdinaryWorkspaceSessionStore['assert']>
  ) {
    return this.ordinaryWorkspaceSessions.assert(...args);
  }
  admitPreparedOrdinaryWorkspaceCommand(
    ...args: Parameters<OrdinaryWorkspaceSessionStore['admit']>
  ) {
    return this.ordinaryWorkspaceSessions.admit(...args);
  }

  /** Trusted workspace owner only: reservation/source/runtime fences precede this commit.
   * No command, event, native queue, execution admission or provider is created. */
  prepareOrdinarySession(
    meta: SessionUpsert,
    input: {
      allocationOperationId: string;
      preparationFingerprint: string;
      settings: CollaborationSettings;
      delegationAttemptId?: string;
    },
    /** Only a worker rotation's adoption (the repository custody owner has
     * already moved the workspace to this session) prepares a further session
     * on a workspace, recorded under its rotation launch identity. */
    options: { rotationAdoption?: { holder: string; predecessorSessionId: string } } = {},
  ): OrdinarySessionPreparationReceipt {
    const receipt = OrdinarySessionPreparationReceiptSchema.parse({
      version: 1,
      ...input,
      sessionId: meta.sessionId,
      workspaceId: meta.repositoryWorkspaceId,
      firstCommandId: null,
    });
    const account = AccountBindingSchema.parse(meta.accountBinding);
    if (
      !isDeepStrictEqual(receipt.settings.binding.account, {
        accountId: account.accountId,
        provider: account.provider,
        profileRevision: account.profileRevision,
      }) ||
      account.model !== receipt.settings.selection.model ||
      meta.selectedModel !== receipt.settings.selection.model ||
      meta.mode !== receipt.settings.selection.permission.mode ||
      (meta.reasoningEffort ?? null) !== receipt.settings.selection.thinking ||
      !meta.cwd
    )
      throw Error('Prepared ordinary settings do not match session');
    return this.db!.transaction(() => {
      const previous = this.getOrdinarySessionPreparation(input.allocationOperationId);
      if (previous) {
        if (!isDeepStrictEqual({ ...previous, firstCommandId: null }, receipt))
          throw Error('Prepared ordinary allocation cannot be replaced');
        this.assertPreparedOrdinaryMetadata(previous, meta);
        return previous;
      }
      if (
        !isDeepStrictEqual(
          receipt.settings.selection.permission,
          createOrdinaryFreshPermission(receipt.settings.selection.permission.mode),
        )
      )
        throw Error('Prepared ordinary allocation requires fresh permission');
      if (this.getSession(meta.sessionId) || this.getSendCommand(input.allocationOperationId))
        throw Error('Prepared ordinary allocation requires a new identity');
      this.createSessionWithRuntimeBinding(meta, receipt.settings.binding);
      // The schema refuses a second ordinary preparation of a workspace
      // (UNIQUE workspace_id) and a second adoption by one rotation launch.
      if (options.rotationAdoption) {
        // The predecessor's own adoption (if it got the tree that way) is
        // handed on by this insert; the holder trigger admits nothing else.
        this.db!.prepare(
          `UPDATE ordinary_session_adoptions SET state='released', released_by=?
            WHERE workspace_id=? AND session_id=? AND state='active'`,
        ).run(
          receipt.allocationOperationId,
          receipt.workspaceId,
          options.rotationAdoption.predecessorSessionId,
        );
        this.db!.prepare(
          `INSERT INTO ordinary_session_adoptions
            (operation_id, session_id, workspace_id, rotation_holder, predecessor_session_id,
              receipt, metadata)
            VALUES (?,?,?,?,?,?,?)`,
        ).run(
          receipt.allocationOperationId,
          receipt.sessionId,
          receipt.workspaceId,
          options.rotationAdoption.holder,
          options.rotationAdoption.predecessorSessionId,
          JSON.stringify(receipt),
          JSON.stringify(meta),
        );
      } else
        this.db!.prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)').run(
          receipt.allocationOperationId,
          receipt.sessionId,
          receipt.workspaceId,
          JSON.stringify(receipt),
          JSON.stringify(meta),
        );
      return receipt;
    }).immediate();
  }
  getOrdinarySessionPreparation(
    operationId: string,
  ): OrdinarySessionPreparationReceipt | undefined {
    const row = this.preparedSessionRow('operation_id', operationId);
    if (!row) return undefined;
    const raw = JSON.parse(row.receipt);
    if (raw?.version === 2) {
      OrdinarySessionPreparationReceiptV2Schema.parse(raw);
      return undefined;
    }
    return OrdinarySessionPreparationReceiptSchema.parse(raw);
  }
  private assertPreparedOrdinaryMetadata(
    receipt: OrdinarySessionPreparationReceipt,
    meta: SessionUpsert,
  ) {
    const row = this.preparedSessionRow('operation_id', receipt.allocationOperationId);
    const saved = row && (JSON.parse(row.metadata) as SessionUpsert | undefined);
    const session = this.getSession(receipt.sessionId);
    const snapshot = (value: SessionUpsert) => ({
      sessionId: value.sessionId,
      repositoryWorkspaceId: value.repositoryWorkspaceId,
      cwd: value.cwd,
      accountBinding: value.accountBinding,
      agentProfile: value.agentProfile,
      agentContext: value.agentContext,
      selectedModel: value.selectedModel,
      reasoningEffort: value.reasoningEffort ?? null,
      mode: value.mode,
    });
    if (
      !saved ||
      !session ||
      !isDeepStrictEqual(snapshot(saved), snapshot(meta)) ||
      !isDeepStrictEqual(snapshot(saved), snapshot(session)) ||
      !isDeepStrictEqual(this.getSessionRuntimeBinding(receipt.sessionId), receipt.settings.binding)
    )
      throw Error('Prepared ordinary session changed');
  }
  assertPreparedOrdinarySession(
    operationId: string,
    meta: SessionUpsert,
    binding: unknown,
    selection: OrdinaryLocalCommandSelection,
  ): OrdinarySessionPreparationReceipt {
    const receipt = this.getOrdinarySessionPreparation(operationId);
    if (
      !receipt ||
      receipt.sessionId !== meta.sessionId ||
      !isDeepStrictEqual(receipt.settings.binding, binding) ||
      !isDeepStrictEqual(receipt.settings.selection, selection)
    )
      throw Error('Original prepared ordinary session required');
    this.assertPreparedOrdinaryMetadata(receipt, meta);
    return receipt;
  }
  /** Explicit new-command transition; never continuation or legacy session adoption. */
  admitPreparedOrdinaryCommand(
    operationId: string,
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.db!.transaction(() => {
      const receipt = this.getOrdinarySessionPreparation(operationId);
      if (
        !receipt ||
        receipt.sessionId !== meta.sessionId ||
        !isDeepStrictEqual(receipt.settings.binding, binding) ||
        !isDeepStrictEqual(receipt.settings.selection, input.selection) ||
        (receipt.firstCommandId !== null && receipt.firstCommandId !== input.clientMsgId) ||
        input.clientMsgId === operationId
      )
        throw Error('Original prepared ordinary session required');
      this.assertPreparedOrdinaryMetadata(receipt, meta);
      const first = this.getOrdinaryInitialCommandId(meta.sessionId);
      if (first && first !== input.clientMsgId)
        throw Error('Prepared ordinary first command is frozen');
      const admitted = this.admitOrdinaryCommand(
        meta,
        binding,
        input,
        receipt.settings.binding.harness.implementation === 'claude-sdk'
          ? 'vertex'
          : receipt.settings.binding.execution.location === 'local'
            ? 'local'
            : 'openshell',
        operationId,
      );
      const table = this.preparedSessionRow('operation_id', operationId)!.table;
      const changed = this.db!.prepare(`UPDATE ${table} SET receipt=? WHERE operation_id=?`).run(
        JSON.stringify({ ...receipt, firstCommandId: input.clientMsgId }),
        operationId,
      );
      if (changed.changes !== 1) throw Error('Prepared ordinary receipt changed');
      return admitted;
    }).immediate();
  }

  /** Caller must independently authorize account/context and reserve the workspace.
   * Uses the existing global command and send ledgers; never launches a provider. */
  admitOrdinaryLocalCommand(
    meta: SessionUpsert,
    binding: unknown,
    input: {
      clientMsgId: string;
      requestFingerprint: string;
      selection: OrdinaryLocalCommandSelection;
      payload: Record<string, unknown>;
    },
  ): { duplicate: boolean; admission: OrdinaryLocalCommandAdmission } {
    return this.admitOrdinaryCommand(meta, binding, input, 'local');
  }

  admitOrdinaryLocalResponsesCommand(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryCommand(meta, binding, input, 'responses');
  }
  admitOrdinaryLocalResponsesContinuation(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryContinuation(meta, binding, input, 'responses');
  }
  getOrdinaryLocalResponsesCommandAdmission(clientMsgId: string) {
    const receipt = this.getOrdinaryCommandAdmission(clientMsgId);
    return receipt && ['responses', 'gemini'].includes(receipt.binding.harness.implementation)
      ? receipt
      : undefined;
  }
  claimOrdinaryLocalResponsesCommandDispatch(clientMsgId: string): boolean {
    if (!this.getOrdinaryLocalResponsesCommandAdmission(clientMsgId))
      throw Error('Ordinary Local Responses command required');
    return this.claimOrdinaryCommandDispatch(clientMsgId);
  }
  completeOrdinaryLocalResponsesCommand(clientMsgId: string): void {
    if (!this.getOrdinaryLocalResponsesCommandAdmission(clientMsgId))
      throw Error('Ordinary Local Responses command required');
    this.completeOrdinaryCommand(clientMsgId);
  }

  /** Original native SDK custody lives on the existing conversation row, never in public metadata. */
  retainOrdinaryLocalVertexCustody(value: unknown): OrdinaryLocalVertexCustody {
    const custody = OrdinaryLocalVertexCustodySchema.parse(value);
    this.db!.transaction(() => {
      const admission = this.getOrdinaryLocalVertexCommandAdmission(custody.initialCommandId);
      if (
        !admission ||
        this.getSendCommand(custody.initialCommandId)?.sessionId !== custody.sessionId ||
        admission.workspace.workspaceId !== custody.repositoryWorkspaceId ||
        admission.workspace.cwd !== custody.cwd ||
        !isDeepStrictEqual(admission.binding, custody.binding)
      )
        throw Error('Original SDK custody unavailable');
      const retained = this.getOrdinaryLocalVertexCustody(custody.sessionId);
      if (retained && !isDeepStrictEqual(retained, custody))
        throw Error('Original SDK custody is immutable');
      if (!retained)
        this.db!.prepare(
          'UPDATE sessions SET ordinary_local_vertex_custody=? WHERE session_id=?',
        ).run(JSON.stringify(custody), custody.sessionId);
    }).immediate();
    return structuredClone(custody);
  }
  getOrdinaryLocalVertexCustody(sessionId: string): OrdinaryLocalVertexCustody | undefined {
    const row = this.db!.prepare(
      'SELECT ordinary_local_vertex_custody FROM sessions WHERE session_id=?',
    ).get(sessionId) as { ordinary_local_vertex_custody: string | null } | undefined;
    if (!row?.ordinary_local_vertex_custody) return undefined;
    const custody = OrdinaryLocalVertexCustodySchema.parse(
      JSON.parse(row.ordinary_local_vertex_custody),
    );
    const binding = this.getSessionRuntimeBinding(sessionId);
    const meta = this.getSession(sessionId);
    if (
      !binding ||
      !meta ||
      custody.sessionId !== sessionId ||
      meta.cwd !== custody.cwd ||
      meta.repositoryWorkspaceId !== custody.repositoryWorkspaceId ||
      !isDeepStrictEqual(binding, custody.binding)
    )
      throw Error('Original SDK custody unavailable');
    return custody;
  }

  admitOrdinaryLocalVertexCommand(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryCommand(meta, binding, input, 'vertex');
  }
  admitOrdinaryLocalVertexContinuation(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryContinuation(meta, binding, input, 'vertex');
  }
  /** Existing send-ledger order is the durable native SDK FIFO; never replay uncertain entries. */
  ordinaryCommandPreview(commandId: string, sessionId: string): string | undefined {
    const row = this.db!.prepare(
      "SELECT substr(json_extract(payload,'$.text'),1,180) AS preview FROM send_commands WHERE client_msg_id=? AND session_id=?",
    ).get(commandId, sessionId) as { preview?: string } | undefined;
    return row?.preview;
  }
  getCancelledOrdinaryLocalVertexCommandIds(sessionId: string): string[] {
    return (
      this.db!.prepare(
        "SELECT client_msg_id FROM send_commands WHERE session_id=? AND error='Cancelled before SDK dispatch' ORDER BY rowid",
      ).all(sessionId) as Array<{ client_msg_id: string }>
    ).map((row) => row.client_msg_id);
  }
  cancelOrdinaryLocalVertexQueuedCommand(
    sessionId: string,
    commandId: string,
  ): 'cancelled' | 'not_queued' | 'not_found' {
    return this.db!.transaction(() => {
      const receipt = this.getSendCommand(commandId);
      if (!receipt || receipt.sessionId !== sessionId) return 'not_found';
      if (
        receipt.error ||
        this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state !== 'consumed' ||
        this.getExecutionAdmission(sessionId, commandId)
      )
        return 'not_queued';
      this.failSendCommand(commandId, 'Cancelled before SDK dispatch');
      const peer = this.agentCommunication.forCommand(commandId);
      if (peer?.message.recipientConversationId === sessionId)
        this.agentCommunication.recordForHost(peer.message.messageId, 'failed', 'cancelled');
      return 'cancelled';
    }).immediate();
  }
  beginOrdinaryLocalVertexCommandExecution(sessionId: string, commandId: string) {
    return this.db!.transaction(() => {
      const receipt = this.getSendCommand(commandId),
        admission = this.getOrdinaryLocalVertexCommandAdmission(commandId);
      if (
        !receipt ||
        receipt.sessionId !== sessionId ||
        receipt.error ||
        !admission ||
        !['uncertain', 'consumed'].includes(admission.state)
      )
        throw Error('Original SDK command unavailable');
      return this.beginExecution(sessionId, undefined, commandId, admission.requestFingerprint);
    }).immediate();
  }
  getPendingOrdinaryLocalVertexCommandIds(sessionId: string): string[] {
    this.assertConversationIdentity(sessionId);
    const rows = this.db!.prepare(
      'SELECT client_msg_id FROM send_commands WHERE session_id=? AND ordinary_admission IS NOT NULL AND error IS NULL ORDER BY rowid',
    ).all(sessionId) as Array<{ client_msg_id: string }>;
    return rows
      .filter(
        (row) =>
          this.getOrdinaryLocalVertexCommandAdmission(row.client_msg_id) &&
          this.getOrdinaryLocalVertexCommandAdmission(row.client_msg_id)?.state === 'consumed' &&
          !this.getExecutionAdmission(sessionId, row.client_msg_id),
      )
      .map((row) => row.client_msg_id);
  }
  getOrdinaryLocalVertexCommandAdmission(id: string) {
    const admission = this.getOrdinaryCommandAdmission(id);
    return admission?.binding.harness.implementation === 'claude-sdk'
      ? OrdinaryLocalVertexCommandAdmissionSchema.parse(admission)
      : undefined;
  }
  claimOrdinaryLocalVertexCommandDispatch(id: string) {
    if (!this.getOrdinaryLocalVertexCommandAdmission(id))
      throw Error('Ordinary Vertex command required');
    return this.claimOrdinaryCommandDispatch(id);
  }
  completeOrdinaryLocalVertexCommand(id: string) {
    if (!this.getOrdinaryLocalVertexCommandAdmission(id))
      throw Error('Ordinary Vertex command required');
    this.completeOrdinaryCommand(id);
  }

  admitOrdinaryOpenShellCommand(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryCommand(meta, binding, input, 'openshell');
  }

  private admitOrdinaryCommand(
    meta: SessionUpsert,
    binding: unknown,
    input: {
      clientMsgId: string;
      requestFingerprint: string;
      selection: OrdinaryLocalCommandSelection;
      payload: Record<string, unknown>;
    },
    location: 'local' | 'openshell' | 'responses' | 'vertex',
    preparationOperationId?: string,
  ): { duplicate: boolean; admission: OrdinaryLocalCommandAdmission } {
    this.removals.assertAdmissible(meta.sessionId);
    this.deployment.assertAdmission(meta.sessionId, input.clientMsgId);
    if (meta.ordinaryWorkspaceId != null) {
      if (!['local', 'openshell'].includes(location) || !preparationOperationId)
        throw Error('Ordinary workspace requires its original prepared local admission');
      this.ordinaryWorkspaceSessions.assert(preparationOperationId, meta, binding, input.selection);
    }
    const schema =
      location === 'vertex'
        ? OrdinaryLocalVertexCommandAdmissionSchema
        : location === 'responses'
          ? OrdinaryLocalResponsesCommandAdmissionSchema
          : location === 'local'
            ? OrdinaryLocalCommandAdmissionSchema
            : OrdinaryOpenShellCommandAdmissionSchema;
    const admission = schema.parse({
      version: 1,
      binding,
      workspace: { workspaceId: sessionWorkspaceId(meta), cwd: meta.cwd },
      selection: input.selection,
      requestFingerprint: input.requestFingerprint,
      state: 'reserved',
    });
    if (AccountBindingSchema.parse(meta.accountBinding).model !== admission.selection.model)
      throw new Error('Ordinary initial account model does not match command selection');
    return this.db!.transaction(() => {
      const existing = this.getSendCommand(input.clientMsgId);
      if (!existing && this.getSession(meta.sessionId) && !preparationOperationId)
        throw new Error('Ordinary guarded admission requires a new session');
      this.claimClientCommand(input.clientMsgId, input.requestFingerprint);
      this.createSessionWithRuntimeBinding(meta, admission.binding);
      if (existing) {
        const previous = this.getOrdinaryCommandAdmission(input.clientMsgId);
        if (
          !previous ||
          existing.sessionId !== meta.sessionId ||
          JSON.stringify({ ...previous, state: 'reserved' }) !== JSON.stringify(admission) ||
          JSON.stringify(existing.payload) !== JSON.stringify(input.payload)
        )
          throw new Error('Ordinary command admission identity cannot be replaced');
        return { duplicate: true, admission: previous };
      }
      this.insertSendCommand(input.clientMsgId, meta.sessionId, input.payload);
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify(admission),
        input.clientMsgId,
      );
      return { duplicate: false, admission };
    }).immediate();
  }

  /** A separately authorized future command on an already enrolled conversation.
   * The original receipt proves enrollment, never live dispatch authority. Model
   * and thinking belong to this receipt; no session metadata is rewritten here.
   */
  admitOrdinaryLocalContinuation(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryContinuation(meta, binding, input, 'local');
  }

  admitOrdinaryOpenShellContinuation(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
  ) {
    return this.admitOrdinaryContinuation(meta, binding, input, 'openshell');
  }

  /** Private operation-specific continuation. The native boundary independently
   * proves completed ACK/result and no queued work; the repository owner proves
   * actual materialization and current authority. Reserve uncertainty before its
   * cross-store CAS. A duplicate is observation only and MUST NOT repeat effects. */
  reservePreparedRepositoryContinuation(sessionId: string, raw: PreparedRepositoryTransition) {
    const transition = PreparedRepositoryTransitionSchema.parse(raw);
    const childCommandId = preparedRepositoryChildCommandId(sessionId, transition);
    return this.db!.transaction(() => {
      const session = this.getSession(sessionId);
      const source = this.getOrdinaryLocalCommandExecutionAdmission(transition.source.commandId);
      const send = this.getSendCommand(transition.source.commandId);
      const old = transition.oldWorkspace;
      if (
        !session ||
        !source ||
        source.state !== 'consumed' ||
        !send ||
        send.error ||
        send.sessionId !== sessionId ||
        source.workspace.workspaceId !== old.id ||
        source.workspace.cwd !== old.directory ||
        session.cwd !== old.directory ||
        (old.kind === 'ordinary'
          ? session.ordinaryWorkspaceId !== old.id || session.repositoryWorkspaceId != null
          : session.repositoryWorkspaceId !== old.id || session.ordinaryWorkspaceId != null) ||
        old.id === transition.newWorkspace.id ||
        old.directory === transition.newWorkspace.directory
      )
        throw Error('Prepared repository transition source unavailable');
      const sourcePrimary = source.preparedRepositoryTransition
        ? transition.source.commandId
        : source.preparedRepositoryPrimaryCommandId;
      if (sourcePrimary !== transition.priorPrimaryCommandId)
        throw Error('Prepared repository prior primary changed');
      if (transition.priorPrimaryCommandId) {
        const prior = this.readPreparedRepositoryTransition(transition.priorPrimaryCommandId);
        const priorSend = this.getSendCommand(transition.priorPrimaryCommandId);
        // Queued explicit input can precede this primary's send row. Its exact
        // persisted execution revision, rather than insertion order, proves
        // which committed primary actually owned that execution.
        const historical = this.readPreparedRepositorySourceExecution(
          transition.source.commandId,
          transition,
        );
        if (
          !isDeepStrictEqual(historical, source) ||
          priorSend?.sessionId !== sessionId ||
          priorSend.error ||
          prior.state !== 'consumed' ||
          !isDeepStrictEqual(prior.binding, source.binding) ||
          !isDeepStrictEqual(prior.workspace, source.workspace) ||
          !isDeepStrictEqual(prior.selection.agent, source.selection.agent) ||
          !isDeepStrictEqual(prior.selection.context, source.selection.context) ||
          !isDeepStrictEqual(prior.selection.permission, source.selection.permission)
        )
          throw Error('Prepared repository prior primary unavailable');
      } else if (
        this.db!.prepare(
          `SELECT 1 FROM send_commands WHERE session_id=? AND client_msg_id<>?
        AND json_extract(ordinary_admission,'$.preparedRepositoryTransition') IS NOT NULL LIMIT 1`,
        ).get(sessionId, childCommandId)
      )
        throw Error('Original prepared repository owner required');
      const payloadSource = z
        .object({
          text: z.string().min(1),
          systemPrompt: z.string(),
          intent: z.string().optional(),
        })
        .parse(send.payload);
      const payload = {
        text: "Continue only the unfinished original user-authorized task after the prepared repository became this conversation's primary workspace. Inspect retained results first. Do not repeat completed actions or retry uncertain effects. Keep the original account, task scope, permission, skill and mode limits.",
        systemPrompt: payloadSource.systemPrompt,
        intent: payloadSource.intent ?? payloadSource.text,
      };
      const requestFingerprint = `prepared-repository-v1:${createHash('sha256')
        .update(JSON.stringify([source.binding, transition, payload]))
        .digest('hex')}`;
      const admission = OrdinaryLocalCommandAdmissionSchema.parse({
        version: 1,
        binding: source.binding,
        selection: source.selection,
        workspace: {
          workspaceId: transition.newWorkspace.id,
          cwd: transition.newWorkspace.directory,
        },
        requestFingerprint,
        state: 'uncertain',
        preparedRepositoryTransition: transition,
      });
      const existing = this.getSendCommand(childCommandId);
      if (existing) {
        const order = this.db!.prepare(
          `SELECT 1 FROM send_commands child,send_commands source
          WHERE child.client_msg_id=? AND source.client_msg_id=? AND source.rowid<child.rowid
          AND NOT EXISTS (SELECT 1 FROM send_commands parent WHERE parent.client_msg_id=? AND parent.rowid>=child.rowid)`,
        ).get(
          childCommandId,
          transition.source.commandId,
          transition.priorPrimaryCommandId ?? null,
        );
        if (!order) throw Error('Prepared repository primary ancestor unavailable');
        const previous = this.readPreparedRepositoryTransition(childCommandId);
        if (
          existing.sessionId !== sessionId ||
          !isDeepStrictEqual({ ...previous, state: 'uncertain' }, admission) ||
          !isDeepStrictEqual(existing.payload, payload)
        )
          throw Error('Prepared repository continuation identity changed');
        if (previous.state === 'reserved') {
          this.assertOrdinaryContextCommand(sessionId, childCommandId);
          this.assertOrdinaryContextCommand(sessionId, transition.source.commandId);
          this.db!.prepare(
            'UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?',
          ).run(JSON.stringify(admission), childCommandId);
          return { fresh: true, childCommandId, admission, payload };
        }
        return { fresh: false, childCommandId, admission: previous, payload };
      }
      if (this.hasUncertainOrdinaryCommand(sessionId))
        throw Error('Prepared repository continuation requires reconciliation');
      this.assertOrdinaryContextCommand(sessionId, transition.source.commandId);
      this.claimClientCommand(childCommandId, requestFingerprint);
      this.insertSendCommand(childCommandId, sessionId, payload);
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify(admission),
        childCommandId,
      );
      return { fresh: true, childCommandId, admission, payload };
    }).immediate();
  }

  private readPreparedRepositoryTransition(commandId: string): OrdinaryLocalCommandAdmission {
    const row = this.#statement(
      'SELECT ordinary_admission FROM send_commands WHERE client_msg_id=?',
    ).get(commandId) as { ordinary_admission: string | null } | undefined;
    const admission = OrdinaryLocalCommandAdmissionSchema.parse(
      row?.ordinary_admission ? JSON.parse(row.ordinary_admission) : undefined,
    );
    if (
      !admission.preparedRepositoryTransition ||
      admission.workspace.workspaceId !== admission.preparedRepositoryTransition.newWorkspace.id ||
      admission.workspace.cwd !== admission.preparedRepositoryTransition.newWorkspace.directory
    )
      throw Error('Prepared repository transition receipt unavailable');
    return admission;
  }

  /** Private operation observation even while current metadata is still old.
   * Consumers must not confuse uncertainty or this descriptive row with a
   * current dispatch/adoption capability. */
  observePreparedRepositoryContinuation(commandId: string): OrdinaryLocalCommandAdmission {
    return this.readPreparedRepositoryTransition(commandId);
  }
  /** Immutable bootstrap-command observation under one exact existing private
   * transition. This never makes the original workspace current again. */
  observePreparedRepositoryBootstrapAdmission(
    childCommandId: string,
    bootstrapCommandId: string,
  ): OrdinaryLocalCommandAdmission {
    const read = (commandId: string, transition?: PreparedRepositoryTransition) => {
      const row = this.#statement(
        'SELECT rowid,session_id,error,ordinary_admission FROM send_commands WHERE client_msg_id=?',
      ).get(commandId) as
        | {
            rowid: number;
            session_id: string;
            error: string | null;
            ordinary_admission: string | null;
          }
        | undefined;
      if (!row || row.error || !row.ordinary_admission)
        throw Error('Original prepared repository bootstrap observation unavailable');
      const admission = transition
        ? this.readPreparedRepositorySourceExecution(commandId, transition)
        : OrdinaryLocalCommandAdmissionSchema.parse(JSON.parse(row.ordinary_admission));
      return { ...row, admission };
    };
    const original = read(bootstrapCommandId);
    let currentId = childCommandId;
    let current = read(childCommandId);
    if (original.admission.state !== 'consumed')
      throw Error('Original prepared repository bootstrap observation unavailable');
    // Follow only bounded, unique, earlier committed private primary records.
    // Explicit follow-ups keep their own immutable receipt; they cannot replace
    // the original bootstrap or enroll an unrelated workspace into this chain.
    for (let depth = 0; depth < 100; depth++) {
      const child = this.readPreparedRepositoryTransition(currentId);
      const transition = child.preparedRepositoryTransition!;
      if (
        current.session_id !== original.session_id ||
        current.rowid <= original.rowid ||
        (depth === 0
          ? !['uncertain', 'consumed'].includes(child.state)
          : child.state !== 'consumed') ||
        !isDeepStrictEqual(original.admission.binding, child.binding) ||
        !isDeepStrictEqual(original.admission.selection.agent, child.selection.agent) ||
        !isDeepStrictEqual(original.admission.selection.context, child.selection.context) ||
        !isDeepStrictEqual(original.admission.selection.permission, child.selection.permission)
      )
        throw Error('Original prepared repository bootstrap observation unavailable');
      const source = read(transition.source.commandId, transition);
      if (
        source.session_id !== original.session_id ||
        source.rowid >= current.rowid ||
        source.admission.state !== 'consumed' ||
        !isDeepStrictEqual(source.admission.binding, child.binding) ||
        !isDeepStrictEqual(source.admission.selection, child.selection) ||
        source.admission.workspace.workspaceId !== transition.oldWorkspace.id ||
        source.admission.workspace.cwd !== transition.oldWorkspace.directory
      )
        throw Error('Original prepared repository bootstrap observation unavailable');
      const prior = transition.priorPrimaryCommandId;
      const sourcePrimary = source.admission.preparedRepositoryTransition
        ? transition.source.commandId
        : source.admission.preparedRepositoryPrimaryCommandId;
      if (sourcePrimary !== prior)
        throw Error('Original prepared repository primary pointer changed');
      if (!prior) {
        const earlier = this.#statement(
          `SELECT 1 FROM send_commands WHERE session_id=? AND rowid<?
          AND json_extract(ordinary_admission,'$.preparedRepositoryTransition') IS NOT NULL LIMIT 1`,
        ).get(current.session_id, source.rowid);
        if (
          earlier ||
          original.admission.workspace.workspaceId !== transition.oldWorkspace.id ||
          original.admission.workspace.cwd !== transition.oldWorkspace.directory
        )
          throw Error('Original prepared repository bootstrap ancestry unavailable');
        return original.admission;
      }
      const parent = read(prior);
      if (
        parent.rowid >= current.rowid ||
        parent.session_id !== original.session_id ||
        parent.admission.state !== 'consumed' ||
        parent.admission.workspace.workspaceId !== transition.oldWorkspace.id ||
        parent.admission.workspace.cwd !== transition.oldWorkspace.directory
      )
        throw Error('Original prepared repository primary ancestor unavailable');
      currentId = prior;
      current = parent;
    }
    throw Error('Original prepared repository bootstrap lineage exceeds bound');
  }
  /** Historical bridge for a fresh resume before the first custody transfer.
   * Verify the canonical source chain first, then prove the resume was admitted
   * between the same old owner and its outgoing transition. No current grant. */
  observePreparedRepositoryResumedBootstrapAdmission(
    childCommandId: string,
    bootstrapCommandId: string,
  ): OrdinaryLocalCommandAdmission {
    try {
      // A resumed runtime can prepare a repository in a later explicit message.
      // Its earlier bootstrap is already covered by the canonical ancestry check.
      return this.observePreparedRepositoryBootstrapAdmission(childCommandId, bootstrapCommandId);
    } catch {
      // A cold resume after a failed transfer can be newer than the retained
      // child row. Qualify that historical bridge separately below.
    }
    const read = (id: string) => {
      const row = this.#statement(
        'SELECT rowid,session_id,error,ordinary_admission FROM send_commands WHERE client_msg_id=?',
      ).get(id) as
        | {
            rowid: number;
            session_id: string;
            error: string | null;
            ordinary_admission: string | null;
          }
        | undefined;
      if (!row || row.error || !row.ordinary_admission)
        throw Error('Resumed prepared repository bootstrap unavailable');
      return {
        ...row,
        admission: OrdinaryLocalCommandAdmissionSchema.parse(JSON.parse(row.ordinary_admission)),
      };
    };
    const bootstrap = read(bootstrapCommandId);
    const top = read(childCommandId);
    let currentId = childCommandId;
    let rootCommand: string | undefined;
    let matched = false;
    for (let depth = 0; depth < 100; depth++) {
      const transition =
        this.readPreparedRepositoryTransition(currentId).preparedRepositoryTransition!;
      const lower = read(transition.priorPrimaryCommandId ?? transition.source.commandId);
      if (
        currentId !== bootstrapCommandId &&
        lower.rowid < bootstrap.rowid &&
        bootstrap.admission.workspace.workspaceId === transition.oldWorkspace.id &&
        bootstrap.admission.workspace.cwd === transition.oldWorkspace.directory &&
        bootstrap.admission.preparedRepositoryPrimaryCommandId === transition.priorPrimaryCommandId
      )
        matched = true;
      if (!transition.priorPrimaryCommandId) {
        rootCommand = transition.source.commandId;
        break;
      }
      currentId = transition.priorPrimaryCommandId;
    }
    if (!rootCommand) throw Error('Resumed prepared repository lineage unavailable');
    const root = this.observePreparedRepositoryBootstrapAdmission(childCommandId, rootCommand);
    if (rootCommand === bootstrapCommandId) return root;
    if (
      !matched ||
      bootstrap.admission.state !== 'consumed' ||
      bootstrap.admission.preparedRepositoryTransition ||
      bootstrap.session_id !== top.session_id ||
      !isDeepStrictEqual(bootstrap.admission.binding, top.admission.binding) ||
      !isDeepStrictEqual(bootstrap.admission.selection.agent, top.admission.selection.agent) ||
      !isDeepStrictEqual(bootstrap.admission.selection.context, top.admission.selection.context) ||
      !isDeepStrictEqual(
        bootstrap.admission.selection.permission,
        top.admission.selection.permission,
      )
    )
      throw Error('Resumed prepared repository bootstrap boundary changed');
    const freeze = <T>(value: T): T => {
      if (value && typeof value === 'object') {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    return freeze(bootstrap.admission);
  }
  /** Private historical observation for a fresh cold bootstrap enrolled under
   * an independently verified consumed primary. No current custody or grant is
   * inferred here; the original first-origin observer remains strict. */
  observePreparedRepositoryColdBootstrapAdmission(
    childCommandId: string,
    coldBootstrapCommandId: string,
    consumedPrimaryAnchorCommandId: string,
  ): OrdinaryLocalCommandAdmission {
    const refuse = () => Error('Qualified cold bootstrap observation unavailable');
    const read = (id: string) => {
      const row = this.#statement(
        'SELECT rowid,session_id,error,ordinary_admission FROM send_commands WHERE client_msg_id=?',
      ).get(id) as
        | {
            rowid: number;
            session_id: string;
            error: string | null;
            ordinary_admission: string | null;
          }
        | undefined;
      if (!row || row.error || !row.ordinary_admission) throw refuse();
      return {
        ...row,
        admission: OrdinaryLocalCommandAdmissionSchema.parse(JSON.parse(row.ordinary_admission)),
      };
    };
    const bootstrap = read(coldBootstrapCommandId);
    const anchor = read(consumedPrimaryAnchorCommandId);
    const top = read(childCommandId);
    // Explicit input held across the handoff precedes its anchor. Its immutable
    // send remains in the old workspace; only the exact persisted execution
    // revision can join that input to this cold bootstrap's workspace.
    const rebound = bootstrap.rowid <= anchor.rowid;
    if (rebound)
      bootstrap.admission = this.readPreparedRepositoryCommandExecutionEvidence(
        coldBootstrapCommandId,
        consumedPrimaryAnchorCommandId,
      );
    if (
      bootstrap.admission.state !== 'consumed' ||
      bootstrap.admission.preparedRepositoryTransition ||
      bootstrap.admission.preparedRepositoryPrimaryCommandId !== consumedPrimaryAnchorCommandId ||
      anchor.admission.state !== 'consumed' ||
      !anchor.admission.preparedRepositoryTransition ||
      (childCommandId !== consumedPrimaryAnchorCommandId && top.rowid <= bootstrap.rowid) ||
      bootstrap.session_id !== anchor.session_id ||
      bootstrap.session_id !== top.session_id ||
      !isDeepStrictEqual(bootstrap.admission.workspace, anchor.admission.workspace) ||
      !isDeepStrictEqual(bootstrap.admission.binding, top.admission.binding) ||
      !isDeepStrictEqual(bootstrap.admission.selection.agent, top.admission.selection.agent) ||
      !isDeepStrictEqual(bootstrap.admission.selection.context, top.admission.selection.context) ||
      !isDeepStrictEqual(
        bootstrap.admission.selection.permission,
        top.admission.selection.permission,
      )
    )
      throw refuse();
    let id = childCommandId;
    let found = false;
    for (let depth = 0; depth < 100; depth++) {
      const current = this.readPreparedRepositoryTransition(id);
      if (id === consumedPrimaryAnchorCommandId) found = true;
      const transition = current.preparedRepositoryTransition!;
      if (!transition.priorPrimaryCommandId) {
        if (!found) throw refuse();
        // This validates the ENTIRE unique decreasing ancestry, exact source
        // receipts and true root, including ancestors preceding the cold owner.
        this.observePreparedRepositoryBootstrapAdmission(
          childCommandId,
          transition.source.commandId,
        );
        const freeze = <T>(value: T): T => {
          if (value && typeof value === 'object') {
            for (const nested of Object.values(value)) freeze(nested);
            Object.freeze(value);
          }
          return value;
        };
        return freeze(bootstrap.admission);
      }
      id = transition.priorPrimaryCommandId;
    }
    throw refuse();
  }
  /** Preserve partial adoption, including a queued native row after a thrown
   * enqueue return. No cold resume or generic dispatch can infer permission. */
  markPreparedRepositoryContinuationUncertain(commandId: string): void {
    this.db!.transaction(() => {
      const admission = this.readPreparedRepositoryTransition(commandId);
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify({ ...admission, state: 'uncertain' }),
        commandId,
      );
    }).immediate();
  }
  /** Append execution binding for held explicit input; the original send and
   * its admission remain immutable evidence. Current native/admission owners
   * independently verify queue membership, policy and claim authority. */
  rebindPreparedRepositoryQueuedCommands(
    sessionId: string,
    transitionId: string,
    rawTransition: PreparedRepositoryTransition,
    commandIds: readonly string[],
  ): void {
    const transition = PreparedRepositoryTransitionSchema.parse(rawTransition);
    this.db!.transaction(() => {
      const primary = this.readPreparedRepositoryTransition(transitionId);
      const session = this.getSession(sessionId);
      if (
        !isDeepStrictEqual(primary.preparedRepositoryTransition, transition) ||
        !['uncertain', 'consumed'].includes(primary.state) ||
        this.getSendCommand(transitionId)?.sessionId !== sessionId ||
        session?.cwd !== transition.newWorkspace.directory ||
        session.repositoryWorkspaceId !== transition.newWorkspace.id
      )
        throw Error('Prepared repository execution revision unavailable');
      for (const commandId of [...new Set(commandIds)]) {
        const historical = this.getPreparedRepositoryCommandAdmissionEvidence(
          commandId,
          transitionId,
        );
        const latest = this.db!.prepare(
          'SELECT execution_admission FROM ordinary_execution_admissions WHERE command_id=? ORDER BY revision DESC LIMIT 1',
        ).get(commandId) as { execution_admission: string } | undefined;
        const existing = latest
          ? OrdinaryLocalCommandAdmissionSchema.parse(JSON.parse(latest.execution_admission))
          : historical;
        const send = this.getSendCommand(commandId);
        if (
          !historical ||
          !existing ||
          existing.state !== 'consumed' ||
          !send ||
          send.error ||
          send.sessionId !== sessionId ||
          commandId === transitionId ||
          !isDeepStrictEqual(existing.binding, primary.binding) ||
          !isDeepStrictEqual(existing.selection.agent, primary.selection.agent) ||
          !isDeepStrictEqual(existing.selection.context, primary.selection.context) ||
          !isDeepStrictEqual(existing.selection.permission, primary.selection.permission)
        )
          throw Error('Prepared repository queued admission unavailable');
        const oldWorkspace = {
          workspaceId: transition.oldWorkspace.id,
          cwd: transition.oldWorkspace.directory,
        };
        const newWorkspace = {
          workspaceId: transition.newWorkspace.id,
          cwd: transition.newWorkspace.directory,
        };
        if (isDeepStrictEqual(existing.workspace, newWorkspace)) {
          if (existing.preparedRepositoryPrimaryCommandId !== transitionId)
            throw Error('Prepared repository execution revision changed');
          continue;
        }
        if (!isDeepStrictEqual(existing.workspace, oldWorkspace))
          throw Error('Prepared repository queued workspace changed');
        const execution = OrdinaryLocalCommandAdmissionSchema.parse({
          ...existing,
          workspace: newWorkspace,
          preparedRepositoryPrimaryCommandId: transitionId,
          requestFingerprint: `prepared-execution:${createHash('sha256')
            .update(JSON.stringify([historical.requestFingerprint, transitionId, newWorkspace]))
            .digest('hex')}`,
        });
        this.db!.prepare(
          'INSERT INTO ordinary_execution_admissions(command_id,transition_id,original_admission,execution_admission) VALUES (?,?,?,?)',
        ).run(commandId, transitionId, JSON.stringify(historical), JSON.stringify(execution));
      }
    }).immediate();
  }
  getPreparedRepositoryCommandAdmissionEvidence(
    commandId: string,
    transitionId: string,
  ): OrdinaryLocalCommandAdmission {
    const primary = this.readPreparedRepositoryTransition(transitionId);
    const transition = primary.preparedRepositoryTransition!;
    const send = this.getSendCommand(commandId);
    const anchor = this.getSendCommand(transitionId);
    const row = this.#statement(
      'SELECT rowid,ordinary_admission FROM send_commands WHERE client_msg_id=?',
    ).get(commandId) as { rowid: number; ordinary_admission: string | null } | undefined;
    const original = OrdinaryLocalCommandAdmissionSchema.parse(
      row?.ordinary_admission ? JSON.parse(row.ordinary_admission) : undefined,
    );
    if (
      !send ||
      send.error ||
      send.sessionId !== anchor?.sessionId ||
      original.state !== 'consumed' ||
      !isDeepStrictEqual(original.binding, primary.binding) ||
      !isDeepStrictEqual(original.selection.agent, primary.selection.agent) ||
      !isDeepStrictEqual(original.selection.context, primary.selection.context) ||
      !isDeepStrictEqual(original.selection.permission, primary.selection.permission)
    )
      throw Error('Original prepared repository command evidence unavailable');
    if (original.preparedRepositoryPrimaryCommandId) {
      const originalPrimary = this.#statement(
        'SELECT rowid,session_id FROM send_commands WHERE client_msg_id=?',
      ).get(original.preparedRepositoryPrimaryCommandId) as
        { rowid: number; session_id: string } | undefined;
      // An execution revision can move held input forward. It cannot rewrite
      // which primary already existed when that input was originally admitted.
      if (
        !row ||
        !originalPrimary ||
        originalPrimary.session_id !== send.sessionId ||
        originalPrimary.rowid >= row.rowid
      )
        throw Error('Original prepared repository primary insertion order changed');
    }
    // The caller's exact transition, rather than mutable session cwd, selects
    // historical evidence. This is observation only, never execution admission.
    if (commandId === transitionId || !transition.oldWorkspace.id)
      throw Error('Prepared repository command evidence identity changed');
    return original;
  }
  getOrdinaryLocalCommandExecutionAdmission(
    commandId: string,
  ): OrdinaryLocalCommandAdmission | undefined {
    const row = this.#statement(
      `SELECT execution.transition_id,source.session_id FROM ordinary_execution_admissions execution
      LEFT JOIN send_commands source ON source.client_msg_id=execution.command_id
      WHERE execution.command_id=? ORDER BY execution.revision DESC LIMIT 1`,
    ).get(commandId) as { transition_id: string; session_id: string | null } | undefined;
    if (!row) return this.getOrdinaryLocalCommandAdmission(commandId);
    const execution = this.readPreparedRepositoryCommandExecutionEvidence(
      commandId,
      row.transition_id,
    );
    const session = row.session_id ? this.getSession(row.session_id) : undefined;
    if (
      !session ||
      !isDeepStrictEqual(this.getSessionRuntimeBinding(session.sessionId), execution.binding) ||
      sessionWorkspaceId(session) !== execution.workspace.workspaceId ||
      session.cwd !== execution.workspace.cwd
    )
      throw Error('Explicit command execution selection changed');
    return execution;
  }
  /** Live execution selection. Original input and current execution remain
   * distinct; non-local adapters retain their existing admission contract. */
  getOrdinaryCommandExecutionAdmission(
    commandId: string,
  ): OrdinaryLocalCommandAdmission | undefined {
    const send = this.getSendCommand(commandId);
    const runtime = send?.sessionId && this.getSessionRuntimeBinding(send.sessionId);
    return runtime &&
      runtime.harness.implementation === 'codex' &&
      runtime.execution.location === 'local'
      ? this.getOrdinaryLocalCommandExecutionAdmission(commandId)
      : this.getOrdinaryCommandAdmission(commandId);
  }
  /** Immutable execution evidence for provenance, never current authority.
   * A pinned fingerprint selects an exact retained revision, independently of
   * today's workspace. Legacy unpinned sources require an unambiguous revision. */
  readOrdinaryCommandExecutionEvidence(
    commandId: string,
    fingerprint?: string,
  ): OrdinaryLocalCommandAdmission | undefined {
    const row = this.db!.prepare(
      'SELECT session_id,ordinary_admission FROM send_commands WHERE client_msg_id=?',
    ).get(commandId) as { session_id: string; ordinary_admission: string | null } | undefined;
    if (!row?.ordinary_admission) return undefined;
    const original = this.decodeOrdinaryCommandAdmission(JSON.parse(row.ordinary_admission));
    if (!isDeepStrictEqual(this.getSessionRuntimeBinding(row.session_id), original.binding))
      throw Error('Historical command runtime identity changed');
    if (fingerprint !== undefined && original.requestFingerprint === fingerprint) return original;
    const revisions = this.db!.prepare(
      `SELECT transition_id FROM ordinary_execution_admissions WHERE command_id=?
      AND (? IS NULL OR json_extract(execution_admission,'$.requestFingerprint')=?) ORDER BY revision DESC LIMIT 2`,
    ).all(commandId, fingerprint ?? null, fingerprint ?? null) as Array<{ transition_id: string }>;
    if (fingerprint === undefined && revisions.length === 0) return original;
    if (revisions.length !== 1) throw new OrdinaryExecutionEvidenceUnavailable();
    const execution = this.readPreparedRepositoryCommandExecutionEvidence(
      commandId,
      revisions[0].transition_id,
    );
    if (fingerprint !== undefined && execution.requestFingerprint !== fingerprint)
      throw Error('Historical execution fingerprint changed');
    return execution;
  }
  /** Bounded owner observation for one synchronous admission comparison. No
   * callback executes inside this read transaction, and no result grants later
   * authority: every independent effect/await must observe the store again. */
  observeOrdinaryLocalCommandAuthority(sessionId: string, commandId: string) {
    return this.db!.transaction(() => ({
      ...this.sessionMetadata.observeSessionOwnership(sessionId),
      receipt: this.getOrdinaryLocalCommandExecutionAdmission(commandId),
      send: this.getSendCommand(commandId),
      roleEvents: this.getOrdinaryContributorContextEvents(sessionId),
    }))();
  }
  /** Read-only routing identity for retained explicit input under an adopted
   * primary. The original wire namespace stays distinct from execution custody.
   * This observation grants neither recovery nor native dispatch authority. */
  observePreparedRepositoryCommandRouting(commandId: string, historicalOnly = false) {
    const refuse = () => Error('Retained command workspace lineage unavailable');
    const read = (id: string) => {
      const row = this.#statement(
        'SELECT rowid,session_id,error,ordinary_admission FROM send_commands WHERE client_msg_id=?',
      ).get(id) as
        | {
            rowid: number;
            session_id: string;
            error: string | null;
            ordinary_admission: string | null;
          }
        | undefined;
      if (!row || row.error || !row.ordinary_admission) throw refuse();
      return {
        ...row,
        admission: OrdinaryLocalCommandAdmissionSchema.parse(JSON.parse(row.ordinary_admission)),
      };
    };
    const row = this.#statement(
      'SELECT ordinary_admission FROM send_commands WHERE client_msg_id=?',
    ).get(commandId) as { ordinary_admission: string | null } | undefined;
    if (!row?.ordinary_admission) return undefined;
    const original = read(commandId);
    if (original.admission.preparedRepositoryTransition) return undefined;
    const session = this.getSession(original.session_id);
    if (!session?.repositoryWorkspaceId) {
      if (original.admission.preparedRepositoryPrimaryCommandId) throw refuse();
      return undefined;
    }
    const anchors = this.db!.prepare(
      `SELECT client_msg_id FROM send_commands WHERE session_id=?
      AND json_extract(ordinary_admission,'$.preparedRepositoryTransition.newWorkspace.id')=?
      AND json_extract(ordinary_admission,'$.preparedRepositoryTransition.newWorkspace.directory')=? ORDER BY rowid DESC LIMIT 1`,
    ).all(original.session_id, session.repositoryWorkspaceId, session.cwd) as Array<{
      client_msg_id: string;
    }>;
    if (!anchors.length) {
      if (original.admission.preparedRepositoryPrimaryCommandId) throw refuse();
      return undefined;
    }
    const primaryId = anchors[0].client_msg_id;
    const top = read(primaryId);
    const execution =
      historicalOnly && original.admission.state === 'consumed'
        ? undefined
        : this.getOrdinaryLocalCommandExecutionAdmission(commandId);
    if (execution && execution.preparedRepositoryPrimaryCommandId !== primaryId) throw refuse();
    if (
      !['uncertain', 'consumed'].includes(original.admission.state) ||
      original.admission.preparedRepositoryTransition ||
      (original.admission.state === 'uncertain' &&
        !isDeepStrictEqual(original.admission, execution))
    )
      throw refuse();
    if (execution && !isDeepStrictEqual(top.admission.workspace, execution.workspace))
      throw refuse();
    let id = primaryId;
    let outgoingRowid: number | undefined;
    let kind: 'ordinary' | 'repository' | undefined;
    for (let depth = 0; depth < 100; depth++) {
      const row = read(id);
      const transition = row.admission.preparedRepositoryTransition;
      if (
        !transition ||
        row.admission.state !== 'consumed' ||
        row.session_id !== original.session_id ||
        !isDeepStrictEqual(row.admission.binding, original.admission.binding) ||
        !isDeepStrictEqual(row.admission.selection.agent, original.admission.selection.agent) ||
        !isDeepStrictEqual(row.admission.selection.context, original.admission.selection.context) ||
        !isDeepStrictEqual(
          row.admission.selection.permission,
          original.admission.selection.permission,
        )
      )
        throw refuse();
      if (id === original.admission.preparedRepositoryPrimaryCommandId) {
        if (
          row.rowid >= original.rowid ||
          (outgoingRowid !== undefined && original.rowid >= outgoingRowid) ||
          !isDeepStrictEqual(row.admission.workspace, original.admission.workspace)
        )
          throw refuse();
        kind = 'repository';
      }
      if (!transition.priorPrimaryCommandId) {
        // Validate every decreasing ancestor and its exact original root, not
        // merely the latest transition's old workspace.
        this.observePreparedRepositoryBootstrapAdmission(primaryId, transition.source.commandId);
        if (!original.admission.preparedRepositoryPrimaryCommandId) {
          if (
            original.rowid >= row.rowid ||
            original.admission.workspace.workspaceId !== transition.oldWorkspace.id ||
            original.admission.workspace.cwd !== transition.oldWorkspace.directory
          )
            throw refuse();
          kind = transition.oldWorkspace.kind;
        }
        if (!kind) throw refuse();
        const result = {
          primaryCommandId: primaryId,
          original: { kind, ...original.admission.workspace },
          execution: { kind: 'repository' as const, ...top.admission.workspace },
          originalAdmission: original.admission,
          executionAdmission: execution,
        };
        const freeze = <T>(value: T): T => {
          if (value && typeof value === 'object') {
            for (const nested of Object.values(value)) freeze(nested);
            Object.freeze(value);
          }
          return value;
        };
        return freeze(result);
      }
      outgoingRowid = row.rowid;
      id = transition.priorPrimaryCommandId;
    }
    throw refuse();
  }
  /** Exact historical execution lineage; observation never supplies a live
   * native, physical-workspace or operator owner. */
  private readPreparedRepositoryCommandExecutionEvidence(
    commandId: string,
    transitionId: string,
  ): OrdinaryLocalCommandAdmission {
    const row = this.#statement(
      'SELECT original_admission,execution_admission FROM ordinary_execution_admissions WHERE command_id=? AND transition_id=? ORDER BY revision DESC LIMIT 1',
    ).get(commandId, transitionId) as
      { original_admission: string; execution_admission: string } | undefined;
    if (!row) throw Error('Explicit command execution revision unavailable');
    const original = this.getPreparedRepositoryCommandAdmissionEvidence(commandId, transitionId);
    const transition =
      this.readPreparedRepositoryTransition(transitionId).preparedRepositoryTransition!;
    const workspace = {
      workspaceId: transition.newWorkspace.id,
      cwd: transition.newWorkspace.directory,
    };
    const expected = OrdinaryLocalCommandAdmissionSchema.parse({
      ...original,
      workspace,
      preparedRepositoryPrimaryCommandId: transitionId,
      requestFingerprint: `prepared-execution:${createHash('sha256')
        .update(JSON.stringify([original.requestFingerprint, transitionId, workspace]))
        .digest('hex')}`,
    });
    const execution = OrdinaryLocalCommandAdmissionSchema.parse(
      JSON.parse(row.execution_admission),
    );
    if (
      !isDeepStrictEqual(JSON.parse(row.original_admission), original) ||
      !isDeepStrictEqual(execution, expected)
    )
      throw Error('Original explicit command execution lineage changed');
    return execution;
  }
  /** Subsequent explicit commands use only a committed operation-specific
   * primary. The generic first-origin workspace equality remains unchanged. */
  admitPreparedRepositoryPrimaryContinuation(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
    primaryCommandId: string,
  ) {
    const primary = this.getOrdinaryLocalCommandAdmission(primaryCommandId);
    if (
      !primary?.preparedRepositoryTransition ||
      primary.state !== 'consumed' ||
      this.getSendCommand(primaryCommandId)?.sessionId !== meta.sessionId
    )
      throw Error('Committed prepared repository primary required');
    this.getPreparedRepositorySourceAdmission(primaryCommandId);
    return this.admitOrdinaryContinuation(meta, binding, input, 'local', primaryCommandId);
  }

  /** Private current-primary identity for a newly submitted stale-view command.
   * This is distinct from the insertion-ordered held-command history. */
  preparedRepositoryWireTarget(
    sessionId: string,
    requestedWorkspaceId: string,
    primaryCommandId: string,
  ) {
    const target = this.readPreparedRepositoryWireTarget(
      sessionId,
      requestedWorkspaceId,
      primaryCommandId,
    );
    const session = this.getSession(sessionId);
    if (
      !session ||
      session.repositoryWorkspaceId !== target.executionWorkspace.workspaceId ||
      session.ordinaryWorkspaceId != null ||
      session.cwd !== target.executionWorkspace.cwd ||
      !isDeepStrictEqual(this.getSessionRuntimeBinding(sessionId), target.binding)
    )
      throw Error('Post-adoption wire target is not current');
    return target;
  }

  private readPreparedRepositoryWireTarget(
    sessionId: string,
    requestedWorkspaceId: string,
    primaryCommandId: string,
  ): PreparedRepositoryWireTarget {
    const primary = this.readPreparedRepositoryTransition(primaryCommandId);
    if (
      primary.state !== 'consumed' ||
      this.getSendCommand(primaryCommandId)?.sessionId !== sessionId
    )
      throw Error('Committed post-adoption primary required');
    const transitions: PreparedRepositoryTransition[] = [];
    let current = primaryCommandId;
    let requested: PreparedRepositoryTransition['oldWorkspace'] | undefined;
    for (let depth = 0; depth < 100; depth++) {
      const admission = this.readPreparedRepositoryTransition(current);
      const transition = admission.preparedRepositoryTransition!;
      if (admission.state !== 'consumed' || this.getSendCommand(current)?.sessionId !== sessionId)
        throw Error('Post-adoption wire ancestry changed');
      transitions.push(transition);
      if (
        transition.oldWorkspace.kind === 'repository' &&
        transition.oldWorkspace.id === requestedWorkspaceId
      )
        requested = transition.oldWorkspace;
      if (!transition.priorPrimaryCommandId) {
        this.observePreparedRepositoryBootstrapAdmission(
          primaryCommandId,
          transition.source.commandId,
        );
        if (!requested || primary.workspace.workspaceId === requestedWorkspaceId)
          throw Error('Post-adoption wire workspace is not an ancestor');
        return PreparedRepositoryWireTargetSchema.parse({
          kind: 'post-adoption-explicit-v1',
          sessionId,
          primaryCommandId,
          requestedWorkspace: { workspaceId: requested.id, cwd: requested.directory },
          executionWorkspace: primary.workspace,
          binding: primary.binding,
          agent: primary.selection.agent,
          context: primary.selection.context,
          permission: primary.selection.permission,
          lineageFingerprint: createHash('sha256')
            .update(JSON.stringify(transitions))
            .digest('hex'),
        });
      }
      current = transition.priorPrimaryCommandId;
    }
    throw Error('Post-adoption wire ancestry exceeds bound');
  }

  /** Server composition only. The wire never supplies this callback/context.
   * One exact continuation can consume it once; it cannot authorize nested work. */
  withOrdinaryCommandWireAdmission<T>(
    scope: OrdinaryCommandWireScope,
    assertCurrentSync: () => void,
    action: () => Promise<T>,
  ): Promise<T> {
    const enclosing = this.ordinaryWireAdmission.getStore();
    if (enclosing && (!enclosing.used || enclosing.scope.commandId === scope.commandId))
      throw Error('Nested ordinary wire admission unavailable');
    const frozen = OrdinaryCommandWireScopeSchema.parse(scope);
    return this.ordinaryWireAdmission.run(
      { scope: frozen, assertCurrentSync, used: false },
      action,
    );
  }

  /** Private HTTP admission context only; normal catalog choice checks still run. */
  qualifiesOrdinaryCommandCapability(commandId: string, revision: string): boolean {
    const wire = this.ordinaryWireAdmission.getStore();
    if (
      !wire ||
      wire.used ||
      !wire.scope.bridge ||
      wire.scope.commandId !== commandId ||
      wire.scope.historicalCapabilityRevision !== revision
    )
      return false;
    const checked: unknown = wire.assertCurrentSync();
    if (checked !== undefined) {
      if (checked instanceof Promise) void checked.catch(() => {});
      throw Error('Synchronous ordinary wire owner required');
    }
    return true;
  }

  /** Read-only exact-wire observation. It cannot create an admission bridge. */
  observePostAdoptionWireAdmission(commandId: string, wireFingerprint: string) {
    const row = this.db!.prepare(
      'SELECT evidence,execution_admission,payload_fingerprint FROM ordinary_post_adoption_wire_admissions WHERE command_id=?',
    ).get(commandId) as
      { evidence: string; execution_admission: string; payload_fingerprint: string } | undefined;
    if (!row) return undefined;
    const evidence = OrdinaryCommandWireScopeSchema.parse(JSON.parse(row.evidence));
    if (
      !evidence.bridge ||
      evidence.commandId !== commandId ||
      evidence.wireFingerprint !== wireFingerprint
    )
      throw Error('Original post-adoption wire identity changed');
    if (
      !isDeepStrictEqual(
        evidence.bridge,
        this.readPreparedRepositoryWireTarget(
          evidence.sessionId,
          evidence.bridge.requestedWorkspace.workspaceId,
          evidence.bridge.primaryCommandId,
        ),
      )
    )
      throw Error('Original post-adoption wire ancestry changed');
    const send = this.getSendCommand(commandId);
    const raw = this.db!.prepare(
      'SELECT ordinary_admission FROM send_commands WHERE client_msg_id=?',
    ).get(commandId) as { ordinary_admission: string | null } | undefined;
    const admission = OrdinaryLocalCommandAdmissionSchema.parse(
      raw?.ordinary_admission ? JSON.parse(raw.ordinary_admission) : undefined,
    );
    const expected = OrdinaryLocalCommandAdmissionSchema.parse(JSON.parse(row.execution_admission));
    if (
      !send ||
      send.error ||
      send.sessionId !== evidence.sessionId ||
      createHash('sha256').update(JSON.stringify(send.payload)).digest('hex') !==
        row.payload_fingerprint ||
      !isDeepStrictEqual({ ...admission, state: 'reserved' }, expected) ||
      !isDeepStrictEqual(admission.workspace, evidence.bridge.executionWorkspace) ||
      admission.preparedRepositoryPrimaryCommandId !== evidence.bridge.primaryCommandId
    )
      throw Error('Post-adoption execution admission changed');
    return { ...evidence, executionAdmission: admission };
  }

  /** Repository custody CAS has already succeeded. Commit metadata plus native
   * child admission together. Failure retains uncertainty and forbids replay. */
  commitPreparedRepositoryContinuation(
    sessionId: string,
    childCommandId: string,
    raw: PreparedRepositoryTransition,
  ): void {
    const transition = PreparedRepositoryTransitionSchema.parse(raw);
    this.db!.transaction(() => {
      const admission = this.readPreparedRepositoryTransition(childCommandId);
      const send = this.getSendCommand(childCommandId);
      const source = this.getOrdinaryLocalCommandExecutionAdmission(transition.source.commandId);
      if (
        !send ||
        send.sessionId !== sessionId ||
        send.error ||
        admission.state !== 'uncertain' ||
        !source ||
        source.state !== 'consumed' ||
        !isDeepStrictEqual(admission.binding, source.binding) ||
        !isDeepStrictEqual(admission.selection, source.selection) ||
        !isDeepStrictEqual(admission.preparedRepositoryTransition, transition)
      )
        throw Error('Prepared repository continuation requires reconciliation');
      const old = transition.oldWorkspace;
      const changed = this.db!.prepare(
        `UPDATE sessions SET cwd=?,repository_workspace_id=?,ordinary_workspace_id=NULL
        WHERE session_id=? AND cwd=? AND COALESCE(repository_workspace_id,'')=? AND COALESCE(ordinary_workspace_id,'')=?`,
      ).run(
        transition.newWorkspace.directory,
        transition.newWorkspace.id,
        sessionId,
        old.directory,
        old.kind === 'repository' ? old.id : '',
        old.kind === 'ordinary' ? old.id : '',
      );
      if (changed.changes !== 1) throw Error('Prepared repository primary owner changed');
      this.sessionLearning.revokeHistoryForWorkspaceAdoption(sessionId);
      // Keep UNCERTAIN across process death until the native owner proves the
      // exact queued child. Metadata adoption alone never grants dispatch.
    }).immediate();
  }

  /** Read-only identity check, never permission to dispatch or release custody. */
  observeUntransferredPreparedRepositoryContinuation(
    sessionId: string,
    target: PreparedRepositoryTransition['source'],
    oldWorkspace: PreparedRepositoryTransition['oldWorkspace'],
    preparationId: string,
  ) {
    return this.db!.transaction(() =>
      this.readUntransferredPreparedRepositoryContinuation(
        sessionId,
        target,
        oldWorkspace,
        preparationId,
      ),
    ).deferred();
  }
  private readUntransferredPreparedRepositoryContinuation(
    sessionId: string,
    target: PreparedRepositoryTransition['source'],
    oldWorkspace: PreparedRepositoryTransition['oldWorkspace'],
    preparationId: string,
  ) {
    const rows = this.db!.prepare(
      `SELECT child.client_msg_id,child.error,source.session_id AS source_session_id,source.error AS source_error
      FROM send_commands child LEFT JOIN send_commands source
      ON source.client_msg_id=json_extract(child.ordinary_admission,'$.preparedRepositoryTransition.source.commandId')
      WHERE child.session_id=?
      AND json_extract(child.ordinary_admission,'$.preparedRepositoryTransition.source.commandId')=?
      AND json_extract(child.ordinary_admission,'$.preparedRepositoryTransition.source.attempt')=?
      AND json_extract(child.ordinary_admission,'$.preparedRepositoryTransition.source.threadId')=?
      AND json_extract(child.ordinary_admission,'$.preparedRepositoryTransition.source.turnId')=?
      AND json_extract(child.ordinary_admission,'$.preparedRepositoryTransition.source.generation')=? LIMIT 2`,
    ).all(
      sessionId,
      target.commandId,
      target.attempt,
      target.threadId,
      target.turnId,
      target.generation,
    ) as Array<{
      client_msg_id: string;
      error: string | null;
      source_session_id: string | null;
      source_error: string | null;
    }>;
    if (rows.length > 1) throw Error('Prepared repository reservation lineage ambiguous');
    if (!rows.length) return undefined;
    const row = rows[0];
    if (
      (row.error && row.error !== LEGACY_UNTRANSFERRED_REPOSITORY_ERROR) ||
      row.source_error ||
      row.source_session_id !== sessionId
    )
      throw Error('Untransferred repository reservation changed');
    const id = row.client_msg_id;
    const receipt = this.readPreparedRepositoryTransition(id);
    const transition = receipt.preparedRepositoryTransition!;
    const session = this.getSession(sessionId);
    const source = this.readPreparedRepositorySourceExecution(target.commandId, transition);
    if (
      !['uncertain', 'reserved'].includes(receipt.state) ||
      (row.error && receipt.state !== 'uncertain') ||
      id !== preparedRepositoryChildCommandId(sessionId, transition) ||
      source.state !== 'consumed' ||
      !isDeepStrictEqual(receipt.binding, source.binding) ||
      !isDeepStrictEqual(receipt.selection, source.selection) ||
      transition.preparationId !== preparationId ||
      !isDeepStrictEqual(transition.source, target) ||
      !isDeepStrictEqual(transition.oldWorkspace, oldWorkspace) ||
      session?.cwd !== oldWorkspace.directory ||
      sessionWorkspaceId(session) !== oldWorkspace.id
    )
      throw Error('Untransferred repository reservation changed');
    return { childCommandId: id, admission: receipt, previousError: row.error };
  }

  /** A verified still-unclaimed materialized candidate proves no custody CAS
   * occurred. Keep the same operation identity for fresh requalification. */
  suspendUntransferredPreparedRepositoryContinuation(
    sessionId: string,
    target: PreparedRepositoryTransition['source'],
    oldWorkspace: PreparedRepositoryTransition['oldWorkspace'],
    preparationId: string,
  ): void {
    this.db!.transaction(() => {
      const observed = this.readUntransferredPreparedRepositoryContinuation(
        sessionId,
        target,
        oldWorkspace,
        preparationId,
      );
      if (!observed) return;
      if (observed.previousError)
        this.append(sessionId, 'command_preparation_recovered', {
          commandId: observed.childCommandId,
          preparationId,
          sourceCommandId: target.commandId,
          reason: 'untransferred_prepared_repository',
          previousError: observed.previousError,
        });
      this.db!.prepare(
        'UPDATE send_commands SET ordinary_admission=?,error=NULL WHERE client_msg_id=?',
      ).run(JSON.stringify({ ...observed.admission, state: 'reserved' }), observed.childCommandId);
    }).immediate();
  }
  /** Idempotent projection after the repository owner independently proves
   * its exact adoption marker. This never repeats custody or grants dispatch. */
  reconcilePreparedRepositoryContinuation(
    sessionId: string,
    transitionId: string,
    raw: PreparedRepositoryTransition,
  ): void {
    const transition = PreparedRepositoryTransitionSchema.parse(raw);
    this.db!.transaction(() => {
      const anchor = this.readPreparedRepositoryTransition(transitionId);
      const session = this.getSession(sessionId);
      if (
        !session ||
        this.getSendCommand(transitionId)?.sessionId !== sessionId ||
        !['uncertain', 'consumed'].includes(anchor.state) ||
        !isDeepStrictEqual(anchor.preparedRepositoryTransition, transition) ||
        !isDeepStrictEqual(this.getSessionRuntimeBinding(sessionId), anchor.binding)
      )
        throw Error('Prepared repository projection receipt changed');
      const next = transition.newWorkspace;
      if (
        session.cwd === next.directory &&
        session.repositoryWorkspaceId === next.id &&
        session.ordinaryWorkspaceId == null
      )
        return;
      const old = transition.oldWorkspace;
      if (
        session.cwd !== old.directory ||
        (old.kind === 'ordinary'
          ? session.ordinaryWorkspaceId !== old.id || session.repositoryWorkspaceId != null
          : session.repositoryWorkspaceId !== old.id || session.ordinaryWorkspaceId != null)
      )
        throw Error('Prepared repository projection owner changed');
      const changed = this.db!.prepare(
        'UPDATE sessions SET cwd=?,repository_workspace_id=?,ordinary_workspace_id=NULL WHERE session_id=? AND cwd=?',
      ).run(next.directory, next.id, sessionId, old.directory);
      if (changed.changes !== 1) throw Error('Prepared repository projection changed');
      this.sessionLearning.revokeHistoryForWorkspaceAdoption(sessionId);
    }).immediate();
  }
  /** Select immutable execution history by both workspace and primary. A later
   * revision for the same cwd must never stand in for this transition's source. */
  private readPreparedRepositorySourceExecution(
    commandId: string,
    transition: PreparedRepositoryTransition,
  ): OrdinaryLocalCommandAdmission {
    const row = this.#statement(
      'SELECT rowid,ordinary_admission FROM send_commands WHERE client_msg_id=?',
    ).get(commandId) as { rowid: number; ordinary_admission: string | null } | undefined;
    const original = OrdinaryLocalCommandAdmissionSchema.parse(
      row?.ordinary_admission ? JSON.parse(row.ordinary_admission) : undefined,
    );
    const matches = (value: OrdinaryLocalCommandAdmission) =>
      value.workspace.workspaceId === transition.oldWorkspace.id &&
      value.workspace.cwd === transition.oldWorkspace.directory &&
      (value.preparedRepositoryTransition
        ? commandId
        : value.preparedRepositoryPrimaryCommandId) === transition.priorPrimaryCommandId;
    if (matches(original)) {
      if (transition.priorPrimaryCommandId) {
        const parent = this.#statement('SELECT rowid FROM send_commands WHERE client_msg_id=?').get(
          transition.priorPrimaryCommandId,
        ) as { rowid: number } | undefined;
        if (
          !parent ||
          parent.rowid > row!.rowid ||
          (parent.rowid === row!.rowid && !original.preparedRepositoryTransition)
        )
          throw Error('Original prepared repository primary insertion order changed');
      }
      return original;
    }
    if (!transition.priorPrimaryCommandId)
      throw Error('Original prepared repository source execution unavailable');
    const revisions = this.#statement(
      'SELECT original_admission,execution_admission FROM ordinary_execution_admissions WHERE command_id=? AND transition_id=? ORDER BY revision DESC',
    ).all(commandId, transition.priorPrimaryCommandId) as Array<{
      original_admission: string;
      execution_admission: string;
    }>;
    for (const revision of revisions) {
      if (!isDeepStrictEqual(JSON.parse(revision.original_admission), original))
        throw Error('Original prepared repository execution admission changed');
      const candidate = OrdinaryLocalCommandAdmissionSchema.parse(
        JSON.parse(revision.execution_admission),
      );
      const expected = {
        ...original,
        workspace: {
          workspaceId: transition.oldWorkspace.id,
          cwd: transition.oldWorkspace.directory,
        },
        preparedRepositoryPrimaryCommandId: transition.priorPrimaryCommandId,
        requestFingerprint: `prepared-execution:${createHash('sha256')
          .update(
            JSON.stringify([
              original.requestFingerprint,
              transition.priorPrimaryCommandId,
              { workspaceId: transition.oldWorkspace.id, cwd: transition.oldWorkspace.directory },
            ]),
          )
          .digest('hex')}`,
      };
      if (matches(candidate) && isDeepStrictEqual(candidate, expected)) return candidate;
    }
    throw Error('Original prepared repository source execution unavailable');
  }
  /** Historical observation through an exact committed operation. Old receipts
   * remain immutable; generic admission/current-owner checks remain strict. */
  getPreparedRepositorySourceAdmission(childCommandId: string): OrdinaryLocalCommandAdmission {
    const child = this.getOrdinaryLocalCommandAdmission(childCommandId);
    const transition = child?.preparedRepositoryTransition;
    if (!transition || !['uncertain', 'consumed'].includes(child.state))
      throw Error('Prepared repository transition observation required');
    const source = this.readPreparedRepositorySourceExecution(
      transition.source.commandId,
      transition,
    );
    if (
      source.state !== 'consumed' ||
      !isDeepStrictEqual(source.binding, child.binding) ||
      source.workspace.workspaceId !== transition.oldWorkspace.id ||
      source.workspace.cwd !== transition.oldWorkspace.directory ||
      !isDeepStrictEqual(source.selection, child.selection)
    )
      throw Error('Original prepared repository source changed');
    return source;
  }
  finalizePreparedRepositoryContinuation(
    sessionId: string,
    childCommandId: string,
    raw: PreparedRepositoryTransition,
    assertQueuedChildSync: () => void,
  ): void {
    const transition = PreparedRepositoryTransitionSchema.parse(raw);
    this.db!.transaction(() => {
      const child = this.getOrdinaryLocalCommandAdmission(childCommandId);
      if (
        !child ||
        child.state !== 'uncertain' ||
        this.getSendCommand(childCommandId)?.sessionId !== sessionId ||
        !isDeepStrictEqual(child.preparedRepositoryTransition, transition)
      )
        throw Error('Prepared repository child finalization requires reconciliation');
      this.getPreparedRepositorySourceAdmission(childCommandId);
      const checked: unknown = assertQueuedChildSync();
      if (checked !== undefined) {
        void Promise.resolve(checked).catch(() => {});
        throw Error('Prepared repository child needs synchronous native proof');
      }
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify({ ...child, state: 'consumed' }),
        childCommandId,
      );
    }).immediate();
  }

  private admitOrdinaryContinuation(
    meta: SessionUpsert,
    binding: unknown,
    input: Parameters<EventStore['admitOrdinaryLocalCommand']>[2],
    location: 'local' | 'openshell' | 'responses' | 'vertex',
    preparedPrimaryCommandId?: string,
  ): { duplicate: boolean; admission: OrdinaryLocalCommandAdmission } {
    this.removals.assertAdmissible(meta.sessionId);
    this.deployment.assertAdmission(meta.sessionId, input.clientMsgId);
    if (meta.ordinaryWorkspaceId != null) {
      const prepared = this.ordinaryWorkspaceSessions.forConversation(meta.sessionId);
      if (
        !prepared ||
        location !== prepared.settings.binding.execution.location ||
        prepared.firstCommandId === null ||
        prepared.workspaceId !== meta.ordinaryWorkspaceId
      )
        throw Error('Original prepared ordinary workspace continuation required');
    }
    const schema =
      location === 'vertex'
        ? OrdinaryLocalVertexCommandAdmissionSchema
        : location === 'responses'
          ? OrdinaryLocalResponsesCommandAdmissionSchema
          : location === 'local'
            ? OrdinaryLocalCommandAdmissionSchema
            : OrdinaryOpenShellCommandAdmissionSchema;
    const admission = schema.parse({
      version: 1,
      binding,
      workspace: { workspaceId: sessionWorkspaceId(meta), cwd: meta.cwd },
      selection: input.selection,
      requestFingerprint: input.requestFingerprint,
      state: 'reserved',
      ...(preparedPrimaryCommandId
        ? { preparedRepositoryPrimaryCommandId: preparedPrimaryCommandId }
        : {}),
    });
    const account = AccountBindingSchema.parse(meta.accountBinding);
    if (account.model !== admission.selection.model)
      throw new Error('Ordinary command account model does not match selection');
    return this.db!.transaction(() => {
      const session = this.getSession(meta.sessionId);
      const originRow = preparedPrimaryCommandId
        ? { client_msg_id: preparedPrimaryCommandId }
        : (this.db!.prepare(
            'SELECT client_msg_id FROM send_commands WHERE session_id=? AND ordinary_admission IS NOT NULL ORDER BY rowid LIMIT 1',
          ).get(meta.sessionId) as { client_msg_id: string } | undefined);
      const origin = originRow && this.getOrdinaryCommandAdmission(originRow.client_msg_id);
      const accountIdentity = (value: AccountBinding) => ({
        accountId: value.accountId,
        provider: value.provider,
        profileRevision: value.profileRevision,
      });
      if (
        !session ||
        !origin ||
        origin.state !== 'consumed' ||
        originRow!.client_msg_id === input.clientMsgId ||
        !isDeepStrictEqual(origin.binding, admission.binding) ||
        !isDeepStrictEqual(origin.workspace, admission.workspace) ||
        !isDeepStrictEqual(origin.selection.agent, admission.selection.agent) ||
        !isDeepStrictEqual(origin.selection.context, admission.selection.context) ||
        !isDeepStrictEqual(origin.selection.permission, admission.selection.permission) ||
        !session.accountBinding ||
        !isDeepStrictEqual(accountIdentity(session.accountBinding), accountIdentity(account)) ||
        !isDeepStrictEqual(session.agentProfile, meta.agentProfile) ||
        !isDeepStrictEqual(session.agentContext, meta.agentContext) ||
        (meta.mode !== undefined && meta.mode !== admission.selection.permission.mode) ||
        (meta.selectedModel !== undefined && meta.selectedModel !== admission.selection.model) ||
        (meta.reasoningEffort !== undefined &&
          meta.reasoningEffort !== admission.selection.thinking)
      )
        throw new Error('Ordinary continuation binding cannot be replaced or enrolled');
      const enclosingWire = this.ordinaryWireAdmission.getStore();
      if (enclosingWire?.used && enclosingWire.scope.commandId === input.clientMsgId)
        throw Error('Ordinary wire admission already consumed');
      const wire = enclosingWire?.used ? undefined : enclosingWire;
      const priorWire = this.db!.prepare(
        'SELECT evidence FROM ordinary_post_adoption_wire_admissions WHERE command_id=?',
      ).get(input.clientMsgId) as { evidence: string } | undefined;
      if (wire) {
        if (wire.used) throw Error('Ordinary wire admission already consumed');
        wire.used = true;
        if (
          wire.scope.commandId !== input.clientMsgId ||
          wire.scope.sessionId !== meta.sessionId ||
          location !== 'local'
        )
          throw Error('Ordinary wire admission command changed');
        const checked: unknown = wire.assertCurrentSync();
        if (checked !== undefined) {
          if (checked instanceof Promise) void checked.catch(() => {});
          throw Error('Synchronous ordinary wire owner required');
        }
        if (priorWire) {
          const originalWire = OrdinaryCommandWireScopeSchema.parse(JSON.parse(priorWire.evidence));
          if (
            originalWire.commandId !== wire.scope.commandId ||
            originalWire.sessionId !== wire.scope.sessionId ||
            originalWire.wireFingerprint !== wire.scope.wireFingerprint ||
            !isDeepStrictEqual(originalWire.bridge, wire.scope.bridge)
          )
            throw Error('Original ordinary command wire changed');
        }
        const bridge = wire.scope.bridge;
        if (
          bridge &&
          (!isDeepStrictEqual(
            bridge,
            this.preparedRepositoryWireTarget(
              meta.sessionId,
              bridge.requestedWorkspace.workspaceId,
              bridge.primaryCommandId,
            ),
          ) ||
            preparedPrimaryCommandId !== bridge.primaryCommandId ||
            !isDeepStrictEqual(admission.workspace, bridge.executionWorkspace) ||
            !isDeepStrictEqual(admission.binding, bridge.binding) ||
            !isDeepStrictEqual(admission.selection.agent, bridge.agent) ||
            !isDeepStrictEqual(admission.selection.context, bridge.context) ||
            !isDeepStrictEqual(admission.selection.permission, bridge.permission))
        )
          throw Error('Post-adoption wire owner changed before admission');
        if (bridge && this.getSendCommand(input.clientMsgId) && !priorWire)
          throw Error('Existing ordinary command cannot become a post-adoption wire admission');
      }
      const existing = this.getSendCommand(input.clientMsgId);
      if (existing) {
        const previous = this.getOrdinaryCommandAdmission(input.clientMsgId);
        if (
          !previous ||
          existing.sessionId !== meta.sessionId ||
          !isDeepStrictEqual({ ...previous, state: 'reserved' }, admission) ||
          !isDeepStrictEqual(existing.payload, input.payload)
        )
          throw new Error('Ordinary continuation command identity cannot be replaced');
        this.claimClientCommand(input.clientMsgId, input.requestFingerprint);
        return { duplicate: true, admission: previous };
      }
      // An ambiguous effect remains with its original owner. A new command is
      // not a recovery mechanism for a possibly running provider operation.
      if (this.hasUncertainOrdinaryCommand(meta.sessionId))
        throw new Error('Ordinary continuation has an uncertain command');
      this.claimClientCommand(input.clientMsgId, input.requestFingerprint);
      this.insertSendCommand(input.clientMsgId, meta.sessionId, input.payload);
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify(admission),
        input.clientMsgId,
      );
      if (wire?.scope.bridge)
        this.db!.prepare(
          'INSERT INTO ordinary_post_adoption_wire_admissions(command_id,evidence,execution_admission,payload_fingerprint) VALUES (?,?,?,?)',
        ).run(
          input.clientMsgId,
          JSON.stringify(wire.scope),
          JSON.stringify(admission),
          createHash('sha256').update(JSON.stringify(input.payload)).digest('hex'),
        );
      return { duplicate: false, admission };
    }).immediate();
  }

  getOrdinaryLocalCommandAdmission(clientMsgId: string): OrdinaryLocalCommandAdmission | undefined {
    const receipt = this.getOrdinaryCommandAdmission(clientMsgId);
    return receipt?.binding.execution.location === 'local' &&
      receipt.binding.harness.implementation === 'codex'
      ? receipt
      : undefined;
  }

  /** Current ordinary settings from this owner's retained preparation/admission.
   * It does not infer a binding or select an attached client. */
  /** Retained operation identity only; consumers still verify current authority. */
  getOrdinarySessionPreparationForConversation(sessionId: string) {
    const row = this.preparedSessionRow('session_id', sessionId);
    return row ? this.getOrdinarySessionPreparation(row.operation_id) : undefined;
  }
  getOrdinaryConversationSettings(id: string): CollaborationSettings | undefined {
    if (this.getSession(id)?.ordinaryWorkspaceId) return undefined;
    const admission = this.getLatestOrdinaryCommandAdmission(id);
    if (!admission) {
      const row = this.preparedSessionRow('session_id', id);
      const prepared = row && this.getOrdinarySessionPreparation(row.operation_id);
      if (!prepared || prepared.firstCommandId !== null) return undefined;
      this.assertPreparedOrdinaryMetadata(prepared, JSON.parse(row!.metadata));
      return prepared.settings;
    }
    const binding = this.getSessionRuntimeBinding(id);
    const session = this.getSession(id);
    if (
      !admission ||
      !binding ||
      binding.version !== 2 ||
      !isDeepStrictEqual(binding, admission.binding) ||
      session?.repositoryWorkspaceId !== admission.workspace.workspaceId
    )
      return undefined;
    return {
      binding,
      selection: admission.selection,
      repositoryWorkspaceId: admission.workspace.workspaceId,
    };
  }
  /** Last admitted settings for the next draft, never a historical rewrite. */
  getLatestOrdinaryCommandAdmission(sessionId: string): OrdinaryLocalCommandAdmission | undefined {
    this.assertConversationIdentity(sessionId);
    const row = this.db!.prepare(
      'SELECT client_msg_id,ordinary_admission FROM send_commands WHERE session_id=? AND ordinary_admission IS NOT NULL ORDER BY rowid DESC LIMIT 1',
    ).get(sessionId) as { client_msg_id: string; ordinary_admission: string } | undefined;
    if (row) {
      const raw = JSON.parse(row.ordinary_admission);
      if (raw?.preparedRepositoryTransition) {
        const pending = this.readPreparedRepositoryTransition(row.client_msg_id);
        const old = pending.preparedRepositoryTransition!.oldWorkspace;
        const session = this.getSession(sessionId);
        if (
          ['uncertain', 'reserved'].includes(pending.state) &&
          session?.cwd === old.directory &&
          (old.kind === 'ordinary'
            ? session.ordinaryWorkspaceId === old.id && session.repositoryWorkspaceId == null
            : session.repositoryWorkspaceId === old.id && session.ordinaryWorkspaceId == null)
        ) {
          const source = this.getOrdinaryCommandExecutionAdmission(
            pending.preparedRepositoryTransition!.source.commandId,
          );
          if (
            !source ||
            source.state !== 'consumed' ||
            !isDeepStrictEqual(source.binding, pending.binding)
          )
            throw Error('Prepared repository settings source unavailable');
          return source;
        }
      }
    }
    return row ? this.getOrdinaryCommandExecutionAdmission(row.client_msg_id) : undefined;
  }

  getOrdinaryOpenShellCommandAdmission(clientMsgId: string) {
    const receipt = this.getOrdinaryCommandAdmission(clientMsgId);
    return receipt?.binding.execution.location === 'openshell' ? receipt : undefined;
  }

  getOrdinaryCommandAdmission(clientMsgId: string): OrdinaryLocalCommandAdmission | undefined {
    const row = this.#statement(
      'SELECT ordinary_admission, session_id FROM send_commands WHERE client_msg_id=?',
    ).get(clientMsgId) as { ordinary_admission: string | null; session_id: string } | undefined;
    if (!row || row.ordinary_admission === null) return undefined;
    const admission = this.decodeOrdinaryCommandAdmission(JSON.parse(row.ordinary_admission));
    const runtime = this.getSessionRuntimeBinding(row.session_id);
    const session = this.getSession(row.session_id);
    if (
      JSON.stringify(runtime) !== JSON.stringify(admission.binding) ||
      !session ||
      sessionWorkspaceId(session) !== admission.workspace.workspaceId ||
      session?.cwd !== admission.workspace.cwd
    )
      throw new Error('Ordinary command admission does not match durable session identity');
    return admission;
  }

  private decodeOrdinaryCommandAdmission(raw: unknown): OrdinaryLocalCommandAdmission {
    const value = raw as {
      binding?: { harness?: { implementation?: string }; execution?: { location?: string } };
    };
    const schema =
      value?.binding?.harness?.implementation === 'claude-sdk'
        ? OrdinaryLocalVertexCommandAdmissionSchema
        : ['responses', 'gemini'].includes(value?.binding?.harness?.implementation ?? '')
          ? OrdinaryLocalResponsesCommandAdmissionSchema
          : value?.binding?.execution?.location === 'openshell'
            ? OrdinaryOpenShellCommandAdmissionSchema
            : OrdinaryLocalCommandAdmissionSchema;
    return schema.parse(raw);
  }

  /** Read the existing admission fence without loading payloads or historical turns. */
  hasUncertainOrdinaryCommand(sessionId: string, exceptCommandId?: string): boolean {
    return !!this.db!.prepare(
      "SELECT 1 FROM send_commands WHERE session_id=? AND json_extract(ordinary_admission,'$.state')='uncertain' AND (? IS NULL OR client_msg_id!=?) LIMIT 1",
    ).get(sessionId, exceptCommandId ?? null, exceptCommandId ?? null);
  }

  /** Persist uncertainty BEFORE the first external effect. False forbids replay. */
  claimOrdinaryLocalCommandDispatch(clientMsgId: string): boolean {
    if (!this.getOrdinaryLocalCommandAdmission(clientMsgId))
      throw new Error('Ordinary local command required');
    return this.claimOrdinaryCommandDispatch(clientMsgId);
  }

  claimOrdinaryOpenShellCommandDispatch(clientMsgId: string): boolean {
    if (!this.getOrdinaryOpenShellCommandAdmission(clientMsgId))
      throw new Error('Ordinary OpenShell command required');
    return this.claimOrdinaryCommandDispatch(clientMsgId);
  }

  completeOrdinaryLocalCommand(clientMsgId: string): void {
    if (!this.getOrdinaryLocalCommandAdmission(clientMsgId))
      throw new Error('Ordinary local command required');
    this.completeOrdinaryCommand(clientMsgId);
  }

  completeOrdinaryOpenShellCommand(clientMsgId: string): void {
    if (!this.getOrdinaryOpenShellCommandAdmission(clientMsgId))
      throw new Error('Ordinary OpenShell command required');
    this.completeOrdinaryCommand(clientMsgId);
  }

  private claimOrdinaryCommandDispatch(clientMsgId: string): boolean {
    return this.db!.transaction(() => {
      const command = this.getSendCommand(clientMsgId);
      if (command?.sessionId) {
        this.removals.assertAdmissible(command.sessionId);
        this.deployment.assertAdmission(command.sessionId, clientMsgId);
      }
      const admission = this.getOrdinaryCommandAdmission(clientMsgId);
      if (!admission) throw new Error('Ordinary command admission required');
      if (admission.state !== 'reserved' || this.getSendCommand(clientMsgId)?.error) return false;
      this.assertOrdinaryContextCommand(command!.sessionId!, clientMsgId);
      return (
        this.db!.prepare(
          "UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=? AND json_extract(ordinary_admission,'$.state')='reserved'",
        ).run(JSON.stringify({ ...admission, state: 'uncertain' }), clientMsgId).changes === 1
      );
    }).immediate();
  }

  private completeOrdinaryCommand(clientMsgId: string): void {
    this.db!.transaction(() => {
      const admission = this.getOrdinaryCommandAdmission(clientMsgId);
      if (admission?.preparedRepositoryTransition)
        throw Error('Prepared repository continuation requires exact native queue finalization');
      if (!admission || admission.state === 'reserved')
        throw new Error('Ordinary command has not claimed dispatch');
      if (admission.state === 'consumed') return;
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify({ ...admission, state: 'consumed' }),
        clientMsgId,
      );
    }).immediate();
  }

  completeNativeSendCommand(clientMsgId: string): void {
    if (this.getOrdinaryCommandAdmission(clientMsgId))
      throw new Error('Ordinary runtime command cannot complete as native');
    this.db!.prepare("UPDATE send_commands SET session_id = '' WHERE client_msg_id = ?").run(
      clientMsgId,
    );
  }

  /** A crash may happen between acceptance and dispatch. Never silently discard
   * that receipt or re-execute a possibly side-effecting command after restart. */
  /** Global ingress identity, independent of transport receipts and session routing. */
  claimClientCommand(clientMsgId: string, requestFingerprint: string): void {
    validateExecutionAdmission(clientMsgId, requestFingerprint);
    this.db!.transaction(() => {
      if (this.userSteering.hasRequest(clientMsgId))
        throw new ExecutionAdmissionError(
          'fingerprint_conflict',
          'Identity belongs to a user correction',
        );
      const existing = this.db!.prepare(
        'SELECT (SELECT request_fingerprint FROM client_command_claims WHERE client_msg_id=?) AS request_fingerprint, EXISTS(SELECT 1 FROM ordinary_command_withdrawals WHERE client_msg_id=?) AS withdrawn',
      ).get(clientMsgId, clientMsgId) as { request_fingerprint: string | null; withdrawn: number };
      if (existing.withdrawn) throw Error('Command was withdrawn before admission');
      if (
        existing.request_fingerprint !== null &&
        existing.request_fingerprint !== requestFingerprint
      )
        throw new ExecutionAdmissionError(
          'fingerprint_conflict',
          'Command ID already admitted for a different request',
        );
      if (existing.request_fingerprint === null)
        this.db!.prepare(
          'INSERT INTO client_command_claims (client_msg_id, request_fingerprint) VALUES (?, ?)',
        ).run(clientMsgId, requestFingerprint);
    }).immediate();
  }

  private assertClientCommandNotWithdrawn(clientMsgId: string) {
    this.commandWithdrawals.assertOpen(clientMsgId);
  }

  withdrawUnadmittedOrdinaryCommand(input: Parameters<OrdinaryCommandWithdrawals['withdraw']>[0]) {
    return this.commandWithdrawals.withdraw(input);
  }

  recoverPendingSendCommands(options: { excludeSymposium?: boolean } = {}): void {
    // Ordinary receipts belong to their own recovery/dispatch owners, including
    // historical or corrupt receipts. Their presence excludes generic recovery;
    // validating them against today's session here can abort the entire startup.
    const rows = this.db!.prepare(
      `SELECT client_msg_id, session_id, payload FROM send_commands c
      WHERE error IS NULL AND c.ordinary_admission IS NULL AND session_id != '' AND (c.preparing = 1 OR NOT EXISTS (
        SELECT 1 FROM events e WHERE e.session_id = c.session_id AND e.type = 'user_message'
        AND json_extract(e.payload, '$.messageId') = c.client_msg_id
      )) AND (? = 0 OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id=c.session_id
        AND (s.session_type='symposium' OR s.symposium_config IS NOT NULL)))`,
    ).all(options.excludeSymposium ? 1 : 0) as Array<{
      client_msg_id: string;
      session_id: string;
      payload: string;
    }>;
    for (const row of rows) {
      // Durable execution admissions own their retry and recovery semantics.
      // Deliberation receipts intentionally have no user_message event, so
      // generic send recovery must not turn a completed or ambiguous execution
      // into a poisoned receipt before the execution gate can re-evaluate it.
      if (this.getExecutionAdmission(row.session_id, row.client_msg_id)) continue;
      const error =
        'Server restarted before message execution was confirmed. Please check the conversation and retry.';
      this.failSendCommand(row.client_msg_id, error);
      if (!this.getSession(row.session_id)) {
        const payload = JSON.parse(row.payload);
        this.upsertSession({ sessionId: row.session_id, initialPrompt: payload.prompt });
      }
      this.append(row.session_id, 'error', {
        type: 'error',
        v: 2,
        sessionId: row.session_id,
        error,
      });
      this.setSessionState(row.session_id, 'ENDED', { force: true, reason: 'server_restart' });
    }
  }

  /** Claude SDK commands an earlier process claimed but never confirmed as
   * delivered. Each has a named outcome from durable evidence only, and is
   * settled so it no longer refuses every later message. Nothing is replayed.
   * See settleUncertainOrdinarySdkCommand for the outcomes. */
  settleRestartedOrdinarySdkCommands(options: { excludeSymposium?: boolean } = {}): {
    settled: RestartedOrdinarySdkCommand[];
    unsettled: Array<{ sessionId: string; commandId: string; cause: unknown }>;
  } {
    const rows = this.db!.prepare(
      `SELECT c.client_msg_id, c.session_id FROM send_commands c
       WHERE json_extract(c.ordinary_admission,'$.state')='uncertain' AND c.session_id != ''
       AND (? = 0 OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id=c.session_id
         AND (s.session_type='symposium' OR s.symposium_config IS NOT NULL)))
       ORDER BY c.rowid`,
    ).all(options.excludeSymposium ? 1 : 0) as Array<{ client_msg_id: string; session_id: string }>;
    const settled: RestartedOrdinarySdkCommand[] = [];
    const unsettled: Array<{ sessionId: string; commandId: string; cause: unknown }> = [];
    for (const row of rows) {
      try {
        const outcome = this.settleUncertainOrdinarySdkCommand(
          row.session_id,
          row.client_msg_id,
          'server_restart',
        );
        if (outcome)
          settled.push({ sessionId: row.session_id, commandId: row.client_msg_id, outcome });
      } catch (cause) {
        // One unreadable historical receipt must not abort startup or hide the
        // others; it keeps refusing its own conversation and is reported.
        unsettled.push({ sessionId: row.session_id, commandId: row.client_msg_id, cause });
      }
    }
    return { settled, unsettled };
  }

  /** Settle one claimed Claude SDK command whose delivery its interrupted
   * runtime never confirmed. The outcome comes from durable evidence only:
   * - delivered: the CLI echoed the input.
   * - not_delivered: no execution began. The SDK owner starts an execution
   *   before writing input, so the CLI never received it.
   * - unknown: an execution began without an echo; the input may have reached
   *   the CLI. The user decides whether to send it again.
   * Returns undefined when the claim is no longer uncertain (already settled). */
  settleUncertainOrdinarySdkCommand(
    sessionId: string,
    commandId: string,
    cause: OrdinarySdkInterruptionCause,
  ): RestartedOrdinarySdkCommand['outcome'] | undefined {
    return this.db!.transaction(() => {
      const admission = this.getOrdinaryLocalVertexCommandAdmission(commandId);
      if (
        admission?.state !== 'uncertain' ||
        this.getSendCommand(commandId)?.sessionId !== sessionId
      )
        return;
      const outcome: RestartedOrdinarySdkCommand['outcome'] = this.getOrdinarySdkTurnEvents(
        sessionId,
        commandId,
      ).some((event) => event.type === 'ordinary_sdk_turn_accepted')
        ? 'delivered'
        : this.getExecutionAdmission(sessionId, commandId)
          ? 'unknown'
          : 'not_delivered';
      this.db!.prepare('UPDATE send_commands SET ordinary_admission=? WHERE client_msg_id=?').run(
        JSON.stringify({ ...admission, state: 'consumed' }),
        commandId,
      );
      const error = INTERRUPTED_SDK_COMMAND_ERRORS[cause][outcome];
      if (error) {
        this.failSendCommand(commandId, error);
        this.appendInterruptedSdkCommandNotice(sessionId, commandId, outcome, error);
      }
      return outcome;
    }).immediate();
  }

  /** Durable settlement notice for one command. `restartCommandId` and
   * `restartSettlement` are the settlement evidence for every interruption
   * cause; the sanctioned text names the cause. A command whose user echo
   * is retained uses the sanctioned retained-command failure shape so restored
   * history shows it beside that message; otherwise it is a session-level
   * runtime notice, which replay never attributes to an unechoed command. */
  private appendInterruptedSdkCommandNotice(
    sessionId: string,
    commandId: string,
    outcome: RestartedOrdinarySdkCommand['outcome'],
    error: string,
  ): void {
    this.append(sessionId, 'error', {
      type: 'error',
      v: 2,
      sessionId,
      restartCommandId: commandId,
      restartSettlement: outcome,
      ...(this.hasUserMessage(sessionId, commandId)
        ? { clientMsgId: commandId, retainedCommandFailure: true, error: `Message saved. ${error}` }
        : { error }),
    });
  }

  /** A Claude SDK command whose execution began and whose input was pushed
   * (receipt consumed) but whose CLI echo never arrived before its runtime was
   * interrupted. Its delivery is unknown: settle it with the same notice as an
   * unconfirmed claim. Returns false when other evidence already settled it. */
  settleUnacknowledgedOrdinarySdkCommand(
    sessionId: string,
    commandId: string,
    cause: OrdinarySdkInterruptionCause = 'server_restart',
  ): boolean {
    return this.db!.transaction(() => {
      const command = this.getSendCommand(commandId);
      if (
        command?.sessionId !== sessionId ||
        command.error ||
        this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state !== 'consumed' ||
        !this.getExecutionAdmission(sessionId, commandId) ||
        this.getOrdinarySdkTurnEvents(sessionId, commandId).some(
          (event) => event.type === 'ordinary_sdk_turn_accepted',
        )
      )
        return false;
      const error = INTERRUPTED_SDK_COMMAND_ERRORS[cause].unknown!;
      this.failSendCommand(commandId, error);
      this.appendInterruptedSdkCommandNotice(sessionId, commandId, 'unknown', error);
      return true;
    }).immediate();
  }

  /** Run one live interrupted-turn settlement as a single immediate
   * transaction. A failed write rolls every step back, leaving the execution
   * and claim exactly as startup settlement expects to find them. */
  settleOrdinarySdkInterruption<T>(settle: () => T): T {
    return this.db!.transaction(settle).immediate();
  }

  /** A Claude SDK command whose execution began but whose input its owner
   * proved was never yielded to the CLI before the runtime ended (for example,
   * an input refused before release). It is cancelled positively, as a
   * pre-input Stop is: the execution becomes TERMINAL/abandoned, the receipt
   * is consumed and the send is marked cancelled before dispatch, so Retry
   * and the next message are admitted. A not_delivered notice is written
   * unless a retained failure already reported this command. Returns false
   * when this exact execution was already terminal. */
  cancelUndispatchedOrdinarySdkCommand(
    token: ExecutionToken,
    commandId: string,
    cause: OrdinarySdkInterruptionCause,
  ): boolean {
    return this.db!.transaction(() => {
      const command = this.getSendCommand(commandId);
      if (
        command?.sessionId !== token.sessionId ||
        this.getExecutionCommandId(token) !== commandId ||
        this.getOrdinarySdkTurnEvents(token.sessionId, commandId).length !== 0 ||
        !this.interruptExecution(token, 'abandoned')
      )
        return false;
      if (this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state !== 'consumed')
        this.completeOrdinaryLocalVertexCommand(commandId);
      if (!command.error) this.failSendCommand(commandId, 'Cancelled before SDK dispatch');
      if (
        !this.db!.prepare(
          `SELECT 1 FROM events WHERE session_id=? AND type='error'
           AND json_extract(payload,'$.clientMsgId')=?
           AND json_extract(payload,'$.retainedCommandFailure')=1 LIMIT 1`,
        ).get(token.sessionId, commandId)
      )
        this.appendInterruptedSdkCommandNotice(
          token.sessionId,
          commandId,
          'not_delivered',
          INTERRUPTED_SDK_COMMAND_ERRORS[cause].not_delivered!,
        );
      return true;
    }).immediate();
  }

  /** Positive evidence that interruption settlement proved this SDK input
   * never reached the CLI: no execution began, the receipt was consumed by that
   * settlement, and its durable not_delivered notice is retained. */
  getOrdinarySdkInputRestartUndelivered(sessionId: string, commandId: string): boolean {
    const command = this.getSendCommand(commandId);
    return (
      command?.sessionId === sessionId &&
      !!sdkInterruptionCauseForNotice('not_delivered', command.error) &&
      !this.getExecutionAdmission(sessionId, commandId) &&
      this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state === 'consumed' &&
      this.getOrdinarySdkTurnEvents(sessionId, commandId).length === 0 &&
      this.hasRestartSettlementNotice(sessionId, commandId, 'not_delivered')
    );
  }

  /** Positive evidence that an interruption (a restart, or a runtime that
   * ended while the server ran) cut this SDK input before the CLI acknowledged
   * it: its execution was terminalized for that same cause, the receipt is
   * consumed, no SDK turn event exists, and the durable delivery-unknown
   * notice was retained. This alone never asserts that no native history
   * exists; the caller still reads history and resumes it when present. */
  getOrdinarySdkInputRestartUnacknowledged(sessionId: string, commandId: string): boolean {
    const command = this.getSendCommand(commandId);
    const execution = this.getExecutionAdmission(sessionId, commandId);
    const cause = sdkInterruptionCauseForNotice('unknown', command?.error);
    return (
      command?.sessionId === sessionId &&
      !!cause &&
      !!execution &&
      this.getExecutionTerminalReason(execution.token) ===
        ORDINARY_SDK_INTERRUPTION_TERMINAL_REASONS[cause] &&
      this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state === 'consumed' &&
      this.getOrdinarySdkTurnEvents(sessionId, commandId).length === 0 &&
      this.hasRestartSettlementNotice(sessionId, commandId, 'unknown')
    );
  }

  /** Record that Claude Code could not find this chat's saved agent conversation.
   * The next start begins a fresh agent conversation instead of resuming. A new
   * detection after a completed reset opens a new reset. */
  recordMissingAgentConversation(sessionId: string, noticeSeq?: number): void {
    this.db!.prepare(
      `INSERT INTO agent_conversation_resets (session_id, detected_at, notice_seq, restarted_at)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(session_id) DO UPDATE SET
         detected_at=excluded.detected_at, notice_seq=excluded.notice_seq, restarted_at=NULL`,
    ).run(sessionId, Date.now(), noticeSeq ?? null);
  }

  /** True while a missing agent conversation awaits its fresh start. */
  hasPendingAgentConversationReset(sessionId: string): boolean {
    return !!this.db!.prepare(
      'SELECT 1 FROM agent_conversation_resets WHERE session_id=? AND restarted_at IS NULL',
    ).get(sessionId);
  }

  /** A fresh agent conversation started; later starts resume it normally. */
  completeAgentConversationReset(sessionId: string): void {
    this.db!.prepare(
      'UPDATE agent_conversation_resets SET restarted_at=? WHERE session_id=? AND restarted_at IS NULL',
    ).run(Date.now(), sessionId);
  }

  /** The durable terminal outcome of a Claude SDK command that settlement
   * failed (restart, ended runtime or failed startup): its claim is consumed,
   * its send failed, and its sanctioned notice names the outcome. Such a command
   * can never run, so a device may retire its retained copy. Undefined for any
   * other state, including accepted, pending and still-uncertain commands. */
  getSettledOrdinarySdkCommand(
    sessionId: string,
    commandId: string,
  ): { outcome: 'not_delivered' | 'unknown'; notice: string } | undefined {
    const send = this.getSendCommand(commandId);
    if (
      send?.sessionId !== sessionId ||
      !send.error ||
      this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state !== 'consumed'
    )
      return;
    const row = this.db!.prepare(
      `SELECT json_extract(payload,'$.restartSettlement') AS outcome,
              json_extract(payload,'$.error') AS error
       FROM events WHERE session_id=? AND type='error'
       AND json_extract(payload,'$.restartCommandId')=?
       ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId, commandId) as { outcome: unknown; error: unknown } | undefined;
    if (row?.outcome !== 'not_delivered' && row?.outcome !== 'unknown') return;
    const notice =
      typeof row.error === 'string' ? row.error.replace(/^Message saved\. /, '') : undefined;
    // Only the exact sanctioned text is ever projected back to a device.
    if (!notice || !sdkInterruptionCauseForNotice(row.outcome, notice)) return;
    return { outcome: row.outcome, notice };
  }

  private hasRestartSettlementNotice(
    sessionId: string,
    commandId: string,
    settlement: 'not_delivered' | 'unknown',
  ): boolean {
    return !!this.db!.prepare(
      `SELECT 1 FROM events WHERE session_id=? AND type='error'
       AND json_extract(payload,'$.restartCommandId')=?
       AND json_extract(payload,'$.restartSettlement')=? LIMIT 1`,
    ).get(sessionId, commandId, settlement);
  }

  /** The command that owns one execution generation. */
  getExecutionCommandId(token: ExecutionToken): string | undefined {
    return (
      this.db!.prepare(
        'SELECT client_msg_id FROM execution_admissions WHERE session_id=? AND execution_id=? AND generation=?',
      ).get(token.sessionId, token.executionId, token.generation) as
        { client_msg_id: string } | undefined
    )?.client_msg_id;
  }

  /** Built-in sub-agents this execution started with no recorded end (of any
   * status). Undefined when the execution's start event is not retained. */
  getOpenSubagents(token: ExecutionToken): OpenSubagent[] | undefined {
    const start = this.executionStartSeq(token);
    if (start === undefined) return;
    const open = new Map<string, OpenSubagent>();
    const rows = this.db!.prepare(
      `SELECT type, payload FROM events WHERE session_id=? AND seq>?
       AND type IN ('subagent_start','subagent_end','subagent_cancelled') ORDER BY seq`,
    ).all(token.sessionId, start) as Array<{ type: string; payload: string }>;
    for (const row of rows) {
      const event = JSON.parse(row.payload) as Record<string, unknown>;
      const { parentToolId, parentBlockId, subagentMessageId, messageId } = event;
      if (typeof parentToolId !== 'string') continue;
      if (row.type !== 'subagent_start') open.delete(parentToolId);
      else if (typeof parentBlockId === 'string' && typeof subagentMessageId === 'string')
        open.set(parentToolId, {
          parentToolId,
          parentBlockId,
          subagentMessageId,
          ...(typeof messageId === 'string' ? { messageId } : {}),
        });
    }
    return [...open.values()];
  }

  private executionStartSeq(token: ExecutionToken): number | undefined {
    const start = this.db!.prepare(
      `SELECT seq FROM events WHERE session_id=? AND type='execution_state_changed'
       AND json_extract(payload,'$.executionId')=? AND json_extract(payload,'$.generation')=?
       AND json_extract(payload,'$.phase')='RUNNING' ORDER BY seq LIMIT 1`,
    ).get(token.sessionId, token.executionId, token.generation) as { seq: number } | undefined;
    return start?.seq;
  }

  /** Top-level tool calls of one execution with no recorded result, in call
   * order. Undefined when the execution's start event is not retained. */
  getUnsettledToolCalls(token: ExecutionToken): UnsettledToolCall[] | undefined {
    const start = this.executionStartSeq(token);
    if (start === undefined) return;
    const calls = new Map<string, UnsettledToolCall>();
    const rows = this.db!.prepare(
      `SELECT type, payload FROM events WHERE session_id=? AND seq>?
       AND type IN ('block_end','tool_result') ORDER BY seq`,
    ).all(token.sessionId, start) as Array<{ type: string; payload: string }>;
    for (const row of rows) {
      const event = JSON.parse(row.payload) as Record<string, unknown>;
      const toolUseId = typeof event.toolId === 'string' ? event.toolId : undefined;
      if (!toolUseId) continue;
      if (row.type === 'tool_result') calls.delete(toolUseId);
      else if (event.blockType === 'tool_use')
        calls.set(toolUseId, {
          toolUseId,
          toolName: typeof event.toolName === 'string' ? event.toolName : 'unknown',
          ...(typeof event.input === 'string' ? { input: event.input } : {}),
        });
    }
    return [...calls.values()];
  }

  /** Retention is acknowledged separately from provider startup admission. */
  setSendCommandPreparing(clientMsgId: string, preparing: boolean): void {
    this.db!.prepare('UPDATE send_commands SET preparing=? WHERE client_msg_id=?').run(
      preparing ? 1 : 0,
      clientMsgId,
    );
  }

  failSendCommand(clientMsgId: string, error: string): void {
    this.db!.prepare('UPDATE send_commands SET error = ? WHERE client_msg_id = ?').run(
      error,
      clientMsgId,
    );
  }

  /** Cold durable uncertainty and pre-registry startup ownership both block maintenance. */
  deploymentStartupPending(): boolean {
    return (
      this.ordinaryStartups.size > 0 ||
      !!this.db!.prepare(
        "SELECT 1 FROM send_commands c WHERE (json_extract(ordinary_admission,'$.state') IN ('reserved','uncertain') OR (preparing=1 AND error IS NULL)) AND NOT EXISTS (SELECT 1 FROM deployment_quarantines q WHERE q.session_id=c.session_id) LIMIT 1",
      ).get()
    );
  }
  private ordinaryStartups = new Map<string, number>();

  /** Synchronous with initial Symposium conversion; held across ordinary startup awaits. */
  reserveOrdinaryStartup(sessionIds: string[]): () => void {
    const ids = [...new Set(sessionIds)];
    for (const id of ids) {
      this.assertConversationIdentity(id);
      this.contextTransitions.assertAdmission(id, this.preparedContextEpoch(id));
      if (!this.deployment.canDispatch(id)) throw Error('Deployment holds ordinary startup');
      if (this.getSession(id)?.symposiumConfig)
        throw new Error('Use Symposium directed prompts for this session');
    }
    for (const id of ids) this.ordinaryStartups.set(id, (this.ordinaryStartups.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        const remaining = (this.ordinaryStartups.get(id) ?? 1) - 1;
        if (remaining) this.ordinaryStartups.set(id, remaining);
        else this.ordinaryStartups.delete(id);
      }
    };
  }

  #telosOwner: TelosOwnedDatabase;
  constructor(dbPath: string, logger?: EventStoreLogger) {
    this.log = logger ?? noopLogger;
    const owner = openTelosOwnedDatabase('events', dbPath);
    this.#telosOwner = owner;
    const db = owner.database;
    this.db = db;
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      db.exec(SCHEMA);
      this.prMonitor = new PrMonitorStore(db);
      this.githubReadQuota = new GitHubReadQuota(db);
      this.prWatchCoverage = new PrWatchCoverageStore(db);
      this.commandWithdrawals = new OrdinaryCommandWithdrawals({
        database: () => this.db!,
        hasConversation: (id) => !!this.getSession(id),
        hasSendCommand: (id) => !!this.getSendCommand(id),
        claimCommand: (id, fingerprint) => this.claimClientCommand(id, fingerprint),
      });
      this.removals = new SessionRemovalStore(db);
      this.ordinaryEarlyStarts = new OrdinaryEarlyStarts(() => this.db!);
      this.deployment = new DeploymentStore(db);
      this.contextTransitions = new OrdinaryContextTransitionStore(db);
      this.contextSnapshots = new ContextSnapshotStore({
        database: () => this.db!,
        hasSession: (id) => !!this.getSession(id),
      });
      db.exec(`CREATE TABLE IF NOT EXISTS ordinary_session_preparations (
      operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL UNIQUE,
      receipt TEXT NOT NULL, metadata TEXT NOT NULL);`);
      this.createSessionAdoptions(db);

      this.migratePromptTracking(db);
      this.migrateUsageTracking(db);
      this.migrateWorktreeTracking(db);
      this.migrateCloseTracking(db);
      this.migrateAttentionTracking(db);
      this.migrateSessionState(db);
      this.migrateExecutionState(db);
      this.migrateBootContext(db);
      this.migrateModelSelection(db);
      this.migrateSessionRuntimeBinding(db);
      if (
        !(db.prepare('PRAGMA table_info(send_commands)').all() as Array<{ name: string }>).some(
          (c) => c.name === 'ordinary_admission',
        )
      )
        db.exec('ALTER TABLE send_commands ADD COLUMN ordinary_admission TEXT');
      // The index's implicit rowid orders both the first and latest receipt.
      // Older conversations can have no receipts, so a miss must stay cheap.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_send_commands_ordinary_admission
        ON send_commands(session_id) WHERE ordinary_admission IS NOT NULL`);
      if (
        !(db.prepare('PRAGMA table_info(send_commands)').all() as Array<{ name: string }>).some(
          (c) => c.name === 'preparing',
        )
      )
        db.exec('ALTER TABLE send_commands ADD COLUMN preparing INTEGER NOT NULL DEFAULT 0');
      this.migrateSdkTranscriptVerification(db);
      this.migrateSymposium(db);
      this.migrateConversationSource(db);
      this.migrateUserMessageIndex(db);
      this.sessionOutputs = new SessionOutputReferenceStore(db);
      this.userSteering = new UserTurnSteeringStore(db, (sessionId, input, status) => {
        if (status === 'steering')
          this.append(sessionId, 'user_message', {
            v: 2,
            type: 'user_message',
            ts: Date.now(),
            messageId: input.requestId,
            text: input.text,
            steersMessageId: input.targetCommandId,
            commandState: 'steering',
            ...(input.images?.length
              ? {
                  images: input.images.map(
                    (image) => `data:${image.mediaType};base64,${image.data}`,
                  ),
                }
              : {}),
            ...(input.replyToMessageId
              ? { inReplyTo: this.getMessageReplyContext(sessionId, input.requestId) }
              : {}),
          });
        else
          this.append(sessionId, 'ordinary_command_state', {
            messageId: input.requestId,
            commandState:
              status === 'accepted' ? 'steered' : status === 'unconfirmed' ? 'uncertain' : 'failed',
          });
      });
      this.agentCommunication = new AgentCommunicationStore(db, (message) => {
        const senderName =
          this.getSession(message.senderConversationId)?.summary ?? message.senderConversationId;
        const recipientName =
          this.getSession(message.recipientConversationId)?.summary ??
          message.recipientConversationId;
        const timestamp = message.createdAt ?? Date.now();
        for (const [sessionId, direction] of [
          [message.senderConversationId, 'outgoing'],
          [message.recipientConversationId, 'incoming'],
        ]) {
          this.append(sessionId, 'agent_message', {
            type: 'agent_message',
            v: 2,
            ts: timestamp,
            projection: { message, direction, senderName, recipientName, timestamp },
          });
        }
      });
      this.sessionCollaborations = new SessionCollaborationStore(db, (membership) =>
        this.collaborationConversation.membershipChanged(membership),
      );
      this.collaborationConversation = new CollaborationConversationStore(db, {
        navigationUnavailable: (identity) =>
          this.log.info('Participant navigation record unavailable', {
            stage: 'participant_navigation',
            code: 'participant_navigation_record_unavailable',
            ...identity,
          }),
        sourceSetupAvailable: (id) =>
          this.isCollaborationParticipantAvailable(id) &&
          this.getSession(id)?.conversationSource !== 'external_import',
        ordinaryHistoryAvailable: (id) =>
          this.isCollaborationParticipantAvailable(id) &&
          this.getSession(id)?.conversationSource === 'external_import',
        membership: (id) => this.getSessionCollaboration(id),
        setMembership: (id, input) => this.setSessionCollaboration(id, input),
        beginMembership: (id, sourceSessionId) =>
          this.sessionCollaborations.start(id, sourceSessionId, (sessionId) =>
            this.isCollaborationParticipantAvailable(sessionId),
          ),
        available: (id) => {
          return this.isCollaborationParticipantAvailable(id);
        },
        settings: (id) => this.getOrdinaryConversationSettings(id),
        allocation: (operationId) => {
          const prepared = this.getOrdinarySessionPreparation(operationId);
          if (prepared) {
            const row = this.preparedSessionRow('operation_id', operationId)!;
            this.assertPreparedOrdinaryMetadata(prepared, JSON.parse(row.metadata));
            return {
              kind: 'prepared',
              sessionId: prepared.sessionId,
              settings: prepared.settings,
              firstCommandId: prepared.firstCommandId,
            };
          }
          const command = this.getSendCommand(operationId);
          if (command?.sessionId && this.getSession(command.sessionId)?.ordinaryWorkspaceId)
            return undefined;
          const admission = this.getOrdinaryCommandAdmission(operationId);
          if (!command?.sessionId || command.error || !admission) return undefined;
          const first = db
            .prepare(
              'SELECT client_msg_id FROM send_commands WHERE session_id=? ORDER BY rowid LIMIT 1',
            )
            .get(command.sessionId) as { client_msg_id: string } | undefined;
          if (first?.client_msg_id !== operationId) return undefined;
          return {
            kind: 'first-command',
            sessionId: command.sessionId,
            settings: {
              binding: admission.binding,
              selection: admission.selection,
              repositoryWorkspaceId: admission.workspace.workspaceId,
            },
          };
        },
      });

      this.log.info('EventStore initialized', { dbPath });

      this.stmts = {
        getInternalSdkExecution: db.prepare(INTERNAL_SDK_EXECUTION_SELECT),
        append: db.prepare(
          'INSERT INTO events (session_id, type, payload, seat_id, symposium_provenance) VALUES (?, ?, ?, ?, ?)',
        ),
        hasUserMessage: db.prepare(
          `SELECT 1 FROM events
         WHERE session_id = ? AND type = 'user_message'
           AND json_extract(payload, '$.messageId') = ?
         LIMIT 1`,
        ),
        eventsAfter: db.prepare(
          'SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance FROM events WHERE session_id = ? AND seq > ? ORDER BY seq',
        ),
        eventsAfterLimited: db.prepare(
          'SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?',
        ),
        latestWorktreePath: db.prepare(
          `SELECT json_extract(payload, '$.path') AS path FROM events
         WHERE session_id = ? AND type = 'worktree_opened'
           AND json_extract(payload, '$.repoName') = ?
         ORDER BY seq DESC LIMIT 1`,
        ),
        sessionEvents: db.prepare(
          'SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance FROM events WHERE session_id = ? ORDER BY seq',
        ),
        recentConversationText: db.prepare(
          `SELECT seq,type,
          json_extract(payload, '$.messageId') AS message_id,
          CASE
            WHEN type='user_message' THEN json_extract(payload, '$.text')
            WHEN type='block_delta' THEN json_extract(payload, '$.delta')
            ELSE ''
          END AS text
        FROM events
        WHERE session_id=? AND (
          type='user_message' OR type='message_end' OR
          (type='block_delta' AND json_extract(payload, '$.blockType')='text')
        )
        ORDER BY seq DESC LIMIT ?`,
        ),
        getSession: db.prepare('SELECT * FROM sessions WHERE session_id = ?'),
        listSessions: db.prepare(
          `SELECT s.* FROM sessions s WHERE s.is_hidden = 0
         AND ${REGISTERED_CONVERSATION_SQL} ORDER BY s.updated_at DESC`,
        ),
        listSessionsLimited: db.prepare(
          `SELECT s.* FROM sessions s WHERE s.is_hidden = 0
         AND ${REGISTERED_CONVERSATION_SQL} ORDER BY s.updated_at DESC LIMIT ?`,
        ),
        markInactive: db.prepare(
          "UPDATE sessions SET is_active = 0, updated_at = unixepoch('now', 'subsec') * 1000 WHERE session_id = ?",
        ),
        hide: db.prepare(
          "UPDATE sessions SET is_hidden = 1, updated_at = unixepoch('now', 'subsec') * 1000 WHERE session_id = ?",
        ),
        recordUsage: db.prepare(
          `UPDATE sessions SET
          input_tokens = ?,
          output_tokens = ?,
          cache_read_tokens = ?,
          cache_creation_tokens = ?,
          total_cost_usd = ?,
          num_turns = ?,
          duration_ms = ?,
          duration_api_ms = ?,
          updated_at = unixepoch('now', 'subsec') * 1000
        WHERE session_id = ?`,
        ),
        updateLastSpeaker: db.prepare(
          `UPDATE sessions SET
          last_speaker = ?,
          last_speaker_at = unixepoch('now', 'subsec') * 1000,
          updated_at = unixepoch('now', 'subsec') * 1000
        WHERE session_id = ?`,
        ),
        getAttentionSessions: db.prepare(
          `SELECT s.* FROM sessions s
         WHERE s.is_hidden = 0 AND ${REGISTERED_CONVERSATION_SQL}
           AND s.last_speaker = 'assistant'
         ORDER BY s.last_speaker_at DESC
         LIMIT 10`,
        ),
        setSessionState: db.prepare(
          `UPDATE sessions SET
          state = ?,
          last_state_change = ?,
          is_active = ?,
          updated_at = unixepoch('now', 'subsec') * 1000
        WHERE session_id = ?`,
        ),
        getSessionState: db.prepare('SELECT state FROM sessions WHERE session_id = ?'),
      };

      this.sessionMetadata = new SessionMetadataStore({
        database: () => this.db,
        statements: this.stmts,
        assertConversationIdentity: (id) => this.assertConversationIdentity(id),
        getInternalSdkExecution: (id) => this.getInternalSdkExecution(id),
        upsertSession: (meta) => this.upsertSession(meta),
      });
      this.sessionLearning = new SessionLearningStore({
        database: () => this.db!,
        getSession: (id) => this.getSession(id),
      });
      this.ordinaryWorkspaceSessions = new OrdinaryWorkspaceSessionStore({
        database: () => this.db,
        getSession: (id) => this.getSession(id),
        getSessionRuntimeBinding: (id) => this.getSessionRuntimeBinding(id),
        createSessionWithRuntimeBinding: (meta, binding) =>
          this.createSessionWithRuntimeBinding(meta, binding),
        getSendCommand: (id) => this.getSendCommand(id),
        getOrdinaryInitialCommandId: (id) => this.getOrdinaryInitialCommandId(id),
        getLatestOrdinaryCommandAdmission: (id) => this.getLatestOrdinaryCommandAdmission(id),
        admit: (meta, binding, command, operation) => {
          const prepared = this.ordinaryWorkspaceSessions.get(operation);
          if (!prepared) throw Error('Original ordinary workspace preparation required');
          return this.admitOrdinaryCommand(
            meta,
            binding,
            command,
            prepared.settings.binding.execution.location,
            operation,
          );
        },
      });
      this.executionLedger = new ExecutionLedger<SessionRow>({
        database: () => this.db,
        statements: this.stmts,
        assertConversationIdentity: (id) => this.assertConversationIdentity(id),
        assertExecutionAdmission: (id, commandId) => {
          if (commandId) this.assertClientCommandNotWithdrawn(commandId);
          this.removals.assertAdmissible(id);
          this.contextTransitions.assertAdmission(id, this.preparedContextEpoch(id));
          if (commandId && this.getSendCommand(commandId))
            this.assertOrdinaryContextCommand(id, commandId);
          else
            // Unstamped legacy execution cannot borrow a newer preparation scope.
            this.contextTransitions.assertAdmission(id, 0);
          if (!this.deployment.canDispatch(id))
            throw Error('Server deployment has paused execution admission');
        },
        isRegisteredConversation: (row) => isRegisteredConversation(rowToSession(row)),
        getExecutionAdmission: (id, command) => this.getExecutionAdmission(id, command),
        getProviderAttempts: (token) => this.getProviderAttempts(token),
        transitionProviderAttempt: (token, phase, reason) =>
          this.transitionProviderAttempt(token, phase, reason),
        transitionExecution: (token, phase, reason) =>
          this.transitionExecution(token, phase, reason),
      });
      this.sessionLifecycle = new SessionLifecycleStore({
        database: () => this.db,
        statements: this.stmts,
        logger: this.log,
        getSession: (id) => this.getSession(id),
        getSessionClientState: (id) => this.getSessionClientState(id),
        append: (id, type, payload) => this.append(id, type, payload),
        setSessionState: (id, state, opts) => this.setSessionState(id, state, opts),
        toClientState,
      });
      this.conversationReplay = new ConversationReplayStore<EventRow>({
        database: () => this.db,
        statements: this.stmts,
        eventFromRow: (row) => rowToEvent(row),
        getSession: (id) => this.getSession(id),
        getSessionClientState: (id) => this.getSessionClientState(id),
        getProviderAttempts: (token) => this.getProviderAttempts(token),
        toClientState,
      });
      this.agentCommunication.recoverInterruptedAdmissions(
        (commandId) => !!this.getSendCommand(commandId),
      );
      this.agentCommunication.backfillTranscript();
      owner.seal();
    } catch (error) {
      owner.close();
      throw error;
    }
  }

  private migratePromptTracking(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('learning_policy'))
      db.exec('ALTER TABLE sessions ADD COLUMN learning_policy TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS session_learning_captures (
      session_id TEXT NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      event_seq INTEGER NOT NULL UNIQUE, receipt TEXT NOT NULL,
      PRIMARY KEY(session_id,request_id))`);
    if (!columnNames.has('prompt_count')) {
      db.exec('ALTER TABLE sessions ADD COLUMN prompt_count INTEGER NOT NULL DEFAULT 0');
      this.log.info('migrated sessions table: added prompt_count');
    }
    if (!columnNames.has('manually_renamed')) {
      db.exec('ALTER TABLE sessions ADD COLUMN manually_renamed INTEGER NOT NULL DEFAULT 0');
      this.log.info('migrated sessions table: added manually_renamed');
    }
    if (!columnNames.has('initial_prompt')) {
      db.exec('ALTER TABLE sessions ADD COLUMN initial_prompt TEXT');
      this.log.info('migrated sessions table: added initial_prompt');
    }
    if (!columnNames.has('initial_message_id')) {
      db.exec('ALTER TABLE sessions ADD COLUMN initial_message_id TEXT');
      this.log.info('migrated sessions table: added initial_message_id');
    }
  }

  private migrateUsageTracking(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    const migrations: Array<[string, string]> = [
      ['input_tokens', 'ALTER TABLE sessions ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0'],
      ['output_tokens', 'ALTER TABLE sessions ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0'],
      [
        'cache_read_tokens',
        'ALTER TABLE sessions ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0',
      ],
      [
        'cache_creation_tokens',
        'ALTER TABLE sessions ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0',
      ],
      ['total_cost_usd', 'ALTER TABLE sessions ADD COLUMN total_cost_usd REAL NOT NULL DEFAULT 0'],
      ['num_turns', 'ALTER TABLE sessions ADD COLUMN num_turns INTEGER NOT NULL DEFAULT 0'],
      ['duration_ms', 'ALTER TABLE sessions ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0'],
      [
        'duration_api_ms',
        'ALTER TABLE sessions ADD COLUMN duration_api_ms INTEGER NOT NULL DEFAULT 0',
      ],
      ['goal_id', 'ALTER TABLE sessions ADD COLUMN goal_id TEXT'],
      ['telos_task_id', 'ALTER TABLE sessions ADD COLUMN telos_task_id TEXT'],
    ];
    for (const [col, sql] of migrations) {
      if (!columnNames.has(col)) {
        db.exec(sql);
        this.log.info(`migrated sessions table: added ${col}`);
      }
    }
  }

  private migrateWorktreeTracking(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('wt_id')) {
      db.exec('ALTER TABLE sessions ADD COLUMN wt_id TEXT');
      this.log.info('migrated sessions table: added wt_id');
    }
  }

  /**
   * A worker rotation's successor adopts its predecessor's repository task
   * (docs/features/worker-rotation.md, "Workspace transfer"). Its prepared
   * session lives here, never in `ordinary_session_preparations`, whose
   * UNIQUE(workspace_id) keeps enforcing one ordinary preparation per
   * workspace. The schema enforces the adoption invariants:
   * - exclusivity: at most one `active` adoption per workspace across all
   *   launches (partial unique index), and one per workspace and launch;
   * - custody chain: a new adoption is admitted only from the workspace's
   *   current holder (its active adoption, released by this insert in the
   *   same transaction, or, before any adoption moved it on, its ordinary
   *   preparation), and no ordinary preparation is admitted for a workspace
   *   an adoption holds or moved on;
   * - each row is bound to its receipt; operation and session identities are
   *   disjoint from ordinary preparations.
   * States: active (holds the tree), released (handed on to `released_by`),
   * returned (given back unused; its predecessor's row is active again).
   * Additive only: earlier releases ignore this table; its triggers only refuse.
   */
  private createSessionAdoptions(db: Database.Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS ordinary_session_adoptions (
      operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL,
      rotation_holder TEXT NOT NULL CHECK (length(rotation_holder) BETWEEN 1 AND 200),
      predecessor_session_id TEXT NOT NULL CHECK (predecessor_session_id <> session_id),
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','released','returned')),
      released_by TEXT CHECK ((state = 'released') = (released_by IS NOT NULL)),
      receipt TEXT NOT NULL, metadata TEXT NOT NULL,
      UNIQUE (workspace_id, rotation_holder),
      CHECK (json_extract(receipt, '$.allocationOperationId') = operation_id
        AND json_extract(receipt, '$.sessionId') = session_id
        AND json_extract(receipt, '$.workspaceId') = workspace_id));
    CREATE UNIQUE INDEX IF NOT EXISTS ordinary_session_adoptions_active
      ON ordinary_session_adoptions(workspace_id) WHERE state = 'active';
    CREATE TRIGGER IF NOT EXISTS ordinary_session_adoptions_disjoint
      BEFORE INSERT ON ordinary_session_adoptions
      WHEN EXISTS (SELECT 1 FROM ordinary_session_preparations
        WHERE operation_id = NEW.operation_id OR session_id = NEW.session_id)
      BEGIN SELECT RAISE(ABORT, 'ordinary session adoption identity is already prepared'); END;
    CREATE TRIGGER IF NOT EXISTS ordinary_session_adoptions_holder
      BEFORE INSERT ON ordinary_session_adoptions
      WHEN NEW.state <> 'active' OR NOT (
        EXISTS (SELECT 1 FROM ordinary_session_adoptions a
          WHERE a.workspace_id = NEW.workspace_id AND a.session_id = NEW.predecessor_session_id
            AND a.state = 'released' AND a.released_by = NEW.operation_id)
        OR (
          NOT EXISTS (SELECT 1 FROM ordinary_session_adoptions a
            WHERE a.workspace_id = NEW.workspace_id AND a.state IN ('active','released'))
          AND NOT EXISTS (SELECT 1 FROM ordinary_session_preparations p
            WHERE p.workspace_id = NEW.workspace_id AND p.session_id <> NEW.predecessor_session_id)))
      BEGIN SELECT RAISE(ABORT, 'ordinary session adoption is not from the workspace holder'); END;
    CREATE TRIGGER IF NOT EXISTS ordinary_session_preparations_disjoint
      BEFORE INSERT ON ordinary_session_preparations
      WHEN EXISTS (SELECT 1 FROM ordinary_session_adoptions
        WHERE operation_id = NEW.operation_id OR session_id = NEW.session_id
          OR (workspace_id = NEW.workspace_id AND state IN ('active','released')))
      BEGIN SELECT RAISE(ABORT, 'ordinary session preparation identity or workspace is adopted'); END;`);
  }

  /**
   * Read-only twin of the `ordinary_session_adoptions_holder` trigger, for the
   * custody owner to refuse before it moves anything: whether `successor` may
   * adopt `workspaceId` from `predecessor` (or already did). Throws when not.
   */
  assertSessionAdoptableFrom(workspaceId: string, predecessor: string, successor: string): void {
    const db = this.db!;
    const active = db
      .prepare(
        "SELECT session_id FROM ordinary_session_adoptions WHERE workspace_id=? AND state='active'",
      )
      .get(workspaceId) as { session_id: string } | undefined;
    if (active) {
      if (active.session_id === predecessor || active.session_id === successor) return;
      throw Error('Another session adoption holds this workspace');
    }
    if (
      db
        .prepare(
          "SELECT 1 FROM ordinary_session_adoptions WHERE workspace_id=? AND state='released'",
        )
        .get(workspaceId)
    )
      throw Error('This workspace was handed on without a current holder');
    const prepared = db
      .prepare('SELECT session_id FROM ordinary_session_preparations WHERE workspace_id=?')
      .get(workspaceId) as { session_id: string } | undefined;
    if (prepared && prepared.session_id !== predecessor)
      throw Error('Another ordinary session holds this workspace');
  }

  /**
   * A rotation successor that ran nothing gave its workspace back
   * ("Workspace transfer", step 4): its adoption is returned and the one it
   * replaced (if any) holds the tree again. Idempotent.
   */
  returnSessionAdoption(sessionId: string): void {
    this.db!.transaction(() => {
      const row = this.db!.prepare(
        'SELECT operation_id, state FROM ordinary_session_adoptions WHERE session_id=?',
      ).get(sessionId) as { operation_id: string; state: string } | undefined;
      if (!row) throw Error('Ordinary session adoption is unknown');
      if (row.state === 'returned') return;
      if (row.state !== 'active') throw Error('Ordinary session adoption was handed on');
      this.db!.prepare(
        "UPDATE ordinary_session_adoptions SET state='returned' WHERE operation_id=? AND state='active'",
      ).run(row.operation_id);
      this.db!.prepare(
        `UPDATE ordinary_session_adoptions SET state='active', released_by=NULL
          WHERE released_by=? AND state='released'`,
      ).run(row.operation_id);
    }).immediate();
  }

  /** One prepared-session row by operation or session id, ordinary or adopted. */
  private preparedSessionRow(by: 'operation_id' | 'session_id', value: string) {
    for (const table of ['ordinary_session_preparations', 'ordinary_session_adoptions'] as const) {
      const row = this.#statement(
        `SELECT operation_id, receipt, metadata FROM ${table} WHERE ${by}=?`,
      ).get(value) as { operation_id: string; receipt: string; metadata: string } | undefined;
      if (row) return { ...row, table };
    }
    return undefined;
  }

  /** Scaffolding — column + mapping wired up, callers added when session lifecycle overhaul lands. */
  private migrateCloseTracking(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('closed_by')) {
      db.exec('ALTER TABLE sessions ADD COLUMN closed_by TEXT');
      this.log.info('migrated sessions table: added closed_by');
    }
  }

  private migrateAttentionTracking(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('last_speaker')) {
      db.exec('ALTER TABLE sessions ADD COLUMN last_speaker TEXT');
      this.log.info('migrated sessions table: added last_speaker');
    }
    if (!columnNames.has('last_speaker_at')) {
      db.exec('ALTER TABLE sessions ADD COLUMN last_speaker_at INTEGER');
      this.log.info('migrated sessions table: added last_speaker_at');
    }
    // Attention refreshes need only the newest visible assistant sessions.
    // Order candidates before reading their potentially large context payloads;
    // registration and internal-SDK exclusion still run freshly in the query.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_attention
      ON sessions(last_speaker_at DESC)
      WHERE is_hidden = 0 AND last_speaker = 'assistant'`);
  }

  private migrateSessionState(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('state')) {
      db.exec("ALTER TABLE sessions ADD COLUMN state TEXT DEFAULT 'ENDED'");
      this.log.info('migrated sessions table: added state');
    }
    if (!columnNames.has('last_state_change')) {
      db.exec('ALTER TABLE sessions ADD COLUMN last_state_change INTEGER');
      this.log.info('migrated sessions table: added last_state_change');
    }
  }

  private migrateExecutionState(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((column) => column.name));
    const migrations: Array<[string, string]> = [
      [
        'execution_generation',
        'ALTER TABLE sessions ADD COLUMN execution_generation INTEGER NOT NULL DEFAULT 0',
      ],
      ['execution_id', 'ALTER TABLE sessions ADD COLUMN execution_id TEXT'],
      ['execution_phase', 'ALTER TABLE sessions ADD COLUMN execution_phase TEXT'],
      [
        'execution_terminal_reason',
        'ALTER TABLE sessions ADD COLUMN execution_terminal_reason TEXT',
      ],
      ['execution_updated_at', 'ALTER TABLE sessions ADD COLUMN execution_updated_at INTEGER'],
    ];
    for (const [column, sql] of migrations) {
      if (!columnNames.has(column)) {
        db.exec(sql);
        this.log.info(`migrated sessions table: added ${column}`);
      }
    }
  }

  private migrateBootContext(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('agent_profile'))
      db.exec('ALTER TABLE sessions ADD COLUMN agent_profile TEXT');
    if (!columnNames.has('agent_context'))
      db.exec('ALTER TABLE sessions ADD COLUMN agent_context TEXT');
    db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_agent_context
      BEFORE UPDATE OF agent_context ON sessions
      WHEN OLD.agent_context IS NOT NULL AND NEW.agent_context IS NOT OLD.agent_context
      BEGIN SELECT RAISE(ABORT, 'Agent context binding is immutable'); END`);
    if (!columnNames.has('agent_name')) {
      db.exec('ALTER TABLE sessions ADD COLUMN agent_name TEXT');
      this.log.info('migrated sessions table: added agent_name');
    }
    if (!columnNames.has('account_binding')) {
      db.exec('ALTER TABLE sessions ADD COLUMN account_binding TEXT');
      this.log.info('migrated sessions table: added account_binding');
    }
    if (!columnNames.has('boot_context')) {
      db.exec('ALTER TABLE sessions ADD COLUMN boot_context TEXT');
      this.log.info('migrated sessions table: added boot_context');
    }
  }

  private migrateModelSelection(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('repository_workspace_id')) {
      db.exec('ALTER TABLE sessions ADD COLUMN repository_workspace_id TEXT');
      this.log.info('migrated sessions table: added repository_workspace_id');
    }
    if (!columnNames.has('ordinary_workspace_id'))
      db.exec('ALTER TABLE sessions ADD COLUMN ordinary_workspace_id TEXT');
    if (!columnNames.has('selected_model')) {
      db.exec('ALTER TABLE sessions ADD COLUMN selected_model TEXT');
      this.log.info('migrated sessions table: added selected_model');
    }
    if (!columnNames.has('reasoning_effort')) {
      db.exec('ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT');
      this.log.info('migrated sessions table: added reasoning_effort');
    }
  }

  private migrateSessionRuntimeBinding(db: Database.Database): void {
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'ordinary_local_vertex_custody'))
      db.exec('ALTER TABLE sessions ADD COLUMN ordinary_local_vertex_custody TEXT');
    if (!columns.some((column) => column.name === 'runtime_binding')) {
      db.exec('ALTER TABLE sessions ADD COLUMN runtime_binding TEXT');
      this.log.info('migrated sessions table: added runtime_binding');
    }
  }

  private migrateConversationSource(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'conversation_source'))
      db.exec(
        "ALTER TABLE sessions ADD COLUMN conversation_source TEXT NOT NULL DEFAULT 'legacy' CHECK (conversation_source IN ('mitzo', 'external_import', 'legacy'))",
      );
    // Freeze controller-authored admission before recovery clears is_active.
    // Run for remaining legacy rows on every upgrade/restart; the promotion is
    // idempotent and never depends on provider files or transcript verification.
    db.exec(`UPDATE sessions AS s SET conversation_source = 'mitzo'
      WHERE s.conversation_source = 'legacy'
        AND ${LEGACY_CONVERSATION_EVIDENCE_SQL}
        AND NOT EXISTS (SELECT 1 FROM internal_sdk_executions i
          WHERE i.sdk_session_id = s.session_id)`);
  }

  private migrateSdkTranscriptVerification(db: Database.Database): void {
    const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'sdk_transcript_verified')) {
      db.exec('ALTER TABLE sessions ADD COLUMN sdk_transcript_verified INTEGER NOT NULL DEFAULT 0');
    }
  }

  private migrateSymposium(db: Database.Database): void {
    db.transaction(() => {
      const columns = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
      const names = new Set(columns.map((column) => column.name));
      if (!names.has('session_type')) {
        db.exec("ALTER TABLE sessions ADD COLUMN session_type TEXT NOT NULL DEFAULT 'chat'");
      }
      if (!names.has('symposium_config')) {
        db.exec('ALTER TABLE sessions ADD COLUMN symposium_config TEXT');
      }
      if (!names.has('symposium_revision')) {
        db.exec('ALTER TABLE sessions ADD COLUMN symposium_revision INTEGER NOT NULL DEFAULT 0');
      }
      const events = db.prepare("PRAGMA table_info('events')").all() as Array<{ name: string }>;
      if (!events.some((column) => column.name === 'seat_id')) {
        db.exec('ALTER TABLE events ADD COLUMN seat_id TEXT');
      }
      if (!events.some((column) => column.name === 'symposium_provenance')) {
        db.exec('ALTER TABLE events ADD COLUMN symposium_provenance TEXT');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS symposium_configuration_operations (
          session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, receipt_json TEXT NOT NULL,
          PRIMARY KEY(session_id, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS symposium_anchor_transfers (
          session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          request TEXT NOT NULL, config TEXT NOT NULL, occurred_at INTEGER NOT NULL,
          PRIMARY KEY(session_id, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS symposium_session_allocations (
          idempotency_key TEXT PRIMARY KEY,
          request_fingerprint TEXT NOT NULL,
          session_id TEXT NOT NULL UNIQUE,
          profile_selections TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS symposium_admissions (
          admission_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          seat_id TEXT NOT NULL,
          decision TEXT NOT NULL CHECK (decision IN ('admitted', 'refused')),
          reason TEXT,
          idempotency_key TEXT NOT NULL,
          config_revision INTEGER NOT NULL,
          provider TEXT NOT NULL,
          account_id TEXT NOT NULL,
          model TEXT NOT NULL,
          account_profile_revision TEXT NOT NULL,
          isolation_domain_id TEXT NOT NULL,
          isolation_domain_revision INTEGER NOT NULL,
          decided_at INTEGER NOT NULL,
          UNIQUE (session_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_symposium_admissions_seat
          ON symposium_admissions (session_id, seat_id, config_revision, decided_at);

        CREATE TABLE IF NOT EXISTS symposium_deliveries (
          delivery_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          source_seat_id TEXT,
          source_message_id TEXT,
          recipient_seat_ids TEXT NOT NULL,
          original_content TEXT NOT NULL,
          delivered_content TEXT,
          status TEXT NOT NULL CHECK (status IN (
            'awaiting_intervention', 'ready', 'delivering', 'delivered',
            'dropped', 'failed', 'cancelled', 'recovery_required'
          )),
          intervention TEXT CHECK (intervention IS NULL OR intervention IN (
            'approve', 'edit', 'replace', 'drop', 'retry'
          )),
          intervention_reason TEXT,
          idempotency_key TEXT NOT NULL,
          config_revision INTEGER NOT NULL,
          source_provenance TEXT,
          cancellation_reason TEXT,
          cancellation_idempotency_key TEXT,
          cancelled_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (session_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_symposium_deliveries_session
          ON symposium_deliveries (session_id, created_at, delivery_id);

        CREATE TABLE IF NOT EXISTS symposium_application_delivery_controls (
          delivery_id TEXT PRIMARY KEY REFERENCES symposium_deliveries(delivery_id),
          workflow_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          policy_reservation_id TEXT NOT NULL,
          epoch INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL CHECK (state IN ('held', 'armed')),
          permit_hash TEXT,
          UNIQUE (workflow_id, attempt_id)
        );

        CREATE TABLE IF NOT EXISTS symposium_delivery_recipients (
          delivery_id TEXT NOT NULL,
          seat_id TEXT NOT NULL,
          recipient_order INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN (
            'pending', 'executing', 'delivered', 'failed', 'cancelled', 'recovery_required'
          )),
          idempotency_key TEXT NOT NULL UNIQUE,
          config_revision INTEGER NOT NULL,
          account_profile_revision TEXT NOT NULL,
          seat_profile_revision TEXT NOT NULL,
          context_grant_id TEXT NOT NULL,
          context_grant_revision INTEGER NOT NULL,
          authority_grant_id TEXT NOT NULL,
          authority_grant_revision INTEGER NOT NULL,
          isolation_domain_id TEXT NOT NULL,
          isolation_domain_revision INTEGER NOT NULL,
          provider_thread_id TEXT,
          result_content TEXT,
          cost_usd REAL NOT NULL DEFAULT 0,
          cost_known INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (delivery_id, seat_id),
          FOREIGN KEY (delivery_id) REFERENCES symposium_deliveries(delivery_id)
        );

        CREATE TABLE IF NOT EXISTS symposium_interventions (
          intervention_id INTEGER PRIMARY KEY AUTOINCREMENT,
          delivery_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('approve', 'edit', 'replace', 'drop', 'retry')),
          content TEXT,
          reason TEXT,
          idempotency_key TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (delivery_id, idempotency_key),
          FOREIGN KEY (delivery_id) REFERENCES symposium_deliveries(delivery_id)
        );

        CREATE TABLE IF NOT EXISTS symposium_seat_threads (
          session_id TEXT NOT NULL,
          seat_id TEXT NOT NULL,
          binding_key TEXT NOT NULL,
          provider_thread_id TEXT NOT NULL,
          config_revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, seat_id, binding_key)
        );

        CREATE TABLE IF NOT EXISTS symposium_seat_execution_claims (
          session_id TEXT NOT NULL,
          seat_id TEXT NOT NULL,
          binding_key TEXT NOT NULL,
          delivery_id TEXT NOT NULL,
          recipient_idempotency_key TEXT NOT NULL,
          claim_token TEXT NOT NULL UNIQUE,
          claimed_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, seat_id, binding_key),
          FOREIGN KEY (delivery_id) REFERENCES symposium_deliveries(delivery_id)
        );
        CREATE INDEX IF NOT EXISTS idx_symposium_seat_execution_claims_delivery
          ON symposium_seat_execution_claims (delivery_id);

        CREATE TABLE IF NOT EXISTS symposium_recipient_attempts (
          attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
          delivery_id TEXT NOT NULL,
          seat_id TEXT NOT NULL,
          attempt_number INTEGER NOT NULL,
          idempotency_key TEXT NOT NULL,
          claim_token TEXT,
          dispatched_content TEXT,
          dispatch_seq INTEGER,
          symposium_provenance TEXT,
          status TEXT NOT NULL CHECK (status IN (
            'executing', 'delivered', 'failed', 'cancelled', 'recovery_required'
          )),
          provider_thread_id TEXT,
          provider_turn_id TEXT,
          accepted_at INTEGER,
          result_content TEXT,
          cost_usd REAL NOT NULL DEFAULT 0,
          cost_known INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          started_at INTEGER NOT NULL,
          completed_at INTEGER,
          updated_at INTEGER NOT NULL,
          UNIQUE (delivery_id, seat_id, attempt_number),
          FOREIGN KEY (delivery_id) REFERENCES symposium_deliveries(delivery_id)
        );
        CREATE INDEX IF NOT EXISTS idx_symposium_recipient_attempts_delivery
          ON symposium_recipient_attempts (delivery_id, seat_id, attempt_number);
        CREATE TABLE IF NOT EXISTS symposium_membership (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
          state TEXT NOT NULL, action TEXT NOT NULL, config_revision INTEGER NOT NULL,
          binding_key TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL,
          idempotency_key TEXT NOT NULL, occurred_at INTEGER NOT NULL,
          replaces_seat_id TEXT, replaced_by_seat_id TEXT,
          PRIMARY KEY(session_id, seat_id, generation), UNIQUE(session_id, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS symposium_membership_reconciliation (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','confirmed','recovery_required')),
          PRIMARY KEY(session_id, seat_id, generation),
          FOREIGN KEY(session_id, seat_id, generation)
            REFERENCES symposium_membership(session_id, seat_id, generation)
        );
        CREATE TABLE IF NOT EXISTS symposium_seat_sandboxes (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
          runtime_id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL,
          provider_name TEXT NOT NULL, provider_id TEXT NOT NULL,
          provider_type TEXT NOT NULL, model TEXT NOT NULL,
          sandbox_name TEXT, physical_id TEXT UNIQUE,
          creation_started INTEGER NOT NULL DEFAULT 0,
          creation_completed INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL CHECK(state IN ('reserved','ready','stopped')),
          PRIMARY KEY(session_id, seat_id, generation),
          FOREIGN KEY(session_id, seat_id, generation)
            REFERENCES symposium_membership(session_id, seat_id, generation)
        );
        -- A lifecycle operation holds this fence across gateway I/O. An orphaned
        -- fence is deliberately retained after a process crash for reconciliation.
        CREATE TABLE IF NOT EXISTS symposium_seat_lifecycle_fences (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, token TEXT NOT NULL,
          PRIMARY KEY(session_id, seat_id)
        );
        CREATE TABLE IF NOT EXISTS symposium_seat_lifecycle_owners (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, token TEXT NOT NULL,
          owner_json TEXT NOT NULL, PRIMARY KEY(session_id,seat_id)
        );
        CREATE TABLE IF NOT EXISTS symposium_seat_lifecycle_recoveries (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, prior_token TEXT NOT NULL,
          token TEXT NOT NULL, seal_fence_id TEXT NOT NULL, prior_owner_json TEXT NOT NULL,
          owner_json TEXT NOT NULL, PRIMARY KEY(session_id,seat_id,prior_token)
        );
        -- A seal intent is an enduring deny fence, never a completed artifact receipt.
        CREATE TABLE IF NOT EXISTS symposium_artifact_seal_intents (
          session_id TEXT PRIMARY KEY, fence_id TEXT NOT NULL UNIQUE,
          selection_json TEXT NOT NULL, intent_json TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_symposium_one_replacement
          ON symposium_membership(session_id,replaces_seat_id)
          WHERE replaces_seat_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS symposium_creation_recoveries (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
          request_json TEXT NOT NULL, result_json TEXT,
          PRIMARY KEY(session_id,seat_id,generation)
        );
        CREATE TABLE IF NOT EXISTS symposium_creation_recovery_authorizations (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
          actor TEXT NOT NULL, revision INTEGER NOT NULL, execution_token TEXT,
          PRIMARY KEY(session_id,seat_id,generation)
        );
        CREATE TABLE IF NOT EXISTS symposium_creation_recovery_handoffs (
          session_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
          idempotency_key TEXT NOT NULL, request_json TEXT NOT NULL, receipt_json TEXT NOT NULL,
          PRIMARY KEY(session_id,seat_id,generation,idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS symposium_late_results (
          delivery_id TEXT NOT NULL, seat_id TEXT NOT NULL, claim_token TEXT NOT NULL,
          provider_thread_id TEXT NOT NULL, result_content TEXT NOT NULL,
          cost_usd REAL NOT NULL, cost_known INTEGER NOT NULL DEFAULT 0, observed_at INTEGER NOT NULL,
          symposium_provenance TEXT,
          PRIMARY KEY(delivery_id,seat_id,claim_token),
          FOREIGN KEY(delivery_id) REFERENCES symposium_deliveries(delivery_id)
        );
      `);
      const seatSandboxColumns = db
        .prepare("PRAGMA table_info('symposium_seat_sandboxes')")
        .all() as Array<{ name: string }>;
      if (!seatSandboxColumns.some((column) => column.name === 'creation_started'))
        db.exec(
          'ALTER TABLE symposium_seat_sandboxes ADD COLUMN creation_started INTEGER NOT NULL DEFAULT 0',
        );
      if (!seatSandboxColumns.some((column) => column.name === 'creation_completed'))
        db.exec(
          'ALTER TABLE symposium_seat_sandboxes ADD COLUMN creation_completed INTEGER NOT NULL DEFAULT 0',
        );
      for (const column of [
        'creation_phase',
        'creation_failure_code',
        'terminal_create_receipt_json',
      ])
        if (!seatSandboxColumns.some((item) => item.name === column))
          db.exec(`ALTER TABLE symposium_seat_sandboxes ADD COLUMN ${column} TEXT`);
      const deliveryColumns = db
        .prepare("PRAGMA table_info('symposium_deliveries')")
        .all() as Array<{ name: string }>;
      if (!deliveryColumns.some((column) => column.name === 'source_message_id')) {
        db.exec('ALTER TABLE symposium_deliveries ADD COLUMN source_message_id TEXT');
      }
      for (const table of [
        'symposium_delivery_recipients',
        'symposium_recipient_attempts',
        'symposium_late_results',
      ]) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === 'cost_known')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN cost_known INTEGER NOT NULL DEFAULT 0`);
          // Legacy zeros could mean omitted provider cost. Preserve that uncertainty.
          db.exec(`UPDATE ${table} SET cost_known = 1 WHERE cost_usd > 0`);
        }
      }
      const sealColumns = db
        .prepare('PRAGMA table_info(symposium_artifact_seal_intents)')
        .all() as Array<{ name: string }>;
      if (!sealColumns.some((column) => column.name === 'volume_generation')) {
        db.exec(`ALTER TABLE symposium_artifact_seal_intents RENAME TO symposium_artifact_seal_intents_legacy;
          CREATE TABLE symposium_artifact_seal_intents (
            session_id TEXT NOT NULL, volume_generation TEXT NOT NULL, fence_id TEXT NOT NULL UNIQUE,
            selection_json TEXT NOT NULL, intent_json TEXT NOT NULL, PRIMARY KEY(session_id,volume_generation));
          INSERT INTO symposium_artifact_seal_intents SELECT session_id,json_extract(selection_json,'$.artifact.volumeGeneration'),fence_id,selection_json,intent_json FROM symposium_artifact_seal_intents_legacy;
          DROP TABLE symposium_artifact_seal_intents_legacy;`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS symposium_artifact_reader_admissions (
        reader_admission_id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
        binding_json TEXT NOT NULL, receipt_json TEXT,
        UNIQUE(session_id,reader_admission_id));`);
      db.exec(`CREATE TABLE IF NOT EXISTS symposium_artifact_admissions (
        transition_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, child_generation TEXT NOT NULL UNIQUE,
        binding_json TEXT NOT NULL, receipt_json TEXT, UNIQUE(session_id,transition_id));`);
      for (const table of [
        'symposium_seat_sandboxes',
        'symposium_delivery_recipients',
        'symposium_admissions',
      ]) {
        if (
          !(db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
            (column) => column.name === 'artifact_json',
          )
        )
          db.exec(`ALTER TABLE ${table} ADD COLUMN artifact_json TEXT`);
      }
      const recipientColumns = db
        .prepare("PRAGMA table_info('symposium_delivery_recipients')")
        .all() as Array<{ name: string }>;
      if (!recipientColumns.some((column) => column.name === 'membership_generation')) {
        db.exec(
          'ALTER TABLE symposium_delivery_recipients ADD COLUMN membership_generation INTEGER NOT NULL DEFAULT 0',
        );
      }
      const admissionColumns = db
        .prepare("PRAGMA table_info('symposium_admissions')")
        .all() as Array<{ name: string }>;
      if (!admissionColumns.some((column) => column.name === 'membership_generation')) {
        db.exec(
          'ALTER TABLE symposium_admissions ADD COLUMN membership_generation INTEGER NOT NULL DEFAULT 0',
        );
      }
      const attemptColumns = db
        .prepare("PRAGMA table_info('symposium_recipient_attempts')")
        .all() as Array<{ name: string }>;
      if (!attemptColumns.some((column) => column.name === 'claim_token')) {
        db.exec('ALTER TABLE symposium_recipient_attempts ADD COLUMN claim_token TEXT');
      }
      if (!attemptColumns.some((column) => column.name === 'dispatched_content')) {
        db.exec('ALTER TABLE symposium_recipient_attempts ADD COLUMN dispatched_content TEXT');
      }
      if (!attemptColumns.some((column) => column.name === 'dispatch_seq')) {
        db.exec('ALTER TABLE symposium_recipient_attempts ADD COLUMN dispatch_seq INTEGER');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_events_message_identity
        ON events(session_id, type, json_extract(payload, '$.messageId'), seq)
        WHERE type IN ('message_start', 'user_message', 'message_end')`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_events_ordinary_collaboration_command
        ON events(session_id, json_extract(payload,'$.commandId'), type, seq)
        WHERE type IN ('ordinary_collaboration_context_staged',
          'ordinary_collaboration_context_prepared','ordinary_collaboration_context_accepted')`);
      db.exec(`DROP INDEX IF EXISTS idx_events_perspective_anchors`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_events_completed_perspective_anchors
        ON events(session_id, seq)
        WHERE type IN ('message_end', 'user_message', 'symposium_delivery_dispatched')`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_symposium_pending_recipients
        ON symposium_delivery_recipients(seat_id, delivery_id)
        WHERE status = 'pending'`);
      if (!attemptColumns.some((column) => column.name === 'provider_turn_id')) {
        db.exec('ALTER TABLE symposium_recipient_attempts ADD COLUMN provider_turn_id TEXT');
      }
      if (!attemptColumns.some((column) => column.name === 'accepted_at')) {
        db.exec('ALTER TABLE symposium_recipient_attempts ADD COLUMN accepted_at INTEGER');
      }
      if (!attemptColumns.some((column) => column.name === 'symposium_provenance')) {
        db.exec('ALTER TABLE symposium_recipient_attempts ADD COLUMN symposium_provenance TEXT');
      }
      if (!attemptColumns.some((column) => column.name === 'cleanup_confirmed')) {
        db.exec(
          'ALTER TABLE symposium_recipient_attempts ADD COLUMN cleanup_confirmed INTEGER NOT NULL DEFAULT 0',
        );
        db.exec(`UPDATE symposium_recipient_attempts AS prior SET cleanup_confirmed = 1
          WHERE status = 'delivered' OR (status = 'failed' AND EXISTS (
            SELECT 1 FROM symposium_recipient_attempts finished
            WHERE finished.delivery_id = prior.delivery_id AND finished.seat_id = prior.seat_id
              AND finished.idempotency_key = prior.idempotency_key AND finished.status = 'delivered'
              AND finished.attempt_number > prior.attempt_number
          ))`);
      }
      // Claims that were live when an older database is upgraded already have a durable
      // execution token. Bind that token to the matching attempt before revocation can
      // delete the live claim; historical attribution remains unknown.
      db.exec(`
        UPDATE symposium_recipient_attempts AS attempt
        SET claim_token = (
          SELECT claim.claim_token FROM symposium_seat_execution_claims AS claim
          WHERE claim.delivery_id = attempt.delivery_id
            AND claim.seat_id = attempt.seat_id
            AND claim.recipient_idempotency_key = attempt.idempotency_key
        )
        WHERE attempt.claim_token IS NULL AND attempt.status = 'executing'
          AND EXISTS (
            SELECT 1 FROM symposium_seat_execution_claims AS claim
            WHERE claim.delivery_id = attempt.delivery_id
              AND claim.seat_id = attempt.seat_id
              AND claim.recipient_idempotency_key = attempt.idempotency_key
          )
      `);
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_symposium_attempt_claim_token ON symposium_recipient_attempts(claim_token) WHERE claim_token IS NOT NULL',
      );
      const lateColumns = db.prepare("PRAGMA table_info('symposium_late_results')").all() as Array<{
        name: string;
      }>;
      if (!lateColumns.some((column) => column.name === 'symposium_provenance')) {
        db.exec('ALTER TABLE symposium_late_results ADD COLUMN symposium_provenance TEXT');
      }
    })();
  }

  private migrateUserMessageIndex(db: Database.Database): void {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_events_user_msg_dedup
       ON events (session_id, type, json_extract(payload, '$.messageId'))`,
    );
  }

  /** Captured only through the existing owner connection; source files remain live. */
  backupWatermark(): string {
    if (!this.db) throw Error('Backup owner closed');
    return databaseBackupWatermark(this.db);
  }
  backupSnapshot(destination: string): Promise<void> {
    if (!this.db) throw Error('Backup owner closed');
    return backupOwnedDatabase(this.db, destination);
  }

  closeSearchIndex(): Promise<void> {
    return this.sessionMetadata.closeSearchIndex();
  }

  close(): void {
    this.sessionMetadata.close();
    this.#statements.clear();
    if (this.db) {
      this.#telosOwner.close();
      this.db = null;
    }
  }

  append(sessionId: string, type: string, payload: Record<string, unknown>): number {
    if (type === 'memory_candidate')
      throw Error('Use captureMemoryCandidate for policy-enforced capture');
    this.assertConversationIdentity(sessionId);
    const result = this.stmts.append.run(sessionId, type, JSON.stringify(payload), null, null);
    return Number(result.lastInsertRowid);
  }

  /** The caller must authorize this conversation using the normal session boundary. */
  registerSessionOutput(sessionId: string, input: unknown): SessionOutputReference {
    this.assertConversationIdentity(sessionId);
    if (!this.getSession(sessionId)) throw new Error('Output requires a registered conversation');
    return this.sessionOutputs.register(sessionId, input);
  }
  listSessionOutputs(sessionId: string, limit = 50): SessionOutputReference[] {
    this.assertConversationIdentity(sessionId);
    return this.getSession(sessionId) ? this.sessionOutputs.list(sessionId, limit) : [];
  }
  getSessionOutput(sessionId: string, outputId: string): SessionOutputReference | null {
    this.assertConversationIdentity(sessionId);
    return this.getSession(sessionId) ? this.sessionOutputs.get(sessionId, outputId) : null;
  }
  readSessionOutput(
    sessionId: string,
    outputId: string,
  ): { output: SessionOutputReference; content: string } {
    this.assertConversationIdentity(sessionId);
    if (!this.getSession(sessionId)) throw new Error('Session output not found');
    return this.sessionOutputs.read(sessionId, outputId);
  }
  listSessionOutputCandidates(sessionId: string, limit = 10): SessionOutputCandidate[] {
    this.assertConversationIdentity(sessionId);
    return this.getSession(sessionId) ? this.sessionOutputs.candidates(sessionId, limit) : [];
  }

  getOutputContributorBindings(
    parentSessionId: string,
  ): Array<OutputContributorBinding & { coordinatorSessionId: string }> {
    this.assertConversationIdentity(parentSessionId);
    if (!this.getSession(parentSessionId)) return [];
    return this.sessionOutputs.getContributorBindings(parentSessionId);
  }

  /** Ordinary session associations only. Never creates a conversation or grants execution. */
  private isCollaborationParticipantAvailable(sessionId: string): boolean {
    const session = this.getSession(sessionId);
    return Boolean(
      session &&
      !session.isHidden &&
      session.sessionType !== 'symposium' &&
      !session.symposiumConfig,
    );
  }
  getSessionCollaboration(id: string) {
    return this.sessionCollaborations.get(id);
  }
  listSessionCollaborations(sessionId: string, after?: string) {
    const session = this.getSession(sessionId);
    if (
      !session ||
      session.isHidden ||
      session.sessionType === 'symposium' ||
      session.symposiumConfig
    )
      throw new SessionCollaborationError('not_found');
    return this.sessionCollaborations.listForSession(sessionId, after);
  }
  setSessionCollaboration(id: string, input: unknown) {
    return this.sessionCollaborations.set(id, input, (sessionId) =>
      this.isCollaborationParticipantAvailable(sessionId),
    );
  }

  /** Host-only exact association lookup, never caller-provided ownership. */
  getOutputContributorBinding(
    coordinatorSessionId: string,
  ): (OutputContributorBinding & { coordinatorSessionId: string }) | null {
    return this.sessionOutputs.getContributorBinding(coordinatorSessionId);
  }

  getOutputContributorForOutput(
    parentSessionId: string,
    outputId: string,
  ): (OutputContributorBinding & { coordinatorSessionId: string }) | null {
    this.assertConversationIdentity(parentSessionId);
    if (!this.getSession(parentSessionId)) return null;
    return this.sessionOutputs.getContributorForOutput(parentSessionId, outputId);
  }

  /**
   * Atomically allocate the next durable execution generation for a session.
   * When a client command identity is supplied, exact retries return the
   * original token without appending another event or advancing generation.
   */
  beginExecution(
    sessionId: string,
    executionId?: string,
    clientMsgId?: string,
    requestFingerprint?: string,
  ): BeginExecutionResult {
    return this.executionLedger.beginExecution(
      sessionId,
      executionId,
      clientMsgId,
      requestFingerprint,
    );
  }

  /** Read the terminal outcome of any generation, including superseded commands. */
  getExecutionTerminalReason(token: ExecutionToken): ExecutionTerminalReason | undefined {
    return this.executionLedger.getExecutionTerminalReason(token);
  }

  /** Read a durable execution admission receipt without consulting transport state. */
  getExecutionAdmission(sessionId: string, clientMsgId: string): ExecutionAdmission | undefined {
    return this.executionLedger.getExecutionAdmission(sessionId, clientMsgId);
  }

  /** Exact pre-input cancellation, independent of today's active generation.
   * An error string or absent SDK echo alone never proves this outcome. */
  getOrdinarySdkInputCancellation(
    sessionId: string,
    commandId: string,
  ): 'stopped' | 'abandoned' | undefined {
    const command = this.getSendCommand(commandId);
    const execution = this.getExecutionAdmission(sessionId, commandId);
    if (
      command?.sessionId !== sessionId ||
      !execution ||
      this.getOrdinaryLocalVertexCommandAdmission(commandId)?.state !== 'consumed' ||
      command.error !== 'Cancelled before SDK dispatch' ||
      this.getOrdinarySdkTurnEvents(sessionId, commandId).length !== 0
    )
      return;
    const terminal = this.getExecutionTerminalReason(execution.token);
    return terminal === 'stopped' || terminal === 'abandoned' ? terminal : undefined;
  }

  /** Identity of the current execution, independent of later queued settings. */
  getCurrentExecutionCommandId(sessionId: string): string | undefined {
    const meta = this.getSession(sessionId);
    if (!meta?.executionId || !meta.executionGeneration) return;
    return (
      this.db!.prepare(
        'SELECT client_msg_id FROM execution_admissions WHERE session_id=? AND execution_id=? AND generation=?',
      ).get(sessionId, meta.executionId, meta.executionGeneration) as
        { client_msg_id: string } | undefined
    )?.client_msg_id;
  }

  /** Positive evidence that absent SDK history may be started fresh, never an
   * inference from missing history or acknowledgements alone. Every input must
   * be covered: a pre-input cancellation, or a restart settlement (not_delivered
   * without an execution, or unknown with no CLI acknowledgement). */
  hasOnlyCancelledOrdinarySdkInputs(sessionId: string): boolean {
    const meta = this.getSession(sessionId);
    if (!meta) return false;
    const commands = this.db!.prepare(
      'SELECT client_msg_id FROM execution_admissions WHERE session_id = ?',
    ).all(sessionId) as Array<{ client_msg_id: string }>;
    if (!commands.length) {
      // No execution ever began. Only inputs a restart settlement positively
      // proved undelivered qualify; a pending successor is not yet consumed.
      if (meta.executionGeneration) return false;
      const consumed = this.db!.prepare(
        `SELECT client_msg_id FROM send_commands WHERE session_id=?
         AND json_extract(ordinary_admission,'$.state')='consumed'`,
      ).all(sessionId) as Array<{ client_msg_id: string }>;
      return (
        consumed.length > 0 &&
        consumed.every(({ client_msg_id: id }) =>
          this.getOrdinarySdkInputRestartUndelivered(sessionId, id),
        )
      );
    }
    if (meta.executionPhase !== 'TERMINAL') return false;
    if (commands.length !== meta.executionGeneration) return false;
    // A restart-settled unknown delivery qualifies too: if the CLI wrote no
    // transcript before the restart, starting without history is the only way
    // to continue; the caller still resumes any history that does exist.
    return commands.every(
      ({ client_msg_id: id }) =>
        this.getOrdinarySdkInputCancellation(sessionId, id) !== undefined ||
        this.getOrdinarySdkInputRestartUnacknowledged(sessionId, id),
    );
  }

  /** Start one durable provider dispatch owned by the exact active execution token. */
  beginProviderAttempt(
    executionToken: ExecutionToken,
    providerAttemptId: string = randomUUID(),
    options: { allowParallel?: boolean } = {},
  ): BeginProviderAttemptResult {
    return this.executionLedger.beginProviderAttempt(executionToken, providerAttemptId, options);
  }

  /** Apply a token-guarded provider-attempt transition and event atomically. */
  transitionProviderAttempt(
    token: ProviderAttemptToken,
    nextPhase: ProviderAttemptPhase,
    terminalReason?: ProviderAttemptTerminalReason,
  ): ProviderAttemptTransitionResult {
    return this.executionLedger.transitionProviderAttempt(token, nextPhase, terminalReason);
  }

  /** Durable evidence that this ordinary conversation has reached provider
   * dispatch before. Queue admission alone is not evidence of a started worker. */
  hasProviderDispatchForConversation(sessionId: string): boolean {
    if (!this.db) throw new Error('Execution history unavailable');
    this.assertConversationIdentity(sessionId);
    return !!this.db
      .prepare(
        `SELECT 1 FROM provider_attempts WHERE session_id=?
         UNION ALL SELECT 1 FROM events WHERE session_id=? AND type IN ('ordinary_provider_dispatch_started','ordinary_reply_source')
         LIMIT 1`,
      )
      .get(sessionId, sessionId);
  }

  /** Read provider-attempt history for one immutable execution generation. */
  getProviderAttempts(executionToken: ExecutionToken): ProviderAttemptRecord[] {
    return this.executionLedger.getProviderAttempts(executionToken);
  }

  /** Apply one token-guarded execution transition and persist its event atomically. */
  transitionExecution(
    token: ExecutionToken,
    nextPhase: ExecutionPhase,
    terminalReason?: ExecutionTerminalReason,
  ): ExecutionTransitionResult {
    return this.executionLedger.transitionExecution(token, nextPhase, terminalReason);
  }

  /** Terminalize only non-terminal executions orphaned by a process restart. */
  recoverOrphanedExecutions(options: { excludeSymposium?: boolean } = {}): number {
    return this.executionLedger.recoverOrphanedExecutions(options);
  }

  /** Same recovery, returning each execution this restart terminalized. */
  recoverOrphanedExecutionTokens(options: { excludeSymposium?: boolean } = {}): ExecutionToken[] {
    return this.executionLedger.recoverOrphanedExecutionTokens(options);
  }

  /** End one execution whose owner stopped without its terminal outcome; see
   * ExecutionLedger.interruptExecution. */
  interruptExecution(
    token: ExecutionToken,
    reason: 'server_restart' | 'interrupted' | 'abandoned',
  ): boolean {
    return this.executionLedger.interruptExecution(token, reason);
  }

  /** Persist a seat-attributed event only when its provenance matches the active config. */
  appendSymposium(
    sessionId: string,
    type: string,
    payload: Record<string, unknown>,
    input: unknown,
  ): number {
    const provenance = SymposiumProvenanceSchema.parse(input);
    return this.db!.transaction(() => {
      const session = this.getSession(sessionId);
      if (session?.sessionType !== 'symposium' || !session.symposiumConfig) {
        throw new Error('Cannot append a Symposium event to an inactive session');
      }
      const config = SymposiumConfigSchema.parse(JSON.parse(session.symposiumConfig));
      if (config.state !== 'active') {
        throw new Error('Cannot append a Symposium event from a draft configuration');
      }
      const seat = config.seats.find((candidate) => candidate.id === provenance.seatId);
      if (!seat) throw new Error('Symposium provenance references an unknown seat');
      if (config.version === 2) {
        if (!('version' in provenance) || (provenance.version !== 2 && provenance.version !== 3)) {
          throw new Error('New Symposium v2 events require an immutable v2 or v3 snapshot');
        }
        const membership = this.getLatestSymposiumMembership(sessionId, seat.id);
        if (
          membership?.state !== 'active' ||
          membership.reconciliation !== 'confirmed' ||
          membership.generation !== provenance.membershipGeneration
        ) {
          throw new Error('Symposium membership generation does not permit event attribution');
        }
        if (provenance.version === 3) {
          const artifact = this.getSymposiumArtifactReference(
            sessionId,
            seat.id,
            membership.generation,
          );
          if (
            !artifact ||
            artifactAdmissionDigest(artifact) !== artifactAdmissionDigest(provenance.artifact)
          )
            throw new Error('Symposium artifact provenance does not match current admission');
          this.assertSymposiumArtifactWorkAllowed(sessionId, provenance.artifact);
        }
      }
      if (!matchesSeatProvenance(config, seat, provenance)) {
        throw new Error('Symposium provenance does not match the active seat configuration');
      }
      const result = this.stmts.append.run(
        sessionId,
        type,
        JSON.stringify(payload),
        provenance.seatId,
        JSON.stringify(provenance),
      );
      return Number(result.lastInsertRowid);
    }).immediate();
  }

  /** Close transcript structure after the host confirms exact native cleanup.
   * Uses only persisted claim attribution; never emits a successful provider result.
   * Historical provenance is retained even if membership has since changed.
   */
  closeSymposiumAttemptTranscript(claimToken: string): StoredEvent[] {
    return this.db!.transaction(() => {
      const attempt = this.getSymposiumRecipientAttemptByClaimToken(claimToken);
      if (!attempt || attempt.acceptedAt === null || !attempt.provenance) return [];
      const delivery = this.getSymposiumDelivery(attempt.deliveryId);
      if (!delivery) throw new Error('Native transcript delivery is unavailable');
      const provenance = JSON.stringify(attempt.provenance);
      const open = new Map<string, Map<string, Record<string, unknown>>>();
      const legacy = new Set<string>();
      for (const event of this.getSessionEvents(delivery.sessionId)) {
        if (
          event.seatId !== attempt.seatId ||
          JSON.stringify(event.symposiumProvenance) !== provenance
        )
          continue;
        const payload = event.payload;
        const messageId = payload.messageId;
        if (typeof messageId !== 'string') continue;
        if (payload.nativeClaimToken === undefined) {
          if (event.type === 'message_start') legacy.add(messageId);
          if (event.type === 'message_end') legacy.delete(messageId);
          continue;
        }
        if (payload.nativeClaimToken !== claimToken) continue;
        if (event.type === 'message_start') open.set(messageId, new Map());
        else if (event.type === 'message_end') open.delete(messageId);
        else {
          const blocks = open.get(messageId);
          if (!blocks || typeof payload.blockId !== 'string') continue;
          if (event.type === 'block_start') blocks.set(payload.blockId, { ...payload });
          else if (event.type === 'block_end') blocks.delete(payload.blockId);
          else if (event.type === 'block_delta') {
            const block = blocks.get(payload.blockId);
            if (block && typeof payload.input === 'string') block.input = payload.input;
          }
        }
      }
      if (legacy.size)
        throw new Error('Unattributed legacy native transcript requires reconciliation');
      const appended: StoredEvent[] = [];
      const append = (type: string, payload: Record<string, unknown>) => {
        const result = this.stmts.append.run(
          delivery.sessionId,
          type,
          JSON.stringify({ ...payload, nativeClaimToken: claimToken }),
          attempt.seatId,
          provenance,
        );
        const row = this.db!.prepare('SELECT * FROM events WHERE seq = ?').get(
          Number(result.lastInsertRowid),
        ) as EventRow;
        appended.push(rowToEvent(row));
      };
      for (const [messageId, blocks] of open) {
        for (const block of blocks.values()) {
          let rawInput: unknown;
          if (typeof block.input === 'string') {
            try {
              rawInput = JSON.parse(block.input);
            } catch {
              /* preserve partial input */
            }
          }
          append('block_end', {
            ...block,
            ...(rawInput && typeof rawInput === 'object' ? { rawInput } : {}),
          });
        }
        append('message_end', { messageId });
      }
      return appended;
    }).immediate();
  }

  /** Check if a user_message with the given messageId already exists for this session. */
  hasUserMessage(sessionId: string, messageId: string): boolean {
    return this.stmts.hasUserMessage.get(sessionId, messageId) != null;
  }

  /** Indexed lookup avoids parsing a conversation's full stream for one artifact. */
  getLatestWorktreePath(sessionId: string, repoName: string): string | null {
    const row = this.stmts.latestWorktreePath.get(sessionId, repoName) as
      { path: unknown } | undefined;
    return typeof row?.path === 'string' ? row.path : null;
  }

  /** Bounded completed workspace records only, without loading transcript/tool payloads. */
  getSessionWorktreeRecords(sessionId: string): Record<string, unknown>[] {
    const rows = this.db!.prepare(
      `SELECT payload FROM events WHERE seq IN (
         SELECT MAX(seq) FROM events WHERE session_id=? AND type='worktree_opened'
         GROUP BY json_extract(payload, '$.repoName')
       ) ORDER BY seq LIMIT 101`,
    ).all(sessionId) as Array<{ payload: string }>;
    if (rows.length > 100) throw Error('Session workspace record bound exceeded');
    return rows.map(({ payload }) => JSON.parse(payload) as Record<string, unknown>);
  }

  /** Denial-only retirement fence over every durable peer, including hidden,
   * imported and borrowed-workspace conversations. Do not page through the UI's
   * session list: an older reference is still an owner until reconciled.
   * `formerOwners` are chats the workspace's custody record says it was
   * transferred away from (at most 32); they can never own it again. */
  assertNoOtherWorkspaceReferences(
    sessionId: string,
    directory: string,
    formerOwners: readonly string[] = [],
  ): void {
    if (
      !this.db?.open ||
      !sessionId ||
      !isAbsolute(directory) ||
      resolve(directory) !== directory ||
      directory === sep ||
      formerOwners.length > 32
    )
      throw Error('Workspace reference custody unavailable');
    const prefix = directory + sep;
    const former = JSON.stringify(formerOwners);
    const peer = this.db
      .prepare(
        `SELECT 1 FROM sessions WHERE session_id != ?
      AND session_id NOT IN (SELECT value FROM json_each(?))
      AND (cwd = ? OR substr(cwd, 1, length(?)) = ?) LIMIT 1`,
      )
      .get(sessionId, former, directory, prefix, prefix);
    const retained = this.db
      .prepare(
        `SELECT 1 FROM events WHERE session_id != ? AND type = 'worktree_opened'
      AND session_id NOT IN (SELECT value FROM json_each(?))
      AND (json_extract(payload, '$.path') = ? OR substr(json_extract(payload, '$.path'), 1, length(?)) = ?) LIMIT 1`,
      )
      .get(sessionId, former, directory, prefix, prefix);
    if (peer || retained) throw Error('Another conversation retains a reference to this workspace');
  }

  /** Read one durable observation without loading the entire transcript. */
  getSessionEventCursor(sessionId: string): number {
    const row = this.db!.prepare(
      'SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE session_id=?',
    ).get(sessionId) as { seq: number };
    return row.seq;
  }

  /** Latest recorded display state of one ordinary command. The equality terms
   * match idx_events_user_msg_dedup (session_id, type, $.messageId), so this is
   * an index search, not a scan of the chat's events (pinned by a plan test). */
  getLatestCommandDisplayState(sessionId: string, messageId: string): string | undefined {
    const row = this.db!.prepare(
      `SELECT json_extract(payload, '$.commandState') AS state FROM events
       WHERE session_id = ? AND type = 'ordinary_command_state'
         AND json_extract(payload, '$.messageId') = ?
       ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId, messageId) as { state: unknown } | undefined;
    return typeof row?.state === 'string' ? row.state : undefined;
  }

  getLatestEvent(sessionId: string, type: string): StoredEvent | null {
    const row = this.db!.prepare(
      'SELECT * FROM events WHERE session_id = ? AND type = ? ORDER BY seq DESC LIMIT 1',
    ).get(sessionId, type) as EventRow | undefined;
    return row ? rowToEvent(row) : null;
  }

  /** Bounded lifecycle history without loading message/tool payloads. Newest events first. */
  getEventsOfType(sessionId: string, type: string, limit = 512): StoredEvent[] {
    const rows = this.db!.prepare(
      'SELECT * FROM events WHERE session_id = ? AND type = ? ORDER BY seq DESC LIMIT ?',
    ).all(sessionId, type, Math.max(1, Math.min(1024, limit))) as EventRow[];
    return rows.map(rowToEvent);
  }

  /** Denial-only retained reference check for the host's permanent-delete fence.
   * Read every role row, including orphaned/hidden/inactive conversations, without
   * a session join or history cap. Unreadable custody never establishes absence.
   * This does not prove quiescence, store provenance or admission-journal coverage.
   */
  assertNoRetainedTelosWorkReferences(itemId: string): void {
    TelosWorkIdSchema.parse(itemId);
    if (!this.db?.open || this.db.inTransaction)
      throw new Error('Retained Telos role custody unavailable');
    this.readCompleteRetainedTelosReferences(itemId);
  }
  beginTelosDeletionReferenceScope(itemId: string) {
    TelosWorkIdSchema.parse(itemId);
    return beginTelosDeletionReferenceScope(this.#telosOwner, () =>
      this.readCompleteRetainedTelosReferences(itemId),
    );
  }
  private readCompleteRetainedTelosReferences(itemId: string) {
    const schema = z.strictObject({
      version: z.literal(1),
      sessionId: z.string().min(1),
      binding: AccountBindingSchema.omit({ accountLabel: true }),
      selection: TelosWorkRoleContextSelectionSchema,
      guidance: z.string(),
    });
    const seen = new Map<string, string>();
    const rows = this.db!.prepare(
      "SELECT session_id,payload FROM events WHERE type='telos_work_role_context' ORDER BY seq",
    ).iterate() as Iterable<{ session_id: string; payload: string }>;
    for (const row of rows) {
      let payload: z.infer<typeof schema>;
      try {
        payload = schema.parse(JSON.parse(row.payload));
        const hash = createHash('sha256').update(row.payload).digest('hex');
        if (
          payload.sessionId !== row.session_id ||
          (seen.has(row.session_id) && seen.get(row.session_id) !== hash) ||
          createHash('sha256').update(payload.selection.brief.text).digest('hex') !==
            payload.selection.brief.sha256
        )
          throw new Error('Changed retained role');
        seen.set(row.session_id, hash);
      } catch {
        throw new Error('Retained Telos role custody unavailable');
      }
      // Decode JSON before comparing: quoted, backslash and Unicode-escaped IDs
      // retain their original meaning. Textual references also conservatively deny.
      const pending: unknown[] = [payload];
      while (pending.length) {
        const value = pending.pop();
        if (typeof value === 'string' && value.includes(itemId))
          throw new Error('Permanent deletion refuses retained Telos role references');
        if (Array.isArray(value)) {
          for (const child of value) pending.push(child);
        } else if (value !== null && typeof value === 'object')
          for (const [key, child] of Object.entries(value)) pending.push(key, child);
      }
    }
  }

  /** Private exact driver provenance only; never hydrate unrelated provider/session history.
   * More than one row is deliberately ambiguous to the host attribution owner.
   */
  getOrdinaryReplySourceEvents(sessionId: string, messageId: string): unknown[] {
    const rows = this.db!.prepare(
      `SELECT CASE WHEN length(CAST(payload AS BLOB))<=8192 THEN payload END AS payload
       FROM events WHERE session_id=? AND type='ordinary_reply_source'
       AND json_extract(payload,'$.messageId')=? ORDER BY seq LIMIT 2`,
    ).all(sessionId, messageId) as Array<{ payload: string | null }>;
    if (rows.some((row) => row.payload === null))
      throw new CollaborationContractError('reply_conflict');
    return rows.map((row) => JSON.parse(row.payload!));
  }

  /** Keyset inventory for one retained command. No transcript payloads are hydrated. */
  getOrdinaryReplySourcePage(sessionId: string, commandId: string, after: number) {
    return this.db!.prepare(
      `SELECT seq AS sequence,
         CASE WHEN json_type(payload,'$.messageId')='text'
           AND length(CAST(json_extract(payload,'$.messageId') AS BLOB))<=800
           AND length(json_extract(payload,'$.messageId')) BETWEEN 1 AND 200
         THEN json_extract(payload,'$.messageId') END AS messageId
       FROM events WHERE session_id=? AND type='ordinary_reply_source'
         AND json_extract(payload,'$.commandId')=? AND seq>?
       ORDER BY seq LIMIT 50`,
    ).all(sessionId, commandId, after) as Array<{ sequence: number; messageId: string | null }>;
  }

  /** Host-only exact reply observation, with the ordinary identity/privacy fence. */
  readOrdinaryFinalizedReply(sessionId: string, messageId: string) {
    return this.db!.transaction(() => {
      this.assertConversationIdentity(sessionId);
      if (!this.isCollaborationParticipantAvailable(sessionId))
        throw new SessionCollaborationError('not_found');
      return readCollaborationFinalizedReply(this.db!, sessionId, messageId);
    })();
  }
  /** Host-only in-progress visible text, separately qualified from frozen history. */
  readOrdinaryStreamingReply(sessionId: string, messageId: string) {
    return this.db!.transaction(() => {
      this.assertConversationIdentity(sessionId);
      if (!this.isCollaborationParticipantAvailable(sessionId))
        throw new SessionCollaborationError('not_found');
      return readCollaborationStreamingReply(this.db!, sessionId, messageId);
    })();
  }

  /** Bounded private SDK input/result identity for one retained ordinary
   * command. This never reads provider history or confers runtime authority. */
  getOrdinarySdkTurnEvents(sessionId: string, commandId: string) {
    return this.db!.prepare(
      `SELECT type,payload FROM events WHERE session_id=?
       AND type IN ('ordinary_sdk_turn_accepted','ordinary_sdk_turn_settled')
       AND json_extract(payload,'$.commandId')=? ORDER BY seq LIMIT 3`,
    )
      .all(sessionId, commandId)
      .map((row) => {
        const event = row as { type: string; payload: string };
        return { type: event.type, payload: JSON.parse(event.payload) as unknown };
      });
  }
  /** Private refusal evidence beside one command's settled SDK record. It is a
   * separate event type so readers of the settled record never see it. */
  getOrdinarySdkTurnRefusals(sessionId: string, commandId: string): unknown[] {
    return (
      this.db!.prepare(
        `SELECT payload FROM events WHERE session_id=? AND type='ordinary_sdk_turn_refusal'
         AND json_extract(payload,'$.commandId')=? ORDER BY seq LIMIT 2`,
      ).all(sessionId, commandId) as Array<{ payload: string }>
    ).map((row) => JSON.parse(row.payload) as unknown);
  }
  getOrdinarySdkInterruptReceipt(sessionId: string, requestId: string) {
    const rows = this.db!.prepare(
      `SELECT payload FROM events WHERE session_id=? AND type='ordinary_sdk_interrupt_claimed'
       AND json_extract(payload,'$.requestId')=? ORDER BY seq LIMIT 2`,
    ).all(sessionId, requestId) as Array<{ payload: string }>;
    if (rows.length > 1) throw Error('Ambiguous ordinary SDK interruption receipt');
    return rows[0]
      ? OrdinarySdkInterruptReceiptSchema.parse(JSON.parse(rows[0].payload))
      : undefined;
  }
  /** Exact original SDK command compare/one-way claim. A claim proves neither
   * native cancellation nor terminal/effect settlement and is never replayed. */
  claimOrdinarySdkInterrupt(sessionId: string, requestId: string, raw: unknown) {
    const target = OrdinarySdkInterruptTargetSchema.parse(raw);
    const receipt = OrdinarySdkInterruptReceiptSchema.parse({ version: 1, requestId, target });
    return this.db!.transaction(() => {
      const previous = this.getOrdinarySdkInterruptReceipt(sessionId, requestId);
      if (previous) {
        if (!isDeepStrictEqual(previous, receipt)) throw Error('SDK interruption identity changed');
        return { fresh: false, receipt: previous };
      }
      const command = this.getSendCommand(target.commandId);
      const admission = this.getOrdinaryLocalVertexCommandAdmission(target.commandId);
      const executionAdmission = this.getExecutionAdmission(sessionId, target.commandId);
      const events = this.getOrdinarySdkTurnEvents(sessionId, target.commandId);
      const accepted =
        events.length === 1 && events[0].type === 'ordinary_sdk_turn_accepted'
          ? OrdinarySdkTurnAcceptedSchema.parse(events[0].payload)
          : undefined;
      const { execution, ...identity } = target;
      if (
        execution.sessionId !== sessionId ||
        !executionAdmission ||
        executionAdmission.requestFingerprint !== target.executionFingerprint ||
        !isDeepStrictEqual(executionAdmission.token, execution) ||
        command?.sessionId !== sessionId ||
        command.error ||
        !admission ||
        admission.state !== 'consumed' ||
        admission.requestFingerprint !== target.executionFingerprint ||
        !accepted ||
        !isDeepStrictEqual(accepted, identity)
      )
        return;
      const stopped = this.transitionExecution(execution, 'STOPPING');
      // User Stop can precede the SDK input echo. It pauses the execution then;
      // the exact native interrupt is claimed only after that echo arrives.
      // An already-claimed native effect still cannot be replayed under a new ID.
      if (!stopped.applied && stopped.status !== 'already_stopping') return;
      if (
        this.db!.prepare(
          `SELECT 1 FROM events WHERE session_id = ? AND type = 'ordinary_sdk_interrupt_claimed'
         AND json_extract(payload, '$.target.commandId') = ? LIMIT 1`,
        ).get(sessionId, target.commandId)
      )
        return;
      this.append(sessionId, 'ordinary_sdk_interrupt_claimed', receipt);
      return { fresh: true, receipt };
    }).immediate();
  }

  /** Exact native provider terminal notification, distinct from display state,
   * dispatch consumption, transport closure and generic execution cleanup. */
  getOrdinaryProviderTurnTerminal(
    sessionId: string,
    commandId: string,
  ): 'completed' | 'failed' | 'interrupted' | undefined {
    const rows = this.db!.prepare(
      `SELECT json_extract(payload,'$.status') AS status FROM events
       WHERE session_id=? AND type='ordinary_provider_turn_terminal'
       AND json_extract(payload,'$.messageId')=? ORDER BY seq LIMIT 2`,
    ).all(sessionId, commandId) as Array<{ status: unknown }>;
    if (!rows.length) return undefined;
    if (
      rows.some(
        (row) =>
          !['completed', 'failed', 'interrupted'].includes(String(row.status)) ||
          row.status !== rows[0].status,
      )
    )
      throw Error('Conflicting ordinary provider terminal evidence');
    return rows[0].status as 'completed' | 'failed' | 'interrupted';
  }

  recordOrdinaryProviderTurnTerminal(
    sessionId: string,
    commandId: string,
    status: 'completed' | 'failed' | 'interrupted',
  ): void {
    this.db!.transaction(() => {
      if (
        this.getSendCommand(commandId)?.sessionId !== sessionId ||
        !['completed', 'failed', 'interrupted'].includes(status)
      )
        throw Error('Original ordinary command terminal identity required');
      const previous = this.getOrdinaryProviderTurnTerminal(sessionId, commandId);
      if (previous && previous !== status)
        throw Error('Conflicting ordinary provider terminal evidence');
      if (!previous)
        this.append(sessionId, 'ordinary_provider_turn_terminal', { messageId: commandId, status });
    }).immediate();
  }

  /** Private exact delivery ledger; never load unrelated conversation payloads. */
  getOrdinaryCollaborationDeliveryEvents(sessionId: string, commandId: string): StoredEvent[] {
    const rows = this.db!.prepare(
      `SELECT * FROM events WHERE session_id=?
       AND type IN ('ordinary_collaboration_context_staged',
         'ordinary_collaboration_context_prepared','ordinary_collaboration_context_accepted')
       AND json_extract(payload,'$.commandId')=? ORDER BY seq LIMIT 4`,
    ).all(sessionId, commandId) as EventRow[];
    if (rows.length > 3) throw new Error('Ambiguous ordinary collaboration delivery ledger');
    return rows.map(rowToEvent);
  }

  /** Atomic private claims prevent two commands from carrying the same pending delivery.
   * One immutable record per boundary also fences concurrent/restarted ACK effects.
   */
  recordOrdinaryCollaborationDeliveryEvent(
    sessionId: string,
    commandId: string,
    type:
      | 'ordinary_collaboration_context_staged'
      | 'ordinary_collaboration_context_prepared'
      | 'ordinary_collaboration_context_accepted',
    payload: Record<string, unknown>,
  ): void {
    if (payload.commandId !== commandId)
      throw new Error('Ordinary collaboration command identity changed');
    this.db!.transaction(() => {
      const previous = this.getOrdinaryCollaborationDeliveryEvents(sessionId, commandId).find(
        (event) => event.type === type,
      );
      if (previous) {
        if (!isDeepStrictEqual(previous.payload, payload))
          throw new Error('Ordinary collaboration delivery receipt conflict');
        return;
      }
      if (type === 'ordinary_collaboration_context_staged') {
        const deliveries = payload.deliveries as Array<{ deliveryId: string }>;
        for (const delivery of deliveries) {
          const claimed = this.db!.prepare(
            `SELECT 1 FROM events e, json_each(e.payload,'$.deliveries') d
             WHERE e.type='ordinary_collaboration_context_staged'
             AND json_extract(d.value,'$.deliveryId')=? LIMIT 1`,
          ).get(delivery.deliveryId);
          if (claimed) throw new Error('Ordinary collaboration delivery already claimed');
        }
      }
      this.append(sessionId, type, payload);
    }).immediate();
  }

  getEventsAfter(sessionId: string, afterSeq: number, limit?: number): StoredEvent[] {
    return this.conversationReplay.getEventsAfter(sessionId, afterSeq, limit);
  }

  getHistoryEventPage(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit: number,
    beforeSeq?: number,
    recent = false,
  ): { events: StoredEvent[]; hasMore: boolean } {
    return this.conversationReplay.getHistoryEventPage(
      sessionId,
      afterSeq,
      throughSeq,
      limit,
      beforeSeq,
      recent,
    );
  }

  getHistoryMessagePrefix(
    sessionId: string,
    messageId: string,
    beforeSeq: number,
    limit: number,
    throughSeq = beforeSeq,
  ): StoredEvent[] {
    return this.conversationReplay.getHistoryMessagePrefix(
      sessionId,
      messageId,
      beforeSeq,
      limit,
      throughSeq,
    );
  }

  getSessionNamingEvents(
    sessionId: string,
    options: { includeRecentRequests?: boolean } = {},
  ): StoredEvent[] {
    return this.conversationReplay.getSessionNamingEvents(sessionId, options);
  }

  /** Predecessor in this session's durable stream; global IDs need not be contiguous. */
  getSessionPredecessorSeq(sessionId: string, seq: number): number {
    return this.conversationReplay.getSessionPredecessorSeq(sessionId, seq);
  }

  getSessionEvents(sessionId: string): StoredEvent[] {
    return this.conversationReplay.getSessionEvents(sessionId);
  }

  /** Fresh authority records only. Never decode transcript/tool payloads in a
   * repeated ownership fence, and never cache away a newly retained conflict. */
  getOrdinaryContributorContextEvents(sessionId: string): StoredEvent[] {
    const rows = this.#statement(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
       FROM events WHERE session_id = ?
        AND type IN ('contributor_guidance', 'telos_work_role_context') ORDER BY seq`,
    ).all(sessionId) as EventRow[];
    return rows.map(rowToEvent);
  }

  /** Bounded ordered anchors for audience-specific transcript projections. */
  getSymposiumPerspectiveEvents(
    sessionId: string,
    afterSeq = 0,
    limit = 200,
    beforeSeq?: number,
  ): StoredEvent[] {
    if (
      !Number.isSafeInteger(afterSeq) ||
      afterSeq < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      (beforeSeq !== undefined &&
        (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || afterSeq !== 0))
    )
      throw new Error('Invalid Symposium perspective page');
    const rows = this.db!.prepare(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
        FROM events e WHERE session_id = ? AND seq ${beforeSeq === undefined ? '>' : '<'} ?
         AND type IN ('message_end', 'user_message', 'symposium_delivery_dispatched')
         AND (type != 'message_end' OR NOT EXISTS (
           SELECT 1 FROM events prior
           WHERE prior.session_id = e.session_id AND prior.type = 'message_end'
             AND prior.seq < e.seq AND prior.seat_id IS e.seat_id
             AND prior.symposium_provenance IS e.symposium_provenance
              AND json_extract(prior.payload, '$.messageId') = json_extract(e.payload, '$.messageId')
          ))
       ORDER BY seq ${beforeSeq === undefined ? 'ASC' : 'DESC'} LIMIT ?`,
    ).all(sessionId, beforeSeq ?? afterSeq, limit) as EventRow[];
    return (beforeSeq === undefined ? rows : rows.reverse()).map(rowToEvent);
  }

  /** Exact ordinary source identity; only completed visible text is returned. */
  getOrdinaryMessageReplySource(
    sessionId: string,
    messageId: string,
  ): MessageReplyContext | undefined {
    const meta = this.getSession(sessionId);
    if (!meta || meta.symposiumConfig) return undefined;
    const rows = this.db!.prepare(
      `SELECT * FROM events WHERE session_id=? AND type IN ('user_message','message_start','message') AND json_extract(payload,'$.messageId')=? ORDER BY seq`,
    ).all(sessionId, messageId) as EventRow[];
    if (!rows.length) return undefined;
    const events = rows.map(rowToEvent);
    const event = events[0];
    // Legacy SDK startup could echo an identical user event twice. It is one
    // visible message only when every copy has the same text and public scope.
    if (
      events.length > 1 &&
      events.some(
        (copy) =>
          copy.type !== 'user_message' ||
          event.type !== 'user_message' ||
          copy.payload.text !== event.payload.text,
      )
    )
      return undefined;
    if (
      events.some(
        (copy) =>
          copy.seatId ||
          copy.symposiumProvenance ||
          copy.payload.seatId ||
          copy.payload.symposiumProvenance,
      )
    )
      return undefined;
    const source =
      event.type === 'user_message'
        ? { content: event.payload.text, provenance: null }
        : event.type === 'message'
          ? {
              content: Array.isArray(event.payload.blocks)
                ? event.payload.blocks
                    .filter(
                      (block: Record<string, unknown>) =>
                        block.blockType === 'text' && typeof block.content === 'string',
                    )
                    .map((block: Record<string, unknown>) => block.content)
                    .join('\n\n')
                : '',
              provenance: null,
            }
          : this.getSymposiumSourceMessage(sessionId, messageId, {
              seatId: null,
              blockSeparator: '\n\n',
            });
    if (!source || source.provenance) return undefined;
    const role =
      event.type === 'user_message'
        ? 'user'
        : event.type === 'message'
          ? event.payload.role
          : 'assistant';
    const parsed = MessageReplyContextSchema.safeParse({
      messageId,
      role,
      text: source.content,
      timestamp: event.createdAt,
    });
    return parsed.success ? parsed.data : undefined;
  }
  admitWithOrdinarySkillContext(
    sessionId: string,
    commandId: string,
    context: OrdinarySkillContext,
    admit: () => void,
  ): void {
    const captured = parseOrdinarySkillContext(context);
    this.db!.transaction(() => {
      admit();
      const previous = this.getOrdinarySkillContext(sessionId, commandId);
      if (previous && !isDeepStrictEqual(previous, captured)) throw Error('Skill command changed');
      if (!previous)
        this.append(sessionId, 'ordinary_skill_context', { messageId: commandId, ...captured });
    })();
  }
  getOrdinarySkillContext(sessionId: string, commandId: string): OrdinarySkillContext | undefined {
    const rows = this.db!.prepare(
      `SELECT payload FROM events WHERE session_id=? AND type='ordinary_skill_context' AND json_extract(payload,'$.messageId')=? ORDER BY seq`,
    ).all(sessionId, commandId) as Array<{ payload: string }>;
    if (!rows.length) return undefined;
    const contexts = rows.map((row) => {
      const { messageId: _, ...context } = JSON.parse(row.payload);
      return parseOrdinarySkillContext(context);
    });
    const first = contexts[0];
    if (contexts.some((context) => !isDeepStrictEqual(context, first)))
      throw Error('Skill command changed');
    return first;
  }

  getMessageReplyContext(sessionId: string, commandId: string): MessageReplyContext | undefined {
    const rows = this.db!.prepare(
      `SELECT payload FROM events WHERE session_id=? AND type='message_reply_context' AND json_extract(payload,'$.messageId')=? ORDER BY seq`,
    ).all(sessionId, commandId) as Array<{ payload: string }>;
    if (!rows.length) return undefined;
    const contexts = rows.map((row) =>
      MessageReplyContextSchema.parse(JSON.parse(row.payload).context),
    );
    if (contexts.some((context) => JSON.stringify(context) !== JSON.stringify(contexts[0])))
      throw Error('Reply reference changed');
    return contexts[0];
  }

  /** Completed durable text that a user may explicitly select for a later delivery. */
  getSymposiumSourceMessage(
    sessionId: string,
    messageId: string,
    identity?: {
      seatId: string | null;
      membershipGeneration?: number | null;
      blockSeparator?: string;
    },
  ):
    | {
        messageId: string;
        seatId: string | null;
        content: string;
        provenance: SymposiumProvenance | null;
      }
    | undefined {
    const starts = this.db!.prepare(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
       FROM events WHERE session_id = ? AND type IN ('message_start', 'user_message')
         AND json_extract(payload, '$.messageId') = ? ORDER BY seq`,
    ).all(sessionId, messageId) as EventRow[];
    const matchingStarts = starts.filter((row) => {
      if (!identity) return true;
      const event = rowToEvent(row);
      const generation = event.symposiumProvenance?.membershipGeneration ?? null;
      return (
        (event.seatId ?? null) === identity.seatId &&
        (identity.membershipGeneration === undefined ||
          generation === identity.membershipGeneration)
      );
    });
    // An omitted generation must never select one of several historical turns.
    if (matchingStarts.length !== 1) return undefined;
    const sourceRow = matchingStarts[0];
    const start = rowToEvent(sourceRow);
    if (start.type === 'user_message') {
      const content = start.payload.text;
      return typeof content === 'string'
        ? {
            messageId,
            seatId: start.seatId ?? null,
            content,
            provenance: start.symposiumProvenance ?? null,
          }
        : undefined;
    }
    const end = this.db!.prepare(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
       FROM events WHERE session_id = ? AND type = 'message_end'
         AND json_extract(payload, '$.messageId') = ? AND seq > ?
         AND seat_id IS ? AND symposium_provenance IS ? ORDER BY seq LIMIT 1`,
    ).get(sessionId, messageId, start.seq, sourceRow.seat_id, sourceRow.symposium_provenance) as
      EventRow | undefined;
    if (!end) return undefined;
    if (
      end.seat_id !== sourceRow.seat_id ||
      end.symposium_provenance !== sourceRow.symposium_provenance
    )
      return undefined;
    const events = this.db!.prepare(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
       FROM events WHERE session_id = ? AND seq > ? AND seq < ? ORDER BY seq`,
    ).all(sessionId, start.seq, end.seq) as EventRow[];
    const textBlocks = new Set<string>();
    const chunks = new Map<string, string>();
    let content = '';
    for (const row of events) {
      const event = rowToEvent(row);
      if (
        event.payload.messageId !== messageId ||
        row.seat_id !== sourceRow.seat_id ||
        row.symposium_provenance !== sourceRow.symposium_provenance
      )
        continue;
      const blockId = event.payload.blockId;
      if (typeof blockId !== 'string') continue;
      if (event.type === 'block_start' && event.payload.blockType === 'text')
        textBlocks.add(blockId);
      if (
        event.type === 'block_delta' &&
        textBlocks.has(blockId) &&
        typeof event.payload.delta === 'string'
      ) {
        content += event.payload.delta;
        chunks.set(blockId, (chunks.get(blockId) ?? '') + event.payload.delta);
      }
    }
    return {
      messageId,
      seatId: start.seatId ?? null,
      content:
        identity?.blockSeparator !== undefined
          ? [...chunks.values()].join(identity.blockSeparator)
          : content,
      provenance: start.symposiumProvenance ?? null,
    };
  }

  /** One bounded chunk of (afterSeq, throughSeq], for incremental transcript reads. */
  getSessionEventsInRange(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit: number,
  ): StoredEvent[] {
    return this.conversationReplay.getSessionEventsInRange(sessionId, afterSeq, throughSeq, limit);
  }

  /** Read the immutable transcript prefix belonging to a reconnect boundary. */
  getSessionEventsThroughCursor(sessionId: string, cursor: number): StoredEvent[] {
    return this.conversationReplay.getSessionEventsThroughCursor(sessionId, cursor);
  }

  /** Pure completed visible-text read. The ordinary session/privacy identity and
   * retained source boundary are observed in one transaction, without recovery. */
  getDurableSessionTranscript(sessionId: string) {
    return this.db!.transaction(() => {
      this.assertConversationIdentity(sessionId);
      if (!this.isCollaborationParticipantAvailable(sessionId))
        throw new SessionCollaborationError('not_found');
      return captureCollaborationDurableTranscript(
        this.db!,
        sessionId,
        this.getInitialCommand(sessionId),
      );
    })();
  }

  /** Canonical first public command of a session. Startup records its durable
   * message identity. Legacy rows predate that: when their stored prompt is a
   * provider envelope rather than public text, the session's own first ordinary
   * send receipt identifies the command only if it is also the first ordinary
   * user_message with the same text. Otherwise the stored text stays authoritative. */
  getInitialCommand(sessionId: string): CollaborationInitialCommand | null {
    const meta = this.getSession(sessionId);
    if (!meta) return null;
    if (meta.initialMessageId)
      return { messageId: meta.initialMessageId, text: meta.initialPrompt };
    if (!meta.initialPrompt) return null;
    const commandId = this.getOrdinaryInitialCommandId(sessionId);
    const receipt = commandId ? this.getSendCommand(commandId) : undefined;
    if (commandId && receipt?.sessionId === sessionId && typeof receipt.payload.text === 'string') {
      const first = this.db!.prepare(
        `SELECT json_extract(payload,'$.messageId') AS messageId,
          json_extract(payload,'$.text') AS text FROM events
         WHERE session_id=? AND type='user_message' AND seat_id IS NULL
         AND symposium_provenance IS NULL AND ${ordinaryRetractionEventSql()}
         ORDER BY seq LIMIT 1`,
      ).get(sessionId) as { messageId: unknown; text: unknown } | undefined;
      if (first?.messageId === commandId && first.text === receipt.payload.text)
        return { messageId: commandId, text: receipt.payload.text };
    }
    return { messageId: null, text: meta.initialPrompt };
  }

  /** Host-only visible source capability. The caller retains normal operator/session authorization. */
  openCollaborationVisibleSource(
    sessionId: string,
    boundary: { sequence: number; messageId: string | null },
  ) {
    this.assertConversationIdentity(sessionId);
    if (!this.isCollaborationParticipantAvailable(sessionId))
      throw new SessionCollaborationError('not_found');
    const initialCommand = this.getInitialCommand(sessionId);
    const source = openCollaborationVisibleSource(this.db!, sessionId, boundary, initialCommand);
    return {
      ...source,
      assertCurrent: () => {
        if (!isDeepStrictEqual(this.getInitialCommand(sessionId), initialCommand))
          throw new CollaborationContractError('snapshot_changed');
        source.assertCurrent();
      },
    };
  }

  /** Return only the bounded text projection needed to rebuild conversation
   * continuity. Images, tool I/O, reasoning and arbitrary event payload fields
   * never leave SQLite. Results are chronological. */
  getRecentConversationText(sessionId: string, limit = 8192): ConversationTextEvent[] {
    return this.conversationReplay.getRecentConversationText(sessionId, limit);
  }

  /** Only ordinary user-attached sources, independent of the recent dialogue window.
   * Iterate distinct bounded JSON values rather than hydrating tool/permission payloads. */
  getConversationSourceSnapshots(sessionId: string): unknown[] {
    return this.conversationReplay.getConversationSourceSnapshots(sessionId);
  }

  /** Transport attachment does not start another turn. Recover the last durable turn signal. */
  getSessionClientState(sessionId: string): ClientSessionState | null {
    return this.conversationReplay.getSessionClientState(sessionId);
  }

  /** Capture aggregate state and its replay suffix in one SQLite read transaction. */
  captureReconnectState(sessionId: string, afterSeq: number, includeEvents = true): ReconnectState {
    return this.conversationReplay.captureReconnectState(sessionId, afterSeq, includeEvents);
  }

  /** Persist a validated draft or activate Symposium on an existing session.
   * Activation is fail-closed: Seat 1 must retain the session's durable account
   * binding and configuration revisions must move forward.
   */
  getSymposiumSessionAllocation(idempotencyKey: string, fingerprint: string): string | null {
    const row = this.db!.prepare(
      'SELECT session_id, request_fingerprint FROM symposium_session_allocations WHERE idempotency_key = ?',
    ).get(idempotencyKey) as { session_id: string; request_fingerprint: string } | undefined;
    if (!row) return null;
    if (row.request_fingerprint !== fingerprint)
      throw new Error('Symposium creation idempotency conflict');
    if (!this.getSession(row.session_id)?.symposiumConfig)
      throw new Error('Previously allocated Symposium is unavailable');
    return row.session_id;
  }

  getSymposiumInitialProfileSelections(
    sessionId: string,
  ): Record<string, { profileId: string; revision: number }> {
    const row = this.db!.prepare(
      'SELECT profile_selections FROM symposium_session_allocations WHERE session_id = ?',
    ).get(sessionId) as { profile_selections: string } | undefined;
    return row ? JSON.parse(row.profile_selections) : {};
  }

  /** Allocate an idle draft and retry receipt together; this never starts a provider runtime. */
  createSymposiumSession(input: {
    idempotencyKey: string;
    fingerprint: string;
    sessionId: string;
    summary: string;
    binding: AccountBinding;
    config: unknown;
    profileSelections: Record<string, { profileId: string; revision: number }>;
    outputBinding?: OutputContributorBinding;
  }): { sessionId: string; created: boolean } {
    const config = SymposiumConfigSchema.parse(input.config);
    if (config.version !== 2 || config.state !== 'draft' || config.revision !== 1)
      throw new Error('New Symposium requires an initial v2 draft');
    return this.db!.transaction(() => {
      const retry = this.getSymposiumSessionAllocation(input.idempotencyKey, input.fingerprint);
      if (retry) return { sessionId: retry, created: false };
      const outputBinding = input.outputBinding
        ? OutputContributorBindingSchema.parse(input.outputBinding)
        : undefined;
      if (outputBinding) {
        this.assertConversationIdentity(outputBinding.parentSessionId);
        if (!this.getSession(outputBinding.parentSessionId))
          throw new Error('Session output not found');
        this.sessionOutputs.assertContributorAvailable(outputBinding, (parentSessionId, outputId) =>
          this.getOutputContributorForOutput(parentSessionId, outputId),
        );
      }
      if (this.getSession(input.sessionId)) throw new Error('Symposium session identity conflict');
      const binding = AccountBindingSchema.parse(input.binding);
      const anchor = config.seats.find((seat) => seat.id === config.anchorSeatId);
      if (!anchor?.accountBinding || !sameBinding(anchor.accountBinding, binding))
        throw new Error('Symposium anchor must match its selected account');
      this.upsertSession({
        sessionId: input.sessionId,
        summary: input.summary,
        accountBinding: binding,
        isActive: false,
      });
      this.setSymposiumConfig(input.sessionId, config, 0);
      this.db!.prepare(
        'INSERT INTO symposium_session_allocations (idempotency_key, request_fingerprint, session_id, profile_selections) VALUES (?, ?, ?, ?)',
      ).run(
        input.idempotencyKey,
        input.fingerprint,
        input.sessionId,
        JSON.stringify(input.profileSelections),
      );
      if (outputBinding) {
        this.assertConversationIdentity(outputBinding.parentSessionId);
        this.sessionOutputs.recordContributor(outputBinding, input.sessionId);
      }
      return { sessionId: input.sessionId, created: true };
    }).immediate();
  }

  /** Read-only exact configuration commit proof; not runtime/admission authority. */
  getSymposiumConfigurationOperation(
    sessionId: string,
    idempotencyKey: string,
  ): SymposiumConfigurationOperationReceipt | undefined {
    const row = this.db!.prepare(
      'SELECT receipt_json FROM symposium_configuration_operations WHERE session_id = ? AND idempotency_key = ?',
    ).get(sessionId, idempotencyKey) as { receipt_json: string } | undefined;
    return row
      ? SymposiumConfigurationOperationReceiptSchema.parse(JSON.parse(row.receipt_json))
      : undefined;
  }

  setSymposiumConfig(
    sessionId: string,
    input: unknown,
    expectedRevision?: number,
    operation?: SymposiumConfigurationOperation,
  ): SymposiumConfig {
    const config = SymposiumConfigSchema.parse(input);
    const metadata =
      operation === undefined ? undefined : SymposiumConfigurationOperationSchema.parse(operation);
    if (metadata && expectedRevision !== metadata.expectedRevision)
      throw new Error('Configuration operation revision differs');
    const receipt = metadata
      ? SymposiumConfigurationOperationReceiptSchema.parse({
          ...metadata,
          sessionId,
          config,
          completedAt: Date.now(),
        })
      : undefined;
    return this.db!.transaction(() => {
      this.assertNoOrdinaryRuntimeBinding(sessionId);
      if (metadata) {
        const previousReceipt = this.getSymposiumConfigurationOperation(
          sessionId,
          metadata.idempotencyKey,
        );
        if (previousReceipt) {
          const previousConfig = previousReceipt.config;
          const previousOperation = {
            version: previousReceipt.version,
            actor: previousReceipt.actor,
            action: previousReceipt.action,
            idempotencyKey: previousReceipt.idempotencyKey,
            expectedRevision: previousReceipt.expectedRevision,
            request: previousReceipt.request,
          };
          if (
            canonicalConfigurationOperationJson(previousOperation) !==
              canonicalConfigurationOperationJson(metadata) ||
            canonicalConfigurationOperationJson(previousConfig) !==
              canonicalConfigurationOperationJson(config)
          )
            throw new Error('Configuration operation key conflict');
          return previousConfig;
        }
      }
      this.assertSymposiumArtifactWorkAllowed(sessionId);
      const session = this.getSession(sessionId);
      if (!session) throw new Error('Cannot configure Symposium for an unknown session');
      if (!session.symposiumConfig && this.ordinaryStartups.has(sessionId))
        throw new Error('Ordinary startup must finish or stop before Symposium conversion');
      if (expectedRevision !== undefined && (session.symposiumRevision ?? 0) !== expectedRevision) {
        throw new Error('Symposium configuration revision conflict');
      }
      const previous = session.symposiumConfig
        ? SymposiumConfigSchema.parse(JSON.parse(session.symposiumConfig))
        : null;
      if (previous?.version === 2 && config.version === 1) {
        throw new Error('Cannot downgrade Symposium membership configuration');
      }
      if (
        previous?.version === 2 &&
        config.version === 2 &&
        previous.anchorSeatId !== config.anchorSeatId
      ) {
        throw new Error('Symposium anchor transfer requires a separate explicit operation');
      }
      if (previous) {
        const newIds = new Set(config.seats.map((seat) => seat.id));
        if (previous.seats.some((seat) => !newIds.has(seat.id))) {
          throw new Error('Cannot erase historical Symposium seat identities');
        }
        if (previous.version === 2) {
          for (const oldSeat of previous.seats) {
            const current = config.seats.find((seat) => seat.id === oldSeat.id)!;
            const membership = this.getLatestSymposiumMembership(sessionId, oldSeat.id);
            if (
              membership?.state === 'active' &&
              JSON.stringify(oldSeat) !== JSON.stringify(current)
            ) {
              throw new Error(
                'Active Symposium seat binding must be revoked before configuration change',
              );
            }
          }
        }
      }

      if (config.version === 2) {
        const active = this.db!.prepare(
          `SELECT count(*) AS n FROM symposium_membership m
          WHERE m.session_id = ? AND m.generation = (SELECT max(generation)
            FROM symposium_membership WHERE session_id = m.session_id AND seat_id = m.seat_id)
            AND m.state = 'active'`,
        ).get(sessionId) as { n: number };
        if (active.n > config.activeSeatCap) {
          throw new Error('Symposium active-seat cap is below current active membership');
        }
      }

      if (config.state === 'active') {
        const sessionBinding = AccountBindingSchema.safeParse(session.accountBinding);
        const anchorId = config.version === 2 ? config.anchorSeatId : config.seats[0].id;
        if (previous?.version === 1 && config.version === 2 && anchorId !== previous.seats[0].id) {
          throw new Error('Seat 1 must remain the Symposium anchor during v2 upgrade');
        }
        const primaryBinding = config.seats.find((seat) => seat.id === anchorId)?.accountBinding;
        if (
          !sessionBinding.success ||
          !primaryBinding ||
          !sameBinding(sessionBinding.data, primaryBinding)
        ) {
          throw new Error('Seat 1 must retain the existing session account binding');
        }
      }

      const result = this.db!.prepare(
        `UPDATE sessions SET
          session_type = 'symposium', symposium_config = ?, symposium_revision = ?,
          updated_at = unixepoch('now', 'subsec') * 1000
         WHERE session_id = ? AND symposium_revision < ?`,
      ).run(JSON.stringify(config), config.revision, sessionId, config.revision);
      if (result.changes !== 1) {
        throw new Error('Symposium configuration revision must increase');
      }
      if (receipt)
        this.db!.prepare(
          'INSERT INTO symposium_configuration_operations (session_id, idempotency_key, receipt_json) VALUES (?, ?, ?)',
        ).run(sessionId, receipt.idempotencyKey, JSON.stringify(receipt));
      return config;
    }).immediate();
  }

  /** Explicit routing ownership change. Seat authority, grants, runtime identity and
   * artifact leases are deliberately unchanged; old writer removal uses normal cleanup. */
  transferSymposiumAnchor(input: {
    sessionId: string;
    fromSeatId: string;
    toSeatId: string;
    expectedRevision: number;
    expectedGeneration: number;
    actor: string;
    reason: string;
    idempotencyKey: string;
  }): SymposiumConfig {
    return this.db!.transaction(() => {
      this.assertNoOrdinaryRuntimeBinding(input.sessionId);
      this.assertSymposiumArtifactWorkAllowed(input.sessionId);
      const request = JSON.stringify(input);
      const prior = this.db!.prepare(
        'SELECT request, config FROM symposium_anchor_transfers WHERE session_id=? AND idempotency_key=?',
      ).get(input.sessionId, input.idempotencyKey) as
        { request: string; config: string } | undefined;
      if (prior) {
        if (prior.request !== request) throw new Error('Anchor transfer idempotency conflict');
        return SymposiumConfigSchema.parse(JSON.parse(prior.config));
      }
      const current = this.getActiveSymposiumConfig(input.sessionId);
      if (
        current.version !== 2 ||
        current.revision !== input.expectedRevision ||
        current.anchorSeatId !== input.fromSeatId ||
        input.fromSeatId === input.toSeatId
      )
        throw new Error('Anchor transfer configuration is stale or invalid');
      const selected = current.seats.find((seat) => seat.id === input.toSeatId);
      const member = this.getLatestSymposiumMembership(input.sessionId, input.toSeatId);
      const admission = this.getLatestSymposiumAdmission(
        input.sessionId,
        input.toSeatId,
        current.revision,
      );
      if (
        !selected?.accountBinding ||
        member?.state !== 'active' ||
        member.generation !== input.expectedGeneration ||
        member.reconciliation !== 'confirmed' ||
        admission?.decision !== 'admitted' ||
        admission.membershipGeneration !== member.generation
      )
        throw new Error('Select a current admitted and reconciled primary seat');
      for (const seat of current.seats) {
        const membership = this.getLatestSymposiumMembership(input.sessionId, seat.id);
        if (membership && membership.reconciliation !== 'confirmed')
          throw new Error('Membership cleanup must finish before primary transfer');
        if (this.getUnsettledSymposiumSeatExecutions(input.sessionId, seat.id).length)
          throw new Error('Execution cleanup must finish before primary transfer');
      }
      const lifecycle = this.db!.prepare(
        'SELECT 1 FROM symposium_seat_lifecycle_fences WHERE session_id=? LIMIT 1',
      ).get(input.sessionId);
      if (lifecycle)
        throw new Error('Seat lifecycle operation must finish before primary transfer');
      const queued = this.db!.prepare(
        "SELECT 1 FROM symposium_deliveries WHERE session_id=? AND status IN ('awaiting_intervention','ready','delivering','failed','recovery_required') LIMIT 1",
      ).get(input.sessionId);
      if (queued) throw new Error('Finish or cancel queued deliveries before primary transfer');
      const next = SymposiumConfigSchema.parse({
        ...current,
        revision: current.revision + 1,
        anchorSeatId: input.toSeatId,
      });
      this.db!.prepare(
        `UPDATE sessions SET symposium_config=?, symposium_revision=?, account_binding=?,
         updated_at=unixepoch('now', 'subsec')*1000 WHERE session_id=?`,
      ).run(
        JSON.stringify(next),
        next.revision,
        JSON.stringify(selected.accountBinding),
        input.sessionId,
      );
      this.db!.prepare('INSERT INTO symposium_anchor_transfers VALUES (?,?,?,?,?)').run(
        input.sessionId,
        input.idempotencyKey,
        request,
        JSON.stringify(next),
        Date.now(),
      );
      return next;
    }).immediate();
  }

  deactivateSymposium(sessionId: string, expectedRevision: number): void {
    this.db!.transaction(() => {
      const historical = this.db!.prepare(
        `SELECT 1 FROM symposium_membership
        WHERE session_id = ? LIMIT 1`,
      ).get(sessionId);
      if (historical) throw new Error('Cannot deactivate Symposium v2 with membership history');
      const result = this.db!.prepare(
        `UPDATE sessions SET
          session_type = 'chat', symposium_config = NULL,
          updated_at = unixepoch('now', 'subsec') * 1000
         WHERE session_id = ? AND session_type = 'symposium' AND symposium_revision = ?`,
      ).run(sessionId, expectedRevision);
      if (result.changes !== 1) throw new Error('Symposium deactivation revision conflict');
    }).immediate();
  }

  getActiveSymposiumConfig(sessionId: string): SymposiumConfig {
    const session = this.getSession(sessionId);
    if (session?.sessionType !== 'symposium' || !session.symposiumConfig) {
      throw new Error('Symposium is not active for this session');
    }
    const config = SymposiumConfigSchema.parse(JSON.parse(session.symposiumConfig));
    if (config.state !== 'active') throw new Error('Symposium configuration is not active');
    return config;
  }

  getSymposiumMembershipHistory(sessionId: string, seatId?: string): SymposiumMembershipRecord[] {
    const rows = this.db!.prepare(
      `SELECT m.*, r.status AS reconciliation,
      (SELECT replacement.seat_id FROM symposium_membership replacement
       WHERE replacement.session_id = m.session_id AND replacement.replaces_seat_id = m.seat_id
       LIMIT 1) AS linked_replacement FROM symposium_membership m
      JOIN symposium_membership_reconciliation r USING(session_id,seat_id,generation)
      WHERE m.session_id = ? AND (? IS NULL OR m.seat_id = ?)
      ORDER BY m.occurred_at, m.rowid`,
    ).all(sessionId, seatId ?? null, seatId ?? null) as Record<string, unknown>[];
    return rows.map(rowToSymposiumMembership);
  }

  getLatestSymposiumMembership(
    sessionId: string,
    seatId: string,
  ): SymposiumMembershipRecord | undefined {
    const row = this.db!.prepare(
      `SELECT m.*, r.status AS reconciliation,
      (SELECT replacement.seat_id FROM symposium_membership replacement
       WHERE replacement.session_id = m.session_id AND replacement.replaces_seat_id = m.seat_id
       LIMIT 1) AS linked_replacement FROM symposium_membership m
      JOIN symposium_membership_reconciliation r USING(session_id,seat_id,generation)
      WHERE m.session_id = ? AND m.seat_id = ? ORDER BY m.generation DESC LIMIT 1`,
    ).get(sessionId, seatId) as Record<string, unknown> | undefined;
    return row ? rowToSymposiumMembership(row) : undefined;
  }

  /** Trusted-host internal prerequisite. No HTTP route or native review adapter installs it.
   * IMMEDIATE serializes against admission/allocation/dispatch claims across processes.
   * There is deliberately no clear/complete method: restart or empty inventory cannot
   * turn this pending fence into quiescence, an immutable artifact, or review authority.
   */
  beginSymposiumArtifactSeal(input: SymposiumArtifactSealSelection): SymposiumArtifactSealIntent {
    const selection = SymposiumArtifactSealSelectionSchema.parse(input);
    const selectionJson = JSON.stringify(selection);
    // The intent must reach the WAL before the host begins physical drain.
    this.db!.pragma('synchronous = FULL');
    if (Number(this.db!.pragma('synchronous', { simple: true })) < 2)
      throw new Error('Artifact seal requires durable SQLite synchronization');
    return this.db!.transaction(() => {
      const existing = this.db!.prepare(
        'SELECT selection_json, intent_json FROM symposium_artifact_seal_intents WHERE session_id=? AND volume_generation=?',
      ).get(selection.sessionId, selection.artifact.volumeGeneration) as
        { selection_json: string; intent_json: string } | undefined;
      if (existing) {
        if (existing.selection_json !== selectionJson)
          throw new Error('Artifact seal intent identity changed');
        return JSON.parse(existing.intent_json) as SymposiumArtifactSealIntent;
      }
      const config = this.getActiveSymposiumConfig(selection.sessionId);
      if (
        config.version !== 2 ||
        config.state !== 'active' ||
        config.revision !== selection.expectedConfigRevision
      )
        throw new Error('Artifact seal requires the exact active Symposium configuration');
      if (
        this.db!.prepare(
          'SELECT 1 FROM symposium_seat_lifecycle_fences WHERE session_id=? LIMIT 1',
        ).get(selection.sessionId)
      )
        throw new Error('Artifact seal must wait for active seat lifecycle operations');
      const digest = (value: unknown) =>
        createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const memberships = [
        ...new Map(
          this.getSymposiumMembershipHistory(selection.sessionId)
            .sort((a, b) => a.generation - b.generation)
            .map((member) => [member.seatId, member]),
        ).values(),
      ]
        .map((member) => ({
          seatId: member.seatId,
          generation: member.generation,
          state: member.state,
          reconciliation: member.reconciliation,
          bindingDigest: digest(member.bindingKey),
        }))
        .sort((a, b) => a.seatId.localeCompare(b.seatId));
      const intent: SymposiumArtifactSealIntent = {
        kind: 'artifact_seal_intent',
        version: 1,
        status: 'pending_unsealed',
        fenceId: randomUUID(),
        selection,
        configDigest: digest(config),
        memberships,
        capturedAt: Date.now(),
      };
      this.db!.prepare('INSERT INTO symposium_artifact_seal_intents VALUES(?,?,?,?,?)').run(
        selection.sessionId,
        selection.artifact.volumeGeneration,
        intent.fenceId,
        selectionJson,
        JSON.stringify(intent),
      );
      return intent;
    }).immediate();
  }

  getSymposiumArtifactSealIntent(
    sessionId: string,
    generation?: string,
  ): SymposiumArtifactSealIntent | null {
    const rows = this.db!.prepare(
      'SELECT intent_json FROM symposium_artifact_seal_intents WHERE session_id=? AND (? IS NULL OR volume_generation=?)',
    ).all(sessionId, generation ?? null, generation ?? null) as Array<{ intent_json: string }>;
    if (rows.length > 1) throw new Error('Ambiguous artifact seal; exact generation required');
    return rows[0] ? (JSON.parse(rows[0].intent_json) as SymposiumArtifactSealIntent) : null;
  }
  getSymposiumArtifactSealByFence(fenceId: string): SymposiumArtifactSealIntent | null {
    const row = this.db!.prepare(
      'SELECT intent_json FROM symposium_artifact_seal_intents WHERE fence_id=?',
    ).get(fenceId) as { intent_json: string } | undefined;
    return row ? (JSON.parse(row.intent_json) as SymposiumArtifactSealIntent) : null;
  }

  /** Hold the session write fence while a trusted host persists/reads a seal receipt.
   * The callback is synchronous: no unprotected await separates snapshot validation
   * from the receipt database CAS. No authority is supplied by an HTTP request.
   */
  withSymposiumArtifactSealSnapshot(intent: SymposiumArtifactSealIntent, action: () => void): void {
    this.db!.transaction(() => {
      const current = this.getSymposiumArtifactSealIntent(
        intent.selection.sessionId,
        intent.selection.artifact.volumeGeneration,
      );
      const digest = (value: unknown) =>
        createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const memberships = [
        ...new Map(
          this.getSymposiumMembershipHistory(intent.selection.sessionId)
            .sort((a, b) => a.generation - b.generation)
            .map((member) => [member.seatId, member]),
        ).values(),
      ]
        .map((member) => ({
          seatId: member.seatId,
          generation: member.generation,
          state: member.state,
          reconciliation: member.reconciliation,
          bindingDigest: digest(member.bindingKey),
        }))
        .sort((a, b) => a.seatId.localeCompare(b.seatId));
      if (
        JSON.stringify(current) !== JSON.stringify(intent) ||
        digest(this.getActiveSymposiumConfig(intent.selection.sessionId)) !== intent.configDigest ||
        JSON.stringify(memberships) !== JSON.stringify(intent.memberships)
      )
        throw new Error('Artifact seal snapshot changed');
      action();
    }).immediate();
  }

  /** Historical parent validation allows only proven internal successor revision changes. */
  withSymposiumHistoricalArtifactSealSnapshot(
    intent: SymposiumArtifactSealIntent,
    action: () => void,
  ): void {
    this.db!.transaction(() => {
      const current = this.getSymposiumArtifactSealByFence(intent.fenceId);
      const config = this.getActiveSymposiumConfig(intent.selection.sessionId);
      const digest = (value: unknown) =>
        createHash('sha256').update(JSON.stringify(value)).digest('hex');
      if (
        JSON.stringify(current) !== JSON.stringify(intent) ||
        digest({ ...config, revision: intent.selection.expectedConfigRevision }) !==
          intent.configDigest
      )
        throw new Error('Historical artifact configuration changed');
      const history = this.getSymposiumMembershipHistory(intent.selection.sessionId);
      for (const original of intent.memberships) {
        const member = history.find(
          (row) => row.seatId === original.seatId && row.generation === original.generation,
        );
        if (
          !member ||
          member.state !== original.state ||
          member.reconciliation !== original.reconciliation ||
          digest(member.bindingKey) !== original.bindingDigest
        )
          throw new Error('Historical artifact membership changed');
      }
      for (const member of history) {
        const original = intent.memberships.find((row) => row.seatId === member.seatId);
        if (original && member.generation <= original.generation) continue;
        const reference = this.getSymposiumArtifactReference(
          member.sessionId,
          member.seatId,
          member.generation,
        );
        if (!reference) throw new Error('Unproven activity after parent seal');
        if (
          member.action === 'sealed_reader' &&
          ArtifactReaderReferenceV1Schema.safeParse(reference).success
        ) {
          const admitted = this.getSymposiumSealedReaderAdmission(
            member.sessionId,
            (reference as ArtifactReaderReferenceV1).readerAdmissionId,
          )!;
          if (
            !admitted.receipt ||
            admitted.binding.sealFenceId !== intent.fenceId ||
            admitted.binding.artifactGenerationId !== intent.selection.artifact.volumeGeneration ||
            admitted.binding.resultingConfigRevision !== member.configRevision
          )
            throw new Error('Historical reader receipt changed');
          continue;
        }
        if (
          member.action !== 'artifact_successor' ||
          !ArtifactAdmissionReferenceV1Schema.safeParse(reference).success
        )
          throw new Error('Unproven activity after parent seal');
        const admission = this.getSymposiumArtifactAdmission(
          member.sessionId,
          (reference as ArtifactAdmissionReferenceV1).transitionId,
        )!;
        if (
          !admission.receipt ||
          admission.binding.resultingConfigRevision !== member.configRevision
        )
          throw new Error('Historical successor receipt changed');
      }
      const revisions = history
        .filter(
          (member) =>
            (member.action === 'artifact_successor' || member.action === 'sealed_reader') &&
            member.configRevision > intent.selection.expectedConfigRevision,
        )
        .map((member) => member.configRevision)
        .sort((a, b) => a - b);
      if (
        revisions.length !== config.revision - intent.selection.expectedConfigRevision ||
        revisions.some(
          (value, index) => value !== intent.selection.expectedConfigRevision + index + 1,
        )
      )
        throw new Error('Historical successor revision chain changed');
      action();
    }).immediate();
  }
  /** Trusted host only. Proof must verify retained completed parent, copy and current policy authority. */
  beginSymposiumArtifactAdmission(
    input: ArtifactAdmissionBindingV1,
    assertAuthority: (binding: ArtifactAdmissionBindingV1) => true,
    assertSourceParent?: (
      binding: Extract<ArtifactAdmissionBindingV1, { kind: 'initial' }>,
    ) => true,
  ) {
    const binding = ArtifactAdmissionBindingV1Schema.parse(input);
    this.db!.pragma('synchronous = FULL');
    return this.db!.transaction(() => {
      if (assertAuthority(binding) !== true) throw new Error('Successor authority required');
      const existing = this.getSymposiumArtifactAdmission(binding.sessionId, binding.transitionId);
      if (existing) {
        if (artifactAdmissionDigest(existing.binding) !== artifactAdmissionDigest(binding))
          throw new Error('Successor intent identity conflict');
        return existing;
      }
      this.assertSymposiumArtifactPredecessor(binding, assertSourceParent);
      if (
        this.db!.prepare(
          'SELECT 1 FROM symposium_artifact_reader_admissions WHERE session_id=? AND receipt_json IS NULL',
        ).get(binding.sessionId)
      )
        throw new Error('Reader transition is pending');
      if (
        this.db!.prepare(
          'SELECT 1 FROM symposium_artifact_admissions WHERE session_id=? AND receipt_json IS NULL',
        ).get(binding.sessionId)
      )
        throw new Error('Successor transition is pending');
      this.db!.prepare('INSERT INTO symposium_artifact_admissions VALUES(?,?,?,?,NULL)').run(
        binding.transitionId,
        binding.sessionId,
        binding.childGenerationId,
        JSON.stringify(binding),
      );
      return this.getSymposiumArtifactAdmission(binding.sessionId, binding.transitionId)!;
    }).immediate();
  }
  private assertSymposiumArtifactPredecessor(
    binding: ArtifactAdmissionBindingV1,
    assertSourceParent?: (
      binding: Extract<ArtifactAdmissionBindingV1, { kind: 'initial' }>,
    ) => true,
  ): void {
    const config = this.getActiveSymposiumConfig(binding.sessionId);
    const seat = config.seats.find((candidate) => candidate.id === binding.seatId);
    const member = this.getLatestSymposiumMembership(binding.sessionId, binding.seatId);
    const parent =
      binding.kind === 'initial'
        ? null
        : this.getSymposiumArtifactSealByFence(binding.parentFenceId);
    const sandbox = this.getSymposiumSeatSandbox(
      binding.sessionId,
      binding.seatId,
      binding.predecessorMembershipGeneration,
    );
    if (
      config.version !== 2 ||
      config.revision !== binding.expectedConfigRevision ||
      !seat ||
      (binding.kind !== 'initial' &&
        (!parent ||
          parent.selection.sessionId !== binding.sessionId ||
          parent.selection.artifact.volumeGeneration !== binding.parentGenerationId ||
          parent.selection.custody.workspaceId !== binding.workspaceId ||
          parent.selection.custody.gatewayLaunchDigest !== binding.custodyDigest)) ||
      member?.generation !== binding.predecessorMembershipGeneration ||
      member.state !== 'active' ||
      member.reconciliation !== 'confirmed' ||
      (sandbox
        ? sandbox.state !== 'stopped'
        : binding.kind !== 'initial' ||
          this.listSymposiumSessionSandboxes(binding.sessionId).length !== 0 ||
          this.getSymposiumDeliveries(binding.sessionId).length !== 0) ||
      artifactAdmissionDigest(seat.accountBinding) !==
        artifactAdmissionDigest(binding.accountBinding) ||
      artifactAdmissionDigest(seat.profileBinding) !==
        artifactAdmissionDigest(binding.profileBinding) ||
      seat.contextGrant?.grantId !== binding.contextGrant.grantId ||
      seat.contextGrant.revision !== binding.contextGrant.revision ||
      seat.authorityGrant?.grantId !== binding.authorityGrant.grantId ||
      seat.authorityGrant.revision !== binding.authorityGrant.revision ||
      config.seats.some(
        (value) => this.listUnstoppedSymposiumSeatSandboxes(binding.sessionId, value.id).length,
      ) ||
      config.seats.some(
        (value) => this.getUnsettledSymposiumSeatExecutions(binding.sessionId, value.id).length,
      )
    )
      throw new Error('Exact retired successor predecessor required');
    if (binding.kind === 'initial') {
      if (!assertSourceParent || assertSourceParent(binding) !== true)
        throw new Error('Exact completed imported source parent required');
    } else {
      this.withSymposiumHistoricalArtifactSealSnapshot(parent!, () => {});
    }
  }
  confirmSymposiumArtifactAdmission(
    input: ArtifactAdmissionBindingV1,
    value: ArtifactActivationReceiptV1,
    assertAuthority: (
      binding: ArtifactAdmissionBindingV1,
      receipt: ArtifactActivationReceiptV1,
    ) => true,
    assertSourceParent?: (
      binding: Extract<ArtifactAdmissionBindingV1, { kind: 'initial' }>,
    ) => true,
  ) {
    const binding = ArtifactAdmissionBindingV1Schema.parse(input),
      receipt = ArtifactActivationReceiptV1Schema.parse(value);
    return this.db!.transaction(() => {
      if (assertAuthority(binding, receipt) !== true)
        throw new Error('Successor activation proof required');
      const existing = this.getSymposiumArtifactAdmission(binding.sessionId, binding.transitionId);
      if (
        !existing ||
        artifactAdmissionDigest(existing.binding) !== artifactAdmissionDigest(binding) ||
        receipt.bindingDigest !== artifactAdmissionDigest(binding) ||
        receipt.transitionId !== binding.transitionId ||
        receipt.sessionId !== binding.sessionId ||
        receipt.parentGenerationId !== binding.parentGenerationId ||
        receipt.childGenerationId !== binding.childGenerationId ||
        receipt.childVolumeName !== binding.childVolumeName ||
        receipt.expectedPointerRevision !== binding.expectedPointerRevision ||
        receipt.pointerRevision !== binding.activatedPointerRevision ||
        receipt.copyReceiptDigest !== binding.copyReceiptDigest
      )
        throw new Error('Successor activation receipt mismatch');
      if (existing.receipt) {
        if (artifactAdmissionDigest(existing.receipt) !== artifactAdmissionDigest(receipt))
          throw new Error('Successor receipt changed');
        return existing;
      }
      this.assertSymposiumArtifactPredecessor(binding, assertSourceParent);
      const config = this.getActiveSymposiumConfig(binding.sessionId);
      const previous = this.getLatestSymposiumMembership(binding.sessionId, binding.seatId)!;
      const changed = this.db!.prepare(
        'UPDATE sessions SET symposium_config=?,symposium_revision=? WHERE session_id=? AND symposium_revision=?',
      ).run(
        JSON.stringify({ ...config, revision: binding.resultingConfigRevision }),
        binding.resultingConfigRevision,
        binding.sessionId,
        binding.expectedConfigRevision,
      );
      if (changed.changes !== 1) throw new Error('Successor configuration CAS failed');
      this.db!.prepare(
        `INSERT INTO symposium_membership(session_id,seat_id,generation,state,action,config_revision,binding_key,actor,reason,idempotency_key,occurred_at,replaces_seat_id,replaced_by_seat_id) VALUES(?,?,?,'active','artifact_successor',?,?,?,?,?,?,NULL,NULL)`,
      ).run(
        binding.sessionId,
        binding.seatId,
        binding.successorMembershipGeneration,
        binding.resultingConfigRevision,
        previous.bindingKey,
        binding.actor,
        'Verified artifact successor',
        binding.transitionId,
        Date.now(),
      );
      this.db!.prepare('INSERT INTO symposium_membership_reconciliation VALUES(?,?,?,?)').run(
        binding.sessionId,
        binding.seatId,
        binding.successorMembershipGeneration,
        'confirmed',
      );
      this.db!.prepare(
        'UPDATE symposium_artifact_admissions SET receipt_json=? WHERE transition_id=? AND receipt_json IS NULL',
      ).run(JSON.stringify(receipt), binding.transitionId);
      return this.getSymposiumArtifactAdmission(binding.sessionId, binding.transitionId)!;
    }).immediate();
  }
  getSymposiumArtifactAdmission(sessionId: string, transitionId: string) {
    const row = this.db!.prepare(
      'SELECT binding_json,receipt_json FROM symposium_artifact_admissions WHERE session_id=? AND transition_id=?',
    ).get(sessionId, transitionId) as
      { binding_json: string; receipt_json: string | null } | undefined;
    if (!row) return null;
    const binding = ArtifactAdmissionBindingV1Schema.parse(JSON.parse(row.binding_json));
    return {
      binding,
      reference: artifactAdmissionReference(binding),
      receipt: row.receipt_json
        ? ArtifactActivationReceiptV1Schema.parse(JSON.parse(row.receipt_json))
        : null,
    };
  }
  getSymposiumArtifactReference(
    sessionId: string,
    seatId: string,
    generation: number,
  ): ArtifactAdmissionReferenceV1 | ArtifactReaderReferenceV1 | null {
    const readerRows = this.db!.prepare(
      'SELECT reader_admission_id FROM symposium_artifact_reader_admissions WHERE session_id=? AND receipt_json IS NOT NULL',
    ).all(sessionId) as Array<{ reader_admission_id: string }>;
    for (const row of readerRows) {
      const record = this.getSymposiumSealedReaderAdmission(sessionId, row.reader_admission_id)!;
      if (
        record.binding.seatId === seatId &&
        record.binding.readerMembershipGeneration === generation
      )
        return record.reference;
    }
    const rows = this.db!.prepare(
      'SELECT transition_id FROM symposium_artifact_admissions WHERE session_id=? AND receipt_json IS NOT NULL',
    ).all(sessionId) as Array<{ transition_id: string }>;
    for (const row of rows) {
      const record = this.getSymposiumArtifactAdmission(sessionId, row.transition_id)!;
      if (
        record.binding.seatId === seatId &&
        record.binding.successorMembershipGeneration === generation
      )
        return record.reference;
    }
    return null;
  }
  assertSymposiumArtifactAdmissionCurrent(
    sessionId: string,
    value: ArtifactAdmissionReferenceV1,
  ): ArtifactAdmissionBindingV1 {
    const reference = ArtifactAdmissionReferenceV1Schema.parse(value);
    const record = this.getSymposiumArtifactAdmission(sessionId, reference.transitionId);
    if (
      !record?.receipt ||
      artifactAdmissionDigest(record.reference) !== artifactAdmissionDigest(reference)
    )
      throw new Error('Confirmed successor binding required');
    const binding = record.binding,
      config = this.getActiveSymposiumConfig(sessionId),
      member = this.getLatestSymposiumMembership(sessionId, binding.seatId);
    if (
      config.revision !== binding.resultingConfigRevision ||
      member?.generation !== binding.successorMembershipGeneration ||
      member.state !== 'active' ||
      member.reconciliation !== 'confirmed'
    )
      throw new Error('Successor current binding changed');
    return binding;
  }

  beginSymposiumSealedReaderAdmission(
    input: ArtifactReaderAdmissionBindingV1,
    assertAuthority: (binding: ArtifactReaderAdmissionBindingV1) => true,
  ) {
    const binding = ArtifactReaderAdmissionBindingV1Schema.parse(input);
    this.db!.pragma('synchronous = FULL');
    return this.db!.transaction(() => {
      if (assertAuthority(binding) !== true) throw new Error('Reader authority required');
      const existing = this.getSymposiumSealedReaderAdmission(
        binding.sessionId,
        binding.readerAdmissionId,
      );
      if (existing) {
        if (artifactAdmissionDigest(existing.binding) !== artifactAdmissionDigest(binding))
          throw new Error('Reader intent identity conflict');
        return existing;
      }
      this.assertSymposiumSealedReaderPredecessor(binding);
      if (
        this.db!.prepare(
          'SELECT 1 FROM symposium_artifact_reader_admissions WHERE session_id=? AND receipt_json IS NULL',
        ).get(binding.sessionId)
      )
        throw new Error('Reader transition is pending');
      if (
        this.db!.prepare(
          'SELECT 1 FROM symposium_artifact_admissions WHERE session_id=? AND receipt_json IS NULL',
        ).get(binding.sessionId)
      )
        throw new Error('Successor transition is pending');
      this.db!.prepare('INSERT INTO symposium_artifact_reader_admissions VALUES(?,?,?,NULL)').run(
        binding.readerAdmissionId,
        binding.sessionId,
        JSON.stringify(binding),
      );
      return this.getSymposiumSealedReaderAdmission(binding.sessionId, binding.readerAdmissionId)!;
    }).immediate();
  }

  private assertSymposiumSealedReaderPredecessor(binding: ArtifactReaderAdmissionBindingV1): void {
    const config = this.getActiveSymposiumConfig(binding.sessionId);
    const seat = config.seats.find((s) => s.id === binding.seatId);
    const member = this.getLatestSymposiumMembership(binding.sessionId, binding.seatId);
    const seal = this.getSymposiumArtifactSealByFence(binding.sealFenceId);
    const sandbox = this.getSymposiumSeatSandbox(
      binding.sessionId,
      binding.seatId,
      binding.predecessorMembershipGeneration,
    );
    if (
      config.version !== 2 ||
      config.revision !== binding.expectedConfigRevision ||
      !seat ||
      seat.role !== 'reviewer' ||
      seat.authorityGrant?.filesystem !== 'read' ||
      seat.authorityGrant?.tools !== 'read' ||
      !seal ||
      seal.selection.sessionId !== binding.sessionId ||
      seal.selection.custody.workspaceId !== binding.workspaceId ||
      seal.selection.custody.gatewayLaunchDigest !== binding.custodyDigest ||
      seal.selection.artifact.volumeGeneration !== binding.artifactGenerationId ||
      seal.selection.artifact.volumeName !== binding.volumeName ||
      createHash('sha256').update(JSON.stringify(seal)).digest('hex') !== binding.sealDigest ||
      member?.generation !== binding.predecessorMembershipGeneration ||
      member.state !== 'active' ||
      member.reconciliation !== 'confirmed' ||
      (sandbox && sandbox.state !== 'stopped') ||
      this.listUnstoppedSymposiumSeatSandboxes(binding.sessionId, binding.seatId).length ||
      this.getUnsettledSymposiumSeatExecutions(binding.sessionId, binding.seatId).length ||
      artifactAdmissionDigest(seat.accountBinding) !==
        artifactAdmissionDigest(binding.accountBinding) ||
      artifactAdmissionDigest(seat.profileBinding) !==
        artifactAdmissionDigest(binding.profileBinding) ||
      seat.contextGrant?.grantId !== binding.contextGrant.grantId ||
      seat.contextGrant?.revision !== binding.contextGrant.revision ||
      seat.authorityGrant?.grantId !== binding.authorityGrant.grantId ||
      seat.authorityGrant?.revision !== binding.authorityGrant.revision
    )
      throw new Error('Exact sealed reviewer predecessor required');
    this.withSymposiumHistoricalArtifactSealSnapshot(seal, () => {});
  }

  confirmSymposiumSealedReaderAdmission(
    input: ArtifactReaderAdmissionBindingV1,
    value: ArtifactReaderLeaseReceiptV1,
    assertPhysicalLease: (
      binding: ArtifactReaderAdmissionBindingV1,
      receipt: ArtifactReaderLeaseReceiptV1,
    ) => true,
  ) {
    const binding = ArtifactReaderAdmissionBindingV1Schema.parse(input);
    const receipt = ArtifactReaderLeaseReceiptV1Schema.parse(value);
    return this.db!.transaction(() => {
      if (assertPhysicalLease(binding, receipt) !== true)
        throw new Error('Verified read-only lease required');
      const existing = this.getSymposiumSealedReaderAdmission(
        binding.sessionId,
        binding.readerAdmissionId,
      );
      if (
        !existing ||
        artifactAdmissionDigest(existing.binding) !== artifactAdmissionDigest(binding) ||
        receipt.readerAdmissionId !== binding.readerAdmissionId ||
        receipt.bindingDigest !== artifactAdmissionDigest(binding) ||
        receipt.sessionId !== binding.sessionId ||
        receipt.artifactGenerationId !== binding.artifactGenerationId ||
        receipt.volumeName !== binding.volumeName ||
        receipt.seatId !== binding.seatId
      )
        throw new Error('Reader lease receipt mismatch');
      if (existing.receipt) {
        if (artifactAdmissionDigest(existing.receipt) !== artifactAdmissionDigest(receipt))
          throw new Error('Reader receipt changed');
        return existing;
      }
      this.assertSymposiumSealedReaderPredecessor(binding);
      const config = this.getActiveSymposiumConfig(binding.sessionId);
      const previous = this.getLatestSymposiumMembership(binding.sessionId, binding.seatId)!;
      const changed = this.db!.prepare(
        'UPDATE sessions SET symposium_config=?,symposium_revision=? WHERE session_id=? AND symposium_revision=?',
      ).run(
        JSON.stringify({ ...config, revision: binding.resultingConfigRevision }),
        binding.resultingConfigRevision,
        binding.sessionId,
        binding.expectedConfigRevision,
      );
      if (changed.changes !== 1) throw new Error('Reader configuration CAS failed');
      this.db!.prepare(
        `INSERT INTO symposium_membership(session_id,seat_id,generation,state,action,config_revision,binding_key,actor,reason,idempotency_key,occurred_at,replaces_seat_id,replaced_by_seat_id)
        VALUES(?,?,?,'active','sealed_reader',?,?,?,?,?,?,NULL,NULL)`,
      ).run(
        binding.sessionId,
        binding.seatId,
        binding.readerMembershipGeneration,
        binding.resultingConfigRevision,
        previous.bindingKey,
        'user',
        'Verified sealed reader',
        binding.readerAdmissionId,
        Date.now(),
      );
      this.db!.prepare('INSERT INTO symposium_membership_reconciliation VALUES(?,?,?,?)').run(
        binding.sessionId,
        binding.seatId,
        binding.readerMembershipGeneration,
        'confirmed',
      );
      this.db!.prepare(
        'UPDATE symposium_artifact_reader_admissions SET receipt_json=? WHERE reader_admission_id=? AND receipt_json IS NULL',
      ).run(JSON.stringify(receipt), binding.readerAdmissionId);
      return this.getSymposiumSealedReaderAdmission(binding.sessionId, binding.readerAdmissionId)!;
    }).immediate();
  }

  getSymposiumSealedReaderAdmission(sessionId: string, readerAdmissionId: string) {
    const row = this.db!.prepare(
      'SELECT binding_json,receipt_json FROM symposium_artifact_reader_admissions WHERE session_id=? AND reader_admission_id=?',
    ).get(sessionId, readerAdmissionId) as
      { binding_json: string; receipt_json: string | null } | undefined;
    if (!row) return null;
    const binding = ArtifactReaderAdmissionBindingV1Schema.parse(JSON.parse(row.binding_json));
    return {
      binding,
      reference: artifactReaderReference(binding),
      receipt: row.receipt_json
        ? ArtifactReaderLeaseReceiptV1Schema.parse(JSON.parse(row.receipt_json))
        : null,
    };
  }
  assertSymposiumSealedReaderAdmissionCurrent(
    sessionId: string,
    value: ArtifactReaderReferenceV1,
  ): ArtifactReaderAdmissionBindingV1 {
    const reference = ArtifactReaderReferenceV1Schema.parse(value);
    const admission = this.getSymposiumSealedReaderAdmission(
      sessionId,
      reference.readerAdmissionId,
    );
    if (
      !admission?.receipt ||
      artifactAdmissionDigest(admission.reference) !== artifactAdmissionDigest(reference)
    )
      throw new Error('Confirmed reader binding required');
    const binding = admission.binding,
      config = this.getActiveSymposiumConfig(sessionId),
      member = this.getLatestSymposiumMembership(sessionId, binding.seatId);
    if (
      config.revision !== binding.resultingConfigRevision ||
      member?.generation !== binding.readerMembershipGeneration ||
      member.state !== 'active' ||
      member.reconciliation !== 'confirmed' ||
      member.action !== 'sealed_reader'
    )
      throw new Error('Reader current binding changed');
    return binding;
  }

  /** Session-wide denial includes readers until a later reviewed sealed-reader adapter exists. */
  assertSymposiumArtifactWorkAllowed(
    sessionId: string,
    artifact?: ArtifactAdmissionReferenceV1 | ArtifactReaderReferenceV1 | null,
  ): void {
    if (
      this.db!.prepare(
        'SELECT 1 FROM symposium_creation_recoveries WHERE session_id=? AND result_json IS NULL',
      ).get(sessionId)
    )
      throw new Error('Symposium creation cleanup is pending; new seat work is fenced');
    if (artifact) {
      if (ArtifactReaderReferenceV1Schema.safeParse(artifact).success) {
        this.assertSymposiumSealedReaderAdmissionCurrent(
          sessionId,
          artifact as ArtifactReaderReferenceV1,
        );
        return;
      }
      this.assertSymposiumArtifactAdmissionCurrent(
        sessionId,
        artifact as ArtifactAdmissionReferenceV1,
      );
      if (this.getSymposiumArtifactSealIntent(sessionId, artifact.artifactGenerationId))
        throw new Error('Symposium artifact seal is pending; new seat work is fenced');
      return;
    }
    if (
      this.db!.prepare('SELECT 1 FROM symposium_artifact_seal_intents WHERE session_id=?').get(
        sessionId,
      )
    )
      throw new Error('Symposium artifact seal is pending; new seat work is fenced');
  }

  claimSymposiumSeatLifecycle(sessionId: string, seatId: string, token: string): boolean {
    return this.db!.transaction(() => {
      const result = this.db!.prepare(
        `INSERT OR IGNORE INTO symposium_seat_lifecycle_fences(session_id,seat_id,token) VALUES(?,?,?)`,
      ).run(sessionId, seatId, token);
      if (result.changes !== 1) return false;
      const owner = localSymposiumLifecycleOwner();
      // An unsupported host can retain a fence; it cannot manufacture recovery proof.
      this.db!.prepare(
        'DELETE FROM symposium_seat_lifecycle_owners WHERE session_id=? AND seat_id=?',
      ).run(sessionId, seatId);
      if (owner)
        this.db!.prepare('INSERT INTO symposium_seat_lifecycle_owners VALUES (?,?,?,?)').run(
          sessionId,
          seatId,
          token,
          JSON.stringify(owner),
        );
      return true;
    }).immediate();
  }

  getSymposiumSeatLifecycleFence(
    sessionId: string,
    seatId: string,
  ): { token: string; owner: SymposiumLifecycleOwner | null } | null {
    const row = this.db!.prepare(
      `SELECT f.token,o.owner_json FROM symposium_seat_lifecycle_fences f
      LEFT JOIN symposium_seat_lifecycle_owners o ON o.session_id=f.session_id AND o.seat_id=f.seat_id AND o.token=f.token
      WHERE f.session_id=? AND f.seat_id=?`,
    ).get(sessionId, seatId) as { token: string; owner_json: string | null } | undefined;
    if (!row) return null;
    let owner: SymposiumLifecycleOwner | null = null;
    try {
      if (row.owner_json) owner = JSON.parse(row.owner_json) as SymposiumLifecycleOwner;
    } catch {
      /* Legacy or corrupt proof never permits takeover. */
    }
    return { token: row.token, owner };
  }

  /** Cleanup-only transfer under the original enduring seal deny fence. Never
   * clear an orphan for admission, infer death from age, or adopt legacy tokens. */
  reclaimSymposiumSeatLifecycleForSeal(input: {
    record: SymposiumSeatSandboxRecord;
    sealFenceId: string;
    expectedToken: string;
    token: string;
  }): boolean {
    return this.db!.transaction(() => {
      const { record, sealFenceId, expectedToken, token } = input;
      const seal = this.getSymposiumArtifactSealByFence(sealFenceId);
      const current = this.getSymposiumSeatSandbox(
        record.sessionId,
        record.seatId,
        record.generation,
      );
      const fence = this.getSymposiumSeatLifecycleFence(record.sessionId, record.seatId);
      const owner = localSymposiumLifecycleOwner();
      if (
        !seal ||
        seal.status !== 'pending_unsealed' ||
        seal.selection.sessionId !== record.sessionId ||
        seal.selection.custody.workspaceId !== record.workspace ||
        !current ||
        !record.creationCompleted ||
        !record.physicalId ||
        !record.sandboxName ||
        !['ready', 'stopped'].includes(current.state) ||
        JSON.stringify({ ...record, state: current.state }) !== JSON.stringify(current) ||
        this.getUnsettledSymposiumSeatExecutions(record.sessionId, record.seatId).length ||
        !fence?.owner ||
        fence.token !== expectedToken ||
        !owner ||
        !token ||
        token === expectedToken ||
        !originalSymposiumLifecycleOwnerGone(fence.owner)
      )
        return false;
      const changed = this.db!.prepare(
        `UPDATE symposium_seat_lifecycle_fences SET token=?
        WHERE session_id=? AND seat_id=? AND token=?`,
      ).run(token, record.sessionId, record.seatId, expectedToken);
      if (changed.changes !== 1 || !originalSymposiumLifecycleOwnerGone(fence.owner))
        throw new Error('Original lifecycle owner proof changed');
      this.db!.prepare(
        `INSERT INTO symposium_seat_lifecycle_recoveries VALUES (?,?,?,?,?,?,?)`,
      ).run(
        record.sessionId,
        record.seatId,
        expectedToken,
        token,
        sealFenceId,
        JSON.stringify(fence.owner),
        JSON.stringify(owner),
      );
      this.db!.prepare(
        `UPDATE symposium_seat_lifecycle_owners SET token=?,owner_json=?
        WHERE session_id=? AND seat_id=? AND token=?`,
      ).run(token, JSON.stringify(owner), record.sessionId, record.seatId, expectedToken);
      return true;
    }).immediate();
  }

  releaseSymposiumSeatLifecycle(sessionId: string, seatId: string, token: string): void {
    this.db!.transaction(() => {
      const result = this.db!.prepare(
        `DELETE FROM symposium_seat_lifecycle_fences WHERE session_id=? AND seat_id=? AND token=?`,
      ).run(sessionId, seatId, token);
      if (result.changes !== 1) throw new Error('Symposium seat lifecycle fence changed');
      this.db!.prepare(
        `DELETE FROM symposium_seat_lifecycle_owners WHERE session_id=? AND seat_id=? AND token=?`,
      ).run(sessionId, seatId, token);
    }).immediate();
  }

  reserveSymposiumSeatSandbox(
    input: Omit<
      SymposiumSeatSandboxRecord,
      'sandboxName' | 'physicalId' | 'creationStarted' | 'creationCompleted' | 'state'
    >,
  ): SymposiumSeatSandboxRecord {
    return this.db!.transaction(() => {
      this.assertSymposiumArtifactWorkAllowed(
        input.sessionId,
        this.getSymposiumArtifactReference(input.sessionId, input.seatId, input.generation),
      );
      const existing = this.getSymposiumSeatSandbox(
        input.sessionId,
        input.seatId,
        input.generation,
      );
      if (existing) {
        if (
          existing.state === 'stopped' ||
          (existing.creationStarted && !existing.creationCompleted) ||
          existing.runtimeId !== input.runtimeId ||
          existing.workspace !== input.workspace ||
          existing.providerName !== input.providerName ||
          existing.providerId !== input.providerId ||
          existing.providerType !== input.providerType ||
          existing.model !== input.model
        )
          throw new Error('Symposium seat sandbox reservation changed');
        return existing;
      }
      if (this.listUnstoppedSymposiumSeatSandboxes(input.sessionId, input.seatId).length)
        throw new Error('Previous Symposium seat sandbox requires confirmed stop');
      const membership = this.getLatestSymposiumMembership(input.sessionId, input.seatId);
      if (membership?.generation !== input.generation || membership.state !== 'active')
        throw new Error('Symposium seat sandbox generation is not active');
      this.db!.prepare(
        `INSERT INTO symposium_seat_sandboxes
        (session_id,seat_id,generation,runtime_id,workspace,provider_name,provider_id,
         provider_type,model,state) VALUES(?,?,?,?,?,?,?,?,?,'reserved')`,
      ).run(
        input.sessionId,
        input.seatId,
        input.generation,
        input.runtimeId,
        input.workspace,
        input.providerName,
        input.providerId,
        input.providerType,
        input.model,
      );
      const artifact = this.getSymposiumArtifactReference(
        input.sessionId,
        input.seatId,
        input.generation,
      );
      this.db!.prepare(
        'UPDATE symposium_seat_sandboxes SET artifact_json=? WHERE session_id=? AND seat_id=? AND generation=?',
      ).run(
        artifact ? JSON.stringify(artifact) : null,
        input.sessionId,
        input.seatId,
        input.generation,
      );
      return this.getSymposiumSeatSandbox(input.sessionId, input.seatId, input.generation)!;
    }).immediate();
  }

  getSymposiumSeatSandbox(
    sessionId: string,
    seatId: string,
    generation: number,
  ): SymposiumSeatSandboxRecord | undefined {
    const row = this.db!.prepare(
      `SELECT * FROM symposium_seat_sandboxes
      WHERE session_id=? AND seat_id=? AND generation=?`,
    ).get(sessionId, seatId, generation) as Record<string, unknown> | undefined;
    return row ? this.rowToSymposiumSeatSandbox(row) : undefined;
  }

  /** Retained physical custody, including stopped/archived parents; no provider credentials. */
  listRetainedSymposiumSandboxOwners(physicalId: string, sandboxName: string, workspace: string) {
    return this.db!.prepare(
      `SELECT session_id AS conversationId, provider_name AS accountId
       FROM symposium_seat_sandboxes
       WHERE physical_id=? AND sandbox_name=? AND workspace=?
       ORDER BY session_id,seat_id,generation`,
    ).all(physicalId, sandboxName, workspace) as Array<{
      conversationId: string;
      accountId: string;
    }>;
  }

  listSymposiumSessionSandboxes(sessionId: string): SymposiumSeatSandboxRecord[] {
    const rows = this.db!.prepare(
      'SELECT * FROM symposium_seat_sandboxes WHERE session_id=? ORDER BY seat_id,generation',
    ).all(sessionId) as Record<string, unknown>[];
    return rows.map((row) => this.rowToSymposiumSeatSandbox(row));
  }

  listUnstoppedSymposiumSeatSandboxes(
    sessionId: string,
    seatId: string,
  ): SymposiumSeatSandboxRecord[] {
    const rows = this.db!.prepare(
      `SELECT * FROM symposium_seat_sandboxes
      WHERE session_id=? AND seat_id=? AND state<>'stopped' ORDER BY generation`,
    ).all(sessionId, seatId) as Record<string, unknown>[];
    return rows.map((row) => this.rowToSymposiumSeatSandbox(row));
  }

  private rowToSymposiumSeatSandbox(row: Record<string, unknown>): SymposiumSeatSandboxRecord {
    return {
      ...(row.artifact_json
        ? {
            artifact: z
              .union([ArtifactAdmissionReferenceV1Schema, ArtifactReaderReferenceV1Schema])
              .parse(JSON.parse(row.artifact_json as string)),
          }
        : {}),
      sessionId: row.session_id as string,
      seatId: row.seat_id as string,
      generation: row.generation as number,
      runtimeId: row.runtime_id as string,
      workspace: row.workspace as string,
      providerName: row.provider_name as string,
      providerId: row.provider_id as string,
      providerType: row.provider_type as string,
      model: row.model as string,
      sandboxName: row.sandbox_name as string | null,
      physicalId: row.physical_id as string | null,
      creationStarted: Boolean(row.creation_started),
      creationCompleted: Boolean(row.creation_completed),
      creationPhase: (row.creation_phase as SymposiumSeatSandboxRecord['creationPhase']) ?? null,
      creationFailureCode: (row.creation_failure_code as string | null) ?? null,
      state: row.state as SymposiumSeatSandboxRecord['state'],
    };
  }

  /** Persist the point after which a timed-out gateway create may still finish. */
  markSymposiumSeatSandboxCreationStarted(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
  }): void {
    this.db!.transaction(() => {
      this.assertSymposiumArtifactWorkAllowed(
        input.sessionId,
        this.getSymposiumArtifactReference(input.sessionId, input.seatId, input.generation),
      );
      const result = this.db!.prepare(
        `UPDATE symposium_seat_sandboxes SET creation_started=1
       WHERE session_id=? AND seat_id=? AND generation=? AND runtime_id=?
       AND state='reserved' AND creation_started=0`,
      ).run(input.sessionId, input.seatId, input.generation, input.runtimeId);
      if (result.changes !== 1) throw new Error('Symposium seat creation requires reconciliation');
    }).immediate();
  }

  /** Only the retained live owner, before invoking external dispatch, may undo local intent. */
  rollbackUndispatchedSymposiumSeatCreation(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
    fenceToken: string;
  }): void {
    const result = this.db!.prepare(
      `UPDATE symposium_seat_sandboxes SET creation_started=0
      WHERE session_id=? AND seat_id=? AND generation=? AND runtime_id=?
      AND state='reserved' AND physical_id IS NULL AND creation_completed=0
      AND EXISTS(SELECT 1 FROM symposium_seat_lifecycle_fences
        WHERE session_id=? AND seat_id=? AND token=?)`,
    ).run(
      input.sessionId,
      input.seatId,
      input.generation,
      input.runtimeId,
      input.sessionId,
      input.seatId,
      input.fenceToken,
    );
    if (result.changes !== 1) throw new Error('Undispatched seat intent requires recovery');
  }

  /** Only a completed create response can discharge uncertainty about late creation. */
  markSymposiumSeatSandboxCreationCompleted(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
    physicalId: string;
  }): void {
    const result = this.db!.prepare(
      `UPDATE symposium_seat_sandboxes SET creation_completed=1
       WHERE session_id=? AND seat_id=? AND generation=? AND runtime_id=?
       AND physical_id=? AND state='ready' AND creation_started=1 AND creation_completed=0`,
    ).run(input.sessionId, input.seatId, input.generation, input.runtimeId, input.physicalId);
    if (result.changes !== 1) throw new Error('Symposium seat creation completion changed');
  }

  /** Private original settlement evidence only. Never reconstructs cleanup capability. */
  getSymposiumSeatTerminalCreateReceipt(
    sessionId: string,
    seatId: string,
    generation: number,
  ): SymposiumSeatTerminalCreateReceiptV1 | null {
    const row = this.db!.prepare(
      'SELECT * FROM symposium_seat_sandboxes WHERE session_id=? AND seat_id=? AND generation=?',
    ).get(sessionId, seatId, generation) as Record<string, unknown> | undefined;
    if (!row?.terminal_create_receipt_json) return null;
    const receipt = SymposiumSeatTerminalCreateReceiptV1Schema.parse(
      JSON.parse(row.terminal_create_receipt_json as string),
    );
    const record = this.rowToSymposiumSeatSandbox(row);
    if (
      receipt.sessionId !== sessionId ||
      receipt.seatId !== seatId ||
      receipt.generation !== generation ||
      receipt.runtimeId !== record.runtimeId ||
      receipt.sandboxName !== record.sandboxName ||
      receipt.physicalId !== record.physicalId ||
      receipt.workspace !== record.workspace ||
      receipt.providerName !== record.providerName ||
      receipt.providerId !== record.providerId ||
      receipt.providerType !== record.providerType ||
      receipt.model !== record.model ||
      JSON.stringify(receipt.artifact) !== JSON.stringify(record.artifact ?? null) ||
      !record.creationCompleted
    )
      throw new Error('Terminal settlement receipt binding changed');
    return receipt;
  }

  /** Exact successful terminal response and its original non-capability lease identity,
   * atomically retained before configuration passes. Legacy rows are never backfilled. */
  recordSymposiumSeatSandboxTerminalCreate(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
    sandboxName: string;
    physicalId: string;
    settlementReceiptV1?: {
      physicalProof: 'unavailable';
      leaseTokenSha256?: string;
      leaseRequestSha256?: string;
      leaseRevision?: string;
    };
  }): void {
    if (!input.sandboxName || !input.physicalId)
      throw new Error('Missing terminal create identity');
    const witness = input.settlementReceiptV1;
    if (
      witness &&
      (Object.keys(witness).some(
        (key) =>
          !['physicalProof', 'leaseTokenSha256', 'leaseRequestSha256', 'leaseRevision'].includes(
            key,
          ),
      ) ||
        witness.physicalProof !== 'unavailable')
    )
      throw new Error('Invalid terminal settlement witness');
    const leaseValues = witness && [
      witness.leaseTokenSha256,
      witness.leaseRequestSha256,
      witness.leaseRevision,
    ];
    const hasLease = leaseValues?.some((value) => value !== undefined);
    this.db!.transaction(() => {
      const record = this.getSymposiumSeatSandbox(input.sessionId, input.seatId, input.generation);
      if (
        !record ||
        record.runtimeId !== input.runtimeId ||
        record.state !== 'reserved' ||
        !record.creationStarted
      )
        throw new Error('Terminal seat creation identity changed');
      const receipt = SymposiumSeatTerminalCreateReceiptV1Schema.parse({
        version: 1,
        sessionId: input.sessionId,
        seatId: input.seatId,
        generation: input.generation,
        runtimeId: input.runtimeId,
        sandboxName: input.sandboxName,
        physicalId: input.physicalId,
        workspace: record.workspace,
        providerName: record.providerName,
        providerId: record.providerId,
        providerType: record.providerType,
        model: record.model,
        artifact: record.artifact ?? null,
        physicalProof: 'unavailable',
        custodyProof: 'unavailable',
        leaseProof: hasLease
          ? {
              tokenSha256: witness?.leaseTokenSha256,
              requestSha256: witness?.leaseRequestSha256,
              revision: witness?.leaseRevision,
            }
          : null,
      });
      const json = JSON.stringify(receipt);
      const previous = this.getSymposiumSeatTerminalCreateReceipt(
        input.sessionId,
        input.seatId,
        input.generation,
      );
      if (record.creationCompleted) {
        if (
          previous &&
          JSON.stringify(previous) === json &&
          record.sandboxName === input.sandboxName &&
          record.physicalId === input.physicalId
        )
          return;
        throw new Error('Terminal seat creation identity changed');
      }
      if (previous || record.physicalId || record.sandboxName)
        throw new Error('Terminal seat creation identity changed');
      const result = this.db!.prepare(
        `UPDATE symposium_seat_sandboxes SET sandbox_name=?,physical_id=?,creation_completed=1,terminal_create_receipt_json=?
         WHERE session_id=? AND seat_id=? AND generation=? AND runtime_id=?
         AND state='reserved' AND creation_started=1 AND creation_completed=0 AND physical_id IS NULL
         AND sandbox_name IS NULL AND terminal_create_receipt_json IS NULL`,
      ).run(
        input.sandboxName,
        input.physicalId,
        json,
        input.sessionId,
        input.seatId,
        input.generation,
        input.runtimeId,
      );
      if (result.changes !== 1) throw new Error('Terminal seat creation identity changed');
    }).immediate();
  }

  confirmSymposiumSeatSandbox(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
    sandboxName: string;
    physicalId: string;
  }): void {
    this.db!.transaction(() => {
      const record = this.getSymposiumSeatSandbox(input.sessionId, input.seatId, input.generation);
      if (
        !record ||
        record.runtimeId !== input.runtimeId ||
        record.state === 'stopped' ||
        (record.physicalId && record.physicalId !== input.physicalId) ||
        (record.sandboxName && record.sandboxName !== input.sandboxName)
      )
        throw new Error('Symposium seat sandbox physical identity changed');
      this.db!.prepare(
        `UPDATE symposium_seat_sandboxes SET sandbox_name=?,physical_id=?,state='ready'
        WHERE session_id=? AND seat_id=? AND generation=?`,
      ).run(input.sandboxName, input.physicalId, input.sessionId, input.seatId, input.generation);
    }).immediate();
  }

  confirmSymposiumSeatSandboxStopped(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
    physicalId: string;
  }): void {
    const record = this.getSymposiumSeatSandbox(input.sessionId, input.seatId, input.generation);
    if (
      !record ||
      record.runtimeId !== input.runtimeId ||
      record.physicalId !== input.physicalId ||
      (record.creationStarted && !record.creationCompleted)
    )
      throw new Error('Symposium seat sandbox stop identity changed');
    this.db!.prepare(
      `UPDATE symposium_seat_sandboxes SET state='stopped'
      WHERE session_id=? AND seat_id=? AND generation=? AND physical_id=?`,
    ).run(input.sessionId, input.seatId, input.generation, input.physicalId);
  }

  confirmAbsentSymposiumSeatSandboxStopped(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
  }): void {
    const record = this.getSymposiumSeatSandbox(input.sessionId, input.seatId, input.generation);
    if (
      !record ||
      record.runtimeId !== input.runtimeId ||
      record.state !== 'reserved' ||
      record.physicalId ||
      record.creationStarted
    )
      throw new Error('Symposium seat sandbox absence identity changed');
    this.db!.prepare(
      `UPDATE symposium_seat_sandboxes SET state='stopped'
      WHERE session_id=? AND seat_id=? AND generation=? AND state='reserved'`,
    ).run(input.sessionId, input.seatId, input.generation);
  }

  recordSymposiumSeatCreationDiagnostic(input: {
    sessionId: string;
    seatId: string;
    generation: number;
    runtimeId: string;
    phase: 'create' | 'upload' | 'provider' | 'mount';
    failed: boolean;
  }): void {
    if (!['create', 'upload', 'provider', 'mount'].includes(input.phase))
      throw new Error('Invalid creation phase');
    const code = input.failed ? `SEAT_${input.phase.toUpperCase()}_FAILED` : null;
    const result = this.db!.prepare(
      `UPDATE symposium_seat_sandboxes SET creation_phase=?,creation_failure_code=?
      WHERE session_id=? AND seat_id=? AND generation=? AND runtime_id=? AND state='reserved'`,
    ).run(input.phase, code, input.sessionId, input.seatId, input.generation, input.runtimeId);
    if (result.changes !== 1) throw new Error('Creation diagnostic identity changed');
  }

  getPendingSymposiumCreationRecovery(
    sessionId: string,
    seatId: string,
    generation: number,
  ): SymposiumCreationRecoveryRequest | null {
    const row = this.db!.prepare(
      `SELECT request_json FROM symposium_creation_recoveries
      WHERE session_id=? AND seat_id=? AND generation=? AND result_json IS NULL`,
    ).get(sessionId, seatId, generation) as { request_json: string } | undefined;
    return row ? (JSON.parse(row.request_json) as SymposiumCreationRecoveryRequest) : null;
  }

  getSymposiumCreationRecoveryAuthorization(
    input: Pick<SymposiumCreationRecoveryRequest, 'sessionId' | 'seatId' | 'expectedGeneration'>,
  ) {
    const row = this.db!.prepare(
      'SELECT request_json FROM symposium_creation_recoveries WHERE session_id=? AND seat_id=? AND generation=?',
    ).get(input.sessionId, input.seatId, input.expectedGeneration) as
      { request_json: string } | undefined;
    if (!row) return null;
    const request = JSON.parse(row.request_json) as SymposiumCreationRecoveryRequest;
    const auth = this.db!.prepare(
      'SELECT actor,revision,execution_token FROM symposium_creation_recovery_authorizations WHERE session_id=? AND seat_id=? AND generation=?',
    ).get(input.sessionId, input.seatId, input.expectedGeneration) as
      { actor: string; revision: number; execution_token: string | null } | undefined;
    return {
      actor: auth?.actor ?? request.actor,
      authorizationRevision: auth?.revision ?? 0,
      executing: !!auth?.execution_token,
      operationId: createHash('sha256').update(row.request_json).digest('hex'),
    };
  }

  /** Resolve only after authenticating the current executor; never rewrite the initiating request. */
  resolveSymposiumCreationRecovery(
    input: SymposiumCreationRecoveryRequest,
  ): SymposiumCreationRecoveryRequest {
    const row = this.db!.prepare(
      'SELECT request_json FROM symposium_creation_recoveries WHERE session_id=? AND seat_id=? AND generation=?',
    ).get(input.sessionId, input.seatId, input.expectedGeneration) as
      { request_json: string } | undefined;
    if (!row) return input;
    const original = JSON.parse(row.request_json) as SymposiumCreationRecoveryRequest;
    const auth = this.getSymposiumCreationRecoveryAuthorization(input)!;
    if (
      auth.actor !== input.actor ||
      original.expectedRevision !== input.expectedRevision ||
      original.idempotencyKey !== input.idempotencyKey
    )
      throw new Error('Creation recovery executor or operation changed');
    return original;
  }

  reauthorizeSymposiumCreationRecovery(input: SymposiumCreationRecoveryHandoff) {
    return this.db!.transaction(() => {
      const auth = this.getSymposiumCreationRecoveryAuthorization(input);
      if (!auth || auth.operationId !== input.operationId)
        throw new Error('Pending recovery identity changed');
      const prior = this.db!.prepare(
        'SELECT request_json,receipt_json FROM symposium_creation_recovery_handoffs WHERE session_id=? AND seat_id=? AND generation=? AND idempotency_key=?',
      ).get(input.sessionId, input.seatId, input.expectedGeneration, input.idempotencyKey) as
        { request_json: string; receipt_json: string } | undefined;
      if (prior) {
        if (prior.request_json !== JSON.stringify(input))
          throw new Error('Recovery authorization key reused');
        const receipt = JSON.parse(prior.receipt_json) as {
          operationId: string;
          authorizationRevision: number;
        };
        if (
          auth.actor !== input.actor ||
          auth.authorizationRevision !== receipt.authorizationRevision
        )
          throw new Error('Recovery authorization superseded');
        return receipt;
      }
      const pending = this.getPendingSymposiumCreationRecovery(
        input.sessionId,
        input.seatId,
        input.expectedGeneration,
      );
      const member = this.getLatestSymposiumMembership(input.sessionId, input.seatId);
      if (
        !pending ||
        pending.expectedRevision !== input.expectedRevision ||
        this.getActiveSymposiumConfig(input.sessionId).revision !== input.expectedRevision ||
        member?.generation !== input.expectedGeneration ||
        member.reconciliation !== 'recovery_required' ||
        auth.authorizationRevision !== input.expectedAuthorizationRevision
      )
        throw new Error('Pending recovery authorization is stale');
      if (auth.executing) throw new Error('Creation recovery execution is fenced');
      const revision = auth.authorizationRevision + 1;
      this.db!.prepare(
        `INSERT INTO symposium_creation_recovery_authorizations VALUES (?,?,?,?,?,NULL)
        ON CONFLICT(session_id,seat_id,generation) DO UPDATE SET actor=excluded.actor,revision=excluded.revision WHERE execution_token IS NULL`,
      ).run(input.sessionId, input.seatId, input.expectedGeneration, input.actor, revision);
      const receipt = { operationId: input.operationId, authorizationRevision: revision };
      this.db!.prepare('INSERT INTO symposium_creation_recovery_handoffs VALUES (?,?,?,?,?,?)').run(
        input.sessionId,
        input.seatId,
        input.expectedGeneration,
        input.idempotencyKey,
        JSON.stringify(input),
        JSON.stringify(receipt),
      );
      return receipt;
    }).immediate();
  }

  claimSymposiumCreationRecovery(
    input: SymposiumCreationRecoveryRequest,
  ): SymposiumCreationRecoveryClaim {
    return this.db!.transaction(() => {
      const request = this.resolveSymposiumCreationRecovery(input);
      this.beginSymposiumCreationRecovery(request);
      const auth = this.getSymposiumCreationRecoveryAuthorization(input)!;
      if (auth.executing) throw new Error('Creation recovery execution is fenced');
      const token = randomUUID();
      this.db!.prepare(
        `INSERT INTO symposium_creation_recovery_authorizations VALUES (?,?,?,?,?,?)
        ON CONFLICT(session_id,seat_id,generation) DO UPDATE SET execution_token=excluded.execution_token WHERE execution_token IS NULL`,
      ).run(
        input.sessionId,
        input.seatId,
        input.expectedGeneration,
        auth.actor,
        auth.authorizationRevision,
        token,
      );
      return {
        request,
        actor: auth.actor,
        authorizationRevision: auth.authorizationRevision,
        token,
      };
    }).immediate();
  }

  releaseSymposiumCreationRecovery(claim: SymposiumCreationRecoveryClaim): void {
    const input = claim.request;
    this.db!.prepare(
      'UPDATE symposium_creation_recovery_authorizations SET execution_token=NULL WHERE session_id=? AND seat_id=? AND generation=? AND actor=? AND revision=? AND execution_token=?',
    ).run(
      input.sessionId,
      input.seatId,
      input.expectedGeneration,
      claim.actor,
      claim.authorizationRevision,
      claim.token,
    );
  }

  getSymposiumCreationRecovery(
    input: SymposiumCreationRecoveryRequest,
  ): SymposiumMembershipRecord | null | undefined {
    const row = this.db!.prepare(
      'SELECT * FROM symposium_creation_recoveries WHERE session_id=? AND seat_id=? AND generation=?',
    ).get(input.sessionId, input.seatId, input.expectedGeneration) as
      { request_json: string; result_json: string | null } | undefined;
    if (!row) return undefined;
    if (row.request_json !== JSON.stringify(input))
      throw new Error('Creation recovery request changed');
    return row.result_json ? (JSON.parse(row.result_json) as SymposiumMembershipRecord) : null;
  }

  /** Called inside the caller's SQLite transaction. A seat-local fence must not
   * cancel other recipients or retire their claims/results. */
  private cancelSymposiumSeatRecipients(
    sessionId: string,
    seatId: string,
    reason: string,
    at: number,
  ): void {
    const affected = this.db!.prepare(
      `SELECT r.delivery_id FROM symposium_delivery_recipients r JOIN symposium_deliveries d USING(delivery_id)
       WHERE d.session_id=? AND r.seat_id=? AND r.status IN ('pending','executing','failed','recovery_required')
         AND d.status NOT IN ('delivered','dropped','cancelled')`,
    ).all(sessionId, seatId) as Array<{ delivery_id: string }>;
    for (const { delivery_id: deliveryId } of affected) {
      this.db!.prepare(
        `UPDATE symposium_delivery_recipients SET status='cancelled',error=?,updated_at=? WHERE delivery_id=? AND seat_id=? AND status IN ('pending','executing','failed','recovery_required')`,
      ).run(reason, at, deliveryId, seatId);
      this.db!.prepare(
        `UPDATE symposium_recipient_attempts SET status='recovery_required',error=?,completed_at=?,updated_at=? WHERE delivery_id=? AND seat_id=? AND status='executing'`,
      ).run(reason, at, at, deliveryId, seatId);
      this.db!.prepare(
        'DELETE FROM symposium_seat_execution_claims WHERE delivery_id=? AND seat_id=?',
      ).run(deliveryId, seatId);
      this.reconcileSymposiumDeliveryRecipients(deliveryId, at, reason);
    }
  }

  private reconcileSymposiumDeliveryRecipients(
    deliveryId: string,
    at: number,
    reason = 'recipient cancelled',
  ): void {
    const delivery = this.getSymposiumDelivery(deliveryId);
    if (!delivery || ['cancelled', 'dropped'].includes(delivery.status)) return;
    const statuses = delivery.recipients.map((recipient) => recipient.status);
    let status = delivery.status;
    if (statuses.every((value) => value === 'cancelled')) status = 'cancelled';
    else if (statuses.every((value) => value === 'delivered' || value === 'cancelled'))
      status = 'delivered';
    else if (statuses.includes('recovery_required')) status = 'recovery_required';
    else if (statuses.includes('failed')) status = 'failed';
    else if (statuses.includes('executing')) status = 'delivering';
    else if (statuses.includes('pending') && ['failed', 'recovery_required'].includes(status))
      status = delivery.deliveredContent === null ? 'awaiting_intervention' : 'ready';
    this.db!.prepare(
      `UPDATE symposium_deliveries SET status=?,updated_at=?,cancellation_reason=?,cancelled_at=? WHERE delivery_id=?`,
    ).run(
      status,
      at,
      status === 'cancelled' ? reason : null,
      status === 'cancelled' ? at : null,
      deliveryId,
    );
  }

  beginSymposiumCreationRecovery(input: SymposiumCreationRecoveryRequest): void {
    this.db!.transaction(() => {
      if (this.getSymposiumCreationRecovery(input) !== undefined) return;
      // The pending recovery reserves the membership operation key before any
      // physical cleanup. All competing membership writers use this same transaction.
      if (
        this.db!.prepare(
          'SELECT 1 FROM symposium_membership WHERE session_id=? AND idempotency_key=?',
        ).get(input.sessionId, input.idempotencyKey) ||
        this.db!.prepare(
          "SELECT 1 FROM symposium_creation_recoveries WHERE session_id=? AND json_extract(request_json,'$.idempotencyKey')=?",
        ).get(input.sessionId, input.idempotencyKey)
      )
        throw new Error('Symposium recovery idempotency key was reused');
      const config = this.getActiveSymposiumConfig(input.sessionId);
      const member = this.getLatestSymposiumMembership(input.sessionId, input.seatId);
      const physical = this.getSymposiumSeatSandbox(
        input.sessionId,
        input.seatId,
        input.expectedGeneration,
      );
      if (
        config.version !== 2 ||
        config.revision !== input.expectedRevision ||
        member?.generation !== input.expectedGeneration ||
        member.state !== 'active' ||
        physical?.state !== 'reserved' ||
        !physical.creationCompleted ||
        !physical.physicalId ||
        !physical.creationFailureCode
      )
        throw new Error('Exact failed creation recovery is unavailable');
      this.db!.prepare('INSERT INTO symposium_creation_recoveries VALUES (?,?,?,?,NULL)').run(
        input.sessionId,
        input.seatId,
        input.expectedGeneration,
        JSON.stringify(input),
      );
      this.db!.prepare(
        `UPDATE symposium_membership_reconciliation SET status='recovery_required' WHERE session_id=? AND seat_id=? AND generation=?`,
      ).run(input.sessionId, input.seatId, input.expectedGeneration);
      this.cancelSymposiumSeatRecipients(
        input.sessionId,
        input.seatId,
        'seat creation recovery',
        Date.now(),
      );
    }).immediate();
  }

  completeSymposiumCreationRecovery(
    input: SymposiumCreationRecoveryRequest,
    claim?: SymposiumCreationRecoveryClaim,
  ): SymposiumMembershipRecord {
    return this.db!.transaction(() => {
      const auth = this.getSymposiumCreationRecoveryAuthorization(input);
      const fence = this.db!.prepare(
        'SELECT execution_token FROM symposium_creation_recovery_authorizations WHERE session_id=? AND seat_id=? AND generation=?',
      ).get(input.sessionId, input.seatId, input.expectedGeneration) as
        { execution_token: string | null } | undefined;
      if (
        fence &&
        (!claim ||
          fence.execution_token !== claim.token ||
          !fence.execution_token ||
          auth?.actor !== claim.actor ||
          auth.authorizationRevision !== claim.authorizationRevision)
      )
        throw new Error('Creation recovery execution authorization changed');
      const existing = this.getSymposiumCreationRecovery(input);
      if (existing === undefined) throw new Error('Creation recovery fence unavailable');
      if (existing) return existing;
      const config = this.getActiveSymposiumConfig(input.sessionId);
      const member = this.getLatestSymposiumMembership(input.sessionId, input.seatId);
      const physical = this.getSymposiumSeatSandbox(
        input.sessionId,
        input.seatId,
        input.expectedGeneration,
      );
      if (
        config.revision !== input.expectedRevision ||
        member?.generation !== input.expectedGeneration ||
        member.reconciliation !== 'recovery_required' ||
        physical?.state !== 'stopped' ||
        this.getUnsettledSymposiumSeatExecutions(input.sessionId, input.seatId).length
      )
        throw new Error('Creation cleanup proof is incomplete or stale');
      const generation = input.expectedGeneration + 1;
      this.db!.prepare(
        `INSERT INTO symposium_membership(session_id,seat_id,generation,state,action,config_revision,binding_key,actor,reason,idempotency_key,occurred_at)
        VALUES (?,?,?,'suspended','suspend',?,?,?,?,?,?)`,
      ).run(
        input.sessionId,
        input.seatId,
        generation,
        config.revision,
        member.bindingKey,
        input.actor,
        'Explicit failed creation cleanup',
        input.idempotencyKey,
        Date.now(),
      );
      this.db!.prepare('INSERT INTO symposium_membership_reconciliation VALUES (?,?,?,?)').run(
        input.sessionId,
        input.seatId,
        generation,
        'confirmed',
      );
      const result = this.getLatestSymposiumMembership(input.sessionId, input.seatId)!;
      this.db!.prepare(
        'UPDATE symposium_creation_recoveries SET result_json=? WHERE session_id=? AND seat_id=? AND generation=?',
      ).run(JSON.stringify(result), input.sessionId, input.seatId, input.expectedGeneration);
      return result;
    }).immediate();
  }

  /** SQLite IMMEDIATE transaction makes generation and cap reservation one CAS. */
  transitionSymposiumMembership(input: {
    sessionId: string;
    seatId: string;
    action: SymposiumMembershipAction;
    expectedGeneration: number;
    configRevision: number;
    actor: string;
    reason: string;
    idempotencyKey: string;
    occurredAt: number;
    replacesSeatId?: string;
  }): SymposiumMembershipRecord {
    return this.transitionSymposiumMembershipOwned(input, false);
  }

  /** Sole retained custodian safety transition. This is not an operator action.
   * Existing creation-recovery fences and membership operation keys still apply. */
  suspendSymposiumForControllerLoss(
    sessionId: string,
    expectedRevision: number,
    controllerIdentity: string,
    occurredAt: number,
  ): SymposiumMembershipRecord[] {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(controllerIdentity))
      throw new Error('Invalid retained controller identity');
    return this.db!.transaction(() => {
      const config = this.getActiveSymposiumConfig(sessionId);
      if (config.version !== 2 || config.revision !== expectedRevision)
        throw new Error('Controller loss configuration revision changed');
      const records: SymposiumMembershipRecord[] = [];
      for (const seat of config.seats) {
        const previous = this.getLatestSymposiumMembership(sessionId, seat.id);
        if (previous?.state !== 'active') continue;
        records.push(
          this.transitionSymposiumMembershipOwned(
            {
              sessionId,
              seatId: seat.id,
              action: 'suspend',
              expectedGeneration: previous.generation,
              configRevision: expectedRevision,
              actor: `custodian:${controllerIdentity}`,
              reason: 'Authenticated app controller lost',
              idempotencyKey: `controller-loss:${controllerIdentity}:${seat.id}:${previous.generation}`,
              occurredAt,
            },
            true,
          ),
        );
      }
      return records;
    }).immediate();
  }

  private transitionSymposiumMembershipOwned(
    input: Parameters<EventStore['transitionSymposiumMembership']>[0],
    controllerLoss: boolean,
  ): SymposiumMembershipRecord {
    return this.db!.transaction(() => {
      const duplicate = this.db!.prepare(
        `SELECT m.*, r.status AS reconciliation FROM symposium_membership m
        JOIN symposium_membership_reconciliation r USING(session_id,seat_id,generation)
        WHERE m.session_id = ? AND m.idempotency_key = ?`,
      ).get(input.sessionId, input.idempotencyKey) as Record<string, unknown> | undefined;
      if (duplicate) {
        const prior = rowToSymposiumMembership(duplicate);
        if (
          prior.seatId !== input.seatId ||
          prior.generation !== input.expectedGeneration + 1 ||
          prior.action !== input.action ||
          prior.configRevision !== input.configRevision ||
          prior.actor !== input.actor ||
          prior.reason !== input.reason ||
          prior.replacesSeatId !== (input.replacesSeatId ?? null)
        ) {
          throw new Error('Symposium membership idempotency key was reused');
        }
        return prior;
      }
      if (
        this.db!.prepare(
          "SELECT 1 FROM symposium_creation_recoveries WHERE session_id=? AND result_json IS NULL AND json_extract(request_json,'$.idempotencyKey')=?",
        ).get(input.sessionId, input.idempotencyKey)
      )
        throw new Error('Symposium membership idempotency key is reserved by creation recovery');
      // Recovery owns this seat generation until exact cleanup and rotation commit.
      // Revocation is also a generation transition; allowing it here would strand
      // the durable recovery even when admission/dispatch are already fenced.
      const recovering = this.db!.prepare(
        'SELECT 1 FROM symposium_creation_recoveries WHERE session_id=? AND seat_id=? AND result_json IS NULL LIMIT 1',
      ).get(input.sessionId, input.seatId);
      if (recovering) throw new Error('Symposium seat creation cleanup is pending');
      const config = this.getActiveSymposiumConfig(input.sessionId);
      if (config.version !== 2) throw new Error('Membership transitions require Symposium v2');
      if (config.revision !== input.configRevision)
        throw new Error('Symposium membership configuration revision is stale');
      const seat = config.seats.find((candidate) => candidate.id === input.seatId);
      if (!seat) throw new Error('Unknown Symposium seat');
      const previous = this.getLatestSymposiumMembership(input.sessionId, input.seatId);
      if ((previous?.generation ?? 0) !== input.expectedGeneration)
        throw new Error('Symposium membership generation conflict');
      if (input.action === 'artifact_successor' || input.action === 'sealed_reader')
        throw new Error('Artifact successor requires internal confirmed admission');
      const activating =
        input.action === 'admit' || input.action === 'restore' || input.action === 'replace';
      if (activating) this.assertSymposiumArtifactWorkAllowed(input.sessionId);
      if ((input.action === 'replace') !== Boolean(input.replacesSeatId)) {
        throw new Error('Symposium replacement requires a predecessor seat');
      }
      if (input.action === 'replace') {
        if (input.replacesSeatId === input.seatId)
          throw new Error('Replacement requires a new seat identity');
        const replaced = this.getLatestSymposiumMembership(input.sessionId, input.replacesSeatId!);
        if (
          !replaced ||
          replaced.state !== 'removed' ||
          replaced.reconciliation !== 'confirmed' ||
          replaced.replacedBySeatId
        ) {
          throw new Error('Replacement predecessor must be reconciled and inactive');
        }
      }
      if (activating) {
        if (
          previous?.state === 'active' ||
          (input.action === 'admit' && previous) ||
          (input.action === 'restore') !== (previous?.state === 'suspended')
        ) {
          throw new Error('Symposium membership transition is invalid');
        }
        const unresolved = this.db!.prepare(
          `SELECT 1 FROM symposium_membership m
          JOIN symposium_membership_reconciliation r USING(session_id,seat_id,generation)
          WHERE m.session_id = ? AND r.status != 'confirmed'
            AND m.generation = (SELECT max(generation) FROM symposium_membership newer
              WHERE newer.session_id = m.session_id AND newer.seat_id = m.seat_id)
          LIMIT 1`,
        ).get(input.sessionId);
        if (unresolved)
          throw new Error('Symposium runtime reconciliation is required before admission');
        const active = this.db!.prepare(
          `SELECT count(*) AS n FROM symposium_membership m
          WHERE m.session_id = ? AND m.generation = (SELECT max(generation) FROM symposium_membership
          WHERE session_id = m.session_id AND seat_id = m.seat_id) AND m.state = 'active'`,
        ).get(input.sessionId) as { n: number };
        if (active.n >= config.activeSeatCap) throw new Error('Symposium active-seat cap exceeded');
      } else {
        if (
          previous?.state !== 'active' &&
          !(
            input.action === 'remove' &&
            previous?.state === 'suspended' &&
            previous.reconciliation === 'confirmed'
          )
        ) {
          throw new Error('Only active or reconciled suspended Symposium seats can be revoked');
        }
        if (seat.id === config.anchorSeatId && !controllerLoss)
          throw new Error('Symposium anchor seat cannot be revoked');
      }
      const state = activating ? 'active' : input.action === 'suspend' ? 'suspended' : 'removed';
      const generation = input.expectedGeneration + 1;
      const bindingKey = JSON.stringify([
        seat.accountBinding,
        seat.profileBinding,
        seat.reasoningEffort,
        seat.contextGrant,
        seat.authorityGrant,
        seat.isolationRequest,
      ]);
      this.db!.prepare(
        `INSERT INTO symposium_membership(session_id,seat_id,generation,state,action,
        config_revision,binding_key,actor,reason,idempotency_key,occurred_at,replaces_seat_id,replaced_by_seat_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        input.sessionId,
        input.seatId,
        generation,
        state,
        input.action,
        config.revision,
        bindingKey,
        input.actor,
        input.reason,
        input.idempotencyKey,
        input.occurredAt,
        input.replacesSeatId ?? null,
        null,
      );
      this.db!.prepare(`INSERT INTO symposium_membership_reconciliation VALUES(?,?,?,?)`).run(
        input.sessionId,
        input.seatId,
        generation,
        'pending',
      );
      if (!activating) {
        this.cancelSymposiumSeatRecipients(
          input.sessionId,
          input.seatId,
          'seat revoked',
          input.occurredAt,
        );
      }
      return this.getLatestSymposiumMembership(input.sessionId, input.seatId)!;
    }).immediate();
  }

  markSymposiumMembershipReconciled(
    sessionId: string,
    seatId: string,
    generation: number,
    status: Extract<SymposiumReconciliationStatus, 'confirmed' | 'recovery_required'>,
  ): SymposiumMembershipRecord {
    const result = this.db!.prepare(
      `UPDATE symposium_membership_reconciliation SET status = ?
      WHERE session_id = ? AND seat_id = ? AND generation = ? AND status != 'confirmed'`,
    ).run(status, sessionId, seatId, generation);
    if (result.changes !== 1) throw new Error('Symposium membership reconciliation conflict');
    const row = this.db!.prepare(
      `SELECT m.*, r.status AS reconciliation,
      (SELECT replacement.seat_id FROM symposium_membership replacement
       WHERE replacement.session_id = m.session_id AND replacement.replaces_seat_id = m.seat_id
       LIMIT 1) AS linked_replacement FROM symposium_membership m
      JOIN symposium_membership_reconciliation r USING(session_id,seat_id,generation)
      WHERE m.session_id = ? AND m.seat_id = ? AND m.generation = ?`,
    ).get(sessionId, seatId, generation) as Record<string, unknown>;
    return rowToSymposiumMembership(row);
  }

  getSymposiumRequiredProviders(
    sessionId: string,
    retainedProviders: readonly string[] = [],
  ): string[] {
    const config = this.getActiveSymposiumConfig(sessionId);
    const providers = new Set(retainedProviders);
    for (const seat of config.seats) {
      if (config.version === 2) {
        const membership = this.getLatestSymposiumMembership(sessionId, seat.id);
        const admission = this.getMostRecentSymposiumAdmission(sessionId, seat.id);
        if (
          membership?.state !== 'active' ||
          admission?.decision !== 'admitted' ||
          admission.membershipGeneration !== membership.generation ||
          admission.provider !== seat.accountBinding?.provider ||
          admission.accountId !== seat.accountBinding.accountId ||
          admission.model !== seat.accountBinding.model ||
          admission.accountProfileRevision !== seat.accountBinding.profileRevision
        )
          continue;
      }
      if (seat.accountBinding?.provider) providers.add(seat.accountBinding.provider);
    }
    return [...providers].sort();
  }

  getSymposiumLateResults(deliveryId: string): Array<{
    deliveryId: string;
    seatId: string;
    claimToken: string;
    providerThreadId: string;
    resultContent: string;
    costUsd: number | null;
    observedAt: number;
    provenance: SymposiumProvenance | null;
  }> {
    const rows = this.db!.prepare(
      `SELECT * FROM symposium_late_results WHERE delivery_id = ?
      ORDER BY observed_at, rowid`,
    ).all(deliveryId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      deliveryId: row.delivery_id as string,
      seatId: row.seat_id as string,
      claimToken: row.claim_token as string,
      providerThreadId: row.provider_thread_id as string,
      resultContent: row.result_content as string,
      costUsd: row.cost_known === 1 ? (row.cost_usd as number) : null,
      observedAt: row.observed_at as number,
      provenance: parseSymposiumProvenance(row.symposium_provenance as string | null) ?? null,
    }));
  }

  /** Historical attempts and late results keep spending visible across seat changes. */
  getSymposiumUsage(sessionId: string): {
    attempts: number;
    costUsd: number | null;
    knownCostUsd: number;
    unknownCostAttempts: number;
  } {
    // Retries retain one provider idempotency identity even though each host
    // dispatch has its own claim. Price that provider turn once, using evidence
    // from any of its attempts or their exact-claim late results.
    const usage = this.db!.prepare(
      `WITH attempts AS (
        SELECT a.* FROM symposium_recipient_attempts a
        JOIN symposium_deliveries d ON d.delivery_id = a.delivery_id
        WHERE d.session_id = ?
      ), evidence AS (
        SELECT delivery_id, seat_id, idempotency_key, cost_known, cost_usd FROM attempts
        UNION ALL
        SELECT a.delivery_id, a.seat_id, a.idempotency_key, l.cost_known, l.cost_usd
        FROM attempts a JOIN symposium_late_results l
          ON l.delivery_id = a.delivery_id AND l.seat_id = a.seat_id
          AND l.claim_token = a.claim_token
      ), prices AS (
        SELECT delivery_id, seat_id, idempotency_key,
          count(DISTINCT CASE WHEN cost_known = 1 THEN cost_usd END) AS price_count,
          max(CASE WHEN cost_known = 1 THEN cost_usd END) AS price
        FROM evidence GROUP BY delivery_id, seat_id, idempotency_key
      )
      SELECT (SELECT count(*) FROM attempts) AS attempts,
        coalesce(sum(CASE WHEN price_count = 1 THEN price ELSE 0 END), 0) AS cost,
        coalesce(sum(CASE WHEN price_count != 1 THEN (
          SELECT count(*) FROM attempts a WHERE a.delivery_id = prices.delivery_id
            AND a.seat_id = prices.seat_id AND a.idempotency_key = prices.idempotency_key
        ) ELSE 0 END), 0) AS unknown_cost FROM prices`,
    ).get(sessionId) as { attempts: number; cost: number; unknown_cost: number };
    return {
      attempts: usage.attempts,
      costUsd: usage.unknown_cost ? null : usage.cost,
      knownCostUsd: usage.cost,
      unknownCostAttempts: usage.unknown_cost,
    };
  }

  recordSymposiumAdmission(record: SymposiumAdmissionRecord): SymposiumAdmissionRecord {
    return this.db!.transaction(() => {
      if (record.decision === 'admitted')
        this.assertSymposiumArtifactWorkAllowed(
          record.sessionId,
          this.getSymposiumArtifactReference(
            record.sessionId,
            record.seatId,
            record.membershipGeneration ?? 0,
          ),
        );
      const prior = this.db!.prepare(
        'SELECT * FROM symposium_admissions WHERE session_id = ? AND idempotency_key = ?',
      ).get(record.sessionId, record.idempotencyKey) as Record<string, unknown> | undefined;
      if (prior) {
        const existing = rowToSymposiumAdmission(prior);
        if (
          existing.seatId !== record.seatId ||
          existing.decision !== record.decision ||
          existing.reason !== record.reason ||
          existing.configRevision !== record.configRevision ||
          existing.provider !== record.provider ||
          existing.accountId !== record.accountId ||
          existing.model !== record.model ||
          existing.accountProfileRevision !== record.accountProfileRevision ||
          existing.isolationDomainId !== record.isolationDomainId ||
          existing.isolationDomainRevision !== record.isolationDomainRevision ||
          existing.membershipGeneration !== record.membershipGeneration
        ) {
          throw new Error('Symposium admission idempotency key was reused with different input');
        }
        return existing;
      }
      const config = this.getActiveSymposiumConfig(record.sessionId);
      const seat = config.seats.find((candidate) => candidate.id === record.seatId);
      if (config.version === 2) {
        const membership = this.getLatestSymposiumMembership(record.sessionId, record.seatId);
        if (
          membership?.state !== 'active' ||
          membership.generation !== record.membershipGeneration
        ) {
          throw new Error('Symposium membership must be current before provider admission');
        }
      }
      if (
        config.revision !== record.configRevision ||
        !seat?.accountBinding ||
        !seat.isolationRequest ||
        seat.accountBinding.provider !== record.provider ||
        seat.accountBinding.accountId !== record.accountId ||
        seat.accountBinding.model !== record.model ||
        seat.accountBinding.profileRevision !== record.accountProfileRevision ||
        seat.isolationRequest.trustDomainId !== record.isolationDomainId ||
        seat.isolationRequest.revision !== record.isolationDomainRevision
      ) {
        throw new Error('Symposium admission does not match the active seat configuration');
      }
      this.db!.prepare(
        `INSERT INTO symposium_admissions (
          admission_id, session_id, seat_id, decision, reason, idempotency_key,
          config_revision, provider, account_id, model, account_profile_revision,
          isolation_domain_id, isolation_domain_revision, decided_at, membership_generation
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.admissionId,
        record.sessionId,
        record.seatId,
        record.decision,
        record.reason,
        record.idempotencyKey,
        record.configRevision,
        record.provider,
        record.accountId,
        record.model,
        record.accountProfileRevision,
        record.isolationDomainId,
        record.isolationDomainRevision,
        record.decidedAt,
        record.membershipGeneration ?? 0,
      );
      const artifact = this.getSymposiumArtifactReference(
        record.sessionId,
        record.seatId,
        record.membershipGeneration ?? 0,
      );
      this.db!.prepare('UPDATE symposium_admissions SET artifact_json=? WHERE admission_id=?').run(
        artifact ? JSON.stringify(artifact) : null,
        record.admissionId,
      );
      return { ...record, ...(artifact ? { artifact } : {}) };
    }).immediate();
  }

  getSymposiumAdmissions(sessionId: string): SymposiumAdmissionRecord[] {
    const rows = this.db!.prepare(
      `SELECT * FROM symposium_admissions
       WHERE session_id = ? ORDER BY decided_at, rowid`,
    ).all(sessionId) as Record<string, unknown>[];
    return rows.map(rowToSymposiumAdmission);
  }

  getSymposiumAdmissionByIdempotencyKey(
    sessionId: string,
    idempotencyKey: string,
  ): SymposiumAdmissionRecord | undefined {
    const row = this.db!.prepare(
      `SELECT * FROM symposium_admissions WHERE session_id = ? AND idempotency_key = ?`,
    ).get(sessionId, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? rowToSymposiumAdmission(row) : undefined;
  }

  getLatestSymposiumAdmission(
    sessionId: string,
    seatId: string,
    configRevision: number,
  ): SymposiumAdmissionRecord | undefined {
    const row = this.db!.prepare(
      `SELECT * FROM symposium_admissions
       WHERE session_id = ? AND seat_id = ? AND config_revision = ?
       ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
    ).get(sessionId, seatId, configRevision) as Record<string, unknown> | undefined;
    return row ? rowToSymposiumAdmission(row) : undefined;
  }

  private getMostRecentSymposiumAdmission(
    sessionId: string,
    seatId: string,
  ): SymposiumAdmissionRecord | undefined {
    const row = this.db!.prepare(
      `SELECT * FROM symposium_admissions
      WHERE session_id = ? AND seat_id = ? ORDER BY config_revision DESC, decided_at DESC, rowid DESC LIMIT 1`,
    ).get(sessionId, seatId) as Record<string, unknown> | undefined;
    return row ? rowToSymposiumAdmission(row) : undefined;
  }

  createSymposiumDelivery(
    record: SymposiumDeliveryRecord,
    applicationControl?: { workflowId: string; attemptId: string; policyReservationId: string },
  ): SymposiumDeliveryRecord {
    return this.db!.transaction(() => {
      const prior = this.db!.prepare(
        'SELECT delivery_id FROM symposium_deliveries WHERE session_id = ? AND idempotency_key = ?',
      ).get(record.sessionId, record.idempotencyKey) as { delivery_id: string } | undefined;
      if (prior) {
        const existing = this.getSymposiumDelivery(prior.delivery_id)!;
        if (
          existing.sourceSeatId !== record.sourceSeatId ||
          (existing.sourceMessageId ?? null) !== (record.sourceMessageId ?? null) ||
          existing.originalContent !== record.originalContent ||
          JSON.stringify(existing.recipientSeatIds) !== JSON.stringify(record.recipientSeatIds) ||
          existing.configRevision !== record.configRevision ||
          JSON.stringify(existing.sourceProvenance) !== JSON.stringify(record.sourceProvenance) ||
          existing.recipients.some((recipient, index) =>
            recipientSnapshotChanged(recipient, record.recipients[index]),
          )
        ) {
          throw new Error('Symposium delivery idempotency key was reused with different input');
        }
        if (applicationControl)
          this.registerSymposiumApplicationDeliveryControl({
            deliveryId: existing.deliveryId,
            ...applicationControl,
          });
        return existing;
      }
      const config = this.getActiveSymposiumConfig(record.sessionId);
      if (
        config.revision !== record.configRevision ||
        config.turnRules.mode !== 'directed' ||
        config.interceptMode !== 'manual' ||
        record.status !== 'awaiting_intervention' ||
        record.deliveredContent !== null ||
        record.intervention !== null ||
        record.recipientSeatIds.length === 0 ||
        record.recipientSeatIds.length !== record.recipients.length
      ) {
        throw new Error(
          'Symposium delivery does not match the active directed/manual configuration',
        );
      }
      const expectedRecipients = config.seats.filter((seat) =>
        record.recipientSeatIds.includes(seat.id),
      );
      if (
        expectedRecipients.length !== record.recipientSeatIds.length ||
        expectedRecipients.some((seat, index) => seat.id !== record.recipientSeatIds[index])
      ) {
        throw new Error(
          'Symposium delivery recipients are invalid or nondeterministically ordered',
        );
      }
      if (record.sourceSeatId === null) {
        if (record.sourceProvenance !== null) {
          throw new Error('Director-authored delivery cannot claim seat provenance');
        }
      } else {
        const source = config.seats.find((seat) => seat.id === record.sourceSeatId);
        if (
          !source ||
          (record.sourceMessageId == null &&
            (!record.sourceProvenance ||
              !matchesSeatProvenance(config, source, record.sourceProvenance))) ||
          (record.sourceMessageId == null &&
            config.version === 2 &&
            record.sourceProvenance &&
            this.getLatestSymposiumMembership(record.sessionId, source.id)?.generation !==
              record.sourceProvenance.membershipGeneration)
        ) {
          throw new Error('Symposium delivery source provenance does not match its seat');
        }
      }
      if (record.sourceMessageId !== undefined && record.sourceMessageId !== null) {
        const source = this.getSymposiumSourceMessage(record.sessionId, record.sourceMessageId, {
          seatId: record.sourceSeatId,
          membershipGeneration: record.sourceProvenance?.membershipGeneration ?? null,
        });
        if (
          !source ||
          source.seatId !== record.sourceSeatId ||
          !source.content.includes(record.originalContent) ||
          JSON.stringify(source.provenance) !== JSON.stringify(record.sourceProvenance)
        )
          throw new Error('Symposium delivery source message is not durable for its seat');
      }
      record.recipients.forEach((recipient, index) => {
        const seat = expectedRecipients[index];
        if (
          recipient.deliveryId !== record.deliveryId ||
          recipient.seatId !== seat.id ||
          recipient.status !== 'pending' ||
          recipient.idempotencyKey !== `delivery:${record.deliveryId}:seat:${seat.id}` ||
          recipient.configRevision !== config.revision ||
          recipient.accountProfileRevision !== seat.accountBinding?.profileRevision ||
          recipient.seatProfileRevision !== seat.profileBinding?.profileRevision ||
          recipient.contextGrantId !== seat.contextGrant?.grantId ||
          recipient.contextGrantRevision !== seat.contextGrant?.revision ||
          recipient.authorityGrantId !== seat.authorityGrant?.grantId ||
          recipient.authorityGrantRevision !== seat.authorityGrant?.revision ||
          recipient.isolationDomainId !== seat.isolationRequest?.trustDomainId ||
          recipient.isolationDomainRevision !== seat.isolationRequest?.revision ||
          (config.version === 2 &&
            (this.getLatestSymposiumMembership(record.sessionId, seat.id)?.state !== 'active' ||
              this.getLatestSymposiumMembership(record.sessionId, seat.id)?.generation !==
                recipient.membershipGeneration))
        ) {
          throw new Error('Symposium recipient ledger snapshot does not match its active seat');
        }
      });
      this.db!.prepare(
        `INSERT INTO symposium_deliveries (
          delivery_id, session_id, source_seat_id, source_message_id, recipient_seat_ids, original_content,
          delivered_content, status, intervention, intervention_reason, idempotency_key,
          config_revision, source_provenance, cancellation_reason, cancelled_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.deliveryId,
        record.sessionId,
        record.sourceSeatId,
        record.sourceMessageId ?? null,
        JSON.stringify(record.recipientSeatIds),
        record.originalContent,
        record.deliveredContent,
        record.status,
        record.intervention,
        record.interventionReason,
        record.idempotencyKey,
        record.configRevision,
        record.sourceProvenance ? JSON.stringify(record.sourceProvenance) : null,
        record.cancellationReason,
        record.cancelledAt,
        record.createdAt,
        record.updatedAt,
      );
      const insertRecipient = this.db!.prepare(
        `INSERT INTO symposium_delivery_recipients (
          delivery_id, seat_id, recipient_order, status, idempotency_key,
          config_revision, account_profile_revision, seat_profile_revision,
          context_grant_id, context_grant_revision, authority_grant_id,
          authority_grant_revision, isolation_domain_id, isolation_domain_revision,
          provider_thread_id, result_content, cost_usd, error, updated_at,
          membership_generation, cost_known
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      record.recipients.forEach((recipient, index) =>
        insertRecipient.run(
          record.deliveryId,
          recipient.seatId,
          index,
          recipient.status,
          recipient.idempotencyKey,
          recipient.configRevision,
          recipient.accountProfileRevision,
          recipient.seatProfileRevision,
          recipient.contextGrantId,
          recipient.contextGrantRevision,
          recipient.authorityGrantId,
          recipient.authorityGrantRevision,
          recipient.isolationDomainId,
          recipient.isolationDomainRevision,
          recipient.providerThreadId,
          recipient.resultContent,
          recipient.costUsd ?? 0,
          recipient.error,
          recipient.updatedAt,
          recipient.membershipGeneration ?? 0,
          recipient.costUsd === null ? 0 : 1,
        ),
      );
      if (applicationControl)
        this.db!.prepare(
          `INSERT INTO symposium_application_delivery_controls
           (delivery_id, workflow_id, attempt_id, policy_reservation_id, epoch, state, permit_hash)
           VALUES (?, ?, ?, ?, 0, 'held', NULL)`,
        ).run(
          record.deliveryId,
          applicationControl.workflowId,
          applicationControl.attemptId,
          applicationControl.policyReservationId,
        );
      for (const recipient of record.recipients) {
        const artifact = this.getSymposiumArtifactReference(
          record.sessionId,
          recipient.seatId,
          recipient.membershipGeneration ?? 0,
        );
        this.db!.prepare(
          'UPDATE symposium_delivery_recipients SET artifact_json=? WHERE delivery_id=? AND seat_id=?',
        ).run(artifact ? JSON.stringify(artifact) : null, record.deliveryId, recipient.seatId);
      }
      return this.getSymposiumDelivery(record.deliveryId)!;
    }).immediate();
  }

  getSymposiumDelivery(deliveryId: string): SymposiumDeliveryRecord | undefined {
    const row = this.db!.prepare('SELECT * FROM symposium_deliveries WHERE delivery_id = ?').get(
      deliveryId,
    ) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const recipients = this.db!.prepare(
      `SELECT * FROM symposium_delivery_recipients
       WHERE delivery_id = ? ORDER BY recipient_order`,
    ).all(deliveryId) as Record<string, unknown>[];
    return rowToSymposiumDelivery(row, recipients.map(rowToSymposiumRecipient));
  }

  getSymposiumDeliveryByIdempotencyKey(
    sessionId: string,
    idempotencyKey: string,
  ): SymposiumDeliveryRecord | undefined {
    const row = this.db!.prepare(
      `SELECT delivery_id FROM symposium_deliveries
       WHERE session_id = ? AND idempotency_key = ?`,
    ).get(sessionId, idempotencyKey) as { delivery_id: string } | undefined;
    return row ? this.getSymposiumDelivery(row.delivery_id) : undefined;
  }

  getSymposiumDeliveries(sessionId: string): SymposiumDeliveryRecord[] {
    const rows = this.db!.prepare(
      `SELECT delivery_id FROM symposium_deliveries
       WHERE session_id = ? ORDER BY created_at, delivery_id`,
    ).all(sessionId) as Array<{ delivery_id: string }>;
    return rows.map((row) => this.getSymposiumDelivery(row.delivery_id)!);
  }

  /** Bounded pending recipient rows; a queue entry is not evidence of provider receipt. */
  getQueuedSymposiumRecipients(
    sessionId: string,
    seatId?: string,
    limit = 100,
  ): Array<{ delivery: SymposiumDeliveryRecord; seatId: string }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Invalid Symposium queue limit');
    const rows = this.db!.prepare(
      `SELECT r.delivery_id, r.seat_id FROM symposium_delivery_recipients r
       JOIN symposium_deliveries d ON d.delivery_id = r.delivery_id
        WHERE d.session_id = ? AND d.status IN ('awaiting_intervention', 'ready', 'delivering')
          AND r.status = 'pending' AND (? IS NULL OR r.seat_id = ?)
       ORDER BY d.created_at, r.delivery_id, r.seat_id LIMIT ?`,
    ).all(sessionId, seatId ?? null, seatId ?? null, limit) as Array<{
      delivery_id: string;
      seat_id: string;
    }>;
    return rows.map((row) => ({
      delivery: this.getSymposiumDelivery(row.delivery_id)!,
      seatId: row.seat_id,
    }));
  }

  /** Hold an exact application delivery before it is exposed to operator intervention.
   * Registration fails closed if any intervention or recipient claim won the race. */
  registerSymposiumApplicationDeliveryControl(input: {
    deliveryId: string;
    workflowId: string;
    attemptId: string;
    policyReservationId: string;
  }): void {
    this.db!.transaction(() => {
      const existing = this.db!.prepare(
        `SELECT workflow_id, attempt_id, policy_reservation_id, state
         FROM symposium_application_delivery_controls WHERE delivery_id = ?`,
      ).get(input.deliveryId) as
        | { workflow_id: string; attempt_id: string; policy_reservation_id: string; state: string }
        | undefined;
      const delivery = this.getSymposiumDelivery(input.deliveryId);
      if (
        !delivery ||
        delivery.status !== 'awaiting_intervention' ||
        delivery.deliveredContent !== null ||
        delivery.intervention !== null ||
        this.getSymposiumRecipientAttempts(input.deliveryId).length !== 0
      )
        throw new Error('Exact staged application delivery required');
      if (existing) {
        if (
          existing.workflow_id !== input.workflowId ||
          existing.attempt_id !== input.attemptId ||
          existing.policy_reservation_id !== input.policyReservationId ||
          existing.state !== 'held'
        )
          throw new Error('Application delivery control identity changed');
        return;
      }
      this.db!.prepare(
        `INSERT INTO symposium_application_delivery_controls
         (delivery_id, workflow_id, attempt_id, policy_reservation_id, epoch, state, permit_hash)
         VALUES (?, ?, ?, ?, 0, 'held', NULL)`,
      ).run(input.deliveryId, input.workflowId, input.attemptId, input.policyReservationId);
    }).immediate();
  }

  pauseSymposiumApplicationDelivery(input: { deliveryId: string; expectedEpoch: number }): number {
    return this.db!.transaction(() => {
      const delivery = this.getSymposiumDelivery(input.deliveryId);
      if (
        !delivery ||
        !(
          (delivery.status === 'awaiting_intervention' &&
            delivery.deliveredContent === null &&
            delivery.intervention === null) ||
          (delivery.status === 'ready' &&
            delivery.intervention === 'approve' &&
            delivery.deliveredContent === delivery.originalContent) ||
          (['delivering', 'recovery_required'].includes(delivery.status) &&
            delivery.intervention === 'approve' &&
            delivery.deliveredContent === delivery.originalContent &&
            delivery.recipients.length === 1 &&
            delivery.recipients.every((recipient) => recipient.status === 'pending'))
        ) ||
        this.getSymposiumRecipientAttempts(input.deliveryId).length !== 0
      )
        throw new Error('Application delivery is not safely staged for pause');
      const control = this.getSymposiumApplicationDeliveryControl(input.deliveryId);
      if (control?.epoch === input.expectedEpoch + 1 && control.state === 'held')
        return control.epoch;
      if (delivery.status === 'delivering' || delivery.status === 'recovery_required') {
        const requeued = this.db!.prepare(
          `UPDATE symposium_deliveries SET status = 'ready'
           WHERE delivery_id = ? AND status = ?`,
        ).run(input.deliveryId, delivery.status);
        if (requeued.changes !== 1) throw new Error('Application delivery claim changed');
      }
      const updated = this.db!.prepare(
        `UPDATE symposium_application_delivery_controls
         SET epoch = epoch + 1, state = 'held', permit_hash = NULL
         WHERE delivery_id = ? AND epoch = ?`,
      ).run(input.deliveryId, input.expectedEpoch);
      if (updated.changes !== 1) throw new Error('Application delivery epoch changed');
      return input.expectedEpoch + 1;
    }).immediate();
  }

  getSymposiumApplicationDeliveryControl(deliveryId: string): {
    deliveryId: string;
    workflowId: string;
    attemptId: string;
    policyReservationId: string;
    epoch: number;
    state: 'held' | 'armed';
  } | null {
    const row = this.db!.prepare(
      `SELECT delivery_id, workflow_id, attempt_id, policy_reservation_id, epoch, state
       FROM symposium_application_delivery_controls WHERE delivery_id = ?`,
    ).get(deliveryId) as
      | {
          delivery_id: string;
          workflow_id: string;
          attempt_id: string;
          policy_reservation_id: string;
          epoch: number;
          state: 'held' | 'armed';
        }
      | undefined;
    return row
      ? {
          deliveryId: row.delivery_id,
          workflowId: row.workflow_id,
          attemptId: row.attempt_id,
          policyReservationId: row.policy_reservation_id,
          epoch: row.epoch,
          state: row.state,
        }
      : null;
  }

  armSymposiumApplicationDelivery(input: {
    deliveryId: string;
    expectedEpoch: number;
    permit: string;
  }): void {
    if (!input.permit) throw new Error('Application dispatch permit required');
    this.db!.transaction(() => {
      const delivery = this.getSymposiumDelivery(input.deliveryId);
      if (
        !delivery ||
        !(
          (delivery.status === 'awaiting_intervention' &&
            delivery.deliveredContent === null &&
            delivery.intervention === null) ||
          (delivery.status === 'ready' &&
            delivery.intervention === 'approve' &&
            delivery.deliveredContent === delivery.originalContent)
        ) ||
        this.getSymposiumRecipientAttempts(input.deliveryId).length !== 0
      )
        throw new Error('Application delivery is not safely staged for dispatch');
      const updated = this.db!.prepare(
        `UPDATE symposium_application_delivery_controls
         SET state = 'armed', permit_hash = ?
         WHERE delivery_id = ? AND epoch = ? AND state IN ('held', 'armed')`,
      ).run(
        createHash('sha256').update(input.permit).digest('hex'),
        input.deliveryId,
        input.expectedEpoch,
      );
      if (updated.changes !== 1) throw new Error('Application delivery epoch changed');
    }).immediate();
  }

  /** Preflight for host dispatch; mutable boundaries repeat this assertion in their transaction. */
  assertSymposiumApplicationDeliveryPermit(deliveryId: string, permit?: string): void {
    const control = this.db!.prepare(
      `SELECT state, permit_hash FROM symposium_application_delivery_controls WHERE delivery_id = ?`,
    ).get(deliveryId) as { state: string; permit_hash: string | null } | undefined;
    if (
      control &&
      (control.state !== 'armed' ||
        !permit ||
        createHash('sha256').update(permit).digest('hex') !== control.permit_hash)
    )
      throw new Error('Application delivery permit required');
  }

  recordSymposiumIntervention(input: {
    deliveryId: string;
    action: SymposiumIntervention;
    content: string | null;
    reason: string | null;
    idempotencyKey: string;
    createdAt: number;
    applicationPermit?: string;
  }): SymposiumDeliveryRecord {
    return this.db!.transaction(() => {
      this.assertSymposiumApplicationDeliveryPermit(input.deliveryId, input.applicationPermit);
      const duplicate = this.db!.prepare(
        `SELECT * FROM symposium_interventions
         WHERE delivery_id = ? AND idempotency_key = ?`,
      ).get(input.deliveryId, input.idempotencyKey) as Record<string, unknown> | undefined;
      if (duplicate) {
        const prior = rowToSymposiumIntervention(duplicate);
        if (
          prior.action !== input.action ||
          prior.content !== input.content ||
          prior.reason !== input.reason
        ) {
          throw new Error('Symposium intervention idempotency key was reused with different input');
        }
        return this.getSymposiumDelivery(input.deliveryId)!;
      }
      const delivery = this.getSymposiumDelivery(input.deliveryId);
      if (!delivery) throw new Error('Unknown Symposium delivery');
      let status = delivery.status;
      let deliveredContent = delivery.deliveredContent;
      if (input.action === 'retry') {
        if (status !== 'failed' && status !== 'recovery_required') {
          throw new Error('Only failed or recovery-required deliveries can be retried');
        }
        const config = this.getActiveSymposiumConfig(delivery.sessionId);
        if (
          config?.version === 2 &&
          this.db!.prepare(
            `SELECT 1 FROM symposium_recipient_attempts
          WHERE delivery_id = ? AND cleanup_confirmed = 0 LIMIT 1`,
          ).get(input.deliveryId)
        ) {
          throw new Error('Recipient execution or cleanup must settle before retry');
        }
        status = 'ready';
        this.db!.prepare(
          `UPDATE symposium_delivery_recipients
           SET status = 'pending', error = NULL, updated_at = ?
           WHERE delivery_id = ? AND status IN ('failed', 'recovery_required')`,
        ).run(input.createdAt, input.deliveryId);
      } else {
        if (status !== 'awaiting_intervention') {
          throw new Error('Delivery is not awaiting intervention');
        }
        if (input.action === 'drop') {
          status = 'dropped';
        } else {
          status = 'ready';
          deliveredContent = input.action === 'approve' ? delivery.originalContent : input.content;
          if (deliveredContent == null || deliveredContent.length === 0) {
            throw new Error(`${input.action} requires delivered content`);
          }
        }
      }
      this.db!.prepare(
        `INSERT INTO symposium_interventions
          (delivery_id, action, content, reason, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        input.deliveryId,
        input.action,
        input.content,
        input.reason,
        input.idempotencyKey,
        input.createdAt,
      );
      this.db!.prepare(
        `UPDATE symposium_deliveries SET status = ?, delivered_content = ?,
          intervention = ?, intervention_reason = ?, updated_at = ? WHERE delivery_id = ?`,
      ).run(
        status,
        deliveredContent,
        input.action,
        input.reason,
        input.createdAt,
        input.deliveryId,
      );
      return this.getSymposiumDelivery(input.deliveryId)!;
    }).immediate();
  }

  getSymposiumInterventions(deliveryId: string): SymposiumInterventionRecord[] {
    const rows = this.db!.prepare(
      `SELECT * FROM symposium_interventions
       WHERE delivery_id = ? ORDER BY intervention_id`,
    ).all(deliveryId) as Record<string, unknown>[];
    return rows.map(rowToSymposiumIntervention);
  }

  claimSymposiumDelivery(
    deliveryId: string,
    maxTurns?: number,
    applicationPermit?: string,
  ): boolean {
    return this.db!.transaction(() => {
      this.assertSymposiumApplicationDeliveryPermit(deliveryId, applicationPermit);
      const delivery = this.getSymposiumDelivery(deliveryId);
      if (!delivery) throw new Error('Unknown Symposium delivery');
      if (delivery.status !== 'ready') return false;
      for (const recipient of delivery.recipients)
        this.assertSymposiumArtifactWorkAllowed(delivery.sessionId, recipient.artifact);
      if (maxTurns !== undefined) {
        const reserved = this.db!.prepare(
          `SELECT
             (SELECT count(*) FROM symposium_recipient_attempts a
              JOIN symposium_deliveries attempted ON attempted.delivery_id = a.delivery_id
              WHERE attempted.session_id = ?) +
             (SELECT count(*) FROM symposium_delivery_recipients r
              JOIN symposium_deliveries active ON active.delivery_id = r.delivery_id
              WHERE active.session_id = ? AND active.status = 'delivering'
                AND r.status = 'pending') AS count`,
        ).get(delivery.sessionId, delivery.sessionId) as { count: number };
        const requested = delivery.recipients.filter(
          (recipient) => recipient.status === 'pending',
        ).length;
        if (reserved.count + requested > maxTurns) {
          throw new Error('Symposium turn limit would be exceeded');
        }
      }
      const result = this.db!.prepare(
        `UPDATE symposium_deliveries SET status = 'delivering',
          updated_at = unixepoch('now', 'subsec') * 1000
         WHERE delivery_id = ? AND status = 'ready'`,
      ).run(deliveryId);
      return result.changes === 1;
    }).immediate();
  }

  failSymposiumDeliveryBeforeDispatch(input: {
    deliveryId: string;
    error: string;
    updatedAt: number;
  }): SymposiumDeliveryRecord {
    return this.db!.transaction(() => {
      const failed = this.db!.prepare(
        `UPDATE symposium_deliveries SET status = 'failed', updated_at = ?
         WHERE delivery_id = ? AND status = 'ready'`,
      ).run(input.updatedAt, input.deliveryId);
      if (failed.changes === 1) {
        this.db!.prepare(
          `UPDATE symposium_delivery_recipients SET status = 'failed', error = ?, updated_at = ?
           WHERE delivery_id = ? AND status = 'pending'`,
        ).run(input.error, input.updatedAt, input.deliveryId);
      }
      const delivery = this.getSymposiumDelivery(input.deliveryId);
      if (!delivery) throw new Error('Unknown Symposium delivery');
      return delivery;
    }).immediate();
  }

  /** Host executor confirms its exact attempt can no longer issue native operations. */
  confirmSymposiumExecutionCleanup(claimToken: string): void {
    this.db!.prepare(
      `UPDATE symposium_recipient_attempts SET cleanup_confirmed = 1
      WHERE claim_token = ?`,
    ).run(claimToken);
  }

  /** Confirmation is scoped to a captured attempt, including pre-token legacy rows. */
  confirmSymposiumAttemptCleanup(attemptId: number, idempotencyKey: string): void {
    this.db!.prepare(
      `UPDATE symposium_recipient_attempts SET cleanup_confirmed = 1
      WHERE attempt_id = ? AND idempotency_key = ?`,
    ).run(attemptId, idempotencyKey);
  }

  getUnsettledSymposiumExecutions(deliveryId: string): Array<{
    seatId: string;
    attemptId: number;
    idempotencyKey: string;
    claimToken: string | null;
  }> {
    return (
      this.db!.prepare(
        `SELECT seat_id, attempt_id, idempotency_key, claim_token FROM symposium_recipient_attempts
      WHERE delivery_id = ? AND cleanup_confirmed = 0`,
      ).all(deliveryId) as Array<{
        seat_id: string;
        attempt_id: number;
        idempotency_key: string;
        claim_token: string | null;
      }>
    ).map((row) => ({
      seatId: row.seat_id,
      attemptId: row.attempt_id,
      idempotencyKey: row.idempotency_key,
      claimToken: row.claim_token,
    }));
  }

  getUnsettledSymposiumSeatExecutions(
    sessionId: string,
    seatId: string,
  ): Array<{ attemptId: number; idempotencyKey: string; claimToken: string | null }> {
    return (
      this.db!.prepare(
        `SELECT a.attempt_id, a.idempotency_key, a.claim_token FROM symposium_recipient_attempts a
      JOIN symposium_deliveries d ON d.delivery_id = a.delivery_id
      WHERE d.session_id = ? AND a.seat_id = ? AND a.cleanup_confirmed = 0`,
      ).all(sessionId, seatId) as Array<{
        attempt_id: number;
        idempotency_key: string;
        claim_token: string | null;
      }>
    ).map((row) => ({
      attemptId: row.attempt_id,
      idempotencyKey: row.idempotency_key,
      claimToken: row.claim_token,
    }));
  }

  /** An occupied seat/resource leaves approved work queued, never retries failed work. */
  requeueIdleSymposiumDelivery(deliveryId: string, updatedAt: number): void {
    this.db!.prepare(
      `UPDATE symposium_deliveries SET status = 'ready', updated_at = ?
      WHERE delivery_id = ? AND status = 'delivering'
        AND EXISTS (SELECT 1 FROM symposium_delivery_recipients WHERE delivery_id = ? AND status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM symposium_delivery_recipients WHERE delivery_id = ? AND status = 'executing')
    `,
    ).run(updatedAt, deliveryId, deliveryId, deliveryId);
  }

  claimSymposiumRecipientExecution(input: {
    sessionId: string;
    deliveryId: string;
    seatId: string;
    expectedConfigRevision: number;
    bindingKey: string;
    recipientIdempotencyKey: string;
    claimToken: string;
    claimedAt: number;
    provenance: SymposiumProvenance;
    applicationPermit?: string;
  }): { claimToken: string; thread: SymposiumSeatThreadRecord | undefined } | undefined {
    return this.db!.transaction(() => {
      this.assertSymposiumApplicationDeliveryPermit(input.deliveryId, input.applicationPermit);
      this.assertSymposiumArtifactWorkAllowed(
        input.sessionId,
        'version' in input.provenance && input.provenance.version === 3
          ? input.provenance.artifact
          : null,
      );
      const recipient = this.db!.prepare(
        `SELECT r.status AS recipient_status, r.idempotency_key, r.membership_generation, r.artifact_json,
          d.status AS delivery_status,
          d.session_id, d.delivered_content
         FROM symposium_delivery_recipients r
         JOIN symposium_deliveries d ON d.delivery_id = r.delivery_id
         WHERE r.delivery_id = ? AND r.seat_id = ?`,
      ).get(input.deliveryId, input.seatId) as
        | {
            recipient_status: string;
            artifact_json: string | null;
            idempotency_key: string;
            membership_generation: number;
            delivery_status: string;
            session_id: string;
            delivered_content: string | null;
          }
        | undefined;
      if (
        !recipient ||
        recipient.session_id !== input.sessionId ||
        artifactAdmissionDigest(
          recipient.artifact_json ? JSON.parse(recipient.artifact_json) : null,
        ) !==
          artifactAdmissionDigest(
            'version' in input.provenance && input.provenance.version === 3
              ? input.provenance.artifact
              : null,
          ) ||
        recipient.delivery_status !== 'delivering' ||
        recipient.recipient_status !== 'pending' ||
        recipient.delivered_content === null ||
        recipient.idempotency_key !== input.recipientIdempotencyKey
      ) {
        return undefined;
      }

      let boundaryError: string | undefined;
      try {
        const config = this.getActiveSymposiumConfig(input.sessionId);
        const provenance = SymposiumProvenanceSchema.parse(input.provenance);
        const seat = config.seats.find((candidate) => candidate.id === input.seatId);
        if (config.revision !== input.expectedConfigRevision) {
          boundaryError = 'Delivery configuration revision is stale';
        } else if (!seat || !matchesSeatProvenance(config, seat, provenance)) {
          boundaryError = 'Symposium claim provenance does not match the admitted seat';
        } else if (
          config.version === 2 &&
          (!('version' in provenance) ||
            (provenance.version !== 2 && provenance.version !== 3) ||
            provenance.membershipGeneration !== recipient.membership_generation)
        ) {
          boundaryError = 'Symposium claim provenance must pin the active membership';
        } else if (config.version === 2) {
          const membership = this.getLatestSymposiumMembership(input.sessionId, input.seatId);
          const currentBinding = seat
            ? JSON.stringify([
                seat.accountBinding,
                seat.profileBinding,
                seat.reasoningEffort,
                seat.contextGrant,
                seat.authorityGrant,
                seat.isolationRequest,
              ])
            : null;
          const admission = this.getLatestSymposiumAdmission(
            input.sessionId,
            input.seatId,
            config.revision,
          );
          if (
            membership?.state !== 'active' ||
            membership.reconciliation !== 'confirmed' ||
            membership.generation !== recipient.membership_generation ||
            membership.bindingKey !== currentBinding ||
            admission?.decision !== 'admitted' ||
            admission.membershipGeneration !== membership.generation
          ) {
            boundaryError = `Symposium membership generation for seat ${input.seatId} is stale`;
          }
        } else {
          const admission = this.getLatestSymposiumAdmission(
            input.sessionId,
            input.seatId,
            input.expectedConfigRevision,
          );
          if (admission?.decision !== 'admitted') {
            boundaryError = `Provider for Symposium seat ${input.seatId} is not admitted`;
          }
        }
      } catch (error) {
        boundaryError = error instanceof Error ? error.message : String(error);
      }
      if (boundaryError) {
        this.db!.prepare(
          `UPDATE symposium_delivery_recipients SET status = 'failed', error = ?, updated_at = ?
           WHERE delivery_id = ? AND seat_id = ? AND status = 'pending'`,
        ).run(boundaryError, input.claimedAt, input.deliveryId, input.seatId);
        this.db!.prepare(
          `UPDATE symposium_deliveries SET status = 'failed', updated_at = ?
           WHERE delivery_id = ? AND status = 'delivering'`,
        ).run(input.claimedAt, input.deliveryId);
        return undefined;
      }

      // Claims are acquired in this IMMEDIATE transaction, including across host instances.
      // Shared-boundary writers conflict even when they target different seat threads.
      const activeConfig = this.getActiveSymposiumConfig(input.sessionId);
      const candidate = activeConfig.seats.find((seat) => seat.id === input.seatId);
      const writes = (seat: typeof candidate) =>
        !seat?.authorityGrant ||
        seat.authorityGrant.filesystem === 'write' ||
        seat.authorityGrant.tools === 'write';
      if (activeConfig.version === 2 && writes(candidate)) {
        const claims = this.db!.prepare(
          `SELECT a.seat_id FROM symposium_recipient_attempts a
            JOIN symposium_deliveries d ON d.delivery_id = a.delivery_id
            WHERE d.session_id = ? AND a.cleanup_confirmed = 0`,
        ).all(input.sessionId) as Array<{ seat_id: string }>;
        const uncertainCleanup = this.db!.prepare(
          `SELECT 1 FROM symposium_membership m
          JOIN symposium_membership_reconciliation r USING(session_id,seat_id,generation)
          WHERE m.session_id = ? AND r.status != 'confirmed'
            AND m.generation = (SELECT MAX(latest.generation) FROM symposium_membership latest
              WHERE latest.session_id = m.session_id AND latest.seat_id = m.seat_id)
            AND m.state != 'active' LIMIT 1`,
        ).get(input.sessionId);
        if (
          uncertainCleanup ||
          claims.some((claim) =>
            writes(activeConfig.seats.find((seat) => seat.id === claim.seat_id)),
          )
        ) {
          return undefined;
        }
      }

      const inserted = this.db!.prepare(
        `INSERT OR IGNORE INTO symposium_seat_execution_claims (
          session_id, seat_id, binding_key, delivery_id,
          recipient_idempotency_key, claim_token, claimed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.sessionId,
        input.seatId,
        input.bindingKey,
        input.deliveryId,
        input.recipientIdempotencyKey,
        input.claimToken,
        input.claimedAt,
      );
      if (inserted.changes !== 1) {
        if (activeConfig.version !== 2)
          this.db!.prepare(
            `UPDATE symposium_deliveries SET status = 'ready', updated_at = ?
           WHERE delivery_id = ? AND status = 'delivering'
             AND NOT EXISTS (
               SELECT 1 FROM symposium_delivery_recipients
               WHERE delivery_id = ? AND status = 'executing'
             )`,
          ).run(input.claimedAt, input.deliveryId, input.deliveryId);
        return undefined;
      }

      const thread = this.restoreAcceptedOutputContributorThread(
        input.sessionId,
        input.seatId,
        input.bindingKey,
      );
      const claimed = this.db!.prepare(
        `UPDATE symposium_delivery_recipients
         SET status = 'executing', provider_thread_id = ?, updated_at = ?
         WHERE delivery_id = ? AND seat_id = ? AND status = 'pending'
           AND idempotency_key = ?`,
      ).run(
        thread?.providerThreadId ?? null,
        input.claimedAt,
        input.deliveryId,
        input.seatId,
        input.recipientIdempotencyKey,
      );
      if (claimed.changes !== 1) {
        this.db!.prepare(`DELETE FROM symposium_seat_execution_claims WHERE claim_token = ?`).run(
          input.claimToken,
        );
        return undefined;
      }
      const dispatchSeq = this.append(input.sessionId, 'symposium_delivery_dispatched', {
        deliveryId: input.deliveryId,
        seatId: input.seatId,
        claimToken: input.claimToken,
      });
      this.db!.prepare(
        `INSERT INTO symposium_recipient_attempts (
          delivery_id, seat_id, attempt_number, idempotency_key, claim_token,
          symposium_provenance, status, provider_thread_id, dispatched_content, dispatch_seq, started_at, updated_at
        )
        SELECT ?, ?, COALESCE(MAX(attempt_number), 0) + 1, ?, ?, ?, 'executing', ?, ?, ?, ?, ?
        FROM symposium_recipient_attempts WHERE delivery_id = ? AND seat_id = ?`,
      ).run(
        input.deliveryId,
        input.seatId,
        input.recipientIdempotencyKey,
        input.claimToken,
        JSON.stringify(input.provenance),
        thread?.providerThreadId ?? null,
        recipient.delivered_content,
        dispatchSeq,
        input.claimedAt,
        input.claimedAt,
        input.deliveryId,
        input.seatId,
      );
      return {
        claimToken: input.claimToken,
        thread,
      };
    }).immediate();
  }

  /** Host-only CAS after verified native lineage, before a provider turn can start. */
  migrateSymposiumSeatThread(claimToken: string, previous: string, next: string): void {
    if (!next || next === previous) throw new Error('Invalid Symposium thread migration');
    this.db!.transaction(() => {
      const claim = this.db!.prepare(
        `SELECT c.* FROM symposium_seat_execution_claims c
        JOIN symposium_recipient_attempts a ON a.claim_token=c.claim_token
        WHERE c.claim_token=? AND a.status='executing' AND a.accepted_at IS NULL`,
      ).get(claimToken) as
        | { session_id: string; seat_id: string; binding_key: string; delivery_id: string }
        | undefined;
      if (!claim) throw new Error('Symposium thread migration claim is no longer current');
      const changed = this.db!.prepare(
        `UPDATE symposium_seat_threads SET provider_thread_id=?,updated_at=?
        WHERE session_id=? AND seat_id=? AND binding_key=? AND provider_thread_id=?`,
      ).run(next, Date.now(), claim.session_id, claim.seat_id, claim.binding_key, previous);
      if (changed.changes !== 1) throw new Error('Symposium thread migration predecessor changed');
      const attempt = this.db!.prepare(
        `UPDATE symposium_recipient_attempts SET provider_thread_id=?
        WHERE claim_token=? AND status='executing' AND accepted_at IS NULL AND provider_thread_id=?`,
      ).run(next, claimToken, previous);
      if (attempt.changes !== 1) throw new Error('Symposium migration attempt predecessor changed');
      this.db!.prepare(
        `UPDATE symposium_delivery_recipients SET provider_thread_id=?
        WHERE delivery_id=? AND seat_id=? AND status='executing' AND provider_thread_id=?`,
      ).run(next, claim.delivery_id, claim.seat_id, previous);
      this.append(claim.session_id, 'symposium_thread_migrated', {
        seatId: claim.seat_id,
        deliveryId: claim.delivery_id,
        claimToken,
        previousThreadId: previous,
        providerThreadId: next,
      });
    })();
  }

  completeSymposiumRecipient(input: {
    sessionId: string;
    deliveryId: string;
    seatId: string;
    bindingKey: string;
    providerThreadId: string;
    configRevision: number;
    threadCreatedAt: number;
    resultContent: string;
    costUsd: number | null;
    updatedAt: number;
    claimToken: string;
  }): SymposiumDeliveryRecord {
    if (input.costUsd !== null && (!Number.isFinite(input.costUsd) || input.costUsd < 0)) {
      throw new Error('Symposium provider cost must be finite and nonnegative, or unknown');
    }
    return this.db!.transaction(() => {
      const delivery = this.db!.prepare(
        `SELECT session_id, config_revision FROM symposium_deliveries WHERE delivery_id = ?`,
      ).get(input.deliveryId) as { session_id: string; config_revision: number } | undefined;
      if (
        !delivery ||
        delivery.session_id !== input.sessionId ||
        delivery.config_revision !== input.configRevision
      ) {
        throw new Error('Symposium completion does not match its delivery configuration');
      }
      // The acceptance receipt pins the native thread before an executor can finish.
      // Validate even late completions so archived results cannot contradict that receipt.
      const accepted = this.db!.prepare(
        `SELECT provider_thread_id FROM symposium_recipient_attempts
         WHERE delivery_id = ? AND seat_id = ? AND claim_token = ? AND accepted_at IS NOT NULL`,
      ).get(input.deliveryId, input.seatId, input.claimToken) as
        { provider_thread_id: string } | undefined;
      if (accepted && accepted.provider_thread_id !== input.providerThreadId) {
        throw new Error('Symposium completion conflicts with provider acceptance receipt');
      }
      const claim = this.db!.prepare(
        `SELECT 1 FROM symposium_seat_execution_claims
         WHERE session_id = ? AND seat_id = ? AND binding_key = ?
           AND delivery_id = ? AND claim_token = ?`,
      ).get(input.sessionId, input.seatId, input.bindingKey, input.deliveryId, input.claimToken);
      if (!claim) {
        const originalAttempt = this.db!.prepare(
          `SELECT symposium_provenance FROM symposium_recipient_attempts
           WHERE delivery_id = ? AND seat_id = ? AND claim_token = ?`,
        ).get(input.deliveryId, input.seatId, input.claimToken) as
          { symposium_provenance: string | null } | undefined;
        const recipient = this.db!.prepare(
          `SELECT status FROM symposium_delivery_recipients
          WHERE delivery_id = ? AND seat_id = ?`,
        ).get(input.deliveryId, input.seatId) as { status: string } | undefined;
        if (
          originalAttempt &&
          (recipient?.status === 'cancelled' || recipient?.status === 'recovery_required')
        ) {
          this.db!.prepare(
            `INSERT OR IGNORE INTO symposium_late_results
            (delivery_id,seat_id,claim_token,provider_thread_id,result_content,cost_usd,cost_known,observed_at,symposium_provenance)
            VALUES(?,?,?,?,?,?,?,?,?)`,
          ).run(
            input.deliveryId,
            input.seatId,
            input.claimToken,
            input.providerThreadId,
            input.resultContent,
            input.costUsd ?? 0,
            input.costUsd === null ? 0 : 1,
            input.updatedAt,
            originalAttempt.symposium_provenance,
          );
        }
        return this.getSymposiumDelivery(input.deliveryId)!;
      }
      const result = this.db!.prepare(
        `UPDATE symposium_delivery_recipients SET status = 'delivered',
          provider_thread_id = ?, result_content = ?, cost_usd = ?, cost_known = ?, error = NULL, updated_at = ?
         WHERE delivery_id = ? AND seat_id = ? AND status = 'executing'`,
      ).run(
        input.providerThreadId,
        input.resultContent,
        input.costUsd ?? 0,
        input.costUsd === null ? 0 : 1,
        input.updatedAt,
        input.deliveryId,
        input.seatId,
      );
      if (result.changes === 1) {
        const attempt = this.db!.prepare(
          `UPDATE symposium_recipient_attempts SET status = 'delivered',
            provider_thread_id = ?, result_content = ?, cost_usd = ?, cost_known = ?, error = NULL,
            completed_at = ?, updated_at = ?
           WHERE delivery_id = ? AND seat_id = ? AND status = 'executing'`,
        ).run(
          input.providerThreadId,
          input.resultContent,
          input.costUsd ?? 0,
          input.costUsd === null ? 0 : 1,
          input.updatedAt,
          input.updatedAt,
          input.deliveryId,
          input.seatId,
        );
        if (attempt.changes !== 1) {
          throw new Error('Symposium recipient execution attempt is missing');
        }
        const existingThread = this.getSymposiumSeatThread(
          input.sessionId,
          input.seatId,
          input.bindingKey,
        );
        if (existingThread && existingThread.providerThreadId !== input.providerThreadId) {
          throw new Error('Symposium provider thread changed for an existing seat binding');
        }
        if (existingThread) {
          this.db!.prepare(
            `UPDATE symposium_seat_threads SET updated_at = ?
             WHERE session_id = ? AND seat_id = ? AND binding_key = ?`,
          ).run(input.updatedAt, input.sessionId, input.seatId, input.bindingKey);
        } else {
          this.db!.prepare(
            `INSERT INTO symposium_seat_threads (
              session_id, seat_id, binding_key, provider_thread_id,
              config_revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            input.sessionId,
            input.seatId,
            input.bindingKey,
            input.providerThreadId,
            input.configRevision,
            input.threadCreatedAt,
            input.updatedAt,
          );
        }
        this.db!.prepare(`DELETE FROM symposium_seat_execution_claims WHERE claim_token = ?`).run(
          input.claimToken,
        );
        this.reconcileSymposiumDeliveryRecipients(input.deliveryId, input.updatedAt);
      }
      return this.getSymposiumDelivery(input.deliveryId)!;
    }).immediate();
  }

  failSymposiumRecipient(input: {
    deliveryId: string;
    seatId: string;
    error: string;
    updatedAt: number;
    claimToken?: string;
  }): SymposiumDeliveryRecord {
    return this.db!.transaction(() => {
      if (input.claimToken) {
        const claim = this.db!.prepare(
          `SELECT 1 FROM symposium_seat_execution_claims
           WHERE delivery_id = ? AND seat_id = ? AND claim_token = ?`,
        ).get(input.deliveryId, input.seatId, input.claimToken);
        if (!claim) return this.getSymposiumDelivery(input.deliveryId)!;
      }
      const result = this.db!.prepare(
        `UPDATE symposium_delivery_recipients SET status = 'failed', error = ?, updated_at = ?
         WHERE delivery_id = ? AND seat_id = ? AND status = ?`,
      ).run(
        input.error,
        input.updatedAt,
        input.deliveryId,
        input.seatId,
        input.claimToken ? 'executing' : 'pending',
      );
      if (result.changes === 1) {
        if (input.claimToken) {
          this.db!.prepare(
            `UPDATE symposium_recipient_attempts SET status = 'failed', error = ?,
              completed_at = ?, updated_at = ?
             WHERE delivery_id = ? AND seat_id = ? AND status = 'executing'`,
          ).run(input.error, input.updatedAt, input.updatedAt, input.deliveryId, input.seatId);
          this.db!.prepare(`DELETE FROM symposium_seat_execution_claims WHERE claim_token = ?`).run(
            input.claimToken,
          );
        }
        this.db!.prepare(
          `UPDATE symposium_deliveries SET status = 'failed', updated_at = ?
           WHERE delivery_id = ? AND status = 'delivering'`,
        ).run(input.updatedAt, input.deliveryId);
      }
      return this.getSymposiumDelivery(input.deliveryId)!;
    }).immediate();
  }

  cancelSymposiumDelivery(input: {
    deliveryId: string;
    reason: string | null;
    idempotencyKey: string;
    cancelledAt: number;
    applicationControl?: { workflowId: string; attemptId: string; policyReservationId: string };
  }): SymposiumDeliveryRecord {
    return this.db!.transaction(() => {
      const control = this.db!.prepare(
        `SELECT workflow_id, attempt_id, policy_reservation_id
         FROM symposium_application_delivery_controls WHERE delivery_id = ?`,
      ).get(input.deliveryId) as
        { workflow_id: string; attempt_id: string; policy_reservation_id: string } | undefined;
      if (
        control &&
        (!input.applicationControl ||
          control.workflow_id !== input.applicationControl.workflowId ||
          control.attempt_id !== input.applicationControl.attemptId ||
          control.policy_reservation_id !== input.applicationControl.policyReservationId)
      )
        throw new Error('Application delivery cancellation authority required');
      const row = this.db!.prepare(
        `SELECT status, cancellation_reason, cancellation_idempotency_key
         FROM symposium_deliveries WHERE delivery_id = ?`,
      ).get(input.deliveryId) as
        | {
            status: string;
            cancellation_reason: string | null;
            cancellation_idempotency_key: string | null;
          }
        | undefined;
      if (!row) throw new Error('Unknown Symposium delivery');
      if (row.cancellation_idempotency_key) {
        if (row.cancellation_idempotency_key !== input.idempotencyKey) {
          throw new Error('Symposium delivery was already cancelled with another request');
        }
        if (row.cancellation_reason !== input.reason) {
          throw new Error(
            'Symposium cancellation idempotency key was reused with a different reason',
          );
        }
        return this.getSymposiumDelivery(input.deliveryId)!;
      }
      if (row.status === 'delivered' || row.status === 'dropped') {
        throw new Error(`Cannot cancel a ${row.status} Symposium delivery`);
      }
      this.db!.prepare(
        `UPDATE symposium_deliveries SET status = 'cancelled', cancellation_reason = ?,
          cancellation_idempotency_key = ?, cancelled_at = ?, updated_at = ?
         WHERE delivery_id = ? AND status NOT IN ('delivered', 'dropped')`,
      ).run(
        input.reason,
        input.idempotencyKey,
        input.cancelledAt,
        input.cancelledAt,
        input.deliveryId,
      );
      this.db!.prepare(
        `UPDATE symposium_recipient_attempts SET status = 'cancelled', completed_at = ?,
          updated_at = ?
         WHERE delivery_id = ? AND status = 'executing'`,
      ).run(input.cancelledAt, input.cancelledAt, input.deliveryId);
      this.db!.prepare(
        `UPDATE symposium_delivery_recipients SET status = 'cancelled', updated_at = ?
         WHERE delivery_id = ? AND status != 'delivered'`,
      ).run(input.cancelledAt, input.deliveryId);
      this.db!.prepare(`DELETE FROM symposium_seat_execution_claims WHERE delivery_id = ?`).run(
        input.deliveryId,
      );
      return this.getSymposiumDelivery(input.deliveryId)!;
    }).immediate();
  }

  recoverSymposiumDeliveries(recoveredAt: number): SymposiumDeliveryRecord[] {
    return this.db!.transaction(() => {
      const rows = this.db!.prepare(
        `SELECT delivery_id FROM symposium_deliveries WHERE status = 'delivering'
         ORDER BY created_at, delivery_id`,
      ).all() as Array<{ delivery_id: string }>;
      for (const row of rows) {
        this.db!.prepare(
          `UPDATE symposium_recipient_attempts SET status = 'recovery_required',
            completed_at = ?, updated_at = ?
           WHERE delivery_id = ? AND status = 'executing'`,
        ).run(recoveredAt, recoveredAt, row.delivery_id);
        this.db!.prepare(
          `UPDATE symposium_delivery_recipients SET status = 'recovery_required', updated_at = ?
           WHERE delivery_id = ? AND status = 'executing'`,
        ).run(recoveredAt, row.delivery_id);
        this.db!.prepare(
          `UPDATE symposium_deliveries SET status = 'recovery_required', updated_at = ?
           WHERE delivery_id = ? AND status = 'delivering'`,
        ).run(recoveredAt, row.delivery_id);
        this.db!.prepare(`DELETE FROM symposium_seat_execution_claims WHERE delivery_id = ?`).run(
          row.delivery_id,
        );
      }
      return rows.map((row) => this.getSymposiumDelivery(row.delivery_id)!);
    }).immediate();
  }

  getSymposiumRecipientAttempts(
    deliveryId: string,
    seatId?: string,
  ): SymposiumRecipientAttemptRecord[] {
    const rows = seatId
      ? (this.db!.prepare(
          `SELECT * FROM symposium_recipient_attempts
           WHERE delivery_id = ? AND seat_id = ? ORDER BY attempt_number`,
        ).all(deliveryId, seatId) as Record<string, unknown>[])
      : (this.db!.prepare(
          `SELECT * FROM symposium_recipient_attempts
           WHERE delivery_id = ? ORDER BY seat_id, attempt_number`,
        ).all(deliveryId) as Record<string, unknown>[]);
    return rows.map(rowToSymposiumRecipientAttempt);
  }

  getSymposiumRecipientAttemptByClaimToken(
    claimToken: string,
  ): SymposiumRecipientAttemptRecord | undefined {
    const row = this.db!.prepare(
      'SELECT * FROM symposium_recipient_attempts WHERE claim_token = ?',
    ).get(claimToken) as Record<string, unknown> | undefined;
    return row ? rowToSymposiumRecipientAttempt(row) : undefined;
  }

  /** Exact provider turn acceptance receipt; never changes recipient delivery status. */
  markSymposiumRecipientAccepted(input: {
    deliveryId: string;
    seatId: string;
    claimToken: string;
    providerThreadId: string;
    providerTurnId: string;
    acceptedAt: number;
    /** Trusted ordinary executor only. Native provider thread lifecycle remains unchanged. */
    retainSeatThread?: boolean;
  }): boolean {
    if (
      !input.providerThreadId.trim() ||
      !input.providerTurnId.trim() ||
      !Number.isSafeInteger(input.acceptedAt) ||
      input.acceptedAt < 0
    )
      throw new Error('Provider acceptance requires exact turn identity and timestamp');
    return this.db!.transaction(() => {
      const row = this.db!.prepare(
        `SELECT provider_thread_id, provider_turn_id, accepted_at
        FROM symposium_recipient_attempts WHERE delivery_id = ? AND seat_id = ? AND claim_token = ?`,
      ).get(input.deliveryId, input.seatId, input.claimToken) as
        | {
            provider_thread_id: string | null;
            provider_turn_id: string | null;
            accepted_at: number | null;
          }
        | undefined;
      if (!row) return false;
      if (row.provider_thread_id !== null && row.provider_thread_id !== input.providerThreadId) {
        throw new Error('Provider acceptance thread conflicts with the claimed seat thread');
      }
      if (row.accepted_at !== null) {
        if (
          row.provider_thread_id !== input.providerThreadId ||
          row.provider_turn_id !== input.providerTurnId
        )
          throw new Error('Provider acceptance receipt conflict');
        if (
          input.retainSeatThread &&
          !this.retainHistoricOrdinarySeatThread({ ...input, acceptedAt: row.accepted_at })
        )
          return false;
        return true;
      }
      if (input.retainSeatThread && !this.retainAcceptedOrdinarySeatThread(input)) return false;
      const updated = this.db!.prepare(
        `UPDATE symposium_recipient_attempts
        SET provider_thread_id = ?, provider_turn_id = ?, accepted_at = ?, updated_at = ?
        WHERE delivery_id = ? AND seat_id = ? AND claim_token = ? AND accepted_at IS NULL`,
      ).run(
        input.providerThreadId,
        input.providerTurnId,
        input.acceptedAt,
        input.acceptedAt,
        input.deliveryId,
        input.seatId,
        input.claimToken,
      );
      return updated.changes === 1;
    }).immediate();
  }

  /** Retaining an accepted child identity never releases an uncertain execution fence. */
  private retainAcceptedOrdinarySeatThread(input: {
    deliveryId: string;
    seatId: string;
    claimToken: string;
    providerThreadId: string;
    acceptedAt: number;
  }): boolean {
    const claim = this.db!.prepare(
      `SELECT d.session_id, c.binding_key, a.idempotency_key AS recipient_idempotency_key,
        d.config_revision
      FROM symposium_recipient_attempts a JOIN symposium_deliveries d ON d.delivery_id=a.delivery_id
      JOIN symposium_delivery_recipients r ON r.delivery_id=a.delivery_id AND r.seat_id=a.seat_id
      LEFT JOIN symposium_seat_execution_claims c ON c.claim_token=a.claim_token
      WHERE a.claim_token=? AND a.delivery_id=? AND a.seat_id=? AND a.cleanup_confirmed=0
        AND r.idempotency_key=a.idempotency_key
        AND ((d.status='delivering' AND r.status='executing' AND a.status='executing'
          AND c.session_id=d.session_id AND c.delivery_id=a.delivery_id AND c.seat_id=a.seat_id
          AND c.recipient_idempotency_key=a.idempotency_key)
        OR (d.status='cancelled' AND r.status='cancelled' AND a.status='cancelled'
          AND c.claim_token IS NULL))`,
    ).get(input.claimToken, input.deliveryId, input.seatId) as
      | {
          session_id: string;
          binding_key: string | null;
          recipient_idempotency_key: string;
          config_revision: number;
        }
      | undefined;
    // Cancelled attempts have no live dispatch binding. Their ACK is historical
    // even if membership changed during drain; retain only its immutable owner proof.
    if (!claim || claim.binding_key === null) return this.retainHistoricOrdinarySeatThread(input);
    const attempt = this.getSymposiumRecipientAttemptByClaimToken(input.claimToken);
    const config = this.getActiveSymposiumConfig(claim.session_id);
    const seat = config.seats.find((value) => value.id === input.seatId);
    const membership = this.getLatestSymposiumMembership(claim.session_id, input.seatId);
    const admission = this.getLatestSymposiumAdmission(
      claim.session_id,
      input.seatId,
      config.revision,
    );
    const child = this.getSession(input.providerThreadId);
    const outputBinding = this.getOutputContributorBinding(claim.session_id);
    const ownership = this.getLatestEvent(input.providerThreadId, 'contributor_execution')?.payload;
    if (
      !outputBinding ||
      config.version !== 2 ||
      config.revision !== claim.config_revision ||
      !seat?.accountBinding ||
      !attempt?.provenance ||
      !('version' in attempt.provenance) ||
      attempt.provenance.version !== 2 ||
      !matchesSeatProvenance(config, seat, attempt.provenance) ||
      membership?.state !== 'active' ||
      membership.reconciliation !== 'confirmed' ||
      membership.generation !== attempt.provenance.membershipGeneration ||
      admission?.decision !== 'admitted' ||
      admission.membershipGeneration !== membership.generation ||
      admission.accountId !== seat.accountBinding.accountId ||
      admission.provider !== seat.accountBinding.provider ||
      admission.model !== seat.accountBinding.model ||
      admission.accountProfileRevision !== seat.accountBinding.profileRevision ||
      child?.sessionType !== 'chat' ||
      !child.accountBinding ||
      !sameBinding(child.accountBinding, seat.accountBinding) ||
      input.providerThreadId === claim.session_id ||
      input.providerThreadId === outputBinding.parentSessionId ||
      ownership?.childSessionId !== input.providerThreadId ||
      ownership.coordinatorSessionId !== claim.session_id ||
      ownership.deliveryId !== input.deliveryId ||
      ownership.seatId !== input.seatId ||
      ownership.claimToken !== input.claimToken ||
      ownership.idempotencyKey !== claim.recipient_idempotency_key
    )
      throw new Error('Exact accepted ordinary contributor ownership is required');
    // Stop deletes the live dispatch claim before it drains the provider. A late
    // ACK still identifies this retained attempt, but grants no new dispatch or
    // cleanup authority. Reconstruct its key only from the proven current seat.
    const bindingKey = JSON.stringify([
      seat.accountBinding.provider,
      seat.accountBinding.accountId,
      seat.accountBinding.model,
      seat.accountBinding.profileRevision,
      seat.reasoningEffort ?? null,
      seat.profileBinding!.profileId,
      seat.profileBinding!.profileRevision,
      seat.contextGrant!.grantId,
      seat.contextGrant!.revision,
      seat.authorityGrant!.grantId,
      seat.authorityGrant!.revision,
      seat.isolationRequest!.trustDomainId,
      seat.isolationRequest!.revision,
      membership.generation,
    ]);
    if (claim.binding_key !== null && claim.binding_key !== bindingKey)
      throw new Error('Accepted ordinary contributor seat binding changed');
    this.bindSymposiumSeatThread({
      sessionId: claim.session_id,
      seatId: input.seatId,
      bindingKey,
      providerThreadId: input.providerThreadId,
      configRevision: claim.config_revision,
      createdAt: input.acceptedAt,
      updatedAt: input.acceptedAt,
    });
    return true;
  }

  /** Cancellation removes live claims, but never the exact dispatched identity. */
  private retainHistoricOrdinarySeatThread(input: {
    deliveryId: string;
    seatId: string;
    claimToken: string;
    providerThreadId: string;
    acceptedAt: number;
  }): boolean {
    const attempt = this.getSymposiumRecipientAttemptByClaimToken(input.claimToken);
    const delivery = this.getSymposiumDelivery(input.deliveryId);
    if (
      !attempt ||
      !delivery ||
      attempt.deliveryId !== input.deliveryId ||
      attempt.seatId !== input.seatId ||
      (attempt.acceptedAt === null && !['cancelled', 'recovery_required'].includes(attempt.status))
    )
      return false;
    const provenance = attempt.provenance;
    const bindingKey = retainedOrdinaryThreadBinding(provenance);
    const output = this.getOutputContributorBinding(delivery.sessionId);
    const child = this.getSession(input.providerThreadId);
    const ownerRow = this.db!.prepare(
      `SELECT payload FROM events WHERE session_id=? AND type='contributor_execution'
        AND json_extract(payload,'$.claimToken')=? ORDER BY seq DESC LIMIT 1`,
    ).get(input.providerThreadId, input.claimToken) as { payload: string } | undefined;
    const owner = ownerRow ? JSON.parse(ownerRow.payload) : undefined;
    if (
      !bindingKey ||
      !provenance ||
      !('version' in provenance) ||
      provenance.version !== 2 ||
      !output ||
      provenance.seatId !== input.seatId ||
      provenance.configRevision !== delivery.configRevision ||
      attempt.dispatchedContent === null ||
      attempt.dispatchSeq === null ||
      (attempt.acceptedAt !== null && !attempt.providerTurnId) ||
      (attempt.providerThreadId !== null && attempt.providerThreadId !== input.providerThreadId) ||
      child?.sessionType !== 'chat' ||
      !child.accountBinding ||
      !sameBinding(child.accountBinding, provenance.accountBinding) ||
      input.providerThreadId === delivery.sessionId ||
      input.providerThreadId === output.parentSessionId ||
      owner?.childSessionId !== input.providerThreadId ||
      owner.coordinatorSessionId !== delivery.sessionId ||
      owner.deliveryId !== input.deliveryId ||
      owner.seatId !== input.seatId ||
      owner.claimToken !== input.claimToken ||
      owner.idempotencyKey !== attempt.idempotencyKey
    )
      throw new Error('Exact accepted ordinary contributor ownership requires recovery');
    this.bindSymposiumSeatThread({
      sessionId: delivery.sessionId,
      seatId: input.seatId,
      bindingKey,
      providerThreadId: input.providerThreadId,
      configRevision: provenance.configRevision,
      createdAt: attempt.acceptedAt ?? input.acceptedAt,
      updatedAt: attempt.acceptedAt ?? input.acceptedAt,
    });
    return true;
  }

  /** Restore pre-fix ordinary acceptances before a new claim can allocate a child. */
  private restoreAcceptedOutputContributorThread(
    sessionId: string,
    seatId: string,
    bindingKey: string,
  ) {
    if (this.getOutputContributorBinding(sessionId)) {
      const rows = this.db!.prepare(
        `SELECT a.* FROM symposium_recipient_attempts a JOIN symposium_deliveries d USING(delivery_id)
        WHERE d.session_id=? AND a.seat_id=? AND a.accepted_at IS NOT NULL
          AND a.provider_thread_id IS NOT NULL ORDER BY a.attempt_id`,
      ).all(sessionId, seatId) as Array<Record<string, unknown>>;
      let ambiguous = false;
      for (const row of rows) {
        const attempt = rowToSymposiumRecipientAttempt(row);
        const retained = retainedOrdinaryThreadBinding(attempt.provenance);
        if (retained === bindingKey) {
          if (
            !attempt.claimToken ||
            !attempt.providerThreadId ||
            attempt.acceptedAt === null ||
            !this.retainHistoricOrdinarySeatThread({
              deliveryId: attempt.deliveryId,
              seatId,
              claimToken: attempt.claimToken,
              providerThreadId: attempt.providerThreadId,
              acceptedAt: attempt.acceptedAt,
            })
          )
            throw new Error('Accepted ordinary contributor identity requires recovery');
        } else if (
          !retained &&
          !this.db!.prepare(
            'SELECT 1 FROM symposium_seat_threads WHERE session_id=? AND seat_id=? AND provider_thread_id=?',
          ).get(sessionId, seatId, attempt.providerThreadId)
        )
          ambiguous = true;
      }
      if (ambiguous && !this.getSymposiumSeatThread(sessionId, seatId, bindingKey))
        throw new Error('Accepted ordinary contributor identity requires recovery');
    }
    return this.getSymposiumSeatThread(sessionId, seatId, bindingKey);
  }

  getSymposiumSeatThread(
    sessionId: string,
    seatId: string,
    bindingKey: string,
  ): SymposiumSeatThreadRecord | undefined {
    const row = this.db!.prepare(
      `SELECT * FROM symposium_seat_threads
       WHERE session_id = ? AND seat_id = ? AND binding_key = ?`,
    ).get(sessionId, seatId, bindingKey) as Record<string, unknown> | undefined;
    return row ? rowToSymposiumSeatThread(row) : undefined;
  }

  bindSymposiumSeatThread(record: SymposiumSeatThreadRecord): SymposiumSeatThreadRecord {
    return this.db!.transaction(() => {
      const existing = this.getSymposiumSeatThread(
        record.sessionId,
        record.seatId,
        record.bindingKey,
      );
      if (existing) {
        if (existing.providerThreadId !== record.providerThreadId) {
          throw new Error('Symposium provider thread changed for an existing seat binding');
        }
        this.db!.prepare(
          `UPDATE symposium_seat_threads SET updated_at = ?
           WHERE session_id = ? AND seat_id = ? AND binding_key = ?`,
        ).run(record.updatedAt, record.sessionId, record.seatId, record.bindingKey);
        return { ...existing, updatedAt: record.updatedAt };
      }
      this.db!.prepare(
        `INSERT INTO symposium_seat_threads (
          session_id, seat_id, binding_key, provider_thread_id,
          config_revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.sessionId,
        record.seatId,
        record.bindingKey,
        record.providerThreadId,
        record.configRevision,
        record.createdAt,
        record.updatedAt,
      );
      return record;
    }).immediate();
  }

  getSymposiumSeatThreads(sessionId: string): SymposiumSeatThreadRecord[] {
    const rows = this.db!.prepare(
      `SELECT * FROM symposium_seat_threads
       WHERE session_id = ? ORDER BY created_at, seat_id, binding_key`,
    ).all(sessionId) as Record<string, unknown>[];
    return rows.map(rowToSymposiumSeatThread);
  }

  countDeliveredSymposiumTurns(sessionId: string): number {
    const row = this.db!.prepare(
      `SELECT count(*) AS count FROM symposium_delivery_recipients r
       JOIN symposium_deliveries d ON d.delivery_id = r.delivery_id
       WHERE d.session_id = ? AND r.status = 'delivered'`,
    ).get(sessionId) as { count: number };
    return row.count;
  }

  /** Reserved before provider dispatch. This identity can never become a chat. */
  registerInternalSdkExecution(identity: InternalSdkExecutionIdentity): void {
    this.db!.transaction(() => {
      const existing = this.getInternalSdkExecution(identity.sdkSessionId);
      if (existing) {
        if (
          Object.entries(existing).some(
            ([key, value]) => identity[key as keyof InternalSdkExecutionIdentity] !== value,
          )
        )
          throw new Error('Internal SDK execution ownership conflict');
        return;
      }
      if (!identity.operationId || !identity.cwd || !this.getSession(identity.parentSessionId))
        throw new Error('Internal SDK execution requires a registered conversation parent');
      if (
        this.stmts.getSession.get(identity.sdkSessionId) ||
        this.ordinaryStartups.has(identity.sdkSessionId) ||
        this.db!.prepare('SELECT 1 FROM events WHERE session_id = ? LIMIT 1').get(
          identity.sdkSessionId,
        )
      )
        throw new Error('Internal SDK execution collides with a conversation');
      this.db!.prepare(
        `INSERT INTO internal_sdk_executions
        (sdk_session_id, parent_session_id, operation_id, purpose, cwd) VALUES (?, ?, ?, ?, ?)`,
      ).run(
        identity.sdkSessionId,
        identity.parentSessionId,
        identity.operationId,
        identity.purpose,
        identity.cwd,
      );
    })();
  }

  getInternalSdkExecution(sdkSessionId: string): InternalSdkExecutionIdentity | null {
    // Retain only the query plan for this owner's connection. Every invocation
    // still executes SQL and returns its fresh row; early constructor callbacks
    // use the original path until the owner's statements are initialized.
    const statement =
      this.stmts?.getInternalSdkExecution ?? this.db!.prepare(INTERNAL_SDK_EXECUTION_SELECT);
    return (statement.get(sdkSessionId) as InternalSdkExecutionIdentity | undefined) ?? null;
  }

  private assertConversationIdentity(sessionId: string): void {
    if (this.getInternalSdkExecution(sessionId))
      throw new Error('Internal SDK executions cannot be admitted as conversations');
  }

  /** Explicit absence is legacy; invalid/unsupported metadata always throws.
   * Kept separate from SessionMeta until a separately reviewed dispatcher exists.
   */
  /** One fresh observation for immediate comparisons only; never later authority. */
  observeSessionOwnership(sessionId: string) {
    return this.sessionMetadata.observeSessionOwnership(sessionId);
  }

  getSessionRuntimeBinding(sessionId: string): SessionRuntimeBinding | null | undefined {
    return this.sessionMetadata.getSessionRuntimeBinding(sessionId);
  }

  /** Enroll only a newly created row, atomically. An exact retry is a read and
   * never updates metadata. This API neither resolves authorization nor launches.
   */
  createSessionWithRuntimeBinding(meta: SessionUpsert, input: unknown): void {
    this.sessionMetadata.createSessionWithRuntimeBinding(meta, input);
  }

  private assertNoOrdinaryRuntimeBinding(sessionId: string): void {
    if (this.getSessionRuntimeBinding(sessionId))
      throw new Error('Symposium cannot change a runtime-bound ordinary session');
  }

  upsertSession(meta: SessionUpsert): void {
    this.sessionMetadata.upsertSession(meta);
  }

  getSession(sessionId: string): SessionMeta | null {
    return this.sessionMetadata.getSession(sessionId);
  }

  getSessionLearningPolicy(id: string) {
    return this.sessionLearning.policy(id);
  }
  setSessionLearningMode(id: string, mode: SessionLearningMode, expectedRevision: number) {
    return this.sessionLearning.setMode(id, mode, expectedRevision);
  }
  captureMemoryCandidate(id: string, input: unknown) {
    return this.sessionLearning.capture(id, input);
  }
  listSessionLearningSources(id: string, beforeSeq?: number) {
    return this.sessionLearning.sources(id, beforeSeq);
  }
  memoryCandidateEligibility(id: string, requestId: string) {
    return this.sessionLearning.eligibility(id, requestId);
  }

  isSessionHidden(sessionId: string): boolean {
    return this.sessionMetadata.isSessionHidden(sessionId);
  }

  /**
   * Return the subset of `sessionIds` that already exist in the sessions table.
   * Batches into chunks of 500 to stay within SQLite's SQLITE_MAX_VARIABLE_NUMBER.
   */
  getKnownSessionIds(sessionIds: string[]): Set<string> {
    return this.sessionMetadata.getKnownSessionIds(sessionIds);
  }

  listSessions(limit?: number): SessionMeta[] {
    return this.sessionMetadata.listSessions(limit);
  }

  /** Public summary candidates only; caller authorizes/projects before matching. */
  listSessionSummaries(limit = 100, offset = 0): SessionSummaryPage {
    return this.sessionMetadata.listSessionSummaries(limit, offset);
  }

  /**
   * Search saved conversation titles, user messages and assistant text deltas.
   * Prefer a matching message snippet when the title also matches.
   */
  searchSessions(query: string, limit = 20): SessionSearchResult[] {
    return this.sessionMetadata.searchSessions(
      query,
      limit,
      Object.fromEntries(
        this.collaborationConversation
          .navigation()
          .map((r) => [r.sessionId, r.sourceConversationId]),
      ),
    );
  }

  searchSessionsAsync(
    query: string,
    limit = 20,
    signal?: AbortSignal,
    cacheDirectory?: string,
  ): Promise<SessionSearchResult[]> {
    return this.sessionMetadata.searchSessionsAsync(query, limit, signal, cacheDirectory, () =>
      Object.fromEntries(
        this.collaborationConversation
          .navigation()
          .map((r) => [r.sessionId, r.sourceConversationId]),
      ),
    );
  }

  markSessionInactive(sessionId: string): void {
    this.sessionMetadata.markSessionInactive(sessionId);
  }

  hideSession(sessionId: string): void {
    this.sessionMetadata.hideSession(sessionId);
  }

  incrementPromptCount(sessionId: string): number {
    return this.sessionMetadata.incrementPromptCount(sessionId);
  }

  markManuallyRenamed(sessionId: string): void {
    this.sessionMetadata.markManuallyRenamed(sessionId);
  }

  updateLastSpeaker(sessionId: string, speaker: 'user' | 'assistant'): void {
    this.sessionMetadata.updateLastSpeaker(sessionId, speaker);
  }

  getAttentionSessions(): SessionMeta[] {
    return this.sessionMetadata.getAttentionSessions();
  }

  /** Set session lifecycle state. Warns on invalid transitions but does not block (Phase 1). */
  setSessionState(
    sessionId: string,
    newState: SessionState,
    opts?: { clientId?: string; reason?: string; force?: boolean },
  ): void {
    this.sessionLifecycle.setSessionState(sessionId, newState, opts);
  }

  getSessionState(sessionId: string): SessionState | null {
    return this.sessionLifecycle.getSessionState(sessionId);
  }

  /** Recover incomplete sessions after restart, preserving per-session failure progress. */
  recoverStaleSessions(options: { excludeSymposium?: boolean } = {}): number {
    return this.sessionLifecycle.recoverStaleSessions(options);
  }

  recordUsage(
    sessionId: string,
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      totalCostUsd: number;
      numTurns: number;
      durationMs: number;
      durationApiMs: number;
    },
  ): void {
    this.sessionMetadata.recordUsage(sessionId, usage);
  }
}

function rowToSymposiumAdmission(row: Record<string, unknown>): SymposiumAdmissionRecord {
  return {
    ...(row.artifact_json
      ? {
          artifact: z
            .union([ArtifactAdmissionReferenceV1Schema, ArtifactReaderReferenceV1Schema])
            .parse(JSON.parse(row.artifact_json as string)),
        }
      : {}),
    admissionId: row.admission_id as string,
    sessionId: row.session_id as string,
    seatId: row.seat_id as string,
    ...(Number(row.membership_generation) > 0
      ? { membershipGeneration: Number(row.membership_generation) }
      : {}),
    decision: row.decision as SymposiumAdmissionRecord['decision'],
    reason: (row.reason as string | null) ?? null,
    idempotencyKey: row.idempotency_key as string,
    configRevision: row.config_revision as number,
    provider: row.provider as string,
    accountId: row.account_id as string,
    model: row.model as string,
    accountProfileRevision: row.account_profile_revision as string,
    isolationDomainId: row.isolation_domain_id as string,
    isolationDomainRevision: row.isolation_domain_revision as number,
    decidedAt: row.decided_at as number,
  };
}

function rowToSymposiumMembership(row: Record<string, unknown>): SymposiumMembershipRecord {
  return {
    sessionId: row.session_id as string,
    seatId: row.seat_id as string,
    generation: row.generation as number,
    state: row.state as SymposiumMembershipRecord['state'],
    action: row.action as SymposiumMembershipAction,
    configRevision: row.config_revision as number,
    bindingKey: row.binding_key as string,
    actor: row.actor as string,
    reason: row.reason as string,
    idempotencyKey: row.idempotency_key as string,
    occurredAt: row.occurred_at as number,
    reconciliation: row.reconciliation as SymposiumReconciliationStatus,
    replacesSeatId: (row.replaces_seat_id as string | null) ?? null,
    replacedBySeatId:
      (row.linked_replacement as string | null) ??
      (row.replaced_by_seat_id as string | null) ??
      null,
  };
}

function rowToSymposiumRecipient(row: Record<string, unknown>): SymposiumDeliveryRecipient {
  return {
    ...(row.artifact_json
      ? {
          artifact: z
            .union([ArtifactAdmissionReferenceV1Schema, ArtifactReaderReferenceV1Schema])
            .parse(JSON.parse(row.artifact_json as string)),
        }
      : {}),
    deliveryId: row.delivery_id as string,
    seatId: row.seat_id as string,
    ...(Number(row.membership_generation) > 0
      ? { membershipGeneration: Number(row.membership_generation) }
      : {}),
    status: row.status as SymposiumDeliveryRecipient['status'],
    idempotencyKey: row.idempotency_key as string,
    configRevision: row.config_revision as number,
    accountProfileRevision: row.account_profile_revision as string,
    seatProfileRevision: row.seat_profile_revision as string,
    contextGrantId: row.context_grant_id as string,
    contextGrantRevision: row.context_grant_revision as number,
    authorityGrantId: row.authority_grant_id as string,
    authorityGrantRevision: row.authority_grant_revision as number,
    isolationDomainId: row.isolation_domain_id as string,
    isolationDomainRevision: row.isolation_domain_revision as number,
    providerThreadId: (row.provider_thread_id as string | null) ?? null,
    resultContent: (row.result_content as string | null) ?? null,
    costUsd: row.cost_known === 1 ? (row.cost_usd as number) : null,
    error: (row.error as string | null) ?? null,
    updatedAt: row.updated_at as number,
  };
}

function rowToSymposiumRecipientAttempt(
  row: Record<string, unknown>,
): SymposiumRecipientAttemptRecord {
  return {
    attemptId: row.attempt_id as number,
    deliveryId: row.delivery_id as string,
    seatId: row.seat_id as string,
    attemptNumber: row.attempt_number as number,
    idempotencyKey: row.idempotency_key as string,
    claimToken: (row.claim_token as string | null) ?? null,
    dispatchedContent: (row.dispatched_content as string | null) ?? null,
    dispatchSeq: (row.dispatch_seq as number | null) ?? null,
    provenance: parseSymposiumProvenance(row.symposium_provenance as string | null) ?? null,
    status: row.status as SymposiumRecipientAttemptRecord['status'],
    providerThreadId: (row.provider_thread_id as string | null) ?? null,
    providerTurnId: (row.provider_turn_id as string | null) ?? null,
    acceptedAt: (row.accepted_at as number | null) ?? null,
    resultContent: (row.result_content as string | null) ?? null,
    costUsd: row.cost_known === 1 ? (row.cost_usd as number) : null,
    error: (row.error as string | null) ?? null,
    startedAt: row.started_at as number,
    completedAt: (row.completed_at as number | null) ?? null,
    updatedAt: row.updated_at as number,
  };
}

function recipientSnapshotChanged(
  existing: SymposiumDeliveryRecipient,
  requested: SymposiumDeliveryRecipient | undefined,
): boolean {
  return (
    !requested ||
    existing.seatId !== requested.seatId ||
    existing.configRevision !== requested.configRevision ||
    existing.accountProfileRevision !== requested.accountProfileRevision ||
    existing.seatProfileRevision !== requested.seatProfileRevision ||
    existing.contextGrantId !== requested.contextGrantId ||
    existing.contextGrantRevision !== requested.contextGrantRevision ||
    existing.authorityGrantId !== requested.authorityGrantId ||
    existing.authorityGrantRevision !== requested.authorityGrantRevision ||
    existing.isolationDomainId !== requested.isolationDomainId ||
    existing.isolationDomainRevision !== requested.isolationDomainRevision
  );
}

function rowToSymposiumDelivery(
  row: Record<string, unknown>,
  recipients: SymposiumDeliveryRecipient[],
): SymposiumDeliveryRecord {
  let sourceProvenance: SymposiumProvenance | null = null;
  if (row.source_provenance) {
    const parsed = SymposiumProvenanceSchema.safeParse(JSON.parse(row.source_provenance as string));
    if (parsed.success) sourceProvenance = parsed.data;
  }
  return {
    deliveryId: row.delivery_id as string,
    sessionId: row.session_id as string,
    sourceSeatId: (row.source_seat_id as string | null) ?? null,
    sourceMessageId: (row.source_message_id as string | null) ?? null,
    recipientSeatIds: JSON.parse(row.recipient_seat_ids as string) as string[],
    originalContent: row.original_content as string,
    deliveredContent: (row.delivered_content as string | null) ?? null,
    status: row.status as SymposiumDeliveryRecord['status'],
    intervention: (row.intervention as SymposiumIntervention | null) ?? null,
    interventionReason: (row.intervention_reason as string | null) ?? null,
    idempotencyKey: row.idempotency_key as string,
    configRevision: row.config_revision as number,
    sourceProvenance,
    cancellationReason: (row.cancellation_reason as string | null) ?? null,
    cancellationIdempotencyKey: (row.cancellation_idempotency_key as string | null) ?? null,
    cancelledAt: (row.cancelled_at as number | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    recipients,
  };
}

function rowToSymposiumIntervention(row: Record<string, unknown>): SymposiumInterventionRecord {
  return {
    interventionId: row.intervention_id as number,
    deliveryId: row.delivery_id as string,
    action: row.action as SymposiumIntervention,
    content: (row.content as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    idempotencyKey: row.idempotency_key as string,
    createdAt: row.created_at as number,
  };
}

function rowToSymposiumSeatThread(row: Record<string, unknown>): SymposiumSeatThreadRecord {
  return {
    sessionId: row.session_id as string,
    seatId: row.seat_id as string,
    bindingKey: row.binding_key as string,
    providerThreadId: row.provider_thread_id as string,
    configRevision: row.config_revision as number,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function rowToEvent(row: EventRow): StoredEvent {
  const symposiumProvenance = parseSymposiumProvenance(row.symposium_provenance);
  return {
    seq: row.seq,
    ...(row.seat_id ? { seatId: row.seat_id } : {}),
    ...(symposiumProvenance ? { symposiumProvenance } : {}),
    sessionId: row.session_id,
    type: row.type,
    payload: JSON.parse(row.payload),
    createdAt: row.created_at,
  };
}

function retainedOrdinaryThreadBinding(provenance: SymposiumProvenance | null): string | undefined {
  if (
    !provenance ||
    !('version' in provenance) ||
    provenance.version !== 2 ||
    provenance.accountBinding.provider !== 'openai-codex' ||
    provenance.accountProfileRevision !== provenance.accountBinding.profileRevision ||
    provenance.seatProfileRevision !== provenance.profileBinding.profileRevision ||
    provenance.contextGrantRevision !== provenance.contextGrant.revision ||
    provenance.authorityGrantRevision !== provenance.authorityGrant.revision
  )
    return undefined;
  return JSON.stringify([
    provenance.accountBinding.provider,
    provenance.accountBinding.accountId,
    provenance.accountBinding.model,
    provenance.accountBinding.profileRevision,
    provenance.reasoningEffort,
    provenance.profileBinding.profileId,
    provenance.profileBinding.profileRevision,
    provenance.contextGrant.grantId,
    provenance.contextGrant.revision,
    provenance.authorityGrant.grantId,
    provenance.authorityGrant.revision,
    provenance.isolationDomainId,
    provenance.isolationDomainRevision,
    provenance.membershipGeneration,
  ]);
}

function parseSymposiumProvenance(raw: string | null): SymposiumProvenance | undefined {
  if (!raw) return undefined;
  try {
    const result = SymposiumProvenanceSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function sameBinding(left: AccountBinding, right: AccountBinding): boolean {
  return (
    left.accountId === right.accountId &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.profileRevision === right.profileRevision
  );
}

function matchesSeatProvenance(
  config: SymposiumConfig,
  seat: SymposiumConfig['seats'][number],
  provenance: SymposiumProvenance,
): boolean {
  const legacyMatches =
    provenance.seatId === seat.id &&
    provenance.configRevision === config.revision &&
    provenance.accountProfileRevision === seat.accountBinding?.profileRevision &&
    provenance.seatProfileRevision === seat.profileBinding?.profileRevision &&
    provenance.contextGrantRevision === seat.contextGrant?.revision &&
    provenance.authorityGrantRevision === seat.authorityGrant?.revision &&
    provenance.isolationDomainId === seat.isolationRequest?.trustDomainId &&
    provenance.isolationDomainRevision === seat.isolationRequest?.revision;
  if (!legacyMatches) return false;
  if ('version' in provenance && (provenance.version === 2 || provenance.version === 3)) {
    return (
      provenance.seatLabel === seat.name &&
      provenance.seatRole === seat.role &&
      provenance.reasoningEffort === (seat.reasoningEffort ?? null) &&
      !!seat.accountBinding &&
      sameBinding(provenance.accountBinding, seat.accountBinding) &&
      provenance.accountBinding.accountLabel === seat.accountBinding.accountLabel &&
      provenance.profileBinding.profileId === seat.profileBinding?.profileId &&
      provenance.profileBinding.profileRevision === seat.profileBinding?.profileRevision &&
      provenance.contextGrant.grantId === seat.contextGrant?.grantId &&
      provenance.contextGrant.revision === seat.contextGrant?.revision &&
      provenance.authorityGrant.grantId === seat.authorityGrant?.grantId &&
      provenance.authorityGrant.revision === seat.authorityGrant?.revision
    );
  }
  return true;
}
