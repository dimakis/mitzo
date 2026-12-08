import type { LocalRepositoryPreparationObjectData } from './local-repository-preparation-object-data.js';
import { localRepositoryPreparationId, repositorySourceIdentity } from './local-repository-base.js';
import { retainPreparationPackedRefs } from './local-repository-preparation-packed-refs.js';
import {
  buildPermissionHandler,
  ApprovalExpiredError,
  throwIfApprovalExpired,
  type SessionRegistry,
} from '@mitzo/harness';
import { AccountBindingSchema, SessionRuntimeBindingV2Schema } from '@mitzo/protocol';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EventStore } from './event-store.js';
import type { NativeHostToolContext } from './native-host-tool-context.js';
import type { RepositoryWorkspaces } from './repository-workspaces.js';
import {
  preparationSourceIncludesContext,
  type NativeQualifiedLocalRepositoryPreparationSource,
} from './local-repository-preparation-source.js';
import {
  PendingHostTaskError,
  PendingHostTaskRequestSchema,
  PendingHostTaskDecisionScopeSchema,
  PendingHostTaskDecisionSchema,
  PendingHostTaskDecisionEvidenceSchema,
  pendingHostTaskDecisionHash,
  pendingHostTaskDecisionPayload,
  freezePendingHostTaskData,
  type PendingHostTaskDecision,
  type PendingHostTaskDecisionOwner,
} from './pending-host-task.js';
import { parseLocalRepositoryPreparationInput } from './local-repository-preparation-input.js';
import { invalidateWorkspaceChecks } from './workspace-check-scope.js';
export { inputSchema } from './local-repository-preparation-input.js';
interface Identity {
  readonly dev: number;
  readonly ino: number;
}
/** Required actual read owner. No ambient/default implementation is installed.
 * Anchors are captured by that owner's bounded, authorized physical read path.
 * A hash/copy here is correlation, never an OS or product filesystem grant. */
export interface QualifiedLocalRepositoryPreparationSource {
  readonly source: Readonly<{
    path: string;
    gitDirectory: string;
    commonDirectory: string;
    root: Identity;
    commonRoot: Identity;
  }>;
  readonly anchorsSha256: string;
  readonly referenceCoverage?: 'preparation-head-and-namespace-v1';
  assertCurrentSync(): void;
  assertCurrent(options?: Readonly<{ deadline: number }>): Promise<void>;
}
interface Owners {
  readonly context: NativeHostToolContext;
  readonly events: Pick<EventStore, 'getSessionRuntimeBinding'>;
  readonly registry: SessionRegistry;
  readonly workspaces: RepositoryWorkspaces;
  readonly qualifySource: (
    path: string,
    context: NativeHostToolContext,
    intent: Readonly<{
      workspaceId: string;
      sourcePath: string;
      taskRoot: string;
      base?: import('./local-repository-base.js').RepositoryBaseIntent;
      source?: import('./local-repository-base.js').RepositorySourceIntent;
    }>,
    options?: Readonly<{ deadline: number }>,
  ) => Promise<NativeQualifiedLocalRepositoryPreparationSource>;
}
const accountScope = (account: {
  accountId: string;
  provider: string;
  model: string;
  profileRevision: string;
}) => ({
  accountId: account.accountId,
  provider: account.provider,
  model: account.model,
  profileRevision: account.profileRevision,
});
function synchronous(assertion: () => unknown) {
  const result = assertion();
  if (result === undefined) return;
  void Promise.resolve(result).catch(() => {});
  throw new PendingHostTaskError('pending_host_task_authority_required');
}
/** Private composition only. Called with the ORIGINAL raw context captured by
 * the verified native callback before parsing model intent. No production tool,
 * allocation runner, native grant or fallback source/destination is registered. */
