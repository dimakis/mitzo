import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  SessionLaunchConfigSchema,
  SessionLaunchRecordSchema,
  type SessionLaunchConfig,
  type SessionLaunchRecord,
  type SessionLaunchReviewTarget,
  type TelosSessionLaunchScope,
  TelosOrdinaryWorkReviewedRoleSetupInputSchema,
  type TelosOrdinaryWorkReviewedRoleSetupInput,
  type TelosWorkRoleContextReview,
} from '@mitzo/protocol';
import { z } from 'zod';

export class SessionLaunchError extends Error {
  constructor(
    message: string,
    readonly status = 409,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
/** Only pre-allocation validation can certify that this proposal is editable. */
export class SessionLaunchPreflightError extends SessionLaunchError {
  readonly code = 'session_launch_preflight_refused';
  readonly effectStatus = 'not_started';
  /** What refused, without advice that only a pending card can follow. */
  readonly reason: string;
  constructor(message: string, status?: number, options?: ErrorOptions & { reason?: string }) {
    super(message, status, options);
    this.reason = options?.reason ?? message;
  }
}
export type SessionLaunchEdits = {
  title: string;
  prompt: string;
  configuration: SessionLaunchConfig;
};
export type SessionLaunchApprovalEffect = (database: Database.Database) => void;
export type ReviewerNoticeOutcome = NonNullable<SessionLaunchRecord['reviewerNotice']>['outcome'];
export type RetainedSessionLaunch = SessionLaunchRecord & {
  allocationId: string | null;
  commandId: string | null;
  preparationId: string | null;
  telosReviewOwner?: string;
  telosSetup?: TelosOrdinaryWorkReviewedRoleSetupInput;
  /** The proposer's operator login, so a lapse can wake it while that login is current. */
  reviewerAuthSessionId?: string;
};
export function publicSessionLaunchRecord(record: RetainedSessionLaunch): SessionLaunchRecord {
  const publicRecord: Partial<RetainedSessionLaunch> = { ...record };
  delete publicRecord.allocationId;
  delete publicRecord.commandId;
  delete publicRecord.preparationId;
  delete publicRecord.telosReviewOwner;
  delete publicRecord.telosSetup;
  delete publicRecord.reviewerAuthSessionId;
  return SessionLaunchRecordSchema.parse(publicRecord);
}
type Envelope = {
  owner: string;
  fingerprint: string;
  claimed: boolean;
  record: RetainedSessionLaunch;
};
const retainedRecord = SessionLaunchRecordSchema.extend({
  allocationId: z.uuid().nullable(),
  commandId: z.uuid().nullable(),
  preparationId: z.string().min(1).nullable(),
  telosReviewOwner: z.string().min(1).optional(),
  telosSetup: TelosOrdinaryWorkReviewedRoleSetupInputSchema.optional(),
  reviewerAuthSessionId: z.string().min(1).optional(),
});
const envelopeSchema = z.strictObject({
  owner: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  claimed: z.boolean(),
  record: retainedRecord,
});
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
/** The source of the operator-approved launch that created `sessionId`: the
 * requesting chat, or a `seat-rotation:<id>` source for a seat rotation. */
export function launchRequester(
  store: Pick<SessionLaunchStore, 'forSession'>,
  sessionId: string,
): string | undefined {
  return store.forSession(sessionId, 'user').find((record) => record.childSessionId === sessionId)
    ?.sourceSessionId;
}

/** Private request ledger shares the ordinary EventStore's backup lifetime.
 * It records intent and parentage; ordinary command receipts own execution. */
export class SessionLaunchStore {
  private db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_launch_requests (
      proposal_id TEXT PRIMARY KEY, owner TEXT NOT NULL, source_session_id TEXT NOT NULL,
      request_id TEXT NOT NULL, child_session_id TEXT, data TEXT NOT NULL,
      UNIQUE(owner,source_session_id,request_id));
      CREATE INDEX IF NOT EXISTS idx_session_launch_child ON session_launch_requests(child_session_id);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_chat_links (
      owner TEXT NOT NULL, first_id TEXT NOT NULL, second_id TEXT NOT NULL,
      first_title TEXT NOT NULL, second_title TEXT NOT NULL,
      PRIMARY KEY(owner,first_id,second_id));`);
  }
  close() {
    this.db.close();
  }
  /** Symmetric navigation only: never an authorization, launch or copied history. */
  link(owner: string, first: string, second: string, firstTitle: string, secondTitle: string) {
    if (first === second) throw new SessionLaunchError('Choose a different chat.', 400);
    if (first > second)
      [first, second, firstTitle, secondTitle] = [second, first, secondTitle, firstTitle];
    this.db
      .prepare('INSERT OR IGNORE INTO session_chat_links VALUES(?,?,?,?,?)')
      .run(owner, first, second, firstTitle, secondTitle);
  }
  unlink(owner: string, first: string, second: string) {
    if (first > second) [first, second] = [second, first];
    this.db
      .prepare('DELETE FROM session_chat_links WHERE owner=? AND first_id=? AND second_id=?')
      .run(owner, first, second);
  }
  linked(sessionId: string, owner: string): Array<{ sessionId: string; title: string }> {
    const rows = this.db
      .prepare(
        'SELECT first_id,second_id,first_title,second_title FROM session_chat_links WHERE owner=? AND (first_id=? OR second_id=?) ORDER BY rowid DESC',
      )
      .all(owner, sessionId, sessionId) as Array<{
      first_id: string;
      second_id: string;
      first_title: string;
      second_title: string;
    }>;
    return rows.map((row) =>
      row.first_id === sessionId
        ? { sessionId: row.second_id, title: row.second_title }
        : { sessionId: row.first_id, title: row.first_title },
    );
  }
  private read(id: string): Envelope {
    const row = this.db
      .prepare('SELECT data FROM session_launch_requests WHERE proposal_id=?')
      .get(id) as { data: string } | undefined;
    if (!row) throw new SessionLaunchError('Session launch not found.', 404);
    return envelopeSchema.parse(JSON.parse(row.data));
  }
  private save(envelope: Envelope) {
    envelope = envelopeSchema.parse(envelope);
    this.db
      .prepare('UPDATE session_launch_requests SET child_session_id=?,data=? WHERE proposal_id=?')
      .run(envelope.record.childSessionId, JSON.stringify(envelope), envelope.record.proposalId);
    return structuredClone(envelope.record);
  }
  private mutate(id: string, action: (entry: Envelope) => void) {
    return this.db
      .transaction(() => {
        const entry = this.read(id);
        action(entry);
        return this.save(entry);
      })
      .immediate();
  }
  get(id: string, owner: string): RetainedSessionLaunch {
    const entry = this.read(id);
    if (entry.owner !== owner) throw new SessionLaunchError('Session launch not found.', 404);
    return structuredClone(entry.record);
  }
  forRequest(
    sourceSessionId: string,
    owner: string,
    requestId: string,
  ): RetainedSessionLaunch | undefined {
    const row = this.db
      .prepare(
        'SELECT data FROM session_launch_requests WHERE owner=? AND source_session_id=? AND request_id=?',
      )
      .get(owner, sourceSessionId, requestId) as { data: string } | undefined;
    return row ? envelopeSchema.parse(JSON.parse(row.data)).record : undefined;
  }
  forSession(sessionId: string, owner: string): RetainedSessionLaunch[] {
    return (
      this.db
        .prepare(
          'SELECT data FROM session_launch_requests WHERE owner=? AND (source_session_id=? OR child_session_id=?) ORDER BY rowid',
        )
        .all(owner, sessionId, sessionId) as Array<{ data: string }>
    ).map((row) => envelopeSchema.parse(JSON.parse(row.data)).record);
  }
  propose(
    input: SessionLaunchEdits & {
      operatorId: string;
      sourceSessionId: string;
      requestId: string;
      originalInput?: unknown;
      telos?: TelosSessionLaunchScope;
      telosReview?: TelosWorkRoleContextReview;
      telosReviewOwner?: string;
      review?: SessionLaunchReviewTarget;
      reviewerAutoStart?: { seatId: string; startedAt: number; idleMinutes: number };
      lapsesAt?: number;
      reviewerAuthSessionId?: string;
    },
  ): RetainedSessionLaunch {
    return this.db
      .transaction(() => {
        SessionLaunchConfigSchema.parse(input.configuration);
        const fingerprint = createHash('sha256')
          .update(
            JSON.stringify(
              canonical(
                input.telos
                  ? { originalInput: input.originalInput ?? input, telos: input.telos }
                  : (input.originalInput ?? input),
              ),
            ),
          )
          .digest('hex');
        const row = this.db
          .prepare(
            'SELECT data FROM session_launch_requests WHERE owner=? AND source_session_id=? AND request_id=?',
          )
          .get(input.operatorId, input.sourceSessionId, input.requestId) as
          { data: string } | undefined;
        if (row) {
          const previous = envelopeSchema.parse(JSON.parse(row.data));
          if (previous.fingerprint !== fingerprint)
            throw new SessionLaunchError('Session launch request identity changed.');
          return previous.record;
        }
        const now = Date.now();
        const record: RetainedSessionLaunch = {
          proposalId: randomUUID(),
          requestId: input.requestId,
          sourceSessionId: input.sourceSessionId,
          title: input.title,
          prompt: input.prompt,
          configuration: structuredClone(input.configuration),
          ...(input.telos ? { telos: structuredClone(input.telos) } : {}),
          ...(input.telosReview
            ? {
                telosReview: structuredClone(input.telosReview),
                telosReviewOwner: input.telosReviewOwner,
              }
            : {}),
          ...(input.review ? { review: structuredClone(input.review) } : {}),
          ...(input.reviewerAutoStart
            ? { reviewerAutoStart: structuredClone(input.reviewerAutoStart) }
            : {}),
          ...(input.lapsesAt !== undefined ? { lapsesAt: input.lapsesAt } : {}),
          ...(input.reviewerAuthSessionId
            ? { reviewerAuthSessionId: input.reviewerAuthSessionId }
            : {}),
          revision: 1,
          state: 'pending',
          childSessionId: null,
          createdAt: now,
          updatedAt: now,
          allocationId: null,
          commandId: null,
          preparationId: null,
        };
        const envelope: Envelope = { owner: input.operatorId, fingerprint, claimed: false, record };
        envelopeSchema.parse(envelope);
        this.db
          .prepare('INSERT INTO session_launch_requests VALUES(?,?,?,?,?,?)')
          .run(
            record.proposalId,
            input.operatorId,
            input.sourceSessionId,
            input.requestId,
            null,
            JSON.stringify(envelope),
          );
        return structuredClone(record);
      })
      .immediate();
  }
  approve(
    id: string,
    owner: string,
    edits: SessionLaunchEdits,
    expectedRevision: number,
    beforeApply?: SessionLaunchApprovalEffect,
  ) {
    edits = SessionLaunchRecordSchema.pick({
      title: true,
      prompt: true,
      configuration: true,
    }).parse({
      title: edits.title,
      prompt: edits.prompt,
      configuration: edits.configuration,
    });
    this.get(id, owner);
    return this.mutate(id, (entry) => {
      const r = entry.record;
      if (r.state !== 'pending') {
        if (r.state === 'cancelled') throw new SessionLaunchError('Session launch was cancelled.');
        if (
          !isDeepStrictEqual(
            { title: r.title, prompt: r.prompt, configuration: r.configuration },
            edits,
          )
        )
          throw new SessionLaunchError('The approved launch identity changed.');
        return;
      }
      if (r.revision !== expectedRevision)
        throw new SessionLaunchError('Session launch revision changed.');
      beforeApply?.(this.db);
      Object.assign(r, structuredClone(edits), {
        allocationId: randomUUID(),
        commandId: r.telos ? null : randomUUID(),
        state: 'starting',
        revision: r.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  /** A lost controller never automatically repeats preparation or dispatch. */
  claimStart(id: string): boolean {
    return this.db
      .transaction(() => {
        const entry = this.read(id);
        if (entry.claimed || entry.record.state !== 'starting') return false;
        entry.claimed = true;
        this.save(entry);
        return true;
      })
      .immediate();
  }
  claimResume(id: string, owner: string, expectedRevision: number) {
    this.get(id, owner);
    return this.mutate(id, (entry) => {
      if (entry.record.state !== 'uncertain' || entry.record.revision !== expectedRevision)
        throw new SessionLaunchError(
          'Startup changed. Reload its current receipt before resuming.',
        );
      if (!entry.record.allocationId || (!entry.record.telos && !entry.record.commandId))
        throw new SessionLaunchError('Original startup operation required.');
      entry.claimed = true;
      Object.assign(entry.record, {
        state: 'starting',
        error: undefined,
        revision: entry.record.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  markPrepared(id: string, childSessionId: string, preparationId: string) {
    return this.mutate(id, (entry) => {
      const r = entry.record;
      if (r.telos)
        throw new SessionLaunchError('Work-bound creation requires its assignment receipt.');
      if (
        (r.childSessionId && r.childSessionId !== childSessionId) ||
        (r.preparationId && r.preparationId !== preparationId)
      )
        throw new SessionLaunchError('Allocated session identity changed.');
      if (!['starting', 'created', 'uncertain'].includes(r.state))
        throw new SessionLaunchError('Launch is not starting.');
      Object.assign(r, {
        childSessionId,
        preparationId,
        state: r.state === 'uncertain' ? 'uncertain' : 'created',
        revision: r.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  markRunning(id: string) {
    return this.mutate(id, (entry) => {
      if (
        entry.record.telos ||
        !entry.record.childSessionId ||
        !['starting', 'created', 'uncertain', 'running'].includes(entry.record.state)
      )
        throw new SessionLaunchError('Allocated session required.');
      Object.assign(entry.record, {
        state: 'running',
        error: undefined,
        revision: entry.record.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  markAssigned(id: string, childSessionId: string, preparationId: string) {
    return this.mutate(id, (entry) => {
      const r = entry.record;
      if (!r.telos || r.commandId || !['starting', 'uncertain', 'assigned'].includes(r.state))
        throw new SessionLaunchError('A work-bound creation request is required.');
      if (r.childSessionId && r.childSessionId !== childSessionId)
        throw new SessionLaunchError('Assigned session identity changed.');
      if (r.preparationId && r.preparationId !== preparationId)
        throw new SessionLaunchError('Assigned preparation identity changed.');
      if (r.state === 'assigned') return;
      Object.assign(r, {
        childSessionId,
        preparationId,
        state: 'assigned',
        error: undefined,
        revision: r.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  /** Freeze the bridge to the existing role owner before allocation. A racing
   * recovery reuses the first preparation; it cannot replace its fingerprint. */
  retainTelosSetup(id: string, owner: string, setup: TelosOrdinaryWorkReviewedRoleSetupInput) {
    this.get(id, owner);
    const parsed = TelosOrdinaryWorkReviewedRoleSetupInputSchema.parse(setup);
    const record = this.mutate(id, (entry) => {
      const r = entry.record;
      if (
        !r.telos ||
        !r.telosReview ||
        !['starting', 'uncertain'].includes(r.state) ||
        parsed.input.requestId !== id ||
        parsed.input.itemId !== r.telos.itemId ||
        parsed.input.role !== r.telos.role ||
        parsed.input.expectedRevision !== r.telos.expectedRevision ||
        parsed.input.createOnly !== (r.telos.replacement ? undefined : true) ||
        parsed.input.expectedAssignmentRevision !==
          (r.telos.replacement?.assignmentRevision ?? 0) ||
        !isDeepStrictEqual(parsed.input.replacement, r.telos.replacement) ||
        !isDeepStrictEqual(
          parsed.input.adoption,
          r.telos.adoption
            ? (({ title: _title, ...selected }) => selected)(r.telos.adoption)
            : undefined,
        ) ||
        !isDeepStrictEqual(parsed.input.contextSelection, r.telosReview.selection) ||
        !isDeepStrictEqual(parsed.presentationRef, r.telosReview.presentationRef)
      )
        throw new SessionLaunchError('Original reviewed work setup required.');
      if (!r.telosSetup) r.telosSetup = parsed;
    });
    return record.telosSetup!;
  }
  fail(id: string, error: string, uncertain = false) {
    return this.mutate(id, (entry) => {
      if (['running', 'assigned', 'cancelled'].includes(entry.record.state)) return;
      const state = uncertain ? 'uncertain' : 'failed';
      if (entry.record.state === state && entry.record.error === error) return;
      Object.assign(entry.record, {
        state,
        error,
        revision: entry.record.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  cancel(id: string, owner: string, expectedRevision: number) {
    this.get(id, owner);
    return this.mutate(id, (entry) => {
      if (entry.record.state === 'cancelled') return;
      if (entry.record.state !== 'pending')
        throw new SessionLaunchError('Only a pending launch can be cancelled.');
      if (entry.record.revision !== expectedRevision)
        throw new SessionLaunchError('Session launch revision changed.');
      Object.assign(entry.record, {
        state: 'cancelled',
        revision: entry.record.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  private reviewerRows(where: string, ...params: unknown[]): RetainedSessionLaunch[] {
    return (
      this.db
        .prepare(`SELECT data FROM session_launch_requests WHERE ${where} ORDER BY rowid`)
        .all(...params) as Array<{ data: string }>
    ).map((row) => envelopeSchema.parse(JSON.parse(row.data)).record);
  }
  /** Auto-started reviewers not yet ended, in one seat or all seats. A reviewer
   * whose start failed or was cancelled holds no slot. */
  liveReviewers(seatId?: string): RetainedSessionLaunch[] {
    return this.reviewerRows(
      `json_extract(data,'$.record.reviewerAutoStart.seatId') IS NOT NULL
       AND json_extract(data,'$.record.reviewerAutoStart.endedAt') IS NULL`,
    ).filter(
      (record) =>
        (seatId === undefined || record.reviewerAutoStart!.seatId === seatId) &&
        !['failed', 'cancelled'].includes(record.state),
    );
  }
  /** Auto-started reviewers that settled failed or cancelled (for example
   * through operator recovery of an uncertain start) but were never ended. */
  settledUnendedReviewers(): RetainedSessionLaunch[] {
    return this.reviewerRows(
      `json_extract(data,'$.record.reviewerAutoStart.seatId') IS NOT NULL
       AND json_extract(data,'$.record.reviewerAutoStart.endedAt') IS NULL
       AND json_extract(data,'$.record.state') IN ('failed','cancelled')`,
    );
  }
  /** The auto-started reviewer whose chat is `childSessionId`, if any. */
  reviewerByChild(childSessionId: string): RetainedSessionLaunch | undefined {
    return this.reviewerRows(
      `child_session_id=? AND json_extract(data,'$.record.reviewerAutoStart.seatId') IS NOT NULL`,
      childSessionId,
    )[0];
  }
  /** Reviewer cards (not auto-started) still pending at or after their lapse time. */
  lapsedReviewCards(now: number): RetainedSessionLaunch[] {
    return this.reviewerRows(
      `json_extract(data,'$.record.state')='pending'
       AND json_extract(data,'$.record.lapsesAt') IS NOT NULL
       AND json_extract(data,'$.record.lapsesAt')<=?`,
      now,
    );
  }
  /** Frees an auto-started reviewer's slot; the first reason is kept. */
  endReviewer(
    id: string,
    reason: NonNullable<SessionLaunchRecord['reviewerAutoStart']>['endReason'] & string,
  ) {
    return this.mutate(id, (entry) => {
      const reviewer = entry.record.reviewerAutoStart;
      if (!reviewer) throw new SessionLaunchError('Not an auto-started reviewer.');
      if (reviewer.endedAt !== undefined) return;
      Object.assign(reviewer, { endedAt: Date.now(), endReason: reason });
      entry.record.revision++;
      entry.record.updatedAt = Date.now();
    });
  }
  /** A pending reviewer card that was not approved in time is cancelled. Only
   * pending cards lapse; one approved meanwhile is left as it is. */
  lapse(id: string) {
    return this.mutate(id, (entry) => {
      const record = entry.record;
      if (record.state !== 'pending' || record.lapsesAt === undefined) return;
      Object.assign(record, {
        state: 'cancelled',
        error: 'Lapsed: the reviewer card was not approved in time.',
        revision: record.revision + 1,
        updatedAt: Date.now(),
      });
    });
  }
  /** Record the proposer notice owed for this reviewer. The same outcome is
   * recorded once; a different later outcome replaces an undelivered one or
   * owes a new notice. Returns the notice to deliver, or undefined if already
   * delivered or abandoned. */
  recordReviewerNotice(
    id: string,
    outcome: ReviewerNoticeOutcome,
    text: (record: RetainedSessionLaunch) => string,
  ) {
    const record = this.mutate(id, (entry) => {
      const previous = entry.record.reviewerNotice;
      if (previous?.outcome === outcome) return;
      entry.record.reviewerNotice = {
        outcome,
        text: text(entry.record).slice(0, 4000),
        recordedAt: Date.now(),
      };
      entry.record.revision++;
      entry.record.updatedAt = Date.now();
    });
    const notice = record.reviewerNotice!;
    return notice.deliveredAt === undefined && notice.abandonedAt === undefined
      ? record
      : undefined;
  }
  /** Close the owed notice: delivered to the proposer, or abandoned after its retry window. */
  settleReviewerNotice(id: string, outcome: ReviewerNoticeOutcome, how: 'delivered' | 'abandoned') {
    return this.mutate(id, (entry) => {
      const notice = entry.record.reviewerNotice;
      if (
        notice?.outcome !== outcome ||
        notice.deliveredAt !== undefined ||
        notice.abandonedAt !== undefined
      )
        return;
      notice[how === 'delivered' ? 'deliveredAt' : 'abandonedAt'] = Date.now();
      entry.record.revision++;
      entry.record.updatedAt = Date.now();
    });
  }
  /** Reviewer notices recorded but neither delivered nor abandoned. */
  pendingReviewerNotices(): RetainedSessionLaunch[] {
    return this.reviewerRows(
      `json_extract(data,'$.record.reviewerNotice.outcome') IS NOT NULL
       AND json_extract(data,'$.record.reviewerNotice.deliveredAt') IS NULL
       AND json_extract(data,'$.record.reviewerNotice.abandonedAt') IS NULL`,
    );
  }
  /** Only after canonical allocation/role owners return a retained release. */
  markReleased(id: string) {
    return this.mutate(id, (entry) => {
      const record = entry.record;
      if (record.state === 'cancelled') return;
      if (!record.telos || record.childSessionId || record.state === 'assigned')
        throw new SessionLaunchError('Original unallocated work request required.');
      record.state = 'cancelled';
      record.error =
        'Reservation safely released after canonical owner reconciliation. Original request and history retained.';
      record.revision++;
      record.updatedAt = Date.now();
    });
  }
}
