import { z } from 'zod';
import {
  CollaborationSnapshotSelectionSchema,
  CollaborationSnapshotDraftSchema,
  CollaborationSnapshotMessageSchema,
} from './collaboration-conversation.js';
import { SymposiumProvenanceSchema } from './symposium.js';
import { TelosWorkIdSchema } from './telos-work-api.js';
import { TelosWorkSourceSnapshotSchema } from './telos-work.js';
import { TelosWorkCommandReceiptSchema } from './telos-work-api.js';
import { TelosOutcomeProposalSchema } from './telos-outcome.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
/** Actual canonical creation reply, including retained recovery/delivery metadata. */
export const TelosCanonicalOutcomeReceiptSchema = z
  .object({
    ok: z.literal(true),
    created: z.boolean(),
    item: z.object({ id: TelosWorkIdSchema, summary: z.string().min(1) }).passthrough(),
  })
  .passthrough();
export const TelosSourcePreviewRequestSchema = z.strictObject({
  itemId: TelosWorkIdSchema,
  selection: CollaborationSnapshotSelectionSchema,
});
/** A host-compiled review packet, never accepted as capture proof from HTTP.
 * The source compiler owns public bytes, bounds and immutable artifact pins.
 */
export const TelosSourcePacketSchema = z.strictObject({
  version: z.literal(1),
  actorId: z.string().min(1),
  itemId: TelosWorkIdSchema.nullable(),
  workRevision: digest,
  /** Correlation only; original host scope is re-resolved before fresh effects. */
  materialScopeSha256: digest.optional(),
  selection: CollaborationSnapshotSelectionSchema,
  brief: z.strictObject({ sha256: digest, text: z.string() }),
  context: CollaborationSnapshotDraftSchema,
  attributions: z.record(
    z.string(),
    z.strictObject({
      seatId: z.string().nullable(),
      provenance: SymposiumProvenanceSchema.nullable(),
      createdAt: z.number().finite().nonnegative(),
    }),
  ),
  sourceTitle: z.string().nullable(),
  sourceCreatedAt: z.string().min(1).nullable(),
  creation: z
    .strictObject({ requestId: TelosWorkIdSchema, outcome: TelosOutcomeProposalSchema })
    .optional(),
});
export const TelosSourceNewPreviewRequestSchema = z.strictObject({
  requestId: TelosWorkIdSchema,
  outcome: TelosOutcomeProposalSchema,
  selection: CollaborationSnapshotSelectionSchema,
});
export const TelosSourceCreateRequestSchema = TelosSourceNewPreviewRequestSchema.extend({
  previewSha256: digest,
});
export const TelosSourcePreviewSchema = z.strictObject({
  sha256: digest,
  packet: TelosSourcePacketSchema,
});
export const TelosSourceAdoptRequestSchema = TelosSourcePreviewRequestSchema.extend({
  requestId: TelosWorkIdSchema,
  expectedRevision: digest,
  previewSha256: digest,
});
export const TelosReviewedSourceViewSchema = z.strictObject({
  snapshot: TelosWorkSourceSnapshotSchema,
  packet: TelosSourcePacketSchema,
  sourceHref: z.string().startsWith('/chat/'),
  available: z.boolean(),
});
export type TelosSourcePacket = z.infer<typeof TelosSourcePacketSchema>;
export type TelosSourcePreviewRequest = z.infer<typeof TelosSourcePreviewRequestSchema>;
export type TelosSourcePreview = z.infer<typeof TelosSourcePreviewSchema>;
export type TelosSourceAdoptRequest = z.infer<typeof TelosSourceAdoptRequestSchema>;
export type TelosSourceNewPreviewRequest = z.infer<typeof TelosSourceNewPreviewRequestSchema>;
export type TelosSourceCreateRequest = z.infer<typeof TelosSourceCreateRequestSchema>;

/** Explicit whole-message/material choice in the current pending conversation.
 * Host authority supplies the source identity, purpose and fixed proposal.
 */
