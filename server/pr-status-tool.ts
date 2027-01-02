import { z } from 'zod';
import {
  describePrMonitor,
  prWatchNotWatchedRemedy,
  type PrMonitorProjection,
  type PrWatchCoverageRequest,
  type PrWatchLimit,
  type PrWatchNotWatchedReason,
} from '@mitzo/protocol';
import { createLogger } from './logger.js';
import type { PrWatchRepositoryCoverage } from './pr-monitor-controller.js';

const log = createLogger('pr-status-tool');

/** Read-only input for the shared PR status tool. Every field narrows; none
 * selects a GitHub endpoint, account or connection. */
export const prStatusSchema = z.strictObject({
  repository: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .optional(),
  pr: z.number().int().positive().optional(),
  /** Only PRs watched by this chat (defaults to every visible chat). */
  thisChatOnly: z.boolean().optional(),
});
export type PrStatusInput = z.infer<typeof prStatusSchema>;

export const PR_STATUS_DESCRIPTION =
  "Read PR Watch's cached GitHub state for watched pull requests: head, CI checks, Centaur verdict and final LGTM gate, review threads, mergeability, gate-readiness and freshness. Served from PR Watch's shared observation cache: it makes no GitHub call and needs no approval. Filter by repository (OWNER/REPO) and pr. Use this and PR Watch wakes instead of gh polling loops, sleep loops or Monitor. A pushed branch with an open PR is watched automatically; when a repository filter matches nothing, notWatched gives the reason (for example repository_not_in_connection_scope), its remedy and any pending operator approval card. This is status evidence only: merging still requires the exact-head merge gate.";

export const PR_STATUS_INSTRUCTIONS =
  '\nFor pull-request status (CI, Centaur verdict, final LGTM, threads, mergeability) call PrStatus: it reads the shared PR Watch cache and costs no GitHub quota. PR Watch wakes this chat on CI red/green, verdicts, new threads, conflicts and merge/close; end the turn and rely on those wakes. Never poll with gh, sleep loops, gh run watch, gh pr checks --watch or Monitor. If PrStatus reports stale or failed evidence, report that state rather than replacing it with repeated GitHub reads.\n';

type Row = { conversationId: string; title: string | null; projection: PrMonitorProjection };
type Source = {
  rows(): Row[];
  /** Why a repository has no watched PR for the calling chat's account. No
   * GitHub read: connection scope and retained approval state only. */
  coverage?(
    callerConversationId: string,
    repository: string,
  ): {
    coverage: PrWatchRepositoryCoverage['state'] | undefined;
    request: PrWatchCoverageRequest | undefined;
    /** The Watch cap that refuses a new Watch for the calling chat, if any. */
    limit?: PrWatchLimit | null;
  };
};

/** The reason a repository is not watched, its remedy and any approval card. */
export function describeNotWatched(
  repository: string,
  coverage: PrWatchRepositoryCoverage['state'] | undefined,
  request: PrWatchCoverageRequest | undefined,
  limit?: PrWatchLimit | null,
) {
  const reason: PrWatchNotWatchedReason =
    coverage === 'covered'
      ? limit
        ? 'subscription_limit'
        : 'no_watched_pull_request'
      : (coverage ?? (request ? 'repository_not_in_connection_scope' : 'coverage_unknown'));
  const card = reason === 'repository_not_in_connection_scope' ? request : undefined;
  return {
    repository,
    reason,
    remedy: prWatchNotWatchedRemedy(reason, card, limit ?? undefined),
    approval: card
      ? {
          state: card.state,
          requestedAt: card.requestedAt,
          expiresAt: card.expiresAt,
          decidedAt: card.decidedAt,
          connection: card.connectionLabel,
          ...(card.failure ? { failure: card.failure } : {}),
        }
      : null,
  };
}
let source: Source | undefined;
let served = 0;
/** Composition root wiring (app.ts). Absent on servers without PR Watch. */
export function setPrStatusSource(next: Source | undefined) {
  source = next;
}

/** Calls an agent would otherwise spend per lookup: gh pr view (PR + mergeable),
 * gh pr checks (check runs), commit status, reviews, issue comments and review
 * comments. Reported so the shared-cache saving is visible. */
export const PR_STATUS_GITHUB_CALLS_PER_LOOKUP = 6;

export function readPrStatus(input: PrStatusInput, callerConversationId: string, now = Date.now()) {
  if (!source) throw Error('PR Watch is not available on this server.');
  const rows = source.rows().filter((r) => {
    const g = r.projection.subscription.github;
    if (input.thisChatOnly && r.conversationId !== callerConversationId) return false;
    if (input.repository && `${g.owner}/${g.name}`.toLowerCase() !== input.repository.toLowerCase())
      return false;
    return input.pr === undefined || g.pr === input.pr;
  });
  served++;
  const pullRequests = rows.map(({ conversationId, title, projection }) => {
    const status = describePrMonitor(projection, now);
    const snap = projection.snapshot;
    return {
      reference: status.reference,
      url: status.url,
      title: status.title,
      ownerChat: { conversationId, title, isThisChat: conversationId === callerConversationId },
      head: status.headSha,
      state: snap?.state ?? null,
      ci: { state: status.ci.state, label: status.ci.label, checks: snap?.checks ?? null },
      centaurVerdict: snap?.verdict ?? null,
      // Issues the current Centaur report lists (follow-ups included); the merge
      // rule needs 0 ("LGTM — no issues found"). Null when unstated.
      centaurIssues: snap?.centaurIssues ?? null,
      centaurFinalLgtm: snap?.gate ?? null,
      reviewThreadsOnHead: snap?.threads ?? null,
      mergeable: snap?.mergeable ?? null,
      gateReady: status.gateReady,
      attention: status.attention,
      needsYou: status.needsYouReason,
      freshness: {
        state: status.freshness.state,
        label: status.freshness.label,
        detail: status.freshness.detail,
        lastSuccessfulRefreshAt: status.lastSuccessfulRefreshAt,
        nextRefreshAt: projection.subscription.nextRefreshAt,
      },
      watch: status.watch.label,
    };
  });
  log.info('PR status served from the PR Watch cache', {
    stage: 'read',
    code: 'pr_status_served',
    conversationId: callerConversationId,
    results: pullRequests.length,
    githubCalls: 0,
    githubCallsAvoided: PR_STATUS_GITHUB_CALLS_PER_LOOKUP * Math.max(1, pullRequests.length),
    servedTotal: served,
  });
  let notWatched: ReturnType<typeof describeNotWatched> | undefined;
  if (!pullRequests.length && input.repository && source.coverage) {
    try {
      const { coverage, request, limit } = source.coverage(callerConversationId, input.repository);
      notWatched = describeNotWatched(input.repository, coverage, request, limit);
    } catch (error) {
      // The reason is evidence, not the answer: report it as unknown.
      log.warn('PR Watch coverage reason unavailable', {
        stage: 'read',
        code: 'pr_status_coverage_unavailable',
        conversationId: callerConversationId,
        cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
      });
    }
  }
  return {
    source: 'pr_watch_cache',
    githubCalls: 0,
    watched: pullRequests.length > 0,
    pullRequests,
    ...(pullRequests.length
      ? {}
      : {
          notWatched: notWatched ?? null,
          note: notWatched
            ? `Not watched: ${notWatched.reason}. ${notWatched.remedy}`
            : input.pr !== undefined
              ? 'This PR is not watched. PR Watch starts automatically for a branch this chat pushes; the user can also Watch it from Links & access.'
              : 'No watched pull requests match.',
        }),
  };
}
