import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  getPendingTelosSourceReview,
  resolveReviewedTelosSourcePermission,
  capturePendingTelosSourceReviewCurrent,
  resolvePending,
} from '@mitzo/harness';
import {
  TelosOutcomeProposalSchema,
  TelosSourcePermissionPreviewRequestSchema,
  TelosSourcePermissionApproveRequestSchema,
  TelosSourcePermissionReviewSchema,
  TelosSourceMaterialPageRequestSchema,
  TelosSourceMaterialPageSchema,
  type TelosSourceMaterialCursor,
  TelosSourcePermissionReceiptSchema,
  type TelosSourcePermissionOperation,
  type TelosSourcePermissionPreviewRequest,
  type TelosOutcomeCreation,
  type TelosSourcePermissionReview,
  type TelosWorkCommandReceipt,
  TelosOutcomeRevisionRequestSchema,
  TelosOutcomeRevisionReceiptSchema,
  type TelosReviewedSaveReconciliation,
  TelosReviewedSaveStatusViewSchema,
} from '@mitzo/protocol';
import { TelosWorkError, type TelosWorkActor, type TelosWorkStore } from './telos-work-store.js';
import { TelosSourceCapture, reviewedCreationIdentity } from './telos-source-capture.js';
import { createTelosConversationSource } from './telos-conversation-source.js';
import {
  TelosSourceApprovalStore,
  sourceApprovalHash,
  type RetainedTelosSourceApproval,
} from './telos-source-approval-store.js';
import type { TelosArtifactStore } from './telos-artifact-store.js';
import type { EventStore } from './event-store.js';
import type { TaskStore } from './task-store.js';
import {
  captureNativeTelosWorkerMaterials,
  type NativeTelosWorkerMaterialScope,
  type NativeTelosWorkerMaterialOwners,
} from './native-telos-worker-materials.js';

const adopt = z.strictObject({ itemId: z.string().min(1).max(200) });
/** Suggest only public text already qualified by the source owner. Saving still
 * requires a compiled preview and the operator's explicit approval. */
function latestExchange(
  messages: Pick<
    TelosSourcePermissionReview['messages'][number],
    'author' | 'messageId' | 'blocks' | 'unavailableReason'
  >[],
): string[] {
  const eligible = messages.filter(
    (message) => !message.unavailableReason && message.blocks.some((block) => block.content.trim()),
  );
  const lastUser = eligible.map((message) => message.author).lastIndexOf('operator');
  const start =
    lastUser < 0
      ? Math.max(0, eligible.length - 1)
      : lastUser === eligible.length - 1 &&
          lastUser > 0 &&
          eligible[lastUser - 1].author !== 'operator'
        ? lastUser - 1
        : lastUser;
  return eligible.slice(start).map((message) => message.messageId);
}
/** Where an unexpected save failure stopped. The visible message is fixed per
 * stage; the private cause stays on the error for the route's sanitized log. */
export type TelosSourceSaveStage =
  'prepare' | 'canonical_create' | 'source_capture' | 'source_attach';
const SAVE_UNCERTAIN_MESSAGE: Record<TelosSourceSaveStage, string> = {
  /** Adoption: the item already existed; nothing is created. */
  source_attach:
    'Source save uncertain: attaching the reviewed source to the existing item is unconfirmed. Retry the exact original reviewed request to finish it.',
  prepare:
    'Source save uncertain: it stopped before creating the outcome. Retry the exact original reviewed request, or dismiss it.',
  canonical_create:
    'Source save uncertain: outcome creation is unconfirmed. Retry the exact original reviewed request to recover its receipt.',
  source_capture:
    'Source save uncertain: the outcome was created, but attaching its reviewed source is unconfirmed. Retry the exact original reviewed request to finish it.',
};
export class TelosSourceSaveUncertainError extends Error {
  readonly stage: TelosSourceSaveStage;
  constructor(options?: ErrorOptions & { stage?: TelosSourceSaveStage }) {
    const { stage = 'canonical_create', ...rest } = options ?? {};
    super(SAVE_UNCERTAIN_MESSAGE[stage], rest);
    this.stage = stage;
  }
}
/** The capture owner's exact command input for one retained reviewed save. */
function reviewedCaptureInput(record: RetainedTelosSourceApproval) {
  const { input, operation, proof } = record;
  return {
    requestId: sourceApprovalHash([proof.permId, proof.toolUseId, input.requestId]),
    selection: {
      ...input.selection,
      requestId: input.requestId,
      expectedMembershipRevision: 0,
      sourceConversationId: input.sessionId,
      purpose:
        operation.kind === 'create'
          ? 'Create reviewed Telos outcome'
          : 'Adopt reviewed Telos source',
      joiningBrief: '',
    },
    previewSha256: input.previewSha256,
  };
}
/** Read-only reconciliation of one retained save through its actual owners.
 * not_created is reported only after the durable dismissal fence, because
 * canonical creation re-checks that fence inside its write transaction. */
