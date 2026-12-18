import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  SessionTimerCreateSchema,
  SessionTimerChangeSchema,
  SessionMessageSendSchema,
  SessionTimerSchema,
  type SessionTimer,
  type PrMonitorDeliveryReason,
  type PrMonitorDeliveryReceipt,
} from '@mitzo/protocol';
import type { AuthSession } from './auth.js';

export class SessionPromptError extends Error {
  constructor(
    message: string,
    readonly status = 409,
    /** The recipient was not ready yet (for example, still settling after a
     * restart or admitting another command). Only refusals proven to have
     * admitted nothing may be retried, and only a bounded number of times. */
    readonly retryable = false,
  ) {
    super(message);
  }
}

/** Waits between automatic retries of a refusal that admitted nothing. After
 * the last one the timer is blocked (or the message failed) and Needs you
 * offers the operator a one-tap resume. Total ≈ 63 minutes. */
export const SESSION_PROMPT_RETRY_DELAYS_MS = [1, 2, 5, 10, 15, 30].map((m) => m * 60_000);
/** Canonical PR Watch wake target: exact event identities on one head generation. */
export interface SessionPromptPrWake {
  subscriptionId: string;
  operatorId: string;
  eventIds: string[];
  headSha: string;
  generation: number;
  /** pr-watch authority revision at collection; a renewal starts a new key. */
  watchRevision: number;
}
export interface SessionPromptDelivery {
  id: string;
  commandId: string;
  /** `rotation`: Mitzo's own host prompt to a worker being rotated (its flush),
   * under an id the rotation derives; never moved with the worker's check-ins. */
  kind: 'timer' | 'agent' | 'pr-monitor' | 'rotation';
  timerId: string | null;
  timerRevision: number | null;
  manual: boolean;
  senderSessionId: string | null;
  recipientSessionId: string;
  text: string;
  workId: string | null;
  /** 'mitzo': Mitzo wrote this agent delivery about `aboutSessionId` (for
   * example a chat it started that stopped). That chat did not send it, and
   * the recipient is not invited to reply to it. */
  attribution?: 'mitzo';
  /** The chat a Mitzo notice is about: attribution only, never a lifecycle
   * participant. Notices recorded before this field named it in
   * `senderSessionId`. */
  aboutSessionId?: string;
  /** 'blocked' is only recorded for PR wakes refused before admission. */
  state: 'pending' | 'dispatching' | 'accepted' | 'failed' | 'uncertain' | 'cancelled' | 'blocked';
  error: string | null;
  createdAt: number;
  auth: AuthSession;
  pr?: SessionPromptPrWake;
  reason?: PrMonitorDeliveryReason | null;
  updatedAt?: number;
  /** Automatic retries already used after refusals that admitted nothing. */
  refusals?: number;
  /** A retried delivery is not offered again before this time. */
  notBefore?: number;
}
export type SessionPromptPrWakeIntent = SessionPromptPrWake & {
  recipientSessionId: string;
  text: string;
  auth: AuthSession;
  blocked: PrMonitorDeliveryReason | null;
};
const PR_RECEIPT_STATE = {
  pending: 'queued',
  dispatching: 'uncertain',
  accepted: 'delivered',
  failed: 'failed',
  uncertain: 'uncertain',
  cancelled: 'cancelled',
  blocked: 'blocked',
} as const satisfies Record<SessionPromptDelivery['state'], PrMonitorDeliveryReceipt['state']>;
interface TimerEnvelope {
  timer: SessionTimer;
  auth: AuthSession;
  deliveryId: string | null;
  /** Removal hides the timer; receipts and request deduplication retain their identity. */
  deleted?: true;
  /** Blocked only because its automatic retries ran out (operator one-tap resume). */
  retriesExhausted?: true;
  /** Blocked because its login was no longer current (expired or revoked) when
   * a check was refused. A seat check-in resumes under a newer current login. */
  loginLapsed?: true;
}

/** Refusals of a timer's login (session-prompt-service and its dispatch port).
 * Matched only for timers blocked before `loginLapsed` was recorded. */
export const TIMER_LOGIN_REFUSALS: readonly string[] = [
  'Timer authorization expired or was revoked. Sign in and resume the timer.',
  'Session authorization expired or was revoked.',
];

/** A live timer's login and who created it (seat consent, seat-authority.ts). */
export interface SessionTimerConsent {
  auth: AuthSession;
  createdBy: 'user' | 'agent';
  sourceSessionId: string | null;
}

/** A seat check-in timer whose login is no longer current. */
export interface SeatCheckInCandidate {
  timerId: string;
  sessionId: string;
  sourceSessionId: string | null;
  createdBy: 'user' | 'agent';
}

/** One seat check-in timer moved to a newer current login. */
export interface SeatCheckInRenewal {
  timerId: string;
  sessionId: string;
  from: AuthSession;
  to: AuthSession;
  /** It was blocked because its login lapsed and is active again. */
  resumed: boolean;
}
type JsonRow = { data: string };

/** Timer consent, correlation and delivery intent live in the ordinary event
 * database and its backup lifetime. Runtime command receipts remain authoritative. */
