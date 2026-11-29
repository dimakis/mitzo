import { z } from 'zod';
import { OrdinaryWorkspaceSettingsSchema } from './ordinary-workspace.js';
import { SessionRuntimeBindingV2Schema } from './session-runtime-binding.js';
import { OrdinaryLocalCommandSelectionSchema } from './ordinary-local-admission.js';
import {
  TelosWorkRoleSetupInputSchema,
  TelosWorkRoleSetupIntentSchema,
  TelosWorkIdSchema,
} from './telos-work-api.js';
import { TelosWorkDelegationInputSchema } from './telos-work-delegation.js';
import { TelosWorkRolePresentationRefSchema } from './telos-work-role-presentation.js';

/** Explicit V2 entry points. Existing repository/collaboration V1 stays strict. */
export const TelosExistingChatAdoptionSchema = z.strictObject({
  conversationId: TelosWorkIdSchema,
  workspaceId: z.uuid(),
  /** Absent for an ordinary workspace (Codex). `repository` selects an existing
   * Local Mac Claude SDK chat, whose engine owns repository workspaces only. */
  workspaceKind: z.literal('repository').optional(),
  expectedEpoch: z.number().int().nonnegative().safe(),
  custodyHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type TelosExistingChatAdoption = z.infer<typeof TelosExistingChatAdoptionSchema>;
/** Reviewed latest admitted settings of an adopted repository-backed Claude chat.
 * Adoption-only: no allocation, preparation or command is derived from it. */
export const TelosRepositoryChatSettingsSchema = z.strictObject({
  version: z.literal(2),
  binding: SessionRuntimeBindingV2Schema,
  selection: OrdinaryLocalCommandSelectionSchema,
  workspace: z.strictObject({ kind: z.literal('repository'), workspaceId: z.uuid() }),
});
export type TelosRepositoryChatSettings = z.infer<typeof TelosRepositoryChatSettingsSchema>;
/** Why an operator's existing chat cannot own Telos work right now. */
export const TelosAdoptionCandidateReasonSchema = z.enum([
  'existing_chat_openshell',
  'existing_chat_foreign_operator',
  'existing_chat_busy',
  'existing_chat_incompatible',
  'existing_chat_has_role',
]);
/** Read-only listing row for the operator's existing-chat picker. Eligibility is
 * advisory: the reviewed setup owner rechecks custody, idleness and availability
 * under its adoption hold before any assignment. */
export const TelosAdoptionCandidateSchema = z.strictObject({
  conversationId: TelosWorkIdSchema,
  title: z.string().max(1000),
  updatedAt: z.number().int().nonnegative().safe(),
  engine: z.enum(['codex', 'claude']).nullable(),
  accountLabel: z.string().max(200).nullable(),
  model: z.string().max(200).nullable(),
  location: z.enum(['local', 'openshell']).nullable(),
  reason: TelosAdoptionCandidateReasonSchema.optional(),
  message: z.string().max(500).optional(),
  adoption: TelosExistingChatAdoptionSchema.optional(),
  settings: z
    .union([OrdinaryWorkspaceSettingsSchema, TelosRepositoryChatSettingsSchema])
    .optional(),
});
export type TelosAdoptionCandidate = z.infer<typeof TelosAdoptionCandidateSchema>;
export const TelosAdoptionCandidatesSchema = z.strictObject({
  candidates: z.array(TelosAdoptionCandidateSchema).max(100),
  truncated: z.boolean(),
});
export type TelosAdoptionCandidates = z.infer<typeof TelosAdoptionCandidatesSchema>;
/** Exact former responsibility, bound to the operator's immutable review. */
export const TelosOwnerReplacementSchema = z.strictObject({
  conversationId: TelosWorkIdSchema,
  assignmentRevision: z.number().int().positive().safe(),
});
export const TelosOrdinaryWorkRoleSetupInputSchema = z
  .strictObject({
    ...TelosWorkRoleSetupInputSchema.shape,
    version: z.literal(2),
    settings: z.union([OrdinaryWorkspaceSettingsSchema, TelosRepositoryChatSettingsSchema]),
    adoption: TelosExistingChatAdoptionSchema.optional(),
    replacement: TelosOwnerReplacementSchema.optional(),
  })
  .refine(
    (value) => !value.adoption || value.createOnly === true || Boolean(value.replacement),
    'Existing-chat adoption requires an unassigned role or explicit owner replacement',
  )
  .refine(
    (value) =>
      value.settings.workspace.kind === 'ordinary'
        ? value.adoption?.workspaceKind === undefined
        : value.adoption?.workspaceKind === 'repository' &&
          value.adoption.workspaceId === value.settings.workspace.workspaceId &&
          value.settings.binding.harness.implementation === 'claude-sdk' &&
          value.settings.binding.execution.location === 'local',
    'Repository settings are limited to adoption of the exact existing Local Mac Claude chat',
  )
  .refine(
    (value) =>
      !value.replacement ||
      (Boolean(value.adoption) &&
        !value.createOnly &&
        ['lead', 'worker'].includes(value.role) &&
        value.expectedAssignmentRevision === value.replacement.assignmentRevision &&
        value.adoption?.conversationId !== value.replacement.conversationId),
    'Owner replacement requires an exact current assignment and a different existing chat',
  )
  .refine(
    (value) => ['lead', 'worker'].includes(value.role) || value.expectedAssignmentRevision === null,
    'Invalid role assignment selection',
  )
  .refine(
    (value) =>
      !value.createOnly ||
      (['lead', 'worker'].includes(value.role) && value.expectedAssignmentRevision === 0),
    'Create-only requires an unassigned lead or worker role',
  );
export const TelosOrdinaryWorkRoleSetupIntentSchema = TelosWorkRoleSetupIntentSchema.extend({
  input: TelosOrdinaryWorkRoleSetupInputSchema,
});
export const TelosOrdinaryWorkReviewedRoleSetupInputSchema = z.strictObject({
  version: z.literal(2),
  input: TelosOrdinaryWorkRoleSetupInputSchema,
  presentationRef: TelosWorkRolePresentationRefSchema,
});
export const TelosOrdinaryWorkDelegationInputSchema = z
  .strictObject({
    ...TelosWorkDelegationInputSchema.shape,
    version: z.literal(2),
    settings: OrdinaryWorkspaceSettingsSchema,
  })
  .superRefine((value, ctx) => {
    if (
      value.contextSelection.role !== 'worker' ||
      value.contextSelection.itemId !== value.childItemId ||
      value.contextSelection.leadConversationId !== value.leadConversationId ||
      value.contextSelection.executionTaskId !== undefined
    )
      ctx.addIssue({ code: 'custom', message: 'Exact immutable worker context required' });
    if ((value.mode === 'start') !== (value.predecessorAttemptId === null))
      ctx.addIssue({ code: 'custom', message: 'Retry requires an explicit predecessor attempt' });
  });
const intentFields = {
  attemptId: TelosWorkIdSchema,
  allocationOperationId: TelosWorkIdSchema,
  contextSnapshotId: TelosWorkIdSchema,
  recordRevisions: z.array(
    z.strictObject({ itemId: TelosWorkIdSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  ),
};
export const TelosLegacyWorkDelegationIntentSchema = z.strictObject({
  actorId: TelosWorkIdSchema,
  input: TelosWorkDelegationInputSchema,
  ...intentFields,
});
export const TelosOrdinaryWorkDelegationIntentSchema = z.strictObject({
  actorId: TelosWorkIdSchema,
  input: TelosOrdinaryWorkDelegationInputSchema,
  ...intentFields,
  attemptId: z.uuid(),
  allocationOperationId: z.uuid(),
});
/** Strict readers for the existing journal; no alternate table or request owner. */
export const TelosWorkRoleSetupRequestSchema = z.union([
  TelosWorkRoleSetupInputSchema,
  TelosOrdinaryWorkRoleSetupInputSchema,
]);
export const TelosWorkRoleSetupRequestIntentSchema = z.union([
  TelosWorkRoleSetupIntentSchema,
  TelosOrdinaryWorkRoleSetupIntentSchema,
]);
export const TelosWorkDelegationRequestSchema = z.union([
  TelosWorkDelegationInputSchema,
  TelosOrdinaryWorkDelegationInputSchema,
]);
export const TelosWorkDelegationRequestIntentSchema = z.union([
  TelosLegacyWorkDelegationIntentSchema,
  TelosOrdinaryWorkDelegationIntentSchema,
]);
export type TelosOrdinaryWorkRoleSetupInput = z.infer<typeof TelosOrdinaryWorkRoleSetupInputSchema>;
export type TelosOrdinaryWorkRoleSetupIntent = z.infer<
  typeof TelosOrdinaryWorkRoleSetupIntentSchema
>;
export type TelosOrdinaryWorkDelegationInput = z.infer<
  typeof TelosOrdinaryWorkDelegationInputSchema
>;
export type TelosOrdinaryWorkDelegationIntent = z.infer<
  typeof TelosOrdinaryWorkDelegationIntentSchema
>;
export type TelosWorkRoleSetupRequest = z.infer<typeof TelosWorkRoleSetupRequestSchema>;
export type TelosWorkRoleSetupRequestIntent = z.infer<typeof TelosWorkRoleSetupRequestIntentSchema>;
export type TelosWorkDelegationRequest = z.infer<typeof TelosWorkDelegationRequestSchema>;
export type TelosWorkDelegationRequestIntent = z.infer<
  typeof TelosWorkDelegationRequestIntentSchema
>;

export type TelosOrdinaryWorkReviewedRoleSetupInput = z.infer<
  typeof TelosOrdinaryWorkReviewedRoleSetupInputSchema
>;