export const TelosSourceChoiceSchema = CollaborationSnapshotSelectionSchema.pick({
  boundary: true,
  mode: true,
  messageIds: true,
  artifacts: true,
});
export const TelosSourcePermissionOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), outcome: TelosOutcomeProposalSchema }),
  z.strictObject({ kind: z.literal('adopt'), itemId: TelosWorkIdSchema, expectedRevision: digest }),
]);
/** Seek metadata only; this tuple is never source or operator authority. */
export const TelosSourceMaterialCursorSchema = z.strictObject({
  createdAt: z.string().min(1).max(100),
  artifactId: z.string().min(1).max(200),
  revision: z.number().int().positive().safe(),
  scopeSha256: digest.optional(),
});
export const TelosSourceMaterialMetadataSchema = z.strictObject({
  artifactId: z.string().min(1).max(200),
  revision: z.number().int().positive().safe(),
  sha256: digest,
  title: z.string(),
  filename: z.string(),
  sizeBytes: z.number().int().nonnegative().safe(),
  createdAt: z.string(),
  sessionId: z.string(),
  workerOutput: z.strictObject({ itemId: TelosWorkIdSchema, title: z.string() }).optional(),
});
export const TelosSourceMaterialPageRequestSchema = z.strictObject({
  sessionId: TelosWorkIdSchema,
  toolUseId: z.string().min(1).max(1000),
  proposalSha256: digest,
  after: TelosSourceMaterialCursorSchema.optional(),
});
export const TelosSourceMaterialPageSchema = z.strictObject({
  permId: TelosWorkIdSchema,
  sessionId: TelosWorkIdSchema,
  toolUseId: z.string().min(1).max(1000),
  proposalSha256: digest,
  materialScopeSha256: digest.optional(),
  artifacts: z.array(TelosSourceMaterialMetadataSchema).max(100),
  cursor: TelosSourceMaterialCursorSchema.nullable(),
  hasMore: z.boolean(),
});
export type TelosSourceMaterialCursor = z.infer<typeof TelosSourceMaterialCursorSchema>;
export type TelosSourceMaterialPageRequest = z.infer<typeof TelosSourceMaterialPageRequestSchema>;
export type TelosSourceMaterialPage = z.infer<typeof TelosSourceMaterialPageSchema>;
export const TelosSourcePermissionReviewSchema = z.strictObject({
  permId: TelosWorkIdSchema,
  sessionId: TelosWorkIdSchema,
  toolUseId: z.string().min(1).max(1000),
  expiresAt: z.number().finite().positive(),
  proposalSha256: digest,
  materialScopeSha256: digest.optional(),
  operation: TelosSourcePermissionOperationSchema,
  source: z.strictObject({
    conversationId: TelosWorkIdSchema,
    title: z.string().nullable(),
    boundary: CollaborationSnapshotSelectionSchema.shape.boundary,
  }),
  messages: z
    .array(
      CollaborationSnapshotMessageSchema.extend({
        attribution: TelosSourcePacketSchema.shape.attributions.valueType,
        unavailableReason: z.string().nullable(),
      }),
    )
    .max(50),
  artifacts: z.array(TelosSourceMaterialMetadataSchema).max(100),
  artifactCursor: TelosSourceMaterialCursorSchema.nullable().default(null),
  artifactsHasMore: z.boolean().default(false),
  cursor: z.number().int().nonnegative().safe(),
  hasMore: z.boolean(),
  earlierCursor: z.number().int().positive().safe().optional(),
  suggestedMessageIds: z.array(z.string().min(1)).max(50).optional(),
  recovery: z
    .strictObject({
      requestId: z.uuid(),
      proposalSha256: digest,
      selection: TelosSourceChoiceSchema,
      previewSha256: digest,
      preview: TelosSourcePreviewSchema,
      receipt: z.lazy(() => TelosSourcePermissionReceiptSchema).nullable(),
      /** Reconciled save state for this exact permId, including after dismissal. */
      reconciliation: z.lazy(() => TelosReviewedSaveReconciliationSchema).optional(),
      dismissed: z.boolean().optional(),
    })
    .optional(),
});
export const TelosSourcePermissionPreviewRequestSchema = z.strictObject({
  sessionId: TelosWorkIdSchema,
  requestId: z.uuid(),
  proposalSha256: digest,
  materialScopeSha256: digest.optional(),
  selection: TelosSourceChoiceSchema,
});
export const TelosSourcePermissionPreviewSchema = z.strictObject({
  permId: TelosWorkIdSchema,
  sessionId: TelosWorkIdSchema,
  requestId: z.uuid(),
  proposalSha256: digest,
  preview: TelosSourcePreviewSchema,
});
export const TelosSourcePermissionApproveRequestSchema =
  TelosSourcePermissionPreviewRequestSchema.extend({ previewSha256: digest });
