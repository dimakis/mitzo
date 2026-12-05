import { z } from 'zod';
import {
  SessionCollaborationIdSchema,
  SessionCollaborationSchema,
} from './session-collaboration.js';
import { SessionRuntimeBindingV2Schema } from './session-runtime-binding.js';
import { OrdinaryLocalCommandSelectionSchema } from './ordinary-local-admission.js';
import { AgentProfileSelectionSchema } from './agent-library.js';
import { ChatImagesSchema } from './chat-input-limits.js';
import { MessageReplyContextSchema } from './message-reply.js';

const id = z.string().min(1).max(200).regex(/^\S+$/);
const sequence = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ids = z
  .array(id)
  .max(16)
  .refine((values) => new Set(values).size === values.length, 'Duplicate ID');
const request = { requestId: z.uuid(), expectedMembershipRevision: sequence };
const author = z.union([z.literal('operator'), z.strictObject({ sessionId: id })]);
/** Trusted application origin, separate from operator authorization and verified reply sources.
 * This is deliberately absent from the public send input. */
export const CollaborationMessageOriginSchema = z.strictObject({
  sessionId: id,
  requestId: z.uuid(),
});
export const CollaborationMessageSourceSchema = z.strictObject({
  conversationId: id,
  commandId: id,
  messageId: id,
  blockIds: z.array(id).max(100),
  throughSequence: sequence,
});
export const COLLABORATION_EXECUTION_DISABLED = {
  enabled: false,
  reason: 'Group replies are not available yet. Joining alone starts no model response.',
} as const;
export const CollaborationExecutionSchema = z.strictObject({
  enabled: z.literal(false),
  // Retained joins and request receipts keep their original bytes on recovery.
  reason: z.union([
    z.literal(COLLABORATION_EXECUTION_DISABLED.reason),
    z.literal(
      'Fresh-agent preparation and ordinary delivery are not wired. No session or model is started.',
    ),
  ]),
});
/** An ordinary selection snapshot, never admission, credentials or a runtime registry. */
export const CollaborationSettingsSchema = z.strictObject({
  binding: SessionRuntimeBindingV2Schema,
  selection: OrdinaryLocalCommandSelectionSchema,
  repositoryWorkspaceId: id,
});
/** Observational readiness for one explicit recipient; never an admission receipt. */
export const CollaborationRecipientReadinessSchema = z
  .strictObject({
    collaborationId: SessionCollaborationIdSchema,
    sessionId: id,
    membershipRevision: sequence,
    policySequence: sequence,
    ready: z.boolean(),
    reason: z.string().min(1).max(1000).nullable(),
  })
  .refine((value) => value.ready === (value.reason === null), 'Readiness reason mismatch');
/** Trusted existing review reservation identity; not accepted from public routes. */
export const CollaborationReviewIdentitySchema = z.strictObject({
  collaborationId: SessionCollaborationIdSchema,
  operatorId: id,
  requestId: z.uuid(),
});
/** Schema normalization supplies stable key order; source bytes are deliberately
 * excluded so changed unfinished input conflicts under the original native operation. */
export function collaborationCapacityOperationKey(rawIdentity: unknown, rawSettings: unknown) {
  const identity = CollaborationReviewIdentitySchema.parse(rawIdentity);
  const settings = CollaborationSettingsSchema.parse(rawSettings);
  return JSON.stringify([
    identity.collaborationId,
    identity.operatorId,
    identity.requestId,
    settings,
  ]);
}
export const CollaborationPolicyUpdateSchema = z.strictObject({
  ...request,
  expectedRevision: sequence,
  sessionId: id,
  readsFutureDiscussion: z.boolean(),
  repliesByDefault: z.boolean(),
});
export const CollaborationBeginSchema = z.strictObject({ requestId: z.uuid(), sessionId: id });
export const CollaborationPolicySchema = z.strictObject({
  version: z.literal(1),
  sessionId: id,
  revision: sequence,
  membershipRevision: sequence,
  effectiveFromSequence: sequence,
  readsFutureDiscussion: z.boolean(),
  repliesByDefault: z.boolean(),
});
export const CollaborationSnapshotReferenceSchema = z.strictObject({
  snapshotId: z.uuid(),
  sha256: digest,
});
/** Public selectors only: the source owner must authorize and read exact versions server-side. */
export const CollaborationSnapshotSelectionSchema = z.strictObject({
  ...request,
  sourceConversationId: id,
  boundary: z.strictObject({ sequence, messageId: id.nullable() }),
  mode: z.enum(['conversation_so_far', 'selected']),
  messageIds: z.array(id).max(500),
  artifacts: z
    .array(
      z.strictObject({
        artifactId: id,
        revision: z.number().int().positive().safe(),
        sha256: digest,
      }),
    )
    .max(100),
  purpose: z.string().trim().min(1).max(4000),
  joiningBrief: z.string().max(20_000),
});
/** Application review intent only. Actual owners resolve settings, source access
 * and the unused prepared workspace; these selectors confer no capacity or send right. */
