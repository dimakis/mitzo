import { randomUUID } from 'node:crypto';
import { permissionNotificationCategory } from './notification-actions.js';
import type {
  MitzoNotification,
  NotificationPreferences,
  PermissionRequest,
} from '@mitzo/protocol';
import { hasPending, onPermissionLifecycle } from './permissions.js';
import {
  NotificationStore,
  isStoppedChatNotificationId,
  stoppedChatNotificationId,
  type ChatProgress,
} from './notification-store.js';
import { createLogger } from './logger.js';
import { registerPermissionNotificationOwner } from '@mitzo/harness';
import * as ntfy from './notify.js';
import * as pushover from './pushover.js';
const log = createLogger('notifications');
/** The delivery sweep runs Needs-you hygiene at most this often. */
const STALE_SWEEP_MS = 60_000;
// Allow an overnight quiet-hours delay, but never replay old completion banners.
const COMPLETION_PUSH_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const TEST_PUSH_MAX_AGE_MS = 5 * 60 * 1000;
const INBOX_SWEEP_MS = 30 * 1000;
/** Every 20th sweep (10 minutes) rescans all sources regardless of stamps. */
const INBOX_FULL_SWEEP_EVERY = 20;
/** Filesystem messages embed absolute (possibly private) paths: log only the
 * error class and errno code. */
