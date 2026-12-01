/**
 * The in-place Needs you decision request (Today card). It is the same
 * interactive answer Inbox sends to the existing notification respond route:
 * `{sessionId, decision}`. That route accepts `requestId` only together with
 * a native notification `nativeAction` and `reviewed` input, which belong to
 * the native push-action path, so this request never sends them.
 *
 * Kept dependency-free: the server route test imports it to prove the real
 * route accepts exactly what the UI sends.
 */
export type NeedsYouRespondDecision = 'once' | 'deny';

export function needsYouRespondRequest(
  notificationId: string,
  sessionId: string,
  decision: NeedsYouRespondDecision,
): { path: string; body: { sessionId: string; decision: NeedsYouRespondDecision } } {
  return {
    path: `/api/notifications/${encodeURIComponent(notificationId)}/respond`,
    body: { sessionId, decision },
  };
}
