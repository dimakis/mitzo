import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  CollaborationSettingsSchema,
  OrdinaryWorkspaceSettingsSchema,
  TelosExistingChatAdoptionSchema,
  TelosOrdinaryWorkRoleSetupInputSchema,
  TelosRepositoryChatSettingsSchema,
  TelosWorkRoleSetupRequestSchema,
  type OrdinaryWorkspaceSettings,
  type TelosExistingChatAdoption,
  type TelosRepositoryChatSettings,
  TelosWorkIdSchema,
  TelosWorkRoleContextSelectionSchema,
  TelosWorkRoleSetupInputSchema,
  TelosWorkCommandReceiptSchema,
  TelosWorkRoleSetupRecoverySchema,
  TelosWorkRolePresentationSchema,
  TelosWorkRolePresentationRefSchema,
  TelosWorkRoleContextReviewSchema,
  type TelosWorkRoleContextReview,
  type CollaborationSettings,
  type TelosWorkRoleContextRequest,
  type TelosWorkCommandReceipt,
} from '@mitzo/protocol';
import { TelosWorkApiError, type TelosWorkApiClient } from '@mitzo/client';
import { createBrowserId } from '../lib/browser-crypto';
import { readTelosRolePresentation } from '../lib/telos-role-presentation';

const IntentSchema = z
  .strictObject({
    itemId: TelosWorkIdSchema,
    role: z.enum(['lead', 'worker', 'advisor', 'reviewer']),
    mode: z.enum(['assign', 'additional']),
    purpose: z.enum(['refine', 'child']).optional(),
  })
  .refine((value) => ['lead', 'worker'].includes(value.role) || value.mode === 'additional');