export const CollaborationApplicationReviewInputSchema = z.strictObject({
  selection: CollaborationSnapshotSelectionSchema,
  target: z
    .strictObject({
      runOn: z.enum(['local', 'openshell']),
      accountId: id,
      model: id,
      reasoningEffort: id.nullable(),
      agent: AgentProfileSelectionSchema.nullable(),
      repositoryWorkspaceId: id.optional(),
      useDefaultRepository: z.literal(true).optional(),
      permissionMode: OrdinaryLocalCommandSelectionSchema.shape.permission.shape.mode,
    })
    .refine(
      (target) => Boolean(target.repositoryWorkspaceId) !== Boolean(target.useDefaultRepository),
      'Choose the ordinary default or one prepared repository',
    ),
  previousSnapshot: CollaborationSnapshotReferenceSchema.optional(),
});
export type CollaborationApplicationReviewInput = z.infer<
  typeof CollaborationApplicationReviewInputSchema
>;
/** Existing participant selectors only; settings and source bytes remain host-owned. */
export const CollaborationPromptReviewInputSchema = z.strictObject({
  selection: CollaborationSnapshotSelectionSchema,
  recipientSessionIds: ids.refine((value) => value.length > 0),
  expectedPolicySequence: sequence,
});
export const CollaborationPromptReviewRequestSchema = CollaborationPromptReviewInputSchema.extend({
  clientId: id,
});
export type CollaborationPromptReviewInput = z.infer<typeof CollaborationPromptReviewInputSchema>;
/** Transport correlation only; the server checks its existing live login binding. */
export const CollaborationApplicationReviewRequestSchema =
  CollaborationApplicationReviewInputSchema.extend({ clientId: id });
