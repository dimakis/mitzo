import type Database from 'better-sqlite3';
import type { SharedConversationSummary } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  collaborationOrigin,
  resolveCollaborationSourceSetup,
} from './collaboration-source-setup-owner.js';
import { isDeepStrictEqual } from 'node:util';
import {
  CollaborationForwardPrepareInputSchema,
  CollaborationForwardConfirmInputSchema,
  CollaborationForwardPreparationSchema,
  CollaborationForwardConfirmationSchema,
  CollaborationForwardReadSchema,
  type CollaborationForwardPreparation,
} from './collaboration-forward.js';
import {
  collaborationForwardSelectionFingerprint,
  validateCollaborationForwardPacket,
} from './collaboration-forward-custody.js';
import {
  SessionCollaborationIdSchema,
  SessionCollaborationSchema,
  type SessionCollaboration,
} from './session-collaboration.js';
import {
  CollaborationContractError as ContractError,
  COLLABORATION_EXECUTION_DISABLED,
  CollaborationPolicyUpdateSchema,
  CollaborationPolicySchema,
  CollaborationSettingsSchema,
  collaborationCapacityOperationKey,
  CollaborationNativeCapacityWitnessSchema,
  CollaborationMessageInputSchema,
  CollaborationMessageOriginSchema,
  CollaborationReplyInputSchema,
  CollaborationMessageSchema,
  CollaborationDeliverySchema,
  CollaborationDeliveryReceiptInputSchema,
  CollaborationSnapshotDraftSchema,
  CollaborationSnapshotSelectionSchema,
  CollaborationSnapshotSchema,
  CollaborationJoinInputSchema,
  CollaborationJoinReconcileInputSchema,
  CollaborationJoinSchema,
  CollaborationAllocationSchema,
  CollaborationEventSchema,
  CollaborationViewSchema,
  CollaborationStateSchema,
  CollaborationCursorSchema,
  CollaborationBeginSchema,
  type CollaborationPolicy,
  type CollaborationSettings,
  type CollaborationDelivery,
  type CollaborationJoin,
  type CollaborationEvent,
  type CollaborationMessageSource,
  type CollaborationMessage,
} from './collaboration-conversation.js';

/** Stable key ordering makes exact semantic retries independent of JSON object key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
function sha(value: unknown) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
interface Owners {
  navigationUnavailable?(identity: { collaborationId: string; sessionId: string }): void;
  membership(id: string): SessionCollaboration | null;
  setMembership(id: string, input: unknown): SessionCollaboration;
  beginMembership(id: string, sourceSessionId: string): SessionCollaboration;
  available(sessionId: string): boolean;
  sourceSetupAvailable(sessionId: string): boolean;
  ordinaryHistoryAvailable(sessionId: string): boolean;
  settings(sessionId: string): CollaborationSettings | undefined;
  /** Existing ordinary preparation/first-command owners supply this proof, never the client. */
  allocation(operationId: string):
    | {
        kind: 'prepared';
        sessionId: string;
        settings: CollaborationSettings;
        firstCommandId: string | null;
      }
    | { kind: 'first-command'; sessionId: string; settings: CollaborationSettings }
    | undefined;
}
type Row = { body: string };
const ReviewCompilationInput = z.strictObject({
  operatorId: z.string().min(1).max(200),
  // Private normalized application intent. Recovery observes retained settings;
  // mutable account/profile resolution must not replace an existing request.
  applicationInputSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  selection: CollaborationSnapshotSelectionSchema,
  settings: z.array(CollaborationSettingsSchema).min(1).max(16),
  // Host-only audience for reviewed context attached to a later explicit prompt.
  // Historical joining reviews omit it and retain their existing contract.
  promptAudience: z
    .strictObject({
      sessionIds: SessionCollaborationSchema.shape.participantSessionIds.refine(
        (value) => value.length > 0,
      ),
      policySequence: z.number().int().nonnegative().safe(),
    })
    .optional(),
});
const ReviewCompilation = ReviewCompilationInput.extend({
  snapshotRequestId: z.uuid(),
  snapshotId: z.uuid().nullable(),
});
const ReviewCapacityWitnesses = z.strictObject({
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
  reviewRequestId: z.uuid(),
  witnesses: z.array(CollaborationNativeCapacityWitnessSchema).min(1).max(16),
});
function reviewContextSha(draft: z.infer<typeof CollaborationSnapshotDraftSchema>) {
  const context = {
    sourceConversationId: draft.sourceConversationId,
    boundary: draft.boundary,
    mode: draft.mode,
    purpose: draft.purpose,
    joiningBrief: draft.joiningBrief,
    messages: draft.messages,
    artifacts: draft.artifacts,
  };
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}
function validateCapacityWitnesses(
  draft: z.infer<typeof CollaborationSnapshotDraftSchema>,
  raw: unknown,
  identity: { collaborationId: string; operatorId: string; requestId: string },
) {
  const witnesses = z.array(CollaborationNativeCapacityWitnessSchema).max(16).parse(raw);
  if (Buffer.byteLength(JSON.stringify(witnesses)) > 512 * 1024)
    throw new ContractError('capacity_refused');
  const native =
    draft.capacity.status === 'ready'
      ? draft.capacity.assessments.filter(
          (assessment) => 'kind' in assessment && assessment.kind === 'nativePreparedRequest',
        )
      : [];
  if (
    native.length !== witnesses.length ||
    new Set(witnesses.map((w) => w.assessment.measurementId)).size !== witnesses.length ||
    witnesses.some(
      (w) =>
        w.contextSha256 !== reviewContextSha(draft) ||
        w.nativeOperationId !==
          `collaboration-review:${createHash('sha256').update(collaborationCapacityOperationKey(identity, w.assessment.settings)).digest('hex')}` ||
        !native.some((a) => sha(a) === sha(w.assessment)),
    )
  )
    throw new ContractError('snapshot_changed');
  return witnesses;
}
/** Slice-2 metadata only. Existing EventStore connection/backup owner; no dispatcher or scheduler.
 * saveSnapshot/acceptMessage/recordDelivery/recordAllocation are trusted host ports, not HTTP writes.
 */
