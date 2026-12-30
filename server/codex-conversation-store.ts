import { isIntrinsicRecoveryRead } from './builtin-tool-behavior.js';
import { CodexLifecycleDiagnosticSchema } from './codex-lifecycle-failure.js';
import { CodexEffectSettlements } from './codex-effect-settlements.js';
import type {
  RetainedHostResultObserver,
  RetainedNativeEffectEvidence,
} from './retained-native-effect-evidence.js';
import { codexStoredAccountKey, readCodexStoredAccountKey } from './codex-stored-account.js';
import { hasRetainedTaskExecutionResult } from './retained-task-execution-result.js';
import { ToolFailureSchema, type ToolFailure } from '@mitzo/protocol';
import { reauthorizeHostLoginStore } from './host-codex-login-reauthorization-store.js';
import type { HostCodexLoginReauthorization } from './host-codex-login-reauthorization.js';
import { callbackOutcome, retainCallbackOutcome } from './turn-callbacks.js';
import { CodexSubagentStore, subagentScope } from './codex-subagent-store.js';
import {
  CodexSteerInputSchema,
  type CodexSteerInput,
  type CodexSteerReceipt,
  type CodexSteerStatus,
} from './codex-steering.js';
import { codexNativeProfileRevision } from './codex-native-execution-policy.js';
import { SessionRuntimeError } from './session-runtime-error.js';
import { CallbackIncidentStore } from './callback-incident-store.js';
import {
  CHAT_MAX_PREPARED_PROMPT_CHARS,
  ChatMessageTextSchema,
  ChatImagesSchema,
} from '@mitzo/protocol';
import type { CodexNativeExecutionPolicy } from './codex-native-execution-policy.js';
import type { SandboxOwnershipEvidence } from './sandbox-ownership-review.js';
import {
  OpenShellCodexCustodySchema,
  type OpenShellCodexCustody,
} from './openshell-codex-custody.js';
import type { RuntimeMigration } from './openshell-runtime-migration.js';
import { sameOpenShellRouteAuthority } from './openshell-route-authority.js';
import {
  HostCodexCustodySchema,
  HostCodexCompanionUpgradePlanSchema,
  type HostCodexCustody,
} from './host-codex-custody.js';
import { FrozenHostCodexExecutable } from './frozen-host-codex-executable.js';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { chmodSync, closeSync, openSync, lstatSync } from 'node:fs';
import type { AccountBinding } from '@mitzo/protocol';
import { AgentSandboxContextScopeSchema } from '@mitzo/protocol';
import { z } from 'zod';
import {
  settledNativeEffectCalls,
  type SettledNativeEffects,
} from './codex-interrupted-effects.js';
import { MAX_NATIVE_POLICY_ROOTS } from './sandbox-authority.js';
const HostBundleUpgrade = z.strictObject({
  version: z.literal(1),
  custody: HostCodexCustodySchema,
  plan: HostCodexCompanionUpgradePlanSchema,
});
import type { OpenShellRuntime, OpenShellAccountRoute } from './openshell-runtime.js';
import { validateOpenShellCliEnvironment } from './openshell-cli-environment.js';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import type { PersistedWebSearchGrant, WebSearchGrant } from './web-search-policy.js';
import {
  normalizeCodexToolResult,
  MAX_CODEX_RICH_RESULT_BYTES,
  type CodexToolResult,
} from './codex-tool-result.js';

export interface ArtifactRuntime {
  runtime: OpenShellRuntime & { sandboxId: string };
  route: OpenShellAccountRoute;
}
export function sameArtifactRuntimeIdentity(
  left: ArtifactRuntime | null,
  right: ArtifactRuntime,
): boolean {
  if (!left) return false;
  const stable = (value: ArtifactRuntime) => {
    const runtime = { ...value.runtime };
    delete runtime.created;
    delete runtime.resourceVersion;
    return { runtime, route: value.route };
  };
  return isDeepStrictEqual(stable(left), stable(right));
}
const RuntimeString = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\r\n\0]+$/);
const ArtifactRuntimeSchema = z
  .object({
    runtime: z
      .object({
        sandboxName: RuntimeString,
        sandboxId: RuntimeString,
        resourceVersion: RuntimeString.optional(),
        created: z.boolean().optional(),
        workdir: RuntimeString.refine(
          (value) => value.startsWith('/'),
          'Invalid sandbox workspace',
        ),
        appServerCommand: z.enum([
          '/sandbox/run-mitzo-app-server',
          '/sandbox/run-mitzo-subscription-app-server',
          '/usr/local/bin/symposium-subscription-app-server',
        ]),
        cli: RuntimeString,
        gateway: RuntimeString,
        workspace: RuntimeString,
        gatewayEndpoint: RuntimeString.optional(),
        gatewayInsecure: z.boolean(),
        cliEnvironment: z
          .record(z.string(), z.string())
          .transform(validateOpenShellCliEnvironment)
          .optional(),
      })
      .strict(),
    route: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('api'), provider: RuntimeString, model: RuntimeString }).strict(),
      z
        .object({
          kind: z.literal('chatgpt-subscription-native'),
          provider: RuntimeString,
          providerType: z.literal('codex'),
          providerId: RuntimeString,
          model: RuntimeString,
        })
        .strict(),
      z
        .object({
          kind: z.literal('chatgpt-subscription'),
          provider: RuntimeString,
          providerType: z.literal('openai-codex-oauth'),
          providerId: RuntimeString,
          grantId: RuntimeString,
          model: RuntimeString,
        })
        .strict(),
    ]),
  })
  .strict();