export const CollaborationMessageInputSchema = z.strictObject({
  ...request,
  expectedPolicySequence: sequence,
  text: z.string().min(1).max(100_000),
  images: ChatImagesSchema.optional(),
  replyToMessageId: z.uuid().optional(),
  responders: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('default') }),
    z.strictObject({ kind: z.literal('all') }),
    z.strictObject({ kind: z.literal('selected'), sessionIds: ids }),
  ]),
  snapshot: CollaborationSnapshotReferenceSchema.nullable(),
});
/** Selection narrows control of the original receipt; it cannot change its audience. */
export const CollaborationStopInputSchema = CollaborationMessageInputSchema.extend({
  stopRecipientSessionIds: ids.optional(),
});
export const CollaborationAgentStopInputSchema = z.strictObject({
  requestId: z.uuid(),
  expectedMembershipRevision: sequence,
  targets: z
    .array(
      z.strictObject({
        messageId: z.uuid(),
        deliveryId: z.uuid(),
        sessionId: id,
        commandId: id,
      }),
    )
    .min(1)
    .max(16)
    .refine(
      (targets) => new Set(targets.map((target) => target.sessionId)).size === targets.length,
      'Choose each agent once',
    ),
});
export type CollaborationAgentStopInput = z.infer<typeof CollaborationAgentStopInputSchema>;
/** Sanitized control observations; requested never means terminal or safe to replay. */
export const CollaborationStopResultSchema = z.strictObject({
  requestId: z.uuid(),
  recipients: z
    .array(
      z.strictObject({
        sessionId: id,
        deliveryId: z.uuid(),
        status: z.enum(['requested', 'settled', 'uncertain', 'unavailable']),
      }),
    )
    .max(16),
});
/** Trusted ordinary driver/source owner input. Text is read from finalized source events. */
export const CollaborationReplyInputSchema = z.strictObject({
  requestId: z.uuid(),
  messageId: z.uuid(),
  deliveryId: z.uuid(),
  source: CollaborationMessageSourceSchema.refine(
    (source) =>
      source.blockIds.length > 0 && new Set(source.blockIds).size === source.blockIds.length,
    'Reply source requires distinct text blocks',
  ),
});
export const CollaborationDeliveryReceiptInputSchema = z.strictObject({
  requestId: z.uuid(),
  expectedRevision: sequence,
  status: z.enum(['pending', 'queued', 'delivered', 'failed', 'unavailable', 'uncertain']),
  commandId: id.nullable(),
  reason: z.string().min(1).max(1000).nullable(),
});
export const CollaborationDeliverySchema = z.strictObject({
  version: z.literal(1),
  deliveryId: z.uuid(),
  sessionId: id,
  purpose: z.enum(['context', 'reply']),
  revision: sequence,
  status: CollaborationDeliveryReceiptInputSchema.shape.status,
  commandId: id.nullable(),
  reason: z.string().max(1000).nullable(),
  /** Current ordinary termination/effects observation, independent of prompt acknowledgement. */
  outcome: z.enum(['completed', 'failed', 'interrupted', 'uncertain']).optional(),
});
/** Reference only. Exact retained forwarding bytes stay with the host storage owner. */
export const CollaborationForwardReferenceSchema = z.strictObject({
  forwardId: z.uuid(),
  packetSha256: digest,
});
export const CollaborationMessageSchema = z
  .strictObject({
    version: z.literal(1),
    messageId: z.uuid(),
    projectionId: z.uuid(),
    sequence,
    author,
    origin: CollaborationMessageOriginSchema.optional(),
    text: z.string().max(100_000),
    images: ChatImagesSchema.optional(),
    /** Time recorded by the shared store; absent on older retained records. */
    recordedAt: sequence.optional(),
    inReplyTo: MessageReplyContextSchema.optional(),
    replyToMessageId: z.uuid().optional(),
    forward: CollaborationForwardReferenceSchema.optional(),
    // Replies must originate in an explicitly mapped ordinary command, never all session activity.
    source: CollaborationMessageSourceSchema.nullable(),
    replyToDeliveryId: z.uuid().nullable(),
    membershipRevision: sequence,
    policySequence: sequence,
    policyRevisions: z.record(id, sequence),
    responders: ids,
    readers: ids,
    snapshot: CollaborationSnapshotReferenceSchema.nullable(),
    settings: z.record(id, CollaborationSettingsSchema),
    deliveries: z.array(CollaborationDeliverySchema).max(16),
  })
  .superRefine((message, context) => {
    if (
      message.origin &&
      (message.author !== 'operator' ||
        message.source !== null ||
        message.replyToDeliveryId !== null ||
        message.forward)
    )
      context.addIssue({ code: 'custom', message: 'Invalid automated prompt origin' });
    if (
      message.forward
        ? message.author !== 'operator' ||
          message.source !== null ||
          message.replyToDeliveryId !== null ||
          message.snapshot !== null ||
          message.responders.length !== 0 ||
          message.readers.length === 0 ||
          message.deliveries.some((delivery) => delivery.purpose !== 'context')
        : message.text.length === 0
    )
      context.addIssue({ code: 'custom', message: 'Invalid forwarding context message' });
    if (
      message.responders.some((id) => !message.readers.includes(id)) ||
      Object.keys(message.settings).sort().join('\0') !== [...message.readers].sort().join('\0') ||
      message.deliveries.length !== message.readers.length ||
      new Set(message.deliveries.map((d) => d.sessionId)).size !== message.readers.length ||
      message.deliveries.some(
        (d) =>
          !message.readers.includes(d.sessionId) ||
          d.purpose !== (message.responders.includes(d.sessionId) ? 'reply' : 'context'),
      )
    )
      context.addIssue({ code: 'custom', message: 'Delivery audience mismatch' });
    if (
      message.author === 'operator'
        ? message.source !== null || message.replyToDeliveryId !== null
        : !message.source ||
          !message.replyToDeliveryId ||
          message.source.conversationId !== message.author.sessionId
    )
      context.addIssue({ code: 'custom', message: 'Attributed source mismatch' });
  });