export const TelosOutcomeRevisionRequestSchema = z.strictObject({
  sessionId: TelosWorkIdSchema,
  toolUseId: z.string().min(1).max(1000),
  proposalSha256: digest,
  requestId: z.uuid(),
  feedback: z.string().trim().min(1).max(4000),
});
export const TelosOutcomeRevisionReceiptSchema = TelosOutcomeRevisionRequestSchema.extend({
  kind: z.literal('telos_outcome_changes_requested'),
  permId: TelosWorkIdSchema,
  originalOutcome: TelosOutcomeProposalSchema,
  /** A retained receipt confirms feedback acceptance even if its agent delivery
   * could not be durably acknowledged. Recovery never redelivers it. */
  deliveryStatus: z.literal('unconfirmed').optional(),
  nextAction: z.literal(
    'Revise the original outcome using this feedback, then call TelosCreateOutcome again for fresh approval. No outcome was created.',
  ),
});
export type TelosOutcomeRevisionRequest = z.infer<typeof TelosOutcomeRevisionRequestSchema>;
export type TelosOutcomeRevisionReceipt = z.infer<typeof TelosOutcomeRevisionReceiptSchema>;
export const TelosOutcomeCancellationSchema = z.strictObject({
  kind: z.literal('telos_proposal_cancelled'),
  message: z.literal(
    'The operator cancelled this proposal. Do not retry or create work unless they ask again.',
  ),
});
export const TelosSourcePermissionReceiptSchema = z.strictObject({
  permId: TelosWorkIdSchema,
  sessionId: TelosWorkIdSchema,
  receipt: TelosWorkCommandReceiptSchema,
  sourceSnapshotId: TelosWorkIdSchema,
  canonicalCreation: TelosCanonicalOutcomeReceiptSchema.nullable().optional(),
});
/** Reconciled state of one reviewed save, keyed by its original permId.
 * - completed: item and reviewed source were both saved.
 * - outcome_created: the canonical item exists; attaching its source did not finish.
 * - not_created: dismissal durably fenced the save before any canonical write.
 * - unconfirmed: reconciliation itself was unavailable, or a retained save can
 *   still continue; the outcome is unknown, not failed.
 */
export const TelosReviewedSaveStatusSchema = z.enum([
  'completed',
  'outcome_created',
  'not_created',
  'unconfirmed',
]);
export type TelosReviewedSaveStatus = z.infer<typeof TelosReviewedSaveStatusSchema>;
export const TelosReviewedSaveReconciliationSchema = z
  .strictObject({ saveStatus: TelosReviewedSaveStatusSchema, itemId: TelosWorkIdSchema.optional() })
  .refine(
    (value) =>
      value.saveStatus === 'not_created'
        ? value.itemId === undefined
        : value.saveStatus === 'unconfirmed' || value.itemId !== undefined,
    'Reconciled save identity is inconsistent',
  );
