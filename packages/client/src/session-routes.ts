/**
 * REST routes the apps use for session lifecycle and state. This is the only
 * place the apps spell these paths; callers keep their own transport and
 * status handling. See docs/protocol/client-boundary.md.
 */
const session = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}`;

export const sessionRoutes = {
  list: (query: { limit?: number } = {}) =>
    query.limit === undefined ? '/api/sessions' : `/api/sessions?limit=${query.limit}`,
  /** `refresh` asks the server to re-read provider metadata. */
  meta: (sessionId: string, options: { refresh?: boolean } = {}) =>
    `${session(sessionId)}/meta${options.refresh ? '?refresh=1' : ''}`,
  /** `transcript` selects the replayable transcript view instead of saved messages. */
  messages: (sessionId: string, options: { transcript?: boolean } = {}) =>
    `${session(sessionId)}/messages${options.transcript ? '?transcript=1' : ''}`,
  rename: (sessionId: string) => `${session(sessionId)}/rename`,
  retire: (sessionId: string) => `${session(sessionId)}/retire`,
  reopen: (sessionId: string) => `${session(sessionId)}/reopen`,
} as const;
