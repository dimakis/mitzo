/**
 * Why a client replaced a chat stream it already had. The server detaches every
 * session the old stream watched when it closes, so each reset is reported
 * with one of these stable codes (never session identifiers or content).
 */
export const TRANSPORT_RESET_REASONS = [
  'liveness_probe_timeout',
  'event_ack_resync',
  'delivery_resync',
  'authentication_restored',
  'watch_retirement_failed',
  'applied_ack_failed',
  'snapshot_refused',
  'event_refused',
  'reconnect_post_failed',
  'connection_expired',
  'request_failed',
  'page_restored',
  'snapshot_read_failed',
  'history_recovery_failed',
  'app_resumed',
  'not_connected',
  'external',
] as const;

export type TransportResetReason = (typeof TRANSPORT_RESET_REASONS)[number];