export type TelosRoleRouteIntent = z.infer<typeof IntentSchema>;
export function readTelosRoleIntent(params: URLSearchParams): TelosRoleRouteIntent | null {
  const purpose = params.get('telosAdvisor');
  const parsed = IntentSchema.safeParse({
    itemId: params.get('telosRoleItem'),
    role: params.get('telosRole'),
    mode: params.get('telosRoleMode'),
    ...(purpose === 'refine' || purpose === 'child' ? { purpose } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export interface TelosRoleSetupOptions {
  draftId: string | null;
  intent: TelosRoleRouteIntent | null;
  settings: RoleSettings | null;
  /** Existing chat selected for this role. Its retained settings are `settings`. */
  adoption?: TelosExistingChatAdoption | null;
  api: Pick<TelosWorkApiClient, 'roleContext' | 'setupRole' | 'read'> &
    Partial<
      Pick<
        TelosWorkApiClient,
        | 'reviewRoleContext'
        | 'setupReviewedRole'
        | 'setupOrdinaryRole'
        | 'setupReviewedOrdinaryRole'
      >
    >;
  /** `adopted` is passed (true) only when an existing chat was assigned. */
  onBound?(conversationId: string, adopted?: true): void;
}
const displayFields = {
  presentation: TelosWorkRolePresentationSchema.optional(),
  presentationRef: TelosWorkRolePresentationRefSchema.optional(),
};
type PresentationFields = {
  presentation?: z.infer<typeof TelosWorkRolePresentationSchema>;
  presentationRef?: z.infer<typeof TelosWorkRolePresentationRefSchema>;
};
function validateReview(
  value: PresentationFields & { context: z.infer<typeof TelosWorkRoleContextSelectionSchema> },
  context: z.RefinementCtx,
) {
  if (value.presentation !== undefined || value.presentationRef !== undefined) {
    try {
      readTelosRolePresentation(value.context, value.presentation, value.presentationRef);
    } catch {
      context.addIssue({ code: 'custom', message: 'Original reviewed presentation required' });
    }
  }
}
function validateRejection(
  value: PresentationFields & {
    submission: {
      requestId: string;
      contextSelection: z.infer<typeof TelosWorkRoleContextSelectionSchema>;
    };
    recovery: z.infer<typeof TelosWorkRoleSetupRecoverySchema>;
  },
  context: z.RefinementCtx,
) {
  if (
    value.submission.requestId !== value.recovery.requestId ||
    value.recovery.outcome !== 'rejected_before_allocation'
  )
    context.addIssue({ code: 'custom', message: 'Exact terminal rejection proof required' });
  if (value.presentation !== undefined || value.presentationRef !== undefined) {
    try {
      readTelosRolePresentation(
        value.submission.contextSelection,
        value.presentation,
        value.presentationRef,
      );
    } catch {
      context.addIssue({ code: 'custom', message: 'Original rejected presentation required' });
    }
  }
}
const ReviewSchema = z
  .strictObject({
    settings: CollaborationSettingsSchema,
    context: TelosWorkRoleContextSelectionSchema,
    expectedAssignmentRevision: z.number().int().nonnegative().nullable(),
    priorLinkIds: z.array(z.string()),
    ...displayFields,
  })
  .superRefine(validateReview);
const RejectionSchema = z
  .strictObject({
    submission: TelosWorkRoleSetupInputSchema,
    recovery: TelosWorkRoleSetupRecoverySchema,
    ...displayFields,
  })
  .superRefine(validateRejection);
const LegacyStoredSchema = z.strictObject({
  version: z.literal(1),
  draftId: z.string().min(1),
  intent: IntentSchema,
  review: ReviewSchema.nullable(),
  submission: TelosWorkRoleSetupInputSchema.nullable(),
  receipt: TelosWorkCommandReceiptSchema.nullable(),
  rejections: z.array(RejectionSchema).default([]),
});
const RoleSettingsSchema = z.union([
  CollaborationSettingsSchema,
  OrdinaryWorkspaceSettingsSchema,
  TelosRepositoryChatSettingsSchema,
]);
type RoleSettings = CollaborationSettings | OrdinaryWorkspaceSettings | TelosRepositoryChatSettings;
const ReviewV2Schema = z
  .strictObject({
    ...ReviewSchema.shape,
    settings: RoleSettingsSchema,
    /** Reviewed existing chat; its current owner, when replacing one. */
    adoption: TelosExistingChatAdoptionSchema.optional(),
    replacedConversationId: TelosWorkIdSchema.optional(),
  })
  .superRefine(validateReview);
const RejectionV2Schema = z
  .strictObject({ ...RejectionSchema.shape, submission: TelosWorkRoleSetupRequestSchema })
  .superRefine(validateRejection);
/** Version1 stays byte-compatible and strict. Version2 retains both kinds of prior rejection history. */
const StoredV2Schema = z
  .strictObject({
    ...LegacyStoredSchema.shape,
    version: z.literal(2),
    review: ReviewV2Schema.nullable(),
    submission: TelosWorkRoleSetupRequestSchema.nullable(),
    rejections: z.array(RejectionV2Schema).default([]),
  })
  .superRefine((value, context) => {
    if (
      value.submission &&
      (!value.review ||
        !equal(value.submission.settings, value.review.settings) ||
        !equal(value.submission.contextSelection, value.review.context) ||
        !equal(
          'adoption' in value.submission ? value.submission.adoption : undefined,
          value.review.adoption,
        ))
    )
      context.addIssue({
        code: 'custom',
        message: 'Original reviewed settings and context required',
      });
  });
const StoredSchema = LegacyStoredSchema.or(StoredV2Schema);
type Saved = z.infer<typeof StoredSchema>;
interface State {
  saved: Saved | null;
  pending: 'review' | 'setup' | null;
  error: string | null;
  storageError: boolean;
  uncertain: boolean;
}
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, child]) => [name, canonical(child)]),
        )
      : value;
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function sameSettings(retained: RoleSettings, supplied: RoleSettings | null) {
  const parsed = RoleSettingsSchema.safeParse(supplied);
  return parsed.success && equal(retained, parsed.data);
}
/** The reviewed existing chat (or none) must still be the selected one. */
function sameAdoption(review: object, supplied: TelosExistingChatAdoption | null | undefined) {
  return equal(('adoption' in review ? review.adoption : undefined) ?? null, supplied ?? null);
}
const key = (id: string) => `mitzo-telos-role-setup:${encodeURIComponent(id)}`;
const rejectedMessage =
  'The reviewed work changed before setup began. Review the updated brief, then confirm again.';
