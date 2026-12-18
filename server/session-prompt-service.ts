import {
  SessionTimerCreateSchema,
  SessionMessageSendSchema,
  type PrMonitorDeliveryReason,
} from '@mitzo/protocol';
import { createHash } from 'node:crypto';
import { createLogger } from './logger.js';
import type { AuthSession } from './auth.js';
import { authLoginRef } from './interactive-auth-core.js';
import type { PrWakeSource } from './pr-monitor-delivery.js';
import {
  SessionPromptError,
  type SeatCheckInCandidate,
  type SessionPromptDelivery,
  type SessionPromptStore,
} from './session-prompt-store.js';
const log = createLogger('session-prompts');

export interface SessionPromptPort {
  maintenanceHeld?(): boolean;
  sessions?(auth: AuthSession): Promise<Array<{ sessionId: string; title: string }>>;
  authorized(auth: AuthSession): boolean;
  inspect(
    sessionId: string,
    auth: AuthSession,
  ): Promise<{ busy: boolean; reason?: SessionPromptDeferral }>;
  deliver(
    delivery: SessionPromptDelivery,
    signal: AbortSignal,
    assertCurrent: () => void,
  ): Promise<void>;
  receipt(delivery: SessionPromptDelivery): 'absent' | 'accepted' | 'uncertain';
  close(): void;
}
/** Passive reads share the scheduler lifecycle but have no command admission port.
 * Optional wakes turn persisted actionable events into ordinary queued prompts. */
export interface PassiveObservationLifecycle {
  reconcileDue(): Promise<void>;
  stopConversation(id: string, reason: 'deleted' | 'stopped'): void | Promise<void>;
  close(): Promise<void>;
  wakes?: PrWakeSource;
}
/** The recipient worker became held for its rotation during dispatch. */
class WorkerHeld extends Error {
  constructor() {
    super('The recipient worker is held for its rotation.');
  }
}
class PrWakeCancelled extends Error {
  constructor(readonly reason: PrMonitorDeliveryReason) {
    super(reason);
  }
}
/** Why a due prompt is waiting. `uncertain_command` needs the recipient's own
 * receipt reconciliation; nothing here resends or settles it. */
export type SessionPromptDeferral =
  | 'recipient_busy'
  | 'recipient_executing'
  /** The operator's own queued prompt runs first; this prompt waits behind it. */
  | 'recipient_user_queued'
  | 'uncertain_command'
  | 'maintenance'
  | 'seat_rotation'
  /** The recipient worker is held while it is rotated. */
  | 'worker_rotation';
