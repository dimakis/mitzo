/**
 * MitzoConnection — single multiplexed WebSocket for the v2 protocol.
 *
 * Replaces the per-session WsPool. One WebSocket connection handles all
 * sessions via sessionId-tagged messages. Manages hello/welcome handshake,
 * reconnect with per-session seq replay, and pending send queue.
 */

import { chatWsFrameExceedsLimit } from '@mitzo/protocol';
import type { WebSocketLike } from './ws-connection.js';
import { WS_READY_STATE } from './types.js';
import { AppliedDelivery } from './applied-delivery.js';

/** Application intent owns subscriptions; receiving a cursor cannot enroll a chat. */
export interface SessionInterestOwner {
  has(sessionId: string): boolean;
  sessions(): string[];
  generation(sessionId: string): string | undefined;
  /** Permit exact startup correlation before its session is assigned. */
  accepts(event: Record<string, unknown>): boolean;
}

export interface MitzoConnectionConfig {
  sessionInterest?: SessionInterestOwner;
  buildUrl(): string;
  createWebSocket(url: string): WebSocketLike;
  /** Authenticated HTTP preflight used to distinguish upgrade-time 401s from network failures. */
  checkAuth?: () => Promise<{ status: number }>;
  reconnectDelayMs?: number;
  /** URL for the sendBeacon suspend fallback (POST /api/sessions/suspend). */
  suspendUrl?: string;
}

/** `false` means the event was refused and its durable cursor must not be acknowledged. */
export type ConnectionListener = (msg: Record<string, unknown>) => boolean | void;

const MAX_PENDING_SENDS = 100;
const MAX_RETIRED_SESSION_MARKERS = 256;
const HEARTBEAT_INTERVAL_MS = 5_000;