function load(draftId: string | null): State {
  const state: State = {
    saved: null,
    pending: null,
    error: null,
    storageError: false,
    uncertain: false,
  };
  if (!draftId) return state;
  try {
    const raw = localStorage.getItem(key(draftId));
    if (!raw) return state;
    const saved = StoredSchema.parse(JSON.parse(raw));
    if (saved.draftId !== draftId) throw new Error('Draft identity changed');
    return {
      ...state,
      saved,
      uncertain: saved.submission !== null && saved.receipt === null,
      error: saved.rejections.length && !saved.review && !saved.submission ? rejectedMessage : null,
    };
  } catch {
    return {
      ...state,
      storageError: true,
      error:
        'The saved role setup could not be read. Keep this draft to preserve its original request.',
    };
  }
}
function persist(saved: Saved, rejectedRequest?: Saved['submission']) {
  const value = StoredSchema.parse(saved);
  const storageKey = key(saved.draftId);
  const old = localStorage.getItem(storageKey);
  if (old) {
    const previous = StoredSchema.parse(JSON.parse(old));
    if (rejectedRequest && !equal(previous.submission, rejectedRequest) && !equal(previous, value))
      throw new Error('The original request was replaced by a newer retained review or request');
    if (!equal(previous.rejections, value.rejections.slice(0, previous.rejections.length)))
      throw new Error('Role rejection history changed');
    if (previous.receipt && !equal(previous.receipt, value.receipt))
      throw new Error('A confirmed role receipt is already retained');
    if (previous.submission && !equal(previous.submission, value.submission)) {
      const added = value.rejections.slice(previous.rejections.length);
      if (
        value.submission ||
        value.review ||
        value.receipt ||
        previous.receipt ||
        added.length !== 1 ||
        !equal(added[0].submission, previous.submission)
      )
        throw new Error('An original role request is already retained');
    }
  }
  if (
    value.submission &&
    value.rejections.some(({ submission }) => submission.requestId === value.submission!.requestId)
  )
    throw new Error('A rejected role request cannot be resumed');
  const encoded = JSON.stringify(value);
  localStorage.setItem(storageKey, encoded);
  if (localStorage.getItem(storageKey) !== encoded)
    throw new Error('Role request could not be retained');
}
function boundConversation(receipt: TelosWorkCommandReceipt, saved: Saved): string {
  const input = saved.submission!;
  if (receipt.work.itemId !== input.itemId || !saved.review)
    throw new Error('Role receipt scope changed');
  const links = receipt.work.links.filter(
    (link) =>
      link.role === input.role &&
      link.conversation.namespace === 'mitzo' &&
      link.availability === 'available',
  );
  if (input.expectedAssignmentRevision !== null) {
    const assignment = receipt.work.assignments.find((row) => row.role === input.role);
    if (
      !assignment ||
      assignment.revision !== input.expectedAssignmentRevision + 1 ||
      !links.some(
        (link) => link.conversation.conversationId === assignment.conversation.conversationId,
      )
    )
      throw new Error('Selected role assignment was not confirmed');
    return assignment.conversation.conversationId;
  }
  const added = links.filter((link) => !saved.review!.priorLinkIds.includes(link.linkId));
  if (added.length !== 1) throw new Error('Independent role chat was not confirmed');
  return added[0].conversation.conversationId;
}

/** Explicit ordinary setup only. Uncertain requests retain the same UUID,
 * settings and reviewed selection through retry and draft reload. */
