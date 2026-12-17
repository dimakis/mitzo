import type { RuntimeMigration } from './openshell-runtime-migration.js';
import { canRenewRepositoryApproval } from './local-repository-approval-recovery.js';
import { assertGithubPreparationCapacity } from './repository-preparation-capacity.js';
import {
  RepositoryMaterializationReceiptSchema,
  repositoryMaterializationMigrationMatches,
  prepareRepositoryMaterialization,
  type RepositoryMaterializationReceipt,
} from './repository-materialization.js';
import {
  restoredRepositoryTaskIdentity,
  type RepositoryWorkspaceRestoration,
} from './repository-workspace-restoration.js';
import {
  retireOwnedGitWorkspace,
  retireOwnedWorkspace,
  restoreOwnedGitSnapshot,
  restoreWorkspaceArchive,
  verifyGitSnapshotRestoration,
  verifyWorkspaceArchiveRestoration,
  removePreservedWorkspace,
  WorkspaceRetirementReceiptSchema,
  type GitWorkspaceRetirementOwner,
  type WorkspaceRetirementReceipt,
  type WorkspaceRetirementOwner,
} from './workspace-preservation.js';
import { assertDiskSpaceForAllocation } from './disk-guard.js';
import type { WorkspaceLifecycleClaim } from './workspace-lifecycle.js';
import { CodexToolFailure } from './codex-tool-failure.js';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import {
  WORKSPACE_TRANSFER_HISTORY_LIMIT,
  WorkspaceTransferError,
  WorkspaceTransferredError,
  workspaceTransferSchema,
  type WorkspaceTransfer,
} from './workspace-transfer.js';
import type { LocalRepositoryPreparationObjectData } from './local-repository-preparation-object-data.js';
import { retainPreparationPackedRefs } from './local-repository-preparation-packed-refs.js';
import { capturePreparedRepositoryTransition } from './prepared-repository-transition-capture.js';
import { materializeQualifiedLocalRepositoryTask } from './qualified-local-repository-actor.js';
import type { QualifiedLocalRepositoryPublication } from './qualified-local-repository-task.js';
import type { NativeHostToolContext } from './native-host-tool-context.js';
import type {
  PreparedRepositoryTransitionFacts,
  PreparedRepositoryTransitionCaptureInput,
  PreparedRepositoryTransitionCaptureOwners,
} from './prepared-repository-transition.js';
import { CodexNativeTurnTargetSchema } from './codex-conversation-store.js';
import {
  localRepositoryPreparationSourceFacts,
  type NativeQualifiedLocalRepositoryPreparationSource,
} from './local-repository-preparation-source.js';
import type { LocalRepositoryAllocationFacts } from './local-repository-allocation-facts.js';
import { repositorySourceIdentity } from './local-repository-base.js';
import {
  PendingHostTaskError,
  PendingHostTaskRequestSchema,
  PendingHostTaskReceiptSchema,
  PendingHostTaskDecisionScopeSchema,
  PendingHostTaskDecisionEvidenceSchema,
  PendingHostTaskDecisionSchema,
  pendingHostTaskDecisionPayload,
  pendingHostTaskDecisionHash,
  freezePendingHostTaskData,
  type PendingHostTaskRequest,
  type PendingHostTaskReceipt,
  type PendingHostTaskDecisionScope,
  type PendingHostTaskDecisionEvidence,
  type PendingHostTaskDecision,
  type PendingHostTaskDecisionOwner,
} from './pending-host-task.js';
import { contextDigest } from './agent-context-compiler.js';
import { OrdinaryWorkspaceCustody } from './ordinary-workspace-custody.js';
import type { EventStore } from './event-store.js';
import { nativeStartupSessionId } from './ordinary-repository-startup.js';
import {
  AgentLibraryVersionSchema,
  OrdinaryOpenShellCommandAdmissionSchema,
  type AgentLibraryVersion,
  type CollaborationSettings,
  type OrdinarySessionPreparationReceipt,
} from '@mitzo/protocol';
import {
  OrdinaryRepositoryPreparationSchema,
  OrdinaryRepositoryRuntimeSelectionSchema,
  OrdinarySilentPreparationSelectionSchema,
  ordinaryPreparationFingerprint,
  type OrdinaryRepositoryPreparation,
  type OrdinaryRepositoryRuntimeSelection,
} from './ordinary-repository-preparation.js';
import { isGitBranchName } from './git-branch.js';
import { withPinnedRepositorySkills } from './local-repository-skill-source.js';
import { copyRepositoryTaskCheckout } from './repository-task-copy.js';
import { createWorktreeAsync, symlinkRuntimeDirs } from './worktree.js';
import { loadRepoConfig } from './repo-config.js';
import {
  captureLocalRepository,
  assertLocalRepository,
  type LocalRepositorySource,
} from './local-repository-worktree.js';
import { inspectLocalRepositoryGitMetadata } from './local-repository-git-inspection.js';
import {
  snapshotRepositoryTaskCheckout,
  validateRepositoryTaskCheckout,
  type RepositoryTaskCheckout,
} from './repository-task-checkout.js';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  lstatSync,
  existsSync,
  createReadStream,
  constants,
} from 'node:fs';
import { mkdir, realpath, rm, readdir, lstat, open, statfs } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { z } from 'zod';
import { AccountBindingSchema } from '@mitzo/protocol';
import { isDeepStrictEqual } from 'node:util';
import type { SessionRuntimeBindingV2, AccountBinding } from '@mitzo/protocol';
import { registerWorkspaceMutationSource } from './workspace-check-scope.js';
import {
  canonicalRepositorySelection,
  GithubRepositoryPreviewSchema,
  inspectGithubRepositorySource,
  prepareGithubRepositorySource,
  MAX_REPOSITORY_CHECKOUT_BYTES,
  RepositorySourceLimitError,
  RepositorySpaceError,
  type GithubRepositoryPreview,
} from './github-repository-source.js';

/** Fresh operator authority for explicit retirement. Native unused preparations
 * also need the original command owner's synchronous no-dispatch/reference gate;
 * a consumed Prepare approval is never a retirement grant. */
export interface RepositoryRetirementAuthorization {
  assertCurrent(record: Readonly<RepositoryWorkspace>): Promise<void>;
  assertUnusedNativePreparation?(record: Readonly<RepositoryWorkspace>): void;
  assertTaskStopped?(record: Readonly<RepositoryWorkspace>): void;
  /** Why the task is retired (for example `chat-removal`); logged with the deletion. */
  reason?: string;
}
export interface RepositoryWorkspace extends GithubRepositoryPreview {
  id: string;
  connectionId: string;
  connectionRevision: number;
  binding: AccountBinding;
  featureBranch: string;
  state:
    | 'preview'
    | 'preparing'
    | 'ready'
    | 'reserved'
    | 'claiming'
    | 'claimed'
    | 'failed'
    | 'discarded';
  hostReservation?: HostTaskReservationMarker;
  /** Private preparation custody only; never the conversation primary or an access grant. */
  pendingHostTask?: PendingHostTaskReceipt;
  /** One bounded private phase record on this same allocation row; never a grant. */
  pendingHostTaskDecision?: PendingHostTaskDecision;
  /** An expired request is historical refusal evidence, never permission. */
  approvalExpiry?: { requestSha256: string; recordedAt: number };
  /** Historical conversationId remains immutable; only this disposition owns
   * the UNIQUE live conversation pointer after an explicit custody transfer. */
  primaryDisposition?: z.infer<typeof primaryDispositionSchema>;
  preparedRepositoryTransitionAdoption?: z.infer<typeof transitionAdoptionSchema>;
  /** Worker rotation custody (docs/features/worker-rotation.md, "Workspace
   * transfer"). Written only by the rotation custody moves. */
  transfer?: WorkspaceTransfer;
  createdAt: number;
  /** Server-derived original preview intent; private correlation, never a grant. */
  previewIntentFingerprint?: string;
  sourceDigest?: string;
  sourceReleased?: boolean;
  /** Verified target facts, never a filesystem or provider execution grant. */
  sandboxMaterialization?: RepositoryMaterializationReceipt;
  /** Same allocation journal, retained after physical removal. A durable lease
   * fences every await and blocks preparation/adoption across restarts. */
  retirement?: {
    version: 1;
    leaseId: string;
    expiresAt: number;
    receipt: WorkspaceRetirementReceipt;
    kind: 'unused' | 'task';
    disposition: 'retiring' | 'retired' | 'restoring' | 'restored';
    restorationAttempts?: string[];
    restorationPublications?: Array<{
      attemptId: string;
      rootIdentity: { dev: number; ino: number };
    }>;
  };
  workspaceRevision?: number;
  restorations?: RepositoryWorkspaceRestoration[];
  preparationFailure?: 'repository_source_limit' | 'repository_space';
  conversationId?: string;
  directory?: string;
  sandbox?: boolean;
  taskIdentity?: RepositoryTaskCheckout;
  localSource?: LocalRepositorySource;
  /** Original pre-approval facts. Historical custody only, never a grant or
   * permission to use the legacy ambient source/materialization path. */
  qualifiedLocalPreparation?: {
    version: 1;
    request: Readonly<PendingHostTaskRequest>;
    oldWorkspace: PreparedRepositoryTransitionFacts['oldWorkspace'];
    allocationFacts: LocalRepositoryAllocationFacts;
    allocationFactsSha256: string;
    publication?: QualifiedLocalRepositoryPublication;
  };
  ordinaryPreparation?: OrdinaryRepositoryPreparation;
  ordinaryFirstReservation?: {
    conversationId: string;
    binding: AccountBinding;
    commandFingerprint: string;
  };
  handoff?: { sourceConversationId: string; prompt: string };
  delegation?: {
    sourceConversationId: string;
    sourceWorkspaceId: string;
    settingsFingerprint: string;
  };
}
export interface RepositoryChatPreparation extends PublicRepositoryWorkspace {
  sourceConversationId: string;
  accountId: string;
  model: string;
  prompt: string;
  setupUrl: string;
  failure?: { code: 'repository_source_limit' | 'repository_space'; message: string };
}
export type PublicRepositoryWorkspace = Omit<
  Pick<
    RepositoryWorkspace,
    'id' | 'repository' | 'baseBranch' | 'baseOid' | 'featureBranch' | 'state' | 'conversationId'
  >,
  'state'
> & {
  state: Exclude<RepositoryWorkspace['state'], 'reserved'>;
  ordinaryRuntime?: SessionRuntimeBindingV2;
};
export function publicRepositoryWorkspace(
  value: Pick<
    RepositoryWorkspace,
    | 'id'
    | 'repository'
    | 'baseBranch'
    | 'baseOid'
    | 'featureBranch'
    | 'state'
    | 'conversationId'
    | 'ordinaryPreparation'
    | 'ordinaryFirstReservation'
  >,
): PublicRepositoryWorkspace {
  const { id, repository, baseBranch, baseOid, featureBranch, state } = value;
  return {
    id,
    repository,
    baseBranch,
    baseOid,
    featureBranch,
    state:
      state === 'reserved' || (state === 'ready' && value.ordinaryFirstReservation)
        ? 'claiming'
        : state,
    ...(state === 'ready' &&
    value.ordinaryPreparation?.sourceIdentity &&
    !value.ordinaryFirstReservation
      ? { ordinaryRuntime: structuredClone(value.ordinaryPreparation.runtimeBinding) }
      : {}),
    ...(value.state === 'claimed' && value.conversationId
      ? { conversationId: value.conversationId }
      : {}),
  };
}

class HostWorkspaceOwnershipChangedError extends Error {}

const reservationReference = z.string().min(1).max(200).regex(/^\S+$/);
const canonicalPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => isAbsolute(path) && resolve(path) === path, 'Canonical absolute path required');
const rootIdentitySchema = z.strictObject({
  dev: z.number().int().nonnegative().safe(),
  ino: z.number().int().nonnegative().safe(),
});
const hostTaskReservationMarkerSchema = z.strictObject({
  version: z.literal(1),
  taskRoot: canonicalPath,
  rootIdentity: rootIdentitySchema,
});
export type HostTaskReservationMarker = z.infer<typeof hostTaskReservationMarkerSchema>;

const primaryDispositionSchema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().positive().safe(),
  currentConversationId: reservationReference.nullable(),
});
const transitionFactsSchema = z
  .strictObject({
    version: z.literal('prepared-repository-transition-v1'),
    request: PendingHostTaskRequestSchema,
    oldWorkspace: z.strictObject({
      kind: z.enum(['ordinary', 'repository']),
      id: reservationReference,
      directory: canonicalPath,
    }),
    newWorkspace: z.strictObject({
      kind: z.literal('repository'),
      id: reservationReference,
      directory: canonicalPath,
      featureBranch: reservationReference,
      baseOid: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
      taskIdentity: PendingHostTaskReceiptSchema.shape.taskIdentity.unwrap(),
    }),
    consumedScopeSha256: z.string().regex(/^[a-f0-9]{64}$/),
    materializedRecordSha256: z.string().regex(/^[a-f0-9]{64}$/),
    resultSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= 65536,
    'Transition facts exceed custody bound',
  );
const transitionMaterializedRecordSchema = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 262144);
/** Same custody bound used before native child reservation and by the durable
 * adoption witness. This validates bytes only; it supplies no adoption grant. */
export function assertPreparedRepositoryMaterializedRecordBound(
  value: unknown,
): asserts value is string {
  transitionMaterializedRecordSchema.parse(value);
}
const transitionAdoptionSchema = z.strictObject({
  version: z.literal(1),
  childCommandId: reservationReference,
  factsSha256: z.string().regex(/^[a-f0-9]{64}$/),
  materializedRecord: transitionMaterializedRecordSchema,
  facts: transitionFactsSchema,
});
const equalFactsAdoptionSchema = transitionAdoptionSchema.extend({ facts: z.unknown() });
interface ImmutableTransitionProjection {
  facts: z.infer<typeof transitionFactsSchema>;
  childId: string;
  sha256: string;
  materialized?: { bytes: string; retainedFields: object };
}
// Pure projections only: the original must first prove deep immutable data.
// Current custody rows, decisions, callbacks and physical checks never enter
// this cache. One bounded materialized string is retained per live facts owner.
const immutableTransitionProjections = new WeakMap<object, ImmutableTransitionProjection>();
function transitionFacts(input: PreparedRepositoryTransitionFacts) {
  const previous = immutableTransitionProjections.get(input);
  if (previous) return previous.facts;
  let count = 0;
  const inspect = (value: unknown, depth = 0): void => {
    if (!value || typeof value !== 'object') return;
    if (++count > 4096 || depth > 32 || !Object.isFrozen(value))
      throw Error('Frozen original transition facts required');
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
      if (!('value' in descriptor)) throw Error('Transition facts require immutable data');
      inspect(descriptor.value, depth + 1);
    }
  };
  inspect(input);
  const facts = freezePendingHostTaskData(transitionFactsSchema.parse(structuredClone(input)));
  const projection = {
    facts,
    childId: transitionChildId(facts),
    sha256: pendingHostTaskDecisionHash(facts),
  };
  immutableTransitionProjections.set(input, projection);
  immutableTransitionProjections.set(facts, projection);
  return facts;
}
function retainedOriginalFields(value: object): object {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key]) =>
        ![
          'state',
          'conversationId',
          'directory',
          'sandbox',
          'taskIdentity',
          'hostReservation',
          'primaryDisposition',
          'preparedRepositoryTransitionAdoption',
          'sourceReleased',
          'retirement',
          'restorations',
          'workspaceRevision',
        ].includes(key),
    ),
  );
}
function materializedOriginalFields(
  facts: z.infer<typeof transitionFactsSchema>,
  bytes: string,
): object {
  const projection = immutableTransitionProjections.get(facts)!;
  if (projection.materialized?.bytes === bytes) return projection.materialized.retainedFields;
  const original: unknown = JSON.parse(bytes);
  if (
    !original ||
    typeof original !== 'object' ||
    Array.isArray(original) ||
    pendingHostTaskDecisionHash(original) !== facts.materializedRecordSha256
  )
    throw Error('Original materialized custody record changed');
  const retainedFields = freezePendingHostTaskData(retainedOriginalFields(original));
  projection.materialized = { bytes, retainedFields };
  return retainedFields;
}
function primaryConversation(record: RepositoryWorkspace): string | null {
  if (!record.primaryDisposition) return record.conversationId ?? null;
  const disposition = primaryDispositionSchema.parse(record.primaryDisposition);
  if (
    disposition.currentConversationId !== null &&
    disposition.currentConversationId !== record.conversationId
  )
    throw Error('Repository primary disposition changed');
  return disposition.currentConversationId;
}
/** A former owner of a transferred workspace, refused naming the current holder. */
function transferRefusal(
  record: RepositoryWorkspace,
  conversationId: string,
): WorkspaceTransferredError | undefined {
  const transfer = record.transfer;
  const current = primaryConversation(record);
  if (!transfer || current === conversationId) return undefined;
  if (
    transfer.fromConversationId !== conversationId &&
    transfer.toConversationId !== conversationId &&
    !transfer.formerConversationIds.includes(conversationId)
  )
    return undefined;
  return new WorkspaceTransferredError({
    workspaceId: record.id,
    successorChatId: transfer.phase === 'held' ? null : current,
    rotationId: transfer.rotationId,
  });
}
function transitionChildId(facts: PreparedRepositoryTransitionFacts) {
  const previous = immutableTransitionProjections.get(facts);
  if (previous) return previous.childId;
  const request = facts.request;
  const source = {
    ...request.nativeTarget,
    callId: request.prepareCallId,
    requestHash: request.requestHash,
    resultSha256: facts.resultSha256,
  };
  return `prepared-repository-${pendingHostTaskDecisionHash([request.conversationId, request.id, source])}`;
}
const hostRepositoryReservationSchema = z.strictObject({
  id: z.string().uuid(),
  connectionId: reservationReference,
  connectionRevision: z.number().int().nonnegative(),
  binding: AccountBindingSchema,
  repository: reservationReference,
  baseBranch: z.string().min(1).max(1024).refine(isGitBranchName),
  baseOid: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  featureBranch: reservationReference,
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  conversationId: reservationReference,
  directory: canonicalPath,
  sandbox: z.literal(false),
  state: z.enum(['reserved', 'claiming', 'claimed']),
  hostReservation: hostTaskReservationMarkerSchema,
});
/** Routing/ownership reservation metadata only; this is not a ready checkout receipt. */
export type HostRepositoryReservation = z.infer<typeof hostRepositoryReservationSchema>;
export interface HostRepositoryReservationInput {
  id: string;
  binding: AccountBinding;
  conversationId: string;
  taskRoot: string;
  signal: AbortSignal;
  runtimeBinding?: SessionRuntimeBindingV2;
  commandFingerprint?: string;
}

/** Includes Git config and objects as well as content. Prepared sources are not agent workspaces. */
export async function repositorySourceDigest(directory: string): Promise<string> {
  const hash = createHash('sha256');
  let entries = 0,
    bytes = 0;
  if ((await realpath(directory)) !== directory)
    throw new Error('Repository source identity changed');
  async function walk(path: string, prefix: string) {
    for (const name of (await readdir(path)).sort()) {
      const child = join(path, name),
        relative = prefix + name;
      const before = await lstat(child);
      if (++entries > 100000 || before.isSymbolicLink())
        throw new Error('Repository source storage is unsupported');
      hash.update(JSON.stringify([relative, before.mode, before.isFile() ? before.size : null]));
      if (before.isDirectory()) await walk(child, relative + '/');
      else if (before.isFile()) {
        bytes += before.size;
        if (bytes > MAX_REPOSITORY_CHECKOUT_BYTES)
          throw new Error('Repository source exceeds supported bounds');
        const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const opened = await file.stat();
          if (
            opened.dev !== before.dev ||
            opened.ino !== before.ino ||
            opened.size !== before.size ||
            opened.mtimeMs !== before.mtimeMs
          )
            throw new Error('Repository source changed while reading');
          let readBytes = 0;
          for await (const chunk of createReadStream(child, {
            highWaterMark: 64 * 1024,
            fd: file.fd,
            autoClose: false,
          })) {
            readBytes += chunk.length;
            if (readBytes > before.size) throw new Error('Repository source changed while reading');
            hash.update(chunk);
          }
          if (readBytes !== before.size) throw new Error('Repository source changed while reading');
        } finally {
          await file.close();
        }
        const after = await lstat(child);
        if (
          before.ino !== after.ino ||
          before.dev !== after.dev ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs
        )
          throw new Error('Repository source changed while reading');
      } else throw new Error('Repository source storage is unsupported');
    }
  }
  await walk(directory, '');
  return hash.digest('hex');
}