export function errorDiagnostic(error: unknown): { errorName: string; errorCode: string } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    errorCode: typeof code === 'string' ? code : 'unknown',
  };
}
export interface NotificationPush {
  title: string;
  body: string;
  data: Record<string, unknown>;
  badge: number;
  category: string;
  threadId?: string;
  deliveredDevices?: string[];
}
export interface NotificationDeliveryResult {
  status: 'accepted' | 'failed' | 'unavailable';
  acceptedDevices: string[];
}
interface Dependencies {
  push: (message: NotificationPush) => Promise<NotificationDeliveryResult>;
  changed: () => void;
  configured: () => boolean;
  devices: () => number;
  badge?: (count: number) => Promise<'accepted' | 'failed' | 'unavailable'>;
  sessionTitle: (id: string) => string | undefined;
  /** Retires stale Needs-you rows at reconcile (NotificationStore.retireStale);
   * without it nothing is retired by chat state. */
  chatProgress?: ChatProgress;
}
/** Find the next local minute outside quiet hours, including DST transitions. */
export function nextDeliveryAt(prefs: NotificationPreferences, now: number): number | null {
  if (!prefs.quietHours) return now;
  if (prefs.quietStart === prefs.quietEnd) return null;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: prefs.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const quiet = (at: number) => {
    const t = formatter.format(new Date(at));
    return prefs.quietStart < prefs.quietEnd
      ? t >= prefs.quietStart && t < prefs.quietEnd
      : t >= prefs.quietStart || t < prefs.quietEnd;
  };
  if (!quiet(now)) return now;
  const minute = Math.floor(now / 60000) * 60000;
  for (let i = 1; i <= 26 * 60; i++) if (!quiet(minute + i * 60000)) return minute + i * 60000;
  return null;
}
export class NotificationCenter {
  private unsubscribe: () => void;
  private releaseDeliveryOwner: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private resolutionRefresh?: ReturnType<typeof setImmediate>;
  private flushing = false;
  /** Last Needs-you hygiene pass (retireStale); every read runs one. */
  private retiredAt = 0;
  private retireFailing = false;
  private unavailableChats = '';
  private pendingBadges = 0;
  private released = false;
  private sourceScans = 0;
  private assertAvailable(): void {
    if (this.released) throw Error('Notification owner released');
  }
  /** Stop an idle owner without starting or draining delivery. The caller owns the store. */
  closeIdle(): void {
    if (this.released) return;
    if (this.flushing || this.pendingBadges || this.resolutionRefresh || this.sourceScans)
      throw Error('Notification owner active');
    this.released = true;
    this.close();
  }
  private lastBadge = -1;
  private badgeQueue = Promise.resolve();
  private badgeRetryAt?: number;
  private inboxReconciler?: () => boolean;
  private asyncInboxReconciler?: () => Promise<boolean>;
  private inboxRefresher?: () => Promise<boolean>;
  private inboxSweep?: ReturnType<typeof setInterval>;
  private inboxSweeps = 0;
  /** `reconcile` always rescans sources (mutations); `refresh` rescans only
   * when they changed since the last reconciliation (reads). */
  setAsyncInboxReconciler(
    reconcile: () => Promise<boolean>,
    refresh: () => Promise<boolean> = reconcile,
  ): void {
    this.assertAvailable();
    this.asyncInboxReconciler = reconcile;
    this.inboxRefresher = refresh;
    // Registered after start(): build the projection now rather than at the
    // next full sweep.
    if (this.inboxSweep) this.sweepInbox(true);
  }
  /** Read path: bring the Inbox projection current without a full rescan. */
  refreshInbox(): Promise<void> {
    return this.runInboxReconciler(this.inboxRefresher);
  }
  async reconcileAsync(): Promise<void> {
    return this.runInboxReconciler(this.asyncInboxReconciler);
  }
  private async runInboxReconciler(run?: () => Promise<boolean>): Promise<void> {
    this.assertAvailable();
    this.sourceScans++;
    try {
      const changed = await run?.();
      this.assertAvailable();
      if (changed) this.changed();
    } finally {
      this.sourceScans--;
    }
    // The synchronous route then checks permissions immediately before reading
    // or responding, without computing a discarded feed or scanning twice.
  }
  setInboxReconciler(reconcile: () => boolean): void {
    this.assertAvailable();
    this.inboxReconciler = reconcile;
  }
  constructor(
    public readonly store: NotificationStore,
    private deps: Dependencies,
  ) {
    store.reconcilePermissions(hasPending);
    this.releaseDeliveryOwner = registerPermissionNotificationOwner();
    this.unsubscribe = onPermissionLifecycle((event) => {
      if (this.released) return;
      if (event.type === 'requested') this.permission(event.request);
      else {
        store.resolvePermission(event.permId, event.resolution, Date.now(), {
          cancelled: event.cancelled === true,
        });
        log.info('Approval notification resolved', {
          stage: 'notification_resolution',
          code: 'approval_notification_resolved',
          notificationId: `permission:${event.permId}`,
          permId: event.permId,
          resolution: event.resolution,
          ...(event.cancelled ? { cancelled: true } : {}),
        });
        // Persist authority immediately, but keep feed scans and notification
        // delivery off the approval response stack. Concurrent resolutions need
        // only one refresh of the final durable state.
        this.resolutionRefresh ??= setImmediate(() => {
          this.resolutionRefresh = undefined;
          try {
            this.changed();
          } catch (error) {
            log.warn('approval notification refresh failed; durable resolution retained', {
              stage: 'notification_refresh',
              code: 'approval_refresh_failed',
              permId: event.permId,
              error: String(error),
            });
          }
        });
      }
    });
  }
  changed(): void {
    this.assertAvailable();
    this.deps.changed();
    const count = this.store.needsAttentionCount();
    if (count !== this.lastBadge) {
      void this.queueBadge(count);
    }
  }
  /** Registration must resync even when the count was already cached without devices. */
  syncBadge(): Promise<void> {
    this.assertAvailable();
    return this.queueBadge(this.store.needsAttentionCount());
  }
  private queueBadge(count: number): Promise<void> {
    this.lastBadge = count;
    this.pendingBadges++;
    this.badgeQueue = this.badgeQueue
      .then(async () => {
        try {
          const status = await this.deps.badge?.(count);
          this.badgeRetryAt =
            !this.deps.badge || status === 'accepted' ? undefined : Date.now() + 60000;
        } catch (error) {
          this.badgeRetryAt = Date.now() + 60000;
          log.warn('notification badge delivery failed; retry scheduled', {
            stage: 'notification_delivery',
            code: 'badge_delivery_failed',
            error: String(error),
          });
        }
      })
      .finally(() => {
        this.pendingBadges--;
      });
    return this.badgeQueue;
  }
  start(): void {
    this.assertAvailable();
    this.timer ??= setInterval(() => {
      void this.flush().catch((err) =>
        log.warn('notification flush failed', { error: String(err) }),
      );
    }, 1000);
    this.timer.unref();
    // Keep the Inbox projection warm off the request path: build it at startup,
    // pick up changed sources between reads, and periodically rescan everything
    // (archived in-place edits, privacy relaxations). Reads never wait on it
    // while their sources are unchanged.
    if (!this.inboxSweep) {
      this.sweepInbox(true);
      this.inboxSweep = setInterval(
        () => this.sweepInbox(++this.inboxSweeps % INBOX_FULL_SWEEP_EVERY === 0),
        INBOX_SWEEP_MS,
      );
      this.inboxSweep.unref();
    }
    this.changed();
  }
  private sweepInbox(full: boolean): void {
    if (!this.asyncInboxReconciler || this.released) return;
    void (full ? this.reconcileAsync() : this.refreshInbox()).catch((error: unknown) =>
      log.warn('Inbox background reconciliation failed', {
        stage: 'inbox_background_reconcile',
        code: 'inbox_background_reconcile_failed',
        full,
        ...errorDiagnostic(error),
      }),
    );
  }
  /**
   * Graceful shutdown: stop observing approval lifecycle before sessions are
   * aborted. Shutdown aborts are reported as cancellations, which would read as
   * the operator stopping each pending question. Left unresolved here, they are
   * reconciled as expired at the next startup, so a question stays unanswered
   * in Needs you. Idempotent; close() still releases everything.
   */
  releasePermissionLifecycle(): void {
    this.unsubscribe();
    this.unsubscribe = () => {};
  }
  close(): void {
    clearInterval(this.timer);
    clearInterval(this.inboxSweep);
    clearImmediate(this.resolutionRefresh);
    this.resolutionRefresh = undefined;
    this.unsubscribe();
    this.releaseDeliveryOwner();
  }
  private publish(input: Parameters<NotificationStore['record']>[0], notify = true): void {
    this.assertAvailable();
    if (!this.store.record(input)) return;
    if (notify) {
      this.store.queue(input.id, Date.now());
      log.info('Notification queued', {
        stage: 'notification_queue',
        code: 'notification_queued',
        notificationId: input.id,
        kind: input.kind,
        sessionId: input.sessionId,
        permId: input.permId,
      });
    }
    this.changed();
  }
  private permission(request: PermissionRequest): void {
    if (!request.sessionId) return;
    const title = this.deps.sessionTitle(request.sessionId);
    this.publish({
      id: `permission:${request.permId}`,
      kind: request.questions ? 'question' : 'approval',
      title: request.questions
        ? 'A session has a question'
        : request.title || request.displayName || `Allow ${request.toolName}?`,
      body: title || 'Session needs your attention',
      sessionId: request.sessionId,
      permId: request.permId,
      expiresAt: request.expiresAt,
      request,
    });
  }
  seatAccessRequest(
    sessionId: string,
    requestId: string,
    kind: 'url' | 'publication',
    seatName: string,
    expiresAt?: number,
  ): void {
    this.publish({
      id: `seat-access:${requestId}`,
      kind: 'approval',
      title: kind === 'url' ? 'A seat requests website access' : 'A seat requests artifact review',
      body: `${seatName}: open the conversation to review the full request.`,
      sessionId,
      expiresAt,
    });
  }
  /** A chat stopped mid-turn: it needs the operator to continue (Needs you,
   * pushed regardless of the completion preference). */
  stoppedChat({
    commandId,
    ...input
  }: {
    sessionId: string;
    commandId: string;
    relatedSessionId?: string;
    title: string;
    body: string;
  }): void {
    this.publish({
      ...input,
      id: stoppedChatNotificationId(input.sessionId, commandId),
      kind: 'session',
      inbox: {
        agent: 'mitzo',
        tags: ['stopped-chat'],
        category: 'alert',
        severity: 'warning',
        needsAttention: true,
        status: 'open',
      },
    });
  }
  resolveStoppedChat(sessionId: string): void {
    this.assertAvailable();
    if (this.store.resolveStoppedChat(sessionId)) this.changed();
  }
  /** FYI: a seat worker's read-only reviewer started without a card. It stays
   * in Needs you (linked to the proposer, so the seat lists it) until the
   * reviewer ends; the operator can open it to stop it. */
  reviewerAutoStarted({
    proposalId,
    ...input
  }: {
    proposalId: string;
    sessionId: string;
    relatedSessionId: string;
    title: string;
    body: string;
  }): void {
    this.publish({
      ...input,
      id: reviewerAutoStartNotificationId(proposalId),
      kind: 'session',
      inbox: {
        agent: 'mitzo',
        tags: ['reviewer-auto-start'],
        category: 'report',
        severity: 'info',
        needsAttention: true,
        status: 'open',
      },
    });
  }
  resolveReviewerAutoStart(proposalId: string): void {
    this.assertAvailable();
    if (this.store.resolveInbox(reviewerAutoStartNotificationId(proposalId))) this.changed();
  }
  /** A chat asks to become a CoS seat's term or worker (Ledger request_binding). */
  seatBindingRequest(input: {
    requestId: string;
    sessionId: string;
    seatTitle: string;
    role: 'term' | 'worker';
  }): void {
    this.publish({
      id: `seat-binding:${input.requestId}`,
      kind: 'approval',
      title:
        input.role === 'term'
          ? `Make this chat the ${input.seatTitle} term?`
          : `Register this chat as a ${input.seatTitle} worker?`,
      body: 'Open the chat to approve or decline. Nothing changes until you decide.',
      sessionId: input.sessionId,
    });
  }
  /** PR Watch asks to add a pushed repository to the read-only GitHub connection. */
  prWatchCoverageRequest(input: {
    requestId: string;
    sessionId: string;
    repository: string;
    expiresAt: number;
  }): void {
    this.publish({
      id: `pr-watch-coverage:${input.requestId}`,
      kind: 'approval',
      title: `Add ${input.repository} to the read-only GitHub connection?`,
      body: 'PR Watch could then read its pull requests, and chats on that connection could check it out. Decide in All pull requests or this chat’s Links & access; nothing changes until you do.',
      sessionId: input.sessionId,
      expiresAt: input.expiresAt,
    });
  }
  resolvePrWatchCoverageRequest(
    sessionId: string,
    requestId: string,
    resolution: 'allowed' | 'denied' | 'expired',
  ): void {
    this.assertAvailable();
    if (this.store.resolveSessionNotice(`pr-watch-coverage:${requestId}`, sessionId, resolution))
      this.changed();
  }
  resolveSeatBindingRequest(
    sessionId: string,
    requestId: string,
    resolution: 'allowed' | 'denied',
  ): void {
    this.assertAvailable();
    if (this.store.resolveSessionNotice(`seat-binding:${requestId}`, sessionId, resolution))
      this.changed();
  }
  /** An archived or deleted chat's unanswered questions leave Needs you. */
  clearUnanswered(sessionId?: string): void {
    this.assertAvailable();
    if (this.store.clearUnanswered(sessionId)) this.changed();
  }
  resolveSeatAccessRequest(
    sessionId: string,
    requestId: string,
    resolution: 'allowed' | 'denied' | 'expired',
  ): void {
    this.assertAvailable();
    if (this.store.resolveSessionNotice(`seat-access:${requestId}`, sessionId, resolution))
      this.changed();
  }
  turnComplete(
    sessionId: string,
    seq: number,
    snippet: string,
    title: string | undefined,
    unattended: boolean,
  ): void {
    this.assertAvailable();
    if (!snippet.trim()) return;
    const prefs = this.store.preferences();
    this.publish(
      {
        id: `turn:${sessionId}:${seq}`,
        kind: 'session',
        title: title || 'Session update',
        body: snippet,
        sessionId,
      },
      prefs.completion === 'all' || (prefs.completion === 'unattended' && unattended),
    );
  }
  turnFailed(
    sessionId: string,
    seq: number,
    explanation: string,
    title: string | undefined,
    unattended: boolean,
  ): void {
    this.assertAvailable();
    const prefs = this.store.preferences();
    this.publish(
      {
        id: `turn:${sessionId}:${seq}`,
        kind: 'session',
        title: title ? `${title}: request failed` : 'Chat request failed',
        body: explanation,
        sessionId,
      },
      prefs.completion === 'all' || (prefs.completion === 'unattended' && unattended),
    );
  }
  update(id: string, title: string, body: string, inboxFilename: string): void {
    this.publish({ id: `inbox:${id}`, kind: 'update', title, body, inboxFilename }, false);
  }
  test(): string {
    this.assertAvailable();
    const id = `test:${randomUUID()}`;
    this.publish({
      id,
      kind: 'test',
      title: 'Mitzo test notification',
      body: 'Your notification connection is working.',
    });
    return id;
  }
  /** Refresh current sources/permissions without computing an unused feed. */
  reconcile(): void {
    this.assertAvailable();
    if (this.inboxReconciler?.()) this.changed();
    if (this.store.reconcilePermissions(hasPending)) this.changed();
    // Dismissals that hide nothing any more (row left Needs you, old derived).
    if (this.store.pruneNeedsYouDismissals()) this.changed();
    this.retireStale();
  }
  /** A chat-state read failure never fails the feed: the rows stay listed
   * and the failure is reported. */
  private retireStale(): void {
    const chatProgress = this.deps.chatProgress;
    if (!chatProgress) return;
    this.retiredAt = Date.now();
    try {
      const { unavailable, ...retired } = this.store.retireStale(chatProgress);
      if (retired.chatGone + retired.superseded + retired.ttl) {
        log.info('Stale Needs you rows retired', {
          stage: 'needs_you_hygiene',
          code: 'needs_you_stale_retired',
          ...retired,
        });
        this.changed();
      }
      this.retireFailing = false;
      // A chat whose state cannot be read keeps its rows; report each new set once.
      const key = [...unavailable].sort().join(',');
      if (key && key !== this.unavailableChats)
        log.warn('Needs you chat state unavailable; its rows were kept', {
          stage: 'needs_you_hygiene',
          code: 'needs_you_chat_state_unavailable',
          sessionIds: unavailable.slice(0, 20),
          count: unavailable.length,
        });
      this.unavailableChats = key;
    } catch (error) {
      // Every read retries; report the first failure, not each read.
      if (this.retireFailing) return;
      this.retireFailing = true;
      log.warn('Stale Needs you rows not retired', {
        stage: 'needs_you_hygiene',
        code: 'needs_you_retire_failed',
        errorType: error instanceof Error ? error.name : 'non-Error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  feed(filter: Parameters<NotificationStore['feed']>[0], limit?: number, offset?: number) {
    this.reconcile();
    return {
      ...this.store.feed(filter, Date.now(), limit, offset),
      preferences: this.store.preferences(),
      delivery: { configured: this.deps.configured(), registeredDevices: this.deps.devices() },
    };
  }
  /** Per-kind push preference. Quiet hours apply to every push at delivery. */
  private enabled(item: MitzoNotification): boolean {
    const prefs = this.store.preferences();
    // A stopped chat is not a turn completion: it is often the only signal
    // that work halted, so the completion preference never silences it.
    if (isStoppedChatNotificationId(item.id)) return true;
    return item.kind === 'approval'
      ? prefs.approvals
      : item.kind === 'question'
        ? prefs.questions
        : item.kind === 'session'
          ? prefs.completion !== 'off'
          : item.kind === 'update'
            ? prefs.updates
            : true;
  }
  async flush(): Promise<void> {
    this.assertAvailable();
    if (this.flushing) return;
    this.flushing = true;
    try {
      if (this.store.reconcilePermissions(hasPending)) this.changed();
      // Without a read, the badge still drops a stale row within a minute.
      if (Date.now() - this.retiredAt >= STALE_SWEEP_MS) this.retireStale();
      if (
        this.badgeRetryAt !== undefined &&
        this.badgeRetryAt <= Date.now() &&
        this.deps.configured() &&
        this.deps.devices() > 0
      ) {
        this.badgeRetryAt = undefined;
        await this.syncBadge();
      }
      for (const queued of this.store.due()) {
        // An earlier APNs await can allow this batch entry to change underneath us.
        if (this.store.reconcilePermissions(hasPending)) this.changed();
        const item = this.store.get(queued.id);
        if (!item || item.resolvedAt !== null || item.archivedAt != null) continue;
        const age = Date.now() - item.createdAt;
        const stale =
          (item.kind === 'session' && age >= COMPLETION_PUSH_MAX_AGE_MS) ||
          (item.kind === 'test' && age >= TEST_PUSH_MAX_AGE_MS);
        if (stale || !this.enabled(item) || (item.readAt !== null && !item.permId)) {
          this.store.delivery(item.id, 'cancelled');
          continue;
        }
        // Each decision needs its own alert. Durable notification identity and
        // deliveredDevices deduplicate this request, never another one in its chat.
        const at = nextDeliveryAt(this.store.preferences(), Date.now());
        if (at === null || at > Date.now()) continue;
        const native = this.deps.configured() && this.deps.devices() > 0;
        const deliveredDevices = this.store.deliveredDevices(item.id);
        // Once any native device accepted this alert, only retry its remaining
        // native devices. A temporary registration loss must not alert another channel.
        if (!native && deliveredDevices.some((device) => !device.startsWith('legacy:'))) continue;
        const legacy = item.permId
          ? pushover.isConfigured()
            ? 'pushover'
            : ntfy.isConfigured()
              ? 'ntfy'
              : undefined
          : undefined;
        if (!native && !legacy) continue;
        const prefs = this.store.preferences();
        const category = item.permId
          ? permissionNotificationCategory(item.request, prefs.sensitivePreviews)
          : undefined;
        const quickApproval = category !== undefined && category !== 'SESSION_PERMISSION';
        const message: NotificationPush = {
          title:
            prefs.sensitivePreviews || item.kind === 'test'
              ? `Mitzo: ${item.title}`
              : item.kind === 'approval'
                ? 'Mitzo needs your approval'
                : item.kind === 'question'
                  ? 'Mitzo has a question'
                  : 'Mitzo update',
          body: quickApproval
            ? `${item.body}\n${item.request!.toolName}\n${item.request!.toolInput}\n${item.request!.sessionGrantDescription ?? (item.request!.approvalScope === 'conversation' ? 'Grant access to this conversation until revoked.' : item.request!.allowSessionGrant === false ? 'Allow once covers only this request.' : 'Allow for session keeps this approval until the session ends.')}`
            : prefs.sensitivePreviews || item.kind === 'test'
              ? item.body
              : 'Open Mitzo to review this notification.',
          badge: this.store.needsAttentionCount(),
          data: {
            notificationId: item.id,
            type: item.kind,
            sessionId: item.sessionId,
            ...(quickApproval
              ? {
                  approvalInput: item.request!.toolInput,
                  approvalToolName: item.request!.toolName,
                  ...(item.request!.sessionGrantDescription
                    ? { approvalSessionGrantDescription: item.request!.sessionGrantDescription }
                    : {}),
                }
              : {}),
          },
          category: item.permId
            ? category!
            : item.kind === 'session'
              ? 'SESSION_UPDATE'
              : 'NOTIFICATION_UPDATE',
          threadId: item.sessionId,
          deliveredDevices,
        };
        // Leave room for the APNs envelope; never truncate a request while
        // retaining buttons that imply its full details have been displayed.
        if (quickApproval && Buffer.byteLength(JSON.stringify(message), 'utf8') > 3000) {
          message.category = 'SESSION_PERMISSION';
          message.body = item.body;
          delete message.data.approvalSessionGrantDescription;
          delete message.data.approvalInput;
          delete message.data.approvalToolName;
        }
        let result: NotificationDeliveryResult;
        let transportError: { err: unknown } | undefined;
        try {
          result = native
            ? await this.deps.push(message)
            : await this.deliverLegacy(legacy!, item, message);
        } catch (err) {
          transportError = { err };
          result = { status: 'failed', acceptedDevices: [] };
        }
        const { status } = result;
        const diagnostic = {
          stage: 'notification_delivery',
          code: transportError
            ? 'notification_transport_failed'
            : `notification_delivery_${status}`,
          notificationId: item.id,
          kind: item.kind,
          sessionId: item.sessionId,
          permId: item.permId,
          channel: native ? 'apns' : legacy,
          acceptedDeviceCount: result.acceptedDevices.length,
        };
        if (status === 'failed')
          log.warn(
            transportError ? 'Notification transport failed' : 'Notification delivery failed',
            { ...diagnostic, ...transportError },
          );
        else if (status === 'accepted') log.info('Notification delivery completed', diagnostic);
        if (status === 'unavailable') continue;
        this.store.delivery(
          item.id,
          status,
          status === 'failed' && this.store.attempts(item.id) < 2 ? Date.now() + 60000 : undefined,
          result.acceptedDevices,
        );
      }
    } finally {
      this.flushing = false;
    }
  }
  private async deliverLegacy(
    channel: 'pushover' | 'ntfy',
    item: MitzoNotification,
    message: NotificationPush,
  ): Promise<NotificationDeliveryResult> {
    const device = `legacy:${channel}`;
    if (message.deliveredDevices?.includes(device))
      return { status: 'accepted', acceptedDevices: [] };
    const accepted =
      channel === 'pushover'
        ? await pushover.sendPermissionNotification(
            message.title,
            message.body,
            item.permId!,
            item.sessionId,
            { reviewOnly: true },
          )
        : await ntfy.sendPermissionNotification(
            message.title,
            message.body,
            item.permId!,
            item.sessionId,
            { reviewOnly: true },
          );
    return { status: accepted ? 'accepted' : 'failed', acceptedDevices: accepted ? [device] : [] };
  }
}
let current: NotificationCenter | undefined;
export function setNotificationCenter(center: NotificationCenter): void {
  current = center;
}
export function recordTurnNotification(
  sessionId: string,
  seq: number,
  snippet: string,
  title: string | undefined,
  unattended: boolean,
): void {
  try {
    current?.turnComplete(sessionId, seq, snippet, title, unattended);
  } catch (err) {
    log.warn('could not record notification', { error: String(err) });
  }
}
export function recordTurnFailureNotification(
  sessionId: string,
  seq: number,
  explanation: string,
  title: string | undefined,
  unattended: boolean,
): void {
  try {
    current?.turnFailed(sessionId, seq, explanation, title, unattended);
  } catch (err) {
    log.warn('could not record failure notification', { error: String(err) });
  }
}

/** Throws when notifications are unavailable, so the caller reports it. */
export function recordStoppedChatNotification(
  input: Parameters<NotificationCenter['stoppedChat']>[0],
): void {
  if (!current) throw Error('Notifications unavailable');
  current.stoppedChat(input);
}
export function resolveStoppedChatNotification(sessionId: string): void {
  current?.resolveStoppedChat(sessionId);
}

export function reviewerAutoStartNotificationId(proposalId: string): string {
  return `reviewer-auto-start:${proposalId}`;
}
/** Throws when notifications are unavailable, so the caller reports it. */
export function recordReviewerAutoStartNotification(
  input: Parameters<NotificationCenter['reviewerAutoStarted']>[0],
): void {
  if (!current) throw Error('Notifications unavailable');
  current.reviewerAutoStarted(input);
}
export function resolveReviewerAutoStartNotification(proposalId: string): void {
  if (!current) throw Error('Notifications unavailable');
  current.resolveReviewerAutoStart(proposalId);
}

export function recordSeatAccessNotification(
  sessionId: string,
  requestId: string,
  kind: 'url' | 'publication',
  seatName: string,
  expiresAt?: number,
) {
  try {
    current?.seatAccessRequest(sessionId, requestId, kind, seatName, expiresAt);
  } catch (error) {
    log.warn('could not record seat access notification', {
      stage: 'notification_record',
      code: 'seat_access_record_failed',
      sessionId,
      requestId,
      error: String(error),
    });
  }
}
export function resolveSeatAccessNotification(
  sessionId: string,
  requestId: string,
  resolution: 'allowed' | 'denied' | 'expired',
) {
  try {
    current?.resolveSeatAccessRequest(sessionId, requestId, resolution);
  } catch (error) {
    log.warn('could not resolve seat access notification; authority remains with its owner', {
      stage: 'notification_resolution',
      code: 'seat_access_resolution_failed',
      sessionId,
      requestId,
      error: String(error),
    });
  }
}