export class SessionPromptStore {
  private readonly db: Database.Database;
  private pendingCursor = 0;
  private pendingBoundary = 0;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_prompt_timers (
        id TEXT PRIMARY KEY, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_prompt_deliveries (
        id TEXT PRIMARY KEY, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_prompt_requests (
        request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_prompt_closed_sessions (
        session_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS session_prompt_pr_wakes (
        event_id TEXT NOT NULL, subscription_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS session_prompt_pr_wake_delivery
        ON session_prompt_pr_wakes(subscription_id, delivery_id);
      CREATE INDEX IF NOT EXISTS session_prompt_delivery_pr_subscription
        ON session_prompt_deliveries(json_extract(data, '$.pr.subscriptionId'))
        WHERE json_extract(data, '$.pr.subscriptionId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS session_prompt_delivery_state
        ON session_prompt_deliveries(json_extract(data, '$.state'));
      CREATE INDEX IF NOT EXISTS session_prompt_timer_status
        ON session_prompt_timers(json_extract(data, '$.timer.status'));
    `);
  }
  close() {
    this.db.close();
  }
  private sessionClosed(sessionId: string | null) {
    return (
      !!sessionId &&
      !!this.db
        .prepare('SELECT 1 FROM session_prompt_closed_sessions WHERE session_id=?')
        .get(sessionId)
    );
  }
  /** Read-only: the chat is being removed and accepts no new prompts. */
  isSessionClosed(sessionId: string): boolean {
    return this.sessionClosed(sessionId);
  }
  /** Read-only: a request with this exact ID was already recorded. */
  hasRequest(requestId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM session_prompt_requests WHERE request_id=?')
      .get(requestId);
  }
  private assertSessionOpen(sessionId: string | null) {
    if (this.sessionClosed(sessionId)) throw new SessionPromptError('This chat is being removed.');
  }
  keepSession(sessionId: string) {
    // Explicitly keeping the chat permits future admissions, never resumes a
    // cancelled timer or resends retained delivery intent.
    this.db.prepare('DELETE FROM session_prompt_closed_sessions WHERE session_id=?').run(sessionId);
  }
  /** Cancel only unadmitted intent. Dispatching/uncertain receipts keep their
   * identity until the original delivery owner establishes acceptance. */
  cancelSession(sessionId: string) {
    this.db
      .transaction(() => {
        this.db
          .prepare('INSERT OR IGNORE INTO session_prompt_closed_sessions VALUES(?)')
          .run(sessionId);
        for (const timer of this.list()) {
          if (timer.sessionId !== sessionId && timer.sourceSessionId !== sessionId) continue;
          if (timer.status === 'cancelled' || timer.status === 'completed') continue;
          const envelope = this.envelope(timer.id);
          envelope.timer = {
            ...timer,
            status: 'cancelled',
            nextRunAt: null,
            revision: timer.revision + 1,
            updatedAt: Date.now(),
          };
          this.save(envelope);
        }
        for (const delivery of this.deliveries(['pending'])) {
          if (delivery.recipientSessionId !== sessionId && delivery.senderSessionId !== sessionId)
            continue;
          delivery.state = 'cancelled';
          if (delivery.kind === 'pr-monitor') {
            delivery.reason = 'conversation_unavailable';
            delivery.updatedAt = Date.now();
          }
          this.saveDelivery(delivery);
        }
      })
      .immediate();
  }
  private request<T>(requestId: string, input: unknown, action: () => T): T {
    return this.db
      .transaction(() => {
        const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
        const prior = this.db
          .prepare('SELECT fingerprint,result FROM session_prompt_requests WHERE request_id=?')
          .get(requestId) as { fingerprint: string; result: string } | undefined;
        if (prior) {
          if (prior.fingerprint !== fingerprint)
            throw new SessionPromptError('Request identity changed');
          return JSON.parse(prior.result) as T;
        }
        const result = action();
        this.db
          .prepare('INSERT INTO session_prompt_requests VALUES(?,?,?)')
          .run(requestId, fingerprint, JSON.stringify(result));
        return result;
      })
      .immediate();
  }
  private envelope(id: string): TimerEnvelope {
    const row = this.db.prepare('SELECT data FROM session_prompt_timers WHERE id=?').get(id) as
      JsonRow | undefined;
    if (!row) throw new SessionPromptError('Timer not found', 404);
    return JSON.parse(row.data) as TimerEnvelope;
  }
  private save(value: TimerEnvelope) {
    SessionTimerSchema.parse(value.timer);
    this.db
      .prepare('INSERT OR REPLACE INTO session_prompt_timers VALUES(?,?)')
      .run(value.timer.id, JSON.stringify(value));
  }
  private saveDelivery(value: SessionPromptDelivery) {
    this.db
      .prepare('INSERT OR REPLACE INTO session_prompt_deliveries VALUES(?,?)')
      .run(value.id, JSON.stringify(value));
  }
  get(id: string): SessionTimer {
    return this.envelope(id).timer;
  }
  list(sessionId?: string): SessionTimer[] {
    return (
      this.db
        .prepare('SELECT data FROM session_prompt_timers ORDER BY rowid DESC')
        .all() as JsonRow[]
    )
      .map((row) => JSON.parse(row.data) as TimerEnvelope)
      .filter((envelope) => !envelope.deleted)
      .map((envelope) => envelope.timer)
      .filter((timer) => !sessionId || timer.sessionId === sessionId);
  }
  create(
    raw: unknown,
    auth: AuthSession,
    createdBy: 'user' | 'agent',
    sourceSessionId: string | null,
    now = Date.now(),
  ): SessionTimer {
    const input = SessionTimerCreateSchema.parse(raw);
    return this.request(input.requestId, ['create', input, createdBy, sourceSessionId], () => {
      this.assertSessionOpen(input.sessionId);
      this.assertSessionOpen(sourceSessionId);
      if (
        this.list().filter((t) => t.status !== 'cancelled' && t.status !== 'completed').length >=
        200
      )
        throw new SessionPromptError('Pause or cancel existing timers before creating more.', 422);
      const timer: SessionTimer = {
        id: randomUUID(),
        sessionId: input.sessionId,
        prompt: input.prompt,
        intervalMinutes: input.intervalMinutes,
        maxRuns: input.maxRuns,
        revision: 1,
        status: 'active',
        createdBy,
        sourceSessionId,
        createdAt: now,
        updatedAt: now,
        nextRunAt: input.startImmediately ? now : now + input.intervalMinutes * 60_000,
        lastRunAt: null,
        runCount: 0,
        lastError: null,
        ...(input.seatCheckIn ? { seatCheckIn: true } : {}),
      };
      this.save({ timer, auth: { ...auth }, deliveryId: null });
      return timer;
    });
  }
  change(id: string, raw: unknown, auth: AuthSession, now = Date.now()): SessionTimer {
    const input = SessionTimerChangeSchema.parse(raw);
    return this.request(input.requestId, ['change', id, input], () => {
      const envelope = this.envelope(id),
        timer = envelope.timer;
      if (timer.revision !== input.expectedRevision)
        throw new SessionPromptError('Timer changed. Refresh before trying again.');
      if (envelope.deleted) throw new SessionPromptError('Timer was deleted.', 404);
      if (
        input.action !== 'delete' &&
        (timer.status === 'cancelled' || timer.status === 'completed')
      )
        throw new SessionPromptError('This timer has ended. Create another timer.');
      if (input.action === 'resume' && timer.status === 'active')
        throw new SessionPromptError('This timer is already active.');
      const previous = envelope.deliveryId ? this.delivery(envelope.deliveryId) : undefined;
      if (
        previous &&
        ['dispatching', 'uncertain'].includes(previous.state) &&
        !['pause', 'cancel', 'delete'].includes(input.action)
      )
        throw new SessionPromptError(
          'Delivery is uncertain. Check the original receipt before resuming.',
        );
      timer.revision++;
      timer.updatedAt = now;
      // Resume, pause, cancel or delete ends the "retries ran out" and
      // "login lapsed" block states.
      if (input.action !== 'update') {
        delete envelope.retriesExhausted;
        delete envelope.loginLapsed;
      }
      if (['cancel', 'pause', 'update', 'delete'].includes(input.action)) {
        if (previous?.state === 'pending') {
          previous.state = 'cancelled';
          this.saveDelivery(previous);
          envelope.deliveryId = null;
        }
      }
      if (input.action === 'pause' || input.action === 'cancel' || input.action === 'delete') {
        timer.status = input.action === 'pause' ? 'paused' : 'cancelled';
        timer.nextRunAt = null;
        if (input.action === 'delete') envelope.deleted = true;
      } else if (input.action === 'resume') {
        timer.status = 'active';
        timer.lastError = null;
        timer.nextRunAt = now + timer.intervalMinutes * 60_000;
        envelope.auth = { ...auth };
        if (previous?.state === 'pending') {
          // The old check has not been admitted. Replace its cancelled intent
          // under this resume's revision/login, preserving the manual check.
          previous.state = 'cancelled';
          this.saveDelivery(previous);
          this.reserve(envelope, now, previous.manual);
        }
      } else if (input.action === 'update') {
        timer.prompt = input.prompt ?? timer.prompt;
        timer.intervalMinutes = input.intervalMinutes ?? timer.intervalMinutes;
        if (input.maxRuns !== undefined) timer.maxRuns = input.maxRuns;
        if (input.seatCheckIn === true) timer.seatCheckIn = true;
        else if (input.seatCheckIn === false) delete timer.seatCheckIn;
        if (timer.maxRuns !== null && timer.maxRuns <= timer.runCount)
          throw new SessionPromptError('Run limit must exceed the checks already sent.');
        if (timer.status === 'active') timer.nextRunAt = now + timer.intervalMinutes * 60_000;
      } else {
        if (previous && ['pending', 'dispatching', 'uncertain'].includes(previous.state))
          throw new SessionPromptError('A check is already pending.');
        if (!['active', 'paused'].includes(timer.status))
          throw new SessionPromptError('Resume this timer before running it.');
        envelope.auth = { ...auth };
        this.reserve(envelope, now, true);
      }
      this.save(envelope);
      return timer;
    });
  }
  private reserve(envelope: TimerEnvelope, now: number, manual = false) {
    const timer = envelope.timer;
    const id = randomUUID();
    this.saveDelivery({
      id,
      commandId: `session-prompt:${id}`,
      kind: 'timer',
      timerId: timer.id,
      timerRevision: timer.revision,
      manual,
      senderSessionId: timer.sourceSessionId,
      recipientSessionId: timer.sessionId,
      text: timer.prompt,
      workId: null,
      state: 'pending',
      error: null,
      createdAt: now,
      auth: { ...envelope.auth },
    });
    envelope.deliveryId = id;
  }
  /** Overdue intervals collapse into one retained request, never a catch-up burst. */
  due(now = Date.now()): SessionPromptDelivery[] {
    return this.db
      .transaction(() => {
        const active = this.db
          .prepare(
            "SELECT data FROM session_prompt_timers WHERE json_extract(data, '$.timer.status')='active'",
          )
          .all() as JsonRow[];
        for (const row of active) {
          const { timer } = JSON.parse(row.data) as TimerEnvelope;
          if (timer.status !== 'active' || timer.nextRunAt === null || timer.nextRunAt > now)
            continue;
          const envelope = this.envelope(timer.id);
          if (!envelope.deliveryId) {
            this.reserve(envelope, now);
            this.save(envelope);
          }
        }
        return this.pendingPage().filter((d) => {
          if (d.notBefore !== undefined && d.notBefore > now) return false;
          if (!d.timerId) return true;
          const status = this.get(d.timerId).status;
          return (
            !['cancelled', 'completed', 'paused'].includes(status) ||
            (d.manual && status === 'paused')
          );
        });
      })
      .immediate();
  }
  /** Bound each sweep to its original tail: ongoing arrivals cannot starve
   * earlier recipients, and busy recipients cannot monopolize every tick. */
  private pendingPage(): SessionPromptDelivery[] {
    const reset = () => {
      this.pendingCursor = 0;
      this.pendingBoundary = (
        this.db
          .prepare(
            "SELECT coalesce(max(rowid),0) AS boundary FROM session_prompt_deliveries WHERE json_extract(data, '$.state')='pending'",
          )
          .get() as { boundary: number }
      ).boundary;
    };
    const read = () =>
      this.db
        .prepare(
          "SELECT rowid,data FROM session_prompt_deliveries WHERE json_extract(data, '$.state')='pending' AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 200",
        )
        .all(this.pendingCursor, this.pendingBoundary) as Array<JsonRow & { rowid: number }>;
    if (this.pendingCursor >= this.pendingBoundary) reset();
    let rows = read();
    if (!rows.length && this.pendingCursor > 0) {
      reset();
      rows = read();
    }
    this.pendingCursor = rows.at(-1)?.rowid ?? this.pendingBoundary;
    return rows.map((row) => JSON.parse(row.data) as SessionPromptDelivery);
  }
  deliveries(states?: SessionPromptDelivery['state'][]): SessionPromptDelivery[] {
    return (
      this.db
        .prepare(
          states
            ? `SELECT data FROM session_prompt_deliveries WHERE json_extract(data, '$.state') IN (${states.map(() => '?').join(',')}) ORDER BY rowid`
            : 'SELECT data FROM session_prompt_deliveries ORDER BY rowid',
        )
        .all(...(states ?? [])) as JsonRow[]
    ).map((row) => JSON.parse(row.data) as SessionPromptDelivery);
  }
  delivery(id: string): SessionPromptDelivery {
    const row = this.db.prepare('SELECT data FROM session_prompt_deliveries WHERE id=?').get(id) as
      JsonRow | undefined;
    if (!row) throw new SessionPromptError('Message not found', 404);
    return JSON.parse(row.data) as SessionPromptDelivery;
  }
  /** The delivery kind behind a `session-prompt:` command id, or undefined.
   * Never throws: trigger classification degrades to unknown, not failure. */
  deliveryKindForCommand(commandId: string): SessionPromptDelivery['kind'] | undefined {
    if (!commandId.startsWith('session-prompt:')) return undefined;
    const id = commandId.slice('session-prompt:'.length);
    const row = this.db.prepare('SELECT data FROM session_prompt_deliveries WHERE id=?').get(id) as
      JsonRow | undefined;
    if (!row) return undefined;
    try {
      return (JSON.parse(row.data) as SessionPromptDelivery).kind;
    } catch {
      return undefined;
    }
  }
  message(
    raw: unknown,
    auth: AuthSession,
    senderSessionId: string,
    now = Date.now(),
  ): SessionPromptDelivery {
    return this.queueMessage(raw, auth, senderSessionId, undefined, now);
  }
  /** A Mitzo notice to another chat, queued and delivered like an agent
   * message but attributed to Mitzo, not a chat. `aboutSessionId` names the
   * chat it concerns; null when it concerns no other chat (for example a
   * reviewer card that never started a chat). */
  notice(
    raw: unknown,
    auth: AuthSession,
    aboutSessionId: string | null,
    now = Date.now(),
  ): SessionPromptDelivery {
    return this.queueMessage(raw, auth, aboutSessionId, 'mitzo', now);
  }
  private queueMessage(
    raw: unknown,
    auth: AuthSession,
    senderSessionId: string | null,
    attribution: SessionPromptDelivery['attribution'],
    now: number,
  ): SessionPromptDelivery {
    const input = SessionMessageSendSchema.parse(raw);
    if (senderSessionId === null && attribution !== 'mitzo')
      throw new SessionPromptError('A sending session is required.', 422);
    if (input.sessionId === senderSessionId)
      throw new SessionPromptError('Select another session.', 422);
    const operation = attribution ? 'notice' : 'message';
    return this.request(input.requestId, [operation, input, senderSessionId], () => {
      this.assertSessionOpen(input.sessionId);
      // A Mitzo notice has no sending chat. The chat it is about is attribution
      // only: removing that chat must not refuse or cancel the notice.
      if (!attribution) this.assertSessionOpen(senderSessionId);
      const id = randomUUID();
      const delivery: SessionPromptDelivery = {
        id,
        commandId: `session-prompt:${id}`,
        kind: 'agent',
        timerId: null,
        timerRevision: null,
        manual: false,
        ...(attribution
          ? {
              senderSessionId: null,
              ...(senderSessionId !== null ? { aboutSessionId: senderSessionId } : {}),
            }
          : { senderSessionId }),
        recipientSessionId: input.sessionId,
        text: input.text,
        workId: input.workId ?? null,
        ...(attribution ? { attribution } : {}),
        state: 'pending',
        error: null,
        createdAt: now,
        auth: { ...auth },
      };
      this.saveDelivery(delivery);
      return delivery;
    });
  }
  /**
   * Mitzo's own host prompt to a worker being rotated (its flush). The id is
   * the rotation's derived delivery id, exactly: the worker's hold exempts
   * that id. Idempotent per id; a chat being removed is refused.
   */
  enqueueRotation(
    input: { id: string; recipientSessionId: string; text: string; auth: AuthSession },
    now = Date.now(),
  ): SessionPromptDelivery {
    return this.db
      .transaction(() => {
        const existing = this.db
          .prepare('SELECT data FROM session_prompt_deliveries WHERE id=?')
          .get(input.id) as JsonRow | undefined;
        if (existing) return JSON.parse(existing.data) as SessionPromptDelivery;
        this.assertSessionOpen(input.recipientSessionId);
        const delivery: SessionPromptDelivery = {
          id: input.id,
          commandId: `session-prompt:${input.id}`,
          kind: 'rotation',
          timerId: null,
          timerRevision: null,
          manual: false,
          senderSessionId: null,
          recipientSessionId: input.recipientSessionId,
          text: input.text,
          workId: null,
          state: 'pending',
          error: null,
          createdAt: now,
          auth: { ...input.auth },
        };
        this.saveDelivery(delivery);
        return delivery;
      })
      .immediate();
  }
  /** End a rotation prompt that has not started; a started one is left alone. */
  cancelRotation(id: string, reason: string): boolean {
    return this.db
      .transaction(() => {
        const row = this.db
          .prepare('SELECT data FROM session_prompt_deliveries WHERE id=?')
          .get(id) as JsonRow | undefined;
        if (!row) return false;
        const delivery = JSON.parse(row.data) as SessionPromptDelivery;
        if (delivery.kind !== 'rotation' || delivery.state !== 'pending') return false;
        delivery.state = 'cancelled';
        delivery.error = reason;
        this.saveDelivery(delivery);
        return true;
      })
      .immediate();
  }
  /** Read-only: event ids not yet recorded for this subscription. Returns none
   * while an earlier wake for the same head generation and Watch revision is
   * queued, dispatching or uncertain: its receipt must be reconciled first. A
   * new head or renewed Watch is not blocked by an old unreconciled receipt,
   * which stays uncertain and is never resent. */
  unrecordedPrEvents(
    key: { subscriptionId: string; generation: number; watchRevision: number },
    eventIds: string[],
  ): string[] {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM session_prompt_deliveries WHERE json_extract(data,'$.pr.subscriptionId')=? AND json_extract(data,'$.state') IN ('pending','dispatching','uncertain') AND json_extract(data,'$.pr.generation')=? AND coalesce(json_extract(data,'$.pr.watchRevision'),0)=? LIMIT 1",
        )
        .get(key.subscriptionId, key.generation, key.watchRevision)
    )
      return [];
    const seen = this.db.prepare(
      'SELECT 1 FROM session_prompt_pr_wakes WHERE subscription_id=? AND event_id=?',
    );
    return [...new Set(eventIds)].sort().filter((id) => !seen.get(key.subscriptionId, id));
  }
  /** Record one PR Watch wake for exactly the intent's unrecorded event ids.
   * Duplicate polls/webhooks and restarts find every identity mapped and record
   * nothing. If anything changed since collection, nothing is recorded and the
   * next tick recollects, so the stored text always matches its event ids. */
  recordPrWake(intent: SessionPromptPrWakeIntent, now = Date.now()): SessionPromptDelivery | null {
    return this.db
      .transaction(() => {
        const eventIds = this.unrecordedPrEvents(intent, intent.eventIds);
        const requested = [...new Set(intent.eventIds)].sort();
        if (!eventIds.length || !isDeepStrictEqual(eventIds, requested)) return null;
        const closed = this.db
          .prepare('SELECT 1 FROM session_prompt_closed_sessions WHERE session_id=?')
          .get(intent.recipientSessionId);
        const blocked = intent.blocked ?? (closed ? 'conversation_unavailable' : null);
        const id = randomUUID();
        const delivery: SessionPromptDelivery = {
          id,
          commandId: `session-prompt:${id}`,
          kind: 'pr-monitor',
          timerId: null,
          timerRevision: null,
          manual: false,
          senderSessionId: null,
          recipientSessionId: intent.recipientSessionId,
          text: intent.text,
          workId: null,
          state: blocked ? 'blocked' : 'pending',
          error: null,
          createdAt: now,
          updatedAt: now,
          auth: { ...intent.auth },
          reason: blocked,
          pr: {
            subscriptionId: intent.subscriptionId,
            operatorId: intent.operatorId,
            eventIds,
            headSha: intent.headSha,
            generation: intent.generation,
            watchRevision: intent.watchRevision,
          },
        };
        this.saveDelivery(delivery);
        const map = this.db.prepare('INSERT INTO session_prompt_pr_wakes VALUES(?,?,?)');
        for (const eventId of eventIds) map.run(eventId, intent.subscriptionId, id);
        return delivery;
      })
      .immediate();
  }
  /** PR wakes admitted to a chat since `since` (rolling hourly cap input). */
  prWakesSince(recipientSessionId: string, since: number): number {
    return (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM session_prompt_deliveries WHERE json_extract(data,'$.kind')='pr-monitor' AND json_extract(data,'$.recipientSessionId')=? AND json_extract(data,'$.state') IN ('accepted','dispatching','uncertain') AND coalesce(json_extract(data,'$.updatedAt'),json_extract(data,'$.createdAt'))>=?",
        )
        .get(recipientSessionId, since) as { n: number }
    ).n;
  }
  /** End unadmitted PR wake intent. Claimed/uncertain receipts are never rewritten. */
  cancelPrWake(id: string, reason: PrMonitorDeliveryReason, now = Date.now()) {
    this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        if (delivery.kind !== 'pr-monitor' || delivery.state !== 'pending') return;
        delivery.state = 'cancelled';
        delivery.reason = reason;
        delivery.updatedAt = now;
        this.saveDelivery(delivery);
      })
      .immediate();
  }
  prReceipt(subscriptionId: string): {
    delivery: PrMonitorDeliveryReceipt | null;
    wakes: number;
  } {
    const latest = this.db
      .prepare(
        "SELECT data FROM session_prompt_deliveries WHERE json_extract(data,'$.pr.subscriptionId')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(subscriptionId) as JsonRow | undefined;
    const { wakes } = this.db
      .prepare(
        "SELECT count(*) AS wakes FROM session_prompt_deliveries WHERE json_extract(data,'$.pr.subscriptionId')=? AND json_extract(data,'$.state')='accepted'",
      )
      .get(subscriptionId) as { wakes: number };
    if (!latest) return { delivery: null, wakes };
    const d = JSON.parse(latest.data) as SessionPromptDelivery;
    return {
      wakes,
      delivery: {
        id: d.id,
        commandId: d.state === 'blocked' ? null : d.commandId,
        eventIds: d.pr!.eventIds,
        headSha: d.pr!.headSha,
        generation: d.pr!.generation,
        state: PR_RECEIPT_STATE[d.state],
        reason: d.reason ?? null,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt ?? d.createdAt,
      },
    };
  }
  assertDeliveryCurrent(id: string): SessionPromptDelivery {
    const delivery = this.delivery(id);
    this.assertSessionOpen(delivery.recipientSessionId);
    this.assertSessionOpen(delivery.senderSessionId);
    if (!['pending', 'dispatching'].includes(delivery.state))
      throw new SessionPromptError('Delivery is no longer current.');
    if (delivery.timerId) {
      const { timer } = this.envelope(delivery.timerId);
      if (
        timer.revision !== delivery.timerRevision ||
        (timer.status !== 'active' && !(delivery.manual && timer.status === 'paused'))
      )
        throw new SessionPromptError('Timer cancelled, paused, or changed.');
    }
    return delivery;
  }
  /** `recipientSessionId` is the recipient the caller inspected: a delivery
   * moved to another chat meanwhile (seat term rotation) is not claimed and
   * stays queued for its new recipient. */
  claim(id: string, recipientSessionId?: string): boolean {
    return this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        if (delivery.state !== 'pending') return false;
        if (recipientSessionId !== undefined && delivery.recipientSessionId !== recipientSessionId)
          return false;
        this.assertDeliveryCurrent(id);
        delivery.state = 'dispatching';
        this.saveDelivery(delivery);
        return true;
      })
      .immediate();
  }
  /** Return a delivery whose attempt provably admitted nothing (no command
   * receipt exists) to the queue under its original identity, so the exact
   * same request is retried later. Never used for uncertain or accepted
   * work, PR wakes, or once the bounded retries are spent (returns null).
   * Its timer stays active and keeps its consent and login; only the next
   * attempt time moves. Returns the retry time. */
  retry(id: string, error: string, now = Date.now()): number | null {
    return this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        const used = delivery.refusals ?? 0;
        if (
          this.sessionClosed(delivery.recipientSessionId) ||
          this.sessionClosed(delivery.senderSessionId) ||
          delivery.kind === 'pr-monitor' ||
          !['pending', 'dispatching'].includes(delivery.state) ||
          used >= SESSION_PROMPT_RETRY_DELAYS_MS.length
        )
          return null;
        const notBefore = now + SESSION_PROMPT_RETRY_DELAYS_MS[used]!;
        delivery.state = 'pending';
        delivery.error = error;
        delivery.refusals = used + 1;
        delivery.notBefore = notBefore;
        if (delivery.timerId) {
          const envelope = this.envelope(delivery.timerId),
            timer = envelope.timer;
          if (
            envelope.deliveryId !== id ||
            timer.revision !== delivery.timerRevision ||
            (timer.status !== 'active' && !(delivery.manual && timer.status === 'paused'))
          )
            return null;
          timer.revision++;
          timer.updatedAt = now;
          timer.lastError = `${error} Mitzo retries automatically (attempt ${used + 1} of ${SESSION_PROMPT_RETRY_DELAYS_MS.length}).`;
          if (timer.status === 'active') timer.nextRunAt = notBefore;
          // Same intent under the same consent; it follows the timer's revision.
          delivery.timerRevision = timer.revision;
          this.save(envelope);
        }
        this.saveDelivery(delivery);
        return notBefore;
      })
      .immediate();
  }
  /** Shutdown interrupted an attempt that admitted nothing: keep it queued,
   * unchanged, for the next process. No retry is consumed. */
  /**
   * `heldWorker`: the recipient became held for its rotation after the claim
   * and the caller proved nothing was admitted. A PR wake may then return to
   * the queue too: its next dispatch re-runs the PR fence, so a wake that went
   * stale meanwhile is still cancelled there, and otherwise it follows the
   * worker's subscription to the successor instead of failing for good.
   */
  requeue(id: string, options: { heldWorker?: boolean } = {}): boolean {
    return this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        if (
          (delivery.kind === 'pr-monitor' && !options.heldWorker) ||
          delivery.state !== 'dispatching'
        )
          return false;
        delivery.state = 'pending';
        this.saveDelivery(delivery);
        return true;
      })
      .immediate();
  }
  /** Blocked timers whose automatic retries ran out without admitting
   * anything: the operator may resume them. Timers blocked by a final refusal
   * (revoked login, stopped chat, changed runtime) or an uncertain delivery
   * are excluded; those need their chat, never a blind resume. */
  resumableBlockedTimers(): SessionTimer[] {
    return (
      this.db
        .prepare(
          "SELECT data FROM session_prompt_timers WHERE json_extract(data, '$.timer.status')='blocked' ORDER BY rowid DESC",
        )
        .all() as JsonRow[]
    )
      .map((row) => JSON.parse(row.data) as TimerEnvelope)
      .filter(
        (envelope) =>
          !envelope.deleted &&
          envelope.retriesExhausted &&
          (!envelope.deliveryId ||
            !['dispatching', 'uncertain'].includes(this.delivery(envelope.deliveryId).state)),
      )
      .map((envelope) => envelope.timer);
  }
  /** True when this delivery has used every automatic retry. */
  retriesExhausted(id: string): boolean {
    return (this.delivery(id).refusals ?? 0) >= SESSION_PROMPT_RETRY_DELAYS_MS.length;
  }
  finish(
    id: string,
    state: 'accepted' | 'failed' | 'uncertain',
    error: string | null,
    now = Date.now(),
    reason: PrMonitorDeliveryReason | null = null,
    /** The caller classified this last refusal as retryable (nothing admitted,
     * recipient not ready). A final refusal is never marked as exhausted. */
    retryableRefusal = false,
    /** The refusal was the delivery's login no longer being current. */
    loginLapsed = false,
  ) {
    this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        if (['accepted', 'cancelled', 'blocked'].includes(delivery.state)) return;
        delivery.state = state;
        delivery.error = error;
        if (delivery.kind === 'pr-monitor') {
          delivery.reason = state === 'accepted' ? null : (reason ?? delivery.reason ?? null);
          delivery.updatedAt = now;
        }
        this.saveDelivery(delivery);
        if (!delivery.timerId) return;
        const envelope = this.envelope(delivery.timerId),
          timer = envelope.timer;
        // A delivery detached from its timer (the timer moved to a new seat
        // term while this one was uncertain) keeps its own receipt only.
        if (envelope.deliveryId !== id) return;
        timer.updatedAt = now;
        timer.revision++;
        if (state === 'accepted') {
          timer.runCount++;
          timer.lastRunAt = now;
          timer.lastError = null;
          envelope.deliveryId = null;
          if (
            timer.status !== 'cancelled' &&
            timer.maxRuns !== null &&
            timer.runCount >= timer.maxRuns
          ) {
            timer.status = 'completed';
            timer.nextRunAt = null;
          } else if (timer.status === 'active')
            timer.nextRunAt = now + timer.intervalMinutes * 60_000;
        } else {
          if (state === 'failed') envelope.deliveryId = null;
          timer.lastError = error;
          if (timer.status === 'active') {
            timer.status = 'blocked';
            timer.nextRunAt = null;
            if (
              state === 'failed' &&
              retryableRefusal &&
              (delivery.refusals ?? 0) >= SESSION_PROMPT_RETRY_DELAYS_MS.length
            )
              envelope.retriesExhausted = true;
            if (state === 'failed' && loginLapsed) envelope.loginLapsed = true;
          }
        }
        if (state === 'accepted') {
          delete envelope.retriesExhausted;
          delete envelope.loginLapsed;
        }
        this.save(envelope);
      })
      .immediate();
  }
  /**
   * Seat term rotation: move everything addressed to the old term to the new
   * one, in one transaction. Idempotent (a second call finds nothing left).
   *
   * - Live timers (active, paused, blocked) re-point at the new chat under a new
   *   revision, keeping their consent and login. A timer blocked only by the old
   *   chat resumes when its login is still current.
   * - A queued (unadmitted) check-in, message or PR wake follows the new chat
   *   under its original identity. A dispatching or uncertain delivery keeps its
   *   receipt in the old chat and is detached from its timer; it is never resent.
   */
  retargetSession(
    from: string,
    to: string,
    authCurrent: (auth: AuthSession) => boolean,
    /** A queued PR wake follows only once its subscription lives in `to`;
     * otherwise its fence would cancel it as conversation_unavailable. */
    prFollows: (subscriptionId: string) => boolean,
    now = Date.now(),
  ): { timers: string[]; queuedMessages: number; detached: string[] } {
    if (from === to) return { timers: [], queuedMessages: 0, detached: [] };
    return this.db
      .transaction(() => {
        this.assertSessionOpen(to);
        const timers: string[] = [];
        const detached: string[] = [];
        let queuedMessages = 0;
        const rows = this.db.prepare('SELECT data FROM session_prompt_timers').all() as JsonRow[];
        for (const row of rows) {
          const envelope = JSON.parse(row.data) as TimerEnvelope;
          const timer = envelope.timer;
          if (envelope.deleted || timer.sessionId !== from) continue;
          if (!['active', 'paused', 'blocked'].includes(timer.status)) continue;
          timer.sessionId = to;
          if (timer.sourceSessionId === from) timer.sourceSessionId = to;
          timer.revision++;
          timer.updatedAt = now;
          if (timer.status === 'blocked' && authCurrent(envelope.auth)) {
            timer.status = 'active';
            timer.lastError = null;
            timer.nextRunAt = now + timer.intervalMinutes * 60_000;
            delete envelope.retriesExhausted;
            delete envelope.loginLapsed;
          }
          if (envelope.deliveryId) {
            const delivery = this.delivery(envelope.deliveryId);
            if (delivery.state === 'pending') {
              delivery.recipientSessionId = to;
              if (delivery.senderSessionId === from) delivery.senderSessionId = to;
              delivery.timerRevision = timer.revision;
              this.saveDelivery(delivery);
            } else if (['dispatching', 'uncertain'].includes(delivery.state)) {
              detached.push(delivery.id);
              envelope.deliveryId = null;
              if (timer.status === 'active' && timer.nextRunAt === null)
                timer.nextRunAt = now + timer.intervalMinutes * 60_000;
            } else envelope.deliveryId = null;
          }
          this.save(envelope);
          timers.push(timer.id);
        }
        for (const delivery of this.deliveries(['pending'])) {
          if (delivery.recipientSessionId !== from || delivery.timerId) continue;
          // A rotation's flush prompt belongs to the worker it was sent to.
          if (delivery.kind === 'rotation') continue;
          if (
            delivery.kind === 'pr-monitor' &&
            !(delivery.pr && prFollows(delivery.pr.subscriptionId))
          )
            continue;
          delivery.recipientSessionId = to;
          this.saveDelivery(delivery);
          queuedMessages++;
        }
        return { timers, queuedMessages, detached };
      })
      .immediate();
  }
  /** A queued agent message (or a PR wake whose subscription moved) addressed
   * to a former seat term follows the seat to its current term, under its
   * original identity. */
  retargetDelivery(id: string, to: string): boolean {
    return this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        if (delivery.state !== 'pending' || !['agent', 'pr-monitor'].includes(delivery.kind))
          return false;
        this.assertSessionOpen(to);
        delivery.recipientSessionId = to;
        this.saveDelivery(delivery);
        return true;
      })
      .immediate();
  }
  /** Logins behind this chat's live timers: the operator's standing consent to
   * automated prompts there. Read-only; the caller rechecks currency. */
  timerAuths(sessionId: string): AuthSession[] {
    return this.timerConsents(sessionId).map((consent) => consent.auth);
  }
  /** The same logins with who created each timer (the operator, or an agent
   * in `sourceSessionId`), so a seat counts only its own timers as consent. */
  timerConsents(sessionId: string): SessionTimerConsent[] {
    return this.list(sessionId)
      .filter((timer) => ['active', 'paused', 'blocked'].includes(timer.status))
      .map((timer) => ({
        auth: { ...this.envelope(timer.id).auth },
        createdBy: timer.createdBy,
        sourceSessionId: timer.sourceSessionId,
      }));
  }
  /** Why a seat check-in may move to a newer login now, or null (seat-authority.ts). */
  private renewableCheckIn(
    envelope: TimerEnvelope,
    isCurrent: (auth: AuthSession) => boolean,
  ): { blocked: boolean; previous?: SessionPromptDelivery } | null {
    const timer = envelope.timer;
    if (envelope.deleted || !timer.seatCheckIn) return null;
    if (timer.status !== 'active' && timer.status !== 'blocked') return null;
    const blocked = timer.status === 'blocked';
    // Blocked for any reason but its login: unchanged. Timers blocked before
    // `loginLapsed` existed are recognised by their login refusal.
    if (blocked && !envelope.loginLapsed && !TIMER_LOGIN_REFUSALS.includes(timer.lastError ?? ''))
      return null;
    const previous = envelope.deliveryId ? this.delivery(envelope.deliveryId) : undefined;
    // Dispatching or uncertain: its own receipt decides; never re-identified.
    if (previous && ['dispatching', 'uncertain'].includes(previous.state)) return null;
    if (isCurrent(envelope.auth)) return null;
    return { blocked, previous };
  }
  /**
   * Seat check-in timers whose login is no longer current and that could move
   * to a newer one (renewSeatCheckInLogin). A read: no transaction, so a tick
   * with nothing to renew writes nothing.
   */
  seatCheckInRenewalCandidates(isCurrent: (auth: AuthSession) => boolean): SeatCheckInCandidate[] {
    const rows = this.db
      .prepare(
        "SELECT data FROM session_prompt_timers WHERE json_extract(data, '$.timer.seatCheckIn') = 1 AND json_extract(data, '$.timer.status') IN ('active','blocked')",
      )
      .all() as JsonRow[];
    return rows
      .map((row) => JSON.parse(row.data) as TimerEnvelope)
      .filter((envelope) => this.renewableCheckIn(envelope, isCurrent))
      .map(({ timer }) => ({
        timerId: timer.id,
        sessionId: timer.sessionId,
        sourceSessionId: timer.sourceSessionId,
        createdBy: timer.createdBy,
      }));
  }
  /**
   * Seat check-ins act under the operator's newest current login
   * (seat-authority.ts), not the login they were created under. This moves one
   * candidate to `to` under a new revision, rechecked in its own transaction:
   * an active check-in keeps running, one blocked only because its login
   * lapsed resumes and checks in now, and a queued check-in keeps its identity
   * under the new login and revision. Returns null when it no longer applies.
   */
  renewSeatCheckInLogin(
    timerId: string,
    to: AuthSession,
    isCurrent: (auth: AuthSession) => boolean,
    now = Date.now(),
  ): SeatCheckInRenewal | null {
    return this.db
      .transaction(() => {
        const envelope = this.envelope(timerId);
        const renewable = this.renewableCheckIn(envelope, isCurrent);
        if (!renewable || to.id === envelope.auth.id || !isCurrent(to)) return null;
        const { blocked, previous } = renewable;
        const timer = envelope.timer;
        const from = envelope.auth;
        envelope.auth = { id: to.id, expiresAt: to.expiresAt };
        timer.revision++;
        timer.updatedAt = now;
        if (blocked) {
          timer.status = 'active';
          timer.lastError = null;
          timer.nextRunAt = now;
          delete envelope.loginLapsed;
          delete envelope.retriesExhausted;
        }
        if (previous?.state === 'pending') {
          previous.auth = { ...envelope.auth };
          previous.timerRevision = timer.revision;
          this.saveDelivery(previous);
        }
        this.save(envelope);
        return {
          timerId: timer.id,
          sessionId: timer.sessionId,
          from,
          to: { ...envelope.auth },
          resumed: blocked,
        };
      })
      .immediate();
  }
  /**
   * End a due check-in without a model turn (its seat's ledgers are unchanged
   * since the last delivered check-in). The next check-in is scheduled as if
   * this one ran; nothing is sent and the run count is unchanged.
   */
  skipTimerDelivery(id: string, reason: string, now = Date.now()): boolean {
    return this.db
      .transaction(() => {
        const delivery = this.delivery(id);
        if (delivery.kind !== 'timer' || delivery.state !== 'pending' || !delivery.timerId)
          return false;
        const envelope = this.envelope(delivery.timerId),
          timer = envelope.timer;
        if (envelope.deliveryId !== id || timer.status !== 'active') return false;
        delivery.state = 'cancelled';
        delivery.error = reason;
        this.saveDelivery(delivery);
        envelope.deliveryId = null;
        timer.revision++;
        timer.updatedAt = now;
        timer.nextRunAt = now + timer.intervalMinutes * 60_000;
        this.save(envelope);
        return true;
      })
      .immediate();
  }
}
