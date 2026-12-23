import { parseServerResponse } from './response-validation.js';
import {
  SessionCollaborationIdSchema,
  SessionCollaborationSchema,
  SessionCollaborationListQuerySchema,
  CollaborationBeginSchema,
  CollaborationSourceSetupQuerySchema,
  CollaborationSourceSetupSchema,
  CollaborationPolicyUpdateSchema,
  CollaborationPolicySchema,
  CollaborationViewSchema,
  CollaborationEventsSchema,
  CollaborationCursorSchema,
  CollaborationSnapshotSchema,
  CollaborationJoinSchema,
  CollaborationJoinInputSchema,
  CollaborationJoinReconcileInputSchema,
  CollaborationMessageInputSchema,
  CollaborationMessageSchema,
  CollaborationRecipientReadinessSchema,
  CollaborationStopResultSchema,
  CollaborationStopInputSchema,
  CollaborationAgentStopInputSchema,
  type CollaborationAgentStopInput,
  CollaborationProgressSchema,
  CollaborationPromptReviewInputSchema,
  CollaborationPromptReviewRequestSchema,
  CollaborationPromptReviewResultSchema,
  CollaborationSourceArtifactsSchema,
  CollaborationForwardPrepareRequestSchema,
  CollaborationForwardConfirmRequestSchema,
  CollaborationForwardReadQuerySchema,
  CollaborationForwardReadSchema,
  CollaborationForwardConfirmationSchema,
  type CollaborationForwardPrepareInput,
  type CollaborationForwardConfirmInput,
  type CollaborationPromptReviewInput,
  CollaborationSnapshotReferenceSchema,
  CollaborationSnapshotSelectionSchema,
  CollaborationApplicationReviewInputSchema,
  CollaborationApplicationReviewRequestSchema,
  CollaborationApplicationReviewResultSchema,
  type CollaborationApplicationReviewInput,
  type CollaborationSnapshotSelection,
  type CollaborationPolicyUpdate,
  type CollaborationMessageInput,
  type CollaborationJoinInput,
  type CollaborationJoinReconcileInput,
} from '@mitzo/protocol';
import { z } from 'zod';
import type { ApiFetch } from './api-client.js';

