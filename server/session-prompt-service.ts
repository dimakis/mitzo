import {
  SessionTimerCreateSchema,
  SessionMessageSendSchema,
  type PrMonitorDeliveryReason,
} from '@mitzo/protocol';
import { createLogger } from './logger.js';
import type { AuthSession } from './auth.js';
import type { PrWakeSource } from './pr-monitor-delivery.js';
import {
  SessionPromptError,
  type SessionPromptDelivery,
  type SessionPromptStore,
} from './session-prompt-store.js';
const log = createLogger('session-prompts');

export interface SessionPromptPort {
  maintenanceHeld?(): boolean;
  sessions?(auth: AuthSession): Promise<Array<{ sessionId: string; title: string }>>;
  authorized(auth: AuthSession): boolean;
  inspect(sessionId: string, auth: AuthSession): Promise<{ busy: boolean }>;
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
class PrWakeCancelled extends Error {
  constructor(readonly reason: PrMonitorDeliveryReason) {
    super(reason);
  }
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

/** One durable scheduler, shared by human and agent entry points. Timers never
 * keep a model alive; the ordinary command owner admits each eventual prompt. */
export class SessionPromptService {
  private ticking?: Promise<void>;
  private clock?: ReturnType<typeof setInterval>;
  private closed = false;
  private passiveDrain?: Promise<void>;
  private passiveRun?: Promise<void>;
  private readonly controllers = new Map<string, AbortController>();
  private readonly inFlight = new Map<string, Promise<void>>();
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
    const input = SessionTimerCreateSchema.parse(raw);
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
    const input = SessionMessageSendSchema.parse(raw);
    this.authorize(auth);
    await this.port.inspect(sourceSessionId, auth);
    await this.port.inspect(input.sessionId, auth);
    assertCurrent?.();
    this.authorize(auth);
    const original = this.store.message(input, auth, sourceSessionId);
    return sessionPromptReceipt(this.store.delivery(original.id));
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
    await this.runPrompts();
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
    for (const delivery of this.store.deliveries(['dispatching', 'uncertain'])) {
      if (this.receipt(delivery) === 'accepted') this.store.finish(delivery.id, 'accepted', null);
      else if (delivery.state === 'dispatching')
        this.store.finish(
          delivery.id,
          'uncertain',
          'An earlier check was interrupted. Its original delivery must be verified.',
        );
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
    try {
      const pr = this.prVerdict(delivery);
      if (pr === 'defer') return;
      if (pr !== 'ready') throw new PrWakeCancelled(pr.cancel);
      const current = () => {
        controller.signal.throwIfAborted();
        // Re-fence PR authority, head and binding across every await. Once
        // claimed, a busy recipient is the native owner's queue to manage.
        const verdict = this.prVerdict(delivery);
        if (typeof verdict === 'object') throw new PrWakeCancelled(verdict.cancel);
        this.authorize(delivery.auth);
        this.store.assertDeliveryCurrent(delivery.id);
      };
      current();
      const { busy } = await this.port.inspect(delivery.recipientSessionId, delivery.auth);
      current();
      if (busy || this.port.maintenanceHeld?.()) return;
      claimed = this.store.claim(delivery.id);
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
      const message =
        error instanceof SessionPromptError
          ? error.message
          : error instanceof PrWakeCancelled
            ? `PR Watch wake no longer current: ${error.reason}.`
            : controller.signal.aborted
              ? 'Check cancelled before confirmed acceptance.'
              : 'The session could not accept this prompt. Open the session and check its status before resuming.';
      const state =
        receipt === 'accepted' ? 'accepted' : receipt === 'uncertain' ? 'uncertain' : 'failed';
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