const block = z.strictObject({ blockId: id, content: z.string().max(500_000), sha256: digest });
export const CollaborationSnapshotMessageSchema = z.strictObject({
  conversationId: id,
  messageId: id,
  sequence,
  /** Completion remains the ordering anchor; retained start identifies overlap. */
  startedAtSequence: sequence.optional(),
  /** Public correction target, not a provider acknowledgement. */
  steersMessageId: id.optional(),
  author,
  recordedAt: sequence.optional(),
  source: CollaborationMessageSourceSchema.nullable(),
  blocks: z.array(block).min(1).max(100),
});
/** Completed ordinary visible text at one durable read boundary. This carries
 * no private source witness, provider identity, admission or joining authority. */
export const COLLABORATION_DURABLE_TRANSCRIPT_MAX_MATERIAL_BYTES = 512 * 1024;
// IDs have at most 200 UTF-16 code units. JSON control-character escaping
// costs at most six bytes per unit; the largest safe sequence has 16 digits.
// Charge this fixed public envelope separately from the existing message budget.
export const COLLABORATION_DURABLE_TRANSCRIPT_MAX_WIRE_BYTES =
  COLLABORATION_DURABLE_TRANSCRIPT_MAX_MATERIAL_BYTES +
  new TextEncoder().encode(
    JSON.stringify({
      sourceConversationId: '\u0000'.repeat(200),
      boundary: { sequence: Number.MAX_SAFE_INTEGER - 1, messageId: '\u0000'.repeat(200) },
      messages: [],
    }),
  ).byteLength -
  2;
export const CollaborationDurableTranscriptSchema = z
  .strictObject({
    sourceConversationId: id,
    boundary: z.strictObject({ sequence: sequence.min(1), messageId: id }),
    messages: z.array(CollaborationSnapshotMessageSchema).min(1).max(500),
  })
  .superRefine((value, context) => {
    let previous = 0;
    const seen = new Set<string>();
    for (const message of value.messages) {
      if (
        message.conversationId !== value.sourceConversationId ||
        (message.author !== 'operator' &&
          message.author.sessionId !== value.sourceConversationId) ||
        message.source !== null ||
        message.sequence <= previous ||
        message.sequence > value.boundary.sequence ||
        seen.has(message.messageId)
      )
        context.addIssue({ code: 'custom', message: 'Durable source identity changed' });
      previous = message.sequence;
      seen.add(message.messageId);
    }
    if (value.messages.at(-1)?.messageId !== value.boundary.messageId)
      context.addIssue({ code: 'custom', message: 'Durable source boundary changed' });
    if (
      new TextEncoder().encode(JSON.stringify(value.messages)).byteLength >
      COLLABORATION_DURABLE_TRANSCRIPT_MAX_MATERIAL_BYTES
    )
      context.addIssue({ code: 'custom', message: 'Durable source exceeds byte limit' });
  });
export type CollaborationDurableTranscript = z.infer<typeof CollaborationDurableTranscriptSchema>;
const artifact = z.strictObject({
  artifactId: id,
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  sha256: digest,
  sourceConversationId: id,
  mediaType: z.string().min(1).max(200),
  sizeBytes: sequence,
  // Absent on historical reference-only snapshots. Present only after authorized exact-byte reads.
  contentBase64: z
    .string()
    .max(512 * 1024)
    .optional(),
});
/** Public fit evidence only. This review scope can never authorize command consumption. */
export const CollaborationNativeCapacityAssessmentSchema = z
  .strictObject({
    kind: z.literal('nativePreparedRequest'),
    scope: z.literal('reviewContext'),
    settings: CollaborationSettingsSchema,
    measurementId: z.uuid(),
    inputTokens: z.number().int().nonnegative().safe(),
    maxOutputTokens: z.number().int().positive().safe(),
    contextWindowTokens: z.number().int().positive().safe(),
  })
  .refine(
    (value) =>
      Number.isSafeInteger(value.inputTokens + value.maxOutputTokens) &&
      value.inputTokens + value.maxOutputTokens <= value.contextWindowTokens,
    'Native capacity accounting mismatch',
  );
