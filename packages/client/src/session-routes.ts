/**
 * REST routes the apps use for session lifecycle and state. This is the only
 * place the apps spell these paths; callers keep their own transport and
 * status handling. See docs/protocol/client-boundary.md.
 */
const session = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}`;

export const sessionRoutes = {
  /** `offset` continues the list after the chats already loaded. */
  list: (query: { limit?: number; offset?: number } = {}) => {
    const parameters = [
      ...(query.limit === undefined ? [] : [`limit=${query.limit}`]),
      ...(query.offset === undefined ? [] : [`offset=${query.offset}`]),
    ];
    return parameters.length ? `/api/sessions?${parameters.join('&')}` : '/api/sessions';
  },
  /** `refresh` asks the server to re-read provider metadata. */
  meta: (sessionId: string, options: { refresh?: boolean } = {}) =>
    `${session(sessionId)}/meta${options.refresh ? '?refresh=1' : ''}`,
  /** `transcript` selects the replayable transcript view instead of saved messages. */
  messages: (sessionId: string, options: { transcript?: boolean } = {}) =>
    `${session(sessionId)}/messages${options.transcript ? '?transcript=1' : ''}`,
  rename: (sessionId: string) => `${session(sessionId)}/rename`,
  /** DELETE removes the chat; `archive` hides it and keeps its resources. */
  remove: (sessionId: string, options: { archive?: boolean } = {}) =>
    `${session(sessionId)}${options.archive ? '?archive=1' : ''}`,
  /** What deleting this chat would release, and whether it is prepared. */
  deletionPreview: (sessionId: string) => `${session(sessionId)}/deletion-preview`,
  /** Stop the chat for deletion, or keep it and end that removal. */
  removalStep: (sessionId: string, step: 'prepare-deletion' | 'keep-chat') =>
    `${session(sessionId)}/${step}`,
} as const;

const launch = '/api/session-launch';

/** Chats started from another chat: requests, decisions, links and defaults. */
export const sessionLaunchRoutes = {
  /** The operator's saved New chat configuration (GET and PUT). */
  defaults: () => `${launch}/defaults`,
  /** One chat's launch requests and its linked chats. */
  requests: (sessionId: string) => `${launch}/requests?sessionId=${encodeURIComponent(sessionId)}`,
  /** Propose and approve in one step, from the app's own create card. */
  start: () => `${launch}/requests/start`,
  decide: (proposalId: string, decision: 'approve' | 'cancel' | 'resume' | 'release') =>
    `${launch}/requests/${encodeURIComponent(proposalId)}/${decision}`,
  /** PUT links two chats; DELETE unlinks them. */
  link: (sessionId: string, targetSessionId: string) =>
    `${launch}/links/${encodeURIComponent(sessionId)}/${encodeURIComponent(targetSessionId)}`,
} as const;

/** What a chat can run on: accounts, models, locations and workspace defaults. */
export const chatRuntimeRoutes = {
  /**
   * `sessionId` scopes the answer to an existing chat. `refreshModels` re-reads
   * the model list of `modelAccount` and is ignored without one.
   */
  capabilities: (
    query: { sessionId?: string; modelAccount?: string; refreshModels?: boolean } = {},
  ) =>
    '/api/chat/runtime/capabilities?workspaceDefaults=1' +
    (query.sessionId ? `&sessionId=${encodeURIComponent(query.sessionId)}` : '') +
    (query.modelAccount
      ? `&modelAccount=${encodeURIComponent(query.modelAccount)}` +
        (query.refreshModels ? '&refreshModels=1' : '')
      : ''),
  /** Servers without the runtime route answer 404 there; the apps then read this. */
  localCodexCapabilities: () => '/api/chat/local-codex/capabilities',
} as const;
