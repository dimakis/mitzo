import { z } from 'zod';

/** Watches that can run at once, per chat and per operator. A Watch that reads
 * nothing (superseded, stopped or finished) takes no place. */
export const PR_MONITOR_CONVERSATION_CAP = 20;
export const PR_MONITOR_OPERATOR_CAP = 100;
/** Which of the two limits leaves no room for another Watch in a chat. */
export type PrWatchLimit = 'operator' | 'chat';

/** Why a repository has no PR Watch: PrStatus and the approval card name it. */
export const PR_WATCH_NOT_WATCHED_REASONS = [
  /** Exactly one read-only GitHub connection could cover it, but its scope
   * omits the repository: one operator approval extends that scope. */
  'repository_not_in_connection_scope',
  /** No active read-only GitHub connection is assigned to the chat's account. */
  'connection_unavailable',
  /** Several read-only connections qualify; PR Watch cannot choose one. */
  'connection_ambiguous',
  /** Covered, but as many Watches run as can, so a new one is refused. */
  'subscription_limit',
  /** Covered, but no branch pushed from a chat has an open PR watched yet. */
  'no_watched_pull_request',
  /** The calling chat has no retained AI account, so coverage is not known. */
  'coverage_unknown',
] as const;
export type PrWatchNotWatchedReason = (typeof PR_WATCH_NOT_WATCHED_REASONS)[number];

export const PR_WATCH_COVERAGE_STATES = [
  'pending',
  'approved',
  'declined',
  'expired',
  'failed',
] as const;
export type PrWatchCoverageState = (typeof PR_WATCH_COVERAGE_STATES)[number];

/** One operator decision per repository: extend the single read-only GitHub
 * connection's scope so PR Watch can read it. The repository and connection
 * are fixed by the server when the request is raised; the card cannot choose
 * either. */
export const PrWatchCoverageRequestSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  /** `owner/name` as pushed; the row key is its lower-case form. */
  repository: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/),
  /** The chat whose push raised the request (owner of the resulting Watch). */
  conversationId: z.string().min(1).max(200),
  /** Pushed head that raised it; a later request after expiry needs a new head. */
  headSha: z.string().regex(/^[a-f0-9]{40}$/),
  connectionId: z.string().min(1).max(200),
  /** Revision observed when the card was raised (evidence only: any later
   * scope addition advances it, so approval does not require it unchanged). */
  connectionRevision: z.number().int().positive(),
  /** What the operator reviews. Approval refuses if either changed. */
  connectionLabel: z.string().max(200),
  connectionIdentity: z.string().max(200),
  state: z.enum(PR_WATCH_COVERAGE_STATES),
  /** Stable failure code when state is failed. */
  failure: z
    .string()
    .regex(/^[a-z_]{1,80}$/)
    .nullable(),
  requestedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  decidedAt: z.number().int().nonnegative().nullable(),
});
export type PrWatchCoverageRequest = z.infer<typeof PrWatchCoverageRequestSchema>;

/** Remedy text shared by PrStatus, logs and the approval card. */
export function prWatchNotWatchedRemedy(
  reason: PrWatchNotWatchedReason,
  request?: Pick<PrWatchCoverageRequest, 'state' | 'repository'> | null,
  limit: PrWatchLimit = 'operator',
): string {
  switch (reason) {
    case 'repository_not_in_connection_scope':
      if (request?.state === 'pending')
        return `An approval card asks the operator to watch ${request.repository} with the read-only GitHub connection (All pull requests, or this chat's Links & access). PR Watch starts within about a minute of approval.`;
      if (request?.state === 'declined')
        return `The operator declined watching ${request.repository}. They can add it to the read-only GitHub connection in Connections; PR Watch then starts on its own.`;
      if (request?.state === 'expired' || request?.state === 'failed')
        return `The approval to watch ${request.repository} ${request.state === 'expired' ? 'expired' : 'could not be applied'}. A new push raises a fresh card, or the operator can add it to the read-only GitHub connection in Connections.`;
      return 'Push a branch with an open PR from this chat: Mitzo then asks the operator once to add the repository to the read-only GitHub connection. The operator can also add it in Connections.';
    case 'connection_unavailable':
      return "No active read-only GitHub connection is assigned to this chat's account. Ask the operator to add or assign one in Connections.";
    case 'connection_ambiguous':
      return 'More than one read-only GitHub connection qualifies for this repository and account. Ask the operator to leave exactly one assigned in Connections.';
    case 'subscription_limit':
      return `${
        limit === 'chat'
          ? `This chat already runs ${PR_MONITOR_CONVERSATION_CAP} Watches, the most one chat can.`
          : `PR Watch already runs ${PR_MONITOR_OPERATOR_CAP} Watches, the most it can.`
      } Ask the operator to stop one that is no longer needed${limit === 'chat' ? " in this chat's Links & access" : ' (All pull requests)'}; a Watch also ends when its PR merges or closes. An open PR whose branch was pushed in the last 3 days is then watched within 30 minutes, or soon after the next push.`;
    case 'no_watched_pull_request':
      return 'The repository is covered. PR Watch starts automatically for an open PR on a branch a chat pushes; the operator can also Watch it from Links & access.';
    case 'coverage_unknown':
      return 'PR Watch cannot tell whether this repository is covered: this chat has no retained AI account binding. Check from a chat with an account, or ask the operator to check the read-only GitHub connection in Connections.';
  }
}

/** Every effect of approving a coverage card, for the card and its notice:
 * the read-only connection's repository scope is shared by PR Watch and by
 * repository acquisition, while publication keeps its own approval. */
export function prWatchCoverageEffects(repository: string, connectionLabel: string): string {
  return `Adds ${repository} to the read-only GitHub connection “${connectionLabel}”. PR Watch can then read its pull requests, CI and reviews, and chats on that connection's accounts can check the repository out. Publishing to it still needs its own approval.`;
}
