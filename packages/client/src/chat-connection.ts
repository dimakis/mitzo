// Transport-agnostic chat connection interface (WS and SSE both implement this).

import type { ConnectionListener } from './connection.js';
import type { TransportResetReason } from '@mitzo/protocol';

export interface ChatConnection {
  /** Open the transport (start WS connection or SSE EventSource). */
  connect(): void;
  /** Close the transport and clean up listeners. */
  disconnect(): void;
  /** Start blocked without discarding persisted work while authentication is still unknown. */
  blockAuthentication(): void;
  /** Close the transport and discard work queued under an invalid authentication context. */
  invalidateAuthentication(): void;
  /** Resume a transport only after an explicit successful login. */
  restoreAuthentication(): void;
  /**
   * Send a protocol message to the server.
   * Returns true if sent or queued, false if the connection is down
   * and not recovering.
   */
  send(msg: Record<string, unknown>): boolean;
  /** Update foreground selection for transports that rehydrate it after recovery. */
  setRecoverySession?(sessionId: string | null): void;
  /** Register the message listener (only one — last write wins). */
  onMessage(listener: ConnectionListener): void;
  /** Whether the transport is connected and ready to send. */
  isConnected(): boolean;
  /** Server-assigned connection ID (null before welcome). */
  getConnectionId(): string | null;
  /** Track the latest received seq for a session (for reconnect replay). */
  trackSeq(sessionId: string, seq: number): void;
  /** Commit a freshly installed REST transcript and deliver any buffered successor. */
  commitTranscriptCursor(sessionId: string, cursor: number): void;
  /** Get the last received seq for a session (0 if untracked). */
  getLastSeq(sessionId: string): number;
  /** Commit a reconnect boundary after its state and transcript have been applied. */
  acknowledgeReconnectSnapshot(sessionId: string, cursor: number, offerId?: string): void;
  /** Stop tracking a session (e.g. after close). */
  clearSession(sessionId: string): void;
  /** Drain the pending-send queue. */
  clearPendingSends(): void;
  /** List all session IDs currently being tracked. */
  getTrackedSessions(): string[];
  /** Signal the server that this client is about to be backgrounded. */
  sendSuspend(): void;
  /**
   * Check connectivity and reconnect if needed. force=true tears down
   * unconditionally; `reason` names the caller's path in the reset report so
   * distinct triggers are distinguishable (default 'external').
   */
  checkAndReconnect(force?: boolean, reason?: TransportResetReason): void;
}
