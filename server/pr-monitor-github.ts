import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parsePrMonitorCentaur } from './pr-monitor-centaur.js';
import { prMonitorAuthors, type PrMonitorAuthorPolicy } from './pr-monitor-author-policy.js';
import type { PrMonitorReadPort, PrMonitorReadRequest } from './pr-monitor-observer.js';
import type { GitHubReadResponse } from './github-read-response.js';
import { createLogger } from './logger.js';
import { incomplete } from './pr-monitor-incomplete.js';
const log = createLogger('pr-monitor');
const number = z.number().int().positive(),
  sha = z.string().regex(/^[a-f0-9]{40}$/),
  reference = z.string().min(1).max(200);
export const githubMonitorPullSchema = z.object({
  node_id: reference,
  number,
  title: z.string().max(1024),
  state: z.enum(['open', 'closed']),
  merged: z.boolean().nullable(),
  merge_commit_sha: z.string().nullable().optional(),
  // Computed lazily by GitHub: null until known. Absent in older fixtures.
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().max(40).optional(),
  created_at: z.iso.datetime().optional(),
  closed_at: z.iso.datetime().nullable().optional(),
  head: z.object({ sha }),
  base: z.object({
    sha,
    ref: z.string().min(1).max(255).optional(),
    repo: z.object({ node_id: reference, name: reference, owner: z.object({ login: reference }) }),
  }),
});
const checkRun = z.object({
  id: number,
  name: z.string().min(1).max(200),
  head_sha: sha,
  status: z.string().max(40),
  conclusion: z.string().max(40).nullable(),
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable(),
  html_url: z.string().max(500).nullable().optional(),
  app: z.object({ id: number }).nullable().optional(),
  check_suite: z.object({ id: number }).nullable().optional(),
});
const commitStatus = z.object({
  id: number,
  context: z.string().min(1).max(255),
  state: z.enum(['success', 'pending', 'failure', 'error']),
  updated_at: z.string(),
  creator: z.object({ login: reference }).nullable().optional(),
});
const landedCommit = z.object({ sha, commit: z.object({ message: z.string() }) });
const landingPull = z.object({
  merged_at: z.string().nullable(),
  head: z.object({ ref: z.string(), repo: z.object({ node_id: reference }).nullable() }),
  base: z.object({ ref: z.string() }),
});
/** The landing tool pushes each batch to a branch of the repository named so. */
const BATCH_BRANCH_PREFIX = 'land/';
/** Base-branch commits searched for a closed PR's batch landing. Its members are
 * closed just after their batch merges, so the commit is among the newest. */
const BATCH_COMMITS = 50;
/** Commits are dated by whoever made them, `closed_at` by GitHub. */
const BATCH_CLOCK_GRACE_MS = 5 * 60_000;
/** Base-branch commits whose message names this PR at exactly this head. */
function batchCandidates(commits: unknown, pr: number, headSha: string) {
  return z
    .array(landedCommit)
    .max(BATCH_COMMITS)
    .parse(commits)
    .filter(({ commit }) => {
      const lines = commit.message.split(/\r?\n/).map((line) => line.trim());
      return lines.includes(`Pull-request: #${pr}`) && lines.includes(`Approved-head: ${headSha}`);
    })
    .map((commit) => commit.sha);
}
/** The commit status the repository's Centaur merge gate publishes. */
export const CENTAUR_GATE_CONTEXT = 'Centaur final LGTM';
/** Status history read per head (newest first, 100 per page). */
const MAX_STATUS_PAGES = 3;
/** CI slot keys fit the observer's 200-character reference; a long check name
 * or status context is hashed rather than failing the whole observation. */
function slotKey(prefix: string, name: string) {
  const key = prefix + name;
  return key.length <= 200
    ? key
    : `${prefix}sha256:${createHash('sha256').update(name).digest('hex')}`;
}
/** Every non-completed status (queued, waiting, requested, pending, in_progress)
 * is pending; an unknown completed conclusion is refused, never guessed. */
