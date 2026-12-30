/**
 * REST routes the apps use for what a chat may reach: its reusable grants, its
 * PR Watch and its web-search consent. This is the only place the apps spell
 * these paths; callers keep their own transport and status handling. See
 * docs/protocol/client-boundary.md.
 */
const session = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}`;
const grants = (sessionId: string) => `${session(sessionId)}/access-grants`;

export const sessionAccessRoutes = {
  /** GET reads what the chat may reach now: its runtime, grants and readiness. */
  access: (sessionId: string) => `${session(sessionId)}/access`,
  /** GET lists the chat's reusable grants; POST creates one. */
  grants,
  /** DELETE revokes one grant. */
  grant: (sessionId: string, grantId: string) =>
    `${grants(sessionId)}/${encodeURIComponent(grantId)}`,
  /** GET reads the chat's watched pull requests; POST registers one. */
  prMonitor: (sessionId: string) => `${grants(sessionId)}/pr-monitor`,
  /** POST starts or resumes one Watch; with `revoke`, stops it. */
  prWatch: (sessionId: string, subscriptionId: string, options: { revoke?: boolean } = {}) =>
    `${grants(sessionId)}/pr-watch/${encodeURIComponent(subscriptionId)}` +
    (options.revoke ? '/revoke' : ''),
} as const;

/** Whether a Codex chat may search the web. */
export const webSearchConsentRoutes = {
  read: (sessionId: string) => `/api/chat/web-search-consent/${encodeURIComponent(sessionId)}`,
  /** POST; the chat is named in the body. */
  update: () => '/api/chat/web-search-consent',
} as const;