export function reconcileReviewedSave(
  record: RetainedTelosSourceApproval,
  owners: { store: TelosSourceApprovalStore; work: Pick<TelosWorkStore, 'sourceCreationOutcome'> },
  actor: TelosWorkActor,
): TelosReviewedSaveReconciliation {
  const dismissed = owners.store.dismissed(record.id);
  if (record.receipt)
    return { saveStatus: 'completed', itemId: record.receipt.receipt.work.itemId };
  if (record.operation.kind !== 'create')
    return { saveStatus: 'unconfirmed', itemId: record.operation.itemId };
  const { input, inputHash } = reviewedCreationIdentity({
    ...reviewedCaptureInput(record),
    outcome: record.operation.outcome,
  });
  const creation = owners.work.sourceCreationOutcome(input.requestId, inputHash, actor);
  const canonical = owners.store.canonical(record.id);
  const itemId = canonical?.item.id ?? creation?.itemId ?? undefined;
  if (canonical && creation?.itemId && creation.itemId !== canonical.item.id)
    throw Error('Reviewed save canonical identity differs between owners');
  if (itemId)
    return { saveStatus: creation?.sourceSaved ? 'completed' : 'outcome_created', itemId };
  return { saveStatus: dismissed ? 'not_created' : 'unconfirmed' };
}
export class TelosSourceApproval {
  readonly capture: TelosSourceCapture;
  constructor(
    private readonly options: {
      events: EventStore;
      work: TelosWorkStore;
      artifacts: TelosArtifactStore;
      store: TelosSourceApprovalStore;
      tasks?: Pick<TaskStore, 'get' | 'getTelosExecutionBinding'>;
      repositoryWorkspaces?: NativeTelosWorkerMaterialOwners['repositoryWorkspaces'];
      /** Current interactive authority supplied only by the authenticated host. */
      assertAuthorized?(): void;
      createOutcome(
        input: TelosOutcomeCreation,
        assertCurrentSync: () => void,
      ): Promise<{ itemId: string; receipt?: unknown }>;
    },
  ) {
    this.capture = new TelosSourceCapture({
      ...options,
      authorizeSource: (actor, id) => actor.kind === 'operator' && !!options.events.getSession(id),
      authorizeArtifact: (actor, id) =>
        actor.kind === 'operator' && options.artifacts.userUploadAllowed(id),
    });
  }
  private operator(actor: TelosWorkActor) {
    this.options.assertAuthorized?.();
    if (actor.kind !== 'operator' || !actor.id.trim())
      throw new TelosWorkError('unauthorized', 'Interactive operator authority required');
    return 'operator:' + actor.id;
  }
  private pending(permId: string, sessionId: string, actor: TelosWorkActor) {
    const proof = getPendingTelosSourceReview(permId, sessionId);
    if (!proof)
      throw new TelosWorkError(
        'conflict',
        'Source approval expired or conversation permissions changed',
      );
    this.pendingCurrent(proof, actor)();
    return proof;
  }
  private pendingCurrent(
    proof: Parameters<typeof capturePendingTelosSourceReviewCurrent>[0],
    actor: TelosWorkActor,
    requireNative = false,
  ) {
    const fence =
      actor.kind === 'operator'
        ? capturePendingTelosSourceReviewCurrent(proof, actor.id)
        : undefined;
    return Object.freeze(
      Object.assign(
        () => {
          this.operator(actor);
          if (!fence || (requireNative && !fence.requiresLiveNativeCall))
            throw new TelosWorkError(
              'unauthorized',
              'Original reviewed source invocation is unavailable',
            );
          let result: unknown;
          try {
            result = fence();
          } catch {
            throw new TelosWorkError(
              'conflict',
              'Original reviewed source invocation expired or changed; review again',
            );
          }
          if (result !== undefined) {
            void Promise.resolve(result).catch(() => {});
            throw new TelosWorkError(
              'unauthorized',
              'Synchronous source invocation authority required',
            );
          }
        },
        { requiresLiveNativeCall: fence?.requiresLiveNativeCall === true },
      ),
    );
  }
  private resume(record: RetainedTelosSourceApproval) {
    const pending = getPendingTelosSourceReview(record.proof.permId, record.proof.sessionId);
    if (
      pending &&
      pending.toolName === record.proof.toolName &&
      pending.toolUseId === record.proof.toolUseId &&
      isDeepStrictEqual(pending.toolInput, record.proof.toolInput)
    )
      resolveReviewedTelosSourcePermission(pending, record.id);
  }
  private complete(record: RetainedTelosSourceApproval, receipt: TelosWorkCommandReceipt) {
    const source = receipt.work.sources.find(
      (source) =>
        source.artifacts.at(-1)?.sha256 === record.input.previewSha256 &&
        source.source?.namespace === 'mitzo' &&
        source.source.conversationId === record.input.sessionId,
    );
    if (!source) throw new Error('Saved reviewed source receipt unavailable');
    const canonicalCreation =
      record.operation.kind === 'create' ? this.options.store.canonical(record.id) : null;
    if (
      record.operation.kind === 'create' &&
      (!canonicalCreation || canonicalCreation.item.id !== receipt.work.itemId)
    )
      throw new Error('Actual canonical creation receipt unavailable');
    const result = TelosSourcePermissionReceiptSchema.parse({
      permId: record.proof.permId,
      sessionId: record.input.sessionId,
      receipt,
      sourceSnapshotId: source.snapshotId,
      canonicalCreation,
    });
    this.options.store.complete(record.id, result);
    record.receipt = result;
    return result;
  }
  private reconcileCompletedCreation(record: RetainedTelosSourceApproval, actor: TelosWorkActor) {
    this.operator(actor);
    if (record.receipt || record.operation.kind !== 'create') return;
    const receipt = this.capture.completedCreation(
      { ...reviewedCaptureInput(record), outcome: record.operation.outcome },
      actor,
    );
    if (receipt) {
      this.complete(record, receipt);
      this.resume(record);
    }
  }
  private operation(
    proof: ReturnType<TelosSourceApproval['pending']>,
    actor: TelosWorkActor,
  ): TelosSourcePermissionOperation {
    const name = proof.toolName.replace(/^mcp__telos__/, '');
    if (name === 'TelosCreateOutcome')
      return { kind: 'create', outcome: TelosOutcomeProposalSchema.parse(proof.toolInput) };
    if (name === 'TelosAdoptSource') {
      const input = adopt.parse(proof.toolInput);
      return {
        kind: 'adopt',
        itemId: input.itemId,
        expectedRevision: this.options.work.read(input.itemId, actor).revision,
      };
    }
    throw new TelosWorkError('invalid', 'Unsupported reviewed source operation');
  }
  private materialScope(
    proof: ReturnType<TelosSourceApproval['pending']>,
    operation: TelosSourcePermissionOperation,
    actor: TelosWorkActor,
  ) {
    const fence = this.pendingCurrent(proof, actor);
    if (!fence.requiresLiveNativeCall || operation.kind !== 'adopt') return undefined;
    return captureNativeTelosWorkerMaterials({
      ...this.options,
      conversationId: proof.sessionId,
      itemId: operation.itemId,
      pendingIdentity: { proof, operation },
      assertCurrent: fence,
    });
  }
  private checkMaterialScope(
    scope: NativeTelosWorkerMaterialScope | undefined,
    input: { materialScopeSha256?: string },
  ) {
    if (scope && scope.sha256 !== input.materialScopeSha256)
      throw new TelosWorkError('conflict', 'Source material scope changed; review again');
  }
  private preparedMaterialCurrent(record: RetainedTelosSourceApproval, actor: TelosWorkActor) {
    if (record.receipt || !record.requiresLiveNativeCall) return;
    const current = this.pendingCurrent(record.proof, actor, true);
    const scope = this.materialScope(record.proof, record.operation, actor);
    this.checkMaterialScope(scope, record.input);
    if (scope && record.preview.packet.materialScopeSha256 !== scope.sha256)
      throw new TelosWorkError('conflict', 'Prepared source material scope changed; review again');
    return () => {
      current();
      scope?.assertCurrent();
      for (const pin of record.preview.packet.context.artifacts) scope?.assertPin(pin);
    };
  }
  /** Feedback ends only the original pending proposal. It never authorizes a
   * canonical save or resumes a prepared/uncertain creation attempt. */
  async requestChanges(permId: string, raw: unknown, actor: TelosWorkActor) {
    const actorId = this.operator(actor);
    const input = TelosOutcomeRevisionRequestSchema.parse(raw);
    let record = this.options.store.revision(permId, input.sessionId, actorId, input);
    if (record?.delivered) return record.receipt;
    // Receipt recovery is an authenticated read of the exact retained request.
    // A consumed, expired or revoked invocation cannot authorize redelivery, and
    // its absence alone cannot prove whether the agent received the feedback.
    if (record && !getPendingTelosSourceReview(permId, input.sessionId))
      return { ...record.receipt, deliveryStatus: 'unconfirmed' as const };
    const proof = this.pending(permId, input.sessionId, actor);
    const current = this.pendingCurrent(proof, actor);
    const operation = this.operation(proof, actor);
    if (
      operation.kind !== 'create' ||
      proof.toolUseId !== input.toolUseId ||
      sourceApprovalHash(operation) !== input.proposalSha256 ||
      (record && !isDeepStrictEqual(record.proof, proof))
    )
      throw new TelosWorkError('conflict', 'Original outcome proposal changed; review again');
    current();
    record ??= this.options.store.prepareRevision(
      proof,
      actorId,
      input,
      TelosOutcomeRevisionReceiptSchema.parse({
        ...input,
        kind: 'telos_outcome_changes_requested',
        permId,
        originalOutcome: operation.outcome,
        nextAction:
          'Revise the original outcome using this feedback, then call TelosCreateOutcome again for fresh approval. No outcome was created.',
      }),
    );
    current();
    if (!resolvePending(permId, 'deny', undefined, input.sessionId, JSON.stringify(record.receipt)))
      throw new TelosWorkError(
        'conflict',
        'Feedback retained but delivery to the original agent is unconfirmed',
      );
    this.options.store.revisionDelivered(permId);
    return record.receipt;
  }
  /** The stage a failure would interrupt before this attempt reaches the creator.
   * A prior attempt may already have created the item without its acknowledgement
   * being observed, so the capture owner is consulted, not only the observed receipt.
   * If that read fails, use the neutral canonical_create wording. */
  private initialSaveStage(
    record: RetainedTelosSourceApproval,
    actor: TelosWorkActor,
  ): TelosSourceSaveStage {
    if (record.operation.kind === 'adopt') return 'source_attach';
    try {
      return reconcileReviewedSave(record, this.options, actor).itemId
        ? 'source_capture'
        : 'prepare';
    } catch {
      // Expected fallback: the actual save attempt below reports any store failure.
      return 'canonical_create';
    }
  }
  /** Content-free status of one retained save by its original permId. It needs
   * only the owning operator, so it remains available after dismissal and after
   * the original invocation's authority ended. It never writes or resumes. */
  saveStatus(permId: string, sessionId: string, actor: TelosWorkActor) {
    const actorId = this.operator(actor);
    const retained = this.options.store.lookup(permId, sessionId, actorId);
    if (!retained) throw new TelosWorkError('not_found', 'No reviewed save was started');
    return TelosReviewedSaveStatusViewSchema.parse({
      permId,
      sessionId,
      toolUseId: retained.proof.toolUseId,
      operation: retained.operation.kind,
      dismissed: this.options.store.dismissed(retained.id),
      reconciliation: reconcileReviewedSave(retained, this.options, actor),
    });
  }
  async review(
    permId: string,
    sessionId: string,
    actor: TelosWorkActor,
    afterSequence = 0,
    beforeSequence?: number,
  ) {
    const actorId = this.operator(actor),
      retained = this.options.store.lookup(permId, sessionId, actorId);
    if (retained) {
      this.reconcileCompletedCreation(retained, actor);
      // Retained source content keeps its original read checks, dismissed or
      // not. saveStatus() is the content-free read for a dismissed save.
      this.preparedMaterialCurrent(retained, actor)?.();
      const dismissed = this.options.store.dismissed(retained.id);
      const reconciliation = reconcileReviewedSave(retained, this.options, actor);
      const { preview, input, proof, operation, receipt } = retained;
      return TelosSourcePermissionReviewSchema.parse({
        permId,
        sessionId,
        toolUseId: proof.toolUseId,
        expiresAt: proof.expiresAt,
        proposalSha256: input.proposalSha256,
        ...(input.materialScopeSha256 ? { materialScopeSha256: input.materialScopeSha256 } : {}),
        operation,
        source: {
          conversationId: sessionId,
          title: preview.packet.sourceTitle,
          boundary: preview.packet.context.boundary,
        },
        messages: [],
        artifacts: [],
        artifactCursor: null,
        artifactsHasMore: false,
        cursor: preview.packet.context.boundary.sequence,
        hasMore: false,
        recovery: {
          requestId: input.requestId,
          proposalSha256: input.proposalSha256,
          selection: input.selection,
          previewSha256: input.previewSha256,
          preview,
          receipt,
          reconciliation,
          dismissed,
        },
      });
    }
    const proof = this.pending(permId, sessionId, actor),
      assertReviewCurrent = this.pendingCurrent(proof, actor),
      operation = this.operation(proof, actor);
    const materialScope = this.materialScope(proof, operation, actor);
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0)
      throw new TelosWorkError('invalid', 'Invalid source cursor');
    const anchors = this.options.events.getSymposiumPerspectiveEvents(
      sessionId,
      afterSequence,
      51,
      beforeSequence,
    );
    const rawPage = beforeSequence === undefined ? anchors.slice(0, 50) : anchors.slice(-50);
    const page = rawPage.filter((e) => e.type === 'user_message' || e.type === 'message_end');
    const cursor = rawPage.at(-1)?.seq ?? afterSequence;
    const source = createTelosConversationSource({
      events: this.options.events,
      artifacts: this.options.artifacts,
      authorize: () => true,
      authorizeArtifact: (_pin, id) => this.options.artifacts.userUploadAllowed(id),
      assertArtifact: materialScope?.assertPin,
      assertCurrent: materialScope?.assertCurrent,
    });
    const messages = [];
    for (const event of page) {
      const messageId = event.payload.messageId;
      if (typeof messageId !== 'string')
        throw new TelosWorkError('invalid', 'Original message identity unavailable');
      const selection = {
        requestId: '00000000-0000-4000-8000-000000000001',
        expectedMembershipRevision: 0,
        sourceConversationId: sessionId,
        boundary: { sequence: event.seq, messageId },
        mode: 'selected',
        messageIds: [messageId],
        artifacts: [],
        purpose: 'Review source',
        joiningBrief: '',
      };
      const opened = await source.openConversation(selection, true);
      assertReviewCurrent();
      this.operator(actor);
      if (!isDeepStrictEqual(this.pending(permId, sessionId, actor), proof))
        throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
      const message = opened.publicMessages.find((message) => message.messageId === messageId);
      if (!message) continue;
      messages.push({
        ...message,
        attribution: opened.attributions[messageId],
        unavailableReason: opened.unavailable[messageId] ?? null,
      });
    }
    if (!isDeepStrictEqual(this.pending(permId, sessionId, actor), proof))
      throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
    const materialPage = this.discoverMaterials(sessionId, undefined, materialScope);
    if (!isDeepStrictEqual(this.pending(permId, sessionId, actor), proof))
      throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
    assertReviewCurrent();
    materialScope?.assertCurrent();
    this.operator(actor);
    return TelosSourcePermissionReviewSchema.parse({
      permId,
      sessionId,
      toolUseId: proof.toolUseId,
      expiresAt: proof.expiresAt,
      proposalSha256: sourceApprovalHash(operation),
      ...(materialScope ? { materialScopeSha256: materialScope.sha256 } : {}),
      operation,
      source: {
        conversationId: sessionId,
        title: this.options.events.getSession(sessionId)?.summary ?? null,
        boundary: {
          sequence: messages.at(-1)?.sequence ?? 0,
          messageId: messages.at(-1)?.messageId ?? null,
        },
      },
      messages,
      artifacts: materialPage.artifacts,
      artifactCursor: materialPage.cursor,
      artifactsHasMore: materialPage.hasMore,
      cursor,
      hasMore: anchors.length > 50,
      ...(beforeSequence !== undefined && rawPage.length ? { earlierCursor: rawPage[0].seq } : {}),
      ...(beforeSequence === Number.MAX_SAFE_INTEGER && operation.kind === 'create'
        ? { suggestedMessageIds: latestExchange(messages) }
        : {}),
    });
  }
  private discoverMaterials(
    sessionId: string,
    after?: TelosSourceMaterialCursor,
    scope?: NativeTelosWorkerMaterialScope,
  ) {
    const source = this.options.events.getSession(sessionId);
    if (!source || source.isHidden || source.conversationSource === 'external_import')
      throw new TelosWorkError('conflict', 'Original source is unavailable');
    scope?.assertCurrent();
    if (after && after.scopeSha256 !== scope?.sha256)
      throw new TelosWorkError('conflict', 'Source material page scope changed; review again');
    const page = this.options.artifacts.sourceMaterialPage(sessionId, after, scope?.workerPins);
    scope?.assertCurrent();
    return {
      ...page,
      ...(scope
        ? {
            materialScopeSha256: scope.sha256,
            cursor: page.cursor ? { ...page.cursor, scopeSha256: scope.sha256 } : null,
          }
        : {}),
      artifacts: page.artifacts.map((a) => ({
        artifactId: a.id,
        revision: a.revision,
        sha256: a.sha256,
        title: a.title,
        filename: a.filename,
        sizeBytes: a.size,
        createdAt: a.createdAt,
        sessionId: a.sessionId,
        ...(scope && a.sessionId !== sessionId
          ? { workerOutput: { itemId: a.itemId, title: scope.childTitle ?? a.itemId } }
          : {}),
      })),
    };
  }
  materials(permId: string, raw: unknown, actor: TelosWorkActor) {
    const actorId = this.operator(actor);
    const input = TelosSourceMaterialPageRequestSchema.parse(raw);
    const retained = this.options.store.lookup(permId, input.sessionId, actorId);
    if (retained) {
      if (
        retained.proof.toolUseId !== input.toolUseId ||
        retained.input.proposalSha256 !== input.proposalSha256
      )
        throw new TelosWorkError('conflict', 'Original reviewed source approval changed');
      this.preparedMaterialCurrent(retained, actor)?.();
      this.operator(actor);
      return TelosSourceMaterialPageSchema.parse({
        permId,
        sessionId: input.sessionId,
        toolUseId: input.toolUseId,
        proposalSha256: input.proposalSha256,
        artifacts: [],
        cursor: null,
        hasMore: false,
      });
    }
    const proof = this.pending(permId, input.sessionId, actor);
    const operation = this.operation(proof, actor);
    if (
      proof.toolUseId !== input.toolUseId ||
      sourceApprovalHash(operation) !== input.proposalSha256
    )
      throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
    const scope = this.materialScope(proof, operation, actor);
    const page = this.discoverMaterials(input.sessionId, input.after, scope);
    if (!isDeepStrictEqual(this.pending(permId, input.sessionId, actor), proof))
      throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
    this.operator(actor);
    return TelosSourceMaterialPageSchema.parse({
      permId,
      sessionId: input.sessionId,
      toolUseId: proof.toolUseId,
      proposalSha256: input.proposalSha256,
      ...page,
    });
  }
  private async compile(
    permId: string,
    input: TelosSourcePermissionPreviewRequest,
    actor: TelosWorkActor,
  ) {
    this.operator(actor);
    const proof = this.pending(permId, input.sessionId, actor),
      pendingCurrent = this.pendingCurrent(proof, actor),
      operation = this.operation(proof, actor);
    const materialScope = this.materialScope(proof, operation, actor);
    this.checkMaterialScope(materialScope, input);
    const assertCurrent = Object.freeze(
      Object.assign(
        () => {
          pendingCurrent();
          materialScope?.assertCurrent();
          for (const pin of input.selection.artifacts) materialScope?.assertPin(pin);
        },
        { requiresLiveNativeCall: pendingCurrent.requiresLiveNativeCall },
      ),
    );
    assertCurrent();
    if (sourceApprovalHash(operation) !== input.proposalSha256)
      throw new TelosWorkError('conflict', 'Pending proposal or target item changed; review again');
    const selection = {
      ...input.selection,
      requestId: input.requestId,
      expectedMembershipRevision: 0,
      sourceConversationId: input.sessionId,
      purpose:
        operation.kind === 'create'
          ? 'Create reviewed Telos outcome'
          : 'Adopt reviewed Telos source',
      joiningBrief: '',
    };
    const requestId = sourceApprovalHash([permId, proof.toolUseId, input.requestId]);
    const preview =
      operation.kind === 'create'
        ? await this.capture.previewNew({ requestId, outcome: operation.outcome, selection }, actor)
        : await this.capture.preview({ itemId: operation.itemId, selection }, actor, materialScope);
    this.operator(actor);
    if (operation.kind === 'adopt' && preview.packet.workRevision !== operation.expectedRevision)
      throw new TelosWorkError('conflict', 'Target item changed; review again');
    if (!isDeepStrictEqual(this.pending(permId, input.sessionId, actor), proof))
      throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
    assertCurrent();
    for (const pin of preview.packet.context.artifacts) materialScope?.assertPin(pin);
    return { proof, operation, requestId, selection, preview, assertCurrent };
  }
  async preview(permId: string, raw: unknown, actor: TelosWorkActor) {
    const input = TelosSourcePermissionPreviewRequestSchema.parse(raw),
      retained = this.options.store.lookup(permId, input.sessionId, this.operator(actor));
    if (retained) {
      if (
        !isDeepStrictEqual(
          { ...input, previewSha256: retained.input.previewSha256 },
          retained.input,
        )
      )
        throw new TelosWorkError('conflict', 'Retry the exact original reviewed source request');
      this.reconcileCompletedCreation(retained, actor);
      this.preparedMaterialCurrent(retained, actor)?.();
      return {
        permId,
        sessionId: input.sessionId,
        requestId: input.requestId,
        proposalSha256: input.proposalSha256,
        preview: retained.preview,
      };
    }
    const compiled = await this.compile(permId, input, actor);
    compiled.assertCurrent();
    if (!isDeepStrictEqual(this.pending(permId, input.sessionId, actor), compiled.proof))
      throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
    return {
      permId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      proposalSha256: input.proposalSha256,
      preview: compiled.preview,
    };
  }
  async approve(permId: string, raw: unknown, actor: TelosWorkActor) {
    const actorId = this.operator(actor),
      input = TelosSourcePermissionApproveRequestSchema.parse(raw);
    let record = this.options.store.find(permId, input.sessionId, actorId, input);
    let assertMutationCurrent: (() => void) | undefined;
    if (!record) {
      const compiled = await this.compile(permId, input, actor);
      if (compiled.preview.sha256 !== input.previewSha256)
        throw new TelosWorkError('conflict', 'Reviewed source changed; review again');
      if (!isDeepStrictEqual(this.pending(permId, input.sessionId, actor), compiled.proof))
        throw new TelosWorkError('conflict', 'Pending source approval changed; review again');
      compiled.assertCurrent();
      assertMutationCurrent = compiled.assertCurrent;
      this.operator(actor);
      record = this.options.store.prepare(
        compiled.proof,
        actorId,
        input,
        compiled.operation,
        compiled.preview,
        compiled.assertCurrent.requiresLiveNativeCall ? true : undefined,
      );
    }
    this.reconcileCompletedCreation(record, actor);
    if (record.receipt) {
      this.resume(record);
      return record.receipt;
    }
    const approvalId = record.id;
    const originalProof = record.proof;
    assertMutationCurrent ??= record.requiresLiveNativeCall
      ? this.pendingCurrent(originalProof, actor, true)
      : () => {
          this.operator(actor);
        };
    // A dismissed save never writes again, including a stale card or direct retry.
    this.options.store.assertActive(approvalId);
    const preparedCurrent = this.preparedMaterialCurrent(record, actor);
    const assertFreshWrite = () => {
      this.options.store.assertActive(approvalId);
      assertMutationCurrent!();
      preparedCurrent?.();
    };
    assertFreshWrite();
    let stage = this.initialSaveStage(record, actor);
    try {
      const operation = record.operation;
      const captureInput = reviewedCaptureInput(record);
      const readPreparedPreview = () => {
        assertFreshWrite();
        const retained = this.options.store.find(permId, input.sessionId, actorId, input);
        if (
          !retained ||
          retained.id !== approvalId ||
          !isDeepStrictEqual(retained.operation, operation) ||
          !isDeepStrictEqual(retained.proof, originalProof)
        )
          throw new TelosWorkError('conflict', 'Original reviewed source approval changed');
        assertFreshWrite();
        return retained.preview;
      };
      const receipt =
        operation.kind === 'create'
          ? await this.capture.createReviewed(
              {
                ...captureInput,
                outcome: operation.outcome,
              },
              actor,
              async (body, assertCurrentSync) => {
                assertFreshWrite();
                stage = 'canonical_create';
                const created = await this.options.createOutcome(body, assertCurrentSync);
                this.options.store.observeCanonical(approvalId, created.itemId, created.receipt);
                stage = 'source_capture';
                return created;
              },
              readPreparedPreview,
              assertFreshWrite,
            )
          : await this.capture.adopt(
              {
                itemId: operation.itemId,
                ...captureInput,
                expectedRevision: operation.expectedRevision,
              },
              actor,
              readPreparedPreview,
              assertFreshWrite,
            );
      this.operator(actor);
      const result = this.complete(record, receipt);
      this.resume(record);
      return result;
    } catch (error) {
      if (error instanceof TelosWorkError) throw error;
      throw new TelosSourceSaveUncertainError({ stage, cause: error });
    }
  }
  execute(approvalReceiptId: string, sessionId: string, rawProposal: unknown) {
    const record = this.options.store.read(approvalReceiptId, sessionId);
    if (!record?.receipt)
      throw new TelosWorkError('unauthorized', 'Reviewed source approval receipt required');
    const proposal =
      record.operation.kind === 'create'
        ? { kind: 'create', outcome: TelosOutcomeProposalSchema.parse(rawProposal) }
        : { ...record.operation, ...adopt.parse(rawProposal) };
    if (sourceApprovalHash(proposal) !== sourceApprovalHash(record.operation))
      throw new TelosWorkError(
        'conflict',
        'Tool proposal differs from the original reviewed invocation',
      );
    this.options.store.retrieved(record.id);
    return { operation: record.operation, ...record.receipt };
  }
}