export class CollaborationConversationStore {
  private navigationFailures = new Set<string>();
  constructor(
    private readonly db: Database.Database,
    private readonly owners: Owners,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS collaboration_records (
        collaboration_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL,
        revision INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(collaboration_id,kind,record_id,revision));
      CREATE TABLE IF NOT EXISTS collaboration_events (
        collaboration_id TEXT NOT NULL, sequence INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(collaboration_id,sequence));
      CREATE TABLE IF NOT EXISTS collaboration_requests (
        collaboration_id TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        result TEXT NOT NULL, PRIMARY KEY(collaboration_id,request_id));
      CREATE INDEX IF NOT EXISTS idx_collaboration_request_origin
        ON collaboration_requests(collaboration_id);
      CREATE INDEX IF NOT EXISTS idx_collaboration_message_heads
        ON collaboration_records(collaboration_id,record_id,revision DESC) WHERE kind='message';
    `);
  }
  /** Every send reads membership, policy, history and delivery state several
   * times. Compile each fixed statement once per connection, as the event and
   * replay stores do, instead of re-parsing the same SQL on every call. */
  private readonly statements = new Map<string, Database.Statement>();
  private statement(source: string): Database.Statement {
    let statement = this.statements.get(source);
    if (!statement) {
      statement = this.db.prepare(source);
      this.statements.set(source, statement);
    }
    return statement;
  }
  private group(id: string) {
    SessionCollaborationIdSchema.parse(id);
    const group = this.owners.membership(id);
    if (!group) throw new ContractError('not_found');
    return group;
  }
  private current<T>(group: string, kind: string, key: string, schema: z.ZodType<T>): T | null {
    const row = this.statement(
      `SELECT body FROM collaboration_records
      WHERE collaboration_id=? AND kind=? AND record_id=? ORDER BY revision DESC LIMIT 1`,
    ).get(group, kind, key) as Row | undefined;
    return row ? schema.parse(JSON.parse(row.body)) : null;
  }
  private recent<T>(group: string, kind: 'message' | 'join', schema: z.ZodType<T>): T[] {
    const bound =
      kind === 'message'
        ? "ORDER BY CAST(json_extract(r.body,'$.sequence') AS INTEGER) DESC LIMIT 51"
        : "AND json_extract(r.body,'$.state')<>'linked' ORDER BY r.record_id LIMIT 17";
    const rows = this.statement(
      `SELECT r.body FROM collaboration_records r
      WHERE collaboration_id=? AND kind=? AND NOT EXISTS (SELECT 1 FROM collaboration_records n
      WHERE n.collaboration_id=r.collaboration_id AND n.kind=r.kind AND n.record_id=r.record_id AND n.revision>r.revision)
      ${bound}`,
    ).all(group, kind) as Row[];
    return rows.map((row) => schema.parse(JSON.parse(row.body)));
  }
  private put(group: string, kind: string, key: string, value: unknown) {
    this.statement(
      `INSERT INTO collaboration_records SELECT ?,?,?,
      coalesce(max(revision),0)+1,? FROM collaboration_records WHERE collaboration_id=? AND kind=? AND record_id=?`,
    ).run(group, kind, key, JSON.stringify(value), group, kind, key);
  }
  private cursor(group: string): number {
    return (
      this.statement(
        'SELECT coalesce(max(sequence),0) AS value FROM collaboration_events WHERE collaboration_id=?',
      ).get(group) as { value: number }
    ).value;
  }
  private event(group: string, change: CollaborationEvent['change']) {
    const event = CollaborationEventSchema.parse({
      version: 1,
      collaborationId: group,
      eventId: randomUUID(),
      sequence: this.cursor(group) + 1,
      change,
    });
    this.statement('INSERT INTO collaboration_events VALUES (?,?,?)').run(
      group,
      event.sequence,
      JSON.stringify(event),
    );
    return event;
  }
  /** Commit the result and its retry proof in the same transaction, before any external effects. */
  private mutation<T>(
    group: string,
    requestId: string,
    input: unknown,
    schema: z.ZodType<T>,
    commit: () => T,
    requireGroup = true,
  ): T {
    return this.db
      .transaction(() => {
        SessionCollaborationIdSchema.parse(group);
        if (requireGroup) this.group(group);
        const fingerprint = sha(input);
        const receipt = this.statement(
          'SELECT fingerprint,result FROM collaboration_requests WHERE collaboration_id=? AND request_id=?',
        ).get(group, requestId) as { fingerprint: string; result: string } | undefined;
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) throw new ContractError('request_conflict');
          return schema.parse(JSON.parse(receipt.result));
        }
        const result = schema.parse(commit());
        this.statement('INSERT INTO collaboration_requests VALUES (?,?,?,?)').run(
          group,
          requestId,
          fingerprint,
          JSON.stringify(result),
        );
        return result;
      })
      .immediate();
  }
  /** First Add agent starts from one ordinary source, before any fresh session exists. */
  sourceSetup(sourceConversationId: string) {
    return resolveCollaborationSourceSetup(
      this.db,
      sourceConversationId,
      {
        available: this.owners.sourceSetupAvailable,
        ordinaryHistory: this.owners.ordinaryHistoryAvailable,
        membership: this.owners.membership,
        linkedHistory: (group, sessionId) => !!this.getLinkedJoinForSession(group, sessionId),
      },
      sha,
    );
  }
  /** Chats presentation only. No membership mutation, allocation or control authority.
   * Unknown/ambiguous older records keep their independent navigation. */
  navigation(): Array<{
    sessionId: string;
    sourceConversationId: string;
    collaborationId: string;
  }> {
    return this.navigationProjection(false).relations;
  }
  /** List badges and grouping share one membership scan. No conversation view,
   * message/event projection, provider history or runtime admission is read. */
  listNavigation() {
    return this.navigationProjection(true);
  }
  private navigationProjection(includeSummaries: boolean) {
    const discussions: SharedConversationSummary[] = [];
    const rows = this.statement(
      `SELECT r.collaboration_id, r.revision, r.participant_session_ids FROM session_collaboration_revisions r
      WHERE NOT EXISTS (SELECT 1 FROM session_collaboration_revisions n
      WHERE n.collaboration_id=r.collaboration_id AND n.revision>r.revision) ORDER BY r.collaboration_id`,
    ).all() as Array<{
      collaboration_id: string;
      revision: number;
      participant_session_ids: string;
    }>;
    const groups = rows.map((r) => ({
      id: r.collaboration_id,
      revision: r.revision,
      members: z.array(z.string()).parse(JSON.parse(r.participant_session_ids)),
    }));
    const associations = new Map<string, number>();
    // A synchronous read-only projection shares observations between its badge
    // and navigation consumers; no authority is cached across requests.
    const availability = new Map<string, boolean>();
    const available = (id: string) => {
      if (!availability.has(id)) availability.set(id, this.owners.available(id));
      return availability.get(id)!;
    };
    for (const group of groups)
      for (const id of group.members) associations.set(id, (associations.get(id) ?? 0) + 1);
    const relations = groups.flatMap((group) => {
      const source = collaborationOrigin(this.db, group.id, sha);
      if (
        !source ||
        !group.members.includes(source) ||
        associations.get(source) !== 1 ||
        !available(source)
      )
        return [];
      // A prepared singleton is still ordinary. Retain shared identity after
      // members leave, using membership history rather than a title or activity.
      if (includeSummaries && group.revision > 1) {
        discussions.push({
          collaborationId: group.id,
          sourceConversationId: source,
          membershipRevision: group.revision,
          participantSessionIds: group.members,
          unavailableParticipantSessionIds: group.members.filter((id) => !available(id)),
        });
      }
      return group.members.flatMap((sessionId) => {
        if (sessionId === source || associations.get(sessionId) !== 1 || !available(sessionId))
          return [];
        try {
          const join = this.getLinkedJoinForSession(group.id, sessionId);
          if (!join || !this.continuousMember(this.group(group.id), 1, source)) return [];
          this.navigationFailures.delete(`${group.id}:${sessionId}`);
          return [{ sessionId, sourceConversationId: source, collaborationId: group.id }];
        } catch (error) {
          // Discontinued membership/ambiguous allocations are expected historical
          // states, not permission to erase the independent session. Storage and
          // validation failures propagate to the existing route/emitter diagnostic.
          if (
            error instanceof ContractError &&
            ['allocation_conflict', 'snapshot_changed'].includes(error.code)
          )
            return [];
          if (error instanceof z.ZodError) {
            const key = `${group.id}:${sessionId}`;
            if (!this.navigationFailures.has(key)) {
              this.owners.navigationUnavailable?.({ collaborationId: group.id, sessionId });
              this.navigationFailures.add(key);
            }
            return [];
          }
          throw error;
        }
      });
    });
    return { relations, discussions };
  }
  begin(group: string, raw: unknown) {
    const input = CollaborationBeginSchema.parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'begin', input },
      SessionCollaborationSchema,
      () => {
        if (this.owners.membership(group)) throw new ContractError('conflict');
        if (!this.owners.available(input.sessionId))
          throw new ContractError('unavailable_recipient');
        const enrolled = this.statement(
          `SELECT 1 FROM session_collaboration_revisions r WHERE
        NOT EXISTS (SELECT 1 FROM session_collaboration_revisions n WHERE n.collaboration_id=r.collaboration_id AND n.revision>r.revision)
        AND EXISTS (SELECT 1 FROM json_each(r.participant_session_ids) WHERE value=?) LIMIT 1`,
        ).get(input.sessionId);
        if (enrolled) throw new ContractError('conflict');
        return this.owners.beginMembership(group, input.sessionId);
      },
      false,
    );
  }
  private membership(group: string, expected: number) {
    const current = this.group(group);
    if (current.revision !== expected) throw new ContractError('conflict');
    return current;
  }
  private requireRecipients(group: SessionCollaboration, recipients: string[]) {
    for (const id of recipients) {
      if (!group.participantSessionIds.includes(id)) throw new ContractError('unknown_recipient');
      if (!this.owners.available(id)) throw new ContractError('unavailable_recipient');
    }
  }
  private continuousMember(group: SessionCollaboration, sinceRevision: number, sessionId: string) {
    return (
      group.revision >= sinceRevision &&
      group.participantSessionIds.includes(sessionId) &&
      !this.statement(
        `SELECT 1 FROM session_collaboration_revisions
        WHERE collaboration_id=? AND revision>? AND revision<=? AND NOT EXISTS
        (SELECT 1 FROM json_each(participant_session_ids) WHERE value=?) LIMIT 1`,
      ).get(group.collaborationId, sinceRevision, group.revision, sessionId)
    );
  }
  private policies(group: SessionCollaboration): CollaborationPolicy[] {
    return group.participantSessionIds.map((sessionId) => {
      const policy = this.current(
        group.collaborationId,
        'policy',
        sessionId,
        CollaborationPolicySchema,
      );
      // Re-enrollment never resurrects a previously revoked reader/default-responder policy.
      const removed =
        policy &&
        this.statement(
          `SELECT 1 FROM session_collaboration_revisions
        WHERE collaboration_id=? AND revision>? AND NOT EXISTS
        (SELECT 1 FROM json_each(participant_session_ids) WHERE value=?) LIMIT 1`,
        ).get(group.collaborationId, policy.membershipRevision, sessionId);
      return policy && !removed
        ? policy
        : {
            version: 1,
            sessionId,
            revision: policy?.revision ?? 0,
            membershipRevision: group.revision,
            effectiveFromSequence: 0,
            readsFutureDiscussion: false,
            repliesByDefault: false,
          };
    });
  }
  private policySequence(group: string) {
    return (
      this.statement(
        `SELECT coalesce(max(sequence),0) AS value FROM collaboration_events
      WHERE collaboration_id=? AND json_extract(body,'$.change.kind') IN ('policy','membership')`,
      ).get(group) as { value: number }
    ).value;
  }
  /** Called inside the existing membership owner's immediate transaction. */
  membershipChanged(membership: SessionCollaboration): void {
    if (!this.db.inTransaction) throw new ContractError('invalid_transition');
    const previous = this.statement(
      `SELECT participant_session_ids FROM session_collaboration_revisions
      WHERE collaboration_id=? AND revision=?`,
    ).get(membership.collaborationId, membership.revision - 1) as
      { participant_session_ids: string } | undefined;
    if (!previous) throw new ContractError('conflict');
    const priorIds = SessionCollaborationSchema.shape.participantSessionIds.parse(
      JSON.parse(previous.participant_session_ids),
    );
    for (const sessionId of membership.participantSessionIds) {
      if (priorIds.includes(sessionId)) continue;
      const priorPolicy = this.current(
        membership.collaborationId,
        'policy',
        sessionId,
        CollaborationPolicySchema,
      );
      const reset = CollaborationPolicySchema.parse({
        version: 1,
        sessionId,
        revision: (priorPolicy?.revision ?? 0) + 1,
        membershipRevision: membership.revision,
        effectiveFromSequence: this.cursor(membership.collaborationId) + 2,
        readsFutureDiscussion: false,
        repliesByDefault: false,
      });
      this.put(membership.collaborationId, 'policy', sessionId, reset);
    }
    this.event(membership.collaborationId, {
      kind: 'membership',
      membership,
      policies: this.policies(membership),
    });
  }
  setPolicy(group: string, raw: unknown) {
    const input = CollaborationPolicyUpdateSchema.parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'policy', input },
      CollaborationPolicySchema,
      () => {
        const current = this.membership(group, input.expectedMembershipRevision);
        this.requireRecipients(current, [input.sessionId]);
        const policy = this.current(group, 'policy', input.sessionId, CollaborationPolicySchema);
        if ((policy?.revision ?? 0) !== input.expectedRevision) throw new ContractError('conflict');
        const next = CollaborationPolicySchema.parse({
          version: 1,
          sessionId: input.sessionId,
          revision: input.expectedRevision + 1,
          membershipRevision: current.revision,
          effectiveFromSequence: this.cursor(group) + 2,
          readsFutureDiscussion: input.readsFutureDiscussion,
          repliesByDefault: input.repliesByDefault,
        });
        this.put(group, 'policy', input.sessionId, next);
        this.event(group, { kind: 'policy', policy: next });
        return next;
      },
    );
  }
  /** Observe an exact committed request before considering any new dispatch. */
  getMessageForRequest(
    group: string,
    raw: unknown,
    expectedOrigin?: CollaborationMessage['origin'] | null,
  ) {
    this.group(group);
    const input = CollaborationMessageInputSchema.parse(raw);
    if (input.responders.kind === 'selected') input.responders.sessionIds.sort();
    const row = this.statement(
      'SELECT fingerprint,result FROM collaboration_requests WHERE collaboration_id=? AND request_id=?',
    ).get(group, input.requestId) as { fingerprint: string; result: string } | undefined;
    if (!row) return null;
    const retained = CollaborationMessageSchema.parse(JSON.parse(row.result));
    if (expectedOrigin !== undefined && !isDeepStrictEqual(retained.origin ?? null, expectedOrigin))
      throw new ContractError('request_conflict');
    if (
      row.fingerprint !==
      sha({ kind: 'message', input, ...(retained.origin ? { origin: retained.origin } : {}) })
    )
      throw new ContractError('request_conflict');
    return this.getMessage(group, retained.messageId);
  }
  /** Resolve the same canonical quote for capacity preflight and durable acceptance. */
  resolveMessageReply(
    group: string,
    messageId?: string,
  ): Pick<CollaborationMessage, 'replyToMessageId' | 'inReplyTo'> {
    if (!messageId) return {};
    const original = this.getMessage(group, messageId);
    if (!original || !original.text.trim()) throw new ContractError('snapshot_changed');
    return {
      replyToMessageId: original.messageId,
      inReplyTo: {
        messageId: original.projectionId,
        role: original.author === 'operator' && !original.origin ? 'user' : 'assistant',
        text: original.text,
        ...(original.recordedAt !== undefined ? { timestamp: original.recordedAt } : {}),
      },
    };
  }

  acceptMessage(
    group: string,
    raw: unknown,
    trustedOrigin?: CollaborationMessage['origin'] | null,
  ) {
    const input = CollaborationMessageInputSchema.parse(raw);
    const origin = trustedOrigin ? CollaborationMessageOriginSchema.parse(trustedOrigin) : null;
    if (input.responders.kind === 'selected') input.responders.sessionIds.sort();
    return this.mutation(
      group,
      input.requestId,
      { kind: 'message', input, ...(origin ? { origin } : {}) },
      CollaborationMessageSchema,
      () => {
        const current = this.membership(group, input.expectedMembershipRevision);
        if (origin) this.requireRecipients(current, [origin.sessionId]);
        if (this.policySequence(group) !== input.expectedPolicySequence)
          throw new ContractError('conflict');
        const policies = this.policies(current);
        const responders = (
          input.responders.kind === 'all'
            ? [...current.participantSessionIds]
            : input.responders.kind === 'selected'
              ? input.responders.sessionIds
              : policies.filter((p) => p.repliesByDefault).map((p) => p.sessionId)
        ).sort();
        if (!responders.length) throw new ContractError('no_responders');
        const readers = [
          ...new Set([
            ...responders,
            ...policies.filter((p) => p.readsFutureDiscussion).map((p) => p.sessionId),
          ]),
        ].sort();
        this.requireRecipients(current, readers);
        const settings: Record<string, CollaborationSettings> = {};
        for (const sessionId of readers) {
          const selected = this.owners.settings(sessionId);
          if (!selected) throw new ContractError('unavailable_recipient');
          settings[sessionId] = CollaborationSettingsSchema.parse(selected);
        }
        if (input.snapshot) {
          const review = this.getReviewCompilationForSnapshot(group, input.snapshot.snapshotId);
          if (review?.promptAudience) {
            if (
              review.selection.expectedMembershipRevision !== current.revision ||
              review.promptAudience.policySequence !== input.expectedPolicySequence ||
              readers.some((id) => {
                const index = review.promptAudience!.sessionIds.indexOf(id);
                return index < 0 || !isDeepStrictEqual(review.settings[index], settings[id]);
              })
            )
              throw new ContractError('snapshot_changed');
            this.assertCurrentSnapshotSource(group, input.snapshot.snapshotId);
          }
          // A host-reviewed existing-participant packet may honestly retain
          // unavailable capacity. Only ordinary admission can authorize a turn;
          // the application adapter checks its complete encoded packet first.
          // Historical caller-created snapshots retain their capacity contract.
          this.reviewedSnapshot(
            group,
            input.snapshot,
            Object.values(settings),
            !review?.promptAudience,
          );
        }
        const message = CollaborationMessageSchema.parse({
          version: 1,
          messageId: randomUUID(),
          projectionId: randomUUID(),
          sequence: this.cursor(group) + 1,
          author: 'operator',
          ...(origin ? { origin } : {}),
          source: null,
          replyToDeliveryId: null,
          text: input.text,
          ...this.resolveMessageReply(group, input.replyToMessageId),
          ...(input.images?.length ? { images: input.images } : {}),
          recordedAt: Date.now(),
          membershipRevision: current.revision,
          policySequence: input.expectedPolicySequence,
          policyRevisions: Object.fromEntries(policies.map((p) => [p.sessionId, p.revision])),
          responders,
          readers,
          snapshot: input.snapshot,
          settings,
          deliveries: readers.map((sessionId) => ({
            version: 1,
            deliveryId: randomUUID(),
            sessionId,
            purpose: responders.includes(sessionId) ? 'reply' : 'context',
            revision: 0,
            status: 'pending',
            commandId: null,
            reason: null,
          })),
        });
        this.put(group, 'message', message.messageId, message);
        this.event(group, { kind: 'message', message });
        return message;
      },
    );
  }
  /** Private reservation before asynchronous source reads. Existing ordinary
   * settings and membership are captured once; no context is delivered here. */
  reserveForwardPreparation(group: string, raw: unknown) {
    const { operatorId, input } = z
      .strictObject({
        operatorId: z.string().min(1).max(200).regex(/^\S+$/),
        input: CollaborationForwardPrepareInputSchema,
      })
      .parse(raw);
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > 512 * 1024)
      throw new ContractError('capacity_refused');
    const initial = this.mutation(
      group,
      input.selection.requestId,
      { kind: 'forward-preparation', operatorId, input },
      CollaborationForwardPreparationSchema,
      () => {
        if (input.selection.target.collaborationId !== group)
          throw new ContractError('snapshot_changed');
        const current = this.membership(group, input.selection.target.expectedMembershipRevision);
        this.requireRecipients(current, input.selection.target.sessionIds);
        const settings = Object.fromEntries(
          input.selection.target.sessionIds.map((sessionId) => {
            const selected = this.owners.settings(sessionId);
            if (!selected) throw new ContractError('unavailable_recipient');
            return [sessionId, CollaborationSettingsSchema.parse(selected)];
          }),
        );
        const record = CollaborationForwardPreparationSchema.parse({
          version: 1,
          forwardId: randomUUID(),
          operatorId,
          input,
          selectionFingerprint: collaborationForwardSelectionFingerprint(input.selection),
          settings,
          serialized: null,
          packetSha256: null,
          confirmation: null,
        });
        this.put(group, 'forward-preparation', record.forwardId, record);
        return record;
      },
    );
    return this.privateForward(group, initial.forwardId)!;
  }
  /** Host-private exact original actor/request observation, including pending state. */
  getForwardPreparation(group: string, operatorId: string, requestId: string) {
    const record = this.getRetainedForwardPreparation(group, requestId);
    if (record && record.operatorId !== operatorId) throw new ContractError('request_conflict');
    return record;
  }
  /** Host-private original provenance for renewed ordinary-operator authorization.
   * No access or execution grant; never return this record through a public API. */
  getRetainedForwardPreparation(group: string, requestId: string) {
    this.group(group);
    z.uuid().parse(requestId);
    const receipt = this.statement(
      'SELECT result FROM collaboration_requests WHERE collaboration_id=? AND request_id=?',
    ).get(group, requestId) as { result: string } | undefined;
    if (!receipt) return null;
    const initial = CollaborationForwardPreparationSchema.safeParse(JSON.parse(receipt.result));
    if (!initial.success) throw new ContractError('request_conflict');
    return this.privateForward(group, initial.data.forwardId);
  }
  /** Private provenance observation; the application owner must authorize it. */
  getRetainedForward(group: string, forwardId: string) {
    return this.privateForward(group, forwardId);
  }
  /** If the source was a participant when selected, removal/rejoin cannot
   * silently restore that original sharing grant. External sources still require
   * the ordinary source owner's current authorization and exact material witness. */
  assertCurrentForwardSource(group: string, forwardId: string) {
    const record = this.privateForward(group, forwardId);
    if (!record) throw new ContractError('snapshot_changed');
    const source = record.input.selection.sourceConversationId;
    if (!source) return;
    const revision = record.input.selection.target.expectedMembershipRevision;
    const original = this.statement(
      `SELECT participant_session_ids FROM session_collaboration_revisions
      WHERE collaboration_id=? AND revision=?`,
    ).get(group, revision) as { participant_session_ids: string } | undefined;
    if (!original) throw new ContractError('snapshot_changed');
    const members = SessionCollaborationSchema.shape.participantSessionIds.parse(
      JSON.parse(original.participant_session_ids),
    );
    if (members.includes(source) && !this.continuousMember(this.group(group), revision, source))
      throw new ContractError('snapshot_changed');
  }
  private privateForward(group: string, forwardId: string): CollaborationForwardPreparation | null {
    this.group(group);
    z.uuid().parse(forwardId);
    const record = this.current(
      group,
      'forward-preparation',
      forwardId,
      CollaborationForwardPreparationSchema,
    );
    if (!record) return null;
    const receipt = this.statement(
      'SELECT fingerprint,result FROM collaboration_requests WHERE collaboration_id=? AND request_id=?',
    ).get(group, record.input.selection.requestId) as
      { fingerprint: string; result: string } | undefined;
    if (!receipt) throw new ContractError('snapshot_changed');
    const initial = CollaborationForwardPreparationSchema.parse(JSON.parse(receipt.result));
    if (
      !isDeepStrictEqual(
        { ...record, serialized: null, packetSha256: null, confirmation: null },
        initial,
      ) ||
      receipt.fingerprint !==
        sha({ kind: 'forward-preparation', operatorId: record.operatorId, input: record.input }) ||
      record.input.selection.target.collaborationId !== group ||
      record.selectionFingerprint !==
        collaborationForwardSelectionFingerprint(record.input.selection) ||
      Object.keys(record.settings).sort().join('\0') !==
        [...record.input.selection.target.sessionIds].sort().join('\0') ||
      (record.serialized === null) !== (record.packetSha256 === null)
    )
      throw new ContractError('snapshot_changed');
    if (record.serialized !== null && record.packetSha256 !== null)
      validateCollaborationForwardPacket(record.input, record.serialized, record.packetSha256);
    if (
      record.confirmation &&
      (record.serialized === null ||
        record.confirmation.forward.forwardId !== record.forwardId ||
        record.confirmation.forward.packetSha256 !== record.packetSha256 ||
        record.confirmation.forward.selectionFingerprint !== record.selectionFingerprint ||
        !isDeepStrictEqual(
          record.confirmation.deliveries.map((delivery) => delivery.sessionId),
          record.input.selection.target.sessionIds,
        ) ||
        record.confirmation.deliveries.some(
          (delivery) =>
            delivery.purpose !== 'context' ||
            delivery.status !== 'pending' ||
            delivery.revision !== 0 ||
            delivery.commandId !== null ||
            delivery.reason !== null,
        ))
    )
      throw new ContractError('snapshot_changed');
    return record;
  }
  private assertForwardRecipients(group: string, record: CollaborationForwardPreparation) {
    const current = this.membership(
      group,
      record.input.selection.target.expectedMembershipRevision,
    );
    this.requireRecipients(current, record.input.selection.target.sessionIds);
    for (const sessionId of record.input.selection.target.sessionIds) {
      const selected = this.owners.settings(sessionId);
      if (
        !selected ||
        !isDeepStrictEqual(CollaborationSettingsSchema.parse(selected), record.settings[sessionId])
      )
        throw new ContractError('unavailable_recipient');
    }
  }
  private assertForwardFence(assertCurrent: () => void) {
    if (typeof assertCurrent !== 'function') throw new ContractError('snapshot_changed');
    const asserted: unknown = assertCurrent();
    if (asserted !== undefined) {
      void Promise.resolve(asserted).catch(() => {});
      throw new ContractError('snapshot_changed');
    }
  }
  completeForwardPreparation(
    group: string,
    requestId: string,
    raw: unknown,
    assertCurrent: () => void,
  ) {
    const input = z
      .strictObject({
        operatorId: z.string().min(1).max(200),
        serialized: z.string(),
        packetSha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(raw);
    return this.db
      .transaction(() => {
        const record = this.getForwardPreparation(group, input.operatorId, requestId);
        if (!record) throw new ContractError('not_found');
        if (record.serialized !== null) {
          if (record.serialized !== input.serialized || record.packetSha256 !== input.packetSha256)
            throw new ContractError('request_conflict');
          return this.readForward(group, input.operatorId, record.forwardId);
        }
        validateCollaborationForwardPacket(record.input, input.serialized, input.packetSha256);
        this.assertForwardRecipients(group, record);
        const cursor = this.cursor(group);
        this.assertForwardFence(assertCurrent);
        if (
          this.cursor(group) !== cursor ||
          !isDeepStrictEqual(this.privateForward(group, record.forwardId), record)
        )
          throw new ContractError('conflict');
        this.assertForwardRecipients(group, record);
        this.put(group, 'forward-preparation', record.forwardId, {
          ...record,
          serialized: input.serialized,
          packetSha256: input.packetSha256,
        });
        return this.readForward(group, input.operatorId, record.forwardId);
      })
      .immediate();
  }
  /** No dispatch. A first confirmation only retains context receipts; exact
   * retries observe their immutable identities before any fresh mutation fence. */
  confirmForward(group: string, raw: unknown, assertCurrent: () => void) {
    const { operatorId, input } = z
      .strictObject({
        operatorId: z.string().min(1).max(200),
        input: CollaborationForwardConfirmInputSchema,
      })
      .parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'forward-confirmation', operatorId, input },
      CollaborationForwardConfirmationSchema,
      () => {
        const record = this.privateForward(group, input.forward.forwardId);
        if (!record) throw new ContractError('not_found');
        if (record.operatorId !== operatorId) throw new ContractError('request_conflict');
        if (record.confirmation) throw new ContractError('request_conflict');
        if (
          record.serialized === null ||
          record.packetSha256 !== input.forward.packetSha256 ||
          record.selectionFingerprint !== input.forward.selectionFingerprint ||
          input.expectedMembershipRevision !==
            record.input.selection.target.expectedMembershipRevision
        )
          throw new ContractError('snapshot_changed');
        this.assertForwardRecipients(group, record);
        const current = this.group(group),
          policies = this.policies(current);
        const message = CollaborationMessageSchema.parse({
          version: 1,
          messageId: randomUUID(),
          projectionId: randomUUID(),
          sequence: this.cursor(group) + 1,
          author: 'operator',
          text: record.input.note,
          forward: { forwardId: record.forwardId, packetSha256: record.packetSha256 },
          source: null,
          replyToDeliveryId: null,
          snapshot: null,
          membershipRevision: current.revision,
          policySequence: this.policySequence(group),
          policyRevisions: Object.fromEntries(
            policies.map((policy) => [policy.sessionId, policy.revision]),
          ),
          responders: [],
          readers: record.input.selection.target.sessionIds,
          settings: record.settings,
          deliveries: record.input.selection.target.sessionIds.map((sessionId) => ({
            version: 1,
            deliveryId: randomUUID(),
            sessionId,
            purpose: 'context',
            revision: 0,
            status: 'pending',
            commandId: null,
            reason: null,
          })),
        });
        const confirmation = CollaborationForwardConfirmationSchema.parse({
          version: 1,
          requestId: input.requestId,
          forward: input.forward,
          messageId: message.messageId,
          deliveries: message.deliveries,
        });
        this.assertForwardFence(assertCurrent);
        if (
          this.cursor(group) + 1 !== message.sequence ||
          !isDeepStrictEqual(this.privateForward(group, record.forwardId), record)
        )
          throw new ContractError('conflict');
        this.assertForwardRecipients(group, record);
        this.put(group, 'message', message.messageId, message);
        this.event(group, { kind: 'message', message });
        this.put(group, 'forward-preparation', record.forwardId, { ...record, confirmation });
        return confirmation;
      },
    );
  }
  /** Redacted host observation. Middleware/current source/item access belongs to
   * the caller; exact identities never confer a fresh send or model grant. */
  readForward(group: string, operatorId: string, forwardId: string) {
    return this.db.transaction(() => {
      const record = this.privateForward(group, forwardId);
      if (!record) throw new ContractError('not_found');
      if (record.operatorId !== operatorId) throw new ContractError('request_conflict');
      let deliveries: CollaborationDelivery[] = [];
      if (record.confirmation) {
        const message = this.getMessage(group, record.confirmation.messageId);
        if (
          !message ||
          !isDeepStrictEqual(message.forward, { forwardId, packetSha256: record.packetSha256 }) ||
          message.text !== record.input.note ||
          !isDeepStrictEqual(message.settings, record.settings) ||
          !isDeepStrictEqual(message.readers, record.input.selection.target.sessionIds) ||
          !isDeepStrictEqual(
            message.deliveries.map((delivery) => delivery.deliveryId),
            record.confirmation.deliveries.map((delivery) => delivery.deliveryId),
          )
        )
          throw new ContractError('snapshot_changed');
        deliveries = message.deliveries;
      }
      return CollaborationForwardReadSchema.parse({
        version: 1,
        forwardId,
        requestId: record.input.selection.requestId,
        selection: record.input.selection,
        note: record.input.note,
        selectionFingerprint: record.selectionFingerprint,
        packetSha256: record.packetSha256,
        state: record.confirmation
          ? 'confirmed'
          : record.serialized === null
            ? 'preparing'
            : 'prepared',
        confirmation: record.confirmation,
        deliveries,
      });
    })();
  }
  /** Private exact retained bytes for the ordinary resolver. Not an access,
   * input-format, capacity or dispatch capability and never an HTTP response. */
  getForwardPacket(group: string, raw: unknown) {
    const ref = CollaborationMessageSchema.shape.forward.unwrap().parse(raw);
    const record = this.privateForward(group, ref.forwardId);
    if (!record || record.serialized === null || record.packetSha256 !== ref.packetSha256)
      throw new ContractError('snapshot_changed');
    return { ...record, serialized: record.serialized, packetSha256: ref.packetSha256 };
  }
  /** Host-only receipt, never a scheduler. Unknown external outcomes remain uncertain. */
  recordDelivery(group: string, messageId: string, deliveryId: string, raw: unknown) {
    const input = CollaborationDeliveryReceiptInputSchema.parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'delivery', messageId, deliveryId, input },
      CollaborationDeliverySchema,
      () => {
        const message = this.current(group, 'message', messageId, CollaborationMessageSchema);
        const delivery = message?.deliveries.find((d) => d.deliveryId === deliveryId);
        if (!message || !delivery) throw new ContractError('not_found');
        if (delivery.revision !== input.expectedRevision) throw new ContractError('conflict');
        const transitions: Record<CollaborationDelivery['status'], string[]> = {
          pending: ['queued', 'delivered', 'failed', 'unavailable', 'uncertain'],
          queued: ['delivered', 'failed', 'unavailable', 'uncertain'],
          uncertain: ['delivered', 'failed', 'unavailable'],
          delivered: [],
          failed: [],
          unavailable: [],
        };
        if (
          !transitions[delivery.status].includes(input.status) ||
          (delivery.commandId !== null && input.commandId !== delivery.commandId) ||
          (['queued', 'delivered', 'uncertain'].includes(input.status) && !input.commandId) ||
          (['failed', 'unavailable', 'uncertain'].includes(input.status) && !input.reason)
        )
          throw new ContractError('invalid_transition');
        if (
          delivery.purpose === 'reply' &&
          input.commandId &&
          this.statement(
            `SELECT 1 FROM collaboration_records r, json_each(r.body,'$.deliveries') d
           WHERE r.kind='message' AND NOT EXISTS (
             SELECT 1 FROM collaboration_records newer WHERE newer.collaboration_id=r.collaboration_id
             AND newer.kind=r.kind AND newer.record_id=r.record_id AND newer.revision>r.revision)
           AND json_extract(d.value,'$.commandId')=?
           AND json_extract(d.value,'$.purpose')='reply'
           AND json_extract(d.value,'$.deliveryId')<>? LIMIT 1`,
          ).get(input.commandId, deliveryId)
        )
          throw new ContractError('reply_conflict');
        const next = CollaborationDeliverySchema.parse({
          ...delivery,
          status: input.status,
          revision: delivery.revision + 1,
          commandId: input.commandId,
          reason: input.reason,
        });
        message.deliveries = message.deliveries.map((d) =>
          d.deliveryId === deliveryId ? next : d,
        );
        this.put(group, 'message', messageId, message);
        this.event(group, { kind: 'delivery', messageId, delivery: next });
        return next;
      },
    );
  }
  /** Host-only observation of the exact ordinary command; no request can supply an outcome. */
  recordReplyOutcome(
    group: string,
    messageId: string,
    deliveryId: string,
    read: (
      sessionId: string,
      commandId: string,
    ) => 'completed' | 'failed' | 'interrupted' | 'uncertain' | undefined,
  ) {
    return this.db
      .transaction(() => {
        this.group(group);
        const message = this.current(group, 'message', messageId, CollaborationMessageSchema);
        const delivery = message?.deliveries.find((d) => d.deliveryId === deliveryId);
        if (!message || !delivery || delivery.purpose !== 'reply' || !delivery.commandId)
          throw new ContractError('reply_conflict');
        const observed = read(delivery.sessionId, delivery.commandId);
        const outcome = observed ?? (delivery.outcome ? 'uncertain' : undefined);
        if (!outcome || delivery.outcome === outcome) return;
        if (delivery.outcome && delivery.outcome !== 'uncertain' && outcome !== 'uncertain')
          throw new ContractError('reply_conflict');
        const next = CollaborationDeliverySchema.parse({
          ...delivery,
          outcome,
          revision: delivery.revision + 1,
        });
        message.deliveries = message.deliveries.map((d) =>
          d.deliveryId === deliveryId ? next : d,
        );
        this.put(group, 'message', messageId, message);
        this.event(group, { kind: 'delivery', messageId, delivery: next });
      })
      .immediate();
  }
  /** Host-only attributed projection. The trusted source port must verify the exact ordinary
   * command/message mapping and finalized visible blocks. Context receipts retain the original
   * exchange audience; only a later explicit ordinary command can deliver them.
   */
  recordReply(
    group: string,
    raw: unknown,
    readSource: (
      source: CollaborationMessageSource,
    ) => { text: string; settings: CollaborationSettings } | undefined,
  ) {
    const input = CollaborationReplyInputSchema.parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'reply', input },
      CollaborationMessageSchema,
      () => {
        // A driver may replay the same finalized message with a fresh callback receipt.
        // Its entire source identity and delivery must still match the original projection.
        const key = sha([input.source.conversationId, input.source.messageId]);
        const previous = this.current(group, 'reply-source', key, CollaborationMessageSchema);
        if (previous) {
          if (
            sha(previous.source) !== sha(input.source) ||
            previous.replyToDeliveryId !== input.deliveryId
          )
            throw new ContractError('reply_conflict');
          const origin = this.current(
            group,
            'message',
            input.messageId,
            CollaborationMessageSchema,
          );
          if (!origin?.deliveries.some((delivery) => delivery.deliveryId === input.deliveryId))
            throw new ContractError('reply_conflict');
          return previous;
        }
        const message = this.current(group, 'message', input.messageId, CollaborationMessageSchema);
        const delivery = message?.deliveries.find((row) => row.deliveryId === input.deliveryId);
        if (
          !message ||
          !delivery ||
          delivery.purpose !== 'reply' ||
          !['queued', 'uncertain', 'delivered'].includes(delivery.status) ||
          delivery.sessionId !== input.source.conversationId ||
          delivery.commandId !== input.source.commandId ||
          !message.responders.includes(delivery.sessionId)
        )
          throw new ContractError('reply_conflict');
        const membership = this.group(group);
        this.requireRecipients(membership, [delivery.sessionId]);
        const verified = readSource(structuredClone(input.source));
        if (!verified) throw new ContractError('reply_unavailable');
        if (sha(verified.settings) !== sha(message.settings[delivery.sessionId]))
          throw new ContractError('reply_conflict');
        // The reply belongs to its original authorized exchange. Later checkbox
        // edits never broaden or reinterpret that audience; re-entry cannot restore it.
        const readers = message.readers
          .filter(
            (sessionId) =>
              sessionId !== delivery.sessionId &&
              this.continuousMember(membership, message.membershipRevision, sessionId),
          )
          .sort();
        const settings = Object.fromEntries(
          readers.map((sessionId) => [sessionId, message.settings[sessionId]]),
        );
        const reply = CollaborationMessageSchema.parse({
          version: 1,
          messageId: randomUUID(),
          projectionId: randomUUID(),
          sequence: this.cursor(group) + 1,
          author: { sessionId: delivery.sessionId },
          text: verified.text,
          recordedAt: Date.now(),
          source: input.source,
          replyToDeliveryId: delivery.deliveryId,
          ...this.resolveMessageReply(group, message.messageId),
          membershipRevision: message.membershipRevision,
          policySequence: message.policySequence,
          policyRevisions: message.policyRevisions,
          responders: [],
          readers,
          settings,
          deliveries: readers.map((sessionId) => ({
            version: 1,
            deliveryId: randomUUID(),
            sessionId,
            purpose: 'context',
            revision: 0,
            status: 'pending',
            commandId: null,
            reason: null,
          })),
          snapshot: null,
        });
        this.put(group, 'message', reply.messageId, reply);
        this.put(group, 'reply-source', key, reply);
        this.event(group, { kind: 'message', message: reply });
        return reply;
      },
    );
  }
  /** Persist exact host review intent before asynchronous compilation. */
  reserveReviewCompilation(group: string, raw: unknown) {
    const input = ReviewCompilationInput.parse(raw);
    const reservation = this.mutation(
      group,
      input.selection.requestId,
      { kind: 'review-compilation', input },
      ReviewCompilation,
      () => {
        const membership = this.membership(group, input.selection.expectedMembershipRevision);
        if (
          !membership.participantSessionIds.includes(input.selection.sourceConversationId) &&
          !(
            input.promptAudience &&
            input.selection.sourceConversationId === group &&
            input.selection.mode === 'selected' &&
            !input.selection.artifacts.length
          )
        )
          throw new ContractError('unknown_recipient');
        const record = ReviewCompilation.parse({
          ...input,
          snapshotRequestId: randomUUID(),
          snapshotId: null,
        });
        this.put(group, 'review-compilation', input.selection.requestId, record);
        return record;
      },
    );
    // The immutable request receipt predates compilation. Read its latest result,
    // so exact retries recover before source/capacity owners are invoked again.
    return (
      this.current(group, 'review-compilation', input.selection.requestId, ReviewCompilation) ??
      reservation
    );
  }
  /** Host-private observation of the existing request record; never a readiness grant. */
  getReviewCompilation(group: string, requestId: string) {
    this.group(group);
    z.uuid().parse(requestId);
    return this.current(group, 'review-compilation', requestId, ReviewCompilation);
  }
  /** Private retained review identity, never authority supplied by a browser. */
  getReviewCompilationForSnapshot(group: string, snapshotId: string) {
    this.group(group);
    z.uuid().parse(snapshotId);
    const row = this.statement(
      `SELECT body FROM collaboration_records WHERE collaboration_id=?
       AND kind='review-compilation' AND json_extract(body,'$.snapshotId')=?
       ORDER BY revision DESC LIMIT 1`,
    ).get(group, snapshotId) as Row | undefined;
    return row ? ReviewCompilation.parse(JSON.parse(row.body)) : null;
  }
  completeReviewCompilation(
    group: string,
    requestId: string,
    raw: unknown,
    rawWitnesses: unknown = [],
    assertBeforeCommit?: () => void,
  ) {
    z.uuid().parse(requestId);
    return this.db
      .transaction(() => {
        this.group(group);
        const record = this.current(group, 'review-compilation', requestId, ReviewCompilation);
        if (!record) throw new ContractError('not_found');
        if (record.snapshotId) {
          const completed = this.getSnapshot(group, record.snapshotId);
          if (!completed) throw new ContractError('snapshot_changed');
          return completed;
        }
        this.membership(group, record.selection.expectedMembershipRevision);
        const draft = CollaborationSnapshotDraftSchema.parse(raw);
        const witnesses = validateCapacityWitnesses(draft, rawWitnesses, {
          collaborationId: group,
          operatorId: record.operatorId,
          requestId: record.selection.requestId,
        });
        if (
          draft.capacity.status === 'ready' &&
          draft.capacity.assessments.some(
            (assessment) =>
              !record.settings.some((selected) => sha(selected) === sha(assessment.settings)),
          )
        )
          throw new ContractError('snapshot_changed');
        const { selection } = record;
        if (
          draft.requestId !== requestId ||
          draft.sourceConversationId !== selection.sourceConversationId ||
          sha(draft.boundary) !== sha(selection.boundary) ||
          draft.mode !== selection.mode ||
          draft.purpose !== selection.purpose ||
          draft.joiningBrief !== selection.joiningBrief
        )
          throw new ContractError('snapshot_changed');
        // Renew the original source/material witnesses under this owner's write
        // fence, after identity validation and before any new retained bytes.
        // A promise cannot extend a synchronous SQLite transaction.
        const assertionResult: unknown = assertBeforeCommit?.();
        if (assertionResult !== undefined) {
          if (assertionResult instanceof Promise) void assertionResult.catch(() => {});
          throw new ContractError('snapshot_changed');
        }
        const snapshot = this.saveSnapshot(group, {
          ...draft,
          requestId: record.snapshotRequestId,
        });
        if (witnesses.length)
          this.put(group, 'review-capacity-witnesses', snapshot.snapshotId, {
            snapshotSha256: snapshot.sha256,
            reviewRequestId: record.selection.requestId,
            witnesses,
          });
        this.put(group, 'review-compilation', requestId, {
          ...record,
          snapshotId: snapshot.snapshotId,
        });
        return snapshot;
      })
      .immediate();
  }
  /** Trusted ordinary review/confirmation owners only. Never project native capability
   * identities into snapshots, events or HTTP. Missing historical records confer no proof. */
  getReviewCapacityWitnesses(group: string, snapshotId: string) {
    const snapshot = this.getSnapshot(group, snapshotId);
    if (!snapshot) throw new ContractError('not_found');
    const retained = this.current(
      group,
      'review-capacity-witnesses',
      snapshotId,
      ReviewCapacityWitnesses,
    );
    if (!retained) return [];
    if (retained.snapshotSha256 !== snapshot.sha256) throw new ContractError('snapshot_changed');
    const record = this.current(
      group,
      'review-compilation',
      retained.reviewRequestId,
      ReviewCompilation,
    );
    if (
      !record ||
      record.snapshotId !== snapshotId ||
      record.selection.requestId !== retained.reviewRequestId ||
      retained.witnesses.some(
        (witness) =>
          !record.settings.some((selected) => sha(selected) === sha(witness.assessment.settings)),
      )
    )
      throw new ContractError('snapshot_changed');
    const { version: _version, snapshotId: _snapshotId, sha256: _sha256, ...draft } = snapshot;
    return validateCapacityWitnesses(
      { ...draft, requestId: record.selection.requestId },
      retained.witnesses,
      {
        collaborationId: group,
        operatorId: record.operatorId,
        requestId: record.selection.requestId,
      },
    );
  }
  /** Trusted source compiler only. No public route accepts these bytes. */
  saveSnapshot(group: string, raw: unknown) {
    const draft = structuredClone(raw) as z.infer<typeof CollaborationSnapshotDraftSchema>;
    if (Array.isArray(draft?.messages))
      for (const message of draft.messages) {
        if (Array.isArray(message.blocks))
          for (const block of message.blocks) {
            if (typeof block.content === 'string')
              block.sha256 = createHash('sha256').update(block.content).digest('hex');
          }
      }
    const input = CollaborationSnapshotDraftSchema.parse(draft);
    for (const artifact of input.artifacts) {
      if (artifact.contentBase64 === undefined) continue;
      const bytes = Buffer.from(artifact.contentBase64, 'base64');
      if (
        bytes.toString('base64') !== artifact.contentBase64 ||
        bytes.byteLength !== artifact.sizeBytes ||
        createHash('sha256').update(bytes).digest('hex') !== artifact.sha256
      )
        throw new ContractError('snapshot_changed');
    }
    if (Buffer.byteLength(JSON.stringify(input)) > 512 * 1024)
      throw new ContractError('capacity_refused');
    return this.mutation(
      group,
      input.requestId,
      { kind: 'snapshot', input },
      CollaborationSnapshotSchema,
      () => {
        let previousSequence = -1;
        const messageIds = new Set<string>();
        for (const message of input.messages) {
          if (
            message.conversationId !== input.sourceConversationId ||
            message.sequence > input.boundary.sequence ||
            message.sequence <= previousSequence ||
            messageIds.has(message.messageId) ||
            new Set(message.blocks.map((b) => b.blockId)).size !== message.blocks.length
          )
            throw new ContractError('snapshot_changed');
          previousSequence = message.sequence;
          messageIds.add(message.messageId);
        }
        if (
          new Set(input.artifacts.map((a) => `${a.artifactId}:${a.revision}`)).size !==
          input.artifacts.length
        )
          throw new ContractError('snapshot_changed');
        if (input.summary) {
          const source = this.getSnapshot(group, input.summary.sourceSnapshotId);
          if (
            !source ||
            source.sha256 !== input.summary.sourceSha256 ||
            source.summary ||
            sha([
              source.sourceConversationId,
              source.boundary,
              source.messages,
              source.artifacts,
            ]) !==
              sha([input.sourceConversationId, input.boundary, input.messages, input.artifacts])
          )
            throw new ContractError('snapshot_changed');
        }
        const { requestId: _requestId, ...content } = input;
        const snapshot = CollaborationSnapshotSchema.parse({
          version: 1,
          snapshotId: randomUUID(),
          ...content,
          sha256: sha(content),
        });
        this.put(group, 'snapshot', snapshot.snapshotId, snapshot);
        this.event(group, { kind: 'snapshot', snapshotId: snapshot.snapshotId });
        return snapshot;
      },
    );
  }
  getSnapshot(group: string, snapshotId: string) {
    this.group(group);
    z.uuid().parse(snapshotId);
    const snapshot = this.current(group, 'snapshot', snapshotId, CollaborationSnapshotSchema);
    if (snapshot) {
      const { version: _version, snapshotId: _snapshotId, sha256, ...content } = snapshot;
      if (sha(content) !== sha256) throw new ContractError('snapshot_changed');
    }
    return snapshot;
  }
  private reviewedSnapshot(
    group: string,
    reference: { snapshotId: string; sha256: string },
    settings: CollaborationSettings[],
    requireCapacity = true,
  ) {
    const snapshot = this.getSnapshot(group, reference.snapshotId);
    if (!snapshot || snapshot.sha256 !== reference.sha256)
      throw new ContractError('snapshot_changed');
    const { version: _version, snapshotId: _snapshotId, sha256, ...content } = snapshot;
    if (sha(content) !== sha256) throw new ContractError('snapshot_changed');
    // Silent joining retains content, not a provider request. Unavailable native
    // measurement is honest metadata; actual turns still need ordinary admission.
    if (!requireCapacity && snapshot.capacity.status === 'unverified') {
      const review = this.getReviewCompilationForSnapshot(group, snapshot.snapshotId);
      if (!review) throw new ContractError('capacity_refused');
      if (
        settings.some((selected) => !review.settings.some((saved) => sha(saved) === sha(selected)))
      )
        throw new ContractError('snapshot_changed');
      return snapshot;
    }
    if (snapshot.capacity.status !== 'ready') throw new ContractError('capacity_refused');
    const assessments = snapshot.capacity.assessments;
    if (
      settings.some(
        (selected) => !assessments.some((assessment) => sha(assessment.settings) === sha(selected)),
      )
    )
      throw new ContractError('capacity_refused');
    return snapshot;
  }
  prepareJoin(group: string, raw: unknown) {
    const input = CollaborationJoinInputSchema.parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'join', input },
      CollaborationJoinSchema,
      () => {
        this.membership(group, input.expectedMembershipRevision);
        this.reviewedSnapshot(group, input.snapshot, [input.settings], false);
        if (this.recent(group, 'join', CollaborationJoinSchema).length >= 16)
          throw new ContractError('capacity_refused');
        const join = CollaborationJoinSchema.parse({
          version: 1,
          joinId: randomUUID(),
          name: input.name,
          membershipRevision: input.expectedMembershipRevision,
          settings: input.settings,
          snapshot: input.snapshot,
          allocationOperationId: randomUUID(),
          state: 'pending_preparation',
          sessionId: null,
          linkedFromRevision: null,
          execution: COLLABORATION_EXECUTION_DISABLED,
        });
        this.put(group, 'join', join.joinId, join);
        this.event(group, { kind: 'join', join });
        return join;
      },
    );
  }
  getJoin(group: string, joinId: string) {
    this.group(group);
    z.uuid().parse(joinId);
    return this.current(group, 'join', joinId, CollaborationJoinSchema);
  }
  /** Linked joins are deliberately absent from the pending-join UI projection.
   * Delivery uses the retained owner record and requires uninterrupted membership. */
  getLinkedJoinForSession(group: string, sessionId: string) {
    const membership = this.group(group);
    const rows = this.statement(
      `SELECT r.body FROM collaboration_records r
      WHERE collaboration_id=? AND kind='join' AND json_extract(r.body,'$.sessionId')=?
      AND json_extract(r.body,'$.state')='linked' AND NOT EXISTS (
        SELECT 1 FROM collaboration_records n WHERE n.collaboration_id=r.collaboration_id
        AND n.kind=r.kind AND n.record_id=r.record_id AND n.revision>r.revision) LIMIT 2`,
    ).all(group, sessionId) as Row[];
    if (rows.length > 1) throw new ContractError('allocation_conflict');
    const join = rows.length ? CollaborationJoinSchema.parse(JSON.parse(rows[0].body)) : null;
    if (join && !this.continuousMember(membership, join.linkedFromRevision! + 1, sessionId))
      throw new ContractError('snapshot_changed');
    return join;
  }
  /** Exact request recovery before renewed authority; never creates a join. */
  getJoinForRequest(group: string, raw: unknown) {
    this.group(group);
    const input = CollaborationJoinInputSchema.parse(raw);
    const row = this.statement(
      'SELECT fingerprint,result FROM collaboration_requests WHERE collaboration_id=? AND request_id=?',
    ).get(group, input.requestId) as { fingerprint: string; result: string } | undefined;
    if (!row) return null;
    if (row.fingerprint !== sha({ kind: 'join', input }))
      throw new ContractError('request_conflict');
    return this.getJoin(group, CollaborationJoinSchema.parse(JSON.parse(row.result)).joinId);
  }
  recordAllocation(group: string, joinId: string, raw: unknown) {
    const input = CollaborationAllocationSchema.parse(raw);
    return this.db
      .transaction(() => {
        const join = this.getJoin(group, joinId);
        if (!join) throw new ContractError('not_found');
        if (
          join.allocationOperationId !== input.operationId ||
          sha(join.settings) !== sha(input.settings) ||
          (join.sessionId !== null && join.sessionId !== input.sessionId)
        )
          throw new ContractError('allocation_conflict');
        if (join.sessionId !== null) return join;
        const proof = this.owners.allocation(input.operationId);
        if (
          !proof ||
          proof.sessionId !== input.sessionId ||
          sha(proof.settings) !== sha(join.settings) ||
          !this.owners.available(input.sessionId) ||
          this.statement(
            `SELECT 1 FROM session_collaboration_revisions
          WHERE EXISTS (SELECT 1 FROM json_each(participant_session_ids) WHERE value=?) LIMIT 1`,
          ).get(input.sessionId)
        )
          throw new ContractError('allocation_conflict');
        const next: CollaborationJoin = { ...join, state: 'allocated', sessionId: input.sessionId };
        this.put(group, 'join', joinId, next);
        this.event(group, { kind: 'join', join: next });
        return next;
      })
      .immediate();
  }
  /** Host-authorized explicit re-review only. Original review and allocation remain frozen.
   * The existing request receipt is checked before new-link freshness predicates, so a lost
   * response remains observational after the first command or subsequent membership changes.
   */
  reconcileJoin(group: string, joinId: string, raw: unknown) {
    z.uuid().parse(joinId);
    const input = CollaborationJoinReconcileInputSchema.parse(raw);
    return this.mutation(
      group,
      input.requestId,
      { kind: 'join-reconcile', joinId, input },
      CollaborationJoinSchema,
      () => {
        const join = this.getJoin(group, joinId);
        if (!join) throw new ContractError('not_found');
        if (join.state !== 'allocated' || !join.sessionId)
          throw new ContractError('invalid_transition');
        if (sha(join.snapshot) !== sha(input.snapshot)) throw new ContractError('snapshot_changed');
        this.reviewedSnapshot(group, join.snapshot, [join.settings], false);
        const proof = this.owners.allocation(join.allocationOperationId);
        if (
          !proof ||
          proof.kind !== 'prepared' ||
          proof.firstCommandId !== null ||
          proof.sessionId !== join.sessionId ||
          sha(proof.settings) !== sha(join.settings)
        )
          throw new ContractError('allocation_conflict');
        return this.linkJoin(group, joinId, input.expectedMembershipRevision);
      },
    );
  }
  /** Allocation receipt is committed separately first. A link conflict never reallocates. */
  linkJoin(group: string, joinId: string, expectedMembershipRevision: number) {
    z.number().int().nonnegative().safe().parse(expectedMembershipRevision);
    return this.db
      .transaction(() => {
        const join = this.getJoin(group, joinId);
        if (!join) throw new ContractError('not_found');
        if (join.state === 'linked') {
          if (join.linkedFromRevision !== expectedMembershipRevision)
            throw new ContractError('conflict');
          return join;
        }
        if (join.state !== 'allocated' || !join.sessionId)
          throw new ContractError('invalid_transition');
        const current = this.membership(group, expectedMembershipRevision);
        // Check inside the membership transaction: ordinary command admission can
        // race with the final asynchronous authority check before a fresh link.
        const proof = this.owners.allocation(join.allocationOperationId);
        if (
          !proof ||
          proof.sessionId !== join.sessionId ||
          sha(proof.settings) !== sha(join.settings) ||
          (proof.kind === 'prepared' && proof.firstCommandId !== null)
        )
          throw new ContractError('allocation_conflict');
        if (!this.owners.available(join.sessionId))
          throw new ContractError('unavailable_recipient');
        const currentSettings = this.owners.settings(join.sessionId);
        if (
          !currentSettings ||
          sha(currentSettings) !== sha(join.settings) ||
          this.statement(
            `SELECT 1 FROM session_collaboration_revisions WHERE collaboration_id<>?
          AND EXISTS (SELECT 1 FROM json_each(participant_session_ids) WHERE value=?) LIMIT 1`,
          ).get(group, join.sessionId)
        )
          throw new ContractError('allocation_conflict');
        this.owners.setMembership(group, {
          expectedRevision: expectedMembershipRevision,
          participantSessionIds: [...current.participantSessionIds, join.sessionId],
        });
        const next: CollaborationJoin = {
          ...join,
          state: 'linked',
          linkedFromRevision: expectedMembershipRevision,
        };
        this.put(group, 'join', joinId, next);
        this.event(group, { kind: 'join', join: next });
        return next;
      })
      .immediate();
  }
  events(group: string, after = 0) {
    return this.db.transaction(() => {
      this.group(group);
      CollaborationCursorSchema.parse({ after });
      const highWatermark = this.cursor(group);
      if (after > highWatermark) throw new ContractError('conflict');
      const rows = this.statement(
        'SELECT body FROM collaboration_events WHERE collaboration_id=? AND sequence>? ORDER BY sequence LIMIT 51',
      ).all(group, after) as Row[];
      const events = rows
        .slice(0, 50)
        .map((row) => CollaborationEventSchema.parse(JSON.parse(row.body)));
      return {
        events,
        cursor: events.at(-1)?.sequence ?? after,
        highWatermark,
        hasMore: rows.length > 50,
      };
    })();
  }
  /** Host read at ordinary preparation/dispatch barriers, never an execution grant.
   * Existing exact-ACK recovery does not call this: observed effects are not undone.
   */
  assertCurrentDeliveryRecipient(
    group: string,
    messageId: string,
    deliveryId: string,
    sessionId: string,
  ): void {
    const membership = this.group(group);
    z.uuid().parse(messageId);
    z.uuid().parse(deliveryId);
    const message = this.current(group, 'message', messageId, CollaborationMessageSchema);
    const delivery = message?.deliveries.find((row) => row.deliveryId === deliveryId);
    if (
      !message ||
      !delivery ||
      delivery.sessionId !== sessionId ||
      !message.readers.includes(sessionId) ||
      !this.continuousMember(membership, message.membershipRevision, sessionId)
    )
      throw new ContractError('reply_conflict');
  }
  /** A removed/rejoined source cannot silently restore an old snapshot grant. */
  assertCurrentSnapshotSource(group: string, snapshotId: string) {
    const membership = this.group(group);
    const record = this.getReviewCompilationForSnapshot(group, snapshotId);
    if (
      record?.promptAudience &&
      record.selection.sourceConversationId === group &&
      record.selection.mode === 'selected' &&
      !record.selection.artifacts.length &&
      membership.revision === record.selection.expectedMembershipRevision
    )
      return;
    if (
      !record ||
      !this.continuousMember(
        membership,
        record.selection.expectedMembershipRevision,
        record.selection.sourceConversationId,
      )
    )
      throw new ContractError('snapshot_changed');
  }
  /** Exact host delivery lookup, independent of the bounded recent-message view. */
  getMessage(group: string, messageId: string) {
    this.group(group);
    z.uuid().parse(messageId);
    return this.current(group, 'message', messageId, CollaborationMessageSchema);
  }
  /** Exact retained reply projections; the recent display window never defines results. */
  repliesForDelivery(group: string, messageId: string, deliveryId: string) {
    return this.db.transaction(() => {
      const message = this.getMessage(group, messageId);
      z.uuid().parse(deliveryId);
      const delivery = message?.deliveries.find((row) => row.deliveryId === deliveryId);
      if (!delivery || delivery.purpose !== 'reply') throw new ContractError('reply_conflict');
      if (!delivery.commandId) return [];
      const rows = this.statement(
        `SELECT r.body FROM collaboration_records r
        WHERE collaboration_id=? AND kind='message'
        AND json_extract(body,'$.replyToDeliveryId')=?
        AND NOT EXISTS (SELECT 1 FROM collaboration_records n WHERE n.collaboration_id=r.collaboration_id
          AND n.kind=r.kind AND n.record_id=r.record_id AND n.revision>r.revision)
        ORDER BY CAST(json_extract(body,'$.sequence') AS INTEGER) LIMIT 51`,
      ).all(group, deliveryId) as Row[];
      if (rows.length > 50) throw new ContractError('capacity_refused');
      return rows.map((row) => {
        const reply = CollaborationMessageSchema.parse(JSON.parse(row.body));
        if (
          reply.replyToDeliveryId !== deliveryId ||
          reply.author === 'operator' ||
          reply.author.sessionId !== delivery.sessionId ||
          reply.source?.conversationId !== delivery.sessionId ||
          reply.source.commandId !== delivery.commandId
        )
          throw new ContractError('reply_conflict');
        return reply;
      });
    })();
  }
  /** Host reconciliation keyset, independent of the recent display window. */
  messagesForReplyReconciliation(group: string, after: number, through: number) {
    this.group(group);
    const rows = this.statement(
      `SELECT r.body FROM collaboration_records r
      WHERE collaboration_id=? AND kind='message' AND json_extract(body,'$.author')='operator'
      AND CAST(json_extract(body,'$.sequence') AS INTEGER)>?
      AND CAST(json_extract(body,'$.sequence') AS INTEGER)<=?
      AND EXISTS (SELECT 1 FROM json_each(r.body,'$.deliveries') d
        WHERE json_extract(d.value,'$.purpose')='reply' AND json_extract(d.value,'$.commandId') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM collaboration_records n WHERE n.collaboration_id=r.collaboration_id
        AND n.kind=r.kind AND n.record_id=r.record_id AND n.revision>r.revision)
      ORDER BY CAST(json_extract(body,'$.sequence') AS INTEGER) LIMIT 50`,
    ).all(group, after, through) as Row[];
    return rows.map((row) => CollaborationMessageSchema.parse(JSON.parse(row.body)));
  }
  /** Host-only pending discussion inventory; display pagination never defines delivery. */
  pendingDeliveryPage(group: string, sessionId: string, after: number, through: number) {
    this.group(group);
    z.string().min(1).max(200).parse(sessionId);
    z.number().int().nonnegative().parse(after);
    z.number().int().nonnegative().parse(through);
    const rows = this.statement(
      `SELECT r.body FROM collaboration_records r
      WHERE collaboration_id=? AND kind='message'
      AND CAST(json_extract(body,'$.sequence') AS INTEGER)>?
      AND CAST(json_extract(body,'$.sequence') AS INTEGER)<=?
      AND NOT EXISTS (SELECT 1 FROM collaboration_records n WHERE n.collaboration_id=r.collaboration_id
        AND n.kind=r.kind AND n.record_id=r.record_id AND n.revision>r.revision)
      AND EXISTS (SELECT 1 FROM json_each(r.body,'$.deliveries') d
        WHERE json_extract(d.value,'$.sessionId')=?
        AND json_extract(d.value,'$.commandId') IS NULL
        AND json_extract(d.value,'$.status')='pending')
      ORDER BY CAST(json_extract(body,'$.sequence') AS INTEGER) LIMIT 50`,
    ).all(group, after, through, sessionId) as Row[];
    return rows.map((row) => CollaborationMessageSchema.parse(JSON.parse(row.body)));
  }
  /** Membership, policy and cursor fields of view() without its discussion
   * page. Delivery guards recheck these several times per send; reading and
   * validating the 50-message page each time made sends grow with history. */
  state(group: string) {
    return this.db.transaction(() => this.stateOf(group, this.group(group)))();
  }
  private stateOf(group: string, membership: SessionCollaboration) {
    return CollaborationStateSchema.parse({
      version: 1,
      collaborationId: group,
      membershipRevision: membership.revision,
      participantSessionIds: membership.participantSessionIds,
      unavailableParticipantSessionIds: membership.participantSessionIds.filter(
        (id) => !this.owners.available(id),
      ),
      cursor: this.cursor(group),
      policySequence: this.policySequence(group),
      policies: this.policies(membership),
    });
  }
  view(group: string) {
    return this.db.transaction(() => {
      const membership = this.group(group);
      const messages = this.recent(group, 'message', CollaborationMessageSchema).sort(
        (a, b) => a.sequence - b.sequence,
      );
      return CollaborationViewSchema.parse({
        ...this.stateOf(group, membership),
        seatOrder: (
          this.statement(
            `SELECT seats.value AS sessionId
          FROM session_collaboration_revisions AS revisions, json_each(revisions.participant_session_ids) AS seats
          WHERE revisions.collaboration_id=?
          GROUP BY seats.value ORDER BY MIN(revisions.revision), seats.value`,
          ).all(group) as { sessionId: string }[]
        ).map((row) => row.sessionId),
        messages: messages.slice(-50),
        hasEarlierMessages: messages.length > 50,
        joins: this.recent(group, 'join', CollaborationJoinSchema),
        joinedParticipants: membership.participantSessionIds.flatMap((sessionId) => {
          try {
            const join = this.getLinkedJoinForSession(group, sessionId);
            return join ? [{ sessionId, name: join.name }] : [];
          } catch {
            // Broken/discontinued join identity cannot grant readiness or hide retained replies.
            return [];
          }
        }),
        execution: COLLABORATION_EXECUTION_DISABLED,
      });
    })();
  }
}