/** Trusted host persistence only; never included in a snapshot or public replay. */
export const CollaborationNativeCapacityWitnessSchema = z.strictObject({
  assessment: CollaborationNativeCapacityAssessmentSchema,
  nativeOperationId: z.string().regex(/^collaboration-review:[a-f0-9]{64}$/),
  contextSha256: digest,
  nativeWitness: z.strictObject({ preparationId: id, requestIdentity: digest, witnessId: id }),
});
export type CollaborationNativeCapacityWitness = z.infer<
  typeof CollaborationNativeCapacityWitnessSchema
>;
const capacity = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ready'),
    assessments: z
      .array(
        z.union([
          CollaborationNativeCapacityAssessmentSchema,
          z
            .strictObject({
              settings: CollaborationSettingsSchema,
              availableTokens: sequence,
              estimatedTokens: sequence,
              estimatorRevision: id,
              components: z
                .strictObject({
                  contextTokens: sequence,
                  adapterTokens: sequence,
                  bootTokens: sequence,
                  toolTokens: sequence,
                  reservedOutputTokens: sequence,
                  contextWindowTokens: sequence,
                })
                .optional(),
            })
            .refine((c) => c.estimatedTokens <= c.availableTokens)
            .refine(
              (c) =>
                !c.components ||
                (c.estimatedTokens ===
                  c.components.contextTokens +
                    c.components.adapterTokens +
                    c.components.bootTokens +
                    c.components.toolTokens &&
                  c.availableTokens ===
                    c.components.contextWindowTokens - c.components.reservedOutputTokens),
              'Capacity accounting mismatch',
            ),
        ]),
      )
      .min(1)
      .max(16)
      .refine((assessments) => {
        const native = assessments.filter(
          (assessment) => 'kind' in assessment && assessment.kind === 'nativePreparedRequest',
        );
        return (
          new Set(
            native.map((assessment) => 'measurementId' in assessment && assessment.measurementId),
          ).size === native.length
        );
      }, 'Duplicate native measurement ID'),
  }),
  z.strictObject({
    status: z.enum(['unverified', 'refused', 'needs_reviewed_summary']),
    reason: z.string().min(1).max(1000),
  }),
]);
/** Built only by a trusted source/access owner. Never parse caller-supplied bytes as source proof.
 * An artifact pin is a reference, not retained bytes or a grant to read those bytes.
 */
export const CollaborationSnapshotDraftSchema = z.strictObject({
  requestId: z.uuid(),
  sourceConversationId: id,
  boundary: z.strictObject({ sequence, messageId: id.nullable() }),
  mode: z.enum(['conversation_so_far', 'selected']),
  purpose: z.string().trim().min(1).max(4000),
  joiningBrief: z.string().max(20_000),
  messages: z.array(CollaborationSnapshotMessageSchema).max(500),
  artifacts: z.array(artifact).max(100),
  capacity,
  // A separately reviewed alternative retains exact original source pins and attribution.
  summary: z
    .strictObject({
      sourceSnapshotId: z.uuid(),
      sourceSha256: digest,
      content: z.string().min(1).max(100_000),
      author: id,
    })
    .nullable(),
});
export const CollaborationSnapshotSchema = CollaborationSnapshotDraftSchema.omit({
  requestId: true,
}).extend({
  version: z.literal(1),
  snapshotId: z.uuid(),
  sha256: digest,
});
export const CollaborationApplicationReviewResultSchema = z.strictObject({
  snapshot: CollaborationSnapshotSchema,
  settings: CollaborationSettingsSchema,
  expectedMembershipRevision: sequence,
  artifactLabels: z
    .array(
      z.strictObject({
        artifactId: id,
        revision: z.number().int().positive().safe(),
        sha256: digest,
        title: z.string().trim().min(1).max(1000),
        filename: z.string().trim().min(1).max(1000).optional(),
      }),
    )
    .max(100)
    .optional(),
});
export type CollaborationApplicationReviewResult = z.infer<
  typeof CollaborationApplicationReviewResultSchema