export class CollaborationApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly dispatchNotStarted = false,
  ) {
    super(message);
  }
}
/** Explicit reads and mutations only. No polling, implicit admission or response loops. */
export class CollaborationApiClient {
  constructor(private readonly fetch: ApiFetch) {}
  private path(id: string, suffix: string) {
    return `/api/session-collaborations/${SessionCollaborationIdSchema.parse(id)}/${suffix}`;
  }
  private async request<T>(
    url: string,
    schema: { parse(raw: unknown): T },
    signal?: AbortSignal,
    mutation?: { method: 'PUT' | 'POST'; body: unknown },
  ): Promise<T> {
    const response = await this.fetch(url, {
      credentials: 'include',
      signal,
      ...(mutation
        ? {
            method: mutation.method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(mutation.body),
          }
        : {}),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new CollaborationApiError(
        response.status,
        typeof body?.code === 'string' ? body.code : 'unavailable',
        typeof body?.error === 'string' ? body.error : 'Collaboration unavailable',
        body?.dispatchNotStarted === true,
      );
    }
    return parseServerResponse(schema, await response.json(), url);
  }
  /** One metadata page only; associations do not confer context access or execution authority. */
  listForSession(sessionId: string, after?: string, signal?: AbortSignal) {
    const query = SessionCollaborationListQuerySchema.parse({ sessionId, after });
    const params = new URLSearchParams({ sessionId: query.sessionId });
    if (query.after !== undefined) params.set('after', query.after);
    const schema = z
      .strictObject({
        collaborations: z.array(SessionCollaborationSchema).max(50),
        nextCursor: SessionCollaborationIdSchema.nullable(),
      })
      .refine((page) => {
        let previous = query.after ?? '';
        for (const row of page.collaborations) {
          if (
            row.collaborationId <= previous ||
            !row.participantSessionIds.includes(query.sessionId)
          )
            return false;
          previous = row.collaborationId;
        }
        return (
          page.nextCursor === null ||
          (page.collaborations.length === 50 && page.nextCursor === previous)
        );
      }, 'Collaboration association page changed');
    return this.request(`/api/session-collaborations?${params}`, schema, signal);
  }
  view(id: string, signal?: AbortSignal) {
    return this.request(this.path(id, 'conversation'), CollaborationViewSchema, signal);
  }
  progress(id: string, signal?: AbortSignal) {
    return this.request(
      this.path(id, 'progress'),
      CollaborationProgressSchema.refine(
        (r) => r.collaborationId === id,
        'Conversation progress identity changed',
      ),
      signal,
    );
  }
  recipientReadiness(id: string, sessionId: string, signal?: AbortSignal) {
    CollaborationBeginSchema.shape.sessionId.parse(sessionId);
    return this.request(
      this.path(id, `recipients/${encodeURIComponent(sessionId)}`),
      CollaborationRecipientReadinessSchema.refine(
        (r) => r.collaborationId === id && r.sessionId === sessionId,
        'Recipient identity changed',
      ),
      signal,
    );
  }
  observeSend(id: string, input: CollaborationMessageInput, signal?: AbortSignal) {
    return this.request(
      this.path(id, 'messages/observe'),
      z.strictObject({
        message: CollaborationMessageSchema.nullable(),
        terminal: z.boolean().default(false),
      }),
      signal,
      { method: 'POST', body: CollaborationMessageInputSchema.parse(input) },
    );
  }
  /** Exact original command control only. A requested Stop is not terminal proof. */
  stopSend(
    id: string,
    input: CollaborationMessageInput,
    signal?: AbortSignal,
    recipientSessionIds?: string[],
  ) {
    return this.request(
      this.path(id, 'messages/stop'),
      CollaborationStopResultSchema.refine(
        (r) => r.requestId === input.requestId,
        'Original Stop identity changed',
      ),
      signal,
      {
        method: 'POST',
        body: CollaborationStopInputSchema.parse({
          ...input,
          ...(recipientSessionIds ? { stopRecipientSessionIds: recipientSessionIds } : {}),
        }),
      },
    );
  }
  stopAgents(id: string, input: CollaborationAgentStopInput, signal?: AbortSignal) {
    return this.request(
      this.path(id, 'agents/stop'),
      CollaborationStopResultSchema.refine(
        (result) =>
          result.requestId === input.requestId &&
          result.recipients.length === input.targets.length &&
          result.recipients.every((recipient) =>
            input.targets.some(
              (target) =>
                target.deliveryId === recipient.deliveryId &&
                target.sessionId === recipient.sessionId,
            ),
          ),
        'Original Stop targets changed',
      ),
      signal,
      { method: 'POST', body: CollaborationAgentStopInputSchema.parse(input) },
    );
  }
  /** Observational canonical fresh-flow selection, never arbitrary first-row reuse. */
  sourceSetup(sourceConversationId: string, clientId: string, signal?: AbortSignal) {
    const query = CollaborationSourceSetupQuerySchema.parse({ sourceConversationId, clientId });
    return this.request(
      `/api/session-collaborations/source-setup?${new URLSearchParams(query)}`,
      CollaborationSourceSetupSchema.refine(
        (value) =>
          value.sourceConversationId === query.sourceConversationId &&
          ((value.state !== 'selected' && value.state !== 'participant_history') ||
            value.collaboration.participantSessionIds.includes(query.sourceConversationId)),
        'Collaboration source setup identity changed',
      ),
      signal,
    );
  }
  /** Relationship preparation only; this does not allocate an agent or start a turn. */
  begin(id: string, input: z.infer<typeof CollaborationBeginSchema>, signal?: AbortSignal) {
    const group = SessionCollaborationIdSchema.parse(id);
    const body = CollaborationBeginSchema.parse(input);
    return this.request(
      this.path(group, 'begin'),
      SessionCollaborationSchema.refine(
        (receipt) =>
          receipt.collaborationId === group &&
          receipt.revision === 1 &&
          receipt.participantSessionIds.length === 1 &&
          receipt.participantSessionIds[0] === body.sessionId,
        'Collaboration preparation identity changed',
      ),
      signal,
      { method: 'POST', body },
    );
  }
  events(id: string, after: number, signal?: AbortSignal) {
    const cursor = CollaborationCursorSchema.parse({ after });
    return this.request(
      this.path(id, `events?after=${cursor.after}`),
      CollaborationEventsSchema,
      signal,
    );
  }
  setPolicy(id: string, input: CollaborationPolicyUpdate) {
    return this.request(this.path(id, 'policy'), CollaborationPolicySchema, undefined, {
      method: 'PUT',
      body: CollaborationPolicyUpdateSchema.parse(input),
    });
  }
  snapshot(id: string, snapshotId: string, signal?: AbortSignal) {
    CollaborationSnapshotReferenceSchema.shape.snapshotId.parse(snapshotId);
    return this.request(
      this.path(id, `snapshots/${snapshotId}`),
      CollaborationSnapshotSchema,
      signal,
    );
  }
  /** Source compilation remains disabled; arbitrary client content is never source proof. */
  prepareSnapshot(id: string, input: CollaborationSnapshotSelection) {
    return this.request(this.path(id, 'snapshots'), CollaborationSnapshotSchema, undefined, {
      method: 'POST',
      body: CollaborationSnapshotSelectionSchema.parse(input),
    });
  }
  /** Observational review only; a successful response need not establish capacity. */
  review(
    id: string,
    clientId: string,
    input: CollaborationApplicationReviewInput,
    signal?: AbortSignal,
  ) {
    const body = CollaborationApplicationReviewRequestSchema.parse({
      ...CollaborationApplicationReviewInputSchema.parse(input),
      clientId,
    });
    return this.request(
      this.path(id, 'reviews'),
      CollaborationApplicationReviewResultSchema,
      signal,
      {
        method: 'POST',
        body,
      },
    );
  }
  sourceArtifacts(
    id: string,
    sourceConversationId: string,
    clientId: string,
    signal?: AbortSignal,
  ) {
    const query = CollaborationSourceSetupQuerySchema.parse({ sourceConversationId, clientId });
    return this.request(
      this.path(id, 'context-source-artifacts') + '?' + new URLSearchParams(query),
      CollaborationSourceArtifactsSchema,
      signal,
    );
  }
  prepareForward(
    id: string,
    clientId: string,
    input: CollaborationForwardPrepareInput,
    signal?: AbortSignal,
  ) {
    return this.request(
      this.path(id, 'forwards/prepare'),
      CollaborationForwardReadSchema.refine(
        (r) =>
          r.requestId === input.selection.requestId && r.selection.target.collaborationId === id,
        'Forwarding preparation identity changed',
      ),
      signal,
      {
        method: 'POST',
        body: CollaborationForwardPrepareRequestSchema.parse({ ...input, clientId }),
      },
    );
  }
  confirmForward(
    id: string,
    clientId: string,
    input: CollaborationForwardConfirmInput,
    signal?: AbortSignal,
  ) {
    return this.request(
      this.path(id, 'forwards/confirm'),
      CollaborationForwardConfirmationSchema.refine(
        (r) =>
          r.requestId === input.requestId &&
          r.forward.forwardId === input.forward.forwardId &&
          r.forward.packetSha256 === input.forward.packetSha256 &&
          r.forward.selectionFingerprint === input.forward.selectionFingerprint,
        'Forwarding confirmation identity changed',
      ),
      signal,
      {
        method: 'POST',
        body: CollaborationForwardConfirmRequestSchema.parse({ ...input, clientId }),
      },
    );
  }
  forward(id: string, forwardId: string, clientId: string, signal?: AbortSignal) {
    CollaborationForwardReadSchema.shape.forwardId.parse(forwardId);
    return this.request(
      this.path(id, 'forwards/' + forwardId) +
        '?' +
        new URLSearchParams(CollaborationForwardReadQuerySchema.parse({ clientId })),
      CollaborationForwardReadSchema.refine(
        (r) => r.forwardId === forwardId && r.selection.target.collaborationId === id,
        'Forwarding observation identity changed',
      ),
      signal,
    );
  }
  observeForwardPreparation(id: string, requestId: string, clientId: string, signal?: AbortSignal) {
    CollaborationForwardReadSchema.shape.requestId.parse(requestId);
    return this.request(
      this.path(id, 'forward-preparations/' + requestId) +
        '?' +
        new URLSearchParams(CollaborationForwardReadQuerySchema.parse({ clientId })),
      CollaborationForwardReadSchema.nullable().refine(
        (r) =>
          r === null || (r.requestId === requestId && r.selection.target.collaborationId === id),
        'Forwarding preparation observation identity changed',
      ),
      signal,
    );
  }
  reviewPrompt(
    id: string,
    clientId: string,
    input: CollaborationPromptReviewInput,
    signal?: AbortSignal,
  ) {
    return this.request(
      this.path(id, 'prompt-reviews'),
      CollaborationPromptReviewResultSchema,
      signal,
      {
        method: 'POST',
        body: CollaborationPromptReviewRequestSchema.parse({
          ...CollaborationPromptReviewInputSchema.parse(input),
          clientId,
        }),
      },
    );
  }
  join(id: string, joinId: string, signal?: AbortSignal) {
    CollaborationJoinSchema.shape.joinId.parse(joinId);
    return this.request(this.path(id, `joins/${joinId}`), CollaborationJoinSchema, signal);
  }
  /** The server currently refuses this with execution_unavailable. Never allocate on the client. */
  prepareJoin(id: string, input: CollaborationJoinInput) {
    return this.request(this.path(id, 'joins'), CollaborationJoinSchema, undefined, {
      method: 'POST',
      body: CollaborationJoinInputSchema.parse(input),
    });
  }
  recoverJoin(id: string, joinId: string, signal?: AbortSignal) {
    CollaborationJoinSchema.shape.joinId.parse(joinId);
    return this.request(this.path(id, `joins/${joinId}/recover`), CollaborationJoinSchema, signal, {
      method: 'POST',
      body: {},
    });
  }
  reconcileJoin(
    id: string,
    joinId: string,
    input: CollaborationJoinReconcileInput,
    signal?: AbortSignal,
  ) {
    CollaborationJoinSchema.shape.joinId.parse(joinId);
    return this.request(
      this.path(id, `joins/${joinId}/reconcile`),
      CollaborationJoinSchema,
      signal,
      {
        method: 'POST',
        body: CollaborationJoinReconcileInputSchema.parse(input),
      },
    );
  }
  /** No public dispatch until ordinary delivery is wired and qualified. */
  send(id: string, input: CollaborationMessageInput) {
    return this.request(this.path(id, 'messages'), CollaborationMessageSchema, undefined, {
      method: 'POST',
      body: CollaborationMessageInputSchema.parse(input),
    });
  }
}
