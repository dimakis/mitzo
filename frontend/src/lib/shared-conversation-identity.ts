/** Display only. Membership is supplied by the canonical discussion owner. */
export interface SharedConversationIdentity {
  collaborationId: string;
  agentCount: number;
  state: 'current' | 'loading' | 'stale';
}

export function sharedConversationLabel(agentCount: number) {
  return `Symposium · ${agentCount} ${agentCount === 1 ? 'agent' : 'agents'}`;
}

/** A refresh shorter than this is not surfaced unless the user asked for it. */
export const SLOW_REFRESH_MS = 1000;

/**
 * Header status for the shared identity. Routine refreshes (polls, post-send
 * renewals) are invisible; only the first load, a user-initiated refresh, or a
 * refresh that has been running for SLOW_REFRESH_MS reports `loading`.
 */
export function sharedIdentityState(input: {
  stale: boolean;
  hasView: boolean;
  refreshing: boolean;
  slow: boolean;
  userInitiated: boolean;
}): SharedConversationIdentity['state'] {
  if (input.stale) return 'stale';
  if (!input.hasView) return 'loading';
  return input.refreshing && (input.slow || input.userInitiated) ? 'loading' : 'current';
}