export function useTelosRoleSetup(options: TelosRoleSetupOptions) {
  const latest = useRef(options);
  latest.current = options;
  const [state, setState] = useState(() => load(options.draftId));
  const current = useRef(state);
  const draft = useRef(options.draftId);
  const generation = useRef(0);
  const alive = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const update = (next: State) => {
    current.current = next;
    setState(next);
  };
  useEffect(() => {
    const lifecycleGeneration = generation;
    alive.current = true;
    return () => {
      alive.current = false;
      lifecycleGeneration.current++;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (draft.current === options.draftId) return;
    generation.current++;
    controller.current?.abort();
    draft.current = options.draftId;
    update(load(options.draftId));
  }, [options.draftId]);
  const active = (operation: number, draftId: string, intent: TelosRoleRouteIntent | null) =>
    alive.current &&
    generation.current === operation &&
    latest.current.draftId === draftId &&
    equal(latest.current.intent, intent);
  const review = async (
    selection?: Pick<TelosWorkRoleContextRequest, 'sourceSnapshotIds' | 'artifactRefs'>,
  ) => {
    const selected = latest.current;
    if (
      !selected.draftId ||
      draft.current !== selected.draftId ||
      !selected.intent ||
      !selected.settings ||
      current.current.pending ||
      current.current.saved?.submission ||
      current.current.storageError
    )
      return;
    const draftId = selected.draftId;
    const operation = ++generation.current;
    const abort = new AbortController();
    controller.current?.abort();
    controller.current = abort;
    update({ ...current.current, pending: 'review', error: null });
    try {
      const intent = IntentSchema.parse(structuredClone(selected.intent));
      const settings = RoleSettingsSchema.parse(structuredClone(selected.settings));
      const adoption = selected.adoption
        ? TelosExistingChatAdoptionSchema.parse(structuredClone(selected.adoption))
        : undefined;
      if (adoption && (intent.mode !== 'assign' || !('version' in settings)))
        throw new Error(
          'Existing-chat adoption assigns a lead or worker with its retained settings',
        );
      const work = await selected.api.read(intent.itemId, abort.signal);
      if (!active(operation, draftId, selected.intent)) return;
      const reviewed = work.sources.filter((source) => source.selection.kind === 'selected');
      const pinned = [
        ...new Map(
          reviewed
            .flatMap((source) => source.artifacts)
            .map((pin) => [`${pin.artifactId}:${pin.revision}:${pin.sha256}`, pin]),
        ).values(),
      ];
      const contextRequest: TelosWorkRoleContextRequest = {
        itemId: intent.itemId,
        role: intent.role,
        ...(intent.role === 'advisor' && intent.purpose ? { advisorPurpose: intent.purpose } : {}),
        sourceSnapshotIds: structuredClone(
          selection?.sourceSnapshotIds ?? reviewed.map((source) => source.snapshotId),
        ),
        artifactRefs: structuredClone(selection?.artifactRefs ?? pinned),
      };
      let context;
      let display: Pick<TelosWorkRoleContextReview, 'presentation' | 'presentationRef'> | undefined;
      if (selected.api.reviewRoleContext) {
        const reviewed = TelosWorkRoleContextReviewSchema.parse(
          await selected.api.reviewRoleContext(contextRequest, abort.signal),
        );
        if (!active(operation, draftId, selected.intent)) return;
        context = reviewed.selection;
        display = {
          presentationRef: reviewed.presentationRef,
          presentation: readTelosRolePresentation(
            context,
            reviewed.presentation,
            reviewed.presentationRef,
          ),
        };
      } else {
        context = TelosWorkRoleContextSelectionSchema.parse(
          await selected.api.roleContext(contextRequest, abort.signal),
        );
        if (!active(operation, draftId, selected.intent)) return;
      }
      if (
        context.itemId !== intent.itemId ||
        context.role !== intent.role ||
        work.itemId !== intent.itemId ||
        work.revision !== context.brief.revision
      )
        throw new Error('Selected work changed during review');
      const assignment = work.assignments.find((row) => row.role === intent.role);
      const saved = StoredSchema.parse({
        version: 'version' in settings || current.current.saved?.version === 2 ? 2 : 1,
        draftId,
        intent,
        review: {
          settings,
          context,
          ...display,
          expectedAssignmentRevision: intent.mode === 'assign' ? (assignment?.revision ?? 0) : null,
          priorLinkIds: work.links.map((link) => link.linkId),
          ...(adoption
            ? {
                adoption,
                ...(assignment
                  ? { replacedConversationId: assignment.conversation.conversationId }
                  : {}),
              }
            : {}),
        },
        submission: null,
        receipt: null,
        rejections: structuredClone(current.current.saved?.rejections ?? []),
      });
      persist(saved);
      update({ saved, pending: null, error: null, uncertain: false, storageError: false });
    } catch {
      if (active(operation, draftId, selected.intent))
        update({
          ...current.current,
          pending: null,
          error: 'The role context could not be reviewed. Your draft is retained.',
        });
    }
  };
  const submit = async (retry: boolean) => {
    const selected = latest.current;
    const state = current.current;
    if (
      !selected.draftId ||
      draft.current !== selected.draftId ||
      state.saved?.draftId !== selected.draftId ||
      !equal(state.saved.intent, selected.intent) ||
      state.pending ||
      state.storageError ||
      !state.saved.review
    )
      return;
    let saved = structuredClone(state.saved);
    if (!saved.submission) {
      if (
        retry ||
        !equal(saved.intent, selected.intent) ||
        !sameSettings(saved.review!.settings, selected.settings) ||
        !sameAdoption(saved.review!, selected.adoption)
      )
        return;
      const review = saved.review!;
      const adoption = 'adoption' in review ? review.adoption : undefined;
      saved.submission = TelosWorkRoleSetupRequestSchema.parse({
        ...('version' in review.settings ? { version: 2 } : {}),
        itemId: saved.intent.itemId,
        role: saved.intent.role,
        requestId: createBrowserId(),
        expectedRevision: review.context.brief.revision,
        expectedAssignmentRevision: review.expectedAssignmentRevision,
        settings: review.settings,
        contextSelection: review.context,
        // An existing chat is either the first owner or an explicit replacement.
        ...(adoption
          ? {
              adoption,
              ...('replacedConversationId' in review && review.replacedConversationId
                ? {
                    replacement: {
                      conversationId: review.replacedConversationId,
                      assignmentRevision: review.expectedAssignmentRevision,
                    },
                  }
                : { createOnly: true }),
            }
          : {}),
      });
    }
    try {
      persist(saved);
    } catch {
      update({
        ...state,
        error: 'The original role request could not be saved. Setup has not been sent.',
        storageError: true,
      });
      return;
    }
    const operation = ++generation.current;
    const draftId = selected.draftId;
    update({ ...state, saved, pending: 'setup', error: null });
    try {
      let result;
      const ordinary = TelosOrdinaryWorkRoleSetupInputSchema.safeParse(saved.submission);
      if (ordinary.success) {
        if (saved.review!.presentationRef) {
          if (!selected.api.setupReviewedOrdinaryRole)
            throw Error('Original ordinary reviewed setup route unavailable');
          result = await selected.api.setupReviewedOrdinaryRole({
            version: 2,
            input: structuredClone(ordinary.data),
            presentationRef: structuredClone(saved.review!.presentationRef),
          });
        } else {
          if (!selected.api.setupOrdinaryRole)
            throw Error('Original ordinary setup route unavailable');
          result = await selected.api.setupOrdinaryRole(structuredClone(ordinary.data));
        }
      } else if (saved.review!.presentationRef) {
        if (!selected.api.setupReviewedRole)
          throw new Error('Original reviewed setup route unavailable');
        result = await selected.api.setupReviewedRole({
          version: 1,
          input: TelosWorkRoleSetupInputSchema.parse(structuredClone(saved.submission!)),
          presentationRef: structuredClone(saved.review!.presentationRef),
        });
      } else
        result = await selected.api.setupRole(
          TelosWorkRoleSetupInputSchema.parse(structuredClone(saved.submission!)),
        );
      const receipt = TelosWorkCommandReceiptSchema.parse(result);
      if (!active(operation, draftId, selected.intent)) return;
      const conversationId = boundConversation(receipt, saved);
      saved = { ...saved, receipt };
      persist(saved);
      update({ saved, pending: null, error: null, uncertain: false, storageError: false });
      // Adopted chats keep their own drafts; hosts must not move this one into them.
      if (sameAdoption(saved.review!, null)) latest.current.onBound?.(conversationId);
      else latest.current.onBound?.(conversationId, true);
    } catch (error) {
      if (!active(operation, draftId, selected.intent)) return;
      const recovery = TelosWorkRoleSetupRecoverySchema.safeParse(
        error instanceof TelosWorkApiError ? error.recovery : undefined,
      );
      if (
        error instanceof TelosWorkApiError &&
        error.status === 409 &&
        error.code === 'conflict' &&
        recovery.success &&
        recovery.data.outcome === 'rejected_before_allocation' &&
        recovery.data.requestId === saved.submission!.requestId
      ) {
        const rejected = StoredSchema.parse({
          ...saved,
          submission: null,
          review: null,
          receipt: null,
          rejections: [
            ...saved.rejections,
            {
              submission: saved.submission!,
              recovery: recovery.data,
              ...(saved.review?.presentationRef
                ? {
                    presentationRef: saved.review.presentationRef,
                    presentation: saved.review.presentation,
                  }
                : {}),
            },
          ],
        });
        try {
          // The history and release share a verified write. Never release in
          // memory first or overwrite a newer request saved by another tab.
          persist(rejected, saved.submission!);
          update({
            saved: rejected,
            pending: null,
            uncertain: false,
            storageError: false,
            error: rejectedMessage,
          });
        } catch {
          update({
            ...current.current,
            pending: null,
            uncertain: true,
            storageError: true,
            error:
              'The rejection could not be saved in device storage. Keep this draft to preserve its original request.',
          });
        }
      } else
        update({
          ...current.current,
          pending: null,
          uncertain: true,
          error: 'Setup could not be confirmed. Retry to recover the same request.',
        });
    }
  };
  // Effects load the next draft after commit. Never expose the previous render's
  // receipt/context, or enable its actions, in the intervening render.
  const ownsState =
    draft.current === options.draftId &&
    (!state.saved ||
      (state.saved.draftId === options.draftId && equal(state.saved.intent, options.intent)));
  const visibleState: State = ownsState
    ? state
    : { saved: null, pending: null, error: null, storageError: true, uncertain: false };
  let boundConversationId: string | null = null;
  if (visibleState.saved?.receipt) {
    try {
      boundConversationId = boundConversation(visibleState.saved.receipt, visibleState.saved);
    } catch {
      /* Preserve the original request for explicit recovery. */
    }
  }
  return {
    retainedSettings:
      visibleState.saved?.review?.settings ?? visibleState.saved?.submission?.settings ?? null,
    context: visibleState.saved?.review?.context ?? null,
    presentation: visibleState.saved?.review?.presentation,
    presentationRef: visibleState.saved?.review?.presentationRef,
    pending: visibleState.pending,
    error: visibleState.error,
    uncertain: visibleState.uncertain,
    rejectedBeforeAllocation:
      !!visibleState.saved?.rejections.length &&
      !visibleState.saved.review &&
      !visibleState.saved.submission,
    locked: visibleState.storageError || visibleState.saved?.submission != null,
    canConfirm:
      !visibleState.pending &&
      !visibleState.storageError &&
      !visibleState.saved?.submission &&
      visibleState.saved?.review != null &&
      equal(visibleState.saved.intent, options.intent) &&
      sameSettings(visibleState.saved.review.settings, options.settings) &&
      sameAdoption(visibleState.saved.review, options.adoption),
    boundConversationId,
    /** The retained review assigns an existing chat rather than a new one. */
    adopted: Boolean(
      visibleState.saved?.review &&
      'adoption' in visibleState.saved.review &&
      visibleState.saved.review.adoption,
    ),
    replacing:
      visibleState.saved?.intent.mode === 'assign' &&
      (visibleState.saved.review?.expectedAssignmentRevision ?? 0) > 0,
    review,
    confirm: () => submit(false),
    retry: () => (current.current.saved?.submission ? submit(true) : review()),
  };
}