>;
export const CollaborationPromptReviewResultSchema = z.strictObject({
  snapshot: CollaborationSnapshotSchema,
  recipientSessionIds: ids,
  settings: z.record(id, CollaborationSettingsSchema),
  expectedMembershipRevision: sequence,
  expectedPolicySequence: sequence,
  requiresReview: z.boolean(),
  artifactLabels: CollaborationApplicationReviewResultSchema.shape.artifactLabels,
});
export type CollaborationPromptReviewResult = z.infer<typeof CollaborationPromptReviewResultSchema>;
export const CollaborationSourceArtifactsSchema = z.strictObject({
  sourceConversationId: id,
  artifacts: z
    .array(
      CollaborationApplicationReviewResultSchema.shape.artifactLabels.unwrap().element.extend({
        available: z.boolean(),
      }),
    )
    .max(50),
});
export type CollaborationSourceArtifacts = z.infer<typeof CollaborationSourceArtifactsSchema>;
export const CollaborationJoinInputSchema = z.strictObject({
  ...request,
  name: z.string().trim().min(1).max(100),
  settings: CollaborationSettingsSchema,
  snapshot: CollaborationSnapshotReferenceSchema,
});
/** Explicit membership-only approval of an existing allocation's original frozen review. */
export const CollaborationJoinReconcileInputSchema = z.strictObject({
  ...request,
  snapshot: CollaborationSnapshotReferenceSchema,
});
export const CollaborationAllocationSchema = z.strictObject({
  operationId: z.uuid(),
  sessionId: id,
  settings: CollaborationSettingsSchema,
});
export const CollaborationJoinSchema = z
  .strictObject({
    version: z.literal(1),
    joinId: z.uuid(),
    name: z.string().min(1).max(100),
    membershipRevision: sequence,
    settings: CollaborationSettingsSchema,
    snapshot: CollaborationSnapshotReferenceSchema,
    allocationOperationId: z.uuid(),
    state: z.enum(['pending_preparation', 'allocated', 'linked']),
    sessionId: id.nullable(),
    linkedFromRevision: sequence.nullable(),
    execution: CollaborationExecutionSchema,
  })
  .refine(
    (join) =>
      (join.state === 'pending_preparation') === (join.sessionId === null) &&
      (join.state === 'linked') === (join.linkedFromRevision !== null),
    'Join allocation state mismatch',
  );