function checkStatus(status: string, conclusion: string | null) {
  if (status !== 'completed') return 'pending' as const;
  switch (conclusion) {
    case 'success':
      return 'passed' as const;
    case 'failure':
    case 'timed_out':
    case 'action_required':
    case 'startup_failure':
      return 'failed' as const;
    case 'cancelled':
    case 'stale':
      return 'cancelled' as const;
    case 'skipped':
      return 'skipped' as const;
    case 'neutral':
      return 'neutral' as const;
    default:
      return null;
  }
}
const review = z.object({
  id: number,
  commit_id: sha,
  state: z.enum(['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED', 'COMMENTED', 'PENDING']),
  submitted_at: z.string().nullable(),
  user: z.object({ login: reference }),
  body: z.string().nullable(),
});
const comment = z.object({
  id: number,
  updated_at: z.iso.datetime(),
  user: z.object({ login: reference }),
  body: z.string(),
});
const reviewComment = z.object({
  id: number,
  in_reply_to_id: number.optional(),
  original_commit_id: sha,
  created_at: z.iso.datetime(),
  user: z.object({ login: reference }),
  pull_request_review_id: number.nullable().optional(),
});
/** Malformed Centaur reports already logged (comment id and revision), so a
 * report that stays on the head is reported once, not on every observation. */