/** Stable per-timer request ID derived from one operator request (UUID form). */
function derivedRequestId(requestId: string, timerId: string) {
  const hex = createHash('sha256').update(`${requestId}:${timerId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function deliveryFields(delivery: SessionPromptDelivery) {
  return {
    deliveryId: delivery.id,
    commandId: delivery.commandId,
    kind: delivery.kind,
    timerId: delivery.timerId,
    sessionId: delivery.recipientSessionId,
    senderSessionId: delivery.senderSessionId,
  };
}
/** Error class and message only: no stack, payload or credential material. */
function diagnosticCause(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : typeof error;
}
export function sessionPromptReceipt(delivery: SessionPromptDelivery) {
  return {
    id: delivery.id,
    commandId: delivery.commandId,
    sessionId: delivery.recipientSessionId,
    senderSessionId: delivery.senderSessionId,
    workId: delivery.workId,
    state: delivery.state,
    error: delivery.error,
  };
}

/**
 * Chief of Staff seat integration. `route` resolves a seat address
 * (`seat:<id>`) or a former term's chat to the seat's current term, so peers
 * keep reaching the seat across rotations. `checkIn` decides whether a due
 * timer for a seat term would see anything new; an unchanged check-in ends
 * without a model turn.
 */
export interface SessionPromptSeatHooks {
  route(address: string): { chatId: string; forwardedFrom: string; seat: string } | null;
  checkIn(delivery: SessionPromptDelivery): 'deliver' | 'skip';
  /** The PR subscription now lives in this chat (moved with the seat). */
  prFollows?(subscriptionId: string, chatId: string): boolean;
  /** The recipient is a worker held for its rotation and this is not its
   * flush prompt: the delivery waits (it moves to the successor at commit). */
  held?(delivery: Pick<SessionPromptDelivery, 'id' | 'recipientSessionId'>): boolean;
  /** The login a seat check-in timer acts under: the seat's newest current
   * operator login (seat-authority.ts), or undefined when its chat is not a
   * current seat term, the seat did not create it, or no login is current. */
  checkInLogin?(timer: SeatCheckInCandidate): AuthSession | undefined;
}
/** renewFailures key for the candidate scan itself (not a timer id). */
const RENEW_SCAN = 'scan';

/** One durable scheduler, shared by human and agent entry points. Timers never
 * keep a model alive; the ordinary command owner admits each eventual prompt. */
export class SessionPromptService {
  private seatHooks?: SessionPromptSeatHooks;
  private ticking?: Promise<void>;
  private clock?: ReturnType<typeof setInterval>;
  private closed = false;
  private passiveDrain?: Promise<void>;
  private passiveRun?: Promise<void>;
  private readonly controllers = new Map<string, AbortController>();
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Last logged wait reason per delivery, so a long wait logs once per change. */
  private readonly deferrals = new Map<string, SessionPromptDeferral>();
  constructor(
    readonly store: SessionPromptStore,
    private readonly port: SessionPromptPort,
    private readonly passive?: PassiveObservationLifecycle,
  ) {}
  private authorize(auth: AuthSession) {
    if (this.closed || !this.port.authorized(auth))
      throw new SessionPromptError(
        'Timer authorization expired or was revoked. Sign in and resume the timer.',
        403,
      );
  }
  /** Whether a login is still current; an unreadable answer is "unknown",
   * reported as current so a refusal is never attributed to the login. */
  private loginCurrent(auth: AuthSession) {
    try {
      return this.port.authorized(auth);
    } catch (error) {
      log.warn('Timer login state unavailable', {
        stage: 'dispatch',
        code: 'session_prompt_login_unreadable',
        cause: diagnosticCause(error),
      });
      return true;
    }
  }
  setSeatHooks(hooks: SessionPromptSeatHooks | undefined) {
    this.seatHooks = hooks;
  }
  private seatRouteWarned = false;
  /**
   * Resolve a seat address or former term. Only a positive identification
   * changes delivery: an unreadable seat store delivers unchanged (logged once
   * until it recovers). A seat that no chat holds is refused.
   */
  private seatRoute(address: string): ReturnType<SessionPromptSeatHooks['route']> {
    if (!this.seatHooks) return null;
    try {
      const routed = this.seatHooks.route(address);
      this.seatRouteWarned = false;
      return routed;
    } catch (error) {
      if ((error as { code?: string }).code === 'seat_term_missing')
        throw new SessionPromptError('No chat holds this seat yet.', 422);
      if (!this.seatRouteWarned)
        log.warn('Seat routing unavailable; delivering unchanged', {
          stage: 'route',
          code: 'seat_route_unavailable',
          sessionId: address,
          cause: diagnosticCause(error),
        });
      this.seatRouteWarned = true;
      return null;
    }
  }
  /** Seat addresses and former terms resolve to the current term. */
  private route<T extends { sessionId: string }>(input: T) {
    const routed = this.seatRoute(input.sessionId);
    if (!routed) return { input, forwardedFrom: null as string | null };
    log.info('Session prompt routed to the current seat term', {
      stage: 'route',
      code: 'seat_recipient_forwarded',
      seat: routed.seat,
      from: routed.forwardedFrom,
      sessionId: routed.chatId,
    });
    return { input: { ...input, sessionId: routed.chatId }, forwardedFrom: routed.forwardedFrom };
  }
  /**
   * A queued prompt still addressed to a former seat term never runs there. An
   * agent message, or a PR wake whose subscription already moved, follows the
   * seat to its current term under its original identity. Otherwise the route
   * is returned: the prompt waits for the rotation to move it (a check-in
   * timer, or a PR wake whose subscription has not moved yet).
   */
  private forwardForSeat(delivery: SessionPromptDelivery) {
    let routed: ReturnType<SessionPromptSeatHooks['route']>;
    try {
      routed = this.seatRoute(delivery.recipientSessionId);
    } catch {
      routed = null; // A former term always has a successor; nothing to hold.
    }
    if (!routed) return { forwarded: false, routed: null };
    const follows =
      delivery.kind === 'agent' ||
      (delivery.kind === 'pr-monitor' &&
        !!delivery.pr &&
        !!this.seatHooks?.prFollows?.(delivery.pr.subscriptionId, routed.chatId));
    if (follows && this.store.retargetDelivery(delivery.id, routed.chatId)) {
      log.info('Queued prompt forwarded to the current seat term', {
        stage: 'route',
        code: 'seat_recipient_forwarded',
        ...deliveryFields(delivery),
        seat: routed.seat,
        to: routed.chatId,
      });
      return { forwarded: true, routed };
    }
    return { forwarded: false, routed };
  }
  /** A held worker's queued prompt waits; an unreadable hold never blocks delivery. */
  private workerHeld(delivery: SessionPromptDelivery) {
    try {
      return !!this.seatHooks?.held?.(delivery);
    } catch (error) {
      log.warn('Worker rotation hold unavailable; delivering', {
        stage: 'route',
        code: 'seat_worker_hold_unavailable',
        ...deliveryFields(delivery),
        cause: diagnosticCause(error),
      });
      return false;
    }
  }
  /** True when this due seat check-in was ended without a model turn. */
  private checkInUnchanged(delivery: SessionPromptDelivery): boolean {
    if (delivery.kind !== 'timer' || delivery.manual || !this.seatHooks || !delivery.timerId)
      return false;
    // Only timers that opted in as seat check-ins; other reminders always run.
    if (!this.store.get(delivery.timerId).seatCheckIn) return false;
    let verdict: 'deliver' | 'skip';
    try {
      verdict = this.seatHooks.checkIn(delivery);
    } catch (error) {
      // Unknown seat state never suppresses a check-in.
      log.warn('Seat check-in comparison unavailable; delivering', {
        stage: 'seat_checkin',
        code: 'seat_checkin_compare_failed',
        ...deliveryFields(delivery),
        cause: diagnosticCause(error),
      });
      return false;
    }
    if (verdict !== 'skip') return false;
    const skipped = this.store.skipTimerDelivery(
      delivery.id,
      'Skipped: the seat ledgers are unchanged since the last check-in. No model turn was used.',
    );
    if (skipped)
      log.info('Seat check-in skipped without a model turn', {
        stage: 'seat_checkin',
        code: 'seat_checkin_skipped',
        ...deliveryFields(delivery),
      });
    return skipped;
  }
  list(sessionId?: string) {
    return this.store.list(sessionId);
  }
  async sessions(auth: AuthSession) {
    this.authorize(auth);
    const result = (await this.port.sessions?.(auth)) ?? [];
    this.authorize(auth);
    return result;
  }
  async create(
    raw: unknown,
    auth: AuthSession,
    createdBy: 'user' | 'agent',
    sourceSessionId: string | null,
    assertCurrent?: () => void,
  ) {
    const { input } = this.route(SessionTimerCreateSchema.parse(raw));
    this.authorize(auth);
    await this.port.inspect(input.sessionId, auth);
    assertCurrent?.();
    this.authorize(auth);
    return this.store.create(input, auth, createdBy, sourceSessionId);
  }
  change(id: string, raw: unknown, auth: AuthSession) {
    this.authorize(auth);
    const timer = this.store.change(id, raw, auth);
    for (const [deliveryId, controller] of this.controllers) {
      if (this.store.delivery(deliveryId).timerId !== id) continue;
      try {
        this.store.assertDeliveryCurrent(deliveryId);
      } catch {
        controller.abort();
      }
    }
    return timer;
  }
  async send(raw: unknown, auth: AuthSession, sourceSessionId: string, assertCurrent?: () => void) {
    const { input, forwardedFrom } = this.route(SessionMessageSendSchema.parse(raw));
    this.authorize(auth);
    await this.port.inspect(sourceSessionId, auth);
    await this.port.inspect(input.sessionId, auth);
    assertCurrent?.();
    this.authorize(auth);
    const original = this.store.message(input, auth, sourceSessionId);
    return {
      ...sessionPromptReceipt(this.store.delivery(original.id)),
      ...(forwardedFrom ? { forwardedFrom } : {}),
    };
  }
  start() {
    if (this.clock || this.closed) return;
    this.clock = setInterval(() => {
      void this.tick().catch(() => log.warn('Session prompt reconciliation is unavailable'));
    }, 5000);
    this.clock.unref();
    void this.tick().catch(() => log.warn('Session prompt reconciliation is unavailable'));
  }
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = this.run().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }
  private receipt(delivery: SessionPromptDelivery): ReturnType<SessionPromptPort['receipt']> {
    try {
      return this.port.receipt(delivery);
    } catch {
      // Unreadable evidence is uncertainty, never absence or retry authority.
      // One recipient's retained history must not stop unrelated deliveries.
      return 'uncertain';
    }
  }
  private async run() {
    if (this.port.maintenanceHeld?.()) return;
    this.startPassive();
    this.collectWakes();
    this.renewSeatCheckIns();
    await this.runPrompts();
  }
  /**
   * Seat check-ins whose login ended move to the operator's newest current
   * login before anything is dispatched, so they never block on a plain login
   * expiry, and one already blocked by it resumes once a newer login exists.
   * With no current login nothing changes: the check-in is refused and blocks
   * with its ordinary error, as before.
   */
  private renewSeatCheckIns() {
    const login = this.seatHooks?.checkInLogin;
    if (!login || this.closed) return;
    const isCurrent = (auth: AuthSession) => this.port.authorized(auth);
    let candidates: SeatCheckInCandidate[];
    try {
      // A read: a tick with nothing to renew opens no write transaction.
      candidates = this.store.seatCheckInRenewalCandidates(isCurrent);
      this.renewRecovered(RENEW_SCAN);
    } catch (error) {
      this.renewFailed(RENEW_SCAN, error, {});
      return;
    }
    // Forget failures of timers that no longer need renewal.
    const pending = new Set(candidates.map((candidate) => candidate.timerId));
    for (const key of this.renewFailures.keys())
      if (key !== RENEW_SCAN && !pending.has(key)) this.renewFailures.delete(key);
    // Each timer on its own: one unreadable timer never holds back the others.
    for (const candidate of candidates) {
      const fields = { timerId: candidate.timerId, sessionId: candidate.sessionId };
      try {
        const to = login(candidate);
        // Not the seat's own check-in, or no current login: unchanged (a
        // lapsed check-in is refused and blocks with its ordinary error).
        const renewal = to && this.store.renewSeatCheckInLogin(candidate.timerId, to, isCurrent);
        this.renewRecovered(candidate.timerId, fields);
        if (!renewal) continue;
        log.info('Seat check-in moved to the operator’s newest login', {
          stage: 'seat_checkin',
          code: renewal.resumed ? 'seat_checkin_login_resumed' : 'seat_checkin_login_renewed',
          ...fields,
          fromLogin: authLoginRef(renewal.from.id),
          toLogin: authLoginRef(renewal.to.id),
        });
      } catch (error) {
        this.renewFailed(candidate.timerId, error, fields);
      }
    }
  }
  /** Last renewal failure cause per timer (or the scan), so a persistent
   * failure is logged once per change, not on every 5 s tick. */
  private readonly renewFailures = new Map<string, string>();
  private renewFailed(key: string, error: unknown, fields: Record<string, string>) {
    const cause = diagnosticCause(error);
    if (this.renewFailures.get(key) === cause) return;
    this.renewFailures.set(key, cause);
    log.warn('Seat check-in login renewal failed', {
      stage: 'seat_checkin',
      code: 'seat_checkin_renew_failed',
      ...fields,
      cause,
    });
  }
  private renewRecovered(key: string, fields: Record<string, string> = {}) {
    if (!this.renewFailures.delete(key)) return;
    log.info('Seat check-in login renewal recovered', {
      stage: 'seat_checkin',
      code: 'seat_checkin_renew_recovered',
      ...fields,
    });
  }
  /** Synchronous SQLite reads/writes only: no provider call, no model turn. With
   * nothing actionable this records nothing and dispatches nothing. */
  private collectWakes() {
    const wakes = this.passive?.wakes;
    if (!wakes || this.closed) return;
    let intents: ReturnType<PrWakeSource['collect']>;
    try {
      // Read-only pre-check: nothing new means no write transaction at all.
      intents = wakes.collect(Date.now(), (key, ids) => this.store.unrecordedPrEvents(key, ids));
    } catch (error) {
      log.warn('PR Watch wake collection unavailable', {
        stage: 'collect',
        code: 'pr_wake_unavailable',
        error: (error as Error).message,
      });
      return;
    }
    for (const intent of intents) {
      try {
        const recorded = this.store.recordPrWake(intent);
        if (recorded)
          log.info('PR Watch wake recorded', {
            stage: 'collect',
            code: recorded.state === 'blocked' ? 'pr_wake_blocked' : 'pr_wake_queued',
            deliveryId: recorded.id,
            subscriptionId: intent.subscriptionId,
            sessionId: intent.recipientSessionId,
            reason: recorded.reason ?? null,
          });
      } catch (error) {
        log.warn('PR Watch wake could not be recorded', {
          stage: 'collect',
          code: 'pr_wake_record_failed',
          subscriptionId: intent.subscriptionId,
          sessionId: intent.recipientSessionId,
          error: (error as Error).message,
        });
      }
    }
  }
  /** Fresh PR wake verdict. Without a delivery source the wake stays queued. */
  private prVerdict(delivery: SessionPromptDelivery) {
    if (delivery.kind !== 'pr-monitor') return 'ready' as const;
    const wakes = this.passive?.wakes;
    return wakes
      ? wakes.check(delivery, Date.now(), (id, since) => this.store.prWakesSince(id, since))
      : ('defer' as const);
  }
  /** Passive GitHub reads run in their own coalesced task so a slow or stalled
   * read never delays prompt/timer reconciliation. close()/drain() join it. */
  private startPassive() {
    if (!this.passive || this.passiveRun || this.closed) return;
    this.passiveRun = this.passive
      .reconcileDue()
      .catch(() =>
        log.warn('Passive observation reconciliation unavailable', {
          stage: 'reconcile',
          code: 'pr_observation_unavailable',
        }),
      )
      .finally(() => {
        this.passiveRun = undefined;
      });
  }
  private async runPrompts() {
    // Reconcile retained uncertain delivery even after a timer has been paused.
    // A claim interrupted mid-dispatch (for example by a restart) stays
    // uncertain until its receipt appears: it is never resent automatically.
    for (const delivery of this.store.deliveries(['dispatching', 'uncertain'])) {
      if (this.receipt(delivery) === 'accepted') this.store.finish(delivery.id, 'accepted', null);
      else if (delivery.state === 'dispatching') {
        this.store.finish(
          delivery.id,
          'uncertain',
          'An earlier check was interrupted. Its original delivery must be verified.',
        );
        log.warn('Interrupted session prompt needs receipt reconciliation', {
          stage: 'reconcile',
          code: 'session_prompt_uncertain',
          ...deliveryFields(delivery),
        });
      }
    }
    // Deliveries cancelled while waiting never reach dispatch again.
    for (const id of this.deferrals.keys()) {
      let pending: boolean;
      try {
        pending = this.store.delivery(id).state === 'pending';
      } catch {
        pending = false; // Removed: nothing left to wait for.
      }
      if (!pending) this.deferrals.delete(id);
    }
    const groups = new Map<string, SessionPromptDelivery[]>();
    for (const delivery of this.store.due()) {
      const group = groups.get(delivery.recipientSessionId) ?? [];
      group.push(delivery);
      groups.set(delivery.recipientSessionId, group);
    }
    const batches = [...groups.values()];
    for (let offset = 0; offset < batches.length && !this.closed; offset += 4)
      await Promise.allSettled(
        batches.slice(offset, offset + 4).map(async (group) => {
          for (const delivery of group) await this.process(delivery);
        }),
      );
  }
  async cancelSession(sessionId: string) {
    // Removal preparation can still end in keep(): pause only. Subscriptions
    // become terminal 'removed' when the removal's release completes.
    await this.passive?.stopConversation(sessionId, 'stopped');
    this.store.cancelSession(sessionId);
    const pending: Promise<void>[] = [];
    for (const [id, completion] of this.inFlight) {
      const delivery = this.store.delivery(id);
      if (delivery.recipientSessionId !== sessionId && delivery.senderSessionId !== sessionId)
        continue;
      this.controllers.get(id)?.abort();
      pending.push(completion);
    }
    await Promise.all(pending);
    let uncertain = false;
    for (const delivery of this.store.deliveries(['dispatching', 'uncertain'])) {
      if (delivery.recipientSessionId !== sessionId && delivery.senderSessionId !== sessionId)
        continue;
      const receipt = this.receipt(delivery);
      this.store.finish(
        delivery.id,
        receipt === 'accepted' ? 'accepted' : receipt === 'absent' ? 'failed' : 'uncertain',
        receipt === 'accepted'
          ? null
          : receipt === 'absent'
            ? 'Cancelled before acceptance.'
            : 'Delivery acceptance is uncertain. Reconcile its original receipt before removal.',
      );
      if (receipt === 'uncertain') uncertain = true;
    }
    if (uncertain)
      throw new SessionPromptError(
        'Delivery acceptance is uncertain. Reconcile its original receipt before removal.',
      );
  }
  private noteDeferral(delivery: SessionPromptDelivery, reason: SessionPromptDeferral | null) {
    if (!reason) {
      const waited = this.deferrals.get(delivery.id);
      this.deferrals.delete(delivery.id);
      // Records when a waiting prompt actually proceeds, so its order against
      // the operator's own prompts can be proved from the log.
      if (waited)
        log.info('Session prompt proceeding after waiting', {
          stage: 'eligibility',
          code: 'session_prompt_wait_ended',
          waitedFor: waited,
          ...deliveryFields(delivery),
          waitingMs: Math.max(0, Date.now() - delivery.createdAt),
        });
      return;
    }
    if (this.deferrals.get(delivery.id) === reason) return;
    this.deferrals.set(delivery.id, reason);
    log.info('Session prompt waiting for its recipient', {
      stage: 'eligibility',
      code: `session_prompt_waiting_${reason}`,
      ...deliveryFields(delivery),
      waitingMs: Math.max(0, Date.now() - delivery.createdAt),
    });
  }
  /** Blocked timers the operator can resume in one action. */
  resumableTimers() {
    return this.store.resumableBlockedTimers();
  }
  /** Operator one-tap resume of exactly the reviewed blocked timers. Each is
   * the ordinary timer resume (fresh revision, current login, its own derived
   * request ID), so a repeat of the same request is idempotent per timer. A
   * timer with an uncertain delivery is refused by that resume and reported;
   * nothing is resent and no permission is added. */
  resumeBlocked(
    auth: AuthSession,
    requestId: string,
    timers: Array<{ id: string; expectedRevision: number }>,
  ) {
    this.authorize(auth);
    return timers.map(({ id, expectedRevision }) => {
      try {
        const timer = this.change(
          id,
          { action: 'resume', expectedRevision, requestId: derivedRequestId(requestId, id) },
          auth,
        );
        log.info('Blocked timer resumed by operator', {
          stage: 'operator_resume',
          code: 'session_timer_resumed',
          timerId: id,
          sessionId: timer.sessionId,
        });
        return { id, outcome: 'resumed' as const, timer };
      } catch (error) {
        const message =
          error instanceof SessionPromptError
            ? error.message
            : 'Timers are temporarily unavailable.';
        log.warn('Blocked timer resume refused', {
          stage: 'operator_resume',
          code: 'session_timer_resume_refused',
          timerId: id,
          error: message,
          ...(error instanceof SessionPromptError ? {} : { cause: diagnosticCause(error) }),
        });
        return { id, outcome: 'refused' as const, error: message };
      }
    });
  }
  private process(delivery: SessionPromptDelivery): Promise<void> {
    const completion = this.dispatch(delivery).finally(() => this.inFlight.delete(delivery.id));
    this.inFlight.set(delivery.id, completion);
    return completion;
  }
  private async dispatch(delivery: SessionPromptDelivery) {
    // Shutdown is not a verdict on the recipient: unstarted work stays pending.
    if (delivery.state !== 'pending' || this.closed) return;
    const controller = new AbortController();
    this.controllers.set(delivery.id, controller);
    let claimed = false;
    let deferred = false;
    try {
      if (this.workerHeld(delivery)) {
        this.noteDeferral(delivery, 'worker_rotation');
        deferred = true;
        return;
      }
      const seat = this.forwardForSeat(delivery);
      if (seat.forwarded) {
        deferred = true;
        return;
      }
      // A PR wake's own fence runs first: one left behind by a rotation ends
      // with its fence reason instead of waiting for a move that never comes.
      const pr = this.prVerdict(delivery);
      if (pr === 'defer') return;
      if (pr !== 'ready') throw new PrWakeCancelled(pr.cancel);
      if (seat.routed) {
        this.noteDeferral(delivery, 'seat_rotation');
        deferred = true;
        return;
      }
      const current = () => {
        controller.signal.throwIfAborted();
        // A rotation may record its flush during any await: from then on only
        // the flush prompt may start a turn in that worker.
        if (this.workerHeld(delivery)) throw new WorkerHeld();
        // Re-fence PR authority, head and binding across every await. Once
        // claimed, a busy recipient is the native owner's queue to manage.
        const verdict = this.prVerdict(delivery);
        if (typeof verdict === 'object') throw new PrWakeCancelled(verdict.cancel);
        this.authorize(delivery.auth);
        this.store.assertDeliveryCurrent(delivery.id);
      };
      current();
      const { busy, reason } = await this.port.inspect(delivery.recipientSessionId, delivery.auth);
      current();
      const deferral = busy
        ? (reason ?? 'recipient_busy')
        : this.port.maintenanceHeld?.()
          ? 'maintenance'
          : null;
      this.noteDeferral(delivery, deferral);
      if (deferral) {
        deferred = true;
        return;
      }
      if (this.checkInUnchanged(delivery)) return;
      claimed = this.store.claim(delivery.id, delivery.recipientSessionId);
      if (!claimed) return;
      current();
      await this.port.deliver(delivery, controller.signal, current);
      // Acceptance is retained even if a simultaneous pause/cancel won the race.
      this.store.finish(delivery.id, 'accepted', null);
    } catch (error) {
      // A PR wake interrupted by shutdown before its claim sent nothing: keep it
      // queued for the next process instead of recording a terminal outcome.
      if (delivery.kind === 'pr-monitor' && !claimed && this.closed) {
        log.info('PR Watch wake left queued across shutdown', {
          stage: 'dispatch',
          code: 'pr_wake_shutdown_deferred',
          deliveryId: delivery.id,
          sessionId: delivery.recipientSessionId,
        });
        return;
      }
      if (error instanceof PrWakeCancelled && !claimed) {
        this.store.cancelPrWake(delivery.id, error.reason);
        log.info('PR Watch wake cancelled before admission', {
          stage: 'dispatch',
          code: 'pr_wake_cancelled',
          deliveryId: delivery.id,
          sessionId: delivery.recipientSessionId,
          reason: error.reason,
        });
        return;
      }
      const receipt = claimed ? this.receipt(delivery) : 'absent';
      // Held before anything was admitted: the prompt waits, under its own
      // identity, for the successor (a claimed one is returned to the queue).
      if (
        error instanceof WorkerHeld &&
        receipt === 'absent' &&
        !this.closed &&
        (!claimed || this.store.requeue(delivery.id, { heldWorker: true }))
      ) {
        this.noteDeferral(delivery, 'worker_rotation');
        deferred = true;
        return;
      }
      // Deploy/restart: shutdown aborted an attempt that admitted nothing. It
      // is not a verdict on the recipient, so the same request stays queued
      // for the next process (and its timer stays active).
      if (this.closed && receipt === 'absent' && delivery.kind !== 'pr-monitor') {
        if (claimed) this.store.requeue(delivery.id);
        log.info('Session prompt left queued across shutdown', {
          stage: 'dispatch',
          code: 'session_prompt_shutdown_deferred',
          ...deliveryFields(delivery),
        });
        return;
      }
      const message =
        error instanceof SessionPromptError
          ? error.message
          : error instanceof PrWakeCancelled
            ? `PR Watch wake no longer current: ${error.reason}.`
            : controller.signal.aborted
              ? 'Check cancelled before confirmed acceptance.'
              : 'The session could not accept this prompt. Open the session and check its status before resuming.';
      // A refusal that admitted nothing (no command receipt) because the
      // recipient was not ready is retried later under the same identity.
      // Revoked authority, stopped or removed chats, changed timers and
      // cancellations are final; uncertain admission is never retried.
      const retryable =
        receipt === 'absent' &&
        !this.closed &&
        !controller.signal.aborted &&
        !(error instanceof PrWakeCancelled) &&
        (error instanceof SessionPromptError ? error.retryable : true);
      const retryAt = retryable ? this.store.retry(delivery.id, message) : null;
      if (retryAt !== null) {
        log.info('Session prompt deferred until the recipient is ready', {
          stage: 'dispatch',
          code: 'session_prompt_retry_scheduled',
          ...deliveryFields(delivery),
          attempt: (delivery.refusals ?? 0) + 1,
          retryAt,
          error: message,
          ...(error instanceof SessionPromptError ? {} : { cause: diagnosticCause(error) }),
        });
        return;
      }
      const state =
        receipt === 'accepted' ? 'accepted' : receipt === 'uncertain' ? 'uncertain' : 'failed';
      if (delivery.kind !== 'pr-monitor' && state !== 'accepted')
        log.warn('Session prompt not delivered', {
          stage: claimed ? 'admission' : 'eligibility',
          code:
            state === 'uncertain'
              ? 'session_prompt_uncertain'
              : !retryable
                ? 'session_prompt_refused'
                : this.store.retriesExhausted(delivery.id)
                  ? 'session_prompt_retries_exhausted'
                  : // Retryable, but the timer changed or the chat closed meanwhile.
                    'session_prompt_stale',
          ...deliveryFields(delivery),
          receipt,
          error: message,
          ...(error instanceof SessionPromptError ? {} : { cause: diagnosticCause(error) }),
        });
      this.store.finish(
        delivery.id,
        state,
        receipt === 'accepted' ? null : message,
        Date.now(),
        state === 'failed'
          ? error instanceof PrWakeCancelled
            ? error.reason
            : 'admission_refused'
          : null,
        retryable,
        // Why a timer blocks: its own login was no longer current (a seat
        // check-in then resumes under a newer one).
        state === 'failed' && delivery.kind === 'timer' && !this.loginCurrent(delivery.auth),
      );
      if (delivery.kind === 'pr-monitor' && state !== 'accepted')
        log.warn('PR Watch wake not confirmed', {
          stage: 'dispatch',
          code: state === 'uncertain' ? 'pr_wake_uncertain' : 'pr_wake_failed',
          deliveryId: delivery.id,
          commandId: delivery.commandId,
          sessionId: delivery.recipientSessionId,
          state,
        });
    } finally {
      this.controllers.delete(delivery.id);
      // Keep the wait reason only while the delivery is still waiting on its
      // recipient; any other end (claim, retry, refusal, cancel) clears it.
      if (!deferred) this.deferrals.delete(delivery.id);
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.passiveDrain = this.passive?.close();
    void this.passiveDrain?.catch(() =>
      log.warn('Passive observation drain failed', {
        stage: 'close',
        code: 'pr_observation_unavailable',
      }),
    );
    if (this.clock) clearInterval(this.clock);
    this.clock = undefined;
    for (const controller of this.controllers.values()) controller.abort();
    this.port.close();
  }
  async drain() {
    this.close();
    await this.ticking;
    await this.passiveRun;
    await this.passiveDrain;
  }
}