export const CollaborationEventSchema = z.strictObject({
  version: z.literal(1),
  collaborationId: SessionCollaborationIdSchema,
  eventId: z.uuid(),
  sequence,
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('membership'),
      membership: SessionCollaborationSchema,
      policies: z.array(CollaborationPolicySchema).max(16),
    }),
    z.strictObject({ kind: z.literal('policy'), policy: CollaborationPolicySchema }),
    z.strictObject({ kind: z.literal('message'), message: CollaborationMessageSchema }),
    z.strictObject({
      kind: z.literal('delivery'),
      messageId: z.uuid(),
      delivery: CollaborationDeliverySchema,
    }),
    z.strictObject({ kind: z.literal('snapshot'), snapshotId: z.uuid() }),
    z.strictObject({ kind: z.literal('join'), join: CollaborationJoinSchema }),
  ]),
});
export const CollaborationEventsSchema = z.strictObject({
  events: z.array(CollaborationEventSchema).max(50),
  cursor: sequence,
  highWatermark: sequence,
  hasMore: z.boolean(),
});
export const CollaborationViewSchema = z.strictObject({
  version: z.literal(1),
  collaborationId: SessionCollaborationIdSchema,
  membershipRevision: sequence,
  participantSessionIds: ids,
  /** First membership appearance, including removed seats; presentation only. */
  seatOrder: z.array(id).optional(),
  unavailableParticipantSessionIds: ids,
  cursor: sequence,
  policySequence: sequence,
  policies: z.array(CollaborationPolicySchema).max(16),
  messages: z.array(CollaborationMessageSchema).max(50),
  hasEarlierMessages: z.boolean(),
  joins: z.array(CollaborationJoinSchema).max(16),
  // Compact linked names are distinct from pending join/recovery records.
  joinedParticipants: z
    .array(z.strictObject({ sessionId: id, name: z.string().min(1).max(100) }))
    .max(16)
    .optional(),
  execution: CollaborationExecutionSchema,
});
/** Observational live text. It is not a durable shared answer or delivery receipt. */
export const CollaborationProgressSchema = z.strictObject({
  collaborationId: SessionCollaborationIdSchema,
  membershipRevision: sequence,
  replies: z
    .array(
      z.strictObject({
        projectionId: z.uuid(),
        sourceMessageId: id,
        deliveryId: z.uuid(),
        sessionId: id,
        text: z.string().min(1).max(100_000),
      }),
    )
    .max(50),
  refusals: z
    .array(
      z.strictObject({
        deliveryId: z.uuid(),
        sessionId: id,
        /** reply_projection_failed: a finished reply was refused repeatedly and
         * is no longer retried by this host process. */
        code: z.enum(['capacity_refused', 'reply_unavailable', 'reply_projection_failed']),
      }),
    )
    .max(16),
});
export type CollaborationProgress = z.infer<typeof CollaborationProgressSchema>;
export const CollaborationCursorSchema = z.strictObject({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1)
    .default(0),
});
export type CollaborationSettings = z.infer<typeof CollaborationSettingsSchema>;
export type CollaborationPolicy = z.infer<typeof CollaborationPolicySchema>;
export type CollaborationMessage = z.infer<typeof CollaborationMessageSchema>;
export type CollaborationDelivery = z.infer<typeof CollaborationDeliverySchema>;
export type CollaborationSnapshot = z.infer<typeof CollaborationSnapshotSchema>;
export type CollaborationJoin = z.infer<typeof CollaborationJoinSchema>;
export type CollaborationEvent = z.infer<typeof CollaborationEventSchema>;
export type CollaborationView = z.infer<typeof CollaborationViewSchema>;
/** Host-internal guard read: the view's membership, policy and cursor only. */
export const CollaborationStateSchema = CollaborationViewSchema.pick({
  version: true,
  collaborationId: true,
  membershipRevision: true,
  participantSessionIds: true,
  unavailableParticipantSessionIds: true,
  cursor: true,
  policySequence: true,
  policies: true,
});
export type CollaborationEvents = z.infer<typeof CollaborationEventsSchema>;
export type CollaborationPolicyUpdate = z.infer<typeof CollaborationPolicyUpdateSchema>;
export type CollaborationMessageInput = z.infer<typeof CollaborationMessageInputSchema>;
export type CollaborationReplyInput = z.infer<typeof CollaborationReplyInputSchema>;
export type CollaborationMessageSource = z.infer<typeof CollaborationMessageSourceSchema>;
export type CollaborationJoinInput = z.infer<typeof CollaborationJoinInputSchema>;
export type CollaborationJoinReconcileInput = z.infer<typeof CollaborationJoinReconcileInputSchema>;
export type CollaborationSnapshotSelection = z.infer<typeof CollaborationSnapshotSelectionSchema>;
export class CollaborationContractError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'conflict'
      | 'request_conflict'
      | 'unknown_recipient'
      | 'unavailable_recipient'
      | 'no_responders'
      | 'snapshot_changed'
      | 'source_history_overlap_invalid'
      | 'source_initial_command_unverified'
      | 'capacity_refused'
      | 'invalid_transition'
      | 'allocation_conflict'
      | 'execution_unavailable'
      | 'reply_conflict'
      | 'reply_unavailable',
    message?: string,
  ) {
    super(message ?? code);
  }
}