const KnowledgeAdoption = z
  .object({
    storeId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
    payloadSha256: z.string().regex(/^[a-f0-9]{64}$/),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    contextSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sandboxId: RuntimeString,
    knowledgeRoot: z
      .string()
      .regex(/^\/sandbox\/workspaces\/knowledge\/knowledge-[a-f0-9]{64}\/mgmt$/),
    // Configured compatibility contract, not an observed retained-sandbox image digest.
    runtimeContractImageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    compilerSha256: z.string().regex(/^[a-f0-9]{64}$/),
    recipeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type KnowledgeAdoptionSelection = z.infer<typeof KnowledgeAdoption>;
const AgentContextAdoption = z.strictObject({
  profileId: RuntimeString,
  revision: z.number().int().positive(),
  profileHash: z.string().regex(/^[a-f0-9]{64}$/),
  recipeHash: z.string().regex(/^[a-f0-9]{64}$/),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
  contextSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sandbox: AgentSandboxContextScopeSchema.safeExtend({
    effectiveRecipeHash: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});
export type AgentContextAdoptionSelection = z.infer<typeof AgentContextAdoption>;

const ToolFailureContinuation = z.strictObject({
  sourceCommandId: z.string().min(1).max(200),
  sourceTurnId: RuntimeString,
  sourceThreadId: RuntimeString,
  sourceGeneration: z.number().int().nonnegative(),
  sourceAttempt: z.number().int().positive(),
  failureId: z.string().min(1).max(200),
  failure: ToolFailureSchema,
});
const CommandInput = z
  .object({
    id: z.string().min(1).max(200),
    prompt: z.string().min(1).max(CHAT_MAX_PREPARED_PROMPT_CHARS),
    // Raw user-authored intent is retained separately from the provider prompt,
    // which may contain context files or rendered skill instructions.
    intent: ChatMessageTextSchema.optional(),
    model: z.string().min(1).optional(),
    reasoningEffort: z.string().min(1).max(32).nullable().optional(),
    images: ChatImagesSchema.optional(),
    allowedTools: z.array(z.string()).optional(),
    toolFailureContinuation: ToolFailureContinuation.optional(),
    environmentContinuation: z
      .object({
        sourceCommandId: z.string().min(1),
        sourceTurnId: z.string().min(1),
        sourceThreadId: z.string().min(1),
        sourceGeneration: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();
const WebSearchGrantSchema = z.enum(['unresolved', 'denied', 'allowed']);
// Existing callers supply MIME strings; admission validates supported values.
export type CodexCommandInput = Omit<z.infer<typeof CommandInput>, 'images'> & {
  images?: Array<{ data: string; mediaType: string }>;
};
export type CodexCommand = CodexCommandInput & {
  status: 'queued' | 'running' | 'completed' | 'interrupted' | 'failed' | 'cancelled';
  attempt: number;
};
export const CodexNativeTurnTargetSchema = z.strictObject({
  commandId: z.string().min(1).max(200),
  attempt: z.number().int().positive().safe(),
  threadId: RuntimeString,
  turnId: RuntimeString,
  generation: z.number().int().nonnegative().safe(),
});
export type CodexNativeTurnTarget = z.infer<typeof CodexNativeTurnTargetSchema>;
const CompletionPhaseReceiptSchema = z.strictObject({
  version: z.literal(1),
  target: CodexNativeTurnTargetSchema,
  status: z.enum(['pending', 'unknown', 'completed']),
  observedOutcome: z.enum(['unknown', 'completed']),
  priorEffectsUnknown: z.boolean().default(true),
  workspaceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  policyRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  startedAt: z.number().int().nonnegative().safe(),
  observedAt: z.number().int().nonnegative().safe().optional(),
  reconciledAt: z.number().int().nonnegative().safe().optional(),
});
const CompletionPhaseHistorySchema = z
  .array(CompletionPhaseReceiptSchema)
  .max(100)
  .refine((rows) => new Set(rows.map((row) => row.target.attempt)).size === rows.length);
export type CompletionPhaseReceipt = z.infer<typeof CompletionPhaseReceiptSchema>;
const CommandTransportDiagnosticSchema = z.strictObject({
  lifecycle: CodexLifecycleDiagnosticSchema.optional(),
  stage: z.enum(['native_transport', 'workspace_transition']),
  reason: z.enum([
    'child_exit',
    'process_error',
    'stream_error',
    'timeout',
    'connection',
    'protocol',
    'completion_hook_failed',
    'completion_hook_pending',
    'reply_provenance_failed',
    'notification_handler_failed',
    'host_tool_admission_timeout',
    'host_response_fence_failed',
  ]),
  exitCode: z.number().int().safe().nullable().optional(),
  signal: z
    .string()
    .regex(/^SIG[A-Z0-9]+$/)
    .max(32)
    .nullable()
    .optional(),
  stream: z.enum(['stdin', 'stdout', 'stderr']).optional(),
  causeCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]+$/)
    .max(40)
    .optional(),
  release: z.string().min(1).max(200),
  releaseRevision: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  nativeArtifactSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  runtimeBindingRevision: z.string().min(1).max(200).optional(),
  nativeVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  workspaceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  traceId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
});
const CommandTransportDiagnosticHistorySchema = z
  .array(
    z.strictObject({
      attempt: z.number().int().positive().safe(),
      diagnostic: CommandTransportDiagnosticSchema,
    }),
  )
  .max(100);
export type CommandTransportDiagnostic = z.infer<typeof CommandTransportDiagnosticSchema>;
const CompletedPreparedRepositorySourceSchema = CodexNativeTurnTargetSchema.extend({
  callId: z.string().min(1).max(200),
  toolName: z.literal('PrepareLocalRepository'),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  resultSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
/** Historical correlation only; current operator, read and custody authority
 * must be supplied separately at the completed-turn admission barrier. */
export type CompletedPreparedRepositorySource = z.infer<
  typeof CompletedPreparedRepositorySourceSchema
>;
/** Private captured original-owner callback. A model packet or descriptive
 * receipt cannot supply this authority. Native source checks remain independent. */
/** Private current native FIFO hold, independent of an executable continuation. */
export interface PreparedRepositoryQueueFence {
  readonly source: Readonly<CodexNativeTurnTarget>;
  assertCurrentSync(): void;
}
export interface PreparedRepositoryPrimarySourceFence {
  readonly commandId: string;
  assertCurrentSync(command?: Readonly<CodexCommand>): void;
}
export function preparedRepositoryResultSha256(result: CodexToolResult): string {
  const checked = normalizeCodexToolResult(result);
  // Match recordToolResult/replayToolResult's durable public projection exactly.
  // Private executor metadata is deliberately not part of the retained result.
  const durable = {
    content: checked.content,
    isError: checked.isError,
    ...(checked.contentItems ? { contentItems: checked.contentItems } : {}),
  };
  return createHash('sha256').update(JSON.stringify(durable)).digest('hex');
}
const NativeTurnHistorySchema = z
  .array(
    CodexNativeTurnTargetSchema.omit({ commandId: true }).extend({
      interruptRequestId: z.string().min(1).max(200).optional(),
    }),
  )
  .max(1000);
const NativePolicyPath = RuntimeString.refine((path) => isAbsolute(path) && resolve(path) === path);
const NativePolicyRoots = z
  .array(NativePolicyPath)
  .max(MAX_NATIVE_POLICY_ROOTS)
  .refine(
    (paths) => isDeepStrictEqual(paths, [...new Set(paths)].sort()),
    'Native policy roots are not canonical',
  );
const NativeExecutionPolicySnapshotSchema = z
  .strictObject({
    version: z.literal('native-mac-permissions-v1'),
    bindingRevision: RuntimeString,
    policyRevision: z.string().regex(/^[a-f0-9]{64}$/),
    profileRevision: z.string().regex(/^[a-f0-9]{64}$/),
    enforcement: z.literal('configured'),
    scopeKind: z.literal('base-profile'),
    grantState: z.literal('upstream-owned'),
    temporaryAccess: z.literal('runtime').optional(),
    profileVersion: z.literal('auto-network-v1').optional(),
    cwd: NativePolicyPath,
    readableRoots: NativePolicyRoots,
    writableRoots: NativePolicyRoots,
    workspaceRoots: NativePolicyRoots,
    deniedRoots: NativePolicyRoots,
    writeProtectedRoots: NativePolicyRoots,
    networkAccess: z.enum(['restricted', 'enabled']),
    approvalPolicy: z.literal('on-request'),
    permissions: z.enum(['mitzo-native-ask', 'mitzo-native-agent', 'mitzo-native-auto']),
    reviewer: z.literal('user'),
    reviewerAvailability: z.literal('unqualified'),
  })
  .superRefine((policy, context) => {
    const digest = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const profileRevision = codexNativeProfileRevision(policy);
    const policyRevision = digest([
      profileRevision,
      policy.cwd,
      policy.workspaceRoots,
      policy.permissions,
    ]);
    if (
      policy.profileRevision !== profileRevision ||
      policy.policyRevision !== policyRevision ||
      (policy.permissions === 'mitzo-native-auto' &&
        (policy.profileVersion !== 'auto-network-v1' || policy.networkAccess !== 'enabled')) ||
      (policy.permissions !== 'mitzo-native-auto' && policy.networkAccess !== 'restricted') ||
      !isDeepStrictEqual(
        policy.writableRoots,
        policy.permissions === 'mitzo-native-ask' ? [] : policy.workspaceRoots,
      )
    )
      context.addIssue({ code: 'custom', message: 'Native policy snapshot revision changed' });
  });
const NativeExecutionReceiptBase = z.strictObject({
  version: z.literal(1),
  attempt: z.number().int().positive().safe(),
  threadId: RuntimeString,
  generation: z.number().int().nonnegative().safe(),
  policy: NativeExecutionPolicySnapshotSchema,
  preparedAt: z.number().int().nonnegative().safe(),
  replacement: z
    .strictObject({
      parentThreadId: RuntimeString.nullable(),
      parentGeneration: z.number().int().nonnegative().safe(),
    })
    .optional(),
});
const NativeExecutionReceiptSchema = z.discriminatedUnion('phase', [
  NativeExecutionReceiptBase.extend({ phase: z.literal('prepared') }),
  NativeExecutionReceiptBase.extend({
    phase: z.literal('accepted'),
    turnId: RuntimeString,
    acceptedAt: z.number().int().nonnegative().safe(),
  }),
]);
const NativeExecutionHistorySchema = z
  .array(NativeExecutionReceiptSchema)
  .max(100)
  .refine(
    (history) =>
      new Set(history.map((receipt) => receipt.attempt)).size === history.length &&
      history.every(
        (receipt, index) => index === 0 || history[index - 1].attempt < receipt.attempt,
      ),
    'Native execution attempts are ambiguous',
  );
export type CodexNativeExecutionReceipt = z.infer<typeof NativeExecutionReceiptSchema>;

export interface CodexTargetedInterruptReceipt {
  requestId: string;
  target: CodexNativeTurnTarget;
  /** A one-way local cancellation claim, never a provider or terminal receipt. */
  disposition: 'claimed';
}

/**
 * `intent` was added after command rows were already durable. Compare it for
 * modern rows, but omit it from both sides when a historical row truly lacks
 * the field. Its old provider prompt may be rendered/context-expanded, so it
 * cannot reconstruct raw intent safely. Do not rewrite the row: a missing
 * historical intent must still remain conservative at turn preflight.
 */
function idempotencyInput(input: CodexCommandInput, includeIntent: boolean): string {
  return JSON.stringify({
    id: input.id,
    prompt: input.prompt,
    ...(includeIntent ? { intent: input.intent } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.images !== undefined ? { images: input.images } : {}),
    ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
    ...(input.toolFailureContinuation
      ? { toolFailureContinuation: input.toolFailureContinuation }
      : {}),
    ...(input.environmentContinuation
      ? { environmentContinuation: input.environmentContinuation }
      : {}),
  });
}

const CapacityRecoverySchema = z
  .object({
    revision: z.number().int().nonnegative(),
    id: z.string().uuid(),
    sourceCommandId: z.string().min(1),
    status: z.enum(['waiting', 'queued', 'running', 'exhausted', 'stopped']),
    attempts: z.number().int().min(0).max(5),
    maxAttempts: z.literal(5),
    nextRetryAt: z.number().int().optional(),
    latestCommandId: z.string().min(1),
    latestAttempt: z.number().int().positive(),
    latestTurnId: z.string().min(1),
    threadId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    model: z.string().min(1),
    reasoningEffort: z.string().nullable().optional(),
    toolSurfaceRevision: z.string().nullable(),
    webSearchRevision: z.number().int(),
    artifactIdentity: z.string(),
    childCommandId: z.string().optional(),
    supersedingCommandId: z.string().optional(),
  })
  .strict();
export type CapacityRecovery = z.infer<typeof CapacityRecoverySchema>;
interface CapacityContinuation {
  sourceCommandId: string;
  recoveryId: string;
  ordinal: number;
  threadId: string;
  turnId: string | null;
  dispatched: number;
  terminal: string | null;
}

interface Conversation {
  conversationId: string;
  cwd: string;
  threadId: string | null;
  threadGeneration: number;
  lastCompletedTurnId: string | null;
  recovery: number;
  recoveryStrategy: 'resume' | 'fork';
  webSearchGrant: WebSearchGrant;
  webSearchGrantRevision: number;
  webSearchGrantUpdatedAt: number | null;
  toolSurfaceRevision: string | null;
  rolloverContext: string | null;
}
// Only fixed query programs are retained. Every invocation still executes its
// original fresh read and validation; no row, binding or ownership result lives
// in this finite per-store statement registry.
const hotReadSql = {
  conversation: `SELECT c.id AS conversationId,c.binding,c.cwd,c.thread_id AS threadId,
          c.thread_generation AS threadGeneration,c.recovery,
          c.recovery_strategy AS recoveryStrategy,
          c.web_search_grant AS webSearchGrant,
          c.web_search_grant_revision AS webSearchGrantRevision,
          c.web_search_grant_updated_at AS webSearchGrantUpdatedAt,
          c.tool_surface_revision AS toolSurfaceRevision,
          c.rollover_context AS rolloverContext,
          g.last_completed_turn_id AS lastCompletedTurnId
        FROM codex_conversations c
        LEFT JOIN codex_thread_generations g
          ON g.conversation_id=c.id AND g.generation=c.thread_generation
        WHERE c.id=?`,
  hostCustody: 'SELECT owner_kind,host_custody FROM codex_conversations WHERE id=?',
  threadAcceptances:
    'SELECT command_id AS commandId, attempt, thread_id AS threadId, turn_id AS turnId, generation, ownership_pending AS ownershipPending, accepted_at AS acceptedAt, terminal_conflict AS terminalConflict FROM codex_thread_acceptances WHERE conversation_id=? ORDER BY accepted_at',
  nativeTurnTarget:
    'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
  commandStatus: 'SELECT status FROM codex_commands WHERE conversation_id=? AND id=?',
  // Owner-fence reads (chat admission's primary-source assert and the bootstrap
  // selection fence run these on every synchronous check).
  pendingThreadDispatch: 'SELECT 1 FROM codex_pending_thread_dispatches WHERE conversation_id=?',
  commands:
    'SELECT input,status,attempt FROM codex_commands WHERE conversation_id=? ORDER BY sequence',
  pendingModelSelections: `SELECT json_extract(input,'$.model') AS model,
      json_extract(input,'$.reasoningEffort') AS thinking FROM codex_commands
      WHERE conversation_id=? AND status IN ('queued','running') ORDER BY sequence`,
  nativeExecutionHistory:
    'SELECT native_execution_history FROM codex_commands WHERE conversation_id=? AND id=?',
  latestStartedCommand: `SELECT id,status,attempt,native_turns FROM codex_commands
      WHERE conversation_id=? AND status!='queued' ORDER BY sequence DESC LIMIT 1`,
  pendingNativeHostTool: `SELECT t.command_id AS commandId,
        t.turn_id AS turnId,t.tool_name AS toolName,t.request_hash AS requestHash,
        t.result_content AS resultContent,t.result_is_error AS resultIsError,c.attempt
        FROM codex_tools t JOIN codex_commands c
        ON c.conversation_id=t.conversation_id AND c.id=t.command_id
        WHERE t.conversation_id=? AND t.call_id=? AND c.status='running'`,
} as const;

type LiveThreadEvent = {
  phase: 'dispatch' | 'reject' | 'accept' | 'complete';
  thread: string;
  commandId?: string;
  attempt?: number;
  turn?: string;
  before?: unknown;
};
// These existing ledgers contradict a live owner's never-submitted witness.
// Command-owned evidence includes historical attempts and capacity source use.
const PreDispatchConflictSql = `EXISTS (
  SELECT 1 FROM codex_thread_acceptances WHERE conversation_id=c.conversation_id AND command_id=c.id
  UNION ALL SELECT 1 FROM codex_capacity_native_acks WHERE conversation_id=c.conversation_id AND command_id=c.id
  UNION ALL SELECT 1 FROM codex_capacity_continuations WHERE conversation_id=c.conversation_id AND (command_id=c.id OR source_command_id=c.id)
  UNION ALL SELECT 1 FROM codex_tools WHERE conversation_id=c.conversation_id AND command_id=c.id
  UNION ALL SELECT 1 FROM codex_pending_thread_dispatches WHERE conversation_id=c.conversation_id AND command_id=c.id
)`;
const PreDispatchCapacitySql = `(SELECT data FROM codex_capacity_recoveries WHERE conversation_id=c.conversation_id)`;
const PreDispatchCandidateSql = `(c.pre_dispatch_failure=1 AND (c.status='queued' OR (c.status='failed' AND c.attempt=1)))`;
const PreDispatchEvidenceSql = `c.id,c.status,c.attempt,c.native_turns,c.native_execution_history,
  c.pre_dispatch_failure,c.completion_phases,${PreDispatchConflictSql} AS dispatch_conflict,
  ${PreDispatchCapacitySql} AS capacity_recovery`;
const PreDispatchCandidateEvidenceSql = `c.id,c.status,c.attempt,c.native_turns,c.pre_dispatch_failure,
  CASE WHEN ${PreDispatchCandidateSql} THEN c.native_execution_history END AS native_execution_history,
  CASE WHEN ${PreDispatchCandidateSql} THEN c.completion_phases END AS completion_phases,
  CASE WHEN ${PreDispatchCandidateSql} THEN c.input END AS input,
  CASE WHEN ${PreDispatchCandidateSql} THEN ${PreDispatchConflictSql} ELSE 1 END AS dispatch_conflict,
  CASE WHEN ${PreDispatchCandidateSql} THEN ${PreDispatchCapacitySql} END AS capacity_recovery`;
type PreDispatchEvidence = {
  id: string;
  status: string;
  attempt: number;
  pre_dispatch_failure: number;
  native_turns: string | null;
  native_execution_history: string | null;
  completion_phases: string | null;
  input: string | null;
  dispatch_conflict: number;
  capacity_recovery: string | null;
};
/** Private server-owned database. A single owning server calls recoverAtStartup before accepting work. */
export class CodexConversationStore {
  readonly subagents: CodexSubagentStore;
  private readonly effectSettlements: CodexEffectSettlements;
  private readonly db: Database.Database;
  private liveThreadStoreClosed = false;
  private readonly liveThreadObservers = new Map<string, Set<(event: LiveThreadEvent) => void>>();
  private notifyLiveThreadOwners(id: string, event: LiveThreadEvent): void {
    for (const observe of this.liveThreadObservers.get(id) ?? []) observe(event);
  }
  private readonly preparedQueueFences = new WeakMap<object, string>();
  private readonly hotReadStatements = new Map<keyof typeof hotReadSql, Database.Statement>();
  private hotReadStatement(name: keyof typeof hotReadSql): Database.Statement {
    let statement = this.hotReadStatements.get(name);
    if (!statement) {
      statement = this.db.prepare(hotReadSql[name]);
      this.hotReadStatements.set(name, statement);
    }
    return statement;
  }
  constructor(
    path: string,
    private readonly ownership: {
      requireOwner?: boolean;
      observation?: true;
      maintenance?: { assertOffline(): void };
    } = {},
  ) {
    if (ownership.maintenance || ownership.observation) {
      ownership.maintenance?.assertOffline();
      this.db = new Database(path, { fileMustExist: true, readonly: !!ownership.observation });
      this.db.pragma('synchronous = FULL');
      this.db.pragma('foreign_keys = ON');
      this.subagents = new CodexSubagentStore(this.db, false);
      this.effectSettlements = new CodexEffectSettlements(this.db, false);
      return;
    }
    closeSync(openSync(path, 'a', 0o600));
    chmodSync(path, 0o600);
    this.db = new Database(path);
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.subagents = new CodexSubagentStore(this.db);
    this.effectSettlements = new CodexEffectSettlements(this.db, true);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS codex_runtime_migrations (conversation_id TEXT PRIMARY KEY, binding TEXT NOT NULL, generation INTEGER NOT NULL, data TEXT NOT NULL)',
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_workspace_transitions (
      source_key TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, source TEXT NOT NULL,
      transition_id TEXT, state TEXT NOT NULL CHECK(state IN ('holding','waiting','adopted')),
      from_cwd TEXT NOT NULL, to_cwd TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS codex_workspace_transition_hold
      ON codex_workspace_transitions(conversation_id) WHERE state IN ('holding','waiting');`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_conversations (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, cwd TEXT NOT NULL, thread_id TEXT,
      thread_generation INTEGER NOT NULL DEFAULT 0,
      recovery INTEGER NOT NULL DEFAULT 0,
      recovery_strategy TEXT NOT NULL DEFAULT 'resume',
      web_search_grant TEXT NOT NULL DEFAULT 'unresolved',
      web_search_grant_revision INTEGER NOT NULL DEFAULT 0,
      web_search_grant_updated_at INTEGER,
      tool_surface_revision TEXT,
      rollover_context TEXT);
      CREATE TABLE IF NOT EXISTS codex_commands (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),
        id TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL,
        recovery_acknowledged INTEGER NOT NULL DEFAULT 0, retry_not_before INTEGER,
        retryable INTEGER, ambiguous INTEGER, attempt INTEGER NOT NULL DEFAULT 1, native_turns TEXT, native_execution_history TEXT,
        pre_dispatch_failure INTEGER NOT NULL DEFAULT 0,
        UNIQUE(conversation_id,id));
      CREATE TABLE IF NOT EXISTS codex_tools (
        conversation_id TEXT NOT NULL, command_id TEXT NOT NULL, call_id TEXT NOT NULL,
        turn_id TEXT, tool_name TEXT, request_hash TEXT, result_content TEXT, result_is_error INTEGER, result_content_items TEXT,
        PRIMARY KEY(conversation_id,call_id),
        FOREIGN KEY(conversation_id,command_id) REFERENCES codex_commands(conversation_id,id));
      CREATE INDEX IF NOT EXISTS codex_commands_queue_status ON codex_commands(conversation_id,status,sequence);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_tool_failures (
      conversation_id TEXT NOT NULL, command_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      call_id TEXT NOT NULL, target TEXT NOT NULL, failure TEXT NOT NULL, origin TEXT NOT NULL,
      PRIMARY KEY(conversation_id,command_id,attempt,call_id),
      FOREIGN KEY(conversation_id,command_id) REFERENCES codex_commands(conversation_id,id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_tool_failure_suppressions (
      conversation_id TEXT NOT NULL, command_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      target TEXT NOT NULL, PRIMARY KEY(conversation_id,command_id,attempt),
      FOREIGN KEY(conversation_id,command_id) REFERENCES codex_commands(conversation_id,id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_steering (
      conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),
      request_id TEXT NOT NULL, input TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY(conversation_id,request_id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_tool_outputs (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),
      output_id TEXT NOT NULL UNIQUE, tool_name TEXT NOT NULL, source_scope TEXT NOT NULL, content TEXT NOT NULL,
      created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS codex_tool_outputs_owner ON codex_tool_outputs(conversation_id,sequence);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_thread_acceptances (
      conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),
      command_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, generation INTEGER NOT NULL,
      ownership_pending INTEGER NOT NULL, accepted_at INTEGER NOT NULL, terminal_conflict INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(conversation_id,command_id,attempt));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_pending_thread_dispatches (
      conversation_id TEXT PRIMARY KEY REFERENCES codex_conversations(id),
      parent_thread_id TEXT, thread_id TEXT NOT NULL,
      command_id TEXT NOT NULL, attempt INTEGER NOT NULL, parent_generation INTEGER);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_startup_reservations (
      conversation_id TEXT PRIMARY KEY REFERENCES codex_conversations(id),
      phase TEXT NOT NULL CHECK(phase IN ('provisioning','provider_initializing')));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_knowledge_adoptions (
      conversation_id TEXT NOT NULL, command_id TEXT NOT NULL,
      attempt INTEGER NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      selection TEXT NOT NULL, accepted_at INTEGER NOT NULL,
      PRIMARY KEY(conversation_id, command_id, attempt),
      FOREIGN KEY(conversation_id, command_id) REFERENCES codex_commands(conversation_id,id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_agent_context_adoptions (
      conversation_id TEXT NOT NULL, command_id TEXT NOT NULL,
      attempt INTEGER NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      selection TEXT NOT NULL, accepted_at INTEGER NOT NULL,
      PRIMARY KEY(conversation_id, command_id, attempt),
      FOREIGN KEY(conversation_id, command_id) REFERENCES codex_commands(conversation_id,id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_capacity_native_acks (
      conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),command_id TEXT NOT NULL,attempt INTEGER NOT NULL,
      thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,generation INTEGER NOT NULL,accepted_at INTEGER NOT NULL,
      PRIMARY KEY(conversation_id,command_id,attempt),FOREIGN KEY(conversation_id,command_id) REFERENCES codex_commands(conversation_id,id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_capacity_recoveries (
      conversation_id TEXT PRIMARY KEY REFERENCES codex_conversations(id),data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_capacity_continuations (
      conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),command_id TEXT NOT NULL,
      source_command_id TEXT NOT NULL,recovery_id TEXT NOT NULL,ordinal INTEGER NOT NULL,
      thread_id TEXT NOT NULL,turn_id TEXT,dispatched INTEGER NOT NULL,terminal TEXT,
      PRIMARY KEY(conversation_id,command_id),FOREIGN KEY(conversation_id,command_id) REFERENCES codex_commands(conversation_id,id));`);
    this.db.transaction(() => {
      const toolColumns = this.db.prepare('PRAGMA table_info(codex_tools)').all() as Array<{
        name: string;
      }>;
      for (const [name, type] of [
        ['turn_id', 'TEXT'],
        ['tool_name', 'TEXT'],
        ['request_hash', 'TEXT'],
        ['result_content', 'TEXT'],
        ['result_is_error', 'INTEGER'],
        ['result_content_items', 'TEXT'],
        ['result_effect_outcome', 'TEXT'],
      ] as const)
        if (!toolColumns.some((column) => column.name === name))
          this.db.exec(`ALTER TABLE codex_tools ADD COLUMN ${name} ${type}`);
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS codex_tools_command_identity ON codex_tools(conversation_id,command_id,turn_id,tool_name)',
      );
      const conversationColumns = this.db
        .prepare('PRAGMA table_info(codex_conversations)')
        .all() as Array<{ name: string }>;
      if (!conversationColumns.some((column) => column.name === 'openshell_custody'))
        this.db.exec('ALTER TABLE codex_conversations ADD COLUMN openshell_custody TEXT');
      if (!conversationColumns.some((column) => column.name === 'host_custody'))
        this.db.exec('ALTER TABLE codex_conversations ADD COLUMN host_custody TEXT');
      if (!conversationColumns.some((column) => column.name === 'host_bundle_upgrade'))
        this.db.exec('ALTER TABLE codex_conversations ADD COLUMN host_bundle_upgrade TEXT');
      if (!conversationColumns.some((column) => column.name === 'artifact_runtime'))
        this.db.exec('ALTER TABLE codex_conversations ADD COLUMN artifact_runtime TEXT');
      if (!conversationColumns.some((column) => column.name === 'owner_kind'))
        this.db.exec(
          "ALTER TABLE codex_conversations ADD COLUMN owner_kind TEXT CHECK(owner_kind IN ('ordinary','symposium'))",
        );
      if (!conversationColumns.some((column) => column.name === 'thread_generation'))
        this.db.exec(
          'ALTER TABLE codex_conversations ADD COLUMN thread_generation INTEGER NOT NULL DEFAULT 0',
        );
      if (!conversationColumns.some((column) => column.name === 'automatic_recovery'))
        this.db.exec(
          'ALTER TABLE codex_conversations ADD COLUMN automatic_recovery INTEGER NOT NULL DEFAULT 0',
        );
      const addsRecoveryStrategy = !conversationColumns.some(
        (column) => column.name === 'recovery_strategy',
      );
      if (addsRecoveryStrategy)
        this.db.exec(
          "ALTER TABLE codex_conversations ADD COLUMN recovery_strategy TEXT NOT NULL DEFAULT 'resume'",
        );
      if (!conversationColumns.some((column) => column.name === 'web_search_grant'))
        this.db.exec(
          "ALTER TABLE codex_conversations ADD COLUMN web_search_grant TEXT NOT NULL DEFAULT 'unresolved'",
        );
      if (!conversationColumns.some((column) => column.name === 'web_search_grant_revision'))
        this.db.exec(
          'ALTER TABLE codex_conversations ADD COLUMN web_search_grant_revision INTEGER NOT NULL DEFAULT 0',
        );
      if (!conversationColumns.some((column) => column.name === 'web_search_grant_updated_at'))
        this.db.exec(
          'ALTER TABLE codex_conversations ADD COLUMN web_search_grant_updated_at INTEGER',
        );
      if (!conversationColumns.some((column) => column.name === 'tool_surface_revision'))
        this.db.exec('ALTER TABLE codex_conversations ADD COLUMN tool_surface_revision TEXT');
      if (!conversationColumns.some((column) => column.name === 'rollover_context'))
        this.db.exec('ALTER TABLE codex_conversations ADD COLUMN rollover_context TEXT');
      this.db.exec(`CREATE TABLE IF NOT EXISTS codex_thread_generations (
        conversation_id TEXT NOT NULL REFERENCES codex_conversations(id),
        generation INTEGER NOT NULL,
        thread_id TEXT NOT NULL,
        parent_thread_id TEXT,
        reason TEXT NOT NULL,
        last_completed_turn_id TEXT,
        created_at INTEGER NOT NULL,
        retired_at INTEGER,
        PRIMARY KEY(conversation_id,generation),
        UNIQUE(conversation_id,thread_id));
        INSERT OR IGNORE INTO codex_thread_generations(
          conversation_id,generation,thread_id,parent_thread_id,reason,created_at)
        SELECT id,thread_generation,thread_id,NULL,'legacy',unixepoch('now') * 1000
        FROM codex_conversations WHERE thread_id IS NOT NULL;`);
      const columns = this.db.prepare('PRAGMA table_info(codex_commands)').all() as Array<{
        name: string;
      }>;
      // Absence of old ACK/history is not proof that an old request was never
      // submitted. Only the current execution owner may record this witness.
      if (!columns.some((column) => column.name === 'pre_dispatch_failure'))
        this.db.exec(
          'ALTER TABLE codex_commands ADD COLUMN pre_dispatch_failure INTEGER NOT NULL DEFAULT 0',
        );
      if (!columns.some((column) => column.name === 'recovery_acknowledged')) {
        this.db.exec(
          'ALTER TABLE codex_commands ADD COLUMN recovery_acknowledged INTEGER NOT NULL DEFAULT 0',
        );
        // Before this column existed, a cleared conversation recovery flag was
        // the only durable evidence that its interrupted work was acknowledged.
        // Keep recovery=1 rows conservative because their individual history is
        // ambiguous until the user acknowledges it after this upgrade.
        this.db.exec(`UPDATE codex_commands
          SET recovery_acknowledged=1
          WHERE status IN ('interrupted','failed')
            AND conversation_id IN (SELECT id FROM codex_conversations WHERE recovery=0)`);
      }
      if (!columns.some((column) => column.name === 'retry_not_before'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN retry_not_before INTEGER');
      if (!columns.some((column) => column.name === 'retryable'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN retryable INTEGER');
      if (!columns.some((column) => column.name === 'ambiguous'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN ambiguous INTEGER');
      if (!columns.some((column) => column.name === 'original_input'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN original_input TEXT');
      if (!columns.some((column) => column.name === 'attempt'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1');
      if (!columns.some((column) => column.name === 'native_turns'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN native_turns TEXT');
      if (!columns.some((column) => column.name === 'native_execution_history'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN native_execution_history TEXT');
      if (!columns.some((column) => column.name === 'transport_diagnostic'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN transport_diagnostic TEXT');
      if (!columns.some((column) => column.name === 'completion_phases'))
        this.db.exec('ALTER TABLE codex_commands ADD COLUMN completion_phases TEXT');
      const pendingColumns = this.db
        .prepare('PRAGMA table_info(codex_pending_thread_dispatches)')
        .all() as Array<{ name: string }>;
      if (!pendingColumns.some((column) => column.name === 'parent_generation'))
        this.db.exec(
          'ALTER TABLE codex_pending_thread_dispatches ADD COLUMN parent_generation INTEGER',
        );
      // Legacy recovery rows could not persist a failure class. A failed (not
      // merely interrupted) active command is the conservative signal that the
      // provider thread, rather than only its process transport, needs a new
      // generation before more user intent is admitted.
      if (addsRecoveryStrategy)
        this.db.exec(`UPDATE codex_conversations SET recovery_strategy='fork'
          WHERE recovery=1 AND id IN (
            SELECT conversation_id FROM codex_commands
            WHERE status='failed' AND recovery_acknowledged=0
          )`);
    })();
  }
  private key(b: AccountBinding) {
    return codexStoredAccountKey(b);
  }
  /** Presence is metadata only; callers still need exact native account/custody. */
  hasConversation(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM codex_conversations WHERE id=?').get(id));
  }
  /** Existing native ACK history also covers workers started before dispatch
   * boundary events were added. Queue/claim/thread creation alone prove no turn. */
  hasAcceptedProviderTurn(id: string, binding: AccountBinding): boolean {
    if (!this.hasConversation(id)) return false;
    this.read(id, binding);
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM codex_capacity_native_acks WHERE conversation_id=? LIMIT 1')
        .get(id),
    );
  }
  acceptedProviderTurnForCommand(
    id: string,
    binding: AccountBinding,
    commandId: string,
    expectedPrompt?: string,
  ) {
    this.read(id, binding);
    return this.db
      .prepare(
        `SELECT a.thread_id AS threadId,a.turn_id AS turnId FROM codex_capacity_native_acks a
         JOIN codex_commands c ON c.conversation_id=a.conversation_id AND c.id=a.command_id
         WHERE a.conversation_id=? AND a.command_id=?
         AND (? IS NULL OR (json_extract(c.input,'$.prompt')=? AND COALESCE(json_extract(c.input,'$.intent'),json_extract(c.input,'$.prompt'))=?))
         ORDER BY a.attempt DESC LIMIT 1`,
      )
      .get(
        id,
        commandId,
        expectedPrompt ?? null,
        expectedPrompt ?? null,
        expectedPrompt ?? null,
      ) as { threadId: string; turnId: string } | undefined;
  }
  read(id: string, b: AccountBinding): Conversation {
    const row = this.hotReadStatement('conversation').get(id) as
      (Conversation & { binding: string }) | undefined;
    if (!row || row.binding !== this.key(b))
      throw new Error('Codex conversation binding unavailable or changed');
    return {
      conversationId: row.conversationId,
      cwd: row.cwd,
      threadId: row.threadId,
      threadGeneration: row.threadGeneration,
      lastCompletedTurnId: row.lastCompletedTurnId,
      recovery: row.recovery,
      recoveryStrategy: row.recoveryStrategy,
      webSearchGrant: WebSearchGrantSchema.parse(row.webSearchGrant),
      webSearchGrantRevision: row.webSearchGrantRevision,
      webSearchGrantUpdatedAt: row.webSearchGrantUpdatedAt,
      toolSurfaceRevision: row.toolSurfaceRevision,
      rolloverContext: row.rolloverContext,
    };
  }
  /** Acknowledged provider context, distinct from selection or successful file upload. */
  recordAgentContextAdoption(
    id: string,
    binding: AccountBinding,
    commandId: string,
    threadId: string,
    turnId: string,
    selection: AgentContextAdoptionSelection,
  ): void {
    const encoded = JSON.stringify(AgentContextAdoption.parse(selection));
    this.db.transaction(() => {
      const state = this.read(id, binding);
      const command = this.commands(id, binding).find((entry) => entry.id === commandId);
      if (state.threadId !== threadId || command?.status !== 'running')
        throw Error('Agent context adoption requires the running provider thread');
      const native = this.db
        .prepare(
          'SELECT thread_id,turn_id,generation FROM codex_capacity_native_acks WHERE conversation_id=? AND command_id=? AND attempt=?',
        )
        .get(id, commandId, command.attempt) as
        { thread_id: string; turn_id: string; generation: number } | undefined;
      if (
        !native ||
        native.thread_id !== threadId ||
        native.turn_id !== turnId ||
        native.generation !== state.threadGeneration
      )
        throw Error('Agent context adoption requires the exact native acknowledgement');
      const previous = this.db
        .prepare(
          'SELECT thread_id,turn_id,selection FROM codex_agent_context_adoptions WHERE conversation_id=? AND command_id=? AND attempt=?',
        )
        .get(id, commandId, command.attempt) as
        { thread_id: string; turn_id: string; selection: string } | undefined;
      if (previous) {
        if (
          previous.thread_id !== threadId ||
          previous.turn_id !== turnId ||
          previous.selection !== encoded
        )
          throw Error('Conflicting agent context adoption');
        return;
      }
      this.db
        .prepare('INSERT INTO codex_agent_context_adoptions VALUES (?,?,?,?,?,?,?)')
        .run(id, commandId, command.attempt, threadId, turnId, encoded, Date.now());
    })();
  }
  agentContextAdoptions(id: string, binding: AccountBinding) {
    this.read(id, binding);
    return (
      this.db
        .prepare(
          'SELECT command_id AS commandId,attempt,thread_id AS threadId,turn_id AS turnId,selection,accepted_at AS acceptedAt FROM codex_agent_context_adoptions WHERE conversation_id=? ORDER BY accepted_at,command_id,attempt',
        )
        .all(id) as {
        commandId: string;
        attempt: number;
        threadId: string;
        turnId: string;
        selection: string;
        acceptedAt: number;
      }[]
    ).map((row) => ({ ...row, selection: AgentContextAdoption.parse(JSON.parse(row.selection)) }));
  }
  recordKnowledgeAdoption(
    id: string,
    binding: AccountBinding,
    commandId: string,
    threadId: string,
    turnId: string,
    selection: KnowledgeAdoptionSelection,
  ): void {
    const encoded = JSON.stringify(KnowledgeAdoption.parse(selection));
    RuntimeString.parse(threadId);
    RuntimeString.parse(turnId);
    this.db.transaction(() => {
      if (this.read(id, binding).threadId !== threadId)
        throw new Error('Knowledge adoption provider thread differs');
      const command = this.commands(id, binding).find((entry) => entry.id === commandId);
      if (!command || command.status !== 'running')
        throw new Error('Knowledge adoption requires a running command');
      const previous = this.db
        .prepare(
          'SELECT thread_id,turn_id,selection FROM codex_knowledge_adoptions WHERE conversation_id=? AND command_id=? AND attempt=?',
        )
        .get(id, commandId, command.attempt) as
        { thread_id: string; turn_id: string; selection: string } | undefined;
      if (previous) {
        if (
          previous.thread_id !== threadId ||
          previous.turn_id !== turnId ||
          previous.selection !== encoded
        )
          throw new Error('Conflicting knowledge adoption');
        return;
      }
      this.db
        .prepare('INSERT INTO codex_knowledge_adoptions VALUES (?,?,?,?,?,?,?)')
        .run(id, commandId, command.attempt, threadId, turnId, encoded, Date.now());
    })();
  }
  knowledgeAdoptions(id: string, binding: AccountBinding) {
    this.read(id, binding);
    const rows = this.db
      .prepare(
        'SELECT command_id AS commandId,attempt,thread_id AS threadId,turn_id AS turnId,selection,accepted_at AS acceptedAt FROM codex_knowledge_adoptions WHERE conversation_id=? ORDER BY accepted_at,command_id,attempt',
      )
      .all(id) as {
      commandId: string;
      attempt: number;
      threadId: string;
      turnId: string;
      selection: string;
      acceptedAt: number;
    }[];
    return rows.map((row) => ({
      ...row,
      selection: KnowledgeAdoption.parse(JSON.parse(row.selection)),
    }));
  }

  /** Private account-bound routing; never infer a sandbox from conversation IDs. */
  readOpenShellCustody(id: string, binding: AccountBinding): OpenShellCodexCustody | null {
    this.read(id, binding);
    const row = this.db
      .prepare('SELECT owner_kind,openshell_custody FROM codex_conversations WHERE id=?')
      .get(id) as { owner_kind: string | null; openshell_custody: string | null };
    if (row.owner_kind !== 'ordinary') throw new Error('OpenShell Codex custody owner unavailable');
    return row.openshell_custody === null
      ? null
      : OpenShellCodexCustodySchema.parse(JSON.parse(row.openshell_custody));
  }
  setOpenShellCustody(id: string, binding: AccountBinding, raw: unknown): void {
    const snapshot = OpenShellCodexCustodySchema.parse(raw);
    this.db
      .transaction(() => {
        const conversation = this.read(id, binding);
        const previous = this.readOpenShellCustody(id, binding);
        if (previous) {
          if (!isDeepStrictEqual(previous, snapshot))
            throw new Error('OpenShell Codex custody cannot be replaced');
          return;
        }
        if (
          conversation.threadId ||
          this.commands(id, binding).length ||
          this.readHostCustody(id, binding)
        )
          throw new Error('Legacy Codex history has no OpenShell custody authority');
        const changed = this.db
          .prepare(
            'UPDATE codex_conversations SET openshell_custody=? WHERE id=? AND openshell_custody IS NULL',
          )
          .run(JSON.stringify(snapshot), id).changes;
        if (changed !== 1) throw new Error('OpenShell Codex custody changed concurrently');
      })
      .immediate();
  }
  readHostCustody(id: string, binding: AccountBinding): HostCodexCustody | null {
    this.read(id, binding);
    const row = this.hotReadStatement('hostCustody').get(id) as {
      owner_kind: string | null;
      host_custody: string | null;
    };
    if (row.owner_kind !== 'ordinary') throw new Error('Host Codex custody owner unavailable');
    return row.host_custody === null
      ? null
      : HostCodexCustodySchema.parse(JSON.parse(row.host_custody));
  }
  /** Exact write before native thread effects. Legacy provider history cannot
   * acquire invented physical or operator custody retroactively.
   */
  setHostCustody(id: string, binding: AccountBinding, raw: unknown): void {
    const snapshot = HostCodexCustodySchema.parse(raw);
    this.db
      .transaction(() => {
        const conversation = this.read(id, binding);
        const previous = this.readHostCustody(id, binding);
        if (previous) {
          if (!isDeepStrictEqual(previous, snapshot)) {
            const { codeModeHost, ...originalExecutable } = snapshot.executable;
            const journal = this.hostBundleUpgrade(id, binding);
            const companionPlan =
              codeModeHost && (({ ownedIdentity: _owned, ...plan }) => plan)(codeModeHost);
            // A reviewed cold bootstrap can complete the runtime distribution.
            // This never replaces an owner, credential, main binary or history,
            // and cannot repair unknown/running work by adopting another bundle.
            if (
              previous.executable.codeModeHost ||
              !journal ||
              !isDeepStrictEqual(journal.custody, previous) ||
              !isDeepStrictEqual(journal.plan, companionPlan) ||
              !codeModeHost ||
              this.hasRunningCommand(id, binding) ||
              !isDeepStrictEqual({ ...snapshot, executable: originalExecutable }, previous) ||
              codeModeHost.path !==
                join(dirname(previous.executable.path), 'codex-code-mode-host') ||
              codeModeHost.source !==
                join(dirname(previous.executable.source), 'codex-code-mode-host') ||
              !isDeepStrictEqual(
                codeModeHost.sourceDirectory,
                previous.executable.sourceDirectory,
              ) ||
              !isDeepStrictEqual(codeModeHost.ownedDirectory, previous.executable.ownedDirectory)
            )
              throw new Error('Host Codex custody cannot be replaced');
            this.db
              .prepare('UPDATE codex_conversations SET host_custody=? WHERE id=?')
              .run(JSON.stringify(snapshot), id);
          }
          return;
        }
        if (conversation.threadId || this.commands(id, binding).length)
          throw new Error('Legacy Codex history has no host custody authority');
        const changed = this.db
          .prepare(
            'UPDATE codex_conversations SET host_custody=? WHERE id=? AND host_custody IS NULL',
          )
          .run(JSON.stringify(snapshot), id).changes;
        if (changed !== 1) throw new Error('Host Codex custody changed concurrently');
      })
      .immediate();
  }
  /** Explicit offline login maintenance never acknowledges command effects. */
  reauthorizeHostLogin(
    id: string,
    binding: AccountBinding,
    operation: HostCodexLoginReauthorization,
    approvedOperationId: string,
  ) {
    return reauthorizeHostLoginStore(this.db, id, binding, operation, approvedOperationId, {
      read: () => this.read(id, binding),
      custody: () => this.readHostCustody(id, binding),
      hasRunningCommand: () => this.hasRunningCommand(id, binding),
      assertNoPendingThreadDispatch: () => this.assertNoPendingThreadDispatch(id, binding),
      assertNoPendingThreadOwnership: () => this.assertNoPendingThreadOwnership(id, binding),
    });
  }
  hostLoginReauthorizations(id: string, binding: AccountBinding) {
    this.read(id, binding);
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_login_reauthorizations'",
        )
        .get()
    )
      return [];
    return this.db
      .prepare(
        'SELECT operation_id AS operationId,created_at AS createdAt,completed_at AS completedAt FROM codex_login_reauthorizations WHERE conversation_id=? ORDER BY created_at',
      )
      .all(id);
  }
  private hostBundleUpgrade(id: string, binding: AccountBinding) {
    this.read(id, binding);
    const row = this.db
      .prepare('SELECT host_bundle_upgrade FROM codex_conversations WHERE id=?')
      .get(id) as { host_bundle_upgrade: string | null };
    return row.host_bundle_upgrade === null
      ? undefined
      : HostBundleUpgrade.parse(JSON.parse(row.host_bundle_upgrade));
  }
  /** Durable intent precedes every companion file effect. No native launch or
   * provider await occurs before completion CAS commits. Interrupted copies can
   * be rebuilt only under this exact original custody/source/home journal.
   */
  completeHostRuntimeBundle(
    id: string,
    binding: AccountBinding,
    raw: HostCodexCustody,
    executable: FrozenHostCodexExecutable,
  ): void {
    const custody = HostCodexCustodySchema.parse(raw);
    const plan = executable.companionUpgradePlan();
    if (
      !plan ||
      custody.executable.codeModeHost ||
      !isDeepStrictEqual(executable.custodySnapshot(), custody.executable)
    )
      throw Error('Original host bundle upgrade required');
    const intended = HostBundleUpgrade.parse({ version: 1, custody, plan });
    this.db
      .transaction(() => {
        if (
          !isDeepStrictEqual(this.readHostCustody(id, binding), custody) ||
          this.hasRunningCommand(id, binding)
        )
          throw Error('Original host bundle upgrade required');
        this.assertNoPendingThreadDispatch(id, binding);
        this.assertNoPendingThreadOwnership(id, binding);
        const previous = this.hostBundleUpgrade(id, binding);
        if (previous) {
          if (!isDeepStrictEqual(previous, intended)) throw Error('Host bundle upgrade changed');
        } else {
          if (lstatSync(plan.path, { throwIfNoEntry: false }))
            throw Error('Unexplained host bundle artifact');
          this.db
            .prepare('UPDATE codex_conversations SET host_bundle_upgrade=? WHERE id=?')
            .run(JSON.stringify(intended), id);
        }
      })
      .immediate();
    executable.completeRuntimeBundle(plan);
    this.db
      .transaction(() => {
        if (
          !isDeepStrictEqual(this.hostBundleUpgrade(id, binding), intended) ||
          !isDeepStrictEqual(this.readHostCustody(id, binding), custody)
        )
          throw Error('Host bundle upgrade changed');
        this.setHostCustody(id, binding, { ...custody, executable: executable.custodySnapshot() });
        this.db
          .prepare('UPDATE codex_conversations SET host_bundle_upgrade=NULL WHERE id=?')
          .run(id);
      })
      .immediate();
  }
  readArtifactRuntime(id: string, binding: AccountBinding): ArtifactRuntime | null {
    this.read(id, binding);
    const row = this.db
      .prepare('SELECT artifact_runtime FROM codex_conversations WHERE id=?')
      .get(id) as { artifact_runtime: string | null };
    return row.artifact_runtime === null
      ? null
      : ArtifactRuntimeSchema.parse(JSON.parse(row.artifact_runtime));
  }
  /** Includes archived owners; returns provenance only, with no route secrets or adoption authority. */
  listSandboxOwnership(): SandboxOwnershipEvidence[] {
    const rows = this.db
      .prepare(
        `SELECT c.id,c.binding,c.owner_kind,c.artifact_runtime,m.data AS migration,m.binding AS migration_binding
      FROM codex_conversations c LEFT JOIN codex_runtime_migrations m ON m.conversation_id=c.id
      WHERE c.artifact_runtime IS NOT NULL OR m.data IS NOT NULL`,
      )
      .all() as Array<{
      id: string;
      binding: string;
      owner_kind: string | null;
      artifact_runtime: string | null;
      migration: string | null;
      migration_binding: string | null;
    }>;
    return rows.flatMap((row) => {
      const binding = z
        .tuple([z.string(), z.string(), z.string(), z.string()])
        .parse(JSON.parse(row.binding));
      const result: SandboxOwnershipEvidence[] = [];
      const add = (raw: unknown, relation: string) => {
        const { runtime } = ArtifactRuntimeSchema.parse(raw);
        result.push({
          conversationId: row.id,
          physicalId: runtime.sandboxId,
          sandboxName: runtime.sandboxName,
          workspace: runtime.workspace,
          gateway: runtime.gateway,
          gatewayEndpoint: runtime.gatewayEndpoint ?? null,
          accountId: binding[0],
          ownerKind: row.owner_kind,
          relation,
        });
      };
      if (row.artifact_runtime) add(JSON.parse(row.artifact_runtime), 'runtime');
      if (row.migration) {
        if (row.migration_binding !== row.binding)
          throw new Error('Runtime migration account binding changed');
        const migration = JSON.parse(row.migration) as RuntimeMigration;
        // Chained history keeps every earlier sandbox owned by this conversation.
        for (const entry of [...(migration.previous ?? []), migration]) {
          add(entry.source, 'migration_source');
          if (entry.candidate) add(entry.candidate, 'migration_candidate');
        }
      }
      return result;
    });
  }
  setArtifactRuntime(id: string, binding: AccountBinding, value: ArtifactRuntime): void {
    this.db.transaction(() => {
      this.read(id, binding);
      // Explicit allowlist prevents later runtime additions from persisting credentials.
      const {
        sandboxName,
        sandboxId,
        resourceVersion,
        created,
        workdir,
        appServerCommand,
        cli,
        gateway,
        workspace,
        gatewayEndpoint,
        gatewayInsecure,
        cliEnvironment,
      } = value.runtime;
      const safe = ArtifactRuntimeSchema.parse({
        runtime: {
          sandboxName,
          sandboxId,
          resourceVersion,
          created,
          workdir,
          appServerCommand,
          cli,
          gateway,
          workspace,
          gatewayEndpoint,
          gatewayInsecure,
          cliEnvironment,
        },
        route: value.route,
      });
      this.db
        .prepare('UPDATE codex_conversations SET artifact_runtime=? WHERE id=?')
        .run(JSON.stringify(safe), id);
    })();
  }
  readRuntimeMigration(id: string, binding: AccountBinding): RuntimeMigration | null {
    this.read(id, binding);
    const row = this.db
      .prepare('SELECT binding,data FROM codex_runtime_migrations WHERE conversation_id=?')
      .get(id) as { binding: string; data: string } | undefined;
    if (!row) return null;
    if (row.binding !== this.key(binding))
      throw new Error('Runtime migration account binding changed');
    return JSON.parse(row.data) as RuntimeMigration;
  }
  hasAmbiguousRuntimeActivity(id: string, binding: AccountBinding): boolean {
    const conversation = this.read(id, binding);
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM codex_commands WHERE conversation_id=? AND (status='running' OR (ambiguous=1 AND recovery_acknowledged=0))",
      )
      .get(id) as { count: number };
    return row.count > 0 || conversation.recoveryStrategy !== 'resume';
  }
  beginRuntimeMigration(id: string, binding: AccountBinding, record: RuntimeMigration) {
    return this.db.transaction(() => {
      const conversation = this.read(id, binding);
      if (
        conversation.threadId !== record.identity.thread ||
        conversation.threadGeneration !== record.threadGeneration
      )
        throw new Error('Runtime migration provider thread changed');
      const owner = this.db
        .prepare('SELECT owner_kind FROM codex_conversations WHERE id=?')
        .get(id) as { owner_kind: string | null };
      if (owner.owner_kind !== 'ordinary')
        throw new Error('Runtime migration requires authoritative ordinary ownership');
      const authoritativeSource = this.readArtifactRuntime(id, binding);
      if (authoritativeSource && !sameArtifactRuntimeIdentity(authoritativeSource, record.source))
        throw new Error('Runtime migration source ownership differs from authoritative mapping');
      if (!authoritativeSource) {
        // Reviewed adapter has observed actual owned image/policy; conversation
        // thread and account profile remain the authority, never labels alone.
        this.setArtifactRuntime(id, binding, record.source);
        record = { ...record, bootstrappedSource: true };
      }
      this.db
        .prepare('INSERT OR IGNORE INTO codex_runtime_migrations VALUES (?,?,?,?)')
        .run(id, this.key(binding), record.generation, JSON.stringify(record));
      return this.readRuntimeMigration(id, binding)!;
    })();
  }
  /** Replace a committed migration with the next generation toward a new target.
   * The committed candidate must still be the authoritative mapping and becomes
   * the new source; the committed record is appended to immutable history. */
  chainRuntimeMigration(
    id: string,
    binding: AccountBinding,
    committedGeneration: number,
    record: RuntimeMigration,
  ) {
    return this.db.transaction(() => {
      const committed = this.readRuntimeMigration(id, binding);
      if (
        !committed ||
        committed.generation !== committedGeneration ||
        committed.phase !== 'committed' ||
        !committed.candidate ||
        record.generation !== committedGeneration + 1 ||
        record.phase !== 'observed' ||
        record.previous !== undefined
      )
        throw new Error('Runtime migration generation changed');
      const conversation = this.read(id, binding);
      if (
        conversation.threadId !== record.identity.thread ||
        conversation.threadGeneration !== record.threadGeneration
      )
        throw new Error('Runtime migration provider thread changed');
      const owner = this.db
        .prepare('SELECT owner_kind FROM codex_conversations WHERE id=?')
        .get(id) as { owner_kind: string | null };
      if (owner.owner_kind !== 'ordinary')
        throw new Error('Runtime migration requires authoritative ordinary ownership');
      // The mapping is legitimately rewritten after commit (model selection,
      // or the ordinary lifecycle recreating the same named candidate from a
      // verified checkpoint), so the source must be the current mapping and
      // keep the committed candidate's sandbox name and routing authority; it
      // need not equal the historical candidate snapshot.
      const authoritative = this.readArtifactRuntime(id, binding);
      const candidate = committed.candidate;
      if (
        !authoritative ||
        !sameArtifactRuntimeIdentity(authoritative, record.source) ||
        authoritative.runtime.sandboxName !== committed.candidateName ||
        authoritative.runtime.workspace !== candidate.runtime.workspace ||
        authoritative.runtime.gateway !== candidate.runtime.gateway ||
        authoritative.runtime.gatewayEndpoint !== candidate.runtime.gatewayEndpoint ||
        authoritative.runtime.workdir !== candidate.runtime.workdir ||
        !sameOpenShellRouteAuthority(authoritative.route, candidate.route)
      )
        throw new Error('Runtime migration source ownership differs from committed candidate');
      const { previous = [], ...history } = committed;
      const next: RuntimeMigration = { ...record, previous: [...previous, history] };
      const update = this.db
        .prepare(
          'UPDATE codex_runtime_migrations SET generation=?,data=? WHERE conversation_id=? AND binding=? AND generation=?',
        )
        .run(next.generation, JSON.stringify(next), id, this.key(binding), committedGeneration);
      if (update.changes !== 1) throw new Error('Runtime migration generation changed');
      return next;
    })();
  }
  repairRejectedRuntimeMigrationName(id: string, binding: AccountBinding, generation: number) {
    return this.db.transaction(() => {
      const current = this.readRuntimeMigration(id, binding);
      if (!current || current.generation !== generation)
        throw new Error('Runtime migration generation changed');
      // Only the legacy CLI's explicit pre-create validation rejection permits
      // a name change. Uncertain creates and existing candidates keep their name.
      if (
        current.phase !== 'blocked' ||
        current.resumePhase !== 'checkpointed' ||
        !current.checkpoint ||
        current.candidate ||
        !/^mitzo-migrate-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
          current.candidateName,
        ) ||
        !/name exceeds\s*\n\s*│ maximum length \(50 > 19\)"\s*$/.test(current.failure ?? '')
      )
        return current;
      const conversation = this.read(id, binding);
      if (
        conversation.threadId !== current.identity.thread ||
        conversation.threadGeneration !== current.threadGeneration ||
        this.hasAmbiguousRuntimeActivity(id, binding) ||
        !sameArtifactRuntimeIdentity(this.readArtifactRuntime(id, binding), current.source)
      )
        throw new Error('Runtime migration source ownership changed before name repair');
      const next = {
        ...current,
        generation: generation + 1,
        phase: 'checkpointed' as const,
        candidateName: `mitzo-${createHash('sha256').update(current.candidateName).digest('hex').slice(0, 12)}`,
        failure: undefined,
        retryable: undefined,
        retryNotBefore: undefined,
        resumePhase: undefined,
      };
      const update = this.db
        .prepare(
          'UPDATE codex_runtime_migrations SET generation=?,data=? WHERE conversation_id=? AND binding=? AND generation=?',
        )
        .run(next.generation, JSON.stringify(next), id, this.key(binding), generation);
      if (update.changes !== 1) throw new Error('Runtime migration generation changed');
      return next;
    })();
  }
  advanceRuntimeMigration(
    id: string,
    binding: AccountBinding,
    generation: number,
    patch: Partial<RuntimeMigration>,
  ) {
    return this.db.transaction(() => {
      const current = this.readRuntimeMigration(id, binding);
      if (!current || current.generation !== generation || current.phase === 'committed')
        throw new Error('Runtime migration generation changed');
      const next = { ...current, ...patch, generation: generation + 1 };
      // Immutable capture origin cannot be replaced by a target image or new thread.
      if (
        Object.prototype.hasOwnProperty.call(patch, 'sourcePolicyAttestation') ||
        patch.identity ||
        patch.source ||
        patch.threadGeneration !== undefined ||
        patch.targetImage ||
        patch.targetPolicy ||
        patch.candidateName ||
        patch.bootstrappedSource !== undefined ||
        Object.prototype.hasOwnProperty.call(patch, 'previous')
      )
        throw new Error('Runtime migration immutable origin changed');
      const update = this.db
        .prepare(
          'UPDATE codex_runtime_migrations SET generation=?,data=? WHERE conversation_id=? AND binding=? AND generation=?',
        )
        .run(next.generation, JSON.stringify(next), id, this.key(binding), generation);
      if (update.changes !== 1) throw new Error('Runtime migration generation changed');
      return next;
    })();
  }
  commitRuntimeMigration(id: string, binding: AccountBinding, generation: number): ArtifactRuntime {
    return this.db.transaction(() => {
      const record = this.readRuntimeMigration(id, binding);
      const conversation = this.read(id, binding);
      if (
        !record ||
        record.generation !== generation ||
        record.phase !== 'restored' ||
        !record.candidate
      )
        throw new Error('Runtime migration is not verified for switch');
      if (
        conversation.threadId !== record.identity.thread ||
        conversation.threadGeneration !== record.threadGeneration ||
        this.hasAmbiguousRuntimeActivity(id, binding)
      )
        throw new Error('Runtime migration provider activity changed before switch');
      if (!sameArtifactRuntimeIdentity(this.readArtifactRuntime(id, binding), record.source))
        throw new Error('Runtime migration source ownership changed before switch');
      this.setArtifactRuntime(id, binding, record.candidate);
      this.advanceRuntimeMigration(id, binding, generation, { phase: 'committed' });
      return this.readArtifactRuntime(id, binding)!;
    })();
  }
  readWebSearchGrant(id: string, b: AccountBinding): PersistedWebSearchGrant {
    const row = this.read(id, b);
    return {
      grant: row.webSearchGrant,
      revision: row.webSearchGrantRevision,
      updatedAt: row.webSearchGrantUpdatedAt,
    };
  }
  setWebSearchGrant(
    id: string,
    b: AccountBinding,
    expectedRevision: number,
    grant: Exclude<WebSearchGrant, 'unresolved'>,
    updatedAt = Date.now(),
  ): PersistedWebSearchGrant {
    this.read(id, b);
    const result = this.db
      .prepare(
        `UPDATE codex_conversations
        SET web_search_grant=?,web_search_grant_revision=web_search_grant_revision+1,
          web_search_grant_updated_at=?
        WHERE id=? AND web_search_grant_revision=?`,
      )
      .run(grant, updatedAt, id, expectedRevision);
    if (result.changes !== 1) throw new Error('Web search grant changed concurrently');
    return this.readWebSearchGrant(id, b);
  }
  create(
    id: string,
    b: AccountBinding,
    cwd: string,
    toolSurfaceRevision: string | null = null,
    ownerKind: 'ordinary' | 'symposium' = 'ordinary',
  ) {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO codex_conversations(id,binding,cwd,tool_surface_revision,owner_kind) VALUES (?,?,?,?,?)',
          )
          .run(id, this.key(b), cwd, toolSurfaceRevision, ownerKind);
        if (this.read(id, b).cwd !== cwd) throw new Error('Codex conversation workspace changed');
        const row = this.db
          .prepare('SELECT owner_kind FROM codex_conversations WHERE id=?')
          .get(id) as { owner_kind: string | null };
        if (
          (row.owner_kind === null && this.ownership.requireOwner) ||
          (row.owner_kind !== null && row.owner_kind !== ownerKind)
        )
          throw new Error('Codex conversation owner is unavailable or changed');
      })
      .immediate();
  }
  /** Reserve only newly created ledger rows, never infer undispatched legacy history. */
  reserveStartup(id: string, b: AccountBinding, cwd: string) {
    this.db
      .transaction(() => {
        const existing = this.db.prepare('SELECT id FROM codex_conversations WHERE id=?').get(id);
        this.create(id, b, cwd);
        if (!existing)
          this.db
            .prepare(
              "INSERT INTO codex_startup_reservations(conversation_id,phase) VALUES (?,'provisioning')",
            )
            .run(id);
      })
      .immediate();
  }
  startupNeedsProvisioning(id: string, b: AccountBinding): boolean {
    const conversation = this.read(id, b);
    const row = this.db
      .prepare('SELECT phase FROM codex_startup_reservations WHERE conversation_id=?')
      .get(id) as { phase: string } | undefined;
    if (row?.phase !== 'provisioning') return false;
    this.assertNoPendingThreadDispatch(id, b);
    this.assertNoPendingThreadOwnership(id, b);
    if (conversation.threadId || this.commands(id, b).length || this.readArtifactRuntime(id, b))
      throw new Error('Codex startup reservation conflicts with provider history');
    return true;
  }
  /** A transport-started startup needs an acknowledged thread before normal resume. */
  assertStartupResumeSafe(id: string, b: AccountBinding) {
    const conversation = this.read(id, b);
    const row = this.db
      .prepare('SELECT phase FROM codex_startup_reservations WHERE conversation_id=?')
      .get(id) as { phase: string } | undefined;
    if (row?.phase === 'provider_initializing' && !conversation.threadId)
      throw new Error('Codex startup provider initialization outcome is unverified');
  }
  /** Persist the handoff before any app-server process or provider RPC can start. */
  markStartupProviderInitializing(id: string, b: AccountBinding) {
    this.read(id, b);
    this.db
      .prepare(
        "UPDATE codex_startup_reservations SET phase='provider_initializing' WHERE conversation_id=? AND phase='provisioning'",
      )
      .run(id);
  }
  /** An in-memory evidence fence for one already-qualified live owner. Persisted
   * pending work is never inherited. Only the owner's separately admitted exact
   * running command can explain a later dispatch or acknowledged generation.
   * This observes continuity; it grants no provider, credential or file access. */
  captureLiveThreadOwner(id: string, binding: AccountBinding) {
    const b = structuredClone(binding);
    const initial = this.read(id, b);
    if (!initial.threadId) throw Error('Codex live thread owner requires a retained thread');
    this.assertNoPendingThreadDispatch(id, b);
    this.assertNoPendingThreadOwnership(id, b);
    const generations = () =>
      this.db
        .prepare(
          `SELECT generation,thread_id AS threadId,parent_thread_id AS parentThreadId,
            reason,created_at AS createdAt FROM codex_thread_generations
          WHERE conversation_id=? AND generation>=? ORDER BY generation`,
        )
        .all(id, initial.threadGeneration) as Array<{
        generation: number;
        threadId: string;
        parentThreadId: string | null;
        reason: string;
        createdAt: number;
      }>;
    const baseline = generations();
    if (baseline.length !== 1 || baseline[0].threadId !== initial.threadId)
      throw Error('Codex live thread owner baseline changed');
    const acceptances = () =>
      this.db
        .prepare(
          'SELECT * FROM codex_thread_acceptances WHERE conversation_id=? AND generation>? ORDER BY generation,command_id,attempt',
        )
        .all(id, initial.threadGeneration) as Array<{
        command_id: string;
        attempt: number;
        thread_id: string;
        generation: number;
        turn_id: string;
        ownership_pending: number;
        terminal_conflict: number;
      }>;
    const pending = () =>
      this.db
        .prepare('SELECT * FROM codex_pending_thread_dispatches WHERE conversation_id=?')
        .get(id) as
        | {
            parent_thread_id: string;
            parent_generation: number;
            thread_id: string;
            command_id: string;
            attempt: number;
          }
        | undefined;
    const runningCommand = (commandId: string) =>
      this.db
        .prepare('SELECT id,status,attempt FROM codex_commands WHERE conversation_id=? AND id=?')
        .get(id, commandId) as { id: string; status: string; attempt: number } | undefined;
    const key = (commandId: string, attempt: number) => JSON.stringify([commandId, attempt]);
    const authorized = new Set<string>();
    const dispatched = new Set<string>();
    let expectedRows = baseline;
    let expectedAcceptances = acceptances();
    if (expectedAcceptances.length) throw Error('Codex live thread owner has future acceptance');
    let expectedPending: ReturnType<typeof pending>;
    let disposed = false,
      invalid = false;
    const assertCurrentSync = () => {
      if (disposed || this.liveThreadStoreClosed) throw Error('Codex live thread owner closed');
      const state = this.read(id, b);
      const current = expectedRows.at(-1)!;
      if (
        disposed ||
        invalid ||
        state.threadId !== current.threadId ||
        state.threadGeneration !== current.generation ||
        !isDeepStrictEqual(generations(), expectedRows) ||
        !isDeepStrictEqual(acceptances(), expectedAcceptances) ||
        !isDeepStrictEqual(pending(), expectedPending)
      )
        throw Error('Codex live thread owner evidence changed');
      const ownership = this.db
        .prepare(
          'SELECT * FROM codex_thread_acceptances WHERE conversation_id=? AND ownership_pending=1',
        )
        .all(id);
      if (
        !isDeepStrictEqual(
          ownership,
          expectedAcceptances.filter((row) => row.ownership_pending),
        )
      )
        throw Error('Codex live thread owner pending ownership changed');
      if (expectedPending) {
        const command = runningCommand(expectedPending.command_id);
        if (command?.status !== 'running' || command.attempt !== expectedPending.attempt)
          throw Error('Codex live thread owner dispatch command changed');
      }
    };
    // Only these committed store operations can advance the private expectation.
    // Reading a plausible ledger row can never mint live dispatch/ACK evidence.
    const observe = (event: LiveThreadEvent) => {
      if (disposed || invalid) return;
      try {
        const current = expectedRows.at(-1)!;
        if (event.phase === 'dispatch') {
          const next = pending();
          const commandKey = key(event.commandId!, event.attempt!);
          if (
            expectedPending ||
            !authorized.delete(commandKey) ||
            dispatched.has(commandKey) ||
            !next ||
            next.command_id !== event.commandId ||
            next.attempt !== event.attempt ||
            next.thread_id !== event.thread ||
            next.parent_thread_id !== current.threadId ||
            next.parent_generation !== current.generation ||
            event.thread === current.threadId
          )
            throw Error('Codex live dispatch event changed');
          dispatched.add(commandKey);
          expectedPending = next;
        } else if (event.phase === 'reject') {
          if (!expectedPending || !isDeepStrictEqual(event.before, expectedPending) || pending())
            throw Error('Codex live rejection event changed');
          expectedPending = undefined;
        } else if (event.phase === 'accept') {
          if (!expectedPending || !isDeepStrictEqual(event.before, expectedPending))
            throw Error('Codex live acceptance event changed');
          const rows = generations(),
            receipts = acceptances();
          const row = rows.at(-1)!,
            receipt = receipts.at(-1)!;
          if (
            !isDeepStrictEqual(rows.slice(0, -1), expectedRows) ||
            !isDeepStrictEqual(receipts.slice(0, -1), expectedAcceptances) ||
            row.generation !== current.generation + 1 ||
            row.parentThreadId !== current.threadId ||
            row.threadId !== expectedPending.thread_id ||
            receipt.thread_id !== row.threadId ||
            receipt.command_id !== expectedPending.command_id ||
            receipt.attempt !== expectedPending.attempt ||
            receipt.generation !== row.generation ||
            receipt.turn_id !== event.turn ||
            receipt.ownership_pending !== 1 ||
            receipt.terminal_conflict !== 0 ||
            !['tool_surface_change', 'provider_transport_failure'].includes(row.reason) ||
            pending()
          )
            throw Error('Codex live accepted lineage changed');
          expectedRows = rows;
          expectedAcceptances = receipts;
          expectedPending = undefined;
        } else {
          const index = expectedAcceptances.findIndex(
            (row) => row.ownership_pending && row.thread_id === event.thread,
          );
          if (index < 0 || !isDeepStrictEqual(event.before, expectedAcceptances[index]))
            throw Error('Codex live ownership completion changed');
          expectedAcceptances = expectedAcceptances.map((row, i) =>
            i === index ? { ...row, ownership_pending: 0 } : row,
          );
        }
        assertCurrentSync();
      } catch {
        invalid = true;
      }
    };
    assertCurrentSync();
    const observers =
      this.liveThreadObservers.get(id) ?? new Set<(event: LiveThreadEvent) => void>();
    this.liveThreadObservers.set(id, observers);
    observers.add(observe);
    return Object.freeze({
      assertCurrentSync,
      assertAcceptedCommand: (commandId: string) => {
        assertCurrentSync();
        const command = runningCommand(commandId);
        if (
          !command ||
          (!authorized.has(key(command.id, command.attempt)) &&
            !dispatched.has(key(command.id, command.attempt)))
        )
          throw Error('Codex live thread owner command was not authorized');
        const receipt = this.readNativeExecution(id, b, command);
        const row = this.db
          .prepare('SELECT native_turns FROM codex_commands WHERE conversation_id=? AND id=?')
          .get(id, commandId) as { native_turns: string | null };
        const targets = this.nativeTurns(row.native_turns).filter(
          (turn) => turn.attempt === command.attempt,
        );
        const target = targets.length === 1 ? targets[0] : undefined;
        const current = expectedRows.at(-1)!;
        if (
          receipt?.phase !== 'accepted' ||
          !target ||
          receipt.threadId !== current.threadId ||
          receipt.generation !== current.generation ||
          target.threadId !== receipt.threadId ||
          target.generation !== receipt.generation ||
          target.turnId !== receipt.turnId
        )
          throw Error('Codex live thread owner native acceptance unavailable');
      },
      authorizeDispatch: (commandId: string) => {
        assertCurrentSync();
        if (expectedPending || expectedAcceptances.some((row) => row.ownership_pending))
          throw Error('Codex live thread owner dispatch still pending');
        const command = runningCommand(commandId);
        if (
          command?.status !== 'running' ||
          authorized.has(key(command.id, command.attempt)) ||
          dispatched.has(key(command.id, command.attempt))
        )
          throw Error('Codex live thread owner dispatch command changed');
        authorized.add(key(command.id, command.attempt));
      },
      dispose: () => {
        disposed = true;
        observers.delete(observe);
        if (!observers.size) this.liveThreadObservers.delete(id);
        authorized.clear();
      },
    });
  }

  /** A pre-RPC fence: a lost acknowledgment must never recreate/replay a child. */
  beginThreadReplacementDispatch(
    id: string,
    b: AccountBinding,
    parent: string | undefined,
    thread: string,
    command: CodexCommand,
  ) {
    this.db.transaction(() => {
      const state = this.read(id, b);
      if ((state.threadId ?? undefined) !== parent)
        throw new Error('Codex provider thread generation changed');
      const active = this.commands(id, b).find((c) => c.id === command.id);
      if (active?.status !== 'running' || active.attempt !== command.attempt)
        throw new Error('Codex replacement dispatch command changed');
      this.db
        .prepare(
          'INSERT INTO codex_pending_thread_dispatches(conversation_id,parent_thread_id,thread_id,command_id,attempt,parent_generation) VALUES (?,?,?,?,?,?)',
        )
        .run(id, parent ?? null, thread, command.id, command.attempt, state.threadGeneration);
    })();
    this.notifyLiveThreadOwners(id, {
      phase: 'dispatch',
      thread,
      commandId: command.id,
      attempt: command.attempt,
    });
  }
  assertNoPendingThreadDispatch(id: string, b: AccountBinding) {
    this.read(id, b);
    if (this.hotReadStatement('pendingThreadDispatch').get(id))
      throw new Error('Codex pending provider thread dispatch requires explicit recovery');
  }
  rejectThreadReplacementDispatch(
    id: string,
    b: AccountBinding,
    thread: string,
    command: CodexCommand,
  ) {
    const before = this.db.transaction(() => {
      this.read(id, b);
      const pending = this.db
        .prepare('SELECT * FROM codex_pending_thread_dispatches WHERE conversation_id=?')
        .get(id);
      const deleted = this.db
        .prepare(
          'DELETE FROM codex_pending_thread_dispatches WHERE conversation_id=? AND thread_id=? AND command_id=? AND attempt=?',
        )
        .run(id, thread, command.id, command.attempt);
      if (deleted.changes !== 1) throw new Error('Codex replacement rejection fence changed');
      return pending;
    })();
    this.notifyLiveThreadOwners(id, { phase: 'reject', thread, before });
  }
  acceptThreadReplacement(
    id: string,
    b: AccountBinding,
    parent: string | undefined,
    thread: string,
    command: CodexCommand,
    revision: string,
    context?: string,
    reason: 'tool_surface_change' | 'provider_transport_failure' = 'tool_surface_change',
    turnId?: string,
  ) {
    const before = this.db.transaction(() => {
      if (!turnId) throw new Error('Codex replacement acknowledgment turn is missing');
      const pending = this.db
        .prepare('SELECT * FROM codex_pending_thread_dispatches WHERE conversation_id=?')
        .get(id) as
        | {
            parent_thread_id: string | null;
            thread_id: string;
            command_id: string;
            attempt: number;
          }
        | undefined;
      if (
        !pending ||
        pending.parent_thread_id !== (parent ?? null) ||
        pending.thread_id !== thread ||
        pending.command_id !== command.id ||
        pending.attempt !== command.attempt
      )
        throw new Error('Codex replacement acknowledgment changed');
      const active = this.commands(id, b).find((c) => c.id === command.id);
      if (active?.status !== 'running' || active.attempt !== command.attempt)
        throw new Error('Codex replacement acknowledgment command changed');
      if (parent) this.replaceThread(id, b, parent, thread, reason, undefined, revision, context);
      else this.bindThread(id, b, thread, revision);
      this.db
        .prepare(
          'INSERT INTO codex_thread_acceptances(conversation_id,command_id,attempt,thread_id,turn_id,generation,ownership_pending,accepted_at) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
          id,
          command.id,
          command.attempt,
          thread,
          turnId,
          this.read(id, b).threadGeneration,
          1,
          Date.now(),
        );
      this.db
        .prepare('DELETE FROM codex_pending_thread_dispatches WHERE conversation_id=?')
        .run(id);
      return pending;
    })();
    this.notifyLiveThreadOwners(id, { phase: 'accept', thread, before, turn: turnId });
  }
  readThreadAcceptances(id: string, b: AccountBinding) {
    this.read(id, b);
    const rows = this.hotReadStatement('threadAcceptances').all(id) as Array<{
      commandId: string;
      attempt: number;
      threadId: string;
      turnId: string;
      generation: number;
      ownershipPending: number;
      acceptedAt: number;
      terminalConflict: number;
    }>;
    return rows.map((row) => ({
      ...row,
      ownershipPending: !!row.ownershipPending,
      terminalConflict: !!row.terminalConflict,
    }));
  }
  pendingThreadOwnership(id: string, b: AccountBinding) {
    const current = this.read(id, b);
    const pending = this.readThreadAcceptances(id, b).filter((row) => row.ownershipPending);
    if (!pending.length) return undefined;
    if (pending.some((row) => row.terminalConflict))
      throw new Error(
        'Codex accepted provider turn has conflicting terminal outcomes; inspect recovery',
      );
    if (
      pending.length !== 1 ||
      pending[0].threadId !== current.threadId ||
      pending[0].generation !== current.threadGeneration
    )
      throw new Error('Codex accepted provider thread ownership identity changed');
    return pending[0];
  }
  completeThreadOwnership(id: string, b: AccountBinding, thread: string) {
    const before = this.db.transaction(() => {
      const pending = this.pendingThreadOwnership(id, b);
      if (!pending || pending.threadId !== thread)
        throw new Error('Codex provider thread ownership fence changed');
      const receipt = this.db
        .prepare(
          'SELECT * FROM codex_thread_acceptances WHERE conversation_id=? AND command_id=? AND attempt=?',
        )
        .get(id, pending.commandId, pending.attempt);
      const changed = this.db
        .prepare(
          'UPDATE codex_thread_acceptances SET ownership_pending=0 WHERE conversation_id=? AND command_id=? AND attempt=? AND ownership_pending=1',
        )
        .run(id, pending.commandId, pending.attempt);
      if (changed.changes !== 1) throw new Error('Codex provider thread ownership fence changed');
      return receipt;
    })();
    this.notifyLiveThreadOwners(id, { phase: 'complete', thread, before });
  }
  recordAcceptedThreadConflict(
    id: string,
    b: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    thread: string,
    turn: string,
  ) {
    this.db.transaction(() => {
      const current = this.read(id, b);
      if (current.threadId !== thread)
        throw new Error('Codex accepted provider thread identity changed');
      const updated = this.db
        .prepare(
          'UPDATE codex_thread_acceptances SET terminal_conflict=1,ownership_pending=1 WHERE conversation_id=? AND command_id=? AND attempt=? AND thread_id=? AND turn_id=? AND generation=?',
        )
        .run(id, command.id, command.attempt, thread, turn, current.threadGeneration);
      if (updated.changes !== 1)
        throw new Error('Codex accepted provider terminal conflict differs');
      this.db
        .prepare(
          "UPDATE codex_commands SET status='interrupted',ambiguous=1,recovery_acknowledged=0 WHERE conversation_id=? AND id=? AND attempt=?",
        )
        .run(id, command.id, command.attempt);
      this.db.prepare('UPDATE codex_conversations SET recovery=1 WHERE id=?').run(id);
      this.db
        .prepare(
          'UPDATE codex_thread_generations SET last_completed_turn_id=NULL WHERE conversation_id=? AND generation=? AND last_completed_turn_id=?',
        )
        .run(id, current.threadGeneration, turn);
    })();
  }
  assertNoPendingThreadOwnership(id: string, b: AccountBinding) {
    if (this.pendingThreadOwnership(id, b))
      throw new Error('Codex accepted provider thread ownership requires recovery');
  }
  bindThread(id: string, b: AccountBinding, threadId: string, toolSurfaceRevision?: string) {
    this.db.transaction(() => {
      const current = this.read(id, b);
      if (!threadId || (current.threadId && current.threadId !== threadId))
        throw new Error('Codex provider thread changed');
      this.db
        .prepare(
          'UPDATE codex_conversations SET thread_id=?,tool_surface_revision=COALESCE(?,tool_surface_revision) WHERE id=?',
        )
        .run(threadId, toolSurfaceRevision ?? null, id);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO codex_thread_generations(
            conversation_id,generation,thread_id,parent_thread_id,reason,created_at)
          VALUES (?,?,?,?,?,?)`,
        )
        .run(id, current.threadGeneration, threadId, null, 'initial', Date.now());
    })();
  }
  replaceThread(
    id: string,
    b: AccountBinding,
    expectedThreadId: string,
    threadId: string,
    reason: 'provider_transport_failure' | 'tool_surface_change' | 'attempt_home_change',
    lastCompletedTurnId?: string,
    toolSurfaceRevision?: string,
    rolloverContext?: string,
  ) {
    return this.db.transaction(() => {
      const current = this.read(id, b);
      if (!threadId || threadId === expectedThreadId || current.threadId !== expectedThreadId)
        throw new Error('Codex provider thread generation changed');
      if (this.unsettledCommandEffects(id)?.phase)
        throw Error('Completion phase custody must settle before replacing its native lineage');
      const generation = current.threadGeneration + 1;
      const now = Date.now();
      this.db
        .prepare(
          'UPDATE codex_thread_generations SET retired_at=? WHERE conversation_id=? AND generation=?',
        )
        .run(now, id, current.threadGeneration);
      this.db
        .prepare(
          `INSERT INTO codex_thread_generations(
            conversation_id,generation,thread_id,parent_thread_id,reason,
            last_completed_turn_id,created_at)
          VALUES (?,?,?,?,?,?,?)`,
        )
        .run(id, generation, threadId, expectedThreadId, reason, lastCompletedTurnId ?? null, now);
      this.db
        .prepare(
          `UPDATE codex_conversations
          SET thread_id=?,thread_generation=?,tool_surface_revision=COALESCE(?,tool_surface_revision),
            rollover_context=COALESCE(?,rollover_context)
          WHERE id=?`,
        )
        .run(threadId, generation, toolSurfaceRevision ?? null, rolloverContext ?? null, id);
      return generation;
    })();
  }
  assertAttemptHomeReplacement(
    id: string,
    binding: AccountBinding,
    previous: string,
    next: string,
  ) {
    const current = this.read(id, binding);
    if (current.threadId !== next || !current.rolloverContext?.trim())
      throw new Error('Codex attempt migration lacks retained continuity');
    const rows = this.db
      .prepare(
        `SELECT thread_id, parent_thread_id, reason FROM codex_thread_generations WHERE conversation_id=? ORDER BY generation DESC`,
      )
      .all(id) as Array<{ thread_id: string; parent_thread_id: string | null; reason: string }>;
    let cursor = next;
    for (const row of rows) {
      if (row.thread_id !== cursor) continue;
      if (row.reason !== 'attempt_home_change' || !row.parent_thread_id)
        throw new Error('Codex attempt migration lineage changed');
      cursor = row.parent_thread_id;
      if (cursor === previous) return;
    }
    throw new Error('Codex attempt migration predecessor is unavailable');
  }

  /** Host-owned lineage only; a thread ID supplied by a provider is insufficient. */
  assertToolSurfaceReplacement(
    id: string,
    binding: AccountBinding,
    previous: string,
    next: string,
  ) {
    const current = this.read(id, binding);
    if (current.threadId !== next || !current.rolloverContext?.trim())
      throw new Error('Codex thread migration lacks retained continuity');
    const rows = this.db
      .prepare(
        `SELECT thread_id, parent_thread_id, reason FROM codex_thread_generations
      WHERE conversation_id=? ORDER BY generation DESC`,
      )
      .all(id) as Array<{ thread_id: string; parent_thread_id: string | null; reason: string }>;
    let cursor = next;
    for (const row of rows) {
      if (row.thread_id !== cursor) continue;
      if (row.reason !== 'tool_surface_change' || !row.parent_thread_id)
        throw new Error('Codex thread migration lineage is not a tool refresh');
      cursor = row.parent_thread_id;
      if (cursor === previous) return;
    }
    throw new Error('Codex thread migration predecessor is unavailable');
  }

  clearRolloverContext(id: string, b: AccountBinding, expectedThreadId: string) {
    this.read(id, b);
    this.db
      .prepare('UPDATE codex_conversations SET rollover_context=NULL WHERE id=? AND thread_id=?')
      .run(id, expectedThreadId);
  }
  enqueue(
    id: string,
    b: AccountBinding,
    input: CodexCommandInput,
    supersedeCapacity = false,
    assertCurrent?: (commandId: string) => void,
  ): boolean {
    return this.db.transaction(() => {
      this.read(id, b);
      const data = CommandInput.parse(input);
      if (
        this.db
          .prepare('SELECT 1 FROM codex_steering WHERE conversation_id=? AND request_id=?')
          .get(id, data.id)
      )
        throw Error('Message ID is reserved for a correction');
      const json = JSON.stringify(data);
      const old = this.db
        .prepare(
          'SELECT COALESCE(original_input,input) AS input FROM codex_commands WHERE conversation_id=? AND id=?',
        )
        .get(id, data.id) as { input: string } | undefined;
      if (old) {
        const stored = JSON.parse(old.input) as Record<string, unknown>;
        const oldInput = CommandInput.parse(stored);
        const includesIntent = Object.hasOwn(stored, 'intent');
        if (idempotencyInput(oldInput, includesIntent) !== idempotencyInput(data, includesIntent))
          throw new Error('Codex message ID reused with different input');
        return false;
      }
      assertCurrent?.(data.id);
      this.db
        .prepare(
          "INSERT INTO codex_commands(conversation_id,id,input,status) VALUES (?,?,?,'queued')",
        )
        .run(id, data.id, json);
      if (supersedeCapacity) {
        this.db
          .prepare(
            `UPDATE codex_commands SET status='cancelled'
          WHERE conversation_id=? AND status='queued'
          AND (json_extract(input, '$.environmentContinuation') IS NOT NULL
            OR json_extract(input, '$.toolFailureContinuation') IS NOT NULL)`,
          )
          .run(id);
        const recovery = this.capacityRecovery(id, b);
        if (
          recovery &&
          ['waiting', 'queued', 'running', 'exhausted', 'stopped'].includes(recovery.status)
        ) {
          const runningChild =
            recovery.childCommandId &&
            this.db
              .prepare(
                "SELECT 1 FROM codex_commands WHERE conversation_id=? AND id=? AND status='running'",
              )
              .get(id, recovery.childCommandId);
          const stopped = this.stopCapacityRecovery(id, b, recovery.id, recovery.sourceCommandId);
          if (runningChild) {
            stopped.supersedingCommandId = data.id;
            this.writeCapacityRecovery(id, stopped);
          }
        }
      }
      return true;
    })();
  }
  private toolFailureSourceTarget(
    id: string,
    binding: AccountBinding,
    commandId: string,
  ): CodexNativeTurnTarget | undefined {
    const state = this.read(id, binding);
    const row = this.db
      .prepare(
        'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
      )
      .get(id, commandId) as
      { status: string; attempt: number; native_turns: string | null } | undefined;
    if (
      !row ||
      !['running', 'completed'].includes(row.status) ||
      state.recovery ||
      this.pendingThreadOwnership(id, binding)
    )
      return;
    const turns = this.nativeTurns(row.native_turns).filter((turn) => turn.attempt === row.attempt);
    if (turns.length !== 1) return;
    const target = this.nativeTarget(commandId, turns[0]);
    if (target.threadId !== state.threadId || target.generation !== state.threadGeneration) return;
    const execution = this.readNativeExecution(id, binding, {
      id: commandId,
      attempt: row.attempt,
    });
    if (
      execution &&
      (execution.phase !== 'accepted' ||
        execution.threadId !== target.threadId ||
        execution.turnId !== target.turnId ||
        execution.generation !== target.generation)
    )
      return;
    return target;
  }
  /** Trusted original-owner observation, never inferred from tool text. Host
   * results also require the durable private settlement receipt. */
  recordToolFailure(
    id: string,
    binding: AccountBinding,
    commandId: string,
    turnId: string,
    callId: string,
    raw: ToolFailure,
    origin: 'native_approval' | 'host_tool',
  ): void {
    this.read(id, binding);
    const command = this.commands(id, binding).find((row) => row.id === commandId);
    if (!command || command.status !== 'running' || command.toolFailureContinuation) return;
    const target = this.nativeTurnTarget(id, binding, commandId, command.attempt);
    if (!target || target.turnId !== turnId) throw Error('Tool failure source changed');
    const failure = ToolFailureSchema.parse(raw);
    if (
      origin === 'host_tool' &&
      !this.db
        .prepare(
          `SELECT 1 FROM codex_tools
      WHERE conversation_id=? AND command_id=? AND call_id=? AND turn_id=?
      AND result_is_error=1 AND result_effect_outcome='settled'`,
        )
        .get(id, commandId, callId, turnId)
    )
      throw Error('Tool failure has no settled host receipt');
    if (
      origin === 'native_approval' &&
      !['approval_expired', 'permission_denied', 'cancelled'].includes(failure.code)
    )
      throw Error('Invalid native approval failure');
    const old = this.db
      .prepare(
        `SELECT target,failure,origin FROM codex_tool_failures
      WHERE conversation_id=? AND command_id=? AND attempt=? AND call_id=?`,
      )
      .get(id, commandId, command.attempt, callId) as
      { target: string; failure: string; origin: string } | undefined;
    const values = { target: JSON.stringify(target), failure: JSON.stringify(failure), origin };
    if (old && !isDeepStrictEqual(old, values)) throw Error('Tool failure receipt conflict');
    if (!old)
      this.db
        .prepare('INSERT INTO codex_tool_failures VALUES (?,?,?,?,?,?,?)')
        .run(id, commandId, command.attempt, callId, values.target, values.failure, origin);
  }

  /** Negative-only original-owner observation, including terminal native items.
   * It cannot qualify an operation for recovery or settle any effect. */
  recordToolFailureRecoverySuppression(
    id: string,
    binding: AccountBinding,
    commandId: string,
    turnId: string,
  ): void {
    const target = this.toolFailureSourceTarget(id, binding, commandId);
    if (!target || target.turnId !== turnId) throw Error('Tool failure source changed');
    this.db
      .prepare('INSERT OR IGNORE INTO codex_tool_failure_suppressions VALUES (?,?,?,?)')
      .run(id, commandId, target.attempt, JSON.stringify(target));
  }

  private toolFailureRecoverySuppressed(id: string, commandId: string, attempt: number): boolean {
    const receipts = this.db
      .prepare(
        `SELECT failure FROM codex_tool_failures
      WHERE conversation_id=? AND command_id=? AND attempt=?`,
      )
      .all(id, commandId, attempt) as { failure: string }[];
    return (
      !!this.db
        .prepare(
          'SELECT 1 FROM codex_tool_failure_suppressions WHERE conversation_id=? AND command_id=? AND attempt=?',
        )
        .get(id, commandId, attempt) ||
      !!this.db
        .prepare(
          `SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=?
      AND (result_content IS NULL OR result_effect_outcome='unknown'
        OR (result_is_error=1 AND coalesce(result_effect_outcome,'unknown')<>'settled')) LIMIT 1`,
        )
        .get(id, commandId) ||
      receipts.some((receipt) => {
        const failure = ToolFailureSchema.parse(JSON.parse(receipt.failure));
        return (
          failure.effectStatus === 'unknown' ||
          ['permission_denied', 'cancelled'].includes(failure.code) ||
          ['none', 'reconnect', 'inspect_operation'].includes(failure.recovery)
        );
      })
    );
  }

  /** At most one new reasoning turn per original command. This is not a replay
   * of the failed operation and supplies no new permission or executor authority. */
  queueToolFailureContinuation(
    id: string,
    binding: AccountBinding,
    commandId: string,
    turnId: string,
    raw: ToolFailure,
    assertSourceCurrent?: (commandId: string) => void,
  ): CodexCommandInput | undefined {
    return this.db.transaction(() => {
      const state = this.read(id, binding);
      const commands = this.commands(id, binding);
      const source = commands.find((row) => row.id === commandId);
      const failure = ToolFailureSchema.parse(raw);
      if (
        !source ||
        source.status !== 'completed' ||
        source.toolFailureContinuation ||
        source.environmentContinuation ||
        source.allowedTools ||
        this.toolFailureRecoverySuppressed(id, commandId, source.attempt) ||
        state.recovery ||
        failure.effectStatus === 'unknown' ||
        ['none', 'reconnect', 'inspect_operation'].includes(failure.recovery)
      )
        return;
      const childId = `tool-recovery-${createHash('sha256')
        .update(JSON.stringify([id, commandId]))
        .digest('hex')}`;
      const old = commands.find((row) => row.id === childId);
      if (old) return old.status === 'queued' ? CommandInput.strip().parse(old) : undefined;
      if (commands.some((row) => row.status === 'queued') || this.unsettledCommandEffects(id))
        return;
      if (
        commands.filter((row) => row.status !== 'queued').at(-1)?.id !== commandId ||
        state.lastCompletedTurnId !== turnId
      )
        return;
      const target = this.toolFailureSourceTarget(id, binding, commandId);
      if (!target || target.commandId !== commandId || target.turnId !== turnId) return;
      const receipt = this.db
        .prepare(
          `SELECT call_id,target FROM codex_tool_failures
        WHERE conversation_id=? AND command_id=? AND attempt=? AND failure=? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(id, commandId, source.attempt, JSON.stringify(failure)) as
        { call_id: string; target: string } | undefined;
      if (!receipt || !isDeepStrictEqual(JSON.parse(receipt.target), target)) return;
      const child: CodexCommandInput = {
        id: childId,
        prompt:
          'The preceding turn ended after a settled tool failure without explaining the outcome. Continue the original user-authorized task by reading the retained result and explaining the failure and the next permitted step. Do not replay the failed operation, renew approval automatically, or claim it succeeded. Preserve the original scope, current permissions and any newer user instructions. If blocked, explain exactly what is needed and stop.',
        intent: source.intent ?? source.prompt,
        model: source.model ?? binding.model,
        reasoningEffort: source.reasoningEffort,
        toolFailureContinuation: {
          sourceCommandId: commandId,
          sourceTurnId: turnId,
          sourceThreadId: target.threadId,
          sourceGeneration: target.generation,
          sourceAttempt: target.attempt,
          failureId: receipt.call_id,
          failure,
        },
      };
      assertSourceCurrent?.(commandId);
      this.enqueue(id, binding, child);
      return child;
    })();
  }

  assertClaimedToolFailureContinuation(
    id: string,
    binding: AccountBinding,
    command: CodexCommand,
  ): void {
    const current = this.commands(id, binding).find((row) => row.id === command.id);
    if (!current || current.status !== 'running' || current.attempt !== command.attempt)
      throw Error('Tool failure continuation dispatch changed');
    this.assertToolFailureContinuation(id, binding, CommandInput.strip().parse(command));
  }

  assertToolFailureContinuation(
    id: string,
    binding: AccountBinding,
    input: CodexCommandInput,
  ): void {
    const state = this.read(id, binding);
    const parsed = CommandInput.parse(input);
    const proof = parsed.toolFailureContinuation;
    const stored = this.db
      .prepare('SELECT input,status FROM codex_commands WHERE conversation_id=? AND id=?')
      .get(id, parsed.id) as { input: string; status: string } | undefined;
    if (
      !proof ||
      !stored ||
      !['queued', 'running'].includes(stored.status) ||
      JSON.stringify(CommandInput.parse(JSON.parse(stored.input))) !== JSON.stringify(parsed) ||
      state.recovery ||
      state.threadId !== proof.sourceThreadId ||
      state.threadGeneration !== proof.sourceGeneration
    )
      throw Error('Tool failure continuation changed');
    const source = this.commands(id, binding).find((row) => row.id === proof.sourceCommandId);
    const target = source && this.toolFailureSourceTarget(id, binding, source.id);
    const receipt = this.db
      .prepare(
        `SELECT target,failure FROM codex_tool_failures
      WHERE conversation_id=? AND command_id=? AND attempt=? AND call_id=?`,
      )
      .get(id, proof.sourceCommandId, proof.sourceAttempt, proof.failureId) as
      { target: string; failure: string } | undefined;
    if (
      !source ||
      source.status !== 'completed' ||
      source.toolFailureContinuation ||
      this.toolFailureRecoverySuppressed(id, source.id, source.attempt) ||
      !target ||
      target.turnId !== proof.sourceTurnId ||
      target.attempt !== proof.sourceAttempt ||
      !receipt ||
      !isDeepStrictEqual(JSON.parse(receipt.target), target) ||
      !isDeepStrictEqual(JSON.parse(receipt.failure), proof.failure) ||
      proof.failure.effectStatus === 'unknown' ||
      ['none', 'reconnect', 'inspect_operation'].includes(proof.failure.recovery)
    )
      throw Error('Tool failure continuation source unavailable');
  }

  /** Trusted host-only continuation; no model text or credential payload selects authority. */
  queueEnvironmentContinuation(
    id: string,
    b: AccountBinding,
    sourceCommandId: string,
    sourceTurnId: string,
    callId: string,
  ): boolean {
    return this.db.transaction(() => {
      const state = this.read(id, b);
      const commands = this.commands(id, b);
      const source = commands.find((command) => command.id === sourceCommandId);
      if (
        !source ||
        source.status !== 'running' ||
        source.environmentContinuation ||
        !source.intent?.trim() ||
        source.allowedTools ||
        state.recovery ||
        !state.threadId ||
        commands.some((command) => command.status === 'queued')
      )
        return false;
      const receipt = this.db
        .prepare(
          `SELECT 1 FROM codex_tools
        WHERE conversation_id=? AND command_id=? AND call_id=? AND turn_id=?
        AND result_content IS NOT NULL AND result_is_error=0`,
        )
        .get(id, sourceCommandId, callId, sourceTurnId);
      if (!receipt) return false;
      return this.enqueue(id, b, {
        id: `environment-${createHash('sha256').update(sourceCommandId).digest('hex')}`,
        prompt:
          'Mitzo has applied the integration access approved during the preceding turn. Continue only the unfinished part of the original user-authorized request in this conversation. First inspect retained results and current state; do not repeat completed actions or retry an uncertain mutation. Keep the original scope and all current permission, skill and mode limits. If the request is already complete, report that without performing new work.',
        intent: source.intent,
        model: source.model ?? b.model,
        reasoningEffort: source.reasoningEffort,
        environmentContinuation: {
          sourceCommandId,
          sourceTurnId,
          sourceThreadId: state.threadId,
          sourceGeneration: state.threadGeneration,
        },
      });
    })();
  }
  /** Exact never-dispatched native input only. Absence is meaningful because
   * every provider turn must first claim this same durable FIFO row. */
  assertUndispatchedCommand(
    id: string,
    binding: AccountBinding,
    commandId: string,
  ): CodexCommand | undefined {
    this.assertNoPendingThreadDispatch(id, binding);
    this.assertNoPendingThreadOwnership(id, binding);
    if (this.hasRunningCommand(id, binding) || this.capacityRecovery(id, binding))
      throw Error('Native recovery has unsettled work');
    const row = this.db
      .prepare(
        `SELECT ${PreDispatchEvidenceSql},c.input FROM codex_commands c WHERE c.conversation_id=? AND c.id=?`,
      )
      .get(id, commandId) as PreDispatchEvidence | undefined;
    if (!row) return undefined;
    const command = this.undispatchedInput(row);
    if (!command) throw Error('Native command may already have executed');
    return { ...command, status: row.status as CodexCommand['status'], attempt: row.attempt };
  }

  /** Shared read-time proof; never manufacture authority from absent history or
   * erase retained ambiguity. Only the live owner's marker qualifies a failure. */
  private undispatchedInput(row: PreDispatchEvidence): CodexCommandInput | undefined {
    if (
      !['queued', 'failed'].includes(row.status) ||
      (row.status === 'failed' && row.pre_dispatch_failure !== 1) ||
      row.attempt !== 1
    )
      return undefined;
    const turns = this.nativeTurns(row.native_turns);
    const executions = this.nativeExecutions(row.native_execution_history);
    const phases = this.completionPhases(row.completion_phases);
    const capacity =
      row.capacity_recovery === null
        ? undefined
        : CapacityRecoverySchema.parse(JSON.parse(row.capacity_recovery));
    if (
      capacity &&
      [capacity.sourceCommandId, capacity.latestCommandId, capacity.childCommandId].includes(row.id)
    )
      return undefined;
    if (row.dispatch_conflict || turns.length || executions.length || phases.length)
      return undefined;
    if (row.input === null) return undefined;
    const command = CommandInput.parse(JSON.parse(row.input));
    if (command.id !== row.id || command.allowedTools || command.environmentContinuation)
      return undefined;
    return command;
  }

  /** The live beginNext owner supplies the positive fact that it has not even
   * attempted turn/start. Missing durable history alone can never create this
   * witness. Close during preparation may have already moved running to failed.
   */
  recordPreDispatchFailure(
    id: string,
    binding: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
  ): boolean {
    return this.db
      .transaction(() => {
        try {
          this.assertNoPendingThreadDispatch(id, binding);
          this.assertNoPendingThreadOwnership(id, binding);
          if (command.attempt !== 1 || this.capacityRecovery(id, binding)) return false;
          const row = this.db
            .prepare(
              'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
            )
            .get(id, command.id) as
            { status: string; attempt: number; native_turns: string | null } | undefined;
          if (
            !row ||
            !['running', 'failed'].includes(row.status) ||
            row.attempt !== command.attempt ||
            this.nativeTurns(row.native_turns).length ||
            this.readNativeExecutionHistory(id, binding, command.id).length
          )
            return false;
          if (
            this.db
              .prepare(
                `SELECT 1 FROM codex_thread_acceptances WHERE conversation_id=? AND command_id=?
            UNION ALL SELECT 1 FROM codex_capacity_native_acks WHERE conversation_id=? AND command_id=?
            UNION ALL SELECT 1 FROM codex_capacity_continuations WHERE conversation_id=? AND command_id=?
            UNION ALL SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? LIMIT 1`,
              )
              .get(id, command.id, id, command.id, id, command.id, id, command.id)
          )
            return false;
          return (
            this.db
              .prepare(
                "UPDATE codex_commands SET pre_dispatch_failure=1 WHERE conversation_id=? AND id=? AND attempt=1 AND status IN ('running','failed')",
              )
              .run(id, command.id).changes === 1
          );
        } catch {
          // An unprovable marker stays absent. Never replace the original failure
          // or turn an unreadable/ambiguous ledger into replay authority.
          return false;
        }
      })
      .immediate();
  }

  requeueUndispatchedCommand(
    id: string,
    binding: AccountBinding,
    commandId: string,
    recordRecovery: () => void,
  ): void {
    this.db
      .transaction(() => {
        const command = this.assertUndispatchedCommand(id, binding, commandId);
        if (command?.status !== 'failed') return;
        recordRecovery();
        const settled = this.assertUndispatchedCommand(id, binding, commandId);
        if (settled?.status !== 'failed') throw Error('Pre-dispatch recovery receipt changed');
        // Consume known never-submitted custody for its first execution only.
        // New-message acknowledgement leaves the historical failed row untouched.
        const updated = this.db
          .prepare(
            "UPDATE codex_commands SET status='queued',ambiguous=0 WHERE conversation_id=? AND id=? AND status='failed' AND attempt=1 AND pre_dispatch_failure=1",
          )
          .run(id, commandId);
        if (updated.changes !== 1) throw Error('Pre-dispatch recovery receipt changed');
      })
      .immediate();
  }

  /** Query the most recent actually dispatched generation. A tool refresh can
   * leave the current thread empty until its first turn is acknowledged. */
  recoveryProbeThreadId(id: string, binding: AccountBinding): string | undefined {
    const state = this.read(id, binding);
    this.assertNoPendingThreadDispatch(id, binding);
    this.assertNoPendingThreadOwnership(id, binding);
    const rows = this.db
      .prepare(
        `SELECT ${PreDispatchCandidateEvidenceSql} FROM codex_commands c WHERE c.conversation_id=?
        AND (c.status NOT IN ('queued','cancelled') OR c.native_turns IS NOT NULL)
        ORDER BY c.sequence DESC`,
      )
      .iterate(id) as Iterable<PreDispatchEvidence>;
    for (const row of rows) {
      const turns = this.nativeTurns(row.native_turns);
      if (turns.length) {
        const target = turns.at(-1)!;
        const generation = this.db
          .prepare(
            'SELECT thread_id FROM codex_thread_generations WHERE conversation_id=? AND generation=?',
          )
          .get(id, target.generation) as { thread_id: string } | undefined;
        if (generation?.thread_id !== target.threadId)
          throw Error('Recovery thread lineage changed');
        return target.threadId;
      }
      if (row.status === 'failed' && this.undispatchedInput(row)) continue;
      if (row.status !== 'queued' && row.status !== 'cancelled') return state.threadId ?? undefined;
    }
    return undefined;
  }

  /** Exact native target for the existing recovery owner. Missing acceptance
   * cannot be upgraded into a known pre-effect failure or safe replay. */
  nativeRecoveryTarget(id: string, binding: AccountBinding): CodexNativeTurnTarget | undefined {
    const state = this.read(id, binding);
    this.assertNoPendingThreadDispatch(id, binding);
    this.assertNoPendingThreadOwnership(id, binding);
    const rows = this.db
      .prepare(
        `SELECT ${PreDispatchCandidateEvidenceSql}
      FROM codex_commands c WHERE c.conversation_id=? AND c.status NOT IN ('queued','cancelled') ORDER BY c.sequence DESC`,
      )
      .iterate(id) as Iterable<PreDispatchEvidence>;
    for (const row of rows) {
      if (row.status === 'failed' && this.undispatchedInput(row)) continue;
      const targets = this.nativeTurns(row.native_turns).filter(
        (turn) => turn.attempt === row.attempt,
      );
      if (targets.length !== 1)
        throw Error('Native recovery acceptance is unknown; inspect retained work');
      const target = this.nativeTarget(row.id, targets[0]);
      const lineage = this.db
        .prepare(
          'SELECT thread_id FROM codex_thread_generations WHERE conversation_id=? AND generation=?',
        )
        .get(id, target.generation) as { thread_id: string } | undefined;
      if (lineage?.thread_id !== target.threadId || target.generation > state.threadGeneration)
        throw Error('Native recovery generation changed');
      return target;
    }
    return undefined;
  }

  /** Native metadata is evidence only for this exact attempt and observed
   * lineage. Commit its terminal outcome without replaying its input or tools. */
  reconcileNativeRecovery(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    status: 'completed' | 'failed' | 'interrupted',
    expectedThreadId: string | null,
    expectedGeneration: number,
  ) {
    this.db
      .transaction(() => {
        const state = this.read(id, binding);
        if (
          state.threadId !== expectedThreadId ||
          state.threadGeneration !== expectedGeneration ||
          !isDeepStrictEqual(this.nativeRecoveryTarget(id, binding), target)
        )
          throw Error('Native recovery command attempt or generation changed');
        const row = this.db
          .prepare(
            'SELECT status FROM codex_commands WHERE conversation_id=? AND id=? AND attempt=?',
          )
          .get(id, target.commandId, target.attempt) as { status: string } | undefined;
        // A retained completion can never regress because a later phase failed.
        if (row?.status === 'completed' && status !== 'completed')
          throw Error('Native recovery terminal outcome conflicts with completed work');
        this.db
          .prepare(
            `UPDATE codex_commands SET status=?,retryable=0
        WHERE conversation_id=? AND id=? AND attempt=? AND status IN ('interrupted','failed')`,
          )
          .run(status, id, target.commandId, target.attempt);
        if (status === 'completed')
          this.db
            .prepare(
              `UPDATE codex_thread_generations SET last_completed_turn_id=?
        WHERE conversation_id=? AND generation=? AND thread_id=?`,
            )
            .run(target.turnId, id, target.generation, target.threadId);
      })
      .immediate();
  }

  private completionPhases(raw: string | null): CompletionPhaseReceipt[] {
    if (raw === null) return [];
    if (Buffer.byteLength(raw) > 65536) throw Error('Completion phase receipt bound exceeded');
    return CompletionPhaseHistorySchema.parse(JSON.parse(raw));
  }
  /** Retained effect custody fences every dispatch/recovery owner, independently
   * of the queue, transport mode and cached conversation recovery projection. */
  private unsettledCommandEffects(
    id: string,
  ): Readonly<{ commandId: string; phase?: CompletionPhaseReceipt }> | undefined {
    // One fresh SQL observation streams history through the canonical parser.
    // CPU is linear in retained history; memory holds one bounded phase history.
    // NULL tool receipts are read once, not once per historical command.
    const rows = this.db
      .prepare(
        `
      WITH scope AS (SELECT ? AS id), pending_tools AS MATERIALIZED (
        SELECT command_id FROM codex_tools WHERE conversation_id=(SELECT id FROM scope)
          AND result_content IS NULL
      ), capacity_terminals AS MATERIALIZED (
        SELECT p.command_id,p.source_command_id,p.recovery_id,p.ordinal,p.terminal,
          json_object('commandId',c.id,'attempt',c.attempt,'threadId',a.thread_id,
            'turnId',a.turn_id,'generation',a.generation) AS target,
          a.thread_id,a.turn_id,a.generation,c.native_turns
        FROM codex_capacity_continuations p
        JOIN codex_commands c ON c.conversation_id=p.conversation_id AND c.id=p.command_id
        JOIN codex_capacity_native_acks a ON a.conversation_id=c.conversation_id
          AND a.command_id=c.id AND a.attempt=c.attempt
        JOIN codex_thread_generations g ON g.conversation_id=c.conversation_id
          AND g.generation=a.generation AND g.thread_id=a.thread_id
        LEFT JOIN codex_thread_acceptances accepted ON accepted.conversation_id=c.conversation_id
          AND accepted.command_id=c.id AND accepted.attempt=c.attempt
        WHERE p.conversation_id=(SELECT id FROM scope) AND p.dispatched=1 AND p.ordinal>=0
          AND p.thread_id=a.thread_id AND p.turn_id=a.turn_id
          AND ((p.terminal='capacity' AND c.status='failed') OR
            (p.terminal='completed' AND c.status='completed' AND coalesce(c.ambiguous,0)<>1))
          AND (accepted.command_id IS NULL OR (accepted.thread_id=a.thread_id
            AND accepted.turn_id=a.turn_id AND accepted.generation=a.generation
            AND accepted.ownership_pending=0 AND accepted.terminal_conflict=0))
      ), resolved_lineages AS MATERIALIZED (
        SELECT *,row_number() OVER (PARTITION BY source_command_id,thread_id,generation
          ORDER BY command_id) AS ordinal_choice FROM capacity_terminals
        WHERE ordinal>0 AND command_id NOT IN (SELECT command_id FROM pending_tools)
          AND command_id IN (SELECT id FROM codex_commands WHERE conversation_id=(SELECT id FROM scope)
            AND status='completed')
      )
      SELECT c.id,c.status,c.attempt,c.native_turns,c.completion_phases,c.ambiguous,c.recovery_acknowledged,
        c.pre_dispatch_failure,
        CASE WHEN ${PreDispatchCandidateSql} THEN c.native_execution_history END AS native_execution_history,
        CASE WHEN ${PreDispatchCandidateSql} THEN c.input END AS input,
        CASE WHEN ${PreDispatchCandidateSql} THEN ${PreDispatchConflictSql} ELSE 1 END AS dispatch_conflict,
        c.id IN (SELECT command_id FROM pending_tools) AS pending_tool,
        proof.target AS capacity_target,proof.source_command_id AS capacity_source_id,
        root.target AS capacity_source_target,root.native_turns AS capacity_source_native_turns,
        resolved.target AS capacity_resolved_target,resolved.native_turns AS capacity_resolved_native_turns,
        recovery.data AS capacity_recovery,latest.target AS recovery_latest_target,
        latest.native_turns AS recovery_latest_native_turns,
        latest.source_command_id AS recovery_latest_source_id,latest.recovery_id AS recovery_latest_id,
        reservation.command_id AS reserved_child_id,reservation.source_command_id AS reserved_child_source_id,
        reservation.recovery_id AS reserved_child_recovery_id,reservation.thread_id AS reserved_child_thread_id,
        cv.thread_id AS current_thread_id,cv.thread_generation AS current_generation
      FROM codex_commands c JOIN codex_conversations cv ON cv.id=c.conversation_id
      LEFT JOIN capacity_terminals proof ON proof.command_id=c.id AND c.status='failed'
      LEFT JOIN capacity_terminals root ON root.command_id=proof.source_command_id
        AND root.source_command_id=root.command_id AND root.ordinal=0 AND root.terminal='capacity'
        AND root.thread_id=proof.thread_id AND root.generation=proof.generation
      LEFT JOIN resolved_lineages resolved ON resolved.source_command_id=root.command_id
        AND resolved.thread_id=root.thread_id AND resolved.generation=root.generation
        AND resolved.ordinal_choice=1
      LEFT JOIN codex_capacity_recoveries recovery ON recovery.conversation_id=c.conversation_id
      LEFT JOIN capacity_terminals latest ON latest.command_id=json_extract(recovery.data,'$.latestCommandId') AND latest.terminal='capacity'
      LEFT JOIN codex_capacity_continuations reservation ON reservation.conversation_id=c.conversation_id
        AND reservation.command_id=json_extract(recovery.data,'$.childCommandId') AND reservation.ordinal>0
      WHERE c.conversation_id=(SELECT id FROM scope)
        AND (c.completion_phases IS NOT NULL OR c.id IN (SELECT command_id FROM pending_tools)
          OR (c.status IN ('failed','interrupted','completed') AND c.ambiguous=1)
          OR (c.status='queued' AND c.pre_dispatch_failure=1))
      ORDER BY c.sequence
    `,
      )
      .iterate(id) as Iterable<{
      id: string;
      status: string;
      attempt: number;
      native_turns: string | null;
      completion_phases: string | null;
      ambiguous: number | null;
      pending_tool: number;
      recovery_acknowledged: number;
      pre_dispatch_failure: number;
      native_execution_history: string | null;
      input: string | null;
      dispatch_conflict: number;
      capacity_target: string | null;
      capacity_source_id: string | null;
      capacity_source_target: string | null;
      capacity_source_native_turns: string | null;
      capacity_resolved_target: string | null;
      capacity_resolved_native_turns: string | null;
      capacity_recovery: string | null;
      recovery_latest_target: string | null;
      recovery_latest_native_turns: string | null;
      recovery_latest_source_id: string | null;
      recovery_latest_id: string | null;
      reserved_child_id: string | null;
      reserved_child_source_id: string | null;
      reserved_child_recovery_id: string | null;
      reserved_child_thread_id: string | null;
      current_thread_id: string | null;
      current_generation: number;
    }>;
    let firstUnsettled: Readonly<{ commandId: string }> | undefined;
    for (const row of rows) {
      const targets = this.nativeTurns(row.native_turns);
      for (const phase of this.completionPhases(row.completion_phases)) {
        const accepted = targets.filter((turn) => turn.attempt === phase.target.attempt);
        if (
          phase.target.commandId !== row.id ||
          accepted.length !== 1 ||
          !isDeepStrictEqual(this.nativeTarget(row.id, accepted[0]), phase.target)
        )
          throw Error('Completion phase target changed');
        if (
          phase.status !== 'completed' ||
          phase.observedOutcome !== 'completed' ||
          row.ambiguous === 1 ||
          row.pending_tool
        )
          return { commandId: row.id, phase };
      }
      if (row.pending_tool) {
        firstUnsettled ??= { commandId: row.id };
        continue;
      }
      if (row.status === 'queued' && row.pre_dispatch_failure === 1) {
        if (!this.undispatchedInput(row)) firstUnsettled ??= { commandId: row.id };
        continue;
      }
      if (['failed', 'interrupted', 'completed'].includes(row.status) && row.ambiguous === 1) {
        if (row.status === 'failed' && this.undispatchedInput(row)) continue;
        const settledCapacity = (() => {
          // Only the existing exact capacity terminal owner can qualify its failed
          // source. A generic acknowledgement, diagnostic or native status cannot.
          if (row.status !== 'failed' || !row.capacity_target || !row.capacity_source_target)
            return false;
          const target = CodexNativeTurnTargetSchema.parse(JSON.parse(row.capacity_target));
          const source = CodexNativeTurnTargetSchema.parse(JSON.parse(row.capacity_source_target));
          const agrees = (raw: string | null, expected: CodexNativeTurnTarget) => {
            if (raw === null) return true; // Capacity ACK predates the separate native-turn ledger.
            const accepted = this.nativeTurns(raw).filter(
              (turn) => turn.attempt === expected.attempt,
            );
            return (
              accepted.length === 1 &&
              isDeepStrictEqual(this.nativeTarget(expected.commandId, accepted[0]), expected)
            );
          };
          if (
            !agrees(row.native_turns, target) ||
            !agrees(row.capacity_source_native_turns, source)
          )
            return false;
          const recovery = row.capacity_recovery
            ? CapacityRecoverySchema.parse(JSON.parse(row.capacity_recovery))
            : undefined;
          // Another source's newer episode cannot invalidate this source's
          // completed lineage or exact acknowledged terminal custody.
          if (recovery?.sourceCommandId === source.commandId) {
            const latest =
              row.recovery_latest_target &&
              CodexNativeTurnTargetSchema.parse(JSON.parse(row.recovery_latest_target));
            if (
              !latest ||
              !agrees(row.recovery_latest_native_turns, latest) ||
              recovery.sourceCommandId !== source.commandId ||
              recovery.latestCommandId !== latest.commandId ||
              recovery.latestAttempt !== latest.attempt ||
              recovery.latestTurnId !== latest.turnId ||
              row.recovery_latest_source_id !== source.commandId ||
              (!recovery.childCommandId && row.recovery_latest_id !== recovery.id) ||
              recovery.threadId !== target.threadId ||
              recovery.generation !== target.generation ||
              recovery.threadId !== latest.threadId ||
              recovery.generation !== latest.generation ||
              row.current_thread_id !== recovery.threadId ||
              row.current_generation !== recovery.generation ||
              (recovery.childCommandId &&
                (recovery.childCommandId !== row.reserved_child_id ||
                  row.reserved_child_source_id !== source.commandId ||
                  row.reserved_child_recovery_id !== recovery.id ||
                  row.reserved_child_thread_id !== recovery.threadId))
            )
              return false;
          } else if (row.capacity_resolved_target) {
            const resolved = CodexNativeTurnTargetSchema.parse(
              JSON.parse(row.capacity_resolved_target),
            );
            if (!agrees(row.capacity_resolved_native_turns, resolved)) return false;
          } else if (row.recovery_acknowledged !== 1) return false;
          return true;
        })();
        if (!settledCapacity) firstUnsettled ??= { commandId: row.id };
      }
    }
    return firstUnsettled;
  }
  /** Retirement can add a fence when historical evidence is unreadable. It
   * must still retain the authoritative provider outcome. Release paths use
   * the strict observation above and never convert invalid data into success. */
  private needsRetirementEffectsFence(id: string): boolean {
    try {
      return !!this.unsettledCommandEffects(id);
    } catch {
      return true;
    }
  }
  assertDeploymentHostEffects(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    policyRevision: string | undefined,
    effects: SettledNativeEffects,
    assertCurrent: () => void,
  ) {
    target = CodexNativeTurnTargetSchema.parse(target);
    this.db
      .transaction(() => {
        const authorityResult: unknown = assertCurrent();
        if (authorityResult !== undefined) {
          void Promise.resolve(authorityResult).catch(() => {});
          throw Error('Native settlement authority must be synchronous');
        }
        this.read(id, binding);
        this.assertNoPendingThreadDispatch(id, binding);
        this.assertNoPendingThreadOwnership(id, binding);
        this.assertCompletionPhaseTarget(id, binding, target, true);
        const digest = this.assertSettledNativeHostEffects(
          id,
          binding,
          target,
          policyRevision,
          effects,
        );
        this.effectSettlements.remember(id, target, digest, policyRevision);
      })
      .immediate();
  }
  /** Deployment observes terminal evidence; cancellation ACKs and missing rows never qualify. */
  deploymentTurnSettled(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
  ): boolean {
    target = CodexNativeTurnTargetSchema.parse(target);
    this.read(id, binding);
    this.assertNoPendingThreadDispatch(id, binding);
    this.assertNoPendingThreadOwnership(id, binding);
    const row = this.db
      .prepare(
        'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
      )
      .get(id, target.commandId) as
      { status: string; attempt: number; native_turns: string | null } | undefined;
    if (
      !row ||
      row.attempt !== target.attempt ||
      !['completed', 'interrupted', 'failed'].includes(row.status)
    )
      return false;
    if (
      !this.nativeTurns(row.native_turns).some((turn) =>
        isDeepStrictEqual(this.nativeTarget(target.commandId, turn), target),
      )
    )
      return false;
    if (this.hasRunningCommands(id) || this.continuationBlocker(id, binding)) return false;
    return this.subagents
      .list(subagentScope(id, binding))
      .every((child) => ['completed', 'failed', 'stopped'].includes(child.state));
  }
  /** Yield the original negative observations lazily: the ordinary guard keeps
   * its early refusal, while offline maintenance can fingerprint the full set. */
  private *deploymentBlockers(exceptIds: readonly string[] = []): Generator<string> {
    const excluded = new Set(exceptIds);
    const ownership = this.db
      .prepare(
        `SELECT conversation_id FROM codex_pending_thread_dispatches
      UNION SELECT conversation_id FROM codex_thread_acceptances WHERE ownership_pending=1 OR terminal_conflict=1`,
      )
      .all() as Array<{ conversation_id: string }>;
    for (const row of ownership) if (!excluded.has(row.conversation_id)) yield row.conversation_id;
    const candidates = this.db
      .prepare(
        `SELECT DISTINCT conversation_id FROM codex_commands
      WHERE completion_phases IS NOT NULL OR ambiguous=1
      UNION SELECT conversation_id FROM codex_tools WHERE result_content IS NULL OR result_effect_outcome='unknown'`,
      )
      .all() as Array<{ conversation_id: string }>;
    for (const row of candidates)
      if (!excluded.has(row.conversation_id) && this.unsettledCommandEffects(row.conversation_id))
        yield row.conversation_id;
    const unknown = this.db
      .prepare(
        "SELECT DISTINCT conversation_id,command_id FROM codex_tools WHERE result_content IS NOT NULL AND result_effect_outcome='unknown'",
      )
      .all() as Array<{ conversation_id: string; command_id: string }>;
    for (const row of unknown)
      if (
        !excluded.has(row.conversation_id) &&
        !this.db.transaction(() =>
          this.qualifiedDeploymentHostEffects(row.conversation_id, row.command_id),
        )()
      )
        yield row.conversation_id;
  }
  /** Global negative observation includes cold owners; no effect fence is cleared. */
  deploymentRecoveryPending(exceptIds: readonly string[] = []): boolean {
    return this.deploymentBlockers(exceptIds).next().done === false;
  }
  /** A zero-delivery handoff may retain a frozen legacy barrier. This records
   * no settlement, acknowledgement, available ownership or permission to replay.
   * Every ordinary recovery/control path keeps its existing negative guard. */
  maintenanceIdleFingerprint(
    exceptIds: readonly string[],
    currentOwners: readonly string[],
  ): string {
    return this.db.transaction(() => {
      if (
        this.hasRunningCommands() ||
        this.db
          .prepare('SELECT 1 FROM codex_conversations WHERE automatic_recovery=1 LIMIT 1')
          .get() ||
        this.subagents.unsettledConversationIds().some((id) => !exceptIds.includes(id))
      )
        throw Error('Exact idle native state without automatic recovery required');
      const capacity = createHash('sha256');
      for (const value of this.db
        .prepare('SELECT * FROM codex_capacity_recoveries ORDER BY rowid')
        .iterate()) {
        const row = value as { data: string };
        const recovery = CapacityRecoverySchema.parse(JSON.parse(row.data));
        if (
          ['waiting', 'queued', 'running'].includes(recovery.status) ||
          recovery.supersedingCommandId !== undefined
        )
          throw Error('Exact idle native state without capacity recovery required');
        capacity.update(JSON.stringify(row));
      }
      const pending = this.db
        .prepare(
          `SELECT conversation_id FROM codex_pending_thread_dispatches
        UNION SELECT conversation_id FROM codex_thread_acceptances WHERE ownership_pending=1 OR terminal_conflict=1`,
        )
        .all() as Array<{ conversation_id: string }>;
      if (pending.some((row) => currentOwners.includes(row.conversation_id)))
        throw Error('Current idle owner has unresolved native ownership');
      const ids = [...new Set(this.deploymentBlockers(exceptIds))].sort();
      const digest = createHash('sha256').update(
        JSON.stringify({
          version: 1,
          ids,
          exceptIds: [...exceptIds].sort(),
          currentOwners: [...currentOwners].sort(),
          capacity: capacity.digest('hex'),
        }),
      );
      const include = (name: string, query: string, values: string[] = []) => {
        digest.update(name);
        for (const row of this.db.prepare(query).iterate(...values))
          digest.update(JSON.stringify(row));
      };
      // Queue intent is retained even when it does not itself block deployment.
      include(
        'queued',
        "SELECT * FROM codex_commands WHERE status='queued' ORDER BY conversation_id,sequence",
      );
      if (ids.length) {
        const marks = ids.map(() => '?').join(',');
        include(
          'owners',
          `SELECT id,binding,cwd,thread_id,thread_generation,owner_kind,host_custody,automatic_recovery FROM codex_conversations WHERE id IN (${marks}) ORDER BY id`,
          ids,
        );
        for (const name of [
          'codex_commands',
          'codex_tools',
          'codex_pending_thread_dispatches',
          'codex_thread_acceptances',
          'codex_thread_generations',
          'codex_effect_settlements',
        ])
          include(
            name,
            `SELECT * FROM ${name} WHERE conversation_id IN (${marks}) ORDER BY rowid`,
            ids,
          );
      }
      return digest.digest('hex');
    })();
  }
  runningConversationIds(): string[] {
    return (
      this.db
        .prepare("SELECT DISTINCT conversation_id FROM codex_commands WHERE status='running'")
        .all() as Array<{ conversation_id: string }>
    ).map((row) => row.conversation_id);
  }
  hasRunningCommands(id?: string): boolean {
    return !!(id
      ? this.db
          .prepare(
            "SELECT 1 FROM codex_commands WHERE status='running' AND conversation_id=? LIMIT 1",
          )
          .get(id)
      : this.db.prepare("SELECT 1 FROM codex_commands WHERE status='running' LIMIT 1").get());
  }
  /** Negative readiness observation only; never reconciles effects or releases a queue. */
  settledCommandOutcome(id: string, binding: AccountBinding, commandId: string) {
    return this.db.transaction(() => {
      // Missing/changed native custody is an expected negative observation.
      // Do not make an old receipt hide the retained shared transcript.
      const conversation = this.hotReadStatement('conversation').get(id) as
        { binding: string } | undefined;
      if (!conversation || conversation.binding !== this.key(binding)) return;
      const status = this.commandStatus(id, binding, commandId);
      if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') return;
      if (
        this.db
          .prepare('SELECT 1 FROM codex_pending_thread_dispatches WHERE conversation_id=? LIMIT 1')
          .get(id) ||
        this.db
          .prepare(
            'SELECT 1 FROM codex_thread_acceptances WHERE conversation_id=? AND (ownership_pending<>0 OR terminal_conflict<>0) LIMIT 1',
          )
          .get(id) ||
        this.unsettledCommandEffects(id)
      )
        return;
      return status;
    })();
  }

  /** Negative readiness observation only; never reconciles effects or releases a queue. */
  continuationBlocker(id: string, binding: AccountBinding) {
    this.read(id, binding);
    const pending = this.unsettledCommandEffects(id);
    return pending
      ? { commandId: pending.commandId, kind: pending.phase ? 'completion_phase' : 'tool_effects' }
      : undefined;
  }
  inspectCallbackIncident(binding: AccountBinding) {
    return new CallbackIncidentStore(this.db, this).inspectCallbackIncident(binding);
  }
  callbackIncidentToolReceipts(binding: AccountBinding) {
    return new CallbackIncidentStore(this.db, this).callbackIncidentToolReceipts(binding);
  }
  applyCallbackIncident(
    binding: AccountBinding,
    planHash: string,
    audit: { evidenceHash: string; operatorHash: string },
  ) {
    return new CallbackIncidentStore(this.db, this).applyCallbackIncident(binding, planHash, audit);
  }
  completionPhaseRecoveryTarget(
    id: string,
    binding: AccountBinding,
  ): CodexNativeTurnTarget | undefined {
    this.read(id, binding);
    const phase = this.unsettledCommandEffects(id)?.phase;
    if (!phase) return undefined;
    this.assertCompletionPhaseTarget(id, binding, phase.target, true);
    return phase.target;
  }
  completionPhase(
    id: string,
    binding: AccountBinding,
    commandId: string,
    attempt: number,
  ): CompletionPhaseReceipt | undefined {
    this.read(id, binding);
    const row = this.db
      .prepare('SELECT completion_phases FROM codex_commands WHERE conversation_id=? AND id=?')
      .get(id, commandId) as { completion_phases: string | null } | undefined;
    return row
      ? this.completionPhases(row.completion_phases).find(
          (phase) => phase.target.attempt === attempt,
        )
      : undefined;
  }
  private saveCompletionPhases(id: string, commandId: string, phases: CompletionPhaseReceipt[]) {
    const value = JSON.stringify(CompletionPhaseHistorySchema.parse(phases));
    if (Buffer.byteLength(value) > 65536) throw Error('Completion phase receipt bound exceeded');
    this.db
      .prepare('UPDATE codex_commands SET completion_phases=? WHERE conversation_id=? AND id=?')
      .run(value, id, commandId);
  }
  private assertCompletionPhaseTarget(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    requireCurrentLineage = false,
  ) {
    const state = this.read(id, binding);
    const row = this.db
      .prepare('SELECT attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?')
      .get(id, target.commandId) as { attempt: number; native_turns: string | null } | undefined;
    const turns = row
      ? this.nativeTurns(row.native_turns).filter((turn) => turn.attempt === target.attempt)
      : [];
    if (
      !row ||
      row.attempt !== target.attempt ||
      turns.length !== 1 ||
      !isDeepStrictEqual(this.nativeTarget(target.commandId, turns[0]), target) ||
      (requireCurrentLineage &&
        (state.threadId !== target.threadId || state.threadGeneration !== target.generation))
    )
      throw Error('Completion phase command attempt or generation changed');
    const phase = this.completionPhase(id, binding, target.commandId, target.attempt);
    if (phase && !isDeepStrictEqual(phase.target, target))
      throw Error('Completion phase target changed');
    return phase;
  }
  /** Original hook owner records pending custody before invoking the effect. */
  beginCompletionPhase(
    id: string,
    binding: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    threadId: string,
    turnId: string,
    workspaceDigest: string,
    policyRevision?: string,
  ): CompletionPhaseReceipt {
    return this.db
      .transaction(() => {
        const state = this.read(id, binding);
        const target = CodexNativeTurnTargetSchema.parse({
          commandId: command.id,
          attempt: command.attempt,
          threadId,
          turnId,
          generation: state.threadGeneration,
        });
        const existing = this.assertCompletionPhaseTarget(id, binding, target, true);
        if (existing) throw Error('Completion phase was already invoked; never replay the hook');
        const row = this.db
          .prepare(
            'SELECT completion_phases,status,ambiguous FROM codex_commands WHERE conversation_id=? AND id=?',
          )
          .get(id, command.id) as {
          completion_phases: string | null;
          status: string;
          ambiguous: number | null;
        };
        if (row.status !== 'running') throw Error('Completion phase command is no longer running');
        const phase = CompletionPhaseReceiptSchema.parse({
          version: 1,
          target,
          status: 'pending',
          observedOutcome: 'unknown',
          priorEffectsUnknown: row.ambiguous === 1,
          workspaceDigest,
          ...(policyRevision ? { policyRevision } : {}),
          startedAt: Date.now(),
        });
        this.saveCompletionPhases(id, command.id, [
          ...this.completionPhases(row.completion_phases),
          phase,
        ]);
        return phase;
      })
      .immediate();
  }
  /** The original exact completed notification admits its downstream phase
   * and retains the provider fact atomically, before invoking the hook. This
   * records no hook result and grants no recovery or queue release. */
  beginCompletedProviderPhase(
    id: string,
    binding: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    threadId: string,
    turnId: string,
    workspaceDigest: string,
    policyRevision?: string,
  ): CompletionPhaseReceipt {
    return this.db
      .transaction(() => {
        const phase = this.beginCompletionPhase(
          id,
          binding,
          command,
          threadId,
          turnId,
          workspaceDigest,
          policyRevision,
        );
        const acceptance = this.db
          .prepare(
            `SELECT thread_id,turn_id,generation,ownership_pending,terminal_conflict
        FROM codex_thread_acceptances WHERE conversation_id=? AND command_id=? AND attempt=?`,
          )
          .get(id, command.id, command.attempt) as
          | {
              thread_id: string;
              turn_id: string;
              generation: number;
              ownership_pending: number;
              terminal_conflict: number;
            }
          | undefined;
        if (
          acceptance &&
          (acceptance.thread_id !== threadId ||
            acceptance.turn_id !== turnId ||
            acceptance.generation !== phase.target.generation ||
            acceptance.ownership_pending !== 0 ||
            acceptance.terminal_conflict !== 0)
        )
          throw Error('Completed provider acceptance changed or conflicted');
        const updated = this.db
          .prepare(
            `UPDATE codex_commands SET status='completed'
        WHERE conversation_id=? AND id=? AND attempt=? AND status='running'`,
          )
          .run(id, command.id, command.attempt);
        if (updated.changes !== 1) throw Error('Completed provider command attempt changed');
        const checkpoint = this.db
          .prepare(
            `UPDATE codex_thread_generations SET last_completed_turn_id=?
        WHERE conversation_id=? AND generation=? AND thread_id=?`,
          )
          .run(turnId, id, phase.target.generation, threadId);
        if (checkpoint.changes !== 1) throw Error('Completed provider generation changed');
        this.db
          .prepare(
            'UPDATE codex_conversations SET rollover_context=NULL WHERE id=? AND thread_id=?',
          )
          .run(id, threadId);
        return phase;
      })
      .immediate();
  }
  /** Original terminal owner observed no configured completion effect. This
   * is historical phase evidence only, never a native-outcome/release grant. */
  observeEmptyCompletionPhase(
    id: string,
    binding: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    threadId: string,
    turnId: string,
    workspaceDigest: string,
    policyRevision?: string,
  ) {
    this.db
      .transaction(() => {
        this.read(id, binding);
        const row = this.db
          .prepare(
            `SELECT status,ambiguous,completion_phases,
        EXISTS (SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=?
          AND result_content IS NULL) AS pending_tool
        FROM codex_commands WHERE conversation_id=? AND id=? AND attempt=?`,
          )
          .get(id, command.id, id, command.id, command.attempt) as
          | {
              status: string;
              ambiguous: number | null;
              completion_phases: string | null;
              pending_tool: number;
            }
          | undefined;
        if (
          !row ||
          row.status !== 'running' ||
          row.ambiguous === 1 ||
          row.pending_tool ||
          this.completionPhases(row.completion_phases).length !== 0
        )
          return;
        const phase = this.beginCompletionPhase(
          id,
          binding,
          command,
          threadId,
          turnId,
          workspaceDigest,
          policyRevision,
        );
        this.observeCompletionPhase(id, binding, phase.target, 'completed');
      })
      .immediate();
  }
  /** Only the original invocation promise supplies effect evidence. This is
   * historical observation, not authority to release queued work. */
  observeCompletionPhase(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    outcome: 'completed' | 'unknown',
  ) {
    this.db
      .transaction(() => {
        const phase = this.assertCompletionPhaseTarget(id, binding, target);
        if (!phase) throw Error('Completion phase receipt unavailable');
        const row = this.db
          .prepare('SELECT completion_phases FROM codex_commands WHERE conversation_id=? AND id=?')
          .get(id, target.commandId) as { completion_phases: string | null };
        const phases = this.completionPhases(row.completion_phases);
        this.saveCompletionPhases(
          id,
          target.commandId,
          phases.map((current) =>
            current.target.attempt !== target.attempt
              ? current
              : {
                  ...current,
                  status: current.status === 'completed' ? 'completed' : 'unknown',
                  observedOutcome: current.observedOutcome === 'completed' ? 'completed' : outcome,
                  observedAt: Date.now(),
                },
          ),
        );
      })
      .immediate();
  }
  /** Reconciliation-only cold entry. The original terminal and error history
   * survive; fresh native evidence cannot admit input or run a queue. */
  reconcileRetainedNativeEffects(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    expectedPhase: CompletionPhaseReceipt | undefined,
    policy: CodexNativeExecutionPolicy,
    status: 'completed' | 'interrupted' | 'failed',
    effects: SettledNativeEffects | undefined,
    assertCurrent: () => void,
    assertOriginal: () => void,
    afterNativeReconciliation?: () => void,
    observeHostResult?: RetainedHostResultObserver,
  ): void {
    this.db
      .transaction(() => {
        assertCurrent();
        assertOriginal();
        const retainedStatus = this.commandStatus(id, binding, target.commandId);
        if (
          !isDeepStrictEqual(
            this.completionPhase(id, binding, target.commandId, target.attempt),
            expectedPhase,
          ) ||
          !isDeepStrictEqual(this.nativeRecoveryTarget(id, binding), target) ||
          (retainedStatus !== 'interrupted' &&
            !(retainedStatus === 'failed' && status === 'failed' && !expectedPhase)) ||
          (expectedPhase &&
            (expectedPhase.observedOutcome !== 'completed' || expectedPhase.priorEffectsUnknown)) ||
          (status !== 'completed' && !effects) ||
          (expectedPhase && status === 'failed')
        )
          throw Error('Retained reconciliation target changed');
        if (!expectedPhase) {
          // No downstream phase was admitted: do not manufacture hook success.
          // Only the exact failed/interrupted turn with fully proved effects can retire.
          const execution = this.readNativeExecution(id, binding, {
            id: target.commandId,
            attempt: target.attempt,
          });
          if (
            status === 'completed' ||
            !effects ||
            !this.readHostCustody(id, binding) ||
            execution?.phase !== 'accepted' ||
            execution.threadId !== target.threadId ||
            execution.turnId !== target.turnId ||
            execution.generation !== target.generation ||
            execution.policy.cwd !== policy.cwd ||
            execution.policy.bindingRevision !== policy.bindingRevision ||
            this.continuationBlocker(id, binding)?.commandId !== target.commandId
          )
            throw Error('Terminal recovery lacks original owned execution evidence');
          const digest = this.assertSettledNativeHostEffects(
            id,
            binding,
            target,
            execution.policy.policyRevision,
            effects,
            observeHostResult,
            status,
          );
          this.effectSettlements.remember(id, target, digest, execution.policy.policyRevision);
          this.db
            .prepare(
              `UPDATE codex_commands SET status=?,ambiguous=0,retryable=0
            WHERE conversation_id=? AND id=? AND attempt=? AND status IN ('interrupted','failed')`,
            )
            .run(status, id, target.commandId, target.attempt);
          this.acknowledgeRecovery(id, binding, target);
          return;
        }
        // Revalidate original external authority under the writer lock. The
        // snapshot check above is consumed once; later checks retain that authority.
        this.reconcileNativeRecovery(
          id,
          binding,
          target,
          status,
          target.threadId,
          target.generation,
        );
        afterNativeReconciliation?.();
        const current = () => {
          assertCurrent();
        };
        const digest = createHash('sha256').update(this.read(id, binding).cwd).digest('hex');
        if (expectedPhase.policyRevision !== policy.policyRevision)
          this.reconcileHistoricalNativeCompletionPhase(
            id,
            binding,
            target,
            digest,
            policy,
            effects,
            current,
            observeHostResult,
          );
        else
          this.reconcileCompletionPhase(
            id,
            binding,
            target,
            digest,
            policy.policyRevision,
            effects,
            current,
            observeHostResult,
          );
        this.acknowledgeRecovery(id, binding, target);
      })
      .immediate();
  }
  private interruptedHostReceipts(id: string, commandId: string) {
    return this.db
      .prepare(
        `SELECT call_id,turn_id,tool_name,request_hash,
      result_content,result_is_error,result_effect_outcome,result_content_items FROM codex_tools WHERE conversation_id=? AND command_id=? ORDER BY call_id`,
      )
      .all(id, commandId) as Array<{
      call_id: string;
      turn_id: string | null;
      tool_name: string | null;
      request_hash: string | null;
      result_content: string | null;
      result_is_error: number | null;
      result_effect_outcome: string | null;
      result_content_items: string | null;
    }>;
  }
  private hostReceiptDigest(
    id: string,
    commandId: string,
    receipts = this.interruptedHostReceipts(id, commandId),
  ) {
    return createHash('sha256').update(JSON.stringify(receipts)).digest('hex');
  }
  /** Deployment readiness only: this neither clears recovery nor changes a
   * receipt. The caller's read transaction keeps the original evidence coherent. */
  private qualifiedDeploymentHostEffects(
    id: string,
    commandId: string,
    requireRecordedOutcomes = false,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT c.attempt,c.native_turns,c.status,c.ambiguous,c.native_execution_history,
          v.thread_generation AS generation,v.binding,v.host_custody,v.owner_kind
        FROM codex_commands c JOIN codex_conversations v ON v.id=c.conversation_id
        WHERE c.conversation_id=? AND c.id=?`,
      )
      .get(id, commandId) as
      | {
          attempt: number;
          native_turns: string | null;
          generation: number;
          status: string;
          ambiguous: number | null;
          native_execution_history: string | null;
          binding: string;
          host_custody: string | null;
          owner_kind: string | null;
        }
      | undefined;
    if (!row) return false;
    const turns = this.nativeTurns(row.native_turns).filter((turn) => turn.attempt === row.attempt);
    if (turns.length !== 1) return false;
    const target = this.nativeTarget(commandId, turns[0]);
    if (target.generation > row.generation) return false;
    const lineage = this.db
      .prepare(
        'SELECT thread_id FROM codex_thread_generations WHERE conversation_id=? AND generation=?',
      )
      .get(id, target.generation) as { thread_id: string } | undefined;
    if (lineage?.thread_id !== target.threadId) return false;
    const receipts = this.interruptedHostReceipts(id, commandId);
    if (this.effectSettlements.matches(id, target, this.hostReceiptDigest(id, commandId, receipts)))
      return true;
    // Context changes cannot infer settlement from a legacy missing outcome,
    // including a mixed command with both intrinsic reads and other effects.
    if (
      requireRecordedOutcomes &&
      receipts.some((receipt) => receipt.result_effect_outcome === null)
    )
      return false;
    // Only the shared reviewed intrinsic-read identities can qualify without
    // new native inspection. Configured MCP tools have distinct wire identities.
    // Missing results/ownership, ambiguous phases and children retain their
    // existing independent deployment fences. Today's policy grants nothing here.
    if (
      row.status !== 'completed' ||
      row.ambiguous === 1 ||
      row.owner_kind !== 'ordinary' ||
      receipts.some((receipt) => receipt.result_content === null)
    )
      return false;
    try {
      readCodexStoredAccountKey(row.binding);
      HostCodexCustodySchema.parse(JSON.parse(row.host_custody ?? 'null'));
      const execution = this.nativeExecutions(row.native_execution_history).find(
        (entry) => entry.attempt === target.attempt,
      );
      if (
        execution?.phase !== 'accepted' ||
        execution.threadId !== target.threadId ||
        execution.turnId !== target.turnId ||
        execution.generation !== target.generation
      )
        return false;
      const unknown = receipts.filter((receipt) => receipt.result_effect_outcome === 'unknown');
      return (
        unknown.length > 0 &&
        unknown.every(
          (receipt) =>
            isIntrinsicRecoveryRead(receipt.tool_name ?? '') &&
            receipt.turn_id === target.turnId &&
            !!receipt.call_id.trim() &&
            /^[a-f0-9]{64}$/.test(receipt.request_hash ?? '') &&
            receipt.result_content !== null &&
            [0, 1].includes(receipt.result_is_error!),
        )
      );
    } catch {
      return false; // Incomplete historical custody is never replaced with a grant.
    }
  }
  /** Compare one fresh native observation with the original durable host receipts.
   * Used by terminal-effect and completion-phase recovery; never changes results. */
  private assertSettledNativeHostEffects(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    policyRevision: string | undefined,
    effects: SettledNativeEffects,
    observeHostResult?: RetainedHostResultObserver,
    status: 'interrupted' | 'failed' = 'interrupted',
  ) {
    const observed = settledNativeEffectCalls(effects, id, target, status);
    const calls = observed.filter((call) => call.threadId === target.threadId);
    const childCalls = observed.filter((call) => call.threadId !== target.threadId);
    const receipts = this.interruptedHostReceipts(id, target.commandId);
    const byId = new Map(receipts.map((receipt) => [receipt.call_id, receipt]));
    let ownedExecution = false;
    let originalExecution: ReturnType<CodexConversationStore['readNativeExecution']>;
    let originalCustody: ReturnType<CodexConversationStore['readHostCustody']>;
    if (
      observed.some(
        (call) =>
          call.threadId !== target.threadId ||
          byId.get(call.callId)?.result_effect_outcome !== 'settled',
      )
    ) {
      // Old owned-local sources disabled project hooks. Positive original
      // custody plus accepted policy qualify only this historical cohort.
      // Returned failures of intrinsic reads have no mutation to reconcile.
      // Preserve their original outcome; this never settles unknown writes.
      try {
        originalExecution = this.readNativeExecution(id, binding, {
          id: target.commandId,
          attempt: target.attempt,
        });
        originalCustody = this.readHostCustody(id, binding);
        ownedExecution =
          !!originalCustody &&
          originalExecution?.phase === 'accepted' &&
          originalExecution.turnId === target.turnId &&
          originalExecution.threadId === target.threadId &&
          originalExecution.generation === target.generation &&
          originalExecution.policy.policyRevision === policyRevision;
      } catch {
        /* Unavailable original owned-local evidence retains the fence. */
      }
    }
    if (childCalls.some((call) => !ownedExecution || !call.intrinsicRead))
      throw annotateAuthorityFailure(
        Error('Terminal child host effects require original owned read authority'),
        'recovery.host_receipt.child_call',
      );
    // Explicitly typed so each refusal narrows the receipt fields that follow.
    const refuse: (condition: string) => never = (condition) => {
      throw annotateAuthorityFailure(
        Error('Native terminal host effects lack matching settled receipts'),
        `recovery.host_receipt.${condition}`,
      );
    };
    // Call ids are unique: observation refuses a duplicated item identity.
    const callIds = new Set(calls.map((call) => call.callId));
    // Every receipt must belong to an observed call of the exact turn.
    if (receipts.some((receipt) => !callIds.has(receipt.call_id))) refuse('receipt_without_call');
    for (const call of calls) {
      const receipt = byId.get(call.callId);
      if (!receipt) {
        // Host execution claims its codex_tools row (claimTool) before the
        // executor is entered, and rows are never deleted. A call without one
        // was refused before execution, e.g. a host tool admission timeout
        // that closed the transport. Codex records it as a failed call; that
        // known refusal is settled with no host effect. An unclaimed call that
        // Codex reports as successful contradicts the ledger and still refuses.
        if (!call.isError) refuse('unclaimed_success');
        continue;
      }
      const evidence = (): RetainedNativeEffectEvidence => ({
        target,
        execution: originalExecution!,
        custody: originalCustody!,
        diagnostic: this.commandLifecycle(id, binding, target.commandId).diagnostic,
        callId: call.callId,
        requestHash: call.requestHash,
        effectOutcome: receipt.result_effect_outcome,
        contentItems: receipt.result_content_items,
      });
      if (
        receipt.turn_id !== target.turnId ||
        receipt.tool_name !== call.toolName ||
        receipt.request_hash !== call.requestHash
      )
        refuse('identity');
      if (receipt.result_content === null) refuse('result_missing');
      if (receipt.result_is_error !== Number(call.isError)) refuse('error_mismatch');
      if (!(
        receipt.result_effect_outcome === 'settled' ||
        (receipt.result_effect_outcome === null && !call.isError) ||
        (call.readOnly &&
          ownedExecution &&
          (receipt.result_effect_outcome === null || call.intrinsicRead)) ||
        (call.toolName === 'TaskExecution' &&
          ownedExecution &&
          hasRetainedTaskExecutionResult(
            id,
            binding,
            this.read(id, binding).cwd,
            call.arguments,
            { content: receipt.result_content, isError: call.isError },
            evidence,
          )) ||
        (ownedExecution &&
          observeHostResult?.(
            call,
            { content: receipt.result_content, isError: call.isError },
            evidence,
          ) === true)
      ))
        refuse(ownedExecution ? 'effect_unsettled' : 'effect_unsettled_without_owned_execution');
    }
    return createHash('sha256').update(JSON.stringify(receipts)).digest('hex');
  }

  /** A fresh account/workspace authority boundary supplies this reconciliation.
   * It consumes original success evidence and never invokes a hook or tool. */
  reconcileCompletionPhase(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    workspaceDigest: string,
    policyRevision?: string,
    interruptedEffects?: SettledNativeEffects,
    assertCurrent?: () => void,
    observeHostResult?: RetainedHostResultObserver,
  ) {
    this.db
      .transaction(() => {
        // A busy-wait for the write lock cannot extend an earlier authority
        // observation. The original caller rechecks synchronously under lock.
        assertCurrent?.();
        const phase = this.assertCompletionPhaseTarget(id, binding, target, true);
        this.assertNoPendingThreadDispatch(id, binding);
        this.assertNoPendingThreadOwnership(id, binding);
        if (
          !phase ||
          phase.observedOutcome !== 'completed' ||
          phase.workspaceDigest !== workspaceDigest ||
          phase.policyRevision !== policyRevision
        )
          throw Error('Completion phase success or workspace authority remains unknown');
        const row = this.db
          .prepare(
            'SELECT completion_phases,status FROM codex_commands WHERE conversation_id=? AND id=?',
          )
          .get(id, target.commandId) as { completion_phases: string | null; status: string };
        if (row.status === 'interrupted' && interruptedEffects && !phase.priorEffectsUnknown) {
          if (!assertCurrent) throw Error('Interrupted effect recovery authority unavailable');
          const digest = this.assertSettledNativeHostEffects(
            id,
            binding,
            target,
            phase.policyRevision,
            interruptedEffects,
            observeHostResult,
          );
          this.effectSettlements.remember(id, target, digest, phase.policyRevision);
        } else if (!['running', 'completed'].includes(row.status))
          throw Error('Completion phase requires the exact completed native outcome');
        this.saveCompletionPhases(
          id,
          target.commandId,
          this.completionPhases(row.completion_phases).map((current) =>
            current.target.attempt !== target.attempt
              ? current
              : { ...current, status: 'completed', reconciledAt: Date.now() },
          ),
        );
        if (!phase.priorEffectsUnknown)
          this.db
            .prepare(
              `UPDATE codex_commands SET ambiguous=CASE WHEN EXISTS (SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? AND result_content IS NULL) THEN 1 ELSE 0 END WHERE conversation_id=? AND id=? AND attempt=?`,
            )
            .run(id, target.commandId, id, target.commandId, target.attempt);
      })
      .immediate();
  }

  /** Settle historical effects after an owning admission selects a new policy.
   * The accepted receipt proves the ORIGINAL scope; it is never permission to
   * execute under that scope again. Fresh current authority remains mandatory
   * under the writer lock, and the normal phase/hash/receipt checks still run. */
  reconcileHistoricalNativeCompletionPhase(
    id: string,
    binding: AccountBinding,
    target: CodexNativeTurnTarget,
    workspaceDigest: string,
    currentPolicy: CodexNativeExecutionPolicy,
    interruptedEffects: SettledNativeEffects | undefined,
    assertCurrent: () => void,
    observeHostResult?: RetainedHostResultObserver,
  ) {
    const current = () => {
      if (typeof assertCurrent !== 'function')
        throw Error('Historical settlement owner unavailable');
      const result: unknown = assertCurrent();
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => {});
        throw Error('Historical settlement owner must be synchronous');
      }
    };
    this.db
      .transaction(() => {
        current();
        const policy = NativeExecutionPolicySnapshotSchema.parse(currentPolicy);
        const receipt = this.readNativeExecution(id, binding, {
          id: target.commandId,
          attempt: target.attempt,
        });
        if (
          !receipt ||
          receipt.phase !== 'accepted' ||
          receipt.threadId !== target.threadId ||
          receipt.turnId !== target.turnId ||
          receipt.generation !== target.generation ||
          receipt.policy.cwd !== policy.cwd ||
          receipt.policy.bindingRevision !== policy.bindingRevision
        )
          throw Error('Historical native execution receipt changed');
        this.reconcileCompletionPhase(
          id,
          binding,
          target,
          workspaceDigest,
          receipt.policy.policyRevision,
          interruptedEffects,
          () => {
            current();
            // A synchronous owner may reenter the store. Its final boundary must
            // not revoke/replace the historical receipt between observation and use.
            if (
              !isDeepStrictEqual(
                this.readNativeExecution(id, binding, {
                  id: target.commandId,
                  attempt: target.attempt,
                }),
                receipt,
              )
            )
              throw Error('Historical native execution receipt changed');
          },
          observeHostResult,
        );
      })
      .immediate();
  }

  /** Outcome evidence lives with its existing exact command attempt. Observers
   * cannot replace the first recorded native cause or rewrite command input. */
  recordTransportDiagnostic(
    id: string,
    binding: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    diagnostic: CommandTransportDiagnostic,
  ) {
    const checked = CommandTransportDiagnosticSchema.parse(diagnostic);
    this.db
      .transaction(() => {
        this.read(id, binding);
        const row = this.db
          .prepare(
            'SELECT transport_diagnostic FROM codex_commands WHERE conversation_id=? AND id=? AND attempt=?',
          )
          .get(id, command.id, command.attempt) as
          { transport_diagnostic: string | null } | undefined;
        if (!row) throw Error('Transport diagnostic command attempt changed');
        const history = row.transport_diagnostic
          ? CommandTransportDiagnosticHistorySchema.parse(JSON.parse(row.transport_diagnostic))
          : [];
        if (
          history.some(
            (entry) =>
              entry.attempt === command.attempt && entry.diagnostic.stage === checked.stage,
          )
        )
          return;
        const next = CommandTransportDiagnosticHistorySchema.parse([
          ...history,
          { attempt: command.attempt, diagnostic: checked },
        ]);
        this.db
          .prepare(
            'UPDATE codex_commands SET transport_diagnostic=? WHERE conversation_id=? AND id=? AND attempt=?',
          )
          .run(JSON.stringify(next), id, command.id, command.attempt);
      })
      .immediate();
  }

  /** Read-only projection over command/acceptance receipts; no new lifecycle owner. */
  commandLifecycle(id: string, binding: AccountBinding, commandId: string) {
    this.read(id, binding);
    const row = this.db
      .prepare(
        `SELECT ${PreDispatchCandidateEvidenceSql},c.completion_phases AS retained_completion_phases,c.ambiguous,c.transport_diagnostic
      FROM codex_commands c WHERE c.conversation_id=? AND c.id=?`,
      )
      .get(id, commandId) as
      | {
          id: string;
          status: CodexCommand['status'];
          attempt: number;
          ambiguous: number | null;
          pre_dispatch_failure: number;
          native_execution_history: string | null;
          dispatch_conflict: number;
          capacity_recovery: string | null;
          input: string | null;
          native_turns: string | null;
          transport_diagnostic: string | null;
          completion_phases: string | null;
          retained_completion_phases: string | null;
        }
      | undefined;
    if (!row) throw Error('Command lifecycle unavailable');
    const completionPhase = this.completionPhases(row.retained_completion_phases).find(
      (phase) => phase.target.attempt === row.attempt,
    );
    const diagnosticHistory = row.transport_diagnostic
      ? CommandTransportDiagnosticHistorySchema.parse(JSON.parse(row.transport_diagnostic))
      : [];
    const diagnostic = diagnosticHistory.find((entry) => entry.attempt === row.attempt)?.diagnostic;
    const targets = this.nativeTurns(row.native_turns).filter(
      (turn) => turn.attempt === row.attempt,
    );
    const nativeTarget =
      targets.length === 1 ? this.nativeTarget(commandId, targets[0]) : undefined;
    if (completionPhase && !isDeepStrictEqual(completionPhase.target, nativeTarget))
      throw Error('Completion phase target changed');
    const canReconcilePhase =
      ['running', 'completed'].includes(row.status) &&
      completionPhase?.observedOutcome === 'completed' &&
      !(completionPhase.priorEffectsUnknown && row.ambiguous === 1) &&
      completionPhase.status !== 'completed' &&
      !this.db
        .prepare(
          'SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? AND result_content IS NULL LIMIT 1',
        )
        .get(id, commandId);
    const undispatched =
      (row.status === 'failed' || (row.status === 'queued' && row.pre_dispatch_failure === 1)) &&
      !!this.undispatchedInput(row);
    const preEffectFailure = row.status === 'failed' && undispatched;
    const queuedEffectsUnknown =
      row.status === 'queued' && row.pre_dispatch_failure === 1 && !undispatched;
    const state =
      row.status === 'queued'
        ? 'queued'
        : row.status === 'running'
          ? 'executing'
          : row.status === 'completed'
            ? 'completed'
            : preEffectFailure
              ? 'pre_effect_failure'
              : row.ambiguous === 1
                ? 'ambiguous_effect'
                : 'terminal_failure';
    return {
      commandId,
      attempt: row.attempt,
      state,
      ...(completionPhase ? { completionPhase } : {}),
      effectStatus:
        queuedEffectsUnknown ||
        (completionPhase && completionPhase.status !== 'completed') ||
        (row.ambiguous === 1 && !preEffectFailure)
          ? 'unknown'
          : row.status === 'completed'
            ? 'completed'
            : 'not_established',
      nextAction: queuedEffectsUnknown
        ? 'inspect_retained_work'
        : canReconcilePhase
          ? 'reconcile_completion_phase'
          : state === 'ambiguous_effect'
            ? 'reconcile_native_outcome'
            : state === 'pre_effect_failure'
              ? 'retry_admission'
              : state === 'queued'
                ? 'wait_for_admission'
                : state === 'executing'
                  ? 'wait_for_native_outcome'
                  : 'inspect_retained_work',
      ...(nativeTarget ? { nativeTarget } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      ...(diagnosticHistory.length ? { diagnosticHistory } : {}),
    };
  }

  commands(id: string, b: AccountBinding): CodexCommand[] {
    this.read(id, b);
    return (
      this.hotReadStatement('commands').all(id) as {
        input: string;
        status: CodexCommand['status'];
        attempt: number;
      }[]
    ).map((row) => ({
      ...CommandInput.parse(JSON.parse(row.input)),
      status: row.status,
      attempt: row.attempt,
    }));
  }
  /** Metadata selects only possible saved inputs; the exact candidate still
   * passes assertUndispatchedCommand and the public receipt/custody proof. */
  undispatchedRecoveryCandidateIds(id: string, binding: AccountBinding): string[] {
    this.read(id, binding);
    return (
      this.db
        .prepare(
          `SELECT id FROM codex_commands WHERE conversation_id=? AND
       (status='queued' OR (status='failed' AND pre_dispatch_failure=1)) ORDER BY sequence`,
        )
        .all(id) as Array<{ id: string }>
    ).map((row) => row.id);
  }
  /** Polling must not deserialize historical prompts, images, or tool inputs. */
  /** Current inference snapshots only; never hydrate completed prompts/images
   * for a runtime or tool authorization fence.
   */
  nextQueuedCommandId(id: string, binding: AccountBinding): string | undefined {
    this.read(id, binding);
    const row = this.db
      .prepare(
        "SELECT id FROM codex_commands WHERE conversation_id=? AND status='queued' ORDER BY sequence LIMIT 1",
      )
      .get(id) as { id: string } | undefined;
    return row?.id;
  }
  pendingModelSelections(
    id: string,
    binding: AccountBinding,
  ): Array<{ model: string; thinking: string | null }> {
    this.read(id, binding);
    const rows = this.hotReadStatement('pendingModelSelections').all(id);
    return z
      .array(
        z.strictObject({
          model: z.string().min(1).nullable(),
          thinking: z.string().min(1).nullable(),
        }),
      )
      .parse(rows)
      .map(({ model, thinking }) => ({ model: model ?? binding.model, thinking }));
  }
  queueOverview(id: string, b: AccountBinding) {
    this.read(id, b);
    const limit = 100;
    const queued = this.db
      .prepare(
        "SELECT id, substr(json_extract(input, '$.prompt'), 1, 160) AS preview FROM codex_commands WHERE conversation_id=? AND status='queued' AND NOT EXISTS (SELECT 1 FROM codex_capacity_continuations child WHERE child.conversation_id=codex_commands.conversation_id AND child.command_id=codex_commands.id AND child.ordinal>0) ORDER BY sequence LIMIT ?",
      )
      .all(id, limit + 1) as Array<{ id: string; preview: string }>;
    const cancelled = this.db
      .prepare(
        "SELECT id FROM codex_commands WHERE conversation_id=? AND status='cancelled' AND NOT EXISTS (SELECT 1 FROM codex_capacity_continuations child WHERE child.conversation_id=codex_commands.conversation_id AND child.command_id=codex_commands.id AND child.ordinal>0) ORDER BY sequence DESC LIMIT ?",
      )
      .all(id, limit + 1) as Array<{ id: string }>;
    return {
      queued: queued.slice(0, limit),
      cancelledIds: cancelled.slice(0, limit).map((c) => c.id),
      hasMore: queued.length > limit,
    };
  }
  /** Queued commands no start has ever claimed. A row that a failed start or a
   * retry put back in line is excluded: it may already have run, or be recorded,
   * in the wording it was claimed with. */
  unstartedCommandIds(id: string, b: AccountBinding): Set<string> {
    this.read(id, b);
    const rows = this.db
      .prepare(
        `SELECT id FROM codex_commands WHERE conversation_id=? AND status='queued'
          AND attempt=1 AND pre_dispatch_failure=0 AND original_input IS NULL
          AND native_turns IS NULL AND native_execution_history IS NULL`,
      )
      .all(id) as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }
  /** Lightweight status for the frequent session metadata poll. It deliberately
   * leaves command JSON in SQLite: full command deserialization can include
   * historical prompts and image payloads. */
  queueSummary(id: string, b: AccountBinding) {
    this.read(id, b);
    const counts = this.db
      .prepare(
        "SELECT SUM(status='queued' AND NOT EXISTS (SELECT 1 FROM codex_capacity_continuations child WHERE child.conversation_id=codex_commands.conversation_id AND child.command_id=codex_commands.id AND child.ordinal>0)) AS queued, SUM(status='interrupted' AND recovery_acknowledged=0) AS interrupted, SUM(status='failed' AND recovery_acknowledged=0) AS failed FROM codex_commands WHERE conversation_id=? AND NOT EXISTS (SELECT 1 FROM codex_capacity_continuations lineage JOIN codex_capacity_continuations resolved ON resolved.conversation_id=lineage.conversation_id AND resolved.source_command_id=lineage.source_command_id WHERE lineage.conversation_id=codex_commands.conversation_id AND lineage.command_id=codex_commands.id AND resolved.terminal='completed')",
      )
      .get(id) as { queued: number | null; interrupted: number | null; failed: number | null };
    const latest = this.db
      .prepare(
        "SELECT json_extract(input, '$.model') AS model, json_extract(input, '$.reasoningEffort') AS reasoning_effort, json_type(input, '$.reasoningEffort') AS reasoning_effort_type FROM codex_commands WHERE conversation_id=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(id) as
      | {
          model: string | null;
          reasoning_effort: string | null;
          reasoning_effort_type: string | null;
        }
      | undefined;
    const failed = this.db
      .prepare(
        `SELECT id,attempt,retry_not_before,retryable,ambiguous
        FROM codex_commands
        WHERE conversation_id=? AND status='failed' AND recovery_acknowledged=0 AND NOT EXISTS (SELECT 1 FROM codex_capacity_continuations lineage JOIN codex_capacity_continuations resolved ON resolved.conversation_id=lineage.conversation_id AND resolved.source_command_id=lineage.source_command_id WHERE lineage.conversation_id=codex_commands.conversation_id AND lineage.command_id=codex_commands.id AND resolved.terminal='completed')
        ORDER BY sequence DESC LIMIT 1`,
      )
      .get(id) as
      | {
          id: string;
          attempt: number;
          retry_not_before: number | null;
          retryable: number | null;
          ambiguous: number | null;
        }
      | undefined;
    const operation = this.db
      .prepare(
        `SELECT id,${PreDispatchCandidateSql} AS pre_dispatch_candidate,
          EXISTS (SELECT 1 FROM codex_capacity_continuations cp WHERE cp.conversation_id=c.conversation_id AND cp.command_id=c.id AND cp.terminal='capacity') AS capacity_candidate
        FROM codex_commands c WHERE conversation_id=? AND (
          (status IN ('failed','interrupted','completed') AND (ambiguous=1 OR
            (recovery_acknowledged=0 AND (transport_diagnostic IS NOT NULL OR completion_phases IS NOT NULL)) OR
            EXISTS (SELECT 1 FROM codex_tools t WHERE t.conversation_id=c.conversation_id AND t.command_id=c.id AND t.result_content IS NULL)))
          OR (status='queued' AND pre_dispatch_failure=1)) ORDER BY sequence DESC LIMIT 1`,
      )
      .get(id) as
      { id: string; capacity_candidate: number; pre_dispatch_candidate: number } | undefined;
    // Possible positive receipt exceptions need the same retained-effects audit.
    // A newer qualified receipt must not hide older unknown effect custody.
    const heldOperation =
      operation?.capacity_candidate || operation?.pre_dispatch_candidate
        ? this.unsettledCommandEffects(id)?.commandId
        : undefined;
    const operationId = operation?.capacity_candidate
      ? heldOperation
      : (heldOperation ?? operation?.id);
    const capacity = this.capacityRecovery(id, b);
    return {
      ...(operationId ? { operation: this.commandLifecycle(id, b, operationId) } : {}),
      ...(capacity
        ? {
            capacityRecovery: {
              id: capacity.id,
              sourceCommandId: capacity.sourceCommandId,
              status: capacity.status,
              attempts: capacity.attempts,
              maxAttempts: capacity.maxAttempts,
              requiresInspection: this.capacityRequiresInspection(id, capacity.sourceCommandId),
              ...(capacity.nextRetryAt ? { nextRetryAt: capacity.nextRetryAt } : {}),
            },
          }
        : {}),
      queued: counts.queued ?? 0,
      interrupted: counts.interrupted ?? 0,
      failed: counts.failed ?? 0,
      model: latest?.model ?? b.model,
      // SQLite's json_extract returns null for either an omitted property or
      // an explicit JSON null. json_type keeps the user's explicit reset.
      reasoningEffort:
        latest?.reasoning_effort_type === null ? undefined : latest?.reasoning_effort,
      ...(failed?.retry_not_before ? { retryAvailableAt: failed.retry_not_before } : {}),
      ...(failed ? { retryable: failed.retryable === 1 && !this.retryFenced(id, failed) } : {}),
      ...(failed ? { requiresRetryConfirmation: failed.ambiguous === 1 } : {}),
    };
  }
  /** Lifecycle callers must use this raw snapshot rather than the UI-oriented
   * queue summary, which intentionally degrades errors to an empty result. */
  lifecycleQueue(id: string, b: AccountBinding) {
    const conversation = this.read(id, b);
    const counts = this.db
      .prepare(
        "SELECT SUM(status='queued') AS queued, SUM(status='running') AS running FROM codex_commands WHERE conversation_id=?",
      )
      .get(id) as { queued: number | null; running: number | null };
    return {
      queued: counts.queued ?? 0,
      running: counts.running ?? 0,
      recovery: !!conversation.recovery,
    };
  }
  /** Retain the command ID so a retried send cannot resurrect cancelled work. */
  cancelQueued(
    id: string,
    b: AccountBinding,
    commandId: string,
  ): 'cancelled' | 'not_queued' | 'not_found' {
    return this.db.transaction(() => {
      this.read(id, b);
      if (
        this.db
          .prepare(
            'SELECT 1 FROM codex_capacity_continuations WHERE conversation_id=? AND command_id=? AND ordinal>0',
          )
          .get(id, commandId)
      )
        return 'not_queued';
      const candidate = this.db
        .prepare(
          `SELECT ${PreDispatchCandidateEvidenceSql} FROM codex_commands c WHERE c.conversation_id=? AND c.id=?`,
        )
        .get(id, commandId) as PreDispatchEvidence | undefined;
      if (
        candidate?.status === 'queued' &&
        candidate.pre_dispatch_failure === 1 &&
        !this.undispatchedInput(candidate)
      )
        throw Error(
          'Queued pre-dispatch recovery evidence changed; retained effects require inspection',
        );
      const update = this.db
        .prepare(
          "UPDATE codex_commands SET status='cancelled' WHERE conversation_id=? AND id=? AND status='queued'",
        )
        .run(id, commandId);
      const row = this.db
        .prepare('SELECT status FROM codex_commands WHERE conversation_id=? AND id=?')
        .get(id, commandId) as { status: string } | undefined;
      if (!row) return 'not_found';
      if (row.status !== 'cancelled') return 'not_queued';
      // A retry against an existing cancellation is idempotent, but it must not
      // clear a recovery fence that was retained for another uncertain action.
      if (update.changes === 0) return 'cancelled';
      // Cancellation resolves a recovery fence only when it removes all work
      // and all *unacknowledged* interrupted/failed uncertainty. An earlier
      // recovery acknowledgement is durable per command, so old history does
      // not block cancellation after a later restart.
      const unresolved = this.db
        .prepare(
          "SELECT 1 FROM codex_commands WHERE conversation_id=? AND (status IN ('queued','running') OR (status IN ('interrupted','failed') AND recovery_acknowledged=0)) LIMIT 1",
        )
        .get(id);
      if (!unresolved && !this.unsettledCommandEffects(id))
        this.db.prepare('UPDATE codex_conversations SET recovery=0 WHERE id=?').run(id);
      return 'cancelled';
    })();
  }
  /** Provider call IDs do not provide semantic side-effect deduplication. Some
   * provider-native tools also execute outside claimTool(), so every ambiguous
   * turn requires explicit confirmation rather than guessing that it was safe. */
  private retryFenced(id: string, command?: { id: string; attempt: number }): boolean {
    return !!(
      (command &&
        this.db
          .prepare(
            'SELECT 1 FROM codex_capacity_continuations WHERE conversation_id=? AND (command_id=? OR source_command_id=?)',
          )
          .get(id, command.id, command.id)) ||
      this.db
        .prepare(
          "SELECT 1 FROM codex_capacity_recoveries WHERE conversation_id=? AND json_extract(data,'$.status') IN ('waiting','queued','running')",
        )
        .get(id) ||
      this.db
        .prepare('SELECT 1 FROM codex_pending_thread_dispatches WHERE conversation_id=?')
        .get(id) ||
      this.db
        .prepare(
          'SELECT 1 FROM codex_thread_acceptances WHERE conversation_id=? AND ownership_pending=1',
        )
        .get(id) ||
      (command &&
        this.db
          .prepare(
            'SELECT 1 FROM codex_thread_acceptances WHERE conversation_id=? AND command_id=? AND attempt=?',
          )
          .get(id, command.id, command.attempt))
    );
  }
  retryLatestFailed(
    id: string,
    b: AccountBinding,
    now = Date.now(),
    confirmAmbiguous = false,
  ): 'queued' | 'not_found' | 'too_early' | 'not_retryable' | 'confirmation_required' {
    return this.db.transaction(() => {
      this.read(id, b);
      // A pending replacement still owns this exact attempt. Retry must not
      // mutate its identity before admission or ownership reconciliation.
      if (this.retryFenced(id)) return 'not_retryable';
      const row = this.db
        .prepare(
          `SELECT ${PreDispatchCandidateEvidenceSql},c.retry_not_before,c.retryable,c.ambiguous
          FROM codex_commands c
          WHERE c.conversation_id=? AND c.status='failed' AND c.recovery_acknowledged=0
          ORDER BY c.sequence DESC LIMIT 1`,
        )
        .get(id) as
        | (PreDispatchEvidence & {
            retry_not_before: number | null;
            retryable: number | null;
            ambiguous: number | null;
          })
        | undefined;
      if (!row) return 'not_found';
      // A durable native ACK is not a failed dispatch, including ledgers written
      // by older transport callbacks. Ownership repair cannot authorize replay.
      if (this.retryFenced(id, row)) return 'not_retryable';
      if (row.retryable !== 1) return 'not_retryable';
      if (row.retry_not_before && now < row.retry_not_before) return 'too_early';
      if (row.ambiguous === 1 && !confirmAmbiguous) return 'confirmation_required';
      const preDispatch = row.pre_dispatch_failure === 1;
      if (preDispatch && !this.undispatchedInput(row)) return 'not_retryable';
      // This exact retry transition consumes known never-submitted custody for
      // its new attempt. Generic confirmation cannot qualify a conflicting marker.
      const update = this.db
        .prepare(
          "UPDATE codex_commands SET status='queued', recovery_acknowledged=1, retry_not_before=NULL, attempt=attempt+1, pre_dispatch_failure=CASE WHEN ? THEN 0 ELSE pre_dispatch_failure END, ambiguous=CASE WHEN ? THEN 0 ELSE ambiguous END WHERE conversation_id=? AND id=? AND status='failed' AND attempt=?",
        )
        .run(preDispatch ? 1 : 0, preDispatch ? 1 : 0, id, row.id, row.attempt);
      return update.changes === 1 ? 'queued' : 'not_retryable';
    })();
  }
  private nativeExecutions(raw: string | null): CodexNativeExecutionReceipt[] {
    if (raw === null) return [];
    if (Buffer.byteLength(raw) > 512 * 1024)
      throw Error('Native execution history capacity exceeded');
    return NativeExecutionHistorySchema.parse(JSON.parse(raw));
  }
  private saveNativeExecutions(
    id: string,
    commandId: string,
    history: CodexNativeExecutionReceipt[],
  ) {
    const value = JSON.stringify(NativeExecutionHistorySchema.parse(history));
    if (Buffer.byteLength(value) > 512 * 1024)
      throw Error('Native execution history capacity exceeded');
    const result = this.db
      .prepare(
        'UPDATE codex_commands SET native_execution_history=? WHERE conversation_id=? AND id=?',
      )
      .run(value, id, commandId);
    if (result.changes !== 1) throw Error('Native execution command unavailable');
  }
  /** Private observations only. The current trusted runtime owner must assert its
   * existing binding before preparing/reading/accepting or using this receipt.
   * This history is not a permission grant or authorization to replay an RPC. */
  readNativeExecutionHistory(
    id: string,
    b: AccountBinding,
    commandId: string,
  ): CodexNativeExecutionReceipt[] {
    this.read(id, b);
    const row = this.hotReadStatement('nativeExecutionHistory').get(id, commandId) as
      { native_execution_history: string | null } | undefined;
    return row ? this.nativeExecutions(row.native_execution_history) : [];
  }
  readNativeExecution(
    id: string,
    b: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
  ): CodexNativeExecutionReceipt | undefined {
    return this.readNativeExecutionHistory(id, b, command.id).find(
      (receipt) => receipt.attempt === command.attempt,
    );
  }
  prepareNativeExecution(
    id: string,
    b: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    threadId: string,
    policy: CodexNativeExecutionPolicy,
  ): void {
    this.db.transaction(() => {
      const state = this.read(id, b);
      const active = this.db
        .prepare(
          'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
        )
        .get(id, command.id) as
        { status: string; attempt: number; native_turns: string | null } | undefined;
      if (active?.status !== 'running' || active.attempt !== command.attempt)
        throw Error('Native execution preparation identity changed');
      const pending = this.db
        .prepare(
          'SELECT parent_thread_id,thread_id,command_id,attempt,parent_generation FROM codex_pending_thread_dispatches WHERE conversation_id=?',
        )
        .get(id) as
        | {
            parent_thread_id: string | null;
            thread_id: string;
            command_id: string;
            attempt: number;
            parent_generation: number | null;
          }
        | undefined;
      let generation = state.threadGeneration;
      let replacement: { parentThreadId: string | null; parentGeneration: number } | undefined;
      if (pending) {
        if (
          pending.parent_thread_id !== (state.threadId ?? null) ||
          pending.parent_generation !== state.threadGeneration ||
          pending.thread_id !== threadId ||
          pending.command_id !== command.id ||
          pending.attempt !== command.attempt ||
          pending.thread_id === pending.parent_thread_id
        )
          throw Error('Native execution pending replacement identity or generation changed');
        replacement = {
          parentThreadId: pending.parent_thread_id,
          parentGeneration: state.threadGeneration,
        };
        generation += pending.parent_thread_id === null ? 0 : 1;
      } else if (state.threadId !== threadId)
        throw Error('Native execution preparation thread changed');
      const snapshot = NativeExecutionPolicySnapshotSchema.parse(policy);
      const history = this.readNativeExecutionHistory(id, b, command.id);
      const existing = history.find((receipt) => receipt.attempt === command.attempt);
      if (existing) {
        if (
          existing.threadId !== threadId ||
          existing.generation !== generation ||
          (pending && !isDeepStrictEqual(existing.replacement, replacement)) ||
          !isDeepStrictEqual(existing.policy, snapshot)
        )
          throw Error('Native execution preparation changed');
        return;
      }
      if (
        this.nativeTurns(active.native_turns).some((turn) => turn.attempt === command.attempt) ||
        this.db
          .prepare(
            'SELECT 1 FROM codex_capacity_native_acks WHERE conversation_id=? AND command_id=? AND attempt=?',
          )
          .get(id, command.id, command.attempt) ||
        this.db
          .prepare(
            'SELECT 1 FROM codex_thread_acceptances WHERE conversation_id=? AND command_id=? AND attempt=?',
          )
          .get(id, command.id, command.attempt)
      )
        throw Error('Native execution policy was not prepared before acknowledgement');
      const receipt = NativeExecutionReceiptSchema.parse({
        version: 1,
        phase: 'prepared',
        attempt: command.attempt,
        threadId,
        generation,
        ...(replacement ? { replacement } : {}),
        policy: snapshot,
        preparedAt: Date.now(),
      });
      this.saveNativeExecutions(id, command.id, [...history, receipt]);
    })();
  }
  /** Link an existing parsed native ACK. A caller-supplied turn string, queued
   * command or prepared base profile cannot create native turn acceptance. */
  acceptNativeExecution(
    id: string,
    b: AccountBinding,
    command: Pick<CodexCommand, 'id' | 'attempt'>,
    threadId: string,
    turnId: string,
  ): void {
    this.db.transaction(() => {
      const state = this.read(id, b);
      const active = this.db
        .prepare(
          'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
        )
        .get(id, command.id) as
        { status: string; attempt: number; native_turns: string | null } | undefined;
      if (
        active?.status !== 'running' ||
        active.attempt !== command.attempt ||
        state.threadId !== threadId
      )
        throw Error('Native execution acknowledgement identity changed');
      // NativeTurnTarget intentionally hides ownership-pending turns from control
      // authority. This observation links only its exact already-persisted ACK.
      const targets = this.nativeTurns(active.native_turns).filter(
        (turn) => turn.attempt === command.attempt,
      );
      const target = targets[0];
      if (
        targets.length !== 1 ||
        target.threadId !== threadId ||
        target.turnId !== turnId ||
        target.generation !== state.threadGeneration
      )
        throw Error('Native execution acknowledgement unavailable or changed');
      const ownership = this.pendingThreadOwnership(id, b);
      if (
        ownership &&
        (ownership.commandId !== command.id ||
          ownership.attempt !== command.attempt ||
          ownership.threadId !== threadId ||
          ownership.turnId !== turnId ||
          ownership.generation !== target.generation)
      )
        throw Error('Native execution pending ownership changed');
      const history = this.readNativeExecutionHistory(id, b, command.id);
      const existing = history.find((receipt) => receipt.attempt === command.attempt);
      if (!existing || existing.threadId !== threadId || existing.generation !== target.generation)
        throw Error('Native execution preparation unavailable or changed');
      if (existing.replacement) {
        const origin = existing.replacement;
        const accepted = this.readThreadAcceptances(id, b).filter(
          (receipt) => receipt.commandId === command.id && receipt.attempt === command.attempt,
        );
        const lineage = this.db
          .prepare(
            'SELECT thread_id,parent_thread_id FROM codex_thread_generations WHERE conversation_id=? AND generation=?',
          )
          .get(id, target.generation) as
          { thread_id: string; parent_thread_id: string | null } | undefined;
        const parent =
          origin.parentThreadId === null
            ? undefined
            : (this.db
                .prepare(
                  'SELECT thread_id FROM codex_thread_generations WHERE conversation_id=? AND generation=?',
                )
                .get(id, origin.parentGeneration) as { thread_id: string } | undefined);
        if (
          target.generation !==
            origin.parentGeneration + (origin.parentThreadId === null ? 0 : 1) ||
          lineage?.thread_id !== threadId ||
          lineage.parent_thread_id !== origin.parentThreadId ||
          (origin.parentThreadId !== null && parent?.thread_id !== origin.parentThreadId) ||
          accepted.length !== 1 ||
          accepted[0].threadId !== threadId ||
          accepted[0].turnId !== turnId ||
          accepted[0].generation !== target.generation ||
          accepted[0].terminalConflict
        )
          throw Error('Native execution replacement acknowledgement or lineage changed');
      }
      if (existing.phase === 'accepted') {
        if (existing.turnId !== turnId) throw Error('Native execution acknowledgement changed');
        return;
      }
      const accepted = NativeExecutionReceiptSchema.parse({
        ...existing,
        phase: 'accepted',
        turnId,
        acceptedAt: Date.now(),
      });
      this.saveNativeExecutions(
        id,
        command.id,
        history.map((receipt) => (receipt === existing ? accepted : receipt)),
      );
    })();
  }
  private nativeTurns(raw: string | null) {
    if (raw === null) return [] as z.infer<typeof NativeTurnHistorySchema>;
    if (Buffer.byteLength(raw) > 64 * 1024) throw Error('Native turn history unavailable');
    return NativeTurnHistorySchema.parse(JSON.parse(raw));
  }
  private saveNativeTurns(
    id: string,
    commandId: string,
    turns: z.infer<typeof NativeTurnHistorySchema>,
  ) {
    const value = JSON.stringify(NativeTurnHistorySchema.parse(turns));
    if (Buffer.byteLength(value) > 64 * 1024) throw Error('Native turn history capacity exceeded');
    this.db
      .prepare('UPDATE codex_commands SET native_turns=? WHERE conversation_id=? AND id=?')
      .run(value, id, commandId);
  }
  /** Actual parsed turn/start ACK only, independent of capacity or thread adoption.
   * Legacy missing records remain unknown. No caller-provided command input can
   * populate this private column; original input/idempotency bytes stay intact. */
  recordNativeTurnAck(
    id: string,
    b: AccountBinding,
    command: CodexCommand,
    threadId: string,
    turnId: string,
  ) {
    this.db.transaction(() => {
      const current = this.read(id, b);
      const row = this.db
        .prepare(
          'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
        )
        .get(id, command.id) as
        { status: string; attempt: number; native_turns: string | null } | undefined;
      if (
        !row ||
        row.status !== 'running' ||
        row.attempt !== command.attempt ||
        current.threadId !== threadId
      )
        throw Error('Native turn acknowledgement identity changed');
      const parsed = CodexNativeTurnTargetSchema.parse({
        commandId: command.id,
        attempt: command.attempt,
        threadId,
        turnId,
        generation: current.threadGeneration,
      });
      const target = {
        attempt: parsed.attempt,
        threadId: parsed.threadId,
        turnId: parsed.turnId,
        generation: parsed.generation,
      };
      let turns: z.infer<typeof NativeTurnHistorySchema>;
      try {
        turns = this.nativeTurns(row.native_turns);
      } catch {
        // This control metadata is not capacity or ordinary turn acceptance.
        // Preserve malformed/unknown custody; never replace it with a new grant.
        return;
      }
      const existing = turns.filter((t) => t.attempt === command.attempt);
      if (existing.length > 1) throw Error('Native turn acknowledgement is ambiguous');
      if (existing.length) {
        const original = this.nativeTarget(command.id, existing[0]);
        if (!isDeepStrictEqual(original, parsed))
          throw Error('Native turn acknowledgement changed');
        return;
      }
      const appended = [...turns, target];
      if (
        !NativeTurnHistorySchema.safeParse(appended).success ||
        Buffer.byteLength(JSON.stringify(appended)) > 64 * 1024
      )
        return;
      this.saveNativeTurns(id, command.id, appended);
    })();
  }
  private nativeTarget(
    commandId: string,
    value: z.infer<typeof NativeTurnHistorySchema>[number],
  ): CodexNativeTurnTarget {
    return {
      commandId,
      attempt: value.attempt,
      threadId: value.threadId,
      turnId: value.turnId,
      generation: value.generation,
    };
  }
  steeringReceipt(
    id: string,
    binding: AccountBinding,
    raw: CodexSteerInput,
  ): CodexSteerReceipt | undefined {
    const input = CodexSteerInputSchema.parse(raw);
    const receipt = this.steeringReceiptForRequest(id, binding, input.requestId);
    if (!receipt) return;
    if (!isDeepStrictEqual(input, receipt.input))
      throw Error('Correction identity reused with different input');
    return receipt;
  }
  /** Host receipt recovery by the original durable request, never a new dispatch. */
  steeringReceiptForRequest(
    id: string,
    binding: AccountBinding,
    requestId: string,
  ): CodexSteerReceipt | undefined {
    this.read(id, binding);
    const row = this.db
      .prepare('SELECT input,status FROM codex_steering WHERE conversation_id=? AND request_id=?')
      .get(id, requestId) as { input: string; status: CodexSteerReceipt['status'] } | undefined;
    if (!row) return;
    const retained = CodexSteerInputSchema.parse(JSON.parse(row.input));
    return { input: retained, status: row.status };
  }
  claimSteering(
    id: string,
    binding: AccountBinding,
    input: CodexSteerInput,
    target: CodexNativeTurnTarget,
  ): boolean {
    return this.db
      .transaction(() => {
        this.read(id, binding);
        if (this.steeringReceipt(id, binding, input)) return false;
        if (this.commandStatus(id, binding, input.requestId))
          throw Error('Correction conflicts with a command');
        if (
          !isDeepStrictEqual(
            this.nativeTurnTarget(id, binding, target.commandId, target.attempt),
            target,
          )
        )
          return false;
        this.db
          .prepare(
            'INSERT INTO codex_steering(conversation_id,request_id,input,target,status) VALUES(?,?,?,?,?)',
          )
          .run(id, input.requestId, JSON.stringify(input), JSON.stringify(target), 'claimed');
        return true;
      })
      .immediate();
  }
  settleSteering(
    id: string,
    binding: AccountBinding,
    input: CodexSteerInput,
    status: CodexSteerStatus,
  ) {
    const receipt = this.steeringReceipt(id, binding, input);
    if (!receipt || receipt.status !== 'claimed') throw Error('Correction claim unavailable');
    this.db
      .prepare(
        'UPDATE codex_steering SET status=? WHERE conversation_id=? AND request_id=? AND status=?',
      )
      .run(status, id, input.requestId, 'claimed');
  }
  nativeTurnTarget(
    id: string,
    b: AccountBinding,
    commandId: string,
    attempt: number,
  ): CodexNativeTurnTarget | undefined {
    const current = this.read(id, b);
    const row = this.hotReadStatement('nativeTurnTarget').get(id, commandId) as
      { status: string; attempt: number; native_turns: string | null } | undefined;
    if (!row || row.status !== 'running' || row.attempt !== attempt) return;
    const targets = this.nativeTurns(row.native_turns).filter((t) => t.attempt === attempt);
    if (targets.length !== 1) return;
    if (
      targets[0].threadId !== current.threadId ||
      targets[0].generation !== current.threadGeneration
    )
      return;
    if (this.pendingThreadOwnership(id, b)) return;
    return this.nativeTarget(commandId, targets[0]);
  }
  /** Post-terminal correlation, never a revived callback or read capability.
   * A later nonqueued command prevents adopting an earlier task behind it. */
  completedNativeTurnTarget(
    id: string,
    binding: AccountBinding,
  ): CodexNativeTurnTarget | undefined {
    return this.latestCompletedNativeTurnTarget(id, binding, false);
  }
  /** Negative maintenance observation only; queued input stays held and no
   * recovery/dispatch authority is created. Available only to offline/read-only owners. */
  maintenanceRunningNativeTurnTarget(id: string, binding: AccountBinding) {
    if (!this.ownership.observation && !this.ownership.maintenance)
      throw Error('Maintenance observation owner required');
    this.read(id, binding);
    const rows = this.db
      .prepare(
        "SELECT id,attempt FROM codex_commands WHERE conversation_id=? AND status='running' LIMIT 2",
      )
      .all(id) as Array<{ id: string; attempt: number }>;
    if (rows.length !== 1) return;
    return this.nativeTurnTarget(id, binding, rows[0].id, rows[0].attempt);
  }
  maintenanceCompletedNativeTurnTarget(id: string, binding: AccountBinding) {
    if (!this.ownership.observation && !this.ownership.maintenance)
      throw Error('Maintenance observation owner required');
    return this.latestCompletedNativeTurnTarget(id, binding, true);
  }
  private latestCompletedNativeTurnTarget(
    id: string,
    binding: AccountBinding,
    queuedRecovery: boolean,
  ) {
    const state = this.read(id, binding);
    if ((!queuedRecovery && state.recovery) || this.pendingThreadOwnership(id, binding)) return;
    const row = this.hotReadStatement('latestStartedCommand').get(id) as
      { id: string; status: string; attempt: number; native_turns: string | null } | undefined;
    if (!row || row.status !== 'completed') return;
    const turns = this.nativeTurns(row.native_turns).filter((turn) => turn.attempt === row.attempt);
    if (turns.length !== 1) return;
    const target = this.nativeTarget(row.id, turns[0]);
    const receipt = this.readNativeExecution(id, binding, { id: row.id, attempt: row.attempt });
    if (
      target.threadId !== state.threadId ||
      target.generation !== state.threadGeneration ||
      target.turnId !== state.lastCompletedTurnId ||
      receipt?.phase !== 'accepted' ||
      receipt.threadId !== target.threadId ||
      receipt.turnId !== target.turnId ||
      receipt.generation !== target.generation
    )
      return;
    this.assertNoPendingThreadDispatch(id, binding);
    return Object.freeze(target);
  }
  /** Only successful preparation output can request a workspace handoff.
   * Failed attempts retain their diagnostic/allocation records but do not turn
   * an otherwise completed provider turn into an adoption attempt. Unknown
   * outcomes still require reconciliation; this selector grants no authority.
   */
  completedPreparedRepositorySourceTarget(
    id: string,
    binding: AccountBinding,
  ): CodexNativeTurnTarget | undefined {
    const target = this.completedNativeTurnTarget(id, binding);
    if (!target) return;
    const matches = [id, target.commandId, target.turnId];
    if (
      this.db
        .prepare(
          `SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? AND turn_id=?
           AND tool_name='PrepareLocalRepository'
           AND (result_content IS NULL OR result_is_error IS NULL OR result_is_error NOT IN (0,1)) LIMIT 1`,
        )
        .get(...matches)
    )
      throw Error('Completed preparation result requires reconciliation');
    return this.db
      .prepare(
        `SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? AND turn_id=?
         AND tool_name='PrepareLocalRepository' AND result_content IS NOT NULL AND result_is_error=0 LIMIT 1`,
      )
      .get(...matches)
      ? target
      : undefined;
  }
  completedPreparedRepositoryResultSha256(
    id: string,
    binding: AccountBinding,
    target: Readonly<CodexNativeTurnTarget>,
    callId: string,
    requestHash: string,
    primarySource?: PreparedRepositoryPrimarySourceFence,
    queueFence?: PreparedRepositoryQueueFence,
  ): string {
    if (!isDeepStrictEqual(this.completedNativeTurnTarget(id, binding), target))
      throw Error('Completed prepared repository target changed');
    const identity = {
      turnId: target.turnId,
      toolName: 'PrepareLocalRepository' as const,
      requestHash,
    };
    const result = this.replayToolResult(id, binding, target.commandId, callId, identity);
    if (!result || result.isError) throw Error('Completed prepared repository result unavailable');
    const resultSha256 = preparedRepositoryResultSha256(result);
    this.assertCompletedPreparedRepositorySource(
      id,
      binding,
      {
        ...target,
        ...identity,
        callId,
        resultSha256,
      },
      primarySource,
      queueFence,
    );
    return resultSha256;
  }
  targetedInterruptReceipt(
    id: string,
    b: AccountBinding,
    requestId: string,
  ): CodexTargetedInterruptReceipt | undefined {
    this.read(id, b);
    z.string().min(1).max(200).parse(requestId);
    const rows = this.db
      .prepare(
        `SELECT c.id,c.native_turns FROM codex_commands c
      WHERE c.conversation_id=? AND c.native_turns IS NOT NULL AND EXISTS (
        SELECT 1 FROM json_each(c.native_turns) t WHERE json_extract(t.value,'$.interruptRequestId')=?) LIMIT 2`,
      )
      .all(id, requestId) as Array<{ id: string; native_turns: string }>;
    if (rows.length > 1) throw Error('Interruption request identity is ambiguous');
    if (!rows.length) return;
    const turns = this.nativeTurns(rows[0].native_turns).filter(
      (t) => t.interruptRequestId === requestId,
    );
    if (turns.length !== 1) throw Error('Interruption request identity is ambiguous');
    return { requestId, target: this.nativeTarget(rows[0].id, turns[0]), disposition: 'claimed' };
  }
  /** Local target CAS and one-way cancellation claim under the existing command
   * owner's writer lock. A claim is not proof of RPC send or terminal settlement. */
  claimTargetedInterrupt(
    id: string,
    b: AccountBinding,
    requestId: string,
    rawTarget: CodexNativeTurnTarget,
  ) {
    const target = CodexNativeTurnTargetSchema.parse(rawTarget);
    z.string().min(1).max(200).parse(requestId);
    return this.db
      .transaction(() => {
        const previous = this.targetedInterruptReceipt(id, b, requestId);
        if (previous) {
          if (!isDeepStrictEqual(previous.target, target))
            throw Error('Interruption request reused with a different target');
          return { fresh: false, receipt: previous };
        }
        if (
          !isDeepStrictEqual(this.nativeTurnTarget(id, b, target.commandId, target.attempt), target)
        )
          return;
        const row = this.db
          .prepare('SELECT native_turns FROM codex_commands WHERE conversation_id=? AND id=?')
          .get(id, target.commandId) as { native_turns: string };
        const turns = this.nativeTurns(row.native_turns);
        const accepted = turns.find((t) =>
          isDeepStrictEqual(this.nativeTarget(target.commandId, t), target),
        );
        if (!accepted) return;
        if (accepted.interruptRequestId)
          throw Error('Native turn already has an interruption claim');
        accepted.interruptRequestId = requestId;
        this.saveNativeTurns(id, target.commandId, turns);
        this.pauseForRecovery(id, b);
        return { fresh: true, receipt: { requestId, target, disposition: 'claimed' as const } };
      })
      .immediate();
  }
  recordCapacityAck(
    id: string,
    b: AccountBinding,
    command: CodexCommand,
    thread: string,
    turn: string,
  ) {
    this.db.transaction(() => {
      const current = this.read(id, b);
      const saved = this.commands(id, b).find((c) => c.id === command.id);
      if (
        !turn ||
        current.threadId !== thread ||
        saved?.status !== 'running' ||
        saved.attempt !== command.attempt
      )
        throw new Error('Capacity native acknowledgment identity changed');
      this.db
        .prepare(
          'INSERT INTO codex_capacity_native_acks(conversation_id,command_id,attempt,thread_id,turn_id,generation,accepted_at) VALUES (?,?,?,?,?,?,?)',
        )
        .run(id, command.id, command.attempt, thread, turn, current.threadGeneration, Date.now());
    })();
  }
  capacityRecovery(id: string, b: AccountBinding): CapacityRecovery | undefined {
    this.read(id, b);
    const row = this.db
      .prepare('SELECT data FROM codex_capacity_recoveries WHERE conversation_id=?')
      .get(id) as { data: string } | undefined;
    return row ? CapacityRecoverySchema.parse(JSON.parse(row.data)) : undefined;
  }
  private writeCapacityRecovery(id: string, value: CapacityRecovery) {
    value.revision += 1;
    this.db
      .prepare(
        'INSERT INTO codex_capacity_recoveries(conversation_id,data) VALUES (?,?) ON CONFLICT(conversation_id) DO UPDATE SET data=excluded.data',
      )
      .run(id, JSON.stringify(CapacityRecoverySchema.parse(value)));
  }
  private capacityArtifactIdentity(id: string, b: AccountBinding): string {
    const artifact = this.readArtifactRuntime(id, b);
    if (!artifact) return 'host';
    const runtime = { ...artifact.runtime };
    delete runtime.created;
    delete runtime.resourceVersion;
    return createHash('sha256')
      .update(JSON.stringify({ runtime, route: artifact.route }))
      .digest('hex');
  }
  assertCapacityIdentity(id: string, b: AccountBinding, recovery: CapacityRecovery) {
    const current = this.read(id, b);
    this.assertNoPendingThreadDispatch(id, b);
    this.assertNoPendingThreadOwnership(id, b);
    const owner = this.db
      .prepare('SELECT owner_kind FROM codex_conversations WHERE id=?')
      .get(id) as { owner_kind: string };
    if (
      owner.owner_kind !== 'ordinary' ||
      current.recoveryStrategy !== 'resume' ||
      current.threadId !== recovery.threadId ||
      current.threadGeneration !== recovery.generation ||
      current.toolSurfaceRevision !== recovery.toolSurfaceRevision ||
      current.webSearchGrantRevision !== recovery.webSearchRevision ||
      this.capacityArtifactIdentity(id, b) !== recovery.artifactIdentity
    )
      throw new Error('Capacity recovery identity changed');
  }
  /** Called only for an exact accepted native capacity terminal, never an RPC rejection. */
  recordCapacityFailure(
    id: string,
    b: AccountBinding,
    command: CodexCommand,
    thread: string,
    turn: string,
    now = Date.now(),
  ): CapacityRecovery {
    return this.db.transaction(() => {
      const current = this.read(id, b);
      if (!thread || !turn || current.threadId !== thread)
        throw new Error('Capacity recovery identity changed');
      const saved = this.commands(id, b).find((c) => c.id === command.id);
      if (saved?.status !== 'failed' || saved.attempt !== command.attempt)
        throw new Error('Capacity terminal command changed');
      const ack = this.db
        .prepare(
          'SELECT thread_id,turn_id,generation FROM codex_capacity_native_acks WHERE conversation_id=? AND command_id=? AND attempt=?',
        )
        .get(id, command.id, command.attempt) as
        { thread_id: string; turn_id: string; generation: number } | undefined;
      if (
        !ack ||
        ack.thread_id !== thread ||
        ack.turn_id !== turn ||
        ack.generation !== current.threadGeneration
      )
        throw new Error('Capacity source lacks an exact native acknowledgment');
      const previous = this.capacityRecovery(id, b);
      const continuation = this.capacityContinuation(id, b, command.id);
      if (continuation) {
        if (
          !previous ||
          previous.id !== continuation.recoveryId ||
          previous.childCommandId !== command.id ||
          !['running', 'stopped'].includes(previous.status)
        )
          throw new Error('Capacity recovery episode changed');
        this.assertCapacityIdentity(id, b, previous);
      }
      const recovery: CapacityRecovery =
        continuation && previous
          ? { ...previous }
          : {
              revision: 0,
              id: randomUUID(),
              sourceCommandId: command.id,
              status: 'waiting',
              attempts: 0,
              maxAttempts: 5,
              latestCommandId: command.id,
              latestAttempt: command.attempt,
              latestTurnId: turn,
              threadId: thread,
              generation: current.threadGeneration,
              model: command.model ?? b.model,
              ...(command.reasoningEffort !== undefined
                ? { reasoningEffort: command.reasoningEffort }
                : {}),
              toolSurfaceRevision: current.toolSurfaceRevision,
              webSearchRevision: current.webSearchGrantRevision,
              artifactIdentity: this.capacityArtifactIdentity(id, b),
            };
      this.assertCapacityIdentity(id, b, recovery);
      delete recovery.supersedingCommandId;
      recovery.latestCommandId = command.id;
      recovery.latestAttempt = command.attempt;
      recovery.latestTurnId = turn;
      recovery.childCommandId = undefined;
      recovery.status =
        previous?.status === 'stopped' && continuation
          ? 'stopped'
          : recovery.attempts >= 5
            ? 'exhausted'
            : 'waiting';
      recovery.nextRetryAt = recovery.status === 'waiting' ? now + 30_000 : undefined;
      this.db
        .prepare(
          `INSERT INTO codex_capacity_continuations(conversation_id,command_id,source_command_id,recovery_id,ordinal,thread_id,turn_id,dispatched,terminal) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation_id,command_id) DO UPDATE SET turn_id=excluded.turn_id,terminal=excluded.terminal`,
        )
        .run(
          id,
          command.id,
          recovery.sourceCommandId,
          recovery.id,
          continuation?.ordinal ?? 0,
          thread,
          turn,
          1,
          'capacity',
        );
      this.writeCapacityRecovery(id, recovery);
      return recovery;
    })();
  }
  capacityContinuation(
    id: string,
    b: AccountBinding,
    commandId: string,
  ): CapacityContinuation | undefined {
    this.read(id, b);
    return this.db
      .prepare(
        `SELECT source_command_id AS sourceCommandId,recovery_id AS recoveryId,ordinal,thread_id AS threadId,turn_id AS turnId,dispatched,terminal FROM codex_capacity_continuations WHERE conversation_id=? AND command_id=? AND ordinal>0`,
      )
      .get(id, commandId) as CapacityContinuation | undefined;
  }
  private capacityRequiresInspection(id: string, sourceCommandId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM codex_capacity_continuations WHERE conversation_id=? AND source_command_id=? AND ordinal>0 AND dispatched=1 AND (terminal IS NULL OR terminal NOT IN ('capacity','completed'))",
      )
      .get(id, sourceCommandId);
  }
  queueCapacityRetry(
    id: string,
    b: AccountBinding,
    recoveryId: string,
    sourceCommandId: string,
    now = Date.now(),
    manual = false,
  ): CodexCommandInput {
    return this.db.transaction(() => {
      const recovery = this.capacityRecovery(id, b);
      if (!recovery || recovery.id !== recoveryId || recovery.sourceCommandId !== sourceCommandId)
        throw new Error('Capacity recovery episode changed');
      this.assertCapacityIdentity(id, b, recovery);
      if (recovery.status === 'queued' || recovery.status === 'running')
        throw new Error('Capacity recovery already active');
      if (!manual && recovery.status === 'exhausted')
        throw new Error('Capacity recovery exhausted');
      if (!manual && (recovery.status !== 'waiting' || now < (recovery.nextRetryAt ?? Infinity)))
        throw new Error('Capacity recovery must wait');
      if (this.capacityRequiresInspection(id, recovery.sourceCommandId))
        throw new Error('Capacity recovery requires inspection of an uncertain continuation');
      const source = this.commands(id, b).find((c) => c.id === recovery.latestCommandId);
      const sourceProof = this.db
        .prepare(
          'SELECT terminal,turn_id FROM codex_capacity_continuations WHERE conversation_id=? AND command_id=?',
        )
        .get(id, recovery.latestCommandId) as { terminal: string; turn_id: string } | undefined;
      if (
        source?.status !== 'failed' ||
        source.attempt !== recovery.latestAttempt ||
        sourceProof?.terminal !== 'capacity' ||
        sourceProof.turn_id !== recovery.latestTurnId ||
        this.commands(id, b).some((c) => c.status === 'running')
      )
        throw new Error('Capacity recovery source is not a verified idle failure');
      if (manual && (recovery.status === 'exhausted' || recovery.status === 'stopped')) {
        recovery.id = randomUUID();
        recovery.attempts = 0;
      }
      const child = {
        id: randomUUID(),
        prompt: 'Continue saved work after provider capacity failure.',
        model: recovery.model,
        ...(recovery.reasoningEffort !== undefined
          ? { reasoningEffort: recovery.reasoningEffort }
          : {}),
      };
      this.enqueue(id, b, child);
      this.db
        .prepare(
          'INSERT INTO codex_capacity_continuations(conversation_id,command_id,source_command_id,recovery_id,ordinal,thread_id,dispatched) VALUES (?,?,?,?,?,?,0)',
        )
        .run(
          id,
          child.id,
          recovery.sourceCommandId,
          recovery.id,
          recovery.attempts + 1,
          recovery.threadId,
        );
      recovery.childCommandId = child.id;
      recovery.status = 'queued';
      recovery.nextRetryAt = undefined;
      this.writeCapacityRecovery(id, recovery);
      // This is a new linked command, not acknowledgment or replay of old work.
      this.db
        .prepare(
          "UPDATE codex_conversations SET recovery=0,automatic_recovery=0,recovery_strategy='resume' WHERE id=?",
        )
        .run(id);
      return child;
    })();
  }
  cancelUndispatchedCapacityContinuation(id: string, b: AccountBinding, commandId: string) {
    this.db.transaction(() => {
      this.read(id, b);
      const recovery = this.capacityRecovery(id, b);
      const child = this.capacityContinuation(id, b, commandId);
      if (!recovery || recovery.childCommandId !== commandId || !child || child.dispatched)
        throw new Error('Capacity continuation is not safely cancellable');
      const update = this.db
        .prepare(
          "UPDATE codex_commands SET status='cancelled' WHERE conversation_id=? AND id=? AND status IN ('queued','running')",
        )
        .run(id, commandId);
      if (!update.changes) throw new Error('Capacity continuation changed before cancellation');
      this.stopCapacityRecovery(id, b, recovery.id, recovery.sourceCommandId);
    })();
  }
  beginCapacityDispatch(id: string, b: AccountBinding, commandId: string) {
    this.db.transaction(() => {
      const recovery = this.capacityRecovery(id, b);
      if (!recovery || recovery.status !== 'running' || recovery.childCommandId !== commandId)
        throw new Error('Capacity recovery dispatch changed');
      this.assertCapacityIdentity(id, b, recovery);
      const command = this.commands(id, b).find((c) => c.id === commandId);
      if (command?.status !== 'running')
        throw new Error('Capacity recovery command is not running');
      const update = this.db
        .prepare(
          'UPDATE codex_capacity_continuations SET dispatched=1 WHERE conversation_id=? AND command_id=? AND dispatched=0 AND ordinal=?',
        )
        .run(id, commandId, recovery.attempts + 1);
      if (update.changes !== 1 || recovery.attempts >= 5)
        throw new Error('Capacity recovery dispatch already reserved');
      recovery.attempts += 1;
      this.writeCapacityRecovery(id, recovery);
    })();
  }
  acceptCapacityTurn(
    id: string,
    b: AccountBinding,
    commandId: string,
    thread: string,
    turn: string,
  ) {
    this.db.transaction(() => {
      const recovery = this.capacityRecovery(id, b);
      if (
        !recovery ||
        !['running', 'stopped'].includes(recovery.status) ||
        recovery.childCommandId !== commandId ||
        thread !== recovery.threadId ||
        !turn
      )
        throw new Error('Capacity acceptance changed');
      this.assertCapacityIdentity(id, b, recovery);
      const result = this.db
        .prepare(
          'UPDATE codex_capacity_continuations SET turn_id=? WHERE conversation_id=? AND command_id=? AND dispatched=1 AND turn_id IS NULL',
        )
        .run(turn, id, commandId);
      if (result.changes !== 1) throw new Error('Capacity acceptance already recorded');
    })();
  }
  conflictCapacityTurn(id: string, b: AccountBinding, thread: string, turn: string) {
    this.read(id, b);
    const result = this.db
      .prepare(
        "UPDATE codex_capacity_continuations SET terminal='conflict' WHERE conversation_id=? AND thread_id=? AND turn_id=?",
      )
      .run(id, thread, turn);
    if (result.changes) {
      const recovery = this.capacityRecovery(id, b);
      if (recovery) this.stopCapacityRecovery(id, b, recovery.id, recovery.sourceCommandId);
    }
  }
  completeCapacityTurn(
    id: string,
    b: AccountBinding,
    commandId: string,
    turn: string,
    status: string,
  ): boolean {
    return this.db.transaction(() => {
      const child = this.capacityContinuation(id, b, commandId);
      if (!child) return false;
      this.db
        .prepare(
          'UPDATE codex_capacity_continuations SET terminal=?,turn_id=? WHERE conversation_id=? AND command_id=?',
        )
        .run(status, turn, id, commandId);
      const recovery = this.capacityRecovery(id, b);
      if (!recovery || recovery.childCommandId !== commandId) return false;
      let resumeSupersedingIntent = false;
      if (status === 'completed') {
        const intent =
          recovery.supersedingCommandId &&
          this.db
            .prepare(
              "SELECT 1 FROM codex_commands WHERE conversation_id=? AND id=? AND status='queued'",
            )
            .get(id, recovery.supersedingCommandId);
        const unsettled = this.db
          .prepare(
            "SELECT 1 FROM codex_commands WHERE conversation_id=? AND status IN ('failed','interrupted') AND recovery_acknowledged=0 AND NOT EXISTS (SELECT 1 FROM codex_capacity_continuations lineage JOIN codex_capacity_continuations resolved ON resolved.conversation_id=lineage.conversation_id AND resolved.source_command_id=lineage.source_command_id WHERE lineage.conversation_id=codex_commands.conversation_id AND lineage.command_id=codex_commands.id AND resolved.terminal='completed')",
          )
          .get(id);
        if (
          intent &&
          !unsettled &&
          child.dispatched &&
          child.turnId === turn &&
          this.commands(id, b).find((command) => command.id === commandId)?.status === 'completed'
        ) {
          try {
            this.assertCapacityIdentity(id, b, recovery);
            resumeSupersedingIntent = true;
          } catch {
            /* Uncertain ownership remains fenced for explicit recovery. */
          }
        }
        this.db.prepare('DELETE FROM codex_capacity_recoveries WHERE conversation_id=?').run(id);
        if (resumeSupersedingIntent)
          this.db.prepare('UPDATE codex_conversations SET recovery=0 WHERE id=?').run(id);
      } else {
        delete recovery.supersedingCommandId;
        recovery.status = 'stopped';
        recovery.nextRetryAt = undefined;
        this.writeCapacityRecovery(id, recovery);
      }
      return resumeSupersedingIntent;
    })();
  }
  stopCapacityRecovery(id: string, b: AccountBinding, recoveryId: string, sourceCommandId: string) {
    return this.db.transaction(() => {
      const recovery = this.capacityRecovery(id, b);
      if (!recovery || recovery.id !== recoveryId || recovery.sourceCommandId !== sourceCommandId)
        throw new Error('Capacity recovery episode changed');
      if (recovery.childCommandId)
        this.db
          .prepare(
            "UPDATE codex_commands SET status='cancelled' WHERE conversation_id=? AND id=? AND status='queued'",
          )
          .run(id, recovery.childCommandId);
      delete recovery.supersedingCommandId;
      recovery.status = 'stopped';
      recovery.nextRetryAt = undefined;
      this.writeCapacityRecovery(id, recovery);
      this.db.prepare('UPDATE codex_conversations SET recovery=1 WHERE id=?').run(id);
      return recovery;
    })();
  }
  /** Observe active work without hydrating retained prompts/images. */
  hasRunningCommand(id: string, binding: AccountBinding): boolean {
    this.read(id, binding);
    return (
      this.db
        .prepare(
          "SELECT 1 FROM codex_commands WHERE conversation_id=? AND status='running' LIMIT 1",
        )
        .get(id) !== undefined
    );
  }
  /** Bounded native status observation without hydrating retained prompts/images. */
  commandStatus(
    id: string,
    binding: AccountBinding,
    commandId: string,
  ): CodexCommand['status'] | undefined {
    this.read(id, binding);
    const row = this.hotReadStatement('commandStatus').get(id, commandId) as
      { status: string } | undefined;
    if (!row) return undefined;
    return z
      .enum(['queued', 'running', 'completed', 'interrupted', 'failed', 'cancelled'])
      .parse(row.status);
  }
  claimNext(
    id: string,
    b: AccountBinding,
    canClaim?: (commandId: string) => boolean,
    /** The operator's latest wording. It becomes the stored input as the command
     * starts, so every later reader sees what ran. */
    edited?: (command: CodexCommandInput) => CodexCommandInput | undefined,
  ): CodexCommand | undefined {
    return this.db.transaction(() => {
      const state = this.read(id, b);
      if (this.unsettledCommandEffects(id)) throw new SessionRuntimeError('unsettled_effects');
      if (state.recovery) throw new Error('Codex recovery requires explicit acknowledgement');
      if (
        this.db
          .prepare(
            "SELECT 1 FROM codex_workspace_transitions WHERE conversation_id=? AND state IN ('holding','waiting')",
          )
          .get(id)
      )
        return;
      const commands = this.commands(id, b);
      if (commands.some((c) => c.status === 'running'))
        throw new Error('Codex conversation already running');
      const recovery = this.capacityRecovery(id, b);
      if (
        recovery?.status === 'waiting' ||
        recovery?.status === 'running' ||
        recovery?.status === 'exhausted' ||
        recovery?.status === 'stopped'
      )
        return;
      if (recovery?.status === 'queued') this.assertCapacityIdentity(id, b, recovery);
      const next =
        recovery?.status === 'queued'
          ? commands.find((c) => c.id === recovery.childCommandId && c.status === 'queued')
          : commands.find((c) => c.status === 'queued');
      if (!next) return;
      if (canClaim?.(next.id) === false) return;
      if (next.toolFailureContinuation)
        this.assertToolFailureContinuation(id, b, CommandInput.strip().parse(next));
      if (next.environmentContinuation) {
        const source = commands.find(
          (command) => command.id === next.environmentContinuation!.sourceCommandId,
        );
        const state = this.read(id, b);
        if (
          source?.status !== 'completed' ||
          state.threadId !== next.environmentContinuation.sourceThreadId ||
          state.threadGeneration !== next.environmentContinuation.sourceGeneration ||
          state.lastCompletedTurnId !== next.environmentContinuation.sourceTurnId
        ) {
          this.db
            .prepare(
              "UPDATE codex_commands SET status='cancelled' WHERE conversation_id=? AND id=? AND status='queued'",
            )
            .run(id, next.id);
          return;
        }
      }
      const changed = this.db
        .prepare(
          "UPDATE codex_commands SET status='running',pre_dispatch_failure=0 WHERE conversation_id=? AND id=? AND status='queued'",
        )
        .run(id, next.id).changes;
      if (changed !== 1) throw Error('Native command changed before claim');
      const input = CommandInput.strip().parse(next);
      const reworded = edited?.(input);
      if (reworded) {
        const { prompt, intent } = CommandInput.parse(reworded);
        Object.assign(next, { prompt, ...(next.intent === undefined ? {} : { intent }) });
        // The original stays beside it: a late retry of the send must still match.
        this.db
          .prepare(
            'UPDATE codex_commands SET original_input=COALESCE(original_input,input),input=? WHERE conversation_id=? AND id=?',
          )
          .run(JSON.stringify(CommandInput.strip().parse(next)), id, next.id);
      }
      if (recovery?.status === 'queued') {
        recovery.status = 'running';
        this.writeCapacityRecovery(id, recovery);
      }
      return { ...next, status: 'running' as const };
    })();
  }
  finish(
    id: string,
    b: AccountBinding,
    commandId: string,
    status: 'completed' | 'interrupted' | 'failed',
    providerTurnId?: string,
    effectsUnknown = false,
  ) {
    this.db.transaction(() => {
      const current = this.read(id, b);
      const updated = this.db
        .prepare(
          `UPDATE codex_commands SET status=?, recovery_acknowledged=0, ambiguous=CASE WHEN ?=1 OR EXISTS (SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? AND result_content IS NULL) THEN 1 ELSE ambiguous END WHERE conversation_id=? AND id=? AND status='running'`,
        )
        .run(status, effectsUnknown ? 1 : 0, id, commandId, id, commandId);
      if (updated.changes === 1 && status === 'completed' && providerTurnId)
        this.db
          .prepare(
            `UPDATE codex_thread_generations SET last_completed_turn_id=?
            WHERE conversation_id=? AND generation=?`,
          )
          .run(providerTurnId, id, current.threadGeneration);
      // A started turn can still fail before it establishes context on the
      // replacement thread. Retire the handoff only with a durable completion.
      if (updated.changes === 1 && status === 'completed' && current.threadId)
        this.db
          .prepare(
            'UPDATE codex_conversations SET rollover_context=NULL WHERE id=? AND thread_id=?',
          )
          .run(id, current.threadId);
      if (
        updated.changes === 1 &&
        status === 'completed' &&
        (effectsUnknown || this.needsRetirementEffectsFence(id))
      )
        this.db
          .prepare('UPDATE codex_conversations SET recovery=1,automatic_recovery=0 WHERE id=?')
          .run(id);
    })();
  }
  pauseForRecovery(
    id: string,
    b: AccountBinding,
    commandId?: string,
    status: 'interrupted' | 'failed' = 'interrupted',
    recoveryStrategy: 'resume' | 'fork' = 'resume',
    retryNotBefore?: number,
    retryable = true,
    ambiguous = false,
    automaticRecovery = false,
  ) {
    this.db.transaction(() => {
      this.read(id, b);
      const pending = !!this.db
        .prepare(
          "SELECT 1 FROM codex_commands WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1",
        )
        .get(id);
      if (commandId)
        this.db
          .prepare(
            "UPDATE codex_commands SET status=?, recovery_acknowledged=0, retry_not_before=?, retryable=?, ambiguous=? WHERE conversation_id=? AND id=? AND status='running'",
          )
          .run(status, retryNotBefore ?? null, retryable ? 1 : 0, ambiguous ? 1 : 0, id, commandId);
      const phase = this.needsRetirementEffectsFence(id);
      if (pending || phase)
        this.db
          .prepare(
            `UPDATE codex_conversations SET recovery=1, automatic_recovery=?,
              recovery_strategy=CASE
                WHEN recovery_strategy='fork' OR ?='fork' THEN 'fork'
                ELSE 'resume'
              END
            WHERE id=?`,
          )
          .run(automaticRecovery && !phase ? 1 : 0, recoveryStrategy, id);
    })();
  }
  claimTool(
    id: string,
    b: AccountBinding,
    commandId: string,
    callId: string,
    identity?: { turnId: string; toolName: string; requestHash: string },
  ): boolean {
    return this.db.transaction(() => {
      this.read(id, b);
      if (
        this.db
          .prepare('SELECT 1 FROM codex_tools WHERE conversation_id=? AND call_id=?')
          .get(id, callId)
      )
        return false;
      if (!this.commands(id, b).some((c) => c.id === commandId && c.status === 'running'))
        throw new Error('Codex command is not running');
      this.db
        .prepare(
          `INSERT INTO codex_tools
        (conversation_id,command_id,call_id,turn_id,tool_name,request_hash)
        VALUES (?,?,?,?,?,?)`,
        )
        .run(
          id,
          commandId,
          callId,
          identity?.turnId ?? null,
          identity?.toolName ?? null,
          identity?.requestHash ?? null,
        );
      return true;
    })();
  }
  /** Read-only custody of an already claimed actual native callback. Generic
   * native ACK metadata supplies identity; no capacity row/turn is created here.
   * Only the original verified host-tool entry may capture and retain this proof. */
  pendingNativeHostTool(
    id: string,
    binding: AccountBinding,
    callId: string,
    identity: { turnId: string; toolName: string; requestHash: string },
  ) {
    return this.db.transaction(() => {
      this.read(id, binding);
      const row = this.hotReadStatement('pendingNativeHostTool').get(id, callId) as
        | {
            commandId: string;
            turnId: string | null;
            toolName: string | null;
            requestHash: string | null;
            resultContent: string | null;
            resultIsError: number | null;
            attempt: number;
          }
        | undefined;
      if (
        !row ||
        row.resultContent !== null ||
        row.resultIsError !== null ||
        row.turnId !== identity.turnId ||
        row.toolName !== identity.toolName ||
        row.requestHash !== identity.requestHash
      )
        return;
      const target = this.nativeTurnTarget(id, binding, row.commandId, row.attempt);
      if (!target || target.turnId !== identity.turnId) return;
      return Object.freeze({
        ...target,
        callId,
        toolName: row.toolName,
        requestHash: row.requestHash,
      });
    })();
  }
  /** Read one origin attempt without loading the command queue/prompts. This is
   * historical correlation data; it never supplies callback authority. */
  nativeCommandAttempt(id: string, binding: AccountBinding, commandId: string): number | undefined {
    this.read(id, binding);
    const row = this.hotReadStatement('nativeTurnTarget').get(id, commandId) as
      { attempt: number } | undefined;
    return row?.attempt;
  }
  /** Negative native observation only. The host must separately fence admission,
   * prove exact custody and drain the original live owner before releasing a
   * context transition. Never cancels work or acknowledges uncertain effects. */
  assertContextTransitionQuiescent(id: string, binding: AccountBinding, cwd: string): void {
    this.db.transaction(() => {
      const state = this.read(id, binding);
      this.assertStartupResumeSafe(id, binding);
      if (
        state.cwd !== cwd ||
        state.recovery ||
        this.db
          .prepare(
            "SELECT 1 FROM codex_commands WHERE conversation_id=? AND status IN ('queued','running') LIMIT 1",
          )
          .get(id) ||
        this.db
          .prepare('SELECT 1 FROM codex_conversations WHERE id=? AND automatic_recovery<>0')
          .get(id) ||
        this.db
          .prepare(
            "SELECT 1 FROM codex_steering WHERE conversation_id=? AND status NOT IN ('accepted','rejected') LIMIT 1",
          )
          .get(id) ||
        this.hasPreparedRepositoryTransitionHold(id, binding) ||
        this.unsettledCommandEffects(id) ||
        this.subagents.unsettledConversationIds(id).length
      )
        throw Error('Conversation context native work remains active or uncertain');
      this.assertNoPendingThreadDispatch(id, binding);
      this.assertNoPendingThreadOwnership(id, binding);
      for (const row of this.db
        .prepare('SELECT data FROM codex_capacity_recoveries WHERE conversation_id=?')
        .iterate(id) as Iterable<{ data: string }>) {
        const recovery = CapacityRecoverySchema.parse(JSON.parse(row.data));
        if (
          ['waiting', 'queued', 'running'].includes(recovery.status) ||
          recovery.supersedingCommandId !== undefined
        )
          throw Error('Conversation context capacity recovery remains unsettled');
      }
      if (
        this.db
          .prepare(
            "SELECT 1 FROM codex_tools WHERE conversation_id=? AND result_effect_outcome NOT IN ('settled','unknown') LIMIT 1",
          )
          .get(id)
      )
        throw Error('Conversation context native tool settlement evidence is invalid');
      for (const row of this.db
        .prepare(
          "SELECT DISTINCT command_id FROM codex_tools WHERE conversation_id=? AND result_content IS NOT NULL AND (result_effect_outcome='unknown' OR result_effect_outcome IS NULL)",
        )
        .iterate(id) as Iterable<{ command_id: string }>) {
        if (!this.qualifiedDeploymentHostEffects(id, row.command_id, true))
          throw Error('Conversation context native tool effects remain uncertain');
      }
    })();
  }
  /** Read-only native retirement fence. The repository lifecycle owner supplies
   * its current task identity and separately proves operator/session disposal.
   * Any operator-only recovery qualifies, with or without held queued commands:
   * claimNext refuses every command until acknowledgeRecovery, which only an
   * operator action reaches when automatic and capacity recovery are absent.
   * Uncertain effects behind that recovery still need reconciliation before
   * acknowledgement after restore. Native history, recovery flags and tool
   * receipts are never changed here. */
  assertRepositoryTaskStopped(
    record: Readonly<
      Pick<
        import('./repository-workspaces.js').RepositoryWorkspace,
        'conversationId' | 'directory' | 'binding'
      >
    >,
  ): void {
    if (!record.conversationId || !record.directory)
      throw Error('Stopped repository task identity unavailable');
    this.db.transaction(() => {
      const id = record.conversationId!;
      const state = this.read(id, record.binding);
      const work = this.db
        .prepare(
          "SELECT COALESCE(MAX(status='running'),0) AS running,COALESCE(MAX(status='queued'),0) AS queued FROM codex_commands WHERE conversation_id=? AND status IN ('queued','running')",
        )
        .get(id) as { running: number; queued: number };
      const pendingTools = this.db
        .prepare(
          'SELECT tool_name FROM codex_tools WHERE conversation_id=? AND result_content IS NULL',
        )
        .all(id) as Array<{ tool_name: string | null }>;
      if (
        state.cwd !== record.directory ||
        work.running ||
        (work.queued && !state.recovery) ||
        this.hasPreparedRepositoryTransitionHold(id, record.binding) ||
        // Reviewed built-in reads have no effect to settle; others stay fenced.
        pendingTools.some((tool) => !isIntrinsicRecoveryRead(tool.tool_name ?? ''))
      )
        throw Error('Repository task native work remains active or uncertain');
      this.assertNoPendingThreadDispatch(id, record.binding);
      this.assertNoPendingThreadOwnership(id, record.binding);
      if (
        state.recovery &&
        this.db
          .prepare(
            'SELECT 1 FROM codex_conversations WHERE id=? AND automatic_recovery<>0 UNION ALL SELECT 1 FROM codex_capacity_recoveries WHERE conversation_id=? LIMIT 1',
          )
          .get(id, id)
      )
        throw Object.assign(
          Error('Repository task native recovery can resume without operator acknowledgement'),
          { code: 'native_recovery_unacknowledged' },
        );
    })();
  }
  /** Native observation only; repository custody and current disposal authority
   * belong to the existing retirement owner. Never clear recovery or tool rows. */
  assertUnusedNativePreparation(
    record: import('./repository-workspaces.js').RepositoryWorkspace,
  ): void {
    const request = record.pendingHostTask?.request;
    const directory = record.pendingHostTask?.directory;
    if (!request || !directory || !isAbsolute(directory) || resolve(directory) !== directory)
      throw Error('Unused native preparation identity unavailable');
    const source = CodexNativeTurnTargetSchema.parse(request.nativeTarget);
    this.db.transaction(() => {
      const id = request.conversationId;
      const binding = request.binding;
      const state = this.read(id, binding);
      const commands = this.commands(id, binding);
      const command = commands.find((value) => value.id === source.commandId);
      if (
        !command ||
        !['completed', 'interrupted'].includes(command.status) ||
        command.attempt !== source.attempt ||
        commands.some((value) => value.status === 'queued' || value.status === 'running') ||
        state.cwd === directory ||
        this.db
          .prepare(
            "SELECT 1 FROM codex_workspace_transitions WHERE conversation_id=? AND (state IN ('holding','waiting') OR to_cwd=?)",
          )
          .get(id, directory) ||
        this.db
          .prepare(
            'SELECT 1 FROM codex_tools WHERE conversation_id=? AND result_content IS NULL LIMIT 1',
          )
          .get(id)
      )
        throw Error('Native preparation remains owned, active or uncertain');
      this.assertNoPendingThreadOwnership(id, binding);
      this.assertNoPendingThreadDispatch(id, binding);
      const row = this.db
        .prepare('SELECT native_turns FROM codex_commands WHERE conversation_id=? AND id=?')
        .get(id, source.commandId) as { native_turns: string | null };
      const targets = this.nativeTurns(row.native_turns).filter(
        (turn) => turn.attempt === source.attempt,
      );
      if (
        targets.length !== 1 ||
        !isDeepStrictEqual(this.nativeTarget(command.id, targets[0]), source)
      )
        throw Error('Native preparation terminal source changed');
      if (command.status === 'interrupted')
        this.assertPreparedRepositoryRecovery(id, binding, command.id);
    })();
  }
  holdPreparedRepositoryTransition(
    id: string,
    binding: AccountBinding,
    rawSource: Readonly<CodexNativeTurnTarget>,
  ): Readonly<PreparedRepositoryQueueFence> {
    const source = Object.freeze(
      CodexNativeTurnTargetSchema.parse({
        commandId: rawSource.commandId,
        attempt: rawSource.attempt,
        threadId: rawSource.threadId,
        turnId: rawSource.turnId,
        generation: rawSource.generation,
      }),
    );
    const sourceKey = createHash('sha256')
      .update(JSON.stringify([id, source]))
      .digest('hex');
    this.db.transaction(() => {
      const state = this.read(id, binding);
      if (
        !isDeepStrictEqual(this.completedNativeTurnTarget(id, binding), source) ||
        this.commands(id, binding).some((command) => command.status === 'running')
      )
        throw Error('Prepared repository queue source changed');
      const previous = this.db
        .prepare('SELECT state,source FROM codex_workspace_transitions WHERE source_key=?')
        .get(sourceKey) as { state: string; source: string } | undefined;
      if (previous) {
        if (
          !['holding', 'waiting'].includes(previous.state) ||
          previous.source !== JSON.stringify(source)
        )
          throw Error('Prepared repository transition requires reconciliation');
        if (previous.state === 'waiting')
          this.db
            .prepare(
              "UPDATE codex_workspace_transitions SET state='holding' WHERE source_key=? AND state='waiting'",
            )
            .run(sourceKey);
      } else
        this.db
          .prepare(
            "INSERT INTO codex_workspace_transitions(source_key,conversation_id,source,state,from_cwd) VALUES (?,?,?,'holding',?)",
          )
          .run(sourceKey, id, JSON.stringify(source), state.cwd);
    })();
    const fence = Object.freeze({
      source,
      assertCurrentSync: () => this.assertPreparedRepositoryQueueFence(id, binding, fence, source),
    });
    this.preparedQueueFences.set(fence, sourceKey);
    fence.assertCurrentSync();
    return fence;
  }
  private assertPreparedRepositoryQueueFence(
    id: string,
    binding: AccountBinding,
    fence: PreparedRepositoryQueueFence,
    source: Readonly<CodexNativeTurnTarget>,
  ): void {
    this.read(id, binding);
    const sourceKey = this.preparedQueueFences.get(fence);
    const row =
      sourceKey &&
      (this.db
        .prepare(
          'SELECT conversation_id,source,state FROM codex_workspace_transitions WHERE source_key=?',
        )
        .get(sourceKey) as { conversation_id: string; source: string; state: string } | undefined);
    const target = {
      commandId: source.commandId,
      attempt: source.attempt,
      threadId: source.threadId,
      turnId: source.turnId,
      generation: source.generation,
    };
    if (
      !sourceKey ||
      !row ||
      row.conversation_id !== id ||
      row.state !== 'holding' ||
      row.source !== JSON.stringify(target) ||
      !isDeepStrictEqual(fence.source, target) ||
      this.commands(id, binding).some((command) => command.status === 'running')
    )
      throw Error('Prepared repository queue hold changed');
  }
  /** Repair native projection of an independently proved, already committed
   * custody transfer. A fresh operator owns the caller; no provider effect or
   * custody CAS is replayed. The hold remains closed until all stores agree. */
  reconcilePreparedRepositoryWorkspaceProjection(
    id: string,
    binding: AccountBinding,
    source: CompletedPreparedRepositorySource,
    expectedCwd: string,
    nextCwd: string,
  ): Readonly<PreparedRepositoryQueueFence> {
    this.db.transaction(() => {
      const state = this.read(id, binding);
      if (
        ![expectedCwd, nextCwd].includes(state.cwd) ||
        this.commands(id, binding).some((command) => command.status === 'running') ||
        this.unsettledCommandEffects(id) ||
        this.db
          .prepare(
            "SELECT 1 FROM codex_commands WHERE conversation_id=? AND status IN ('interrupted','failed') AND recovery_acknowledged=0",
          )
          .get(id)
      )
        throw Error('Prepared repository projection has unsettled native work');
      this.assertNoPendingThreadDispatch(id, binding);
      this.assertNoPendingThreadOwnership(id, binding);
      // Startup marks a queue-only hold as recovery. Its source is a completed
      // accepted turn and no later provider dispatch exists; keep the hold while
      // clearing that startup projection, never an interrupted provider result.
      if (state.recovery)
        this.db.prepare('UPDATE codex_conversations SET recovery=0 WHERE id=?').run(id);
      const fence = this.holdPreparedRepositoryTransition(id, binding, source);
      this.assertPreparedRepositorySource(id, binding, source, undefined, undefined, fence, true);
      const changed = this.db
        .prepare('UPDATE codex_conversations SET cwd=? WHERE id=? AND cwd=?')
        .run(nextCwd, id, state.cwd);
      if (changed.changes !== 1) throw Error('Prepared repository native projection changed');
    })();
    return this.holdPreparedRepositoryTransition(id, binding, source);
  }
  completePreparedRepositoryTransition(
    id: string,
    binding: AccountBinding,
    fence: PreparedRepositoryQueueFence,
    transitionId: string,
    nextCwd: string,
  ): void {
    this.db.transaction(() => {
      this.assertPreparedRepositoryQueueFence(id, binding, fence, fence.source);
      if (this.read(id, binding).cwd !== nextCwd)
        throw Error('Prepared repository native projection incomplete');
      const changed = this.db
        .prepare(
          "UPDATE codex_workspace_transitions SET state='adopted',transition_id=?,to_cwd=? WHERE source_key=? AND state='holding'",
        )
        .run(transitionId, nextCwd, this.preparedQueueFences.get(fence));
      if (changed.changes !== 1) throw Error('Prepared repository transition completion changed');
    })();
  }
  preparedRepositoryTransitionHold(id: string, binding: AccountBinding) {
    this.read(id, binding);
    const row = this.db
      .prepare(
        "SELECT source,from_cwd FROM codex_workspace_transitions WHERE conversation_id=? AND state IN ('holding','waiting')",
      )
      .get(id) as { source: string; from_cwd: string } | undefined;
    return (
      row &&
      Object.freeze({
        source: CodexNativeTurnTargetSchema.parse(JSON.parse(row.source)),
        fromCwd: row.from_cwd,
      })
    );
  }
  suspendUntransferredPreparedRepositoryTransition(
    id: string,
    binding: AccountBinding,
    fence: PreparedRepositoryQueueFence,
  ): void {
    this.db.transaction(() => {
      this.assertPreparedRepositoryQueueFence(id, binding, fence, fence.source);
      const row = this.db
        .prepare('SELECT from_cwd FROM codex_workspace_transitions WHERE source_key=?')
        .get(this.preparedQueueFences.get(fence)) as { from_cwd: string };
      if (this.read(id, binding).cwd !== row.from_cwd)
        throw Error('Prepared repository source is no longer primary');
      this.db
        .prepare(
          "UPDATE codex_workspace_transitions SET state='waiting' WHERE source_key=? AND state='holding'",
        )
        .run(this.preparedQueueFences.get(fence));
    })();
  }
  hasPreparedRepositoryTransitionHold(id: string, binding: AccountBinding): boolean {
    this.read(id, binding);
    return !!this.db
      .prepare(
        "SELECT 1 FROM codex_workspace_transitions WHERE conversation_id=? AND state IN ('holding','waiting')",
      )
      .get(id);
  }
  preparedRepositoryWorkspaceTransition(id: string, binding: AccountBinding, transitionId: string) {
    this.read(id, binding);
    const row = this.db
      .prepare(
        "SELECT source,from_cwd,to_cwd FROM codex_workspace_transitions WHERE conversation_id=? AND transition_id=? AND state='adopted'",
      )
      .get(id, transitionId) as { source: string; from_cwd: string; to_cwd: string } | undefined;
    return (
      row &&
      Object.freeze({
        source: CodexNativeTurnTargetSchema.parse(JSON.parse(row.source)),
        fromCwd: row.from_cwd,
        toCwd: row.to_cwd,
      })
    );
  }
  /** Observe retained adopted-workspace custody during explicit recovery.
   * This does not acknowledge recovery, retry a command or grant dispatch. An
   * interrupted command remains historical only with its exact accepted native
   * turn and fully acknowledged descendant lineage. The returned private witness
   * pins that historical receipt and native target across later live turns;
   * provider settlement is checked by the conversation recovery owner. */
  assertPreparedRepositoryRecovery(
    id: string,
    binding: AccountBinding,
    primaryCommandId: string,
    liveCommandId?: string,
  ):
    | Readonly<{
        assertCurrentSync(): void;
        observeNativeCompletion(target: CodexNativeTurnTarget): void;
      }>
    | undefined {
    const bindingSnapshot = structuredClone(binding);
    const witness = this.db.transaction(() => {
      const state = this.read(id, binding);
      const commands = this.commands(id, binding);
      const revision = this.preparedRepositoryWorkspaceTransition(id, binding, primaryCommandId);
      const primary =
        commands.find(
          (command) => command.id === primaryCommandId && command.status !== 'cancelled',
        ) ??
        (revision && commands.find((command) => command.id === revision.source.commandId));
      if (revision && revision.toCwd !== state.cwd)
        throw Error('Prepared workspace revision is not current');
      if (
        !state.threadId ||
        state.recoveryStrategy !== 'resume' ||
        !primary ||
        !['queued', 'running', 'completed', 'interrupted'].includes(primary.status) ||
        commands.some((command) => command.status === 'running' && command.id !== liveCommandId)
      )
        throw Error('Prepared repository recovery custody unavailable');
      this.assertNoPendingThreadOwnership(id, binding);
      this.assertNoPendingThreadDispatch(id, binding);
      const evidence = (command: Pick<CodexCommand, 'id' | 'attempt'>) => {
        const active = this.db
          .prepare(
            'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
          )
          .get(id, command.id) as
          { status: string; attempt: number; native_turns: string | null } | undefined;
        const receipt = this.readNativeExecution(id, bindingSnapshot, command);
        const targets =
          active &&
          this.nativeTurns(active.native_turns).filter((turn) => turn.attempt === command.attempt);
        return { status: active?.status, attempt: active?.attempt, receipt, targets };
      };
      const verifyInterrupted = (command: CodexCommand, historicalPrimary = false) => {
        const receipt = this.readNativeExecution(id, binding, command);
        const row = this.db
          .prepare('SELECT native_turns FROM codex_commands WHERE conversation_id=? AND id=?')
          .get(id, command.id) as { native_turns: string | null } | undefined;
        const targets =
          row &&
          this.nativeTurns(row.native_turns).filter((turn) => turn.attempt === command.attempt);
        const target = targets?.length === 1 ? targets[0] : undefined;
        if (
          command.status !== 'interrupted' ||
          receipt?.phase !== 'accepted' ||
          !target ||
          (!historicalPrimary &&
            (receipt.threadId !== state.threadId ||
              receipt.generation !== state.threadGeneration)) ||
          receipt.turnId !== target.turnId ||
          receipt.threadId !== target.threadId ||
          receipt.generation !== target.generation
        )
          throw Error('Prepared repository interrupted turn evidence unavailable');
        if (historicalPrimary) {
          const lineage = this.db
            .prepare(
              'SELECT generation,thread_id,parent_thread_id,reason FROM codex_thread_generations WHERE conversation_id=? AND generation>=? ORDER BY generation',
            )
            .all(id, target.generation) as Array<{
            generation: number;
            thread_id: string;
            parent_thread_id: string | null;
            reason: string;
          }>;
          if (
            lineage.length !== state.threadGeneration - target.generation + 1 ||
            lineage[0]?.generation !== target.generation ||
            lineage[0]?.thread_id !== target.threadId
          )
            throw Error('Prepared repository interrupted history lineage unavailable');
          for (let i = 1; i < lineage.length; i++) {
            const edge = lineage[i],
              parent = lineage[i - 1];
            const receipts = this.db
              .prepare(
                'SELECT command_id,attempt,thread_id,turn_id,ownership_pending,terminal_conflict FROM codex_thread_acceptances WHERE conversation_id=? AND generation=?',
              )
              .all(id, edge.generation) as Array<{
              command_id: string;
              attempt: number;
              thread_id: string;
              turn_id: string;
              ownership_pending: number;
              terminal_conflict: number;
            }>;
            const ack = receipts[0];
            if (
              edge.generation !== parent.generation + 1 ||
              edge.parent_thread_id !== parent.thread_id ||
              !['tool_surface_change', 'provider_transport_failure'].includes(edge.reason) ||
              receipts.length !== 1 ||
              ack.thread_id !== edge.thread_id ||
              ack.ownership_pending ||
              ack.terminal_conflict
            )
              throw Error('Prepared repository interrupted history acceptance unavailable');
            const accepted = evidence({ id: ack.command_id, attempt: ack.attempt });
            const native = accepted.targets?.length === 1 ? accepted.targets[0] : undefined;
            if (
              accepted.receipt?.phase !== 'accepted' ||
              !native ||
              accepted.receipt.threadId !== edge.thread_id ||
              accepted.receipt.generation !== edge.generation ||
              accepted.receipt.turnId !== ack.turn_id ||
              accepted.receipt.replacement?.parentThreadId !== parent.thread_id ||
              accepted.receipt.replacement?.parentGeneration !== parent.generation ||
              native.threadId !== edge.thread_id ||
              native.generation !== edge.generation ||
              native.turnId !== ack.turn_id
            )
              throw Error('Prepared repository interrupted history native ACK unavailable');
          }
          if (
            lineage.at(-1)?.generation !== state.threadGeneration ||
            lineage.at(-1)?.thread_id !== state.threadId
          )
            throw Error('Prepared repository interrupted history current thread changed');
        }
      };
      if (primary.status === 'interrupted') verifyInterrupted(primary, true);
      if (state.recovery) {
        const unresolved = this.db
          .prepare(
            "SELECT id FROM codex_commands WHERE conversation_id=? AND status IN ('failed','interrupted') AND recovery_acknowledged=0",
          )
          .all(id) as Array<{ id: string }>;
        if (!unresolved.length && !revision) {
          const phaseTarget = this.completionPhaseRecoveryTarget(id, binding);
          const completedPhase = this.completionPhase(id, binding, primary.id, primary.attempt);
          // A late original success may have settled its phase while retaining
          // recovery for explicit release. It still supplies exact cold custody.
          if (
            !phaseTarget &&
            completedPhase?.status === 'completed' &&
            completedPhase.observedOutcome === 'completed'
          )
            this.assertCompletionPhaseTarget(id, binding, completedPhase.target, true);
          else if (!phaseTarget) throw Error('Prepared repository recovery has no retained turn');
        }
        for (const row of unresolved) {
          const command = commands.find((candidate) => candidate.id === row.id);
          if (!command) throw Error('Prepared repository recovery command unavailable');
          verifyInterrupted(command, command.id === primary.id);
        }
      }
      if (primary.status !== 'interrupted') return undefined;
      const command = { id: primary.id, attempt: primary.attempt };
      const sourceGeneration = evidence(primary).targets![0].generation;
      const historicalPrefix = () => {
        const generations = this.db
          .prepare(
            `SELECT generation,thread_id,parent_thread_id,reason,created_at
          FROM codex_thread_generations WHERE conversation_id=? AND generation>=? AND generation<=? ORDER BY generation`,
          )
          .all(id, sourceGeneration, state.threadGeneration);
        const acceptances = this.db
          .prepare(
            `SELECT * FROM codex_thread_acceptances WHERE conversation_id=? AND generation>? AND generation<=?
          ORDER BY generation,command_id,attempt`,
          )
          .all(id, sourceGeneration, state.threadGeneration) as Array<{
          command_id: string;
          attempt: number;
        }>;
        const native = acceptances.map((acceptance) => {
          const accepted = evidence({ id: acceptance.command_id, attempt: acceptance.attempt });
          return { receipt: accepted.receipt, targets: accepted.targets };
        });
        return { primary: evidence(command), generations, acceptances, native };
      };
      let snapshot = structuredClone(historicalPrefix());
      return {
        assertCurrentSync: () => {
          this.read(id, bindingSnapshot);
          if (!isDeepStrictEqual(historicalPrefix(), snapshot))
            throw Error('Prepared repository interrupted historical evidence changed');
        },
        observeNativeCompletion: (target: CodexNativeTurnTarget) => {
          if (target.commandId !== command.id) return;
          this.read(id, bindingSnapshot);
          if (
            snapshot.primary.status !== 'interrupted' ||
            snapshot.primary.targets?.length !== 1 ||
            !isDeepStrictEqual(this.nativeTarget(command.id, snapshot.primary.targets[0]), target)
          )
            throw Error('Prepared repository completion target changed');
          // Advance only the status that the owning recovery transaction changed.
          // Every original receipt, attempt and lineage byte stays pinned.
          const completed = { ...snapshot, primary: { ...snapshot.primary, status: 'completed' } };
          if (!isDeepStrictEqual(historicalPrefix(), completed))
            throw Error('Prepared repository completion evidence changed');
          snapshot = completed;
        },
      };
    })();
    return witness && Object.freeze(witness);
  }
  /** Verify a completed source without reviving its expired native callback.
   * This does not authorize a read, a workspace change or another provider turn.
   * Old queued work is a hard boundary: never silently retarget that work or
   * place an automatic continuation behind a later explicit user command. */
  assertCompletedPreparedRepositorySource(
    id: string,
    binding: AccountBinding,
    rawSource: CompletedPreparedRepositorySource,
    primarySource?: PreparedRepositoryPrimarySourceFence,
    queueFence?: PreparedRepositoryQueueFence,
  ): void {
    this.assertPreparedRepositorySource(
      id,
      binding,
      rawSource,
      undefined,
      primarySource,
      queueFence,
    );
  }
  private assertPreparedRepositorySource(
    id: string,
    binding: AccountBinding,
    rawSource: CompletedPreparedRepositorySource,
    exactQueuedChildId?: string,
    primarySource?: PreparedRepositoryPrimarySourceFence,
    queueFence?: PreparedRepositoryQueueFence,
    historicalRecovery = false,
  ): void {
    this.db.transaction(() => {
      const source = CompletedPreparedRepositorySourceSchema.parse(rawSource);
      const current = this.read(id, binding);
      const commands = this.commands(id, binding);
      if (queueFence) this.assertPreparedRepositoryQueueFence(id, binding, queueFence, rawSource);
      const original = commands.find((command) => command.id === source.commandId);
      const row = this.db
        .prepare(
          'SELECT status,attempt,native_turns FROM codex_commands WHERE conversation_id=? AND id=?',
        )
        .get(id, source.commandId) as
        { status: string; attempt: number; native_turns: string | null } | undefined;
      const fail = () => {
        throw Error('Completed prepared repository source unavailable');
      };
      if (
        !row ||
        row.status !== 'completed' ||
        row.attempt !== source.attempt ||
        current.threadId !== source.threadId ||
        current.threadGeneration !== source.generation ||
        current.lastCompletedTurnId !== source.turnId ||
        current.recovery ||
        commands.some(
          (command) =>
            command.status === 'running' ||
            (command.status === 'queued' && command.id !== exactQueuedChildId && !queueFence),
        ) ||
        !original?.intent?.trim() ||
        original.allowedTools ||
        (original.environmentContinuation && !primarySource && !historicalRecovery) ||
        commands.filter((command) => command.status !== 'queued').at(-1)?.id !== source.commandId
      )
        fail();
      if (original!.environmentContinuation && !historicalRecovery) {
        if (
          !/^prepared-repository-[a-f0-9]{64}$/.test(original!.id) ||
          primarySource?.commandId !== source.commandId
        )
          fail();
        const assert = primarySource!.assertCurrentSync;
        const checked: unknown = assert.call(primarySource, structuredClone(original!));
        if (checked !== undefined) {
          void Promise.resolve(checked).catch(() => {});
          fail();
        }
        if (
          primarySource!.assertCurrentSync !== assert ||
          primarySource!.commandId !== source.commandId
        )
          fail();
      }
      this.assertNoPendingThreadOwnership(id, binding);
      this.assertNoPendingThreadDispatch(id, binding);
      const targets = this.nativeTurns(row!.native_turns).filter(
        (turn) => turn.attempt === source.attempt,
      );
      if (
        targets.length !== 1 ||
        !isDeepStrictEqual(this.nativeTarget(source.commandId, targets[0]), {
          commandId: source.commandId,
          attempt: source.attempt,
          threadId: source.threadId,
          turnId: source.turnId,
          generation: source.generation,
        })
      )
        fail();
      const receipt = this.readNativeExecution(id, binding, {
        id: source.commandId,
        attempt: source.attempt,
      });
      if (
        receipt?.phase !== 'accepted' ||
        receipt.threadId !== source.threadId ||
        receipt.turnId !== source.turnId ||
        receipt.generation !== source.generation
      )
        fail();
      const result = this.replayToolResult(id, binding, source.commandId, source.callId, source);
      if (
        !result ||
        result.isError ||
        preparedRepositoryResultSha256(result) !== source.resultSha256
      )
        fail();
    })();
  }
  assertQueuedPreparedRepositoryContinuation(
    id: string,
    binding: AccountBinding,
    source: CompletedPreparedRepositorySource,
    rawInput: CodexCommandInput,
    primarySource?: PreparedRepositoryPrimarySourceFence,
    queueFence?: PreparedRepositoryQueueFence,
  ): void {
    this.db.transaction(() => {
      const input = CommandInput.parse(rawInput);
      if (
        !/^prepared-repository-[a-f0-9]{64}$/.test(input.id) ||
        input.environmentContinuation ||
        input.allowedTools
      )
        throw Error('Prepared repository child identity unavailable');
      const expected = JSON.parse(
        JSON.stringify({
          ...input,
          environmentContinuation: {
            sourceCommandId: source.commandId,
            sourceTurnId: source.turnId,
            sourceThreadId: source.threadId,
            sourceGeneration: source.generation,
          },
        }),
      );
      const child = this.commands(id, binding).find((command) => command.id === input.id);
      if (!child) throw Error('Prepared repository child is not exactly queued');
      const { status, attempt, ...retained } = child;
      if (status !== 'queued' || attempt !== 1)
        throw Error('Prepared repository child is not exactly queued');
      if (!isDeepStrictEqual(retained, expected))
        throw Error('Prepared repository queued child changed');
      this.assertPreparedRepositorySource(id, binding, source, input.id, primarySource, queueFence);
    })();
  }
  /** Called only after the existing admission owner consumed the exact prepared
   * child. It shares FIFO's completed-turn/thread-generation fence and can never
   * insert behind old queued work or turn a child into another automatic loop. */
  enqueuePreparedRepositoryContinuation(
    id: string,
    binding: AccountBinding,
    source: CompletedPreparedRepositorySource,
    rawInput: CodexCommandInput,
    primarySource?: PreparedRepositoryPrimarySourceFence,
    queueFence?: PreparedRepositoryQueueFence,
  ): boolean {
    return this.db.transaction(() => {
      this.assertCompletedPreparedRepositorySource(id, binding, source, primarySource, queueFence);
      const input = CommandInput.parse(rawInput);
      const original = this.commands(id, binding).find(
        (command) => command.id === source.commandId,
      );
      if (
        !original?.intent?.trim() ||
        original.allowedTools ||
        (original.environmentContinuation && !primarySource) ||
        input.intent !== original.intent ||
        input.allowedTools ||
        input.environmentContinuation ||
        !/^prepared-repository-[a-f0-9]{64}$/.test(input.id)
      )
        throw Error('Prepared repository original task continuation unavailable');
      return this.enqueue(id, binding, {
        ...input,
        environmentContinuation: {
          sourceCommandId: source.commandId,
          sourceTurnId: source.turnId,
          sourceThreadId: source.threadId,
          sourceGeneration: source.generation,
        },
      });
    })();
  }
  /** Expected-old primary CAS for the already guarded repository operation.
   * Per-command frozen policy/turn history remains historical and unchanged. */
  adoptPreparedRepositoryWorkspace(
    id: string,
    binding: AccountBinding,
    source: CompletedPreparedRepositorySource,
    expectedCwd: string,
    nextCwd: string,
    primarySource?: PreparedRepositoryPrimarySourceFence,
    queueFence?: PreparedRepositoryQueueFence,
  ): void {
    this.db.transaction(() => {
      this.assertCompletedPreparedRepositorySource(id, binding, source, primarySource, queueFence);
      if (
        !isAbsolute(nextCwd) ||
        resolve(nextCwd) !== nextCwd ||
        nextCwd.includes('\0') ||
        nextCwd === expectedCwd
      )
        throw Error('Prepared repository native workspace invalid');
      const changed = this.db
        .prepare('UPDATE codex_conversations SET cwd=? WHERE id=? AND cwd=?')
        .run(nextCwd, id, expectedCwd);
      if (changed.changes !== 1) throw Error('Prepared repository native workspace changed');
    })();
  }
  /** A completed host result is persisted before it is exposed to the transport.
   * A duplicate RPC can replay exactly the same result after a lost response. */
  recordToolResult(
    id: string,
    b: AccountBinding,
    commandId: string,
    callId: string,
    identity: { turnId: string; toolName: string; requestHash: string },
    result: CodexToolResult,
  ): void {
    const checked = normalizeCodexToolResult(result);
    const items = checked.contentItems ? JSON.stringify(checked.contentItems) : null;
    this.db.transaction(() => {
      this.read(id, b);
      const row = this.db
        .prepare(
          `SELECT command_id,turn_id,tool_name,request_hash,result_content,result_is_error,result_content_items,result_effect_outcome
        FROM codex_tools WHERE conversation_id=? AND call_id=?`,
        )
        .get(id, callId) as
        | {
            command_id: string;
            turn_id: string | null;
            tool_name: string | null;
            request_hash: string | null;
            result_content: string | null;
            result_is_error: number | null;
            result_content_items: string | null;
            result_effect_outcome: string | null;
          }
        | undefined;
      if (
        !row ||
        row.command_id !== commandId ||
        row.turn_id !== identity.turnId ||
        row.tool_name !== identity.toolName ||
        row.request_hash !== identity.requestHash
      )
        throw new Error('Codex tool result identity changed');
      if (row.result_content !== null) {
        if (
          row.result_content !== checked.content ||
          row.result_is_error !== Number(checked.isError) ||
          row.result_content_items !== items ||
          (row.result_effect_outcome !== null &&
            row.result_effect_outcome !== callbackOutcome(checked))
        )
          throw new Error('Codex tool result changed');
        return;
      }
      this.db
        .prepare(
          `UPDATE codex_tools SET result_content=?,result_is_error=?,result_content_items=?,result_effect_outcome=?
        WHERE conversation_id=? AND command_id=? AND call_id=?`,
        )
        .run(
          checked.content,
          Number(checked.isError),
          items,
          callbackOutcome(checked),
          id,
          commandId,
          callId,
        );
    })();
  }
  replayToolResult(
    id: string,
    b: AccountBinding,
    commandId: string,
    callId: string,
    identity: { turnId: string; toolName: string; requestHash: string },
  ): CodexToolResult | null {
    this.read(id, b);
    const row = this.db
      .prepare(
        `SELECT command_id,turn_id,tool_name,request_hash,result_content,result_is_error,result_content_items,result_effect_outcome
      FROM codex_tools WHERE conversation_id=? AND call_id=?`,
      )
      .get(id, callId) as
      | {
          command_id: string;
          turn_id: string | null;
          tool_name: string | null;
          request_hash: string | null;
          result_content: string | null;
          result_is_error: number | null;
          result_content_items: string | null;
          result_effect_outcome: string | null;
        }
      | undefined;
    if (
      !row ||
      row.command_id !== commandId ||
      row.turn_id !== identity.turnId ||
      row.tool_name !== identity.toolName ||
      row.request_hash !== identity.requestHash
    )
      throw new Error('Codex tool replay identity changed');
    if (row.result_content === null) return null;
    if (
      row.result_content_items !== null &&
      Buffer.byteLength(row.result_content_items) > MAX_CODEX_RICH_RESULT_BYTES
    )
      throw Error('Stored tool result exceeds bound');
    if (
      row.result_effect_outcome !== null &&
      !['settled', 'unknown'].includes(row.result_effect_outcome)
    )
      throw Error('Stored tool effect outcome invalid');
    const replay = normalizeCodexToolResult({
      content: row.result_content,
      isError: row.result_is_error === 1,
      ...(row.result_content_items !== null
        ? { contentItems: JSON.parse(row.result_content_items) }
        : {}),
    });
    return row.result_effect_outcome === null
      ? replay
      : retainCallbackOutcome(replay, row.result_effect_outcome as 'settled' | 'unknown');
  }
  recoverAtStartup(ownerKind?: 'ordinary' | 'symposium') {
    this.db.transaction(() => {
      const rows = this.db
        .prepare(
          'SELECT conversation_id,data FROM codex_capacity_recoveries' +
            (ownerKind === undefined
              ? ''
              : ' WHERE conversation_id IN (SELECT id FROM codex_conversations WHERE owner_kind=?)'),
        )
        .all(...(ownerKind === undefined ? [] : [ownerKind])) as Array<{
        conversation_id: string;
        data: string;
      }>;
      for (const row of rows) {
        const recovery = CapacityRecoverySchema.parse(JSON.parse(row.data));
        if (
          recovery.status === 'waiting' ||
          recovery.status === 'queued' ||
          recovery.status === 'running' ||
          recovery.supersedingCommandId !== undefined
        ) {
          if (recovery.childCommandId)
            this.db
              .prepare(
                "UPDATE codex_commands SET status='cancelled' WHERE conversation_id=? AND id=? AND status='queued'",
              )
              .run(row.conversation_id, recovery.childCommandId);
          delete recovery.supersedingCommandId;
          recovery.status = 'stopped';
          recovery.nextRetryAt = undefined;
          this.writeCapacityRecovery(row.conversation_id, recovery);
          this.db
            .prepare('UPDATE codex_conversations SET recovery=1 WHERE id=?')
            .run(row.conversation_id);
        }
      }

      const scope = ownerKind === undefined ? '' : ' AND owner_kind=?';
      this.db
        .prepare(
          "UPDATE codex_conversations SET recovery=1 WHERE id IN (SELECT conversation_id FROM codex_commands WHERE status IN ('running','queued'))" +
            scope,
        )
        .run(...(ownerKind === undefined ? [] : [ownerKind]));
      this.db
        .prepare(
          "UPDATE codex_commands SET status='interrupted', recovery_acknowledged=0 WHERE status='running'" +
            (ownerKind === undefined
              ? ''
              : ' AND conversation_id IN (SELECT id FROM codex_conversations WHERE owner_kind=?)'),
        )
        .run(...(ownerKind === undefined ? [] : [ownerKind]));
      const phaseOwners = this.db
        .prepare(
          `SELECT id AS conversation_id FROM codex_conversations WHERE id IN (SELECT conversation_id FROM codex_commands WHERE completion_phases IS NOT NULL OR (status IN ('failed','interrupted','completed') AND ambiguous=1) UNION SELECT conversation_id FROM codex_tools WHERE result_content IS NULL)` +
            (ownerKind === undefined ? '' : ' AND owner_kind=?'),
        )
        .all(...(ownerKind === undefined ? [] : [ownerKind])) as Array<{ conversation_id: string }>;
      for (const row of phaseOwners)
        if (this.needsRetirementEffectsFence(row.conversation_id))
          this.db
            .prepare('UPDATE codex_conversations SET recovery=1,automatic_recovery=0 WHERE id=?')
            .run(row.conversation_id);
    })();
  }
  automaticRecoveryPending(id: string, b: AccountBinding): boolean {
    this.read(id, b);
    return !!this.db
      .prepare(
        'SELECT 1 FROM codex_conversations WHERE id=? AND recovery=1 AND automatic_recovery=1',
      )
      .get(id);
  }
  stopAutomaticRecovery(id: string, b: AccountBinding) {
    this.read(id, b);
    this.db.prepare('UPDATE codex_conversations SET automatic_recovery=0 WHERE id=?').run(id);
  }
  acknowledgeRecovery(id: string, b: AccountBinding, nativeTarget?: CodexNativeTurnTarget) {
    this.db.transaction(() => {
      this.read(id, b);
      this.assertNoPendingThreadDispatch(id, b);
      this.assertNoPendingThreadOwnership(id, b);
      if (this.unsettledCommandEffects(id)) throw new SessionRuntimeError('unsettled_effects');
      if (nativeTarget) {
        if (!isDeepStrictEqual(this.nativeRecoveryTarget(id, b), nativeTarget))
          throw Error('Native recovery phase identity changed');
        const pendingTool = this.db
          .prepare(
            'SELECT 1 FROM codex_tools WHERE conversation_id=? AND command_id=? AND result_content IS NULL LIMIT 1',
          )
          .get(id, nativeTarget.commandId);
        const phase = this.completionPhase(id, b, nativeTarget.commandId, nativeTarget.attempt);
        const priorEffects = phase?.priorEffectsUnknown
          ? (this.db
              .prepare(
                'SELECT ambiguous FROM codex_commands WHERE conversation_id=? AND id=? AND attempt=?',
              )
              .get(id, nativeTarget.commandId, nativeTarget.attempt) as
              { ambiguous: number | null } | undefined)
          : undefined;
        const pendingPhase =
          phase && (phase.status !== 'completed' || priorEffects?.ambiguous === 1);
        if (pendingTool || pendingPhase) throw new SessionRuntimeError('unsettled_effects');
      }
      const capacity = this.capacityRecovery(id, b);
      if (capacity && capacity.status !== 'stopped')
        throw new Error('Capacity recovery must be stopped before continuing queued work');
      if (capacity) {
        this.assertCapacityIdentity(id, b, capacity);
        this.db.prepare('DELETE FROM codex_capacity_recoveries WHERE conversation_id=?').run(id);
      }
      this.db
        .prepare(
          "UPDATE codex_commands SET recovery_acknowledged=1 WHERE conversation_id=? AND (status IN ('interrupted','failed') OR (status='completed' AND (transport_diagnostic IS NOT NULL OR completion_phases IS NOT NULL)))",
        )
        .run(id);
      this.db
        .prepare(
          "UPDATE codex_conversations SET recovery=0,automatic_recovery=0,recovery_strategy='resume' WHERE id=?",
        )
        .run(id);
    })();
  }
  retainToolOutput(
    id: string,
    binding: AccountBinding,
    toolName: string,
    content: string,
    sourceScope: string,
  ): string {
    if (!/^[a-f0-9]{64}$/.test(sourceScope)) throw Error('Invalid retained output scope');
    if (Buffer.byteLength(content) > 4 * 1024 * 1024) throw Error('Tool output retention bound');
    return this.db
      .transaction(() => {
        this.read(id, binding);
        const outputId = randomUUID();
        this.db
          .prepare('DELETE FROM codex_tool_outputs WHERE created_at<?')
          .run(Date.now() - 86400000);
        this.db
          .prepare(
            'INSERT INTO codex_tool_outputs(conversation_id,output_id,tool_name,source_scope,content,created_at) VALUES(?,?,?,?,?,?)',
          )
          .run(id, outputId, toolName, sourceScope, content, Date.now());
        // At most eight retained outputs per conversation; expiration is explicit on read.
        this.db
          .prepare(
            'DELETE FROM codex_tool_outputs WHERE conversation_id=? AND sequence NOT IN (SELECT sequence FROM codex_tool_outputs WHERE conversation_id=? ORDER BY sequence DESC LIMIT 8)',
          )
          .run(id, id);
        // Sixteen outputs globally also bound cache bytes to at most 64 MiB.
        this.db
          .prepare(
            'DELETE FROM codex_tool_outputs WHERE sequence NOT IN (SELECT sequence FROM codex_tool_outputs ORDER BY sequence DESC LIMIT 16)',
          )
          .run();
        return outputId;
      })
      .immediate();
  }
  readToolOutput(
    id: string,
    binding: AccountBinding,
    outputId: string,
  ): { toolName: string; sourceScope: string; content: string } | undefined {
    this.read(id, binding);
    const row = this.db
      .prepare(
        'SELECT tool_name,source_scope,content FROM codex_tool_outputs WHERE conversation_id=? AND output_id=? AND created_at>=?',
      )
      .get(id, z.uuid().parse(outputId), Date.now() - 86400000) as
      { tool_name: string; source_scope: string; content: string } | undefined;
    return row
      ? { toolName: row.tool_name, sourceScope: row.source_scope, content: row.content }
      : undefined;
  }
  close() {
    this.liveThreadStoreClosed = true;
    this.liveThreadObservers.clear();
    this.hotReadStatements.clear();
    this.db.close();
  }
}