const unparsedReported = new Set<string>();
const report = z.strictObject({
  version: z.literal(1),
  headSha: sha,
  findings: z
    .array(
      z.strictObject({
        id: reference,
        revision: reference,
        blocking: z.boolean(),
        resolved: z.boolean(),
      }),
    )
    .max(100),
});
export function createPrMonitorGitHubReader(options: {
  transport(
    endpoint: string,
    signal: AbortSignal,
    assertCurrent: () => void,
    request: PrMonitorReadRequest,
  ): Promise<GitHubReadResponse>;
  assertConnection(request: PrMonitorReadRequest): void;
  observeQuota(request: PrMonitorReadRequest, response: GitHubReadResponse): void;
  eligibleAuthors?: PrMonitorAuthorPolicy;
  /** Login of the dedicated App that publishes the Centaur gate status (the
   * repository's CENTAUR_STATUS_APP_LOGIN). Unset leaves the gate unverified. */
  centaurStatusLogin?: (subscription: PrMonitorReadRequest['subscription']) => string | undefined;
}): PrMonitorReadPort {
  return async (request) => {
    const check = () => {
      request.assertCurrent();
      options.assertConnection(request);
    };
    // The observer reserved one request for this read; every further GET is
    // reserved separately so the collection budget counts actual requests.
    let baseUsed = false;
    const get = async (endpoint: string) => {
      check();
      const release = baseUsed ? request.reserveAdditional() : undefined;
      baseUsed = true;
      try {
        const result = await options.transport(endpoint, request.signal, check, request);
        check();
        options.observeQuota(request, result);
        return result;
      } finally {
        release?.();
      }
    };
    if (request.verifyPrincipal) {
      const identity = await get('/user');
      if (identity.status !== 200) return identity;
      const principal = z.object({ id: number }).parse(identity.data);
      if (`github:${principal.id}` !== request.principalId) throw Error('connection_unavailable');
    }
    const g = request.subscription.github,
      root = `/repos/${g.owner}/${g.name}`;
    if (request.resource === 'pr') {
      const response = await get(`${root}/pulls/${g.pr}`);
      if (response.status !== 200) return response;
      const p = githubMonitorPullSchema.parse(response.data);
      let batchCommit: string | undefined;
      // A PR that landed inside a batch is closed, not merged, on GitHub. Two
      // facts prove the landing: a commit on the base names this PR and head, and
      // GitHub says that commit came from a merged batch PR. Text alone does not:
      // anyone's commit message can quote those lines.
      if (p.state === 'closed' && !p.merged && p.base.ref && p.closed_at) {
        const query = new URLSearchParams({
          sha: p.base.ref,
          until: new Date(Date.parse(p.closed_at) + BATCH_CLOCK_GRACE_MS).toISOString(),
          per_page: String(BATCH_COMMITS),
        });
        const commits = await get(`${root}/commits?${query}`);
        if (commits.status === 404)
          // The PR itself was just readable, so its base branch is gone.
          log.info('Batch landing not checked: the base branch of a closed PR is gone', {
            stage: 'read',
            code: 'pr_watch_batch_base_missing',
            subscriptionId: request.subscription.id,
            conversationId: request.subscription.conversationId,
            repository: `${g.owner}/${g.name}`,
            pr: g.pr,
          });
        else if (commits.status !== 200) return commits;
        else
          for (const candidate of batchCandidates(commits.data, p.number, p.head.sha)) {
            const pulls = await get(`${root}/commits/${candidate}/pulls`);
            if (pulls.status !== 200) return pulls;
            const landed = z
              .array(landingPull)
              .parse(pulls.data)
              .some(
                (pull) =>
                  pull.merged_at !== null &&
                  pull.head.ref.startsWith(BATCH_BRANCH_PREFIX) &&
                  pull.head.repo?.node_id === p.base.repo.node_id &&
                  pull.base.ref === p.base.ref,
              );
            if (!landed) continue;
            batchCommit = candidate;
            break;
          }
      }
      return {
        ...response,
        data: {
          repositoryId: p.base.repo.node_id,
          prNodeId: p.node_id,
          owner: p.base.repo.owner.login,
          name: p.base.repo.name,
          number: p.number,
          headSha: p.head.sha,
          baseSha: p.base.sha,
          title: p.title,
          state: p.merged || batchCommit ? 'merged' : p.state,
          mergeable: p.mergeable ?? null,
          conflict: p.state === 'open' && p.mergeable === false && p.mergeable_state === 'dirty',
          ...(p.created_at ? { createdAt: Date.parse(p.created_at) } : {}),
          // Only a merged PR's merge commit says what shipped; an open PR's is
          // GitHub's test merge, which moves with the base.
          ...(p.merged && p.merge_commit_sha && /^[a-f0-9]{40}$/.test(p.merge_commit_sha)
            ? { mergeCommit: p.merge_commit_sha }
            : batchCommit
              ? { mergeCommit: batchCommit, batched: true }
              : {}),
        },
      };
    }
    if (!request.headSha) throw incomplete('head_unknown', 'headSha');
    if (request.resource === 'ci') {
      // Check runs are what GitHub's PR checks show: one per job, any app, with
      // filter=latest dropping re-run attempts. A workflow that never started
      // (startup_failure, e.g. a pull_request_target gate) creates no check run,
      // so it neither blinds the Watch nor reads as a failed job. This replaced
      // the runs+jobs walk, whose completed zero-job runs made every
      // observation of dimakis/mitzo PRs incomplete.
      const response = await get(
        `${root}/commits/${request.headSha}/check-runs?filter=latest&per_page=100&page=${request.page}`,
      );
      if (response.status !== 200) return response;
      const page = z
        .object({
          total_count: z.number().int().nonnegative(),
          check_runs: z.array(checkRun).max(100),
        })
        .parse(response.data);
      const items: Record<string, unknown>[] = [];
      page.check_runs.forEach((c, index) => {
        if (c.head_sha !== request.headSha)
          throw incomplete('ci_check_head_mismatch', `check_runs[${index}].head_sha`);
        const status = checkStatus(c.status, c.conclusion);
        if (!status)
          throw incomplete('ci_check_conclusion_unknown', `check_runs[${index}].conclusion`);
        const suite = c.check_suite?.id ?? c.id;
        items.push({
          id: String(c.id),
          headSha: c.head_sha,
          // One slot per check suite and name: a re-run inside one workflow run
          // supersedes its earlier attempt, but a same-named job from another
          // workflow (another suite) stays visible, so its failure is never hidden.
          slot: slotKey(`check:${c.app?.id ?? 0}:${suite}:`, c.name),
          // Same app and name across suites: only a cancelled duplicate there
          // (re-triggered or concurrency-cancelled run) may be dropped.
          group: slotKey(`check:${c.app?.id ?? 0}:`, c.name),
          runId: String(suite),
          runNumber: 1,
          attempt: 1,
          rank: Date.parse(c.started_at ?? c.completed_at ?? '') || 0,
          ...(c.html_url && /^https:\/\/github\.com\/[^?#]+$/.test(c.html_url)
            ? { url: c.html_url }
            : {}),
          status,
          completedAt: c.completed_at,
        });
      });
      let gate: string | null | undefined;
      if (request.page === 1) {
        // Commit statuses arrive once per head. The list endpoint (newest first)
        // carries each status's creator, which the combined endpoint omits.
        const statuses: z.infer<typeof commitStatus>[] = [];
        for (let statusPage = 1; ; statusPage++) {
          if (statusPage > MAX_STATUS_PAGES) throw incomplete('status_pages_exceeded', 'statuses');
          const statusResponse = await get(
            `${root}/commits/${request.headSha}/statuses?per_page=100&page=${statusPage}`,
          );
          if (statusResponse.status !== 200) return statusResponse;
          const listed = z.array(commitStatus).max(100).parse(statusResponse.data);
          statuses.push(...listed);
          if (listed.length < 100) break;
        }
        // The Centaur gate counts only from the dedicated status App, as branch
        // protection and centaur-gate.yml require: anyone with statuses:write can
        // post the same context. Without a configured App login it is unverified.
        const appLogin = options.centaurStatusLogin?.(request.subscription)?.toLowerCase();
        const gateStatuses = statuses.filter((s) => s.context === CENTAUR_GATE_CONTEXT);
        gate = !gateStatuses.length
          ? null
          : !appLogin
            ? 'unverified'
            : (gateStatuses.find((s) => s.creator?.login?.toLowerCase() === appLogin)?.state ??
              null);
        const newest = new Set<string>();
        for (const s of statuses) {
          // Newest first: the first status per context is its current state.
          if (s.context === CENTAUR_GATE_CONTEXT || newest.has(s.context)) continue;
          newest.add(s.context);
          items.push({
            id: `status:${s.id}`,
            headSha: request.headSha,
            slot: slotKey('status:', s.context),
            runId: `status:${s.id}`,
            runNumber: 1,
            attempt: 1,
            status: s.state === 'success' ? 'passed' : s.state === 'pending' ? 'pending' : 'failed',
            completedAt: s.state === 'pending' ? null : s.updated_at,
          });
        }
      }
      return {
        ...response,
        data: {
          items,
          hasNext: page.total_count > request.page * 100,
          ...(gate !== undefined ? { gate } : {}),
        },
      };
    }
    const response = await get(`${root}/pulls/${g.pr}/reviews?per_page=100&page=${request.page}`);
    if (response.status !== 200) return response;
    const reviews = z.array(review).max(100).parse(response.data),
      items = [];
    const authors = prMonitorAuthors(options.eligibleAuthors ?? [], request.subscription);
    // Inline comments attached to a Centaur review restate that report.
    const centaurReviews = new Set<number>();
    for (const [reviewIndex, r] of reviews.entries()) {
      if (r.state === 'PENDING') continue;
      let findings: z.infer<typeof report>['findings'] = [];
      let state = r.state.toLowerCase();
      let verdict: string | undefined;
      let issues: number | null | undefined;
      if (
        r.commit_id === request.headSha &&
        authors.has(r.user.login.toLowerCase()) &&
        r.state !== 'DISMISSED'
      ) {
        let centaur: ReturnType<typeof parsePrMonitorCentaur>;
        try {
          centaur = parsePrMonitorCentaur(r.body ?? '');
        } catch (error) {
          // Same policy as issue-comment reports: a malformed Centaur review is
          // skipped visibly and never blinds CI, merge state or later reports.
          reportUnparsed(request, `review:${r.id}:${r.submitted_at}`, error, { reviewId: r.id });
          continue;
        }
        if (centaur) {
          if (centaur.headSha !== r.commit_id) continue;
          centaurReviews.add(r.id);
          findings = centaur.findings;
          state = centaur.state;
          verdict = centaur.verdict;
          issues = centaur.issues;
        } else if (r.state === 'CHANGES_REQUESTED') {
          // Free text never becomes a finding; only the bounded report does.
          let parsed: z.infer<typeof report>;
          try {
            parsed = report.parse(JSON.parse(r.body ?? ''));
          } catch {
            throw incomplete('review_report_unstructured', `reviews[${reviewIndex}].body`);
          }
          if (parsed.headSha !== r.commit_id)
            throw incomplete('review_report_head_mismatch', `reviews[${reviewIndex}].body`);
          findings = parsed.findings;
        }
      }
      if (!r.submitted_at)
        throw incomplete('review_submitted_at_missing', `reviews[${reviewIndex}].submitted_at`);
      items.push({
        id: String(r.id),
        source: 'review',
        headSha: r.commit_id,
        author: r.user.login,
        revision: r.submitted_at,
        state,
        findings,
        ...(verdict ? { verdict } : {}),
        ...(issues !== undefined && issues !== null ? { issues } : {}),
      });
    }
    const commentsResponse = await get(
      `${root}/issues/${g.pr}/comments?per_page=100&page=${request.page}`,
    );
    if (commentsResponse.status !== 200) return commentsResponse;
    const comments = z.array(comment).max(100).parse(commentsResponse.data);
    for (const c of comments) {
      if (!authors.has(c.user.login.toLowerCase())) continue;
      const marker = /^<!-- centaur:sha:([a-f0-9]{40}) -->/.exec(c.body)?.[1];
      if (marker !== request.headSha) continue;
      let parsed: ReturnType<typeof parsePrMonitorCentaur>;
      try {
        parsed = parsePrMonitorCentaur(c.body);
      } catch (error) {
        // One malformed report must not blind the whole Watch (CI, merge state
        // and later reports). It is skipped visibly; a later report replaces it.
        reportUnparsed(request, `comment:${c.id}:${c.updated_at}`, error, { commentId: c.id });
        continue;
      }
      if (!parsed) continue;
      items.push({
        id: String(c.id),
        source: 'comment',
        headSha: parsed.headSha,
        author: c.user.login,
        revision: c.updated_at,
        state: parsed.state,
        findings: parsed.findings,
        verdict: parsed.verdict,
        ...(parsed.issues !== null ? { issues: parsed.issues } : {}),
      });
    }
    // New review threads opened on this head (top-level inline comments) by an
    // eligible reviewer, like every other review finding: anyone else's thread
    // is untrusted text and never wakes the chat. Threads that belong to a
    // Centaur review repeat its report. REST exposes no thread resolution, so
    // each new thread wakes once, not until resolved.
    const threadsResponse = await get(
      `${root}/pulls/${g.pr}/comments?per_page=100&page=${request.page}`,
    );
    if (threadsResponse.status !== 200) return threadsResponse;
    const threads = z.array(reviewComment).max(100).parse(threadsResponse.data);
    // Count (never wake on) every top-level thread on this head, whoever opened
    // it and including a Centaur review's inline threads: the merge gate blocks
    // on any unresolved thread. Only eligible reviewers' threads wake the chat.
    let headThreads = 0;
    for (const t of threads) {
      if (t.in_reply_to_id !== undefined || t.original_commit_id !== request.headSha) continue;
      headThreads++;
      if (!authors.has(t.user.login.toLowerCase())) continue;
      if (t.pull_request_review_id && centaurReviews.has(t.pull_request_review_id)) continue;
      items.push({
        id: String(t.id),
        source: 'thread',
        headSha: t.original_commit_id,
        author: t.user.login,
        revision: t.created_at,
        state: 'commented',
        findings: [],
      });
    }
    if (items.length > 100) throw incomplete('review_items_overflow', 'items');
    return {
      ...response,
      data: {
        items,
        hasNext: reviews.length === 100 || comments.length === 100 || threads.length === 100,
        threads: headThreads,
      },
    };
  };
}

function reportUnparsed(
  request: PrMonitorReadRequest,
  revision: string,
  error: unknown,
  source: { commentId: number } | { reviewId: number },
) {
  if (unparsedReported.has(revision)) return;
  if (unparsedReported.size >= 1000) unparsedReported.clear();
  unparsedReported.add(revision);
  log.warn('Centaur report on the current head could not be parsed', {
    stage: 'read',
    code: 'centaur_report_unparsed',
    cause: error instanceof Error ? error.message : 'unknown',
    subscriptionId: request.subscription.id,
    conversationId: request.subscription.conversationId,
    ...source,
  });
}