export class MitzoConnection {
  private ws: WebSocketLike | null = null;
  private _connectionId: string | null = null;
  private _connected = false;
  private _isReconnect = false;
  private listener: ConnectionListener | null = null;
  private seqBySession = new Map<string, number>();
  private unwatchedSessions = new Set<string>();
  private replayingSessions = new Set<string>();
  private replaySeenSeq = new Map<string, number>();
  private pendingSnapshots = new Map<string, { cursor: number; afterSeq: number }>();
  /** Events applied while a transcript restore is unacknowledged. */
  private unacknowledgedSeq = new Map<string, Set<number>>();
  private appliedDelivery = new AppliedDelivery({
    getCursor: (sessionId) => this.getLastSeq(sessionId),
    setCursor: (sessionId, seq) => {
      if (!this.config.sessionInterest || this.config.sessionInterest.has(sessionId))
        this.seqBySession.set(sessionId, seq);
    },
    deliver: (event) => this.listener?.(event),
    ackEvent: (sessionId, seq) =>
      this.sendAppliedAck({ type: 'session_event_applied', sessionId, seq }),
    ackSnapshot: (sessionId, cursor, offerId) =>
      this.sendAppliedAck({ type: 'reconnect_snapshot_applied', sessionId, cursor, offerId }),
    resync: (sessionId) => {
      if (!this.config.sessionInterest || this.config.sessionInterest.has(sessionId))
        this.checkAndReconnect(true);
    },
  });
  private pendingSends: string[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private boundOnVisibility: (() => void) | null = null;
  private boundOnPageShow: ((e: PageTransitionEvent) => void) | null = null;
  private boundOnPageHide: (() => void) | null = null;
  private authCheckInFlight = false;
  private authBlocked = false;
  private authCheckGeneration = 0;
  private config: MitzoConnectionConfig &
    Required<Pick<MitzoConnectionConfig, 'reconnectDelayMs' | 'suspendUrl'>>;

  constructor(config: MitzoConnectionConfig) {
    this.config = {
      reconnectDelayMs: 500,
      suspendUrl: '',
      ...config,
    };
  }

  connect(): void {
    this.doConnect();
    this.startHeartbeat();
    this.addBrowserListeners();
  }

  disconnect(): void {
    this.authCheckGeneration++;
    this.authCheckInFlight = false;
    this.appliedDelivery.clearPending();
    this.stopHeartbeat();
    this.removeBrowserListeners();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this._connected = false;
  }

  blockAuthentication(): void {
    this.authBlocked = true;
  }

  invalidateAuthentication(): void {
    this.handleAuthLoss(false);
  }

  restoreAuthentication(): void {
    this.authBlocked = false;
    this.authCheckGeneration++;
    this.authCheckInFlight = false;
    this.checkAndReconnect(true);
  }

  send(msg: Record<string, unknown>): boolean {
    if (msg.type === 'switch_session' && this.config.sessionInterest) {
      msg = { ...msg, clientManagedWatches: true };
      if (
        typeof msg.sessionId === 'string' &&
        this.appliedDelivery.hasPendingSnapshot(msg.sessionId)
      )
        delete msg.historyCursor;
    }
    const payload = JSON.stringify(msg);
    // The server closes an oversize frame with 1009, which would drop the
    // command and every queued send behind a reconnect. Refuse it here; the
    // store reports a specific error before reaching this safety net.
    if (chatWsFrameExceedsLimit(payload)) return false;
    if (this._connected && this.ws?.readyState === WS_READY_STATE.OPEN) {
      this.ws.send(payload);
      return true;
    }
    if (
      this.ws?.readyState === WS_READY_STATE.CONNECTING ||
      this.authCheckInFlight ||
      this.reconnectTimer ||
      (this.ws?.readyState === WS_READY_STATE.OPEN && !this._connected)
    ) {
      if (this.pendingSends.length >= MAX_PENDING_SENDS) {
        this.pendingSends.shift();
      }
      this.pendingSends.push(payload);
      return true;
    }
    return false;
  }

  onMessage(listener: ConnectionListener): void {
    this.listener = listener;
  }

  isConnected(): boolean {
    return this._connected;
  }

  getConnectionId(): string | null {
    return this._connectionId;
  }

  trackSeq(sessionId: string, seq: number): void {
    this.unwatchedSessions.delete(sessionId);
    if (!this.config.sessionInterest || this.config.sessionInterest.has(sessionId))
      this.seqBySession.set(sessionId, seq);
  }

  commitTranscriptCursor(sessionId: string, cursor: number): void {
    if (this.config.sessionInterest && !this.config.sessionInterest.has(sessionId)) return;
    this.appliedDelivery.commitTranscript(sessionId, cursor);
  }

  getLastSeq(sessionId: string): number {
    return this.seqBySession.get(sessionId) ?? 0;
  }

  acknowledgeReconnectSnapshot(sessionId: string, cursor: number, offerId?: string): void {
    if (offerId) {
      if (this._connectionId)
        this.appliedDelivery.acknowledgeSnapshot(sessionId, cursor, offerId, this._connectionId);
      return;
    }
    const pending = this.pendingSnapshots.get(sessionId);
    if (!pending || pending.cursor !== cursor) return;
    this.seqBySession.set(sessionId, Math.max(cursor, pending.afterSeq));
    this.pendingSnapshots.delete(sessionId);
    this.unacknowledgedSeq.delete(sessionId);
    this.appliedDelivery.clearSession(sessionId);
  }

  clearSession(sessionId: string): void {
    if (
      this.config.sessionInterest &&
      this._connected &&
      this._connectionId &&
      this.ws?.readyState === WS_READY_STATE.OPEN &&
      !this.unwatchedSessions.has(sessionId)
    ) {
      this.unwatchedSessions.add(sessionId);
      if (this.unwatchedSessions.size > MAX_RETIRED_SESSION_MARKERS)
        this.unwatchedSessions.delete(this.unwatchedSessions.values().next().value!);
      try {
        // Lifecycle retirement must not enter the navigation-scoped send queue.
        this.ws.send(JSON.stringify({ type: 'unwatch', sessionId }));
      } catch {
        this.checkAndReconnect(true);
      }
    }
    this.seqBySession.delete(sessionId);
    this.replayingSessions.delete(sessionId);
    this.replaySeenSeq.delete(sessionId);
    this.pendingSnapshots.delete(sessionId);
    this.unacknowledgedSeq.delete(sessionId);
    this.appliedDelivery.clearSession(sessionId);
  }

  private sendAppliedAck(message: Record<string, unknown>): void {
    if (this._connected && this.ws?.readyState === WS_READY_STATE.OPEN) {
      try {
        this.ws.send(JSON.stringify(message));
      } catch {
        // Reconnect advertises the last locally applied cursor if this ack is lost.
      }
    }
  }

  /** Drain the pending-send queue (e.g. on session switch to avoid cross-session message leaks). */
  clearPendingSends(): void {
    this.rejectPendingSends('Chat changed before this message could be sent.');
  }

  getTrackedSessions(): string[] {
    return this.config.sessionInterest?.sessions() ?? Array.from(this.seqBySession.keys());
  }

  /**
   * Signal the server that this client is about to be backgrounded (iOS).
   * Tries WS first; falls back to sendBeacon only if the WS send fails or
   * the socket is already closed. This avoids double-sending (which would
   * refresh the grace timer twice and keep sessions suspended longer than
   * intended).
   */
  sendSuspend(): void {
    if (this.seqBySession.size === 0) return;

    const sessions = this.getTrackedSessions().map((sessionId) => ({
      sessionId,
      lastSeq: this.getLastSeq(sessionId),
      ...(this.config.sessionInterest
        ? { subscriptionId: this.config.sessionInterest.generation(sessionId) }
        : {}),
    }));

    // Try WS first (may already be dying)
    let wsSent = false;
    if (this.ws?.readyState === WS_READY_STATE.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'session_suspend', sessions }));
        wsSent = true;
      } catch {
        // Socket may be transitioning — fall through to sendBeacon
      }
    }

    // sendBeacon fallback — only when WS send was unavailable or failed.
    // Works even after visibilitychange:hidden when the socket is already gone.
    if (
      !wsSent &&
      this.config.suspendUrl &&
      this._connectionId &&
      typeof globalThis.navigator?.sendBeacon === 'function'
    ) {
      const beaconPayload = JSON.stringify({
        connectionId: this._connectionId,
        sessions,
      });
      globalThis.navigator.sendBeacon(
        this.config.suspendUrl,
        new Blob([beaconPayload], { type: 'application/json' }),
      );
    }
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  /**
   * Detach handlers from the old WS so its delayed onclose can't overwrite
   * `this.ws` / `this._connected` after a new WS has been created.
   */
  private defuseOldWs(): void {
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      // Explicitly close the socket to avoid orphaning a live connection
      // on the server side (e.g. desktop tab switch where the socket is
      // still healthy). No-op if the socket is already dead.
      try {
        this.ws.close();
      } catch {
        // Socket may already be in a broken state — ignore.
      }
      this.ws = null;
    }
  }

  private doConnect(): void {
    if (this.authBlocked) return;
    if (!this.config.checkAuth) {
      this.openSocket();
      return;
    }
    if (this.authCheckInFlight) return;
    if (
      this.ws?.readyState === WS_READY_STATE.OPEN ||
      this.ws?.readyState === WS_READY_STATE.CONNECTING
    )
      return;

    const generation = ++this.authCheckGeneration;
    this.authCheckInFlight = true;
    void this.config
      .checkAuth()
      .then((response) => {
        if (generation !== this.authCheckGeneration) return;
        if (response.status === 401) {
          this.handleAuthLoss();
          return;
        }
        this.openSocket();
      })
      .catch(() => {
        // A network failure is not proof of auth loss; let the socket surface it.
        if (generation === this.authCheckGeneration) this.openSocket();
      })
      .finally(() => {
        if (generation === this.authCheckGeneration) this.authCheckInFlight = false;
      });
  }

  private openSocket(): void {
    if (
      this.ws?.readyState === WS_READY_STATE.OPEN ||
      this.ws?.readyState === WS_READY_STATE.CONNECTING
    ) {
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const url = this.config.buildUrl();
    const ws = this.config.createWebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2 }));
    };

    ws.onmessage = (e: { data: string }) => {
      if (this.ws !== ws) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }

      if (msg.type === 'welcome') {
        this._connectionId = msg.connectionId as string;
        this.unwatchedSessions.clear();
        this._connected = true;
        this.appliedDelivery.clearPending();

        const reconnectedSessions = new Set<string>();
        if (this._isReconnect && this.seqBySession.size > 0) {
          const sessions = this.getTrackedSessions().map((sessionId) => ({
            sessionId,
            lastSeq: this.getLastSeq(sessionId),
            ...(this.config.sessionInterest
              ? { subscriptionId: this.config.sessionInterest.generation(sessionId) }
              : {}),
          }));
          for (const { sessionId } of sessions) {
            reconnectedSessions.add(sessionId);
            this.replayingSessions.add(sessionId);
            this.replaySeenSeq.delete(sessionId);
            this.pendingSnapshots.delete(sessionId);
            if (!this.unacknowledgedSeq.has(sessionId))
              this.unacknowledgedSeq.set(sessionId, new Set());
          }
          ws.send(JSON.stringify({ type: 'reconnect', supportsAppliedCursor: true, sessions }));
        }
        this._isReconnect = true;

        this.flushPendingSends(reconnectedSessions);
        this.listener?.({ type: '_open' });
        return;
      }

      if (
        msg.type === 'reconnect_snapshot_confirmed' &&
        typeof msg.sessionId === 'string' &&
        typeof msg.cursor === 'number' &&
        typeof msg.offerId === 'string' &&
        this._connectionId
      ) {
        this.appliedDelivery.confirmSnapshot(
          msg.sessionId,
          msg.cursor,
          msg.offerId,
          this._connectionId,
        );
        return;
      }

      if (
        typeof msg.sessionId === 'string' &&
        this.config.sessionInterest &&
        !this.config.sessionInterest.accepts(msg)
      ) {
        // An old offer for a reselected chat cannot retire its new lifetime.
        if (!this.config.sessionInterest.has(msg.sessionId)) this.clearSession(msg.sessionId);
        return;
      }

      if (
        msg.type === 'session_reconnect_snapshot' &&
        typeof msg.sessionId === 'string' &&
        typeof msg.offerId === 'string' &&
        typeof msg.cursor === 'number' &&
        this._connectionId
      ) {
        this.replayingSessions.delete(msg.sessionId);
        this.replaySeenSeq.delete(msg.sessionId);
        this.appliedDelivery.offerSnapshot(
          msg.sessionId,
          msg.cursor,
          msg.offerId,
          this._connectionId,
        );
        try {
          if (this.listener?.(msg) === false) this.checkAndReconnect(true);
        } catch {
          this.checkAndReconnect(true);
        }
        return;
      }
      // Older servers finish replay without an authoritative snapshot.
      const completedReplaySessions =
        msg.type === 'reconnected'
          ? [...this.replayingSessions]
          : msg.type === 'session_resumed' && typeof msg.sessionId === 'string'
            ? [msg.sessionId]
            : [];
      for (const sessionId of completedReplaySessions) {
        this.replayingSessions.delete(sessionId);
        this.replaySeenSeq.delete(sessionId);
        // Keep chained delivery fenced until its authoritative snapshot.
      }
      if (msg.type === 'session_reconnect_snapshot' && typeof msg.sessionId === 'string')
        this.appliedDelivery.releaseReplay(msg.sessionId);
      if (
        typeof msg.sessionId === 'string' &&
        this.replayingSessions.has(msg.sessionId) &&
        typeof msg.prevSessionSeq === 'number'
      )
        this.appliedDelivery.holdReplay(msg.sessionId);
      // A legacy server may sequence a live takeover. Only a takeover received
      // within this session's reconnect replay boundary is historical.
      if (msg.type === 'session_takeover' && typeof msg.sessionId === 'string')
        msg.replayed = typeof msg.seq === 'number' && this.replayingSessions.has(msg.sessionId);
      if (this.appliedDelivery.receive(msg)) return;

      const sequencedSessionId =
        typeof msg.seq === 'number' &&
        Number.isSafeInteger(msg.seq) &&
        typeof msg.sessionId === 'string'
          ? msg.sessionId
          : undefined;
      const applied = sequencedSessionId
        ? this.unacknowledgedSeq.get(sequencedSessionId)
        : undefined;
      const duplicate = applied?.has(msg.seq as number) ?? false;

      if (
        msg.type === 'session_reconnect_snapshot' &&
        typeof msg.sessionId === 'string' &&
        typeof msg.cursor === 'number' &&
        Number.isSafeInteger(msg.cursor) &&
        msg.cursor >= 0
      ) {
        this.replayingSessions.delete(msg.sessionId);
        const seen = this.replaySeenSeq.get(msg.sessionId) ?? 0;
        this.replaySeenSeq.delete(msg.sessionId);
        this.pendingSnapshots.set(msg.sessionId, {
          cursor: msg.cursor,
          afterSeq: seen > msg.cursor ? seen : 0,
        });
      }

      if (duplicate) return;
      try {
        if (this.listener?.(msg) === false) {
          this.checkAndReconnect(true);
          return;
        }
      } catch {
        this.checkAndReconnect(true);
        return;
      }

      // Legacy unchained envelopes retain their historical void-listener
      // compatibility, but an explicit reducer refusal must not move any
      // delivery or replay cursor.
      if (sequencedSessionId) {
        if (this.replayingSessions.has(sequencedSessionId)) {
          this.replaySeenSeq.set(
            sequencedSessionId,
            Math.max(this.replaySeenSeq.get(sequencedSessionId) ?? 0, msg.seq as number),
          );
        } else {
          const pending = this.pendingSnapshots.get(sequencedSessionId);
          if (pending) pending.afterSeq = Math.max(pending.afterSeq, msg.seq as number);
          else
            this.seqBySession.set(
              sequencedSessionId,
              Math.max(this.getLastSeq(sequencedSessionId), msg.seq as number),
            );
        }
      }
      if (applied && sequencedSessionId) applied.add(msg.seq as number);
    };

    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._connected = false;
      if (event?.code === 4401) {
        this.handleAuthLoss();
        return;
      }
      this.listener?.({ type: '_close' });
      this.reconnectTimer = setTimeout(() => this.doConnect(), this.config.reconnectDelayMs);
    };

    ws.onerror = () => {
      // Intentionally empty — error events always precede close, and
      // reconnect is handled in onclose. Nothing actionable here.
    };
  }

  private handleAuthLoss(notify = true): void {
    this.authBlocked = true;
    this.appliedDelivery.clearPending();
    this.authCheckGeneration++;
    this.authCheckInFlight = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.defuseOldWs();
    this._connected = false;
    this._connectionId = null;
    this.rejectPendingSends('Authentication expired. Sign in again to retry.');
    if (notify) this.listener?.({ type: '_auth_lost' });
  }

  private rejectPendingSends(error: string): void {
    const pending = this.pendingSends;
    this.pendingSends = [];
    for (const payload of pending) {
      try {
        const message = JSON.parse(payload) as Record<string, unknown>;
        if (message.type === 'send') {
          this.listener?.({
            type: '_send_failed',
            clientMsgId: message.clientMsgId,
            sessionId: message.sessionId,
            error,
          });
        }
      } catch {
        // Invalid local payloads are discarded with the authentication context.
      }
    }
  }

  private flushPendingSends(reconnectedSessions: ReadonlySet<string> = new Set()): void {
    if (this.pendingSends.length === 0 || !this.ws) return;
    const toFlush = this.pendingSends;
    this.pendingSends = [];
    for (let i = 0; i < toFlush.length; i++) {
      try {
        let payload = toFlush[i];
        if (this.config.sessionInterest) {
          const message = JSON.parse(payload) as Record<string, unknown>;
          if (
            message.type === 'switch_session' &&
            typeof message.sessionId === 'string' &&
            (reconnectedSessions.has(message.sessionId) ||
              this.appliedDelivery.hasPendingSnapshot(message.sessionId))
          ) {
            // The preceding reconnect owns its exact offer even before the
            // snapshot reaches this socket. A queued REST cursor cannot reset it.
            delete message.historyCursor;
            payload = JSON.stringify(message);
          }
        }
        this.ws.send(payload);
      } catch {
        this.pendingSends.unshift(...toFlush.slice(i));
        break;
      }
    }
  }

  // ─── iOS reconnect resilience ─────────────────────────────────────────────
  // iOS Safari silently kills WebSocket connections when the app is backgrounded
  // or the screen is locked. The onclose event may never fire. These listeners
  // detect when the app returns to the foreground and force a reconnect if the
  // socket is dead.

  private startHeartbeat(): void {
    if (typeof globalThis.setInterval === 'undefined') return;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState !== WS_READY_STATE.OPEN && !this.reconnectTimer) {
        this.defuseOldWs();
        this._connected = false;
        this.listener?.({ type: '_close' });
        this.doConnect();
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private addBrowserListeners(): void {
    if (typeof globalThis.document === 'undefined') return;

    this.boundOnVisibility = () => {
      if (document.visibilityState === 'visible') {
        this.checkAndReconnect();
        // Notify the store so it can re-hydrate messages if the page was
        // evicted from memory (iOS bfcache discard) and state was lost.
        this.listener?.({ type: '_foreground' });
      } else if (document.visibilityState === 'hidden') {
        // Proactive suspend: signal the server BEFORE iOS kills the WS
        this.sendSuspend();
      }
    };

    this.boundOnPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) this.checkAndReconnect();
    };

    this.boundOnPageHide = () => {
      this.sendSuspend();
    };

    document.addEventListener('visibilitychange', this.boundOnVisibility);
    globalThis.addEventListener('pageshow', this.boundOnPageShow);
    globalThis.addEventListener('pagehide', this.boundOnPageHide);
  }

  private removeBrowserListeners(): void {
    if (this.boundOnVisibility) {
      document.removeEventListener('visibilitychange', this.boundOnVisibility);
      this.boundOnVisibility = null;
    }
    if (this.boundOnPageShow) {
      globalThis.removeEventListener('pageshow', this.boundOnPageShow);
      this.boundOnPageShow = null;
    }
    if (this.boundOnPageHide) {
      globalThis.removeEventListener('pagehide', this.boundOnPageHide);
      this.boundOnPageHide = null;
    }
  }

  /**
   * Check connectivity and reconnect if needed.
   *
   * @param force — when true, always tear down and reconnect regardless of
   *   readyState. Required for iOS where the OS kills WebSocket connections
   *   during background without updating readyState. Capacitor lifecycle
   *   hooks pass force=true; browser visibility events use the default
   *   (false) which only reconnects when the socket is visibly dead.
   *
   *   Sends arriving during the reconnect window queue in pendingSends
   *   and flush after the welcome handshake completes.
   */
  checkAndReconnect(force = false): void {
    if (this.authBlocked) return;
    if (!force && this.ws?.readyState === WS_READY_STATE.OPEN) return;
    if (this.reconnectTimer) return;
    this.defuseOldWs();
    this._connected = false;
    this.listener?.({ type: '_close' });
    this.doConnect();
  }
}