export async function captureLocalRepositoryPreparationAuthorization(
  owners: Owners,
  rawInput: unknown,
) {
  const context = owners.context;
  synchronous(() => context.assertCurrentSync());
  context.signal.throwIfAborted();
  if (context.toolName !== 'PrepareLocalRepository' || typeof owners.qualifySource !== 'function')
    throw new PendingHostTaskError('pending_host_task_access_required');
  const input = freezePendingHostTaskData(parseLocalRepositoryPreparationInput(rawInput));
  try {
    if (pendingHostTaskDecisionHash(rawInput) !== context.requestHash)
      throw new Error('Original native input changed');
  } catch {
    throw new PendingHostTaskError('pending_host_task_invalid_input');
  }
  const sourceIntent = input.source ?? { kind: 'existing' as const, path: input.path! };
  const sourceIdentity = repositorySourceIdentity(sourceIntent);
  const binding = freezePendingHostTaskData(
    AccountBindingSchema.parse(structuredClone(context.session.accountBinding)),
  );
  const runtimeBinding = freezePendingHostTaskData(
    SessionRuntimeBindingV2Schema.parse(
      structuredClone(owners.events.getSessionRuntimeBinding(context.conversationId)),
    ),
  );
  if (
    !isDeepStrictEqual(accountScope(binding), context.accountBinding) ||
    !isDeepStrictEqual(runtimeBinding.account, {
      accountId: binding.accountId,
      provider: binding.provider,
      profileRevision: binding.profileRevision,
    }) ||
    runtimeBinding.harness.implementation !== 'codex' ||
    runtimeBinding.execution.location !== 'local'
  )
    throw new PendingHostTaskError('pending_host_task_ownership_changed');
  const destination = () =>
    context.workspace.kind === 'ordinary'
      ? owners.workspaces.getOrdinaryWorkspaceForConversation(context.conversationId)
      : owners.workspaces.getForConversation(context.conversationId);
  const initialDestination = destination();
  if (!initialDestination?.hostReservation)
    throw new PendingHostTaskError('pending_host_task_access_required');
  if (
    initialDestination.id !== context.workspace.id ||
    initialDestination.directory !== context.workspace.directory ||
    !isDeepStrictEqual(initialDestination.binding, binding)
  )
    throw new PendingHostTaskError('pending_host_task_ownership_changed');
  const hostReservation = freezePendingHostTaskData(
    structuredClone(initialDestination.hostReservation),
  );
  const assertOriginalLabels = () => {
    context.signal.throwIfAborted();
    const current = destination();
    if (
      !current ||
      current.id !== initialDestination.id ||
      current.directory !== context.workspace.directory ||
      !isDeepStrictEqual(current.hostReservation, hostReservation) ||
      !isDeepStrictEqual(current.binding, binding) ||
      !isDeepStrictEqual(context.session.accountBinding, binding) ||
      !isDeepStrictEqual(
        owners.events.getSessionRuntimeBinding(context.conversationId),
        runtimeBinding,
      )
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
  };
  const assertOriginal = () => {
    synchronous(() => context.assertCurrentSync());
    assertOriginalLabels();
  };
  assertOriginal();
  await context.assertCurrent();
  assertOriginal();
  const id = localRepositoryPreparationId({
    conversationId: context.conversationId,
    workspaceId: context.workspace.id,
    path: sourceIdentity,
    base: input.base,
    ...(input.newCheckout ? { generation: context.nativeTarget.commandId } : {}),
  });
  const request = freezePendingHostTaskData(
    PendingHostTaskRequestSchema.parse({
      id,
      binding,
      runtimeBinding,
      conversationId: context.conversationId,
      runtimeId: context.runtimeId,
      nativeTarget: context.nativeTarget,
      prepareCallId: context.callId,
      requestHash: context.requestHash,
      taskRoot: hostReservation.taskRoot,
    }),
  );
  const qualified = await owners.qualifySource(
    sourceIdentity,
    context,
    Object.freeze({
      workspaceId: id,
      sourcePath: sourceIdentity,
      taskRoot: request.taskRoot,
      base: input.base,
      source: sourceIntent,
    }),
  );
  assertOriginal();
  if (
    !qualified ||
    typeof qualified.assertCurrentSync !== 'function' ||
    typeof qualified.assertCurrent !== 'function'
  )
    throw new PendingHostTaskError('pending_host_task_access_required');
  const source = freezePendingHostTaskData(structuredClone(qualified.source));
  const anchorsSha256 = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(qualified.anchorsSha256);
  const referenceCoverage = z
    .literal('preparation-head-and-namespace-v1')
    .parse(qualified.referenceCoverage);
  const allocationFacts = qualified.allocationFacts;
  const originalWitness = () => {
    const descriptor = Object.getOwnPropertyDescriptor(qualified, 'publicationPackedRefs');
    if (!descriptor || !('value' in descriptor))
      throw new PendingHostTaskError('pending_host_task_access_required');
    return retainPreparationPackedRefs(descriptor.value);
  };
  const publicationPackedRefs = originalWitness();
  const allocationFactsSha256 = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(qualified.allocationFactsSha256);
  if (
    sourceIntent.kind === 'existing'
      ? source.path !== sourceIntent.path
      : !isDeepStrictEqual(allocationFacts.sourceIntent, sourceIntent)
  )
    throw new PendingHostTaskError('pending_host_task_ownership_changed');
  const assertSourceLabels = () => {
    if (preparationSourceIncludesContext(qualified, context)) {
      // This exact factory assertion already includes the original context and
      // read ceiling. Check the remaining labels once, without another native
      // admission/database walk around an immutable pure assertion.
      synchronous(() => qualified.assertCurrentSync());
      assertOriginalLabels();
    } else {
      assertOriginal();
      synchronous(() => qualified.assertCurrentSync());
      assertOriginal();
    }
    if (
      qualified.anchorsSha256 !== anchorsSha256 ||
      qualified.referenceCoverage !== referenceCoverage ||
      qualified.allocationFacts !== allocationFacts ||
      originalWitness() !== publicationPackedRefs ||
      qualified.allocationFactsSha256 !== allocationFactsSha256 ||
      !isDeepStrictEqual(qualified.source, source)
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
  };
  synchronous(() => qualified.assertCurrentSync());
  assertSourceLabels();
  const selected = await owners.workspaces.selectQualifiedExistingLocalRepository(
    {
      request,
      oldWorkspace: context.workspace,
      source: qualified,
      assertCurrentSync: assertSourceLabels,
    },
    context.signal,
  );
  assertSourceLabels();
  const originalRecord = owners.workspaces.get(selected.id);
  if (
    !originalRecord.localSource ||
    originalRecord.localSource.selection !== 'existing' ||
    originalRecord.localSource.path !== source.path ||
    originalRecord.localSource.commonDirectory !== source.commonDirectory ||
    !isDeepStrictEqual(originalRecord.localSource.root, source.root) ||
    !isDeepStrictEqual(originalRecord.localSource.commonRoot, source.commonRoot) ||
    !isDeepStrictEqual(originalRecord.ordinaryPreparation?.runtimeBinding, runtimeBinding) ||
    !originalRecord.sourceDigest ||
    !isDeepStrictEqual(originalRecord.qualifiedLocalPreparation, {
      version: 1,
      request,
      oldWorkspace: context.workspace,
      allocationFacts,
      allocationFactsSha256,
    })
  )
    throw new PendingHostTaskError('pending_host_task_ownership_changed');
  const baseScope = {
    kind: 'local-repository-worktree' as const,
    workspaceId: id,
    featureBranch: originalRecord.featureBranch,
    baseOid: originalRecord.baseOid,
    source: {
      path: source.path,
      gitDirectory: source.gitDirectory,
      commonDirectory: source.commonDirectory,
    },
    task: {
      taskRoot: request.taskRoot,
      directory: join(request.taskRoot, `repo-${id}`),
      adminBasename: `repo-${id}`,
    },
  };
  const taskGit =
    allocationFacts.layout === 'standalone'
      ? join(request.taskRoot, `repo-${id}`, '.git')
      : undefined;
  const branchRef = join(
    taskGit ?? source.commonDirectory,
    'refs',
    'heads',
    originalRecord.featureBranch,
  );
  const scope = freezePendingHostTaskData(
    PendingHostTaskDecisionScopeSchema.parse({
      version: 1,
      ...(taskGit ? { layout: 'standalone' } : {}),
      oldWorkspace: context.workspace,
      create: { ...baseScope, intent: 'create' },
      use: { ...baseScope, intent: 'use' },
      sourceIdentity: originalRecord.localSource,
      taskRootIdentity: hostReservation.rootIdentity,
      sourceDigest: originalRecord.sourceDigest,
      anchorsSha256,
      referenceCoverage,
      allocationFactsSha256,
      sourceGitEffects: {
        administrationDirectory: taskGit ?? join(source.commonDirectory, 'worktrees', `repo-${id}`),
        branchReference: branchRef,
        branchReferenceLock: branchRef + '.lock',
        branchLog: join(
          taskGit ?? source.commonDirectory,
          'logs',
          'refs',
          'heads',
          originalRecord.featureBranch,
        ),
      },
    }),
  );
  const payload = pendingHostTaskDecisionPayload(request, scope);
  const payloadHash = pendingHostTaskDecisionHash(payload);
  let observedReadDeadline: number | undefined;
  const assertCurrentSync = () => {
    assertSourceLabels();
    const record = owners.workspaces.get(id);
    if (
      record.state !== 'ready' ||
      record.hostReservation ||
      record.sourceReleased ||
      record.featureBranch !== originalRecord.featureBranch ||
      record.baseOid !== originalRecord.baseOid ||
      record.sourceDigest !== originalRecord.sourceDigest ||
      !isDeepStrictEqual(record.localSource, originalRecord.localSource) ||
      !isDeepStrictEqual(
        record.qualifiedLocalPreparation,
        originalRecord.qualifiedLocalPreparation,
      ) ||
      !isDeepStrictEqual(record.binding, binding) ||
      !isDeepStrictEqual(record.ordinaryPreparation, originalRecord.ordinaryPreparation)
    )
      throw new PendingHostTaskError('pending_host_task_ownership_changed');
  };
  const owner: PendingHostTaskDecisionOwner = {
    context,
    assertCurrentSync,
    async assertCurrent() {
      assertCurrentSync();
      // The original factory source performs this exact context's full gate at
      // its physical read boundaries. Generic/borrowed sources retain both
      // independent proofs; matching methods or copied data cannot coalesce it.
      if (!preparationSourceIncludesContext(qualified, context)) {
        await context.assertCurrent();
        assertCurrentSync();
      }
      await qualified.assertCurrent(
        observedReadDeadline === undefined
          ? undefined
          : Object.freeze({ deadline: observedReadDeadline }),
      );
      assertCurrentSync();
      // The ORIGINAL context's full async admission/physical-owner fence and
      // the exact source capability own these validations. Legacy status/source
      // inspection cannot substitute for either current authority.
    },
  };
  Object.defineProperty(owner, 'publicationPackedRefs', { value: publicationPackedRefs });
  Object.freeze(owner);
  const originalOwnerCurrent = owner.assertCurrentSync;
  const nativeApproval = Object.freeze({
    allowSessionScope: false,
    assertCurrentSync: Object.freeze(() => {
      if (owner.assertCurrentSync !== originalOwnerCurrent)
        throw new PendingHostTaskError('pending_host_task_authority_required');
      synchronous(() => Reflect.apply(originalOwnerCurrent, owner, []));
      if (owner.assertCurrentSync !== originalOwnerCurrent)
        throw new PendingHostTaskError('pending_host_task_authority_required');
    }),
  });
  // Selection just performed the fresh source proof at its retained-row return
  // or allocation CAS. Only bound immutable descriptor assembly intervenes;
  // the next source proof belongs to the actual approval boundary.
  owner.assertCurrentSync();
  let approvalStarted = false;
  return Object.freeze({
    request,
    scope,
    payload,
    owner,
    allocationFacts,
    allocationFactsSha256,
    publicationPackedRefs,
    objectSource: qualified.objectSource,
    async materialize(objects?: LocalRepositoryPreparationObjectData) {
      owner.assertCurrentSync();
      const operation = owners.workspaces.beginPendingHostTaskDecisionMaterialization(
        request,
        owner,
      );
      return owners.workspaces.materializeQualifiedPendingHostTask(request, operation, objects);
    },
    async approve(): Promise<PendingHostTaskDecision> {
      owner.assertCurrentSync();
      if (approvalStarted) throw new PendingHostTaskError('pending_host_task_uncertain');
      approvalStarted = true;
      await owner.assertCurrent();
      let observed: PendingHostTaskDecision | undefined;
      const expireObserved = (cause?: unknown) => {
        context.signal.throwIfAborted();
        if (observed && observed.evidence.expiresAt <= Date.now()) {
          owners.workspaces.retainLocalRepositoryApprovalExpiry(request, owner);
          throw new ApprovalExpiredError(cause === undefined ? undefined : { cause });
        }
      };
      const result = await buildPermissionHandler(context.clientId, owners.registry)(
        context.toolName,
        payload,
        {
          signal: context.signal,
          nativeApproval,
          toolUseID: context.callId,
          forcePrompt: true,
          allowSessionGrant: false,
          rememberSessionGrant: false,
          approvalScope: 'request',
          onDecision(evidence) {
            owner.assertCurrentSync();
            const originalEvidence = PendingHostTaskDecisionEvidenceSchema.parse(evidence);
            observedReadDeadline = Math.min(
              observedReadDeadline ?? Number.POSITIVE_INFINITY,
              originalEvidence.expiresAt,
            );
            const retained: unknown = owners.workspaces.retainPendingHostTaskDecisionObservation(
              request,
              scope,
              originalEvidence,
              owner,
            );
            if (retained && typeof retained === 'object' && 'then' in retained) {
              void Promise.resolve(retained).catch(() => {});
              throw new PendingHostTaskError('pending_host_task_authority_required');
            }
            observed = PendingHostTaskDecisionSchema.parse(retained);
          },
        },
      );
      // A human approval wait can last minutes: nothing checked before it is
      // reused after it, even within this one request.
      invalidateWorkspaceChecks();
      owner.assertCurrentSync();
      if (result.failure?.code === 'approval_expired') {
        owners.workspaces.retainLocalRepositoryApprovalExpiry(request, owner);
        throwIfApprovalExpired(result);
      }
      if (
        result.behavior !== 'allow' ||
        result.decisionClassification !== 'user_temporary' ||
        !observed ||
        !isDeepStrictEqual(result.updatedInput, payload) ||
        pendingHostTaskDecisionHash(result.updatedInput) !== payloadHash
      )
        throw new PendingHostTaskError('pending_host_task_authority_required');
      expireObserved();
      try {
        await owner.assertCurrent();
        expireObserved();
        owner.assertCurrentSync();
        return owners.workspaces.finalizePendingHostTaskDecision(
          request,
          scope,
          observed.evidence,
          owner,
        );
      } catch (error) {
        expireObserved(error);
        throw error;
      }
    },
  });
}