export type TelosReviewedSaveReconciliation = z.infer<typeof TelosReviewedSaveReconciliationSchema>;
/** Status-only read of one retained save by its original permId. It carries no
 * reviewed source content, so it stays available after dismissal or after the
 * original invocation's authority has ended. */
export const TelosReviewedSaveStatusViewSchema = z.strictObject({
  permId: TelosWorkIdSchema,
  sessionId: TelosWorkIdSchema,
  toolUseId: z.string().min(1).max(1000),
  operation: z.enum(['create', 'adopt']),
  dismissed: z.boolean(),
  reconciliation: TelosReviewedSaveReconciliationSchema,
});
export type TelosReviewedSaveStatusView = z.infer<typeof TelosReviewedSaveStatusViewSchema>;
/** Fixed conflict text for any write attempt on a dismissed save. */
export const TELOS_DISMISSED_SAVE_CONFLICT =
  'This reviewed save was dismissed and can no longer write. A new request needs fresh approval.';
export const TELOS_DISMISSED_SAVE_NEXT_ACTION = {
  completed:
    'Do not create another outcome or retry creation. The original save completed; read itemId to continue. Further creation requires a new explicit operator request.',
  outcome_created:
    'Do not create another outcome or retry creation. The original save created itemId but did not finish attaching its reviewed source; read itemId to continue. Further creation requires a new explicit operator request.',
  not_created:
    'No outcome was created and the dismissed save can no longer write. Do not retry it. Creating this outcome requires a new explicit operator request and fresh approval.',
  unconfirmed:
    'Do not create another outcome or retry creation. Dismissal does not prove the save failed. Ask the operator to reconcile the original save by permId; further creation requires a new explicit operator request.',
} as const satisfies Record<TelosReviewedSaveStatus, string>;
/** Dismissing recovery ends the waiting call; it does not undo or retry a save.
 * permId/sessionId remain the stable identity for operator reconciliation. */
export const TelosSourceRecoveryDismissalSchema = z
  .strictObject({
    kind: z.literal('telos_save_recovery_dismissed'),
    permId: TelosWorkIdSchema,
    sessionId: TelosWorkIdSchema,
    toolUseId: z.string().min(1).max(1000),
    saveStatus: TelosReviewedSaveStatusSchema,
    itemId: TelosWorkIdSchema.optional(),
    canonicalCreation: TelosCanonicalOutcomeReceiptSchema.nullable().optional(),
    message: z.literal('Reviewed save dismissed; retained save results remain recoverable'),
    nextAction: z.enum(Object.values(TELOS_DISMISSED_SAVE_NEXT_ACTION)),
  })
  .refine(
    (value) =>
      value.nextAction === TELOS_DISMISSED_SAVE_NEXT_ACTION[value.saveStatus] &&
      TelosReviewedSaveReconciliationSchema.safeParse({
        saveStatus: value.saveStatus,
        ...(value.itemId === undefined ? {} : { itemId: value.itemId }),
      }).success,
    'Dismissal reconciliation is inconsistent',
  );
export type TelosCanonicalOutcomeReceipt = z.infer<typeof TelosCanonicalOutcomeReceiptSchema>;
export type TelosSourceChoice = z.infer<typeof TelosSourceChoiceSchema>;
export type TelosSourcePermissionReview = z.infer<typeof TelosSourcePermissionReviewSchema>;
export type TelosSourcePermissionOperation = z.infer<typeof TelosSourcePermissionOperationSchema>;
export type TelosSourcePermissionPreviewRequest = z.infer<
  typeof TelosSourcePermissionPreviewRequestSchema
>;
export type TelosSourcePermissionPreview = z.infer<typeof TelosSourcePermissionPreviewSchema>;
export type TelosSourcePermissionApproveRequest = z.infer<
  typeof TelosSourcePermissionApproveRequestSchema
>;
export type TelosSourcePermissionReceipt = z.infer<typeof TelosSourcePermissionReceiptSchema>;