class PendingHostTaskDecisionOperation {
  #claimed = false;
  #closed = false;
  constructor(
    private readonly service: object,
    readonly request: Readonly<PendingHostTaskRequest>,
    readonly scope: Readonly<PendingHostTaskDecisionScope>,
    private readonly currentSync: () => void,
    private readonly currentAsync: () => Promise<void>,
    private readonly originalContext: NativeHostToolContext,
    readonly expiresAt: number,
    private readonly originalPackedRefs?: unknown,
  ) {
    Object.freeze(this);
  }
  assertFor(service: object, request: PendingHostTaskRequest) {
    if (this.service !== service || !isDeepStrictEqual(this.request, request))
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    this.assertCurrentSync();
  }
  assertCurrentSync() {
    if (this.#closed) throw new PendingHostTaskError('pending_host_task_uncertain');
    this.currentSync();
  }
  contextFor(service: object, request: PendingHostTaskRequest) {
    this.assertFor(service, request);
    return this.originalContext;
  }
  packedRefsFor(service: object, request: PendingHostTaskRequest) {
    this.assertFor(service, request);
    return retainPreparationPackedRefs(this.originalPackedRefs);
  }
  completePublication() {
    this.#closed = true;
  }
  async assertCurrent() {
    this.assertCurrentSync();
    await this.currentAsync();
    this.assertCurrentSync();
  }
  claim() {
    this.assertCurrentSync();
    if (this.#claimed) throw new PendingHostTaskError('pending_host_task_uncertain');
    this.#claimed = true;
  }
}

interface Dependencies {
  /** Host configuration only. Request JSON selects an ID, never a filesystem path. */
  localRepositories?(): Readonly<Record<string, string>>;
  /** Trusted host composition rechecks current access. A captured path/inode is
   * custody evidence only; neither request JSON nor repository files grant access. */
  assertLocalRepositoryAccess?(
    path: string,
    context: { binding: AccountBinding; signal: AbortSignal },
  ): Promise<void>;
  ordinaryPreparation?: {
    capture(
      binding: AccountBinding,
      selection: OrdinaryRepositoryRuntimeSelection,
      signal: AbortSignal,
    ): Promise<OrdinaryRepositoryPreparation>;
    assertSilent?(
      proof: OrdinaryRepositoryPreparation,
      binding: AccountBinding,
      settings: CollaborationSettings,
      signal: AbortSignal,
    ): Promise<void>;
    assert(
      proof: OrdinaryRepositoryPreparation,
      binding: AccountBinding,
      signal: AbortSignal,
      requireModelReadiness?: boolean,
      selection?: Pick<
        import('@mitzo/protocol').OrdinaryWorkspaceSettings['selection'],
        'model' | 'thinking'
      >,
      continuation?: { conversationId: string; workspaceId: string },
    ): Promise<void>;
  };
  authorize(
    binding: AccountBinding,
    connectionId: string,
    repository: string,
    signal: AbortSignal,
  ): Promise<{ revision: number; allowedBaseBranches: readonly string[] }>;
  inspect?: typeof inspectGithubRepositorySource;
  prepare?: typeof prepareGithubRepositorySource;
  verify?: (record: RepositoryWorkspace, directory: string) => Promise<void>;
}
/** Durable preparations are bound to the exact selected AI account and GitHub connection revision. */
export class RepositoryWorkspaces {
  private db: Database.Database;
  /** Fixed SQL programs on the synchronous owner-fence reads, compiled once per
   * connection. Only the compiled program is retained: every call still reads
   * the current row and runs its own validation. Cleared on close. */
  readonly #statements = new Map<string, Database.Statement>();
  #statement(source: string): Database.Statement {
    let statement = this.#statements.get(source);
    if (!statement) {
      statement = this.db.prepare(source);
      this.#statements.set(source, statement);
    }
    return statement;
  }
  /** Every row this connection writes voids request-scoped workspace-check reuse. */
  private unregisterWorkspaceMutations: () => void = () => {};
  private readonlyLedgerProjection?: { bytes: string; record: RepositoryWorkspace };
  private ordinaryWorkspaceCustody?: OrdinaryWorkspaceCustody;
  private activeOperations = 0;
  private released = false;
  private assertAvailable() {
    if (this.released) throw Error('Repository workspace owner released');
  }
  private async runOperation<T>(run: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    this.activeOperations++;
    try {
      return await run();
    } finally {
      this.activeOperations--;
    }
  }
  /** Release only idle persistence. Never cancel work or delete retained sources/tasks. */
  closeIdle(): void {
    if (this.released) return;
    if (this.activeOperations || this.pendingChats.size || this.pendingDelegated.size)
      throw Error('Repository workspace owner active');
    this.close();
    this.released = true;
  }
  private pendingChats = new Map<
    string,
    { key: string; result: Promise<RepositoryChatPreparation> }
  >();
  private pendingDelegated = new Map<
    string,
    { key: string; result: Promise<RepositoryWorkspace> }
  >();
  constructor(
    private directory: string,
    private deps: Dependencies,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (realpathSync(directory) !== directory || !info.isDirectory() || (info.mode & 0o077) !== 0)
      throw new Error('Repository preparation state requires a private canonical directory');
    const database = join(directory, 'workspaces.db');
    this.db = new Database(database);
    chmodSync(database, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS repository_workspaces (id TEXT PRIMARY KEY, record TEXT NOT NULL, conversation_id TEXT UNIQUE)',
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS ordinary_preparation_allocations (
      operation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS repository_approval_attempts (
      workspace_id TEXT NOT NULL, request_sha256 TEXT NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY(workspace_id, request_sha256));`);
    try {
      this.ordinaryWorkspaceProvider();
    } catch (error) {
      this.db.close();
      throw error;
    }
    // Only a fully initialized store joins the mutation stamp: a failed
    // construction must never leave a reader on a closed connection.
    const db = this.db;
    this.unregisterWorkspaceMutations = registerWorkspaceMutationSource(
      () => db.prepare('SELECT total_changes()').pluck().get() as number,
    );
  }
  private ordinaryWorkspaceProvider() {
    this.assertAvailable();
    return (this.ordinaryWorkspaceCustody ??= new OrdinaryWorkspaceCustody(
      this.db,
      this.deps.ordinaryPreparation,
    ));
  }
  prepareOrdinaryWorkspace(input: Parameters<OrdinaryWorkspaceCustody['prepare']>[0]) {
    return this.runOperation(() => this.ordinaryWorkspaceProvider().prepare(input));
  }
  qualifyOrdinaryWorkspace(input: Parameters<OrdinaryWorkspaceCustody['qualify']>[0]) {
    return this.runOperation(() => this.ordinaryWorkspaceProvider().qualify(input));
  }
  reserveOrdinaryWorkspace(input: Parameters<OrdinaryWorkspaceCustody['reserve']>[0]) {
    return this.runOperation(() => this.ordinaryWorkspaceProvider().reserve(input));
  }
  getOrdinaryWorkspaceForOperation(operationId: string) {
    return this.ordinaryWorkspaceProvider().forOperation(operationId);
  }
  releaseAbsentOrdinaryAllocation(operationId: string, assertAbsent: () => void): void {
    this.ordinaryWorkspaceProvider().releaseAbsent(operationId, assertAbsent);
  }
  validateRetainedOrdinaryWorkspace(conversationId: string) {
    return this.ordinaryWorkspaceProvider().validateRetained(conversationId);
  }
  revalidateOrdinaryWorkspace(input: Parameters<OrdinaryWorkspaceCustody['revalidate']>[0]) {
    return this.runOperation(() => this.ordinaryWorkspaceProvider().revalidate(input));
  }
  claimOrdinaryWorkspace(input: Parameters<OrdinaryWorkspaceCustody['claim']>[0]) {
    return this.runOperation(() => this.ordinaryWorkspaceProvider().claim(input));
  }
  getOrdinaryWorkspace(id: string) {
    return this.ordinaryWorkspaceProvider().get(id);
  }
  getOrdinaryWorkspaceForConversation(conversationId: string) {
    return this.ordinaryWorkspaceProvider().forConversation(conversationId);
  }
  validateOrdinaryWorkspace(conversationId: string, directory: string) {
    return this.ordinaryWorkspaceProvider().validate(conversationId, directory);
  }
  /** Read-only renewal of the original allocation, including a crash before its
   * EventStore receipt. The existing private allocation ledger binds every choice.
   */
  async qualifyOrdinarySessionReservation(
    input: Parameters<RepositoryWorkspaces['prepareOrdinarySession']>[0],
  ) {
    return this.runOperation(async () => {
      const signal = input.signal;
      const selected = structuredClone({ ...input, signal: undefined });
      const settings = OrdinarySilentPreparationSelectionSchema.parse(selected.settings);
      const record = this.getHostRecord(selected.id);
      const fingerprint = ordinaryPreparationFingerprint({
        allocationOperationId: selected.allocationOperationId,
        ...(selected.delegationAttemptId
          ? { delegationAttemptId: selected.delegationAttemptId }
          : {}),
        id: selected.id,
        binding: selected.binding,
        taskRoot: selected.taskRoot,
        settings,
        agentProfile: selected.agentProfile,
        sandboxWorkdir: selected.sandboxWorkdir,
      });
      const allocation = this.db
        .prepare(
          'SELECT workspace_id, fingerprint FROM ordinary_preparation_allocations WHERE operation_id=?',
        )
        .get(selected.allocationOperationId) as
        { workspace_id: string; fingerprint: string } | undefined;
      const reservation = {
        id: selected.id,
        conversationId: nativeStartupSessionId(`repository:${selected.id}`),
        binding: selected.binding,
        taskRoot: selected.taskRoot,
        runtimeBinding: settings.binding,
        commandFingerprint: fingerprint,
      };
      const local = settings.binding.execution.location === 'local';
      if (
        !allocation ||
        allocation.workspace_id !== record.id ||
        allocation.fingerprint !== fingerprint ||
        settings.repositoryWorkspaceId !== record.id ||
        !record.ordinaryPreparation ||
        !isDeepStrictEqual(record.ordinaryFirstReservation, {
          conversationId: reservation.conversationId,
          binding: selected.binding,
          commandFingerprint: fingerprint,
        }) ||
        record.handoff ||
        record.pendingHostTask ||
        record.qualifiedLocalPreparation ||
        record.taskIdentity ||
        record.sourceReleased ||
        (record.retirement && record.retirement.disposition !== 'restored') ||
        (local
          ? record.state !== 'reserved' || !record.hostReservation || record.sandbox !== false
          : record.state !== 'ready' ||
            record.conversationId ||
            record.hostReservation ||
            record.sandbox ||
            selected.sandboxWorkdir !== record.ordinaryPreparation.sandboxWorkdir)
      )
        throw Error('Original silent repository reservation unavailable');
      if (local) this.getHostReservation(reservation);
      await this.firstBinding(record, reservation, signal);
      await this.authorizeHostRecord(record, selected.binding, signal);
      await this.verifyHostSource(record, signal);
      if (local) await this.assertHostRoot(record.hostReservation!);
      await this.authorizeHostRecord(record, selected.binding, signal);
      await this.assertHostSource(record, signal);
      this.assertUnchangedHostRecord(record);
      if (local) this.getHostReservation(reservation);
    });
  }
  /** Durable application session + real workspace reservation only. Native startup,
   * queues and first-command admission remain entirely with the ordinary owners. */
  async prepareOrdinarySession(
    input: {
      allocationOperationId: string;
      /** Trusted delegation owner marker, never a client selection. */
      delegationAttemptId?: string;
      id: string;
      binding: AccountBinding;
      taskRoot: string;
      settings: CollaborationSettings;
      agentProfile: AgentLibraryVersion;
      /** Required existing OpenShell workdir, resolved by the host route owner. */
      sandboxWorkdir?: string;
      signal: AbortSignal;
    },
    events: EventStore,
  ) {
    return this.runOperation(async () => {
      const selected = structuredClone({ ...input, signal: undefined });
      reservationReference.parse(selected.allocationOperationId);
      const settings = OrdinarySilentPreparationSelectionSchema.parse(selected.settings);
      // Use the ordinary dispatch owner's exact workdir contract before claiming.
      if (settings.binding.execution.location === 'openshell')
        OrdinaryOpenShellCommandAdmissionSchema.shape.workspace.shape.cwd.parse(
          selected.sandboxWorkdir,
        );
      const profile = AgentLibraryVersionSchema.parse(selected.agentProfile);
      if (
        !isDeepStrictEqual(
          {
            profileId: profile.profileId,
            revision: profile.revision,
            ...(profile.kind ? { kind: profile.kind } : {}),
          },
          settings.selection.agent,
        ) ||
        profile.contentHash !== contextDigest(profile.definition)
      )
        throw Error('Original ordinary agent profile required');
      if (
        settings.repositoryWorkspaceId !== selected.id ||
        !selected.allocationOperationId ||
        (selected.agentProfile?.definition.contextRecipe !== undefined &&
          (settings.binding.harness.implementation !== 'codex' ||
            settings.binding.execution.location !== 'local' ||
            selected.agentProfile.definition.contextRecipe.source === 'packs'))
      )
        throw Error('Silent ordinary preparation settings unavailable');
      const record = this.get(selected.id);
      if (record.qualifiedLocalPreparation)
        throw new PendingHostTaskError('pending_host_task_access_required');
      if (
        !record.ordinaryPreparation ||
        !isDeepStrictEqual(record.ordinaryPreparation.runtimeBinding, settings.binding) ||
        selected.binding.model !== settings.selection.model
      )
        throw Error('Original ordinary preparation required');
      const conversationId = nativeStartupSessionId(`repository:${selected.id}`);
      const preparationFingerprint = ordinaryPreparationFingerprint({
        allocationOperationId: selected.allocationOperationId,
        ...(selected.delegationAttemptId
          ? { delegationAttemptId: selected.delegationAttemptId }
          : {}),
        id: selected.id,
        binding: selected.binding,
        taskRoot: selected.taskRoot,
        settings,
        agentProfile: selected.agentProfile,
        sandboxWorkdir: selected.sandboxWorkdir,
      });
      const reservation = {
        id: selected.id,
        binding: selected.binding,
        conversationId,
        taskRoot: selected.taskRoot,
        runtimeBinding: settings.binding,
        commandFingerprint: preparationFingerprint,
      };
      // Reuse the reservation owner's pure ID/account/path checks before claiming.
      this.snapshotHostInput(reservation);
      const signal = input.signal;
      signal.throwIfAborted();
      const assertSilent = async (current: RepositoryWorkspace) => {
        await this.assertOrdinaryPreparation(current, selected.binding, signal, true);
        await this.deps.ordinaryPreparation?.assertSilent?.(
          current.ordinaryPreparation!,
          selected.binding,
          settings,
          signal,
        );
        this.assertUnchangedHostRecord(current);
      };
      await assertSilent(record);
      this.db
        .transaction(() => {
          const previous = this.db
            .prepare(
              'SELECT workspace_id, fingerprint FROM ordinary_preparation_allocations WHERE operation_id=?',
            )
            .get(selected.allocationOperationId) as
            { workspace_id: string; fingerprint: string } | undefined;
          if (previous) {
            if (
              previous.workspace_id !== selected.id ||
              previous.fingerprint !== preparationFingerprint
            )
              throw Error('Ordinary allocation operation cannot be replaced');
          } else
            this.db
              .prepare('INSERT INTO ordinary_preparation_allocations VALUES (?,?,?)')
              .run(selected.allocationOperationId, selected.id, preparationFingerprint);
        })
        .immediate();
      let cwd: string;
      if (settings.binding.execution.location === 'local') {
        const descriptor = await this.reserveHostTask({ ...reservation, signal });
        cwd = descriptor.directory;
      } else {
        await this.reserveOrdinarySandboxTask({ ...reservation, signal });
        cwd = selected.sandboxWorkdir!;
      }
      const current = this.getHostRecord(selected.id);
      await this.authorizeHostRecord(current, selected.binding, signal);
      await this.verifyHostSource(current, signal);
      await assertSilent(current);
      signal.throwIfAborted();
      const receipt = events.prepareOrdinarySession(
        {
          sessionId: conversationId,
          repositoryWorkspaceId: selected.id,
          cwd,
          accountBinding: selected.binding,
          agentProfile: selected.agentProfile,
          selectedModel: settings.selection.model,
          reasoningEffort: settings.selection.thinking,
          mode: settings.selection.permission.mode,
        },
        {
          allocationOperationId: selected.allocationOperationId,
          preparationFingerprint,
          settings,
          ...(selected.delegationAttemptId
            ? { delegationAttemptId: selected.delegationAttemptId }
            : {}),
        },
      );
      return { receipt, reservation };
    });
  }
  /** Prepare a new isolated worker from its lead's pinned repository selection.
   * The allocation identity is retained before acquisition; no command is submitted.
   */
  async prepareDelegatedWorkspace(input: {
    allocationOperationId: string;
    sourceConversationId: string;
    settings: CollaborationSettings;
    binding: AccountBinding;
    signal: AbortSignal;
  }): Promise<RepositoryWorkspace> {
    input.signal.throwIfAborted();
    const operationId = input.allocationOperationId;
    const key = ordinaryPreparationFingerprint({ ...input, signal: undefined });
    const pending = this.pendingDelegated.get(operationId);
    if (pending) {
      if (pending.key !== key) throw new Error('Delegated workspace allocation identity conflict');
      return pending.result;
    }
    const result = this.prepareDelegatedWorkspaceOnce(input).finally(() => {
      if (this.pendingDelegated.get(operationId)?.result === result)
        this.pendingDelegated.delete(operationId);
    });
    this.pendingDelegated.set(operationId, { key, result });
    return result;
  }
  private async prepareDelegatedWorkspaceOnce(
    input: Parameters<RepositoryWorkspaces['prepareDelegatedWorkspace']>[0],
  ): Promise<RepositoryWorkspace> {
    const selected = structuredClone({ ...input, signal: undefined });
    const id = z.string().uuid().parse(selected.allocationOperationId);
    const settings = OrdinarySilentPreparationSelectionSchema.parse(selected.settings);
    const binding = AccountBindingSchema.parse(selected.binding);
    const signal = input.signal;
    signal.throwIfAborted();
    const source = this.get(settings.repositoryWorkspaceId);
    if (
      !source ||
      source.id !== settings.repositoryWorkspaceId ||
      source.id === id ||
      !(
        (['reserved', 'claimed'].includes(source.state) &&
          source.conversationId === selected.sourceConversationId &&
          primaryConversation(source) === selected.sourceConversationId) ||
        (source.state === 'ready' &&
          source.conversationId === undefined &&
          source.ordinaryPreparation?.runtimeBinding.execution.location === 'openshell')
      ) ||
      source.ordinaryFirstReservation?.conversationId !== selected.sourceConversationId ||
      !isDeepStrictEqual(source.ordinaryFirstReservation?.binding, source.binding) ||
      !source.ordinaryPreparation ||
      !isDeepStrictEqual(source.ordinaryPreparation.runtimeBinding, settings.binding) ||
      !isDeepStrictEqual({ ...source.binding, model: binding.model }, binding) ||
      binding.model !== settings.selection.model ||
      !isDeepStrictEqual(settings.binding.account, {
        accountId: binding.accountId,
        provider: binding.provider,
        profileRevision: binding.profileRevision,
      })
    )
      throw new Error('Delegated workspace source or selected settings changed');
    const assertSource = () => {
      signal.throwIfAborted();
      if (!isDeepStrictEqual(this.get(source.id), source))
        throw new Error('Delegated workspace source identity changed');
    };
    const authorizeSource = async () => {
      assertSource();
      await this.authorize(source, source.binding, signal);
      assertSource();
    };
    await authorizeSource();
    const delegation = {
      sourceConversationId: selected.sourceConversationId,
      sourceWorkspaceId: source.id,
      settingsFingerprint: ordinaryPreparationFingerprint(settings),
    };
    const assertIdentity = (record: RepositoryWorkspace) => {
      if (
        record.id !== id ||
        record.connectionId !== source.connectionId ||
        record.connectionRevision !== source.connectionRevision ||
        record.repository !== source.repository ||
        record.baseBranch !== source.baseBranch ||
        record.baseOid !== source.baseOid ||
        record.featureBranch !== `mitzo/repo-${id}` ||
        !isDeepStrictEqual(record.binding, binding) ||
        !isDeepStrictEqual(record.delegation, delegation) ||
        !isDeepStrictEqual(record.ordinaryPreparation?.runtimeBinding, settings.binding) ||
        !isDeepStrictEqual(record.ordinaryPreparation?.originalBinding, binding)
      )
        throw new Error('Delegated workspace allocation identity conflict');
    };
    const retained = this.db
      .prepare('SELECT record FROM repository_workspaces WHERE id=?')
      .get(id) as { record: string } | undefined;
    if (!retained) {
      const proof = OrdinaryRepositoryPreparationSchema.parse(
        await this.deps.ordinaryPreparation?.capture(
          binding,
          {
            runOn: settings.binding.execution.location as 'local' | 'openshell',
            runtime: {
              account: settings.binding.account,
              harness: settings.binding.harness.implementation,
              targetId: settings.binding.execution.targetId,
            },
          },
          signal,
        ),
      );
      assertSource();
      await authorizeSource();
      const record: RepositoryWorkspace = {
        id,
        connectionId: source.connectionId,
        connectionRevision: source.connectionRevision,
        binding,
        repository: source.repository,
        baseBranch: source.baseBranch,
        baseOid: source.baseOid,
        featureBranch: `mitzo/repo-${id}`,
        state: 'preview',
        createdAt: Date.now(),
        ordinaryPreparation: proof,
        delegation,
      };
      assertIdentity(record);
      assertSource();
      // Another process may have retained this operation during capture. Never
      // overwrite its record: the exact identity check below owns reconciliation.
      this.db
        .prepare(
          'INSERT INTO repository_workspaces(id,record,conversation_id) VALUES(?,?,NULL) ON CONFLICT(id) DO NOTHING',
        )
        .run(id, JSON.stringify(record));
    }
    let record = this.get(id);
    assertIdentity(record);
    if (!['preview', 'ready', 'reserved', 'claimed'].includes(record.state))
      throw new Error(`Delegated workspace ${record.state}; preserve its original allocation`);
    if (record.state === 'preview') {
      await this.prepare(id, binding, signal);
      assertSource();
      await authorizeSource();
      record = this.get(id);
      assertIdentity(record);
      if (!['ready', 'reserved', 'claimed'].includes(record.state))
        throw new Error('Delegated workspace preparation outcome is uncertain');
    } else {
      await this.authorize(record, binding, signal);
      assertSource();
      this.assertUnchangedHostRecord(record);
      if (record.state === 'ready') {
        await this.verifyHostSource(record, signal);
        assertSource();
        this.assertUnchangedHostRecord(record);
      }
    }
    signal.throwIfAborted();
    return record;
  }
  close() {
    this.unregisterWorkspaceMutations();
    this.#statements.clear();
    this.db.close();
    this.readonlyLedgerProjection = undefined;
  }
  private save(record: RepositoryWorkspace, expectedRecord?: string) {
    if (expectedRecord === undefined) {
      this.db
        .prepare('INSERT INTO repository_workspaces(id,record,conversation_id) VALUES(?,?,?)')
        .run(record.id, JSON.stringify(record), primaryConversation(record));
      return;
    }
    const expected = JSON.parse(expectedRecord) as RepositoryWorkspace;
    if (
      record.id !== expected.id ||
      record.conversationId !== expected.conversationId ||
      !isDeepStrictEqual(record.primaryDisposition, expected.primaryDisposition) ||
      !isDeepStrictEqual(record.transfer, expected.transfer) ||
      !isDeepStrictEqual(
        record.preparedRepositoryTransitionAdoption,
        expected.preparedRepositoryTransitionAdoption,
      )
    )
      throw Error('Repository custody metadata requires its exact transition owner');
    const changed = this.db
      .prepare(
        'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS ?',
      )
      .run(JSON.stringify(record), record.id, expectedRecord, primaryConversation(expected));
    if (changed.changes !== 1) throw Error('Repository persistence owner changed');
  }
  private assertNoOrdinaryPrimary(conversationId: string) {
    if (
      this.#statement('SELECT id FROM ordinary_workspaces WHERE conversation_id=?').get(
        conversationId,
      )
    )
      throw Error('Ambiguous local workspace primary custody');
  }
  getForConversation(conversationId: string) {
    this.assertAvailable();
    const row = this.#statement('SELECT id FROM repository_workspaces WHERE conversation_id=?').get(
      conversationId,
    ) as { id: string } | undefined;
    if (!row) return undefined;
    this.assertNoOrdinaryPrimary(conversationId);
    const record = this.getHostRecord(row.id);
    if (primaryConversation(record) !== conversationId)
      throw Error('Current repository primary changed');
    if (record.state !== 'claimed')
      throw new Error(
        'Repository workspace preparation did not complete; preserve its original claim',
      );
    return {
      ...record,
      ...(!record.localSource && !record.sourceReleased ? { seed: this.source(record) } : {}),
    };
  }
  async validateHostTask(conversationId: string, directory: string) {
    return this.runOperation(async () => {
      const record = this.getForConversation(conversationId);
      if (
        !record ||
        record.sandbox ||
        record.directory !== directory ||
        !record.taskIdentity ||
        record.taskIdentity.featureBranch !== record.featureBranch
      )
        throw new Error('Retained repository task claim is unavailable');
      const adoption = record.qualifiedLocalPreparation
        ? freezePendingHostTaskData(
            transitionAdoptionSchema.parse(record.preparedRepositoryTransitionAdoption),
          )
        : undefined;
      const assertAdopted = async () => {
        if (!adoption) throw Error('Qualified repository task requires adopted custody');
        this.assertPreparedRepositoryTransitionAdopted(adoption.facts, adoption.childCommandId);
        await this.assertHostRoot(record.hostReservation!);
        if (record.taskIdentity!.linkedGit) {
          const source = record.taskIdentity!.localSource;
          if (
            !source ||
            !isDeepStrictEqual(await this.hostRootIdentity(source.path), source.root) ||
            !isDeepStrictEqual(
              await this.hostRootIdentity(source.commonDirectory),
              source.commonRoot,
            )
          )
            throw Error('Retained linked repository source identity changed');
        }
        this.assertUnchangedHostRecord(record);
      };
      if (record.qualifiedLocalPreparation) {
        // The signed preparation already transferred task custody. Requiring
        // ambient source access here rejects that route and unnecessarily
        // reopens the original source for independent standalone checkouts.
        // Retained proof is custody only; the caller still owns live permission.
        await assertAdopted();
      } else if (record.localSource?.selection === 'existing') {
        await this.assertLocalSource(record, record.binding, new AbortController().signal);
        this.assertUnchangedHostRecord(record);
      }
      const task = await validateRepositoryTaskCheckout(directory, record.taskIdentity);
      if (record.qualifiedLocalPreparation) await assertAdopted();
      return task;
    });
  }
  status(id: string, binding: AccountBinding) {
    const record = this.get(id);
    if (!isDeepStrictEqual(record.binding, binding))
      throw new Error('Repository preparation belongs to another account');
    return publicRepositoryWorkspace(record);
  }
  private chatRecords(sourceConversationId: string): RepositoryWorkspace[] {
    return (
      this.db
        .prepare(
          "SELECT record FROM repository_workspaces WHERE json_extract(record,'$.handoff.sourceConversationId')=? ORDER BY json_extract(record,'$.createdAt') DESC, rowid DESC",
        )
        .all(sourceConversationId) as Array<{ record: string }>
    ).map((row) => JSON.parse(row.record) as RepositoryWorkspace);
  }
  chatPreparation(
    id: string | undefined,
    binding: AccountBinding,
    sourceConversationId?: string,
  ): RepositoryChatPreparation {
    this.assertAvailable();
    // An owned status read may recover a draft prepared under an earlier model.
    // Account/provider/profile identity stays fixed; launching still requires the stored full binding.
    const sameOwner = (value: RepositoryWorkspace) =>
      isDeepStrictEqual(value.binding, binding) ||
      (sourceConversationId !== undefined &&
        isDeepStrictEqual({ ...value.binding, model: binding.model }, binding));
    const record = id
      ? this.get(id)
      : sourceConversationId
        ? this.chatRecords(sourceConversationId).find(sameOwner)
        : undefined;
    if (
      !record?.handoff ||
      !sameOwner(record) ||
      (sourceConversationId !== undefined &&
        record.handoff.sourceConversationId !== sourceConversationId)
    )
      throw new Error('Repository chat preparation unavailable for this chat and account');
    return {
      ...publicRepositoryWorkspace(record),
      sourceConversationId: record.handoff.sourceConversationId,
      accountId: record.binding.accountId,
      model: record.binding.model,
      prompt: record.handoff.prompt,
      setupUrl: `/chat?repositoryPreparation=${record.id}`,
      ...(record.state === 'failed' && record.preparationFailure
        ? {
            failure: {
              code: record.preparationFailure,
              message:
                record.preparationFailure === 'repository_space'
                  ? new RepositorySpaceError().message
                  : new RepositorySourceLimitError().message,
            },
          }
        : {}),
    };
  }
  prepareChat(
    binding: AccountBinding,
    sourceConversationId: string,
    connectionId: string,
    selected: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<RepositoryChatPreparation> {
    this.assertAvailable();
    const repository = canonicalRepositorySelection(selected);
    const key = JSON.stringify([binding, connectionId, repository, prompt]);
    const pending = this.pendingChats.get(sourceConversationId);
    if (pending) {
      if (pending.key !== key)
        return Promise.reject(
          new Error(
            'A repository preparation is already running; inspect the original preparation before starting another task',
          ),
        );
      return pending.result;
    }
    this.activeOperations++;
    const result = (async () => {
      signal.throwIfAborted();
      const records = this.chatRecords(sourceConversationId).filter(
        (value) => value.state !== 'discarded',
      );
      const matches = (value: RepositoryWorkspace) =>
        isDeepStrictEqual(value.binding, binding) &&
        value.connectionId === connectionId &&
        value.repository === repository &&
        value.handoff?.prompt === prompt;
      const current = records.find((value) => value.state !== 'claimed');
      if (current && !matches(current)) {
        if (['preparing', 'reserved', 'claiming'].includes(current.state))
          throw new Error(
            'A repository preparation is running or interrupted; inspect the original preparation before starting another task',
          );
        throw new Error('Discard the previous preparation before choosing a different task');
      }
      // A current unused draft owns the handoff slot before claimed history is considered.
      const previous = current ?? records.find(matches);
      if (previous) {
        await this.authorize(previous, binding, signal);
        return this.chatPreparation(previous.id, binding, sourceConversationId);
      }
      const preview = await this.preview(binding, connectionId, repository, signal);
      const record = this.get(preview.id);
      if (record.state !== 'preview') throw new Error('Repository chat preview ownership changed');
      const originalRecord = JSON.stringify(record);
      record.handoff = { sourceConversationId, prompt };
      this.db
        .transaction(() => {
          const changed = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
            )
            .run(JSON.stringify(record), record.id, originalRecord);
          if (changed.changes !== 1) throw new Error('Repository chat preview ownership changed');
        })
        .immediate();
      try {
        await this.prepare(record.id, binding, signal);
      } catch {
        // Acquisition failures retain an addressable failed draft. Never acquire a replacement implicitly.
        // Binding and live-session checks remain the caller's fence before returning this public receipt.
      }
      return this.chatPreparation(record.id, binding, sourceConversationId);
    })().finally(() => {
      if (this.pendingChats.get(sourceConversationId)?.result === result)
        this.pendingChats.delete(sourceConversationId);
      this.activeOperations--;
    });
    this.pendingChats.set(sourceConversationId, { key, result });
    return result;
  }
  /** Inventory projection over every persisted allocation, including unused,
   * failed and uncertain rows. Missing live processes never imply settled leases. */
  lifecycleClaims(): WorkspaceLifecycleClaim[] {
    this.assertAvailable();
    const rows = this.db
      .prepare('SELECT record FROM repository_workspaces LIMIT 10001')
      .all() as Array<{ record: string }>;
    if (rows.length > 10000) throw Error('Workspace claim inventory exceeds its bounded limit');
    const claims = rows
      .map((row): WorkspaceLifecycleClaim | undefined => {
        const record = JSON.parse(row.record) as RepositoryWorkspace;
        const receipt = record.retirement?.receipt;
        const directory =
          receipt?.directory ??
          record.pendingHostTask?.directory ??
          record.directory ??
          (record.localSource ? undefined : join(this.directory, record.id));
        if (!directory) return undefined;
        const archived =
          receipt?.state === 'retired' && record.retirement?.disposition !== 'restored';
        const uncertain =
          // Rotation custody is recoverable only by that rotation's restart.
          record.transfer?.phase === 'held' ||
          ['preparing', 'claiming'].includes(record.state) ||
          ['materializing', 'uncertain'].includes(record.pendingHostTask?.state ?? '') ||
          (!!record.retirement && !['retired', 'restored'].includes(record.retirement.disposition));
        return {
          id: record.id,
          directory,
          state: archived
            ? 'retired'
            : uncertain
              ? 'uncertain'
              : record.conversationId
                ? 'resumable'
                : record.state === 'failed'
                  ? 'failed'
                  : 'unused',
          ownership: 'owned',
          activeCommands: 0,
          queuedCommands: 0,
          resumeReferences: archived
            ? []
            : record.conversationId
              ? [record.conversationId]
              : record.ordinaryFirstReservation
                ? [record.ordinaryFirstReservation.conversationId]
                : [],
          leaseState: uncertain || record.state === 'reserved' ? 'unknown' : 'settled',
        } satisfies WorkspaceLifecycleClaim;
      })
      .filter((claim): claim is WorkspaceLifecycleClaim => !!claim);
    const ordinary = this.db
      .prepare('SELECT record FROM ordinary_workspaces LIMIT 10001')
      .all() as Array<{ record: string }>;
    if (ordinary.length > 10000) throw Error('Ordinary claim inventory exceeds its bounded limit');
    for (const row of ordinary) {
      const record = JSON.parse(
        row.record,
      ) as import('./ordinary-workspace-custody.js').OrdinaryWorkspaceRecord;
      if (record.sandbox) continue;
      claims.push({
        id: record.id,
        directory: record.directory,
        ownership: 'owned',
        state: record.state === 'claiming' ? 'uncertain' : 'resumable',
        activeCommands: 0,
        queuedCommands: 0,
        resumeReferences: [record.conversationId],
        leaseState: record.state === 'claimed' ? 'settled' : 'unknown',
      });
    }
    for (const row of rows) {
      const record = JSON.parse(row.record) as RepositoryWorkspace;
      const archives = [
        record.retirement?.receipt.archive,
        record.retirement?.receipt.snapshot,
        ...(record.restorations ?? []).flatMap((restoration) => [
          restoration.retirement.archive,
          restoration.retirement.snapshot,
        ]),
      ];
      for (const archive of archives)
        if (archive && !claims.some((claim) => claim.directory === archive.directory))
          claims.push({
            id:
              record.id +
              ':archive:' +
              ('sha256' in archive ? archive.sha256 : archive.manifestSha256),
            directory: archive.directory,
            ownership: 'owned',
            state: 'resumable',
            activeCommands: 0,
            queuedCommands: 0,
            resumeReferences: [record.conversationId ?? record.id],
            leaseState: 'settled',
            protectedReason: 'preservation-archive',
          });
    }
    return claims;
  }
  /** Settled archive leftovers the retention policy may prune: interrupted
   * attempts and restore scratch of finished operations, and archives superseded
   * by a completed restoration. Never the current archive or snapshot of a
   * retired workspace, and nothing of an operation that is still in progress. */
  async archivePruneCandidates(): Promise<Array<{ directory: string; reason: string }>> {
    this.assertAvailable();
    const root = join(this.directory, 'archives');
    const rows = this.db
      .prepare('SELECT record FROM repository_workspaces LIMIT 10001')
      .all() as Array<{ record: string }>;
    if (rows.length > 10000) throw Error('Workspace claim inventory exceeds its bounded limit');
    const candidates: Array<{ directory: string; reason: string }> = [];
    const children = (directory: string) =>
      readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
    const visit = async (receipt: WorkspaceRetirementReceipt, kept: string | undefined) => {
      const operation = join(root, receipt.operationId);
      if (receipt.archive?.directory === operation) {
        // Legacy layout: the operation directory is itself the archive.
        if (!kept) candidates.push({ directory: operation, reason: 'superseded-by-restoration' });
        return;
      }
      const retained = receipt.snapshot?.directory ?? receipt.archive?.directory;
      for (const child of await children(operation)) {
        if (!child.isDirectory()) continue;
        const directory = join(operation, child.name);
        if (directory === kept) {
          for (const inner of await children(directory))
            if (inner.isDirectory() && inner.name.startsWith('restore-attempt-'))
              candidates.push({
                directory: join(directory, inner.name),
                reason: 'restore-scratch',
              });
        } else
          candidates.push({
            directory,
            reason: directory === retained ? 'superseded-by-restoration' : 'interrupted-attempt',
          });
      }
    };
    for (const row of rows) {
      const record = JSON.parse(row.record) as RepositoryWorkspace;
      const retirement = record.retirement;
      if (!retirement || !['retired', 'restored'].includes(retirement.disposition)) continue;
      const current = retirement.receipt;
      await visit(
        current,
        retirement.disposition === 'retired'
          ? (current.snapshot?.directory ?? current.archive?.directory)
          : undefined,
      );
      for (const restoration of record.restorations ?? [])
        if (restoration.retirement.operationId !== current.operationId)
          await visit(restoration.retirement, undefined);
    }
    return candidates;
  }
  async discard(
    id: string,
    binding: AccountBinding,
    authority?: RepositoryRetirementAuthorization,
  ) {
    return this.retireWorkspace(id, binding, authority, 'unused');
  }
  async retireTask(
    id: string,
    binding: AccountBinding,
    authority: RepositoryRetirementAuthorization,
  ) {
    return this.retireWorkspace(id, binding, authority, 'task');
  }
  private async retireWorkspace(
    id: string,
    binding: AccountBinding,
    authority: RepositoryRetirementAuthorization | undefined,
    kind: 'unused' | 'task',
  ) {
    return this.runOperation(async () => {
      let record = this.get(id);
      const assertAuthority = authority?.assertCurrent;
      const assertNative =
        kind === 'unused' ? authority?.assertUnusedNativePreparation : authority?.assertTaskStopped;
      const unused = () => {
        if (kind === 'task') {
          if (
            !assertAuthority ||
            !assertNative ||
            !isDeepStrictEqual(record.binding, binding) ||
            record.state !== 'claimed' ||
            record.sandbox ||
            !record.taskIdentity ||
            !record.conversationId ||
            primaryConversation(record) !== record.conversationId ||
            this.getForConversation(record.conversationId)?.id !== record.id
          )
            throw Error('Used task retirement requires its current stopped owner authority');
          if ((record.restorations?.length ?? 0) >= 32)
            throw Error('Workspace restoration history reached its retention limit');
          return;
        }
        if (
          !isDeepStrictEqual(record.binding, binding) ||
          record.conversationId ||
          primaryConversation(record) ||
          record.ordinaryFirstReservation ||
          !['preview', 'ready', 'failed', 'discarded'].includes(record.state)
        )
          throw Error('Only an unused preparation can be retired');
        if (
          record.pendingHostTask &&
          (!assertAuthority ||
            !assertNative ||
            !['reserved', 'materialized'].includes(record.pendingHostTask.state))
        )
          throw Error('Unused native preparation requires fresh settled command authority');
        if (record.qualifiedLocalPreparation && !record.pendingHostTask)
          throw Error('Qualified preparation ownership is incomplete');
      };
      const externalCurrent = async () => {
        unused();
        if (assertAuthority) {
          if (
            authority?.assertCurrent !== assertAuthority ||
            (kind === 'unused'
              ? authority.assertUnusedNativePreparation
              : authority.assertTaskStopped) !== assertNative
          )
            throw Error('Original retirement authorization changed');
          await assertAuthority.call(authority, structuredClone(record));
        }
        if (record.pendingHostTask || kind === 'task') {
          const checked: unknown = assertNative!.call(authority, structuredClone(record));
          if (checked !== undefined)
            throw Error('Synchronous settled native command authority required');
        }
        unused();
      };
      await externalCurrent();
      if (
        kind === 'unused' &&
        record.state === 'ready' &&
        record.ordinaryPreparation &&
        !record.retirement
      )
        await this.assertOrdinaryPreparation(record, binding, AbortSignal.timeout(30000), true);
      await externalCurrent();
      if (!isDeepStrictEqual(this.get(id), record))
        throw Error('Preparation changed before retirement');
      // Local selection before task materialization owns metadata, never the
      // canonical source. A preview may likewise have allocated no filesystem.
      const task = kind === 'task' ? record.taskIdentity : record.pendingHostTask?.taskIdentity;
      const path =
        kind === 'task'
          ? record.directory
          : (record.retirement?.receipt.directory ??
            record.pendingHostTask?.directory ??
            (!record.localSource ? join(this.directory, id) : undefined));
      if (!path || (!record.pendingHostTask && !record.retirement && !existsSync(path))) {
        const original = JSON.stringify(record);
        await externalCurrent();
        this.save({ ...record, state: 'discarded' }, original);
        return;
      }
      if (record.pendingHostTask && (!task || task.linkedGit))
        throw Error('Only an exactly owned independent task can be retired');
      if (task && task.directory !== path) throw Error('Retirement task identity changed');
      if (
        record.retirement &&
        record.retirement.receipt.state !== 'retired' &&
        record.retirement.expiresAt > Date.now()
      )
        throw Error('Workspace retirement lease is still active');
      const previous =
        record.retirement?.disposition === 'restored' ? undefined : record.retirement?.receipt;
      const info = previous
        ? previous.rootIdentity
        : (task?.root ?? (await lstat(path).then((value) => ({ dev: value.dev, ino: value.ino }))));
      if (
        kind === 'unused' &&
        !record.localSource &&
        !record.retirement &&
        record.sourceDigest &&
        (await repositorySourceDigest(join(this.directory, id, 'mgmt'))) !== record.sourceDigest
      )
        throw Error('Unused source custody changed before retirement');
      await externalCurrent();
      const leaseId = randomUUID();
      const initial: WorkspaceRetirementReceipt =
        previous ??
        WorkspaceRetirementReceiptSchema.parse({
          version: 1,
          operationId: randomUUID(),
          workspaceId: id,
          directory: path,
          rootIdentity: info,
          state: 'archiving',
        });
      const original = JSON.stringify(record);
      record = {
        ...record,
        retirement: {
          version: 1,
          leaseId,
          expiresAt: Date.now() + 300000,
          receipt: initial,
          kind,
          disposition: 'retiring',
        },
      };
      this.save(record, original);
      const assertCurrent = async () => {
        await externalCurrent();
        if (
          !isDeepStrictEqual(this.get(id), record) ||
          record.retirement?.leaseId !== leaseId ||
          record.retirement.expiresAt <= Date.now()
        )
          throw Error('Workspace retirement lease changed');
      };
      const archiveRoot = join(this.directory, 'archives');
      await assertCurrent();
      await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
      await assertCurrent();
      const recordReceipt = async (receipt: WorkspaceRetirementReceipt) => {
        await assertCurrent();
        const original = JSON.stringify(record);
        const checked = WorkspaceRetirementReceiptSchema.parse(receipt);
        record = {
          ...record,
          ...(checked.state === 'retired' && kind === 'unused'
            ? { state: 'discarded' as const }
            : {}),
          retirement: {
            version: 1,
            leaseId,
            expiresAt: Date.now() + 300000,
            receipt: checked,
            kind,
            disposition: checked.state === 'retired' ? 'retired' : 'retiring',
          },
        };
        this.save(record, original);
      };
      // Used tasks (independent or linked) keep only a Git bundle/patch snapshot
      // and are deleted. A retirement begun as a byte archive finishes that way.
      if (kind === 'task' && !previous?.archive) {
        await retireOwnedGitWorkspace(
          Object.freeze<GitWorkspaceRetirementOwner>({
            operationId: initial.operationId,
            workspaceId: id,
            directory: path,
            rootIdentity: initial.rootIdentity,
            archiveRoot,
            previousReceipt: previous,
            assertCurrent,
            record: recordReceipt,
            reason: authority?.reason ?? 'task-retirement',
          }),
        );
        return;
      }
      await retireOwnedWorkspace(
        Object.freeze<WorkspaceRetirementOwner>({
          operationId: initial.operationId,
          workspaceId: id,
          directory: path,
          rootIdentity: initial.rootIdentity,
          archiveRoot,
          previousReceipt: previous,
          assertCurrent,
          record: recordReceipt,
          remove: async (expected, archive) => {
            await assertCurrent();
            await removePreservedWorkspace(path, expected, archive);
            await assertCurrent();
          },
        }),
      );
    });
  }
  /** Explicit restoration reuses the same conversation/cwd and appends current
   * physical identity. Historical creation/adoption receipts are never rewritten. */
  async restoreTask(
    id: string,
    binding: AccountBinding,
    authority: RepositoryRetirementAuthorization,
  ) {
    return this.runOperation(async () => {
      let record = this.get(id);
      const stopped = authority.assertTaskStopped,
        authorize = authority.assertCurrent;
      if (
        !stopped ||
        typeof authorize !== 'function' ||
        !isDeepStrictEqual(record.binding, binding) ||
        record.state !== 'claimed' ||
        record.sandbox ||
        !record.taskIdentity ||
        record.taskIdentity.linkedGit ||
        !record.conversationId ||
        primaryConversation(record) !== record.conversationId ||
        record.retirement?.kind !== 'task' ||
        record.retirement.receipt.state !== 'retired' ||
        !['retired', 'restoring'].includes(record.retirement.disposition)
      )
        throw Error('Restoration requires the exact archived task and stopped owner authority');
      const previousTaskIdentity = structuredClone(record.taskIdentity);
      const receipt = WorkspaceRetirementReceiptSchema.parse(record.retirement.receipt);
      if (
        (!receipt.archive && !receipt.snapshot) ||
        receipt.directory !== record.directory ||
        !isDeepStrictEqual(receipt.rootIdentity, previousTaskIdentity.root)
      )
        throw Error('Archived task receipt identity changed');
      if ((record.restorations?.length ?? 0) >= 32)
        throw Error('Workspace restoration history reached its retention limit');
      if (record.retirement.disposition === 'restoring' && record.retirement.expiresAt > Date.now())
        throw Error('Workspace restoration lease is still active');
      const externalCurrent = async () => {
        if (authority.assertCurrent !== authorize || authority.assertTaskStopped !== stopped)
          throw Error('Original restoration authority changed');
        await authorize.call(authority, structuredClone(record));
        const checked: unknown = stopped.call(authority, structuredClone(record));
        if (checked !== undefined) throw Error('Synchronous stopped task authority required');
        if (!isDeepStrictEqual(this.get(id), record))
          throw Error('Workspace restoration owner changed');
      };
      await externalCurrent();
      const reconciling = record.retirement.disposition === 'restoring';
      // Git snapshots (bundle/patch) and legacy byte archives restore the same way:
      // private scratch, journalled identity, exclusive publication.
      const verifyRestoration = () =>
        receipt.snapshot
          ? verifyGitSnapshotRestoration(receipt.snapshot, receipt.directory)
          : verifyWorkspaceArchiveRestoration(receipt.archive!, receipt.directory);
      // Restore from the retained prepared source when it is still present, so
      // restoration stays local unless the bundle's base is newer than it.
      const localSource = this.source(record);
      const restoreInto = (attempt: Parameters<typeof restoreOwnedGitSnapshot>[2]) =>
        receipt.snapshot
          ? restoreOwnedGitSnapshot(
              receipt.snapshot,
              receipt.directory,
              attempt,
              existsSync(join(localSource, '.git')) ? { source: localSource } : {},
            )
          : restoreWorkspaceArchive(receipt.archive!, receipt.directory, attempt);
      if (!reconciling && existsSync(receipt.directory))
        throw Error('An existing directory requires its original restoration journal');
      if ((record.retirement.restorationAttempts?.length ?? 0) >= 100)
        throw Error('Restoration attempt retention limit reached; reconcile retained attempts');
      const leaseId = randomUUID();
      const original = JSON.stringify(record);
      record = {
        ...record,
        retirement: {
          ...record.retirement,
          restorationAttempts: [...(record.retirement.restorationAttempts ?? []), leaseId],
          leaseId,
          expiresAt: Date.now() + 300000,
          disposition: 'restoring',
        },
      };
      this.save(record, original);
      const current = async () => {
        await externalCurrent();
        if (record.retirement?.leaseId !== leaseId || record.retirement.expiresAt <= Date.now())
          throw Error('Workspace restoration lease changed');
      };
      await current();
      if (record.hostReservation) await this.assertHostRoot(record.hostReservation);
      await current();
      let publicationRoot: { dev: number; ino: number } | undefined;
      if (existsSync(receipt.directory)) {
        // Reconcile only exact bytes left by this journalled restoration. No
        // overwrite, reset or adoption of a changed/foreign existing directory.
        const existing = await lstat(receipt.directory);
        await current();
        const publication = record.retirement!.restorationPublications?.find(
          (publication) =>
            record.retirement!.restorationAttempts?.includes(publication.attemptId) &&
            publication.rootIdentity.dev === existing.dev &&
            publication.rootIdentity.ino === existing.ino,
        );
        if (!publication)
          throw Error('Existing restoration requires its journalled publication identity');
        publicationRoot = publication.rootIdentity;
        await verifyRestoration();
      } else
        await restoreInto({
          id: leaseId,
          assertCurrent: current,
          recordPrepared: async (rootIdentity) => {
            await current();
            publicationRoot = { ...rootIdentity };
            const prior = JSON.stringify(record);
            record = {
              ...record,
              retirement: {
                ...record.retirement!,
                restorationPublications: [
                  ...(record.retirement!.restorationPublications ?? []),
                  { attemptId: leaseId, rootIdentity },
                ],
              },
            };
            this.save(record, prior);
            await current();
          },
        });
      await current();
      const restored = await snapshotRepositoryTaskCheckout(
        receipt.directory,
        previousTaskIdentity.featureBranch,
      );
      await current();
      if (!publicationRoot || !isDeepStrictEqual(restored.root, publicationRoot))
        throw Error('Journalled restoration publication identity changed');
      await verifyRestoration();
      await current();
      const taskIdentity = {
        ...restored,
        ...(previousTaskIdentity.localSource
          ? { localSource: structuredClone(previousTaskIdentity.localSource) }
          : {}),
      };
      const revision = (record.workspaceRevision ?? 0) + 1;
      const restoration: RepositoryWorkspaceRestoration = {
        version: 1,
        revision,
        retirement: receipt,
        previousTaskIdentity,
        taskIdentity,
      };
      const prior = JSON.stringify(record);
      const next: RepositoryWorkspace = {
        ...record,
        taskIdentity,
        workspaceRevision: revision,
        restorations: [...(record.restorations ?? []), restoration],
        retirement: { ...record.retirement!, disposition: 'restored', expiresAt: 0 },
      };
      restoredRepositoryTaskIdentity(next, next.restorations![0].previousTaskIdentity);
      await current();
      const finalRoot = lstatSync(receipt.directory);
      if (
        !finalRoot.isDirectory() ||
        finalRoot.isSymbolicLink() ||
        realpathSync(receipt.directory) !== receipt.directory ||
        finalRoot.dev !== publicationRoot.dev ||
        finalRoot.ino !== publicationRoot.ino
      )
        throw Error('Journalled restoration publication identity changed');
      this.save(next, prior);
      return next;
    });
  }
  get(id: string): RepositoryWorkspace {
    this.assertAvailable();
    return this.getHostRecord(id);
  }
  /** A claimed, used task that retireTask can retire; undefined for any other
   * allocation (ordinary workspaces, previews, sandboxes or unknown IDs). */
  retirableTask(id: string): RepositoryWorkspace | undefined {
    this.assertAvailable();
    const exists = this.db.prepare('SELECT 1 FROM repository_workspaces WHERE id=?').get(id);
    if (!exists) return undefined;
    const record = this.getHostRecord(id);
    const retiring = !!record.retirement && record.retirement.disposition !== 'restored';
    return record.state === 'claimed' &&
      record.transfer?.phase !== 'held' &&
      !record.sandbox &&
      !!record.taskIdentity &&
      !!record.conversationId &&
      !retiring
      ? record
      : undefined;
  }
  /** The workspace a worker rotation's launch identity holds (or held), if any. */
  rotationCustody(holder: string): RepositoryWorkspace | undefined {
    this.assertAvailable();
    const rows = this.db
      .prepare(
        "SELECT id FROM repository_workspaces WHERE json_extract(record,'$.transfer.holder')=? LIMIT 2",
      )
      .all(holder) as Array<{ id: string }>;
    if (rows.length > 1) throw Error('Rotation workspace custody is ambiguous');
    return rows[0] ? this.getHostRecord(rows[0].id) : undefined;
  }
  /** Every workspace a refused rotation successor still holds pending its return. */
  rotationReturnsPending(): Array<{
    workspaceId: string;
    rotationId: string;
    holder: string;
    since: number;
    escalatedAt: number | null;
  }> {
    this.assertAvailable();
    const rows = this.db
      .prepare(
        "SELECT id FROM repository_workspaces WHERE json_extract(record,'$.transfer.returnPending') IS NOT NULL LIMIT 1001",
      )
      .all() as Array<{ id: string }>;
    if (rows.length > 1000) throw Error('Pending rotation returns exceed their bounded limit');
    return rows.flatMap(({ id }) => {
      const transfer = this.getHostRecord(id).transfer;
      return transfer?.returnPending
        ? [
            {
              workspaceId: id,
              rotationId: transfer.rotationId,
              holder: transfer.holder,
              since: transfer.returnPending.at,
              escalatedAt: transfer.returnPending.escalatedAt ?? null,
            },
          ]
        : [];
    });
  }
  /**
   * Record that a pending return was escalated to the operator (once). The
   * escalation clock is `returnPending.at`, so a restart computes the same
   * deadline. Returns whether this call recorded it; a repeat writes nothing.
   */
  markRotationReturnEscalated(input: { workspaceId: string; holder: string; at: number }): boolean {
    this.assertAvailable();
    const id = input.workspaceId;
    return this.db
      .transaction(() => {
        const raw = this.db
          .prepare('SELECT record, conversation_id FROM repository_workspaces WHERE id=?')
          .get(id) as { record: string; conversation_id: string | null } | undefined;
        if (!raw) throw new WorkspaceTransferError('no_workspace', 'The workspace is unknown');
        const record = this.getHostRecord(id);
        const transfer = record.transfer;
        if (!transfer?.returnPending || transfer.holder !== input.holder)
          throw new WorkspaceTransferError(
            'workspace_locked',
            'No pending return of this rotation',
          );
        if (transfer.returnPending.escalatedAt !== undefined) return false;
        const next: RepositoryWorkspace = {
          ...record,
          transfer: workspaceTransferSchema.parse({
            ...transfer,
            returnPending: { ...transfer.returnPending, escalatedAt: input.at },
          }),
        };
        const changed = this.db
          .prepare(
            'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS ?',
          )
          .run(JSON.stringify(next), id, raw.record, raw.conversation_id);
        if (changed.changes !== 1)
          throw new WorkspaceTransferError('another_owner', 'Workspace custody changed');
        return true;
      })
      .immediate();
  }
  /** Refuse a former owner of a transferred workspace (`workspace_transferred`). */
  assertNotTransferred(conversationId: string, workspaceId: string): void {
    this.assertAvailable();
    if (!this.db.prepare('SELECT 1 FROM repository_workspaces WHERE id=?').get(workspaceId)) return;
    const refusal = transferRefusal(this.getHostRecord(workspaceId), conversationId);
    if (refusal) throw refusal;
  }
  /**
   * Every refusal of a rotation release that does not need the owner stopped:
   * the caller runs it before stopping the predecessor, so a fallback leaves
   * the predecessor as it was. Read-only; the release runs it again.
   */
  async preflightRotationRelease(input: {
    workspaceId: string;
    fromConversationId: string;
    holder: string;
  }): Promise<void> {
    await this.runOperation(() => this.rotationReleaseCheck(input));
  }
  /** The release's refusals in order; the record when this holder already holds it. */
  private async rotationReleaseCheck(input: {
    workspaceId: string;
    fromConversationId: string;
    holder: string;
  }): Promise<RepositoryWorkspace> {
    const { workspaceId: id, fromConversationId: from } = input;
    if (!this.db.prepare('SELECT 1 FROM repository_workspaces WHERE id=?').get(id))
      throw new WorkspaceTransferError('no_workspace', 'The predecessor has no repository task');
    const record = this.getHostRecord(id);
    const transfer = record.transfer;
    if (transfer?.holder === input.holder && transfer.phase !== 'returned') return record;
    if (
      transfer?.phase === 'held' ||
      record.state !== 'claimed' ||
      (record.retirement && record.retirement.disposition !== 'restored') ||
      record.pendingHostTask ||
      record.pendingHostTaskDecision
    )
      throw new WorkspaceTransferError(
        'workspace_locked',
        'The workspace is held by another rotation, or is being retired, restored or prepared',
      );
    if (record.conversationId !== from || primaryConversation(record) !== from)
      throw new WorkspaceTransferError(
        'another_owner',
        'The predecessor does not own this workspace',
      );
    if (
      record.sandbox ||
      !record.hostReservation ||
      !record.directory ||
      !record.taskIdentity ||
      !record.ordinaryPreparation ||
      record.qualifiedLocalPreparation ||
      record.preparedRepositoryTransitionAdoption
    )
      throw new WorkspaceTransferError(
        'workspace_unsupported',
        'Only a Local Mac ordinary repository task can be transferred',
      );
    if ((transfer?.formerConversationIds.length ?? 0) >= WORKSPACE_TRANSFER_HISTORY_LIMIT)
      throw new WorkspaceTransferError(
        'transfer_limit',
        'This workspace reached its transfer history limit',
      );
    try {
      await this.assertHostRoot(record.hostReservation);
      await validateRepositoryTaskCheckout(record.directory, record.taskIdentity);
    } catch (error) {
      throw new WorkspaceTransferError(
        'workspace_damaged',
        'The workspace is missing or is not its recorded git work tree',
        { cause: error },
      );
    }
    return record;
  }
  /**
   * Step 1 of a worker rotation's workspace transfer: the stopped predecessor
   * releases its claimed task to the rotation (`holder`). One guarded swap
   * clears the UNIQUE live pointer and records `transfer`; the stopped-owner
   * proof runs inside that transaction. Idempotent for the same holder, so a
   * restart resumes instead of releasing twice. Every refusal is a named
   * `WorkspaceTransferError` and writes nothing.
   */
  async releaseForRotation(input: {
    workspaceId: string;
    fromConversationId: string;
    holder: string;
    rotationId: string;
    /** Synchronous stopped-owner proof: no live runtime, no unsettled command. */
    assertStopped(record: Readonly<RepositoryWorkspace>): void;
    now: number;
  }): Promise<RepositoryWorkspace> {
    return this.runOperation(async () => {
      const { workspaceId: id, fromConversationId: from } = input;
      const record = await this.rotationReleaseCheck(input);
      const transfer = record.transfer;
      if (transfer?.holder === input.holder && transfer.phase !== 'returned') return record;
      const former = transfer?.formerConversationIds ?? [];
      const next: RepositoryWorkspace = {
        ...record,
        primaryDisposition: {
          version: 1,
          revision: (record.primaryDisposition?.revision ?? 0) + 1,
          currentConversationId: null,
        },
        transfer: workspaceTransferSchema.parse({
          version: 1,
          phase: 'held',
          holder: input.holder,
          rotationId: input.rotationId,
          fromConversationId: from,
          toConversationId: null,
          at: input.now,
          formerConversationIds: former,
        }),
      };
      return this.db
        .transaction(() => {
          const raw = this.db
            .prepare('SELECT record, conversation_id FROM repository_workspaces WHERE id=?')
            .get(id) as { record: string; conversation_id: string | null } | undefined;
          if (
            !raw ||
            raw.conversation_id !== from ||
            !isDeepStrictEqual(JSON.parse(raw.record), record)
          )
            throw new WorkspaceTransferError(
              'another_owner',
              'The workspace changed while it was being released',
            );
          try {
            input.assertStopped(record);
          } catch (error) {
            throw new WorkspaceTransferError(
              'owner_running',
              'The predecessor is still running or holds an unsettled command',
              { cause: error },
            );
          }
          const changed = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=?, conversation_id=NULL WHERE id=? AND record=? AND conversation_id=?',
            )
            .run(JSON.stringify(next), id, raw.record, from);
          if (changed.changes !== 1)
            throw new WorkspaceTransferError('another_owner', 'Workspace custody changed');
          return next;
        })
        .immediate();
    });
  }
  /**
   * Step 3: the rotation's successor adopts the workspace it holds, in one
   * guarded swap, before the successor's first command. The successor becomes
   * the live owner with its own prepared first reservation; what it replaced
   * is kept so an unused successor can give it back. Idempotent for the same
   * successor and first command; any other successor is refused.
   */
  adoptForRotation(input: {
    workspaceId: string;
    holder: string;
    toConversationId: string;
    binding: AccountBinding;
    runtimeBinding: SessionRuntimeBindingV2;
    commandFingerprint: string;
  }): RepositoryWorkspace {
    this.assertAvailable();
    const { workspaceId: id, toConversationId: to } = input;
    return this.db
      .transaction(() => {
        const raw = this.db
          .prepare('SELECT record, conversation_id FROM repository_workspaces WHERE id=?')
          .get(id) as { record: string; conversation_id: string | null } | undefined;
        if (!raw) throw new WorkspaceTransferError('no_workspace', 'The workspace is unknown');
        const record = this.getHostRecord(id);
        const transfer = record.transfer;
        if (!transfer || transfer.holder !== input.holder)
          throw new WorkspaceTransferError(
            'workspace_locked',
            'This rotation does not hold the workspace',
          );
        if (transfer.phase === 'adopted') {
          if (
            transfer.toConversationId === to &&
            raw.conversation_id === to &&
            record.ordinaryFirstReservation?.commandFingerprint === input.commandFingerprint
          )
            return record;
          throw new WorkspaceTransferError(
            'another_owner',
            'Another successor already adopted this workspace',
          );
        }
        if (
          transfer.phase !== 'held' ||
          raw.conversation_id !== null ||
          primaryConversation(record) !== null ||
          record.state !== 'claimed' ||
          (record.retirement && record.retirement.disposition !== 'restored') ||
          !record.ordinaryPreparation
        )
          throw new WorkspaceTransferError(
            'workspace_locked',
            'The rotation no longer holds this workspace',
          );
        if (to === transfer.fromConversationId)
          throw new WorkspaceTransferError('another_owner', 'The successor is the predecessor');
        // Same account; only the model selection may differ, as for delegation.
        if (!isDeepStrictEqual({ ...record.binding, model: input.binding.model }, input.binding))
          throw new WorkspaceTransferError(
            'workspace_unsupported',
            'The successor runs on another account than the workspace',
          );
        if (!isDeepStrictEqual(record.ordinaryPreparation.runtimeBinding, input.runtimeBinding))
          throw new WorkspaceTransferError(
            'runtime_not_supported',
            'The successor runtime is not the workspace runtime',
          );
        const firstReservation = {
          conversationId: to,
          binding: structuredClone(input.binding),
          commandFingerprint: input.commandFingerprint,
        };
        const next: RepositoryWorkspace = {
          ...record,
          binding: structuredClone(input.binding),
          conversationId: to,
          ordinaryFirstReservation: firstReservation,
          primaryDisposition: {
            version: 1,
            revision: (record.primaryDisposition?.revision ?? 0) + 1,
            currentConversationId: to,
          },
          transfer: workspaceTransferSchema.parse({
            ...transfer,
            phase: 'adopted',
            toConversationId: to,
            prior: {
              binding: record.binding,
              ...(record.ordinaryFirstReservation
                ? { firstReservation: record.ordinaryFirstReservation }
                : {}),
            },
            formerConversationIds: [
              ...new Set([...transfer.formerConversationIds, transfer.fromConversationId]),
            ],
          }),
        };
        const changed = this.db
          .prepare(
            `UPDATE repository_workspaces SET record=?, conversation_id=? WHERE id=? AND record=? AND conversation_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM repository_workspaces WHERE conversation_id=?)
        AND NOT EXISTS(SELECT 1 FROM ordinary_workspaces WHERE conversation_id=?)`,
          )
          .run(JSON.stringify(next), to, id, raw.record, to, to);
        if (changed.changes !== 1)
          throw new WorkspaceTransferError(
            'another_owner',
            'The successor already owns another workspace',
          );
        return next;
      })
      .immediate();
  }
  /**
   * Step 4 (failure): give the workspace back to the predecessor when the
   * rotation is deferred or superseded before its commit. From `held` it is a
   * plain swap; from `adopted` only after `assertChildUnused` proves the
   * successor ran nothing, restoring what it replaced. Idempotent.
   */
  returnFromRotation(input: {
    workspaceId: string;
    holder: string;
    assertChildUnused(childConversationId: string): void;
    now?: number;
  }): RepositoryWorkspace {
    this.assertAvailable();
    const id = input.workspaceId;
    const returnedAt = input.now ?? Date.now();
    return this.db
      .transaction(() => {
        const raw = this.db
          .prepare('SELECT record, conversation_id FROM repository_workspaces WHERE id=?')
          .get(id) as { record: string; conversation_id: string | null } | undefined;
        if (!raw) throw new WorkspaceTransferError('no_workspace', 'The workspace is unknown');
        const record = this.getHostRecord(id);
        const transfer = record.transfer;
        if (!transfer || transfer.holder !== input.holder)
          throw new WorkspaceTransferError(
            'another_owner',
            'This rotation does not hold the workspace',
          );
        if (transfer.phase === 'returned') return record;
        const from = transfer.fromConversationId;
        const disposition = {
          version: 1 as const,
          revision: (record.primaryDisposition?.revision ?? 0) + 1,
          currentConversationId: from,
        };
        let next: RepositoryWorkspace;
        if (transfer.phase === 'held') {
          if (raw.conversation_id !== null || record.conversationId !== from)
            throw new WorkspaceTransferError('workspace_locked', 'Workspace custody changed');
          next = {
            ...record,
            primaryDisposition: disposition,
            transfer: workspaceTransferSchema.parse({ ...transfer, phase: 'returned', returnedAt }),
          };
        } else {
          const child = transfer.toConversationId;
          if (!child || raw.conversation_id !== child || !transfer.prior)
            throw new WorkspaceTransferError('workspace_locked', 'Workspace custody changed');
          try {
            input.assertChildUnused(child);
          } catch (error) {
            throw new WorkspaceTransferError(
              'owner_running',
              'The successor already ran; the workspace stays with it',
              { cause: error },
            );
          }
          const rest: RepositoryWorkspace = { ...record };
          delete rest.ordinaryFirstReservation;
          const { prior, ...kept } = transfer;
          delete kept.returnPending;
          next = {
            ...rest,
            binding: prior.binding,
            conversationId: from,
            ...(prior.firstReservation ? { ordinaryFirstReservation: prior.firstReservation } : {}),
            primaryDisposition: disposition,
            transfer: workspaceTransferSchema.parse({
              ...kept,
              phase: 'returned',
              returnedAt,
              formerConversationIds: [
                ...new Set([
                  ...transfer.formerConversationIds.filter((chat) => chat !== from),
                  child,
                ]),
              ],
            }),
          };
        }
        const changed = this.db
          .prepare(
            `UPDATE repository_workspaces SET record=?, conversation_id=? WHERE id=? AND record=? AND conversation_id IS ?
        AND NOT EXISTS(SELECT 1 FROM repository_workspaces WHERE conversation_id=?)
        AND NOT EXISTS(SELECT 1 FROM ordinary_workspaces WHERE conversation_id=?)`,
          )
          .run(JSON.stringify(next), from, id, raw.record, raw.conversation_id, from, from);
        if (changed.changes !== 1)
          throw new WorkspaceTransferError(
            'another_owner',
            'The predecessor already owns another workspace',
          );
        return next;
      })
      .immediate();
  }
  /**
   * Step 4 when the refused successor cannot be proven stopped: custody stays
   * with it, recorded as `returnPending` with the reason, and the successor's
   * admission is refused meanwhile so it writes nothing. The give-back is
   * retried until the proof holds. Idempotent (the first reason is kept).
   */
  markRotationReturnPending(input: {
    workspaceId: string;
    holder: string;
    reason: string;
    now: number;
  }): RepositoryWorkspace {
    this.assertAvailable();
    const id = input.workspaceId;
    return this.db
      .transaction(() => {
        const raw = this.db
          .prepare('SELECT record, conversation_id FROM repository_workspaces WHERE id=?')
          .get(id) as { record: string; conversation_id: string | null } | undefined;
        if (!raw) throw new WorkspaceTransferError('no_workspace', 'The workspace is unknown');
        const record = this.getHostRecord(id);
        const transfer = record.transfer;
        if (
          !transfer ||
          transfer.holder !== input.holder ||
          transfer.phase !== 'adopted' ||
          raw.conversation_id !== transfer.toConversationId
        )
          throw new WorkspaceTransferError(
            'workspace_locked',
            'Only an adopted successor of this rotation can hold a pending return',
          );
        if (transfer.returnPending) return record;
        const next: RepositoryWorkspace = {
          ...record,
          transfer: workspaceTransferSchema.parse({
            ...transfer,
            returnPending: { reason: input.reason.slice(0, 240), at: input.now },
          }),
        };
        const changed = this.db
          .prepare(
            'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id=?',
          )
          .run(JSON.stringify(next), id, raw.record, raw.conversation_id);
        if (changed.changes !== 1)
          throw new WorkspaceTransferError('another_owner', 'Workspace custody changed');
        return next;
      })
      .immediate();
  }
  /**
   * A worker rotation's successor session on the workspace its rotation holds
   * (docs/features/worker-rotation.md, "Workspace transfer", step 3): the
   * same durable application session and prepared receipt as
   * `prepareOrdinarySession`, but adopting the claimed task instead of
   * reserving a new one. Idempotent for the same allocation; no command runs.
   */
  async prepareRotationAdoptedSession(
    input: {
      allocationOperationId: string;
      holder: string;
      id: string;
      sessionId: string;
      binding: AccountBinding;
      settings: CollaborationSettings;
      agentProfile: AgentLibraryVersion;
      signal: AbortSignal;
    },
    events: EventStore,
  ) {
    return this.runOperation(async () => {
      const selected = structuredClone({ ...input, signal: undefined });
      reservationReference.parse(selected.allocationOperationId);
      reservationReference.parse(selected.sessionId);
      const settings = OrdinarySilentPreparationSelectionSchema.parse(selected.settings);
      const profile = AgentLibraryVersionSchema.parse(selected.agentProfile);
      if (
        settings.repositoryWorkspaceId !== selected.id ||
        settings.binding.execution.location !== 'local' ||
        settings.binding.harness.implementation !== 'claude-sdk' ||
        selected.binding.model !== settings.selection.model ||
        profile.definition.contextRecipe !== undefined ||
        profile.contentHash !== contextDigest(profile.definition) ||
        !isDeepStrictEqual(
          {
            profileId: profile.profileId,
            revision: profile.revision,
            ...(profile.kind ? { kind: profile.kind } : {}),
          },
          settings.selection.agent,
        )
      )
        throw new WorkspaceTransferError(
          'runtime_not_supported',
          'Only a Local Mac Claude successor can adopt a repository task',
        );
      const signal = input.signal;
      const current = this.get(selected.id);
      const taskRoot = current.hostReservation?.taskRoot;
      if (!taskRoot || !current.directory)
        throw new WorkspaceTransferError('workspace_damaged', 'The workspace has no task root');
      const preparationFingerprint = ordinaryPreparationFingerprint({
        allocationOperationId: selected.allocationOperationId,
        adoptedFrom: selected.holder,
        id: selected.id,
        binding: selected.binding,
        taskRoot,
        settings,
        agentProfile: selected.agentProfile,
      });
      // The event store's own holder (the database enforces it at the insert):
      // refuse here, before custody moves, so a stale adoption falls back.
      if (current.transfer?.holder === selected.holder)
        try {
          events.assertSessionAdoptableFrom(
            selected.id,
            current.transfer.fromConversationId,
            selected.sessionId,
          );
        } catch (error) {
          throw new WorkspaceTransferError(
            'another_owner',
            'Another session holds this workspace in the event store',
            { cause: error },
          );
        }
      const adopted = this.adoptForRotation({
        workspaceId: selected.id,
        holder: selected.holder,
        toConversationId: selected.sessionId,
        binding: selected.binding,
        runtimeBinding: settings.binding,
        commandFingerprint: preparationFingerprint,
      });
      // The adopted tree must still be the recorded checkout under current authority.
      await this.authorizeHostRecord(adopted, selected.binding, signal);
      await this.assertHostRoot(adopted.hostReservation!);
      await validateRepositoryTaskCheckout(adopted.directory!, adopted.taskIdentity!);
      this.assertUnchangedHostRecord(adopted);
      signal.throwIfAborted();
      const receipt = events.prepareOrdinarySession(
        {
          sessionId: selected.sessionId,
          repositoryWorkspaceId: selected.id,
          cwd: adopted.directory!,
          accountBinding: selected.binding,
          agentProfile: selected.agentProfile,
          selectedModel: settings.selection.model,
          reasoningEffort: settings.selection.thinking,
          mode: settings.selection.permission.mode,
        },
        {
          allocationOperationId: selected.allocationOperationId,
          preparationFingerprint,
          settings,
        },
        {
          rotationAdoption: {
            holder: selected.holder,
            predecessorSessionId: adopted.transfer!.fromConversationId,
          },
        },
      );
      return {
        receipt,
        reservation: {
          id: selected.id,
          binding: selected.binding,
          conversationId: selected.sessionId,
          taskRoot,
          runtimeBinding: settings.binding,
          commandFingerprint: preparationFingerprint,
        },
      };
    });
  }
  /** The successor's prepared first command in a workspace it adopted from a rotation. */
  isRotationAdoptedFirst(input: Omit<HostRepositoryReservationInput, 'signal'>): boolean {
    const record = this.getHostRecord(input.id);
    return (
      record.transfer?.phase === 'adopted' &&
      record.transfer.toConversationId === input.conversationId &&
      primaryConversation(record) === input.conversationId &&
      !!input.commandFingerprint &&
      record.ordinaryFirstReservation?.conversationId === input.conversationId &&
      record.ordinaryFirstReservation.commandFingerprint === input.commandFingerprint
    );
  }
  /** Private live completed-turn composition; no native registration/admission. */
  async capturePreparedRepositoryTransition(
    input: PreparedRepositoryTransitionCaptureInput,
    owners: PreparedRepositoryTransitionCaptureOwners,
  ) {
    return capturePreparedRepositoryTransition(this, input, owners);
  }
  /** Bounded read-only metadata selector. No path/latest/model ID inference. */
  findPreparedRepositoryTransitionCandidate(input: PreparedRepositoryTransitionCaptureInput) {
    this.assertAvailable();
    let selected: PreparedRepositoryTransitionCaptureInput;
    try {
      selected = freezePendingHostTaskData(
        z
          .strictObject({
            binding: AccountBindingSchema,
            conversationId: reservationReference,
            sourceTarget: CodexNativeTurnTargetSchema,
            oldWorkspace: transitionFactsSchema.shape.oldWorkspace,
          })
          .parse(structuredClone(input)),
      );
    } catch {
      throw new PendingHostTaskError('pending_host_task_invalid_input');
    }
    return this.db
      .transaction(() => {
        const rows = this.db
          .prepare(
            `SELECT id,record,conversation_id FROM repository_workspaces
             WHERE json_extract(record,'$.pendingHostTask.request.conversationId')=?
               AND json_extract(record,'$.pendingHostTask.request.nativeTarget.commandId')=?
               AND json_extract(record,'$.pendingHostTask.request.nativeTarget.attempt')=?
               AND json_extract(record,'$.pendingHostTask.request.nativeTarget.threadId')=?
               AND json_extract(record,'$.pendingHostTask.request.nativeTarget.turnId')=?
               AND json_extract(record,'$.pendingHostTask.request.nativeTarget.generation')=?
               AND json_extract(record,'$.binding.accountId')=?
               AND json_extract(record,'$.binding.accountLabel')=?
               AND json_extract(record,'$.binding.provider')=?
               AND json_extract(record,'$.binding.model')=?
               AND json_extract(record,'$.binding.profileRevision')=?
               AND json_extract(record,'$.pendingHostTaskDecision.scope.oldWorkspace.kind')=?
               AND json_extract(record,'$.pendingHostTaskDecision.scope.oldWorkspace.id')=?
               AND json_extract(record,'$.pendingHostTaskDecision.scope.oldWorkspace.directory')=?
             LIMIT 2`,
          )
          .all(
            selected.conversationId,
            selected.sourceTarget.commandId,
            selected.sourceTarget.attempt,
            selected.sourceTarget.threadId,
            selected.sourceTarget.turnId,
            selected.sourceTarget.generation,
            selected.binding.accountId,
            selected.binding.accountLabel,
            selected.binding.provider,
            selected.binding.model,
            selected.binding.profileRevision,
            selected.oldWorkspace.kind,
            selected.oldWorkspace.id,
            selected.oldWorkspace.directory,
          ) as Array<{ id: string; record: string; conversation_id: string | null }>;
        if (rows.length === 0) return undefined;
        if (rows.length !== 1) throw new PendingHostTaskError('pending_host_task_uncertain');
        try {
          const raw = rows[0];
          assertPreparedRepositoryMaterializedRecordBound(raw.record);
          const retained = JSON.parse(raw.record) as RepositoryWorkspace;
          const request = this.snapshotPendingInput(
            retained.pendingHostTask?.request as PendingHostTaskRequest,
          );
          // This read transaction retains the same SQL snapshot while the
          // existing pending-record validator checks all original row facts.
          const record = this.pendingRecord(request);
          const receipt = PendingHostTaskReceiptSchema.parse(record.pendingHostTask);
          const decision = PendingHostTaskDecisionSchema.parse(record.pendingHostTaskDecision);
          const payload = pendingHostTaskDecisionPayload(request, decision.scope);
          if (
            raw.id !== request.id ||
            raw.conversation_id !== null ||
            record.preparedRepositoryTransitionAdoption !== undefined ||
            receipt.state !== 'materialized' ||
            !receipt.taskIdentity ||
            request.conversationId !== selected.conversationId ||
            !isDeepStrictEqual(request.nativeTarget, selected.sourceTarget) ||
            !isDeepStrictEqual(request.binding, selected.binding) ||
            decision.state !== 'consumed' ||
            !isDeepStrictEqual(decision.request, request) ||
            !isDeepStrictEqual(decision.scope.oldWorkspace, selected.oldWorkspace) ||
            decision.scopeSha256 !== pendingHostTaskDecisionHash(decision.scope) ||
            decision.scope.sourceDigest !== record.sourceDigest ||
            !isDeepStrictEqual(decision.scope.sourceIdentity, record.localSource) ||
            decision.evidence.sessionId !== selected.conversationId ||
            decision.evidence.toolUseID !== request.prepareCallId ||
            !isDeepStrictEqual(decision.evidence.input, payload) ||
            decision.evidence.inputSha256 !== pendingHostTaskDecisionHash(payload)
          )
            throw new PendingHostTaskError('pending_host_task_ownership_changed');
          return freezePendingHostTaskData({ request, record, rawRecord: raw.record });
        } catch {
          throw new PendingHostTaskError('pending_host_task_ownership_changed');
        }
      })
      .deferred();
  }
  private source(record: RepositoryWorkspace) {
    if (record.localSource) return record.localSource.path;
    return join(this.directory, record.id, 'mgmt');
  }
  async recordSandboxMaterialization(
    id: string,
    binding: AccountBinding,
    conversationId: string,
    value: RepositoryMaterializationReceipt,
    signal: AbortSignal,
    migration?: RuntimeMigration | null,
  ) {
    return this.runOperation(async () => {
      const record = this.get(id);
      const original = JSON.stringify(record);
      const receipt = RepositoryMaterializationReceiptSchema.parse(value);
      if (
        !record.sandbox ||
        record.state !== 'claimed' ||
        record.conversationId !== conversationId ||
        receipt.workspaceId !== record.id ||
        receipt.repository !== record.repository ||
        receipt.baseBranch !== record.baseBranch ||
        receipt.baseOid !== record.baseOid ||
        (!record.sandboxMaterialization && receipt.head !== record.baseOid) ||
        receipt.featureBranch !== record.featureBranch
      )
        throw Error('Repository materialization does not match its original claim');
      await this.authorize(record, binding, signal);
      if (
        record.sandboxMaterialization &&
        !isDeepStrictEqual(record.sandboxMaterialization, receipt) &&
        !repositoryMaterializationMigrationMatches(
          record.sandboxMaterialization,
          receipt,
          migration,
          conversationId,
          binding.accountId,
        )
      )
        throw Error('Repository materialization changed');
      record.sandboxMaterialization = receipt;
      this.save(record, original);
    });
  }
  async startupMaterialization(
    id: string,
    binding: AccountBinding,
    conversationId: string,
    signal: AbortSignal,
  ) {
    return this.runOperation(async () => {
      const source = await this.startupSeed(id, binding, conversationId, signal);
      const record = this.get(id);
      const prepared = await prepareRepositoryMaterialization({
        source,
        workspaceId: id,
        repository: record.repository,
        baseBranch: record.baseBranch,
        baseOid: record.baseOid,
        featureBranch: record.featureBranch,
        signal,
      });
      try {
        // Export is asynchronous source I/O. Requalify the original source and owner.
        if ((await this.startupSeed(id, binding, conversationId, signal)) !== source)
          throw Error('Repository source changed during export');
        return prepared;
      } catch (error) {
        await prepared.cleanup();
        throw error;
      }
    });
  }
  async releaseSource(id: string, binding: AccountBinding, conversationId: string) {
    return this.runOperation(async () => {
      const record = this.get(id);
      if (record.qualifiedLocalPreparation)
        throw new PendingHostTaskError('pending_host_task_access_required');
      if (
        record.state !== 'claimed' ||
        record.conversationId !== conversationId ||
        !isDeepStrictEqual(record.binding, binding)
      )
        throw new Error('Repository source release requires its settled conversation claim');
      if (this.getForConversation(conversationId)?.id !== id)
        throw Error('Source release requires its current primary owner');
      if (record.sourceReleased) return;
      if (record.sandbox && !record.sandboxMaterialization)
        throw Error('Repository source requires a verified target before release');
      const expectedRecord = JSON.stringify(record);
      await rm(join(this.directory, id), { recursive: true, force: true });
      record.sourceReleased = true;
      this.save(record, expectedRecord);
    });
  }
  async startupSeed(
    id: string,
    binding: AccountBinding,
    conversationId: string,
    signal: AbortSignal,
  ) {
    return this.runOperation(async () => {
      const record = this.get(id);
      if (
        record.state !== 'claimed' ||
        record.sourceReleased ||
        !record.sandbox ||
        record.conversationId !== conversationId
      )
        throw new Error('Repository sandbox seed claim is unavailable');
      await this.authorize(record, binding, signal);
      if ((await repositorySourceDigest(this.source(record))) !== record.sourceDigest)
        throw new Error('Prepared repository source changed before sandbox upload');
      await this.authorize(record, binding, signal);
      return this.source(record);
    });
  }
  private async authorize(
    record: RepositoryWorkspace,
    binding: AccountBinding,
    signal: AbortSignal,
    access: 'workspace' | 'terminal-metadata' = 'workspace',
  ) {
    // A correlated preview retry reads the retained terminal selection. It must
    // renew account/runtime authorization without reopening the archived source.
    // This exception never authorizes an unfinished retirement or task access.
    const terminalMetadata =
      access === 'terminal-metadata' &&
      record.state === 'discarded' &&
      record.retirement?.kind === 'unused' &&
      record.retirement.disposition === 'retired' &&
      record.retirement.receipt.state === 'retired';
    if (record.retirement && record.retirement.disposition !== 'restored' && !terminalMetadata)
      throw Error('Repository preparation is retiring');
    if (record.qualifiedLocalPreparation)
      throw new PendingHostTaskError('pending_host_task_access_required');
    if (!isDeepStrictEqual(record.binding, binding))
      throw new Error('Repository preparation belongs to another account selection');
    if (record.ordinaryPreparation) await this.assertOrdinaryPreparation(record, binding, signal);
    if (record.localSource) {
      await this.assertLocalSource(record, binding, signal);
      return;
    }
    const current = await this.deps.authorize(
      binding,
      record.connectionId,
      record.repository,
      signal,
    );
    if (current.revision !== record.connectionRevision)
      throw new Error('GitHub connection changed; preview the repository again');
    if (!current.allowedBaseBranches.includes(record.baseBranch))
      throw new Error('Base branch is not allowed by the selected GitHub connection');
    signal.throwIfAborted();
  }
  private async assertLocalSource(
    record: RepositoryWorkspace,
    binding: AccountBinding,
    signal: AbortSignal,
  ) {
    if (record.qualifiedLocalPreparation)
      throw new PendingHostTaskError('pending_host_task_access_required');
    const source = record.localSource!;
    signal.throwIfAborted();
    if (source.selection === 'existing') {
      const metadata = await this.assertExistingLocalRepositoryAccess(source.path, binding, signal);
      if (metadata.commonDirectory !== source.commonDirectory)
        throw Error('Original local repository storage changed');
    }
    assertLocalRepository(
      source,
      source.selection === 'existing'
        ? source.path
        : this.deps.localRepositories?.()[source.repositoryId],
      record.baseOid,
    );
    signal.throwIfAborted();
  }
  private async assertExistingLocalRepositoryAccess(
    path: string,
    binding: AccountBinding,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (!this.deps.assertLocalRepositoryAccess)
      throw Error('Existing local repository access authority unavailable');
    await this.deps.assertLocalRepositoryAccess(path, {
      binding: structuredClone(binding),
      signal,
    });
    const metadata = await inspectLocalRepositoryGitMetadata({
      path,
      signal,
      assertReadable: (readPath) =>
        this.deps.assertLocalRepositoryAccess!(readPath, {
          binding: structuredClone(binding),
          signal,
        }),
    });
    signal.throwIfAborted();
    if (metadata.path !== path) throw Error('Original local repository root required');
    return metadata;
  }
  private async assertOrdinaryPreparation(
    record: RepositoryWorkspace,
    binding: AccountBinding,
    signal: AbortSignal,
    requireModelReadiness = false,
  ) {
    if (record.qualifiedLocalPreparation)
      throw new PendingHostTaskError('pending_host_task_access_required');
    const proof = OrdinaryRepositoryPreparationSchema.parse(record.ordinaryPreparation);
    if (
      ['ready', 'reserved', 'claiming', 'claimed'].includes(record.state) &&
      !proof.sourceIdentity
    )
      throw new Error('Prepared source custody unavailable');
    if (
      !this.deps.ordinaryPreparation ||
      !isDeepStrictEqual(
        { ...proof.originalBinding, accountLabel: binding.accountLabel, model: binding.model },
        binding,
      )
    )
      throw new Error('Ordinary preparation account changed');
    await this.deps.ordinaryPreparation.assert(
      proof,
      binding,
      signal,
      requireModelReadiness,
      undefined,
      record.state === 'claimed' && record.conversationId
        ? { conversationId: record.conversationId, workspaceId: record.id }
        : undefined,
    );
    // Durable terminal records are metadata only. Discard/failure cleanup can
    // remove their source; this does not assert that cleanup completed or grant
    // another preparation. Current account/runtime checks above still apply.
    if (
      proof.sourceIdentity &&
      !record.sourceReleased &&
      !['claimed', 'discarded', 'failed'].includes(record.state)
    ) {
      const info = await lstat(this.source(record));
      if (info.dev !== proof.sourceIdentity.dev || info.ino !== proof.sourceIdentity.ino)
        throw new Error('Prepared source physical identity changed');
    }
    signal.throwIfAborted();
  }
  async qualifiedStatus(id: string, binding: AccountBinding) {
    return this.runOperation(async () => {
      const record = this.get(id);
      if (record.qualifiedLocalPreparation)
        throw new PendingHostTaskError('pending_host_task_access_required');
      if (!isDeepStrictEqual(record.binding, binding)) {
        if (
          record.state !== 'ready' ||
          record.ordinaryFirstReservation ||
          !record.ordinaryPreparation?.sourceIdentity
        )
          throw new Error('Prepared first command is frozen');
        await this.assertOrdinaryPreparation(record, binding, AbortSignal.timeout(30000), true);
      } else if (record.ordinaryPreparation)
        await this.assertOrdinaryPreparation(record, binding, AbortSignal.timeout(30000));
      if (record.state === 'ready' && record.ordinaryPreparation)
        await this.verifyHostSource(record, AbortSignal.timeout(30000));
      this.assertUnchangedHostRecord(record);
      return publicRepositoryWorkspace(record);
    });
  }
  /** Read a ready host's skills without reserving or materializing a task.
   * Worktree sources expose only skill files from their pinned commit. */
  async readPreparedHostSource<T>(
    id: string,
    binding: AccountBinding,
    read: (directory: string) => T | Promise<T>,
  ): Promise<T> {
    return this.runOperation(async () => {
      const record = this.get(id);
      if (
        record.state !== 'ready' ||
        record.sandbox ||
        record.ordinaryPreparation?.runtimeBinding.execution.location === 'openshell'
      )
        throw Error('Host workspace commands unavailable');
      const signal = AbortSignal.timeout(30000);
      await this.authorizeHostRecord(record, binding, signal);
      await this.verifyHostSource(record, signal);
      const result = await this.readHostSkillSource(record, read, signal);
      await this.authorizeHostRecord(record, binding, signal);
      await this.assertHostSource(record, signal);
      return result;
    });
  }
  /** Read a reserved task's qualified skill source before its destination is materialized. */
  async readReservedHostSource<T>(
    input: Omit<HostRepositoryReservationInput, 'signal'>,
    read: (directory: string) => T,
    signal: AbortSignal,
  ): Promise<T> {
    return this.runOperation(async () => {
      const expected = this.snapshotHostInput(input);
      const descriptor = this.getHostReservation(expected);
      const record = this.getHostRecord(expected.id);
      if (descriptor.state !== 'reserved') throw Error('Reserved host source unavailable');
      await this.authorizeHostRecord(record, expected.binding, signal);
      await this.verifyHostSource(record, signal);
      await this.assertHostRoot(descriptor.hostReservation);
      const result = await this.readHostSkillSource(record, read, signal);
      await this.authorizeHostRecord(record, expected.binding, signal);
      await this.assertHostSource(record, signal);
      this.getHostReservation(expected);
      return result;
    });
  }
  private readHostSkillSource<T>(
    record: RepositoryWorkspace,
    read: (directory: string) => T | Promise<T>,
    signal: AbortSignal,
  ): T | Promise<T> {
    return record.localSource && record.localSource.selection !== 'existing'
      ? withPinnedRepositorySkills(record.localSource, record.baseOid, signal, read)
      : read(this.source(record));
  }
  private async firstBinding(
    record: RepositoryWorkspace,
    expected: ReturnType<RepositoryWorkspaces['snapshotHostInput']>,
    signal: AbortSignal,
  ) {
    if (!record.ordinaryPreparation) {
      if (!isDeepStrictEqual(record.binding, expected.binding))
        throw new Error('Repository preparation belongs to another account selection');
      return;
    }
    const proof = OrdinaryRepositoryPreparationSchema.parse(record.ordinaryPreparation);
    if (
      !proof.sourceIdentity ||
      !expected.commandFingerprint ||
      !/^[a-f0-9]{64}$/.test(expected.commandFingerprint) ||
      !expected.runtimeBinding ||
      !isDeepStrictEqual(expected.runtimeBinding, proof.runtimeBinding)
    )
      throw new Error('Prepared runtime target changed');
    await this.assertOrdinaryPreparation(record, expected.binding, signal, true);
    this.assertUnchangedHostRecord(record);
  }
  /** Select an existing Mac checkout. No remote authorization, download or copy. */
  async selectLocalRepository(
    binding: AccountBinding,
    repositoryId: string,
    selection: OrdinaryRepositoryRuntimeSelection,
    signal: AbortSignal,
    requestId: string = randomUUID(),
    startPoint?: string,
  ) {
    return this.selectLocalRepositorySource(
      binding,
      repositoryId,
      selection,
      signal,
      requestId,
      startPoint,
    );
  }
  /** Server-only path intent after bounded discovery. This does not authorize
   * native execution or switch a running conversation's workspace. */
  async selectExistingLocalRepository(
    binding: AccountBinding,
    path: string,
    selection: OrdinaryRepositoryRuntimeSelection,
    signal: AbortSignal,
    requestId: string = randomUUID(),
    startPoint?: string,
  ) {
    path = canonicalPath.parse(path);
    const configured = Object.entries(this.deps.localRepositories?.() ?? {}).find(
      ([id, value]) => value === path && /^[A-Za-z0-9._-]+$/.test(id),
    );
    const repositoryId =
      configured?.[0] ?? `existing-${createHash('sha256').update(path).digest('hex')}`;
    return this.selectLocalRepositorySource(
      binding,
      repositoryId,
      selection,
      signal,
      requestId,
      startPoint ?? 'HEAD',
      path,
    );
  }
  /** Private read projection for a genuine current native callback. This never
   * renews creation approval, changes an original receipt, or grants file access. */
  findLocalRepositoryPreparation(input: {
    id: string;
    conversationId: string;
    workspace: { id: string; directory: string };
    path: string;
    base: import('./local-repository-base.js').RepositoryBaseIntent;
    binding: AccountBinding;
    newCheckout?: true;
  }): RepositoryWorkspace | undefined {
    this.assertAvailable();
    const current = !input.newCheckout ? this.getForConversation(input.conversationId) : undefined;
    const identity = (record: RepositoryWorkspace) =>
      record.qualifiedLocalPreparation?.allocationFacts.sourceIntent
        ? repositorySourceIdentity(record.qualifiedLocalPreparation.allocationFacts.sourceIntent)
        : record.localSource?.path;
    // A continuation names the adopted task, while its immutable preparation
    // names the original source and base. Never derive operation identity from
    // mutable HEAD, or start a second acquisition merely to rediscover custody.
    const continuing =
      current?.id === input.workspace.id &&
      current.qualifiedLocalPreparation &&
      (identity(current) === input.path || current.directory === input.path);
    const record = continuing
      ? current
      : (() => {
          const row = this.db
            .prepare('SELECT id FROM repository_workspaces WHERE id=?')
            .get(input.id) as { id: string } | undefined;
          return row ? this.getHostRecord(row.id) : undefined;
        })();
    if (!record) return;
    const selectedBase = record.qualifiedLocalPreparation?.allocationFacts.baseIntent ?? {
      kind: 'ref',
      ref: 'HEAD',
    };
    const activeHead =
      continuing &&
      record.directory === input.path &&
      input.base.kind === 'ref' &&
      input.base.ref === 'HEAD';
    if (
      !record.qualifiedLocalPreparation ||
      (!continuing &&
        (identity(record) !== input.path || !isDeepStrictEqual(selectedBase, input.base)))
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    const request = record.qualifiedLocalPreparation.request;
    const account = (binding: AccountBinding) => ({
      accountId: binding.accountId,
      provider: binding.provider,
      profileRevision: binding.profileRevision,
    });
    if (
      request.conversationId !== input.conversationId ||
      !isDeepStrictEqual(account(record.binding), account(input.binding)) ||
      (record.id === input.workspace.id
        ? record.directory !== input.workspace.directory
        : record.qualifiedLocalPreparation.oldWorkspace.id !== input.workspace.id ||
          record.qualifiedLocalPreparation.oldWorkspace.directory !== input.workspace.directory)
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    if (record.state === 'claimed' && record.id === input.workspace.id) {
      const adoption = record.preparedRepositoryTransitionAdoption;
      if (!adoption) throw new PendingHostTaskError('pending_host_task_ownership_changed');
      this.assertPreparedRepositoryTransitionAdopted(
        freezePendingHostTaskData(structuredClone(adoption.facts)),
        adoption.childCommandId,
      );
    }
    if (continuing && !activeHead && !isDeepStrictEqual(selectedBase, input.base))
      throw new PendingHostTaskError('pending_host_task_base_conflict');
    return record;
  }
  /** Private original-owner persistence. All source reads belong to the exact
   * retained qualified capability; generic legacy source/status/materializers
   * cannot use this row. No files, branches, current pointers or grants change. */
  async selectQualifiedExistingLocalRepository(
    input: {
      request: Readonly<PendingHostTaskRequest>;
      oldWorkspace: PreparedRepositoryTransitionFacts['oldWorkspace'];
      source: NativeQualifiedLocalRepositoryPreparationSource;
      assertCurrentSync(): void;
    },
    signal: AbortSignal,
  ) {
    return this.runOperation(async () => {
      const request = this.snapshotPendingInput(input.request);
      const oldWorkspace = freezePendingHostTaskData(
        transitionFactsSchema.shape.oldWorkspace.parse(structuredClone(input.oldWorkspace)),
      );
      const source = input.source;
      const descriptors = source && Object.getOwnPropertyDescriptors(source);
      const originalCurrent = Object.getOwnPropertyDescriptor(input, 'assertCurrentSync');
      const methods = ['assertCurrentSync', 'assertCurrent', 'revalidateAllocationFacts'] as const;
      if (
        !descriptors ||
        !originalCurrent ||
        !('value' in originalCurrent) ||
        typeof originalCurrent.value !== 'function' ||
        methods.some(
          (name) =>
            !descriptors[name] ||
            !('value' in descriptors[name]) ||
            typeof descriptors[name].value !== 'function',
        )
      )
        throw new PendingHostTaskError('pending_host_task_access_required');
      const fields = [
        'source',
        'baseBranch',
        'baseOid',
        'anchorsSha256',
        'referenceCoverage',
        'allocationFacts',
        'allocationFactsSha256',
      ] as const;
      if (fields.some((name) => !descriptors[name] || !('value' in descriptors[name])))
        throw new PendingHostTaskError('pending_host_task_access_required');
      const sourceCurrent = descriptors.assertCurrentSync.value!;
      const sourceRevalidate = descriptors.assertCurrent.value!;
      const strict = (callback: (...args: never[]) => unknown, receiver: object) => {
        const result: unknown = Reflect.apply(callback, receiver, []);
        if (result !== undefined) {
          void Promise.resolve(result).catch(() => {});
          throw new PendingHostTaskError('pending_host_task_authority_required');
        }
      };
      const current = () => {
        signal.throwIfAborted();
        strict(originalCurrent.value, input);
        strict(sourceCurrent, source);
        strict(originalCurrent.value, input);
        for (const name of [...fields, ...methods]) {
          const actual = Object.getOwnPropertyDescriptor(source, name);
          if (!actual || !('value' in actual) || actual.value !== descriptors[name].value)
            throw new PendingHostTaskError('pending_host_task_ownership_changed');
        }
      };
      current();
      // Validate immutable plain data before cloning/stringifying. Original
      // producer bounds remain unchanged; no getter is allowed to supply facts.
      let count = 0;
      const inspect = (value: unknown, depth = 0): void => {
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
        if (typeof value === 'number' && Number.isFinite(value)) return;
        if (typeof value !== 'object')
          throw new PendingHostTaskError('pending_host_task_access_required');
        if (
          ++count > 4096 ||
          depth > 32 ||
          !Object.isFrozen(value) ||
          (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
        )
          throw new PendingHostTaskError('pending_host_task_access_required');
        for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
          if (!('value' in descriptor))
            throw new PendingHostTaskError('pending_host_task_access_required');
          inspect(descriptor.value, depth + 1);
        }
      };
      const supplied = descriptors.allocationFacts.value as LocalRepositoryAllocationFacts;
      inspect(supplied);
      const serialized = JSON.stringify(supplied);
      if (!serialized || Buffer.byteLength(serialized) > 32768)
        throw new PendingHostTaskError('pending_host_task_access_required');
      const facts: LocalRepositoryAllocationFacts = freezePendingHostTaskData(
        JSON.parse(serialized),
      );
      const digest = pendingHostTaskDecisionHash(facts);
      const labels = localRepositoryPreparationSourceFacts(facts);
      if (
        facts.version !== 1 ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(facts.baseOid) ||
        facts.workspaceId !== request.id ||
        facts.taskRoot.rootPath !== request.taskRoot ||
        facts.featureBranch !== `mitzo/repo-${request.id}` ||
        facts.source.qualification !== 'preparation' ||
        facts.source.referenceCoverage !== 'preparation-head-and-namespace-v1' ||
        facts.source.sourceAnchor.rootPath !== labels.source.path ||
        facts.source.commonAnchor.rootPath !== labels.source.commonDirectory ||
        descriptors.referenceCoverage.value !== 'preparation-head-and-namespace-v1' ||
        descriptors.allocationFactsSha256.value !== digest ||
        !isDeepStrictEqual(descriptors.source.value, labels.source) ||
        descriptors.baseBranch.value !== labels.baseBranch ||
        descriptors.baseOid.value !== labels.baseOid ||
        descriptors.anchorsSha256.value !== labels.anchorsSha256 ||
        !isGitBranchName(labels.baseBranch)
      )
        throw new PendingHostTaskError('pending_host_task_ownership_changed');
      const qualifiedLocalPreparation = freezePendingHostTaskData({
        version: 1 as const,
        request,
        oldWorkspace,
        allocationFacts: facts,
        allocationFactsSha256: digest,
      });
      const revalidate = async () => {
        current();
        if ((await Reflect.apply(sourceRevalidate, source, [])) !== undefined)
          throw new PendingHostTaskError('pending_host_task_authority_required');
        current();
      };
      const repositoryId = `existing-${createHash('sha256').update(labels.source.path).digest('hex')}`;
      const localSource: LocalRepositorySource = {
        selection: 'existing',
        repositoryId,
        path: labels.source.path,
        root: labels.source.root,
        commonDirectory: labels.source.commonDirectory,
        commonRoot: labels.source.commonRoot,
      };
      const fingerprint = pendingHostTaskDecisionHash([
        'qualified-local-preparation-v1',
        qualifiedLocalPreparation,
      ]);
      const retained = this.db
        .prepare('SELECT id FROM repository_workspaces WHERE id=?')
        .get(request.id);
      let replacing: RepositoryWorkspace | undefined;
      if (retained) {
        await revalidate();
        const record = this.get(request.id);
        if (
          canRenewRepositoryApproval(record) &&
          isDeepStrictEqual(record.binding, request.binding) &&
          isDeepStrictEqual(record.qualifiedLocalPreparation?.oldWorkspace, oldWorkspace) &&
          record.qualifiedLocalPreparation?.request.conversationId === request.conversationId &&
          record.qualifiedLocalPreparation?.request.taskRoot === request.taskRoot &&
          // Clone/new sources live in independently qualified scratch on each
          // attempt. The stable intent below owns their identity; an existing
          // checkout must still match its original physical source.
          (isDeepStrictEqual(record.localSource, localSource) ||
            (facts.layout === 'standalone' &&
              record.qualifiedLocalPreparation?.allocationFacts.layout === 'standalone' &&
              (facts.sourceIntent?.kind === 'clone' || facts.sourceIntent?.kind === 'new'))) &&
          isDeepStrictEqual(
            record.qualifiedLocalPreparation?.allocationFacts.baseIntent,
            facts.baseIntent,
          ) &&
          isDeepStrictEqual(
            record.qualifiedLocalPreparation?.allocationFacts.sourceIntent,
            facts.sourceIntent,
          )
        ) {
          replacing = record;
        } else {
          if (
            record.state !== 'ready' ||
            record.hostReservation ||
            record.pendingHostTask ||
            record.pendingHostTaskDecision ||
            record.conversationId !== undefined ||
            record.directory !== undefined ||
            record.sandbox !== undefined ||
            record.taskIdentity ||
            record.ordinaryFirstReservation ||
            record.sourceReleased ||
            record.preparedRepositoryTransitionAdoption ||
            record.previewIntentFingerprint !== fingerprint ||
            !isDeepStrictEqual(record.qualifiedLocalPreparation, qualifiedLocalPreparation) ||
            !isDeepStrictEqual(record.localSource, localSource) ||
            !isDeepStrictEqual(record.binding, request.binding) ||
            !isDeepStrictEqual(record.ordinaryPreparation?.originalBinding, request.binding) ||
            !isDeepStrictEqual(
              record.ordinaryPreparation?.runtimeBinding,
              request.runtimeBinding,
            ) ||
            record.sourceDigest !== digest ||
            record.featureBranch !== facts.featureBranch ||
            record.baseOid !== labels.baseOid ||
            record.baseBranch !== labels.baseBranch
          )
            throw new PendingHostTaskError('pending_host_task_uncertain');
          current();
          return publicRepositoryWorkspace(record);
        }
      }
      const assertCapacity = () => {
        if (facts.layout !== 'standalone') return;
        const live = this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM repository_workspaces
          WHERE json_extract(record,'$.qualifiedLocalPreparation.allocationFacts.layout')='standalone'
            AND json_extract(record,'$.binding.accountId')=?
            AND json_extract(record,'$.state')!='discarded'
            AND NOT (json_extract(record,'$.state')='claimed'
              AND COALESCE(json_type(record,'$.preparedRepositoryTransitionAdoption'),'')='object')
            AND NOT (COALESCE(json_extract(record,'$.retirement.receipt.state'),'')='retired'
              AND COALESCE(json_extract(record,'$.retirement.disposition'),'')!='restored')`,
          )
          .get(request.binding.accountId) as { count: number };
        if (live.count >= 8)
          throw new CodexToolFailure('resource_exhausted', {
            stage: 'repository_preparation',
            reason: 'preparation_capacity',
            effectStatus: 'not_started',
          });
      };
      if (!replacing) assertCapacity();
      if (facts.layout === 'standalone') {
        const capacity = await statfs(request.taskRoot);
        current();
        if (capacity.bavail * capacity.bsize < 2 * 1024 ** 3 + 256 * 1024 ** 2)
          throw new CodexToolFailure('resource_exhausted', {
            stage: 'repository_preparation',
            reason: 'storage_full',
            effectStatus: 'not_started',
          });
      }
      const selection: OrdinaryRepositoryRuntimeSelection = {
        runOn: 'local',
        runtime: {
          account: request.runtimeBinding.account,
          harness: 'codex',
          targetId: request.runtimeBinding.execution.targetId,
        },
      };
      const proof = OrdinaryRepositoryPreparationSchema.parse(
        await this.deps.ordinaryPreparation?.capture(request.binding, selection, signal),
      );
      current();
      if (
        !isDeepStrictEqual(proof.originalBinding, request.binding) ||
        !isDeepStrictEqual(proof.runtimeBinding, request.runtimeBinding)
      )
        throw new PendingHostTaskError('pending_host_task_ownership_changed');
      await revalidate();
      const record: RepositoryWorkspace = {
        id: request.id,
        connectionId: 'local',
        connectionRevision: 0,
        repository: `local/${repositoryId}`,
        binding: request.binding,
        baseBranch: labels.baseBranch,
        baseOid: labels.baseOid,
        featureBranch: facts.featureBranch,
        state: 'ready',
        createdAt: Date.now(),
        previewIntentFingerprint: fingerprint,
        localSource,
        sourceDigest: digest,
        ordinaryPreparation: { ...proof, sourceIdentity: localSource.root },
        qualifiedLocalPreparation,
      };
      current();
      // Retained adopted tasks own their own lifetime. Bound unfinished
      // preparations, and reserve the slot atomically across service processes.
      this.db
        .transaction(() => {
          current();
          if (replacing) {
            if (!canRenewRepositoryApproval(replacing))
              throw new PendingHostTaskError('pending_host_task_ownership_changed');
            this.assertUnchangedHostRecord(replacing);
            this.db
              .prepare(
                'INSERT INTO repository_approval_attempts(workspace_id,request_sha256,record) VALUES(?,?,?)',
              )
              .run(
                request.id,
                pendingHostTaskDecisionHash(replacing.qualifiedLocalPreparation!.request),
                JSON.stringify(replacing),
              );
            const renewed = this.db
              .prepare(
                'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
              )
              .run(JSON.stringify(record), request.id, JSON.stringify(replacing));
            if (renewed.changes !== 1)
              throw new PendingHostTaskError('pending_host_task_ownership_changed');
            return;
          }
          if (!this.db.prepare('SELECT id FROM repository_workspaces WHERE id=?').get(request.id))
            assertCapacity();
          this.db
            .prepare(
              'INSERT INTO repository_workspaces(id,record,conversation_id) VALUES(?,?,NULL) ON CONFLICT(id) DO NOTHING',
            )
            .run(request.id, JSON.stringify(record));
        })
        .immediate();
      const actual = this.getHostRecord(request.id);
      if (!isDeepStrictEqual(actual, record))
        throw new PendingHostTaskError('pending_host_task_ownership_changed');
      current();
      return publicRepositoryWorkspace(actual);
    });
  }
  private async selectLocalRepositorySource(
    binding: AccountBinding,
    repositoryId: string,
    selection: OrdinaryRepositoryRuntimeSelection,
    signal: AbortSignal,
    requestId: string,
    startPoint?: string,
    existingPath?: string,
  ) {
    return this.runOperation(async () => {
      const id = z.uuid().parse(requestId);
      binding = AccountBindingSchema.parse(structuredClone(binding));
      selection = OrdinaryRepositoryRuntimeSelectionSchema.parse(structuredClone(selection));
      if (selection.runOn !== 'local') throw Error('Local repositories require the Mac host');
      const configured = this.deps.localRepositories?.();
      const path =
        existingPath ??
        (configured && Object.hasOwn(configured, repositoryId)
          ? configured[repositoryId]
          : undefined);
      if (!path || !/^[A-Za-z0-9._-]+$/.test(repositoryId))
        throw Error('Choose a configured local repository');
      const fingerprint = ordinaryPreparationFingerprint({
        binding,
        repositoryId,
        path,
        selection,
        startPoint: startPoint ?? null,
        ...(existingPath ? { sourceSelection: 'existing' } : {}),
      });
      const retained = this.db.prepare('SELECT id FROM repository_workspaces WHERE id=?').get(id);
      if (retained) {
        const record = this.get(id);
        if (record.qualifiedLocalPreparation)
          throw new PendingHostTaskError('pending_host_task_access_required');
        if (!record.localSource || record.previewIntentFingerprint !== fingerprint)
          throw Error('Original local repository selection changed');
        await this.authorize(record, binding, signal);
        this.assertUnchangedHostRecord(record);
        return publicRepositoryWorkspace(record);
      }
      signal.throwIfAborted();
      if (existingPath) await this.assertExistingLocalRepositoryAccess(path, binding, signal);
      // Source refresh and runtime qualification have independent inputs. Join
      // them before constructing the record; the fresh authorization below
      // still rechecks both authorities before anything is published.
      const preparation = new AbortController();
      const captureSignal = AbortSignal.any([signal, preparation.signal]);
      const captures = [
        captureLocalRepository(repositoryId, path, captureSignal, startPoint),
        Promise.resolve().then(async () => {
          captureSignal.throwIfAborted();
          return OrdinaryRepositoryPreparationSchema.parse(
            await this.deps.ordinaryPreparation?.capture(binding, selection, captureSignal),
          );
        }),
      ] as const;
      const [source, proof] = await Promise.all(captures).catch(async (error: unknown) => {
        preparation.abort(error);
        await Promise.allSettled(captures);
        throw error;
      });
      if (
        !isDeepStrictEqual(proof.originalBinding, binding) ||
        proof.runtimeBinding.execution.location !== 'local' ||
        !isDeepStrictEqual(proof.runtimeBinding.account, selection.runtime.account) ||
        proof.runtimeBinding.harness.implementation !== selection.runtime.harness ||
        proof.runtimeBinding.execution.targetId !== selection.runtime.targetId
      )
        throw Error('Original local repository runtime required');
      const record: RepositoryWorkspace = {
        ...source,
        ...(existingPath ? { localSource: { ...source.localSource, selection: 'existing' } } : {}),
        id,
        repository: `local/${repositoryId.toLowerCase()}`,
        connectionId: 'local',
        connectionRevision: 0,
        binding,
        featureBranch: `mitzo/repo-${id}`,
        state: 'ready',
        createdAt: Date.now(),
        previewIntentFingerprint: fingerprint,
        sourceDigest: ordinaryPreparationFingerprint(source),
        ordinaryPreparation: { ...proof, sourceIdentity: source.localSource.root },
      };
      await this.authorize(record, binding, signal);
      signal.throwIfAborted();
      this.db
        .prepare(
          'INSERT INTO repository_workspaces(id,record,conversation_id) VALUES(?,?,NULL) ON CONFLICT(id) DO NOTHING',
        )
        .run(id, JSON.stringify(record));
      const current = this.getHostRecord(id);
      if (!isDeepStrictEqual(record, current)) throw Error('Local repository selection changed');
      return publicRepositoryWorkspace(current);
    });
  }
  async preview(
    binding: AccountBinding,
    connectionId: string,
    selected: string,
    signal: AbortSignal,
    ordinaryRuntime?: OrdinaryRepositoryRuntimeSelection,
    requestId?: string,
  ) {
    return this.runOperation(async () => {
      // Persist the caller-known identity in this existing owner row. Snapshot
      // the parsed intent before any asynchronous metadata/authorization work.
      const id = requestId === undefined ? randomUUID() : z.uuid().parse(requestId);
      binding =
        requestId === undefined ? structuredClone(binding) : AccountBindingSchema.parse(binding);
      ordinaryRuntime =
        ordinaryRuntime === undefined
          ? undefined
          : OrdinaryRepositoryRuntimeSelectionSchema.parse(ordinaryRuntime);
      const repository = canonicalRepositorySelection(selected);
      const fingerprint = ordinaryPreparationFingerprint({
        binding,
        connectionId,
        repository,
        ordinaryRuntime: ordinaryRuntime ?? null,
      });
      const assertIntent = (record: RepositoryWorkspace) => {
        if (
          record.id !== id ||
          record.featureBranch !== `mitzo/repo-${id}` ||
          record.previewIntentFingerprint !== fingerprint ||
          record.connectionId !== connectionId ||
          record.repository !== repository ||
          !isDeepStrictEqual(record.binding, binding) ||
          (ordinaryRuntime === undefined
            ? record.ordinaryPreparation !== undefined
            : !record.ordinaryPreparation ||
              !isDeepStrictEqual(record.ordinaryPreparation.originalBinding, binding) ||
              !isDeepStrictEqual(
                record.ordinaryPreparation.runtimeBinding.account,
                ordinaryRuntime.runtime.account,
              ) ||
              record.ordinaryPreparation.runtimeBinding.harness.implementation !==
                ordinaryRuntime.runtime.harness ||
              record.ordinaryPreparation.runtimeBinding.execution.location !==
                ordinaryRuntime.runOn ||
              record.ordinaryPreparation.runtimeBinding.execution.targetId !==
                ordinaryRuntime.runtime.targetId)
        )
          throw new Error('Repository preview identity conflict; preserve the original selection');
      };
      const recover = async (record: RepositoryWorkspace) => {
        assertIntent(record);
        await this.authorize(record, binding, signal, 'terminal-metadata');
        this.assertUnchangedHostRecord(record);
        return publicRepositoryWorkspace(record);
      };
      if (requestId !== undefined) {
        const retained = this.db.prepare('SELECT id FROM repository_workspaces WHERE id=?').get(id);
        if (retained) return recover(this.getHostRecord(id));
      }
      const authorized = await this.deps.authorize(binding, connectionId, repository, signal);
      const preview = GithubRepositoryPreviewSchema.parse(
        await (this.deps.inspect ?? inspectGithubRepositorySource)(repository, signal),
      );
      if (preview.repository !== repository)
        throw new Error('Repository preview selection changed');
      const record: RepositoryWorkspace = {
        ...preview,
        id,
        connectionId,
        connectionRevision: authorized.revision,
        binding: structuredClone(binding),
        featureBranch: '',
        state: 'preview',
        createdAt: Date.now(),
        ...(requestId === undefined ? {} : { previewIntentFingerprint: fingerprint }),
        ...(ordinaryRuntime
          ? {
              ordinaryPreparation: OrdinaryRepositoryPreparationSchema.parse(
                await this.deps.ordinaryPreparation?.capture(binding, ordinaryRuntime, signal),
              ),
            }
          : {}),
      };
      record.featureBranch = `mitzo/repo-${record.id}`;
      await this.authorize(record, binding, signal);
      if (requestId !== undefined) {
        assertIntent(record);
        // Metadata capture may overlap across processes. The first committed
        // owner wins; never upsert over its pin, proof or later lifecycle state.
        this.db
          .prepare(
            'INSERT INTO repository_workspaces(id,record,conversation_id) VALUES(?,?,NULL) ON CONFLICT(id) DO NOTHING',
          )
          .run(id, JSON.stringify(record));
        return recover(this.getHostRecord(id));
      }
      this.save(record);
      return publicRepositoryWorkspace(record);
    });
  }
  async prepare(id: string, binding: AccountBinding, signal: AbortSignal) {
    return this.runOperation(async () => {
      const record = this.get(id);
      // Refuse before the preparation journal moves: a clone that fills the disk
      // midway leaves an uncertain allocation behind.
      assertDiskSpaceForAllocation('workspace', this.directory);
      if (record.retirement && record.retirement.disposition !== 'restored')
        throw Error('Repository preparation is retiring');
      const originalRecord = JSON.stringify(record);
      await this.authorize(record, binding, signal);
      // Reserve the exact preview before effects. A losing preparer must never
      // enter acquisition cleanup for a source another owner has already reserved.
      if (record.state !== 'preview' || Date.now() - record.createdAt > 5 * 60000)
        throw new Error('Preview expired or already used; preview the repository again');
      record.state = 'preparing';
      const preparingRecord = JSON.stringify(record);
      this.db
        .transaction(() => {
          assertGithubPreparationCapacity(this.db, binding.accountId);
          const changed = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
            )
            .run(preparingRecord, id, originalRecord);
          if (changed.changes !== 1)
            throw new Error('Preview expired or already used; preview the repository again');
        })
        .immediate();
      try {
        await mkdir(join(this.directory, id), { mode: 0o700 });
        await (this.deps.prepare ?? prepareGithubRepositorySource)(
          { repository: record.repository, baseBranch: record.baseBranch, baseOid: record.baseOid },
          this.source(record),
          record.featureBranch,
          signal,
        );
        record.sourceDigest = await repositorySourceDigest(this.source(record));
        if (record.ordinaryPreparation) {
          const source = await lstat(this.source(record));
          record.ordinaryPreparation.sourceIdentity = { dev: source.dev, ino: source.ino };
        }
        await this.authorize(record, binding, signal);
        record.state = 'ready';
        this.db
          .transaction(() => {
            const changed = this.db
              .prepare(
                'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
              )
              .run(JSON.stringify(record), id, preparingRecord);
            if (changed.changes !== 1)
              throw new Error('Repository preparation ownership changed before completion');
          })
          .immediate();
        return publicRepositoryWorkspace(record);
      } catch (error) {
        record.state = 'failed';
        if (error instanceof RepositorySpaceError) record.preparationFailure = 'repository_space';
        else if (error instanceof RepositorySourceLimitError)
          record.preparationFailure = 'repository_source_limit';
        const ownsFailure = this.db
          .transaction(() => {
            return (
              this.db
                .prepare(
                  'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
                )
                .run(JSON.stringify(record), id, preparingRecord).changes === 1
            );
          })
          .immediate();
        if (ownsFailure) await rm(join(this.directory, id), { recursive: true, force: true });
        throw error;
      }
    });
  }
  private snapshotHostInput(input: Omit<HostRepositoryReservationInput, 'signal'>) {
    const snapshot = structuredClone({
      id: input.id,
      binding: input.binding,
      conversationId: input.conversationId,
      taskRoot: input.taskRoot,
      ...(input.runtimeBinding ? { runtimeBinding: structuredClone(input.runtimeBinding) } : {}),
      ...(input.commandFingerprint ? { commandFingerprint: input.commandFingerprint } : {}),
    });
    hostRepositoryReservationSchema.shape.id.parse(snapshot.id);
    reservationReference.parse(snapshot.conversationId);
    canonicalPath.parse(snapshot.taskRoot);
    AccountBindingSchema.parse(snapshot.binding);
    return snapshot;
  }
  private reservationDescriptor(record: RepositoryWorkspace): HostRepositoryReservation {
    const {
      id,
      connectionId,
      connectionRevision,
      binding,
      repository,
      baseBranch,
      baseOid,
      featureBranch,
      sourceDigest,
      conversationId,
      directory,
      sandbox,
      state,
      hostReservation,
    } = record;
    const descriptor = hostRepositoryReservationSchema.parse({
      id,
      connectionId,
      connectionRevision,
      binding,
      repository,
      baseBranch,
      baseOid,
      featureBranch,
      sourceDigest,
      conversationId,
      directory,
      sandbox,
      state,
      hostReservation,
    });
    if (
      descriptor.directory !==
        (record.localSource
          ? join(descriptor.hostReservation.taskRoot, `repo-${descriptor.id}`)
          : join(descriptor.hostReservation.taskRoot, `repo-${descriptor.id}`, 'mgmt')) ||
      descriptor.featureBranch !== `mitzo/repo-${descriptor.id}` ||
      canonicalRepositorySelection(descriptor.repository) !== descriptor.repository ||
      (descriptor.state !== 'claimed' &&
        (record.taskIdentity !== undefined || record.sourceReleased))
    )
      throw new Error('Host repository reservation identity changed');
    return descriptor;
  }
  private getHostRecord(id: string): RepositoryWorkspace {
    const row = this.#statement(
      'SELECT record, conversation_id FROM repository_workspaces WHERE id=?',
    ).get(id) as { record: string; conversation_id: string | null } | undefined;
    if (!row) throw new Error('Host repository reservation unavailable');
    const parsed: unknown = JSON.parse(row.record);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Host repository ledger record is invalid');
    const record = parsed as RepositoryWorkspace;
    if (record.id !== id || row.conversation_id !== primaryConversation(record))
      throw new Error('Host repository ledger identity changed');
    return record;
  }
  /** Pure JSON decoding only, private to the two synchronous readonly consumers.
   * Every call still reads SQL and checks its current identity/pointer. Public
   * mutable row reads keep the original fresh JSON.parse path above. */
  private getReadonlyHostRecord(id: string): RepositoryWorkspace {
    const row = this.#statement(
      'SELECT record, conversation_id FROM repository_workspaces WHERE id=?',
    ).get(id) as { record: string; conversation_id: string | null } | undefined;
    if (!row) throw new Error('Host repository reservation unavailable');
    const retained =
      typeof row.record === 'string' && this.readonlyLedgerProjection?.bytes === row.record
        ? this.readonlyLedgerProjection.record
        : undefined;
    const parsed: unknown = retained ?? JSON.parse(row.record);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Host repository ledger record is invalid');
    const record = parsed as RepositoryWorkspace;
    if (record.id !== id || row.conversation_id !== primaryConversation(record))
      throw new Error('Host repository ledger identity changed');
    if (
      !retained &&
      typeof row.record === 'string' &&
      row.record.length <= 262144 &&
      Buffer.byteLength(row.record, 'utf8') <= 262144
    ) {
      // JSON.parse produced plain data with no accessors/proxies. Qualify the
      // entire graph before freezing anything; larger/deeper data uses the
      // original uncached result without introducing a new refusal.
      const objects: object[] = [],
        pending: Array<{ value: unknown; depth: number }> = [{ value: record, depth: 0 }];
      let eligible = true;
      while (pending.length) {
        const { value, depth } = pending.pop()!;
        if (depth > 32) {
          eligible = false;
          break;
        }
        if (value && typeof value === 'object') {
          if (objects.length >= 4096) {
            eligible = false;
            break;
          }
          objects.push(value);
          for (const child of Object.values(value))
            pending.push({ value: child, depth: depth + 1 });
        }
      }
      if (eligible) {
        for (const object of objects.reverse()) Object.freeze(object);
        this.readonlyLedgerProjection = { bytes: row.record, record };
      }
    }
    return record;
  }
  getHostReservation(
    input: Omit<HostRepositoryReservationInput, 'signal'>,
  ): HostRepositoryReservation {
    let check = 'host_reservation.available';
    try {
      this.assertAvailable();
      check = 'host_reservation.input';
      const expected = this.snapshotHostInput(input);
      check = 'host_reservation.ordinary_primary';
      this.assertNoOrdinaryPrimary(expected.conversationId);
      check = 'host_reservation.ledger';
      const record = this.getReadonlyHostRecord(expected.id);
      check = 'host_reservation.lookup';
      return this.hostReservationFromRecord(expected, record);
    } catch (error) {
      throw annotateAuthorityFailure(error, check);
    }
  }
  /** Pure comparisons over the owning operation's freshly read ledger row. */
  private hostReservationFromRecord(
    expected: Omit<HostRepositoryReservationInput, 'signal'>,
    record: RepositoryWorkspace,
  ): HostRepositoryReservation {
    // Each refusal names its constant check: a cold follow-up otherwise reports
    // only `workspace.reserve`, which cannot distinguish these causes.
    const refuse = (check: string, message: string) =>
      annotateAuthorityFailure(new Error(message), check);
    if (record.retirement && record.retirement.disposition !== 'restored')
      throw refuse('host_reservation.retired', 'Repository task is archived or retiring');
    const transferred = transferRefusal(record, expected.conversationId);
    if (transferred) throw annotateAuthorityFailure(transferred, 'host_reservation.transferred');
    // A refused successor that still holds the tree until it is proven
    // stopped runs nothing: its custody is only waiting to return.
    if (
      record.transfer?.returnPending &&
      record.transfer.toConversationId === expected.conversationId
    )
      throw refuse(
        'host_reservation.return_pending',
        'workspace_return_pending: this chat was refused as a rotation successor; its workspace returns to the predecessor',
      );
    if (primaryConversation(record) !== expected.conversationId)
      throw refuse(
        'host_reservation.custody',
        'Historical repository ownership is not current custody',
      );
    const descriptor = this.reservationDescriptor(record);
    if (
      record.ordinaryFirstReservation &&
      expected.commandFingerprint &&
      record.ordinaryFirstReservation.commandFingerprint !== expected.commandFingerprint
    )
      throw refuse('host_reservation.first_command', 'Prepared first command is frozen');
    if (
      record.ordinaryPreparation &&
      expected.runtimeBinding &&
      !isDeepStrictEqual(expected.runtimeBinding, record.ordinaryPreparation.runtimeBinding)
    )
      throw refuse('host_reservation.runtime_target', 'Prepared runtime target changed');
    const selectionMismatch =
      descriptor.id !== expected.id
        ? 'id'
        : descriptor.conversationId !== expected.conversationId
          ? 'conversation'
          : descriptor.hostReservation.taskRoot !== expected.taskRoot
            ? 'task_root'
            : !isDeepStrictEqual(descriptor.binding, expected.binding)
              ? 'account_binding'
              : undefined;
    if (selectionMismatch)
      throw refuse(
        `host_reservation.selection.${selectionMismatch}`,
        'Host repository reservation belongs to another selection',
      );
    return descriptor;
  }
  private assertUnchangedHostRecord(expected: RepositoryWorkspace): void {
    if (!isDeepStrictEqual(this.getHostRecord(expected.id), expected))
      throw new HostWorkspaceOwnershipChangedError(
        'Host repository ownership changed during authorization',
      );
  }
  private async hostRootIdentity(taskRoot: string) {
    const info = await lstat(taskRoot);
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(taskRoot)) !== taskRoot)
      throw new Error('Task workspace root changed');
    return rootIdentitySchema.parse({ dev: info.dev, ino: info.ino });
  }
  private async assertHostRoot(marker: HostTaskReservationMarker) {
    if (!isDeepStrictEqual(await this.hostRootIdentity(marker.taskRoot), marker.rootIdentity))
      throw new Error('Task workspace root identity changed');
  }
  private async authorizeHostRecord(
    record: RepositoryWorkspace,
    binding: AccountBinding,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    await this.authorize(record, structuredClone(binding), signal);
    this.assertUnchangedHostRecord(record);
  }
  private async assertHostSource(record: RepositoryWorkspace, signal: AbortSignal) {
    signal.throwIfAborted();
    if (record.localSource) {
      await this.assertLocalSource(record, record.binding, signal);
      this.assertUnchangedHostRecord(record);
      return;
    }
    if ((await repositorySourceDigest(this.source(record))) !== record.sourceDigest)
      throw new Error('Prepared repository source changed');
    signal.throwIfAborted();
    this.assertUnchangedHostRecord(record);
  }
  private async verifyHostSource(record: RepositoryWorkspace, signal: AbortSignal) {
    await this.assertHostSource(record, signal);
    if (record.localSource) return;
    await this.deps.verify?.(structuredClone(record), this.source(record));
    signal.throwIfAborted();
    this.assertUnchangedHostRecord(record);
    await this.assertHostSource(record, signal);
  }
  /** Read-only qualification of an existing silent preparation. No reserve/claim or repair. */
  async qualifyPreparedHostSession(
    receipt: OrdinarySessionPreparationReceipt,
    binding: AccountBinding,
    signal: AbortSignal,
  ): Promise<void> {
    return this.runOperation(async () => {
      const record = this.getHostRecord(receipt.workspaceId);
      if (
        receipt.firstCommandId !== null ||
        receipt.workspaceId !== receipt.settings.repositoryWorkspaceId ||
        record.state !== 'reserved' ||
        !record.ordinaryPreparation ||
        !record.hostReservation ||
        record.sandbox !== false ||
        !isDeepStrictEqual(record.ordinaryFirstReservation, {
          conversationId: receipt.sessionId,
          binding,
          commandFingerprint: receipt.preparationFingerprint,
        })
      )
        throw Error('Original silent repository reservation unavailable');
      const reservation = {
        id: receipt.workspaceId,
        conversationId: receipt.sessionId,
        binding,
        taskRoot: record.hostReservation.taskRoot,
        runtimeBinding: receipt.settings.binding,
        commandFingerprint: receipt.preparationFingerprint,
      };
      this.getHostReservation(reservation);
      await this.firstBinding(record, reservation, signal);
      await this.authorizeHostRecord(record, binding, signal);
      await this.verifyHostSource(record, signal);
      await this.assertHostRoot(record.hostReservation);
      signal.throwIfAborted();
      this.assertUnchangedHostRecord(record);
      this.getHostReservation(reservation);
    });
  }
  adoptPreparedRepositoryTransition(
    input: PreparedRepositoryTransitionFacts,
    childCommandId: string,
    assertCurrentSync: () => void,
  ): void {
    this.assertAvailable();
    const facts = transitionFacts(input),
      request = facts.request;
    if (
      childCommandId !== transitionChildId(facts) ||
      facts.newWorkspace.id !== request.id ||
      facts.oldWorkspace.id === facts.newWorkspace.id ||
      facts.oldWorkspace.directory === facts.newWorkspace.directory
    )
      throw Error('Prepared repository transition child changed');
    this.db
      .transaction(() => {
        const record = this.pendingRecord(request),
          receipt = record.pendingHostTask;
        const raw = this.db
          .prepare('SELECT record,conversation_id FROM repository_workspaces WHERE id=?')
          .get(record.id) as { record: string; conversation_id: string | null };
        const decision = PendingHostTaskDecisionSchema.parse(record.pendingHostTaskDecision);
        const payload = pendingHostTaskDecisionPayload(request, decision.scope);
        if (
          pendingHostTaskDecisionHash(record) !== facts.materializedRecordSha256 ||
          raw.conversation_id !== null ||
          receipt?.state !== 'materialized' ||
          !receipt.taskIdentity ||
          !isDeepStrictEqual(receipt.request, request) ||
          decision.state !== 'consumed' ||
          !isDeepStrictEqual(decision.request, request) ||
          !isDeepStrictEqual(decision.scope.oldWorkspace, facts.oldWorkspace) ||
          decision.scopeSha256 !== pendingHostTaskDecisionHash(decision.scope) ||
          decision.scopeSha256 !== facts.consumedScopeSha256 ||
          decision.evidence.toolUseID !== request.prepareCallId ||
          decision.evidence.sessionId !== request.conversationId ||
          !isDeepStrictEqual(decision.evidence.input, payload) ||
          decision.evidence.inputSha256 !== pendingHostTaskDecisionHash(payload) ||
          facts.newWorkspace.directory !== receipt.directory ||
          facts.newWorkspace.featureBranch !== record.featureBranch ||
          facts.newWorkspace.baseOid !== record.baseOid ||
          !isDeepStrictEqual(facts.newWorkspace.taskIdentity, receipt.taskIdentity)
        )
          throw Error('Original materialized repository proof changed');
        const current = this.getForConversation(request.conversationId);
        let oldRecord: RepositoryWorkspace | undefined, oldRaw: string | undefined;
        let ordinaryRaw: string | undefined;
        if (facts.oldWorkspace.kind === 'repository') {
          if (
            !current ||
            current.id !== facts.oldWorkspace.id ||
            current.directory !== facts.oldWorkspace.directory ||
            current.state !== 'claimed' ||
            current.sandbox ||
            !isDeepStrictEqual(current.binding, request.binding)
          )
            throw Error('Original repository primary changed');
          oldRecord = this.getHostRecord(current.id);
          oldRaw = (
            this.db
              .prepare('SELECT record FROM repository_workspaces WHERE id=?')
              .get(current.id) as { record: string }
          ).record;
        } else {
          const old = this.getOrdinaryWorkspaceForConversation(request.conversationId);
          if (
            current ||
            !old ||
            old.id !== facts.oldWorkspace.id ||
            old.directory !== facts.oldWorkspace.directory ||
            old.state !== 'claimed' ||
            !isDeepStrictEqual(old.binding, request.binding) ||
            !isDeepStrictEqual(old.settings.binding, request.runtimeBinding)
          )
            throw Error('Original ordinary primary changed');
          ordinaryRaw = (
            this.db.prepare('SELECT record FROM ordinary_workspaces WHERE id=?').get(old.id) as {
              record: string;
            }
          ).record;
        }
        const next: RepositoryWorkspace = {
          ...record,
          state: 'claimed',
          conversationId: request.conversationId,
          directory: receipt.directory,
          sandbox: false,
          taskIdentity: structuredClone(receipt.taskIdentity),
          hostReservation: {
            version: 1,
            taskRoot: request.taskRoot,
            rootIdentity: structuredClone(receipt.rootIdentity),
          },
          primaryDisposition: {
            version: 1,
            revision: (record.primaryDisposition?.revision ?? 0) + 1,
            currentConversationId: request.conversationId,
          },
          preparedRepositoryTransitionAdoption: {
            version: 1,
            childCommandId,
            factsSha256: pendingHostTaskDecisionHash(facts),
            materializedRecord: raw.record,
            facts,
          },
        };
        primaryDispositionSchema.parse(next.primaryDisposition);
        transitionAdoptionSchema.parse(next.preparedRepositoryTransitionAdoption);
        const checked: unknown = assertCurrentSync();
        if (checked !== undefined) {
          void Promise.resolve(checked).catch(() => {});
          throw Error('Synchronous fresh transition authority required');
        }
        // No awaits: guarded predicates remain authoritative even if the callback
        // reenters this same database and changes a selected row or current pointer.
        if (oldRecord) {
          const retired: RepositoryWorkspace = {
            ...oldRecord,
            primaryDisposition: {
              version: 1,
              revision: (oldRecord.primaryDisposition?.revision ?? 0) + 1,
              currentConversationId: null,
            },
          };
          primaryDispositionSchema.parse(retired.primaryDisposition);
          const changed = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=?,conversation_id=NULL WHERE id=? AND record=? AND conversation_id=?',
            )
            .run(JSON.stringify(retired), oldRecord.id, oldRaw, request.conversationId);
          if (changed.changes !== 1)
            throw Error('Original primary custody changed before transfer');
        } else {
          const old = this.db
            .prepare('SELECT record,conversation_id FROM ordinary_workspaces WHERE id=?')
            .get(facts.oldWorkspace.id) as { record: string; conversation_id: string } | undefined;
          if (!old || old.record !== ordinaryRaw || old.conversation_id !== request.conversationId)
            throw Error('Original ordinary custody changed before transfer');
          const historical = JSON.parse(old.record) as ReturnType<OrdinaryWorkspaceCustody['get']>;
          const retired = {
            ...historical,
            primaryDisposition: {
              version: 1,
              revision: (historical.primaryDisposition?.revision ?? 0) + 1,
              currentConversationId: null,
            },
          };
          const changed = this.db
            .prepare(
              'UPDATE ordinary_workspaces SET record=?,conversation_id=NULL WHERE id=? AND record=? AND conversation_id=?',
            )
            .run(
              JSON.stringify(retired),
              facts.oldWorkspace.id,
              ordinaryRaw,
              request.conversationId,
            );
          if (changed.changes !== 1)
            throw Error('Original ordinary custody changed before transfer');
        }
        const changed = this.db
          .prepare(
            `UPDATE repository_workspaces SET record=?,conversation_id=? WHERE id=? AND record=? AND conversation_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM repository_workspaces WHERE conversation_id=?)
        AND NOT EXISTS(SELECT 1 FROM ordinary_workspaces WHERE conversation_id=?)`,
          )
          .run(
            JSON.stringify(next),
            request.conversationId,
            record.id,
            raw.record,
            request.conversationId,
            request.conversationId,
          );
        if (changed.changes !== 1) throw Error('Materialized custody changed before transfer');
      })
      .immediate();
  }
  /** Persisted custody assertion only. It never reads task files, supplies a
   * filesystem grant, consumes native admission, or replays a partial effect. */
  assertPreparedRepositoryTransitionAdopted(
    input: PreparedRepositoryTransitionFacts,
    childCommandId: string,
  ): void {
    this.observePreparedRepositoryTransitionAdopted(input, childCommandId);
  }
  /** One read transaction owns the adopted ledger and competing-primary
   * observation. Returned data is for immediate comparisons, never a grant. */
  observePreparedRepositoryTransitionAdopted(
    input: PreparedRepositoryTransitionFacts,
    childCommandId: string,
  ): RepositoryWorkspace {
    return this.db.transaction(() =>
      this.readPreparedRepositoryTransitionAdopted(input, childCommandId),
    )();
  }
  private readPreparedRepositoryTransitionAdopted(
    input: PreparedRepositoryTransitionFacts,
    childCommandId: string,
  ): RepositoryWorkspace {
    this.assertAvailable();
    const facts = transitionFacts(input),
      request = facts.request;
    if (childCommandId !== transitionChildId(facts))
      throw Error('Prepared repository child changed');
    const record = this.getReadonlyHostRecord(facts.newWorkspace.id),
      currentMarker = record.preparedRepositoryTransitionAdoption,
      currentFacts =
        currentMarker && typeof currentMarker === 'object'
          ? Object.getOwnPropertyDescriptor(currentMarker, 'facts')
          : undefined;
    // This marker comes only from the freshly read SQL row bytes above.
    // Exact equality to the fully validated immutable facts proves their pure
    // schema refinements without rebuilding that equal tree. Validate every
    // header/byte bound afresh; mismatches retain complete validation/refusal.
    const marker =
      currentFacts && 'value' in currentFacts && isDeepStrictEqual(currentFacts.value, facts)
        ? equalFactsAdoptionSchema.parse(currentMarker)
        : transitionAdoptionSchema.parse(currentMarker);
    const receipt = PendingHostTaskReceiptSchema.parse(record.pendingHostTask),
      decision = PendingHostTaskDecisionSchema.parse(record.pendingHostTaskDecision);
    if (
      !isDeepStrictEqual(
        retainedOriginalFields(record),
        materializedOriginalFields(facts, marker.materializedRecord),
      ) ||
      (record.sourceReleased !== undefined && typeof record.sourceReleased !== 'boolean')
    )
      throw Error('Original materialized custody record changed');
    const currentTaskIdentity = restoredRepositoryTaskIdentity(
      record,
      facts.newWorkspace.taskIdentity,
    );
    const payload = pendingHostTaskDecisionPayload(request, decision.scope);
    if (
      record.state !== 'claimed' ||
      record.sandbox ||
      primaryConversation(record) !== request.conversationId ||
      record.conversationId !== request.conversationId ||
      !isDeepStrictEqual(record.binding, request.binding) ||
      !isDeepStrictEqual(record.ordinaryPreparation?.runtimeBinding, request.runtimeBinding) ||
      !isDeepStrictEqual(marker, {
        version: 1,
        childCommandId,
        factsSha256: immutableTransitionProjections.get(facts)!.sha256,
        materializedRecord: marker.materializedRecord,
        facts,
      }) ||
      receipt.state !== 'materialized' ||
      !isDeepStrictEqual(receipt.request, request) ||
      !isDeepStrictEqual(receipt.taskIdentity, facts.newWorkspace.taskIdentity) ||
      record.directory !== facts.newWorkspace.directory ||
      record.featureBranch !== facts.newWorkspace.featureBranch ||
      record.baseOid !== facts.newWorkspace.baseOid ||
      !isDeepStrictEqual(record.taskIdentity, currentTaskIdentity) ||
      decision.state !== 'consumed' ||
      !isDeepStrictEqual(decision.request, request) ||
      !isDeepStrictEqual(decision.scope.oldWorkspace, facts.oldWorkspace) ||
      decision.scopeSha256 !== facts.consumedScopeSha256 ||
      decision.scopeSha256 !== pendingHostTaskDecisionHash(decision.scope) ||
      decision.evidence.toolUseID !== request.prepareCallId ||
      decision.evidence.sessionId !== request.conversationId ||
      !isDeepStrictEqual(decision.evidence.input, payload) ||
      decision.evidence.inputSha256 !== pendingHostTaskDecisionHash(payload) ||
      record.hostReservation?.taskRoot !== request.taskRoot ||
      !isDeepStrictEqual(record.hostReservation.rootIdentity, receipt.rootIdentity)
    )
      throw Error('Adopted repository custody witness unavailable');
    // getReadonlyHostRecord verified this row's UNIQUE SQL primary pointer
    // against the same record. Reopening getForConversation or the reservation
    // owner would only traverse and parse that identical row again.
    this.assertNoOrdinaryPrimary(request.conversationId);
    this.hostReservationFromRecord(
      this.snapshotHostInput({
        id: record.id,
        binding: request.binding,
        conversationId: request.conversationId,
        taskRoot: request.taskRoot,
        runtimeBinding: request.runtimeBinding,
      }),
      record,
    );
    return record;
  }
  private snapshotPendingInput(input: PendingHostTaskRequest): PendingHostTaskRequest {
    try {
      return freezePendingHostTaskData(PendingHostTaskRequestSchema.parse(structuredClone(input)));
    } catch {
      throw new PendingHostTaskError('pending_host_task_invalid_input');
    }
  }
  private pendingRecord(request: PendingHostTaskRequest) {
    const record = this.getHostRecord(request.id);
    if (record.retirement && record.retirement.disposition !== 'restored')
      throw Error('Repository preparation is retiring');
    const qualified = record.qualifiedLocalPreparation;
    if (
      qualified &&
      (qualified.version !== 1 ||
        !isDeepStrictEqual(qualified.request, request) ||
        qualified.allocationFacts.version !== 1 ||
        qualified.allocationFacts.workspaceId !== request.id ||
        qualified.allocationFacts.taskRoot.rootPath !== request.taskRoot ||
        qualified.allocationFacts.source.qualification !== 'preparation' ||
        qualified.allocationFacts.source.referenceCoverage !==
          'preparation-head-and-namespace-v1' ||
        qualified.allocationFactsSha256 !== record.sourceDigest ||
        qualified.allocationFactsSha256 !== pendingHostTaskDecisionHash(qualified.allocationFacts))
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    if (
      record.state !== 'ready' ||
      !record.localSource ||
      record.localSource.selection !== 'existing' ||
      !record.sourceDigest ||
      record.featureBranch !== `mitzo/repo-${record.id}` ||
      !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(record.baseOid) ||
      record.sourceReleased ||
      record.hostReservation ||
      record.ordinaryFirstReservation ||
      record.conversationId !== undefined ||
      record.directory !== undefined ||
      record.sandbox !== undefined ||
      record.taskIdentity ||
      !isDeepStrictEqual(record.binding, request.binding) ||
      !isDeepStrictEqual(record.ordinaryPreparation?.runtimeBinding, request.runtimeBinding)
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    if (record.pendingHostTask) {
      const receipt = PendingHostTaskReceiptSchema.parse(structuredClone(record.pendingHostTask));
      if (
        !isDeepStrictEqual(receipt.request, request) ||
        receipt.sourceDigest !== record.sourceDigest ||
        receipt.directory !== join(request.taskRoot, `repo-${record.id}`) ||
        (receipt.taskIdentity !== undefined &&
          (receipt.taskIdentity.directory !== receipt.directory ||
            receipt.taskIdentity.featureBranch !== record.featureBranch ||
            !isDeepStrictEqual(receipt.taskIdentity.localSource, record.localSource)))
      )
        throw new PendingHostTaskError('pending_host_task_ownership_changed');
    }
    return record;
  }
  private assertDecisionOwner(
    request: PendingHostTaskRequest,
    owner: PendingHostTaskDecisionOwner,
  ) {
    const context = owner.context;
    context.signal.throwIfAborted();
    for (const assertion of [() => context.assertCurrentSync(), () => owner.assertCurrentSync()]) {
      const returned: unknown = assertion();
      if (returned !== undefined) {
        void Promise.resolve(returned).catch(() => {});
        throw new PendingHostTaskError('pending_host_task_authority_required');
      }
    }
    const destination =
      context.workspace.kind === 'ordinary'
        ? this.getOrdinaryWorkspaceForConversation(context.conversationId)
        : this.getForConversation(context.conversationId);
    if (!destination?.hostReservation)
      throw new PendingHostTaskError('pending_host_task_access_required');
    if (
      context.toolName !== 'PrepareLocalRepository' ||
      context.conversationId !== request.conversationId ||
      context.runtimeId !== request.runtimeId ||
      context.callId !== request.prepareCallId ||
      context.requestHash !== request.requestHash ||
      !isDeepStrictEqual(context.nativeTarget, request.nativeTarget) ||
      !isDeepStrictEqual(context.session.accountBinding, request.binding) ||
      destination.id !== context.workspace.id ||
      destination.directory !== context.workspace.directory ||
      destination.hostReservation.taskRoot !== request.taskRoot ||
      !isDeepStrictEqual(destination.binding, request.binding)
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    return destination.hostReservation;
  }
  private decisionScope(
    record: RepositoryWorkspace,
    request: PendingHostTaskRequest,
    input: PendingHostTaskDecisionScope,
    owner: PendingHostTaskDecisionOwner,
  ) {
    const scope = PendingHostTaskDecisionScopeSchema.parse(structuredClone(input));
    const root = this.assertDecisionOwner(request, owner);
    const expected = {
      kind: 'local-repository-worktree',
      workspaceId: record.id,
      featureBranch: record.featureBranch,
      baseOid: record.baseOid,
      source: scope.create.source,
      task: {
        taskRoot: request.taskRoot,
        directory: join(request.taskRoot, `repo-${record.id}`),
        adminBasename: `repo-${record.id}`,
      },
    };
    const common = record.localSource!.commonDirectory;
    const taskGit =
      record.qualifiedLocalPreparation?.allocationFacts.layout === 'standalone'
        ? join(request.taskRoot, `repo-${record.id}`, '.git')
        : undefined;
    const branchRef = join(taskGit ?? common, 'refs', 'heads', record.featureBranch);
    const qualified = record.qualifiedLocalPreparation;
    if (
      ((qualified !== undefined || scope.allocationFactsSha256 !== undefined) &&
        (!qualified ||
          !isDeepStrictEqual(qualified.request, request) ||
          !isDeepStrictEqual(qualified.oldWorkspace, scope.oldWorkspace) ||
          scope.referenceCoverage !== 'preparation-head-and-namespace-v1' ||
          scope.allocationFactsSha256 !== qualified.allocationFactsSha256)) ||
      (scope.oldWorkspace !== undefined &&
        !isDeepStrictEqual(scope.oldWorkspace, owner.context.workspace)) ||
      !isDeepStrictEqual(scope.create, { ...expected, intent: 'create' }) ||
      !isDeepStrictEqual(scope.use, { ...expected, intent: 'use' }) ||
      scope.create.source.path !== record.localSource!.path ||
      scope.create.source.commonDirectory !== common ||
      !isDeepStrictEqual(scope.sourceIdentity, record.localSource) ||
      scope.sourceDigest !== record.sourceDigest ||
      !isDeepStrictEqual(scope.taskRootIdentity, root.rootIdentity) ||
      scope.layout !== (taskGit ? 'standalone' : undefined) ||
      !isDeepStrictEqual(scope.sourceGitEffects, {
        administrationDirectory: taskGit ?? join(common, 'worktrees', `repo-${record.id}`),
        branchReference: branchRef,
        branchReferenceLock: branchRef + '.lock',
        branchLog: join(taskGit ?? common, 'logs', 'refs', 'heads', record.featureBranch),
      })
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    return freezePendingHostTaskData(scope);
  }
  private decisionEvidence(
    request: PendingHostTaskRequest,
    scope: PendingHostTaskDecisionScope,
    input: PendingHostTaskDecisionEvidence,
  ) {
    const evidence = PendingHostTaskDecisionEvidenceSchema.parse(structuredClone(input));
    const payload = pendingHostTaskDecisionPayload(request, scope);
    if (
      evidence.toolUseID !== request.prepareCallId ||
      evidence.sessionId !== request.conversationId ||
      evidence.expiresAt <= Date.now() ||
      !isDeepStrictEqual(evidence.input, payload) ||
      evidence.inputSha256 !== pendingHostTaskDecisionHash(payload)
    )
      throw new PendingHostTaskError('pending_host_task_authority_required');
    return freezePendingHostTaskData(evidence);
  }
  private updatePendingDecision(
    record: RepositoryWorkspace,
    decision: PendingHostTaskDecision,
    receipt = record.pendingHostTask,
  ) {
    const next: RepositoryWorkspace = {
      ...record,
      pendingHostTaskDecision: PendingHostTaskDecisionSchema.parse(structuredClone(decision)),
      ...(receipt
        ? { pendingHostTask: PendingHostTaskReceiptSchema.parse(structuredClone(receipt)) }
        : {}),
    };
    this.assertUnchangedHostRecord(record);
    const changed = this.db
      .prepare(
        'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
      )
      .run(JSON.stringify(next), record.id, JSON.stringify(record));
    if (changed.changes !== 1)
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    return next;
  }
  /** Exact original approval owner only. No consumed decision, reservation or
   * filesystem effect exists here; renewal replaces this context and asks again. */
  retainLocalRepositoryApprovalExpiry(
    input: PendingHostTaskRequest,
    owner: PendingHostTaskDecisionOwner,
  ): void {
    const request = this.snapshotPendingInput(input);
    this.assertDecisionOwner(request, owner);
    const record = this.pendingRecord(request);
    if (
      record.pendingHostTask ||
      record.retirement ||
      (record.pendingHostTaskDecision &&
        (record.pendingHostTaskDecision.state === 'consumed' ||
          record.pendingHostTaskDecision.evidence.expiresAt > Date.now()))
    )
      throw new PendingHostTaskError('pending_host_task_uncertain');
    const next: RepositoryWorkspace = {
      ...record,
      approvalExpiry: {
        requestSha256: pendingHostTaskDecisionHash(request),
        recordedAt: Date.now(),
      },
    };
    this.assertUnchangedHostRecord(record);
    const changed = this.db
      .prepare(
        'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
      )
      .run(JSON.stringify(next), record.id, JSON.stringify(record));
    if (changed.changes !== 1)
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
  }
  /** Private metadata only. Observed evidence is historical and cannot authorize effects. */
  retainPendingHostTaskDecisionObservation(
    input: PendingHostTaskRequest,
    scopeInput: PendingHostTaskDecisionScope,
    evidenceInput: PendingHostTaskDecisionEvidence,
    owner: PendingHostTaskDecisionOwner,
  ): PendingHostTaskDecision {
    this.assertAvailable();
    const request = this.snapshotPendingInput(input);
    this.assertDecisionOwner(request, owner);
    const record = this.pendingRecord(request);
    const scope = this.decisionScope(record, request, scopeInput, owner);
    const evidence = this.decisionEvidence(request, scope, evidenceInput);
    const decision = PendingHostTaskDecisionSchema.parse({
      version: 1,
      request,
      scope,
      scopeSha256: pendingHostTaskDecisionHash(scope),
      evidence,
      state: 'observed',
    });
    if (record.pendingHostTaskDecision) {
      if (!isDeepStrictEqual(record.pendingHostTaskDecision, decision))
        throw new PendingHostTaskError('pending_host_task_uncertain');
      return freezePendingHostTaskData(structuredClone(decision));
    }
    this.assertDecisionOwner(request, owner);
    this.updatePendingDecision(record, decision);
    return freezePendingHostTaskData(structuredClone(decision));
  }
  /** Called only after actual handler allow plus asynchronous producer revalidation. */
  finalizePendingHostTaskDecision(
    input: PendingHostTaskRequest,
    scopeInput: PendingHostTaskDecisionScope,
    evidenceInput: PendingHostTaskDecisionEvidence,
    owner: PendingHostTaskDecisionOwner,
  ): PendingHostTaskDecision {
    const request = this.snapshotPendingInput(input);
    this.assertDecisionOwner(request, owner);
    const record = this.pendingRecord(request);
    const scope = this.decisionScope(record, request, scopeInput, owner);
    const evidence = this.decisionEvidence(request, scope, evidenceInput);
    const observed = PendingHostTaskDecisionSchema.parse({
      version: 1,
      request,
      scope,
      scopeSha256: pendingHostTaskDecisionHash(scope),
      evidence,
      state: 'observed',
    });
    if (!isDeepStrictEqual(record.pendingHostTaskDecision, observed))
      throw new PendingHostTaskError('pending_host_task_uncertain');
    const finalized = { ...observed, state: 'finalized' as const };
    this.assertDecisionOwner(request, owner);
    this.updatePendingDecision(record, finalized);
    return freezePendingHostTaskData(structuredClone(finalized));
  }
  /** One metadata transaction; no intermediate consumed decision without durable intent. */
  beginPendingHostTaskDecisionMaterialization(
    input: PendingHostTaskRequest,
    owner: PendingHostTaskDecisionOwner,
  ) {
    const request = this.snapshotPendingInput(input);
    const consumed = this.db
      .transaction(() => {
        this.assertDecisionOwner(request, owner);
        const record = this.pendingRecord(request);
        const decision = PendingHostTaskDecisionSchema.parse(record.pendingHostTaskDecision);
        this.decisionScope(record, request, decision.scope, owner);
        this.decisionEvidence(request, decision.scope, decision.evidence);
        if (
          decision.state !== 'finalized' ||
          !isDeepStrictEqual(decision.request, request) ||
          (record.pendingHostTask && record.pendingHostTask.state !== 'reserved')
        )
          throw new PendingHostTaskError('pending_host_task_uncertain');
        const receipt = PendingHostTaskReceiptSchema.parse({
          version: 1,
          request,
          rootIdentity: decision.scope.taskRootIdentity,
          directory: decision.scope.create.task.directory,
          sourceDigest: decision.scope.sourceDigest,
          state: 'materializing',
        });
        const next = { ...decision, state: 'consumed' as const };
        this.assertDecisionOwner(request, owner);
        this.updatePendingDecision(record, next, receipt);
        return freezePendingHostTaskData(structuredClone(next));
      })
      .immediate();
    const current = () => {
      this.assertDecisionOwner(request, owner);
      if (consumed.evidence.expiresAt <= Date.now())
        throw new PendingHostTaskError('pending_host_task_authority_required');
      const record = this.pendingRecord(request);
      this.decisionScope(record, request, consumed.scope, owner);
      if (
        !isDeepStrictEqual(record.pendingHostTaskDecision, consumed) ||
        !record.pendingHostTask ||
        !['materializing', 'materialized'].includes(record.pendingHostTask.state)
      )
        throw new PendingHostTaskError('pending_host_task_uncertain');
    };
    return new PendingHostTaskDecisionOperation(
      this,
      freezePendingHostTaskData(request),
      consumed.scope,
      current,
      async () => {
        current();
        await owner.assertCurrent();
        current();
      },
      owner.context,
      consumed.evidence.expiresAt,
      Object.getOwnPropertyDescriptor(owner, 'publicationPackedRefs')?.value,
    );
  }
  /** Qualified original permission only. No legacy ambient selector/worktree
   * engine, fake operation, implicit replay or primary attachment is admitted. */
  async materializeQualifiedPendingHostTask(
    input: PendingHostTaskRequest,
    operation: unknown,
    objects?: LocalRepositoryPreparationObjectData,
  ): Promise<PendingHostTaskReceipt> {
    if (!(operation instanceof PendingHostTaskDecisionOperation))
      throw new PendingHostTaskError('pending_host_task_authority_required');
    const request = this.snapshotPendingInput(input);
    operation.assertFor(this, request);
    const context = operation.contextFor(this, request);
    const publicationPackedRefs = operation.packedRefsFor(this, request);
    const record = this.pendingRecord(request),
      qualified = record.qualifiedLocalPreparation;
    if (
      !qualified ||
      !qualified.allocationFacts.existingDirectories ||
      qualified.publication ||
      !record.pendingHostTask ||
      record.pendingHostTask.state !== 'materializing' ||
      qualified.allocationFactsSha256 !== operation.scope.allocationFactsSha256 ||
      pendingHostTaskDecisionHash(qualified.allocationFacts) !== qualified.allocationFactsSha256
    )
      throw new PendingHostTaskError('pending_host_task_authority_required');
    const raw = this.db
      .prepare('SELECT record FROM repository_workspaces WHERE id=? AND conversation_id IS NULL')
      .get(request.id) as { record: string } | undefined;
    if (!raw || !isDeepStrictEqual(JSON.parse(raw.record), record))
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
    operation.claim();
    try {
      const result = await materializeQualifiedLocalRepositoryTask({
        context,
        objects,
        publicationPackedRefs,
        facts: freezePendingHostTaskData(structuredClone(qualified.allocationFacts)),
        factsSha256: qualified.allocationFactsSha256,
        requestSha256: pendingHostTaskDecisionHash(request),
        scopeSha256: pendingHostTaskDecisionHash(operation.scope),
        expiresAt: operation.expiresAt,
        assertCurrentSync: () => operation.assertCurrentSync(),
        assertCurrent: () => operation.assertCurrent(),
      });
      const taskIdentity = freezePendingHostTaskData({
        ...result.taskIdentity,
        localSource: record.localSource!,
      });
      const receipt = PendingHostTaskReceiptSchema.parse({
        ...record.pendingHostTask,
        state: 'materialized',
        taskIdentity,
      });
      const next = {
        ...record,
        qualifiedLocalPreparation: { ...qualified, publication: result.publication },
        pendingHostTask: receipt,
      };
      const serialized = JSON.stringify(next);
      assertPreparedRepositoryMaterializedRecordBound(serialized);
      // Original consumed/current operation immediately precedes one exact RAW
      // row CAS. Creation publication and final receipt appear atomically.
      operation.assertCurrentSync();
      const changed = this.db
        .prepare(
          'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
        )
        .run(serialized, request.id, raw.record);
      if (changed.changes !== 1)
        throw new PendingHostTaskError('pending_host_task_ownership_changed');
      operation.completePublication();
      return freezePendingHostTaskData(receipt);
    } catch (cause) {
      // Retain materializing/partial effects. Never replay, clean foreign data,
      // write after expiry, or infer current ownership from historical evidence.
      // Error.cause is private/nonenumerable; public code/message and durable
      // records remain unchanged. Offline fixtures can classify the real fault.
      throw new PendingHostTaskError('pending_host_task_uncertain', { cause });
    }
  }
  /** Pins host identity in the existing SQLite row, without creating destination files. */
  async reserveHostTask(input: HostRepositoryReservationInput): Promise<HostRepositoryReservation> {
    return this.runOperation(async () => {
      const signal = input.signal;
      // Revalidation of an existing reservation (every cold follow-up) names the
      // failing step; the fresh-reservation path below keeps its own handling.
      let check = 'host_reservation.input';
      let expected: ReturnType<typeof this.snapshotHostInput>;
      let record: RepositoryWorkspace;
      try {
        expected = this.snapshotHostInput(input);
        signal.throwIfAborted();
        check = 'host_reservation.ledger';
        record = this.getHostRecord(expected.id);
        check = 'host_reservation.pending_access';
        if (record.qualifiedLocalPreparation)
          throw new PendingHostTaskError('pending_host_task_access_required');
        if (record.state !== 'ready') {
          check = 'host_reservation.existing';
          const descriptor = this.getHostReservation(expected);
          check = 'host_reservation.authorize';
          await this.authorizeHostRecord(record, record.binding, signal);
          check = 'host_reservation.source';
          if (descriptor.state !== 'claimed') await this.verifyHostSource(record, signal);
          check = 'host_reservation.root';
          await this.assertHostRoot(descriptor.hostReservation);
          signal.throwIfAborted();
          check = 'host_reservation.unchanged';
          this.assertUnchangedHostRecord(record);
          check = 'host_reservation.existing';
          return this.getHostReservation(expected);
        }
      } catch (error) {
        throw annotateAuthorityFailure(error, check);
      }
      if (
        record.pendingHostTask !== undefined ||
        record.ordinaryFirstReservation !== undefined ||
        record.hostReservation !== undefined ||
        record.conversationId !== undefined ||
        record.directory !== undefined ||
        record.sandbox !== undefined ||
        record.taskIdentity !== undefined ||
        record.sourceReleased
      )
        throw new Error('Prepared repository already reserved');
      await this.firstBinding(record, expected, signal);
      if (record.localSource) {
        await this.authorizeHostRecord(record, record.binding, signal);
        await mkdir(expected.taskRoot, { recursive: true, mode: 0o700 });
      }
      const marker: HostTaskReservationMarker = {
        version: 1,
        taskRoot: expected.taskRoot,
        rootIdentity: await this.hostRootIdentity(expected.taskRoot),
      };
      signal.throwIfAborted();
      const reserved: RepositoryWorkspace = {
        ...record,
        binding: structuredClone(expected.binding),
        state: 'reserved',
        ...(record.ordinaryPreparation
          ? {
              ordinaryFirstReservation: {
                conversationId: expected.conversationId,
                binding: structuredClone(expected.binding),
                commandFingerprint: expected.commandFingerprint!,
              },
            }
          : {}),
        conversationId: expected.conversationId,
        directory: record.localSource
          ? join(expected.taskRoot, `repo-${record.id}`)
          : join(expected.taskRoot, `repo-${record.id}`, 'mgmt'),
        sandbox: false,
        hostReservation: marker,
      };
      this.reservationDescriptor(reserved);
      try {
        await this.authorizeHostRecord(record, record.binding, signal);
        await this.verifyHostSource(record, signal);
        await this.authorizeHostRecord(record, record.binding, signal);
        await this.assertHostSource(record, signal);
        await this.assertHostRoot(marker);
        await this.firstBinding(record, expected, signal);
        signal.throwIfAborted();
        return this.db
          .transaction(() => {
            this.assertUnchangedHostRecord(record);
            const result = this.db
              .prepare(
                'UPDATE repository_workspaces SET record=?,conversation_id=? WHERE id=? AND record=? AND conversation_id IS NULL',
              )
              .run(
                JSON.stringify(reserved),
                expected.conversationId,
                expected.id,
                JSON.stringify(record),
              );
            if (result.changes !== 1) throw new Error('Prepared repository reservation changed');
            return this.getHostReservation(expected);
          })
          .immediate();
      } catch (error) {
        // One bounded reconciliation: an exact concurrent reservation can win
        // while source/auth reads await. All other errors and states refuse.
        if (!(error instanceof HostWorkspaceOwnershipChangedError)) throw error;
        const current = this.getHostRecord(expected.id);
        if (current.state !== 'reserved' || !isDeepStrictEqual(current, reserved)) throw error;
        this.getHostReservation(expected);
        await this.authorizeHostRecord(current, expected.binding, signal);
        await this.verifyHostSource(current, signal);
        await this.assertHostRoot(marker);
        signal.throwIfAborted();
        this.assertUnchangedHostRecord(current);
        return this.getHostReservation(expected);
      }
    });
  }
  async reserveOrdinarySandboxTask(input: HostRepositoryReservationInput) {
    return this.runOperation(async () => {
      const expected = this.snapshotHostInput(input),
        signal = input.signal;
      const record = this.getHostRecord(expected.id);
      if (!record.ordinaryPreparation) return; // Legacy full-binding claim remains its original owner.
      if (record.ordinaryFirstReservation) {
        if (
          !isDeepStrictEqual(record.ordinaryFirstReservation, {
            conversationId: expected.conversationId,
            binding: expected.binding,
            commandFingerprint: expected.commandFingerprint,
          }) ||
          !isDeepStrictEqual(record.ordinaryPreparation.runtimeBinding, expected.runtimeBinding)
        )
          throw new Error('Prepared first command is frozen');
        await this.authorize(record, expected.binding, signal);
        return;
      }
      if (
        record.state !== 'ready' ||
        record.pendingHostTask ||
        record.hostReservation ||
        record.conversationId ||
        record.taskIdentity ||
        record.sourceReleased ||
        record.ordinaryPreparation.runtimeBinding.execution.location !== 'openshell'
      )
        throw new Error('Prepared repository already reserved');
      await this.firstBinding(record, expected, signal);
      await this.authorize(record, record.binding, signal);
      await this.verifyHostSource(record, signal);
      await this.firstBinding(record, expected, signal);
      const reserved: RepositoryWorkspace = {
        ...record,
        binding: structuredClone(expected.binding),
        ordinaryFirstReservation: {
          conversationId: expected.conversationId,
          binding: structuredClone(expected.binding),
          commandFingerprint: expected.commandFingerprint!,
        },
      };
      this.db
        .transaction(() => {
          this.assertUnchangedHostRecord(record);
          const result = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id IS NULL',
            )
            .run(JSON.stringify(reserved), record.id, JSON.stringify(record));
          if (result.changes !== 1) throw new Error('Prepared repository reservation changed');
        })
        .immediate();
    });
  }
  /** Claim uncertainty before every destination effect; interrupted claims never replay. */
  async claimReservedHostTask(
    input: HostRepositoryReservationInput,
  ): Promise<RepositoryWorkspace & { seed?: string }> {
    return this.runOperation(async () => {
      const expected = this.snapshotHostInput(input),
        signal = input.signal;
      signal.throwIfAborted();
      const descriptor = this.getHostReservation(expected),
        record = this.getHostRecord(expected.id);
      if (descriptor.state === 'claiming')
        throw new Error('Host task claim is uncertain; preserve its original claim');
      await this.authorizeHostRecord(record, expected.binding, signal);
      await this.assertHostRoot(descriptor.hostReservation);
      this.assertUnchangedHostRecord(record);
      if (descriptor.state === 'claimed') {
        await this.validateHostTask(expected.conversationId, descriptor.directory);
        this.assertUnchangedHostRecord(record);
        await this.authorizeHostRecord(record, expected.binding, signal);
        await this.assertHostRoot(descriptor.hostReservation);
        // Authorization may await arbitrary host callbacks. Revalidate the pinned
        // retained checkout afterward, while allowing task edits and commits.
        await this.validateHostTask(expected.conversationId, descriptor.directory);
        signal.throwIfAborted();
        this.assertUnchangedHostRecord(record);
        return {
          ...record,
          ...(!record.localSource && !record.sourceReleased ? { seed: this.source(record) } : {}),
        };
      }
      await this.verifyHostSource(record, signal);
      await this.authorizeHostRecord(record, expected.binding, signal);
      await this.assertHostSource(record, signal);
      await this.assertHostRoot(descriptor.hostReservation);
      signal.throwIfAborted();
      // Only a new checkout allocates disk: resuming a claimed task stays possible
      // below the floor. Refuse before the claim journal moves.
      assertDiskSpaceForAllocation('workspace', expected.taskRoot);
      const claiming: RepositoryWorkspace = { ...record, state: 'claiming' };
      this.db
        .transaction(() => {
          this.getHostReservation(expected);
          this.assertUnchangedHostRecord(record);
          const result = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id=?',
            )
            .run(
              JSON.stringify(claiming),
              expected.id,
              JSON.stringify(record),
              expected.conversationId,
            );
          if (result.changes !== 1) throw new Error('Host task claim already reserved');
        })
        .immediate();
      await this.assertHostRoot(descriptor.hostReservation);
      this.assertUnchangedHostRecord(claiming);
      signal.throwIfAborted();
      if (!record.localSource)
        await mkdir(join(expected.taskRoot, `repo-${record.id}`), { mode: 0o700 });
      await this.assertHostRoot(descriptor.hostReservation);
      this.assertUnchangedHostRecord(claiming);
      signal.throwIfAborted();
      if (record.localSource) {
        await createWorktreeAsync(`repo-${record.id}`, record.localSource.path, {
          dir: expected.taskRoot,
          branch: record.featureBranch,
          startPoint: record.baseOid,
          ...(record.localSource.selection === 'existing' ? { safeLocalPreparation: true } : {}),
        });
        // An arbitrary repository's config cannot expand access through shared
        // runtime links. Dependency preparation remains an explicit task action.
        if (record.localSource.selection !== 'existing')
          symlinkRuntimeDirs(
            record.localSource.path,
            descriptor.directory,
            loadRepoConfig(record.localSource.path).runtimeSymlinks,
          );
      } else await copyRepositoryTaskCheckout(this.source(record), descriptor.directory, signal);
      if (
        !record.localSource &&
        (await repositorySourceDigest(descriptor.directory)) !== record.sourceDigest
      )
        throw new Error('Task repository copy changed');
      this.assertUnchangedHostRecord(claiming);
      const taskIdentity = await snapshotRepositoryTaskCheckout(
        descriptor.directory,
        record.featureBranch,
        record.localSource,
      );
      this.assertUnchangedHostRecord(claiming);
      await this.authorizeHostRecord(claiming, expected.binding, signal);
      await this.assertHostRoot(descriptor.hostReservation);
      // Initial readiness requires the exact copied source, unlike later retained
      // retries where legitimate edits are preserved. No callback may replace it.
      if (
        !record.localSource &&
        (await repositorySourceDigest(descriptor.directory)) !== record.sourceDigest
      )
        throw new Error('Task repository copy changed before claim completion');
      await validateRepositoryTaskCheckout(descriptor.directory, taskIdentity);
      signal.throwIfAborted();
      this.assertUnchangedHostRecord(claiming);
      const claimed: RepositoryWorkspace = { ...claiming, state: 'claimed', taskIdentity };
      this.db
        .transaction(() => {
          this.getHostReservation(expected);
          this.assertUnchangedHostRecord(claiming);
          const result = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=? WHERE id=? AND record=? AND conversation_id=?',
            )
            .run(
              JSON.stringify(claimed),
              expected.id,
              JSON.stringify(claiming),
              expected.conversationId,
            );
          if (result.changes !== 1) throw new Error('Host task claim completion changed');
        })
        .immediate();
      return { ...claimed, ...(!claimed.localSource ? { seed: this.source(claimed) } : {}) };
    });
  }
  async claim(
    id: string,
    binding: AccountBinding,
    conversationId: string,
    taskRoot: string,
    sandbox: boolean,
  ) {
    return this.runOperation(async () => {
      const record = this.get(id);
      if (record.qualifiedLocalPreparation)
        throw new PendingHostTaskError('pending_host_task_access_required');
      if (record.hostReservation !== undefined || record.pendingHostTask !== undefined)
        throw new Error('Host repository reservation requires its owning materialization path');
      if (
        record.ordinaryPreparation &&
        (!sandbox ||
          !record.ordinaryFirstReservation ||
          record.ordinaryFirstReservation.conversationId !== conversationId ||
          !isDeepStrictEqual(record.ordinaryFirstReservation.binding, binding))
      )
        throw new Error('Original ordinary sandbox reservation unavailable');
      const signal = AbortSignal.timeout(30000);
      await this.authorize(record, binding, signal);
      if (record.state === 'claimed') {
        if (primaryConversation(record) !== conversationId)
          throw Error('Historical repository claim is not current custody');
        if (record.conversationId !== conversationId || record.sandbox !== sandbox)
          throw new Error('Repository preparation already belongs to another conversation');
        if (record.directory) await this.validateHostTask(conversationId, record.directory);
        await this.authorize(record, binding, signal);
        // Do not verify against the original tree after launch: task edits and commits are expected.
        return { ...record, seed: this.source(record) };
      }
      if (this.get(id).state !== 'ready') throw new Error('Repository preparation is not ready');
      if ((await repositorySourceDigest(this.source(record))) !== record.sourceDigest)
        throw new Error('Prepared repository source changed');
      await this.deps.verify?.(record, this.source(record));
      await this.authorize(record, binding, signal);
      // Reserve ownership before any task copy. A failed copy retains this conversation's identity.
      if (this.get(id).state !== 'ready')
        throw new Error('Repository preparation already reserved');
      // A host copy is refused below the free-space floor before the claim journal moves.
      if (!sandbox) assertDiskSpaceForAllocation('workspace', taskRoot);
      const originalRecord = JSON.stringify(record);
      record.state = 'claiming';
      record.conversationId = conversationId;
      record.sandbox = sandbox;
      record.directory = sandbox ? undefined : join(taskRoot, `repo-${record.id}`, 'mgmt');
      this.db
        .transaction(() => {
          const changed = this.db
            .prepare(
              'UPDATE repository_workspaces SET record=?,conversation_id=? WHERE id=? AND record=? AND conversation_id IS NULL',
            )
            .run(JSON.stringify(record), conversationId, id, originalRecord);
          if (changed.changes !== 1)
            throw new Error('Repository preparation ownership changed before claim');
        })
        .immediate();
      const claimingRecord = JSON.stringify(record);
      if (record.directory) {
        if ((await realpath(taskRoot)) !== taskRoot) throw new Error('Task workspace root changed');
        await mkdir(join(taskRoot, `repo-${record.id}`), { mode: 0o700 });
        await copyRepositoryTaskCheckout(this.source(record), record.directory, signal);
        if ((await repositorySourceDigest(record.directory)) !== record.sourceDigest)
          throw new Error('Task repository copy changed');
        record.taskIdentity = await snapshotRepositoryTaskCheckout(
          record.directory,
          record.featureBranch,
        );
      }
      await this.authorize(record, binding, signal);
      record.state = 'claimed';
      this.save(record, claimingRecord);
      return { ...record, seed: this.source(record) };
    });
  }
}
