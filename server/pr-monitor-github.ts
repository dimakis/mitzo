import { z } from 'zod';
import { parsePrMonitorCentaur } from './pr-monitor-centaur.js';
import { prMonitorAuthors, type PrMonitorAuthorPolicy } from './pr-monitor-author-policy.js';
import type { PrMonitorReadPort, PrMonitorReadRequest } from './pr-monitor-observer.js';
import type { GitHubReadResponse } from './github-read-response.js';
import { createLogger } from './logger.js';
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
  // Computed lazily by GitHub: null until known. Absent in older fixtures.
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().max(40).optional(),
  created_at: z.iso.datetime().optional(),
  head: z.object({ sha }),
  base: z.object({
    sha,
    repo: z.object({ node_id: reference, name: reference, owner: z.object({ login: reference }) }),
  }),
});
const run = z.object({
  id: number,
  workflow_id: number,
  run_number: number,
  run_attempt: number,
  head_sha: sha,
  status: z
    .enum(['queued', 'waiting', 'pending', 'requested', 'in_progress', 'completed'])
    .optional(),
  conclusion: z.string().nullable().optional(),
});
const job = z.object({
  id: number,
  name: z.string().min(1).max(150),
  status: z.enum(['queued', 'waiting', 'pending', 'in_progress', 'completed']),
  conclusion: z.string().nullable(),
  head_sha: sha,
  run_id: number,
  run_attempt: number,
  completed_at: z.string().nullable(),
});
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
/** Completed runs whose conclusion needs no job-level evidence: no failure can
 * hide inside them, so their jobs are not read (one request saved per run). A
 * cancelled run is read: a job may have failed before the cancellation. */
const SETTLED_RUN: Record<string, 'passed' | 'skipped' | 'neutral'> = {
  success: 'passed',
  skipped: 'skipped',
  neutral: 'neutral',
};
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
          state: p.merged ? 'merged' : p.state,
          mergeable: p.mergeable ?? null,
          conflict: p.state === 'open' && p.mergeable === false && p.mergeable_state === 'dirty',
          ...(p.created_at ? { createdAt: Date.parse(p.created_at) } : {}),
        },
      };
    }
    if (!request.headSha) throw Error('incomplete');
    if (request.resource === 'ci') {
      const response = await get(
        `${root}/actions/runs?head_sha=${request.headSha}&per_page=100&page=${request.page}`,
      );
      if (response.status !== 200) return response;
      const runs = z
        .object({
          total_count: z.number().int().nonnegative(),
          workflow_runs: z.array(run).max(100),
        })
        .parse(response.data);
      const items = [];
      for (const r of runs.workflow_runs) {
        if (r.head_sha !== request.headSha) throw Error('incomplete');
        const settled = r.status === 'completed' ? SETTLED_RUN[r.conclusion ?? ''] : undefined;
        if (settled) {
          items.push({
            id: `run:${r.id}`,
            headSha: r.head_sha,
            workflowId: `workflow:${r.workflow_id}`,
            slot: `workflow:${r.workflow_id}`,
            runId: String(r.id),
            runNumber: r.run_number,
            attempt: r.run_attempt,
            status: settled,
            completedAt: null,
          });
          if (items.length > 100) throw Error('incomplete');
          continue;
        }
        const result = await get(
          `${root}/actions/runs/${r.id}/attempts/${r.run_attempt}/jobs?per_page=100&page=1`,
        );
        if (result.status !== 200) return result;
        const jobs = z
          .object({ total_count: z.number().int().nonnegative(), jobs: z.array(job).max(100) })
          .parse(result.data);
        if (jobs.total_count !== jobs.jobs.length) throw Error('incomplete');
        if (jobs.jobs.length === 0) {
          // A newer queued run must suppress old failures even before jobs exist.
          // Completed empty runs cannot provide exact failure job references.
          if (!r.status || r.status === 'completed') throw Error('incomplete');
          items.push({
            id: `run:${r.id}`,
            headSha: r.head_sha,
            workflowId: `workflow:${r.workflow_id}`,
            slot: `workflow:${r.workflow_id}`,
            runId: String(r.id),
            runNumber: r.run_number,
            attempt: r.run_attempt,
            status: 'pending',
            completedAt: null,
          });
        }
        for (const j of jobs.jobs) {
          if (
            j.head_sha !== request.headSha ||
            j.run_id !== r.id ||
            j.run_attempt !== r.run_attempt
          )
            throw Error('incomplete');
          const conclusion = j.conclusion;
          const status =
            j.status !== 'completed'
              ? 'pending'
              : conclusion === 'success'
                ? 'passed'
                : ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(
                      conclusion ?? '',
                    )
                  ? 'failed'
                  : conclusion === 'cancelled'
                    ? 'cancelled'
                    : conclusion === 'skipped'
                      ? 'skipped'
                      : conclusion === 'neutral'
                        ? 'neutral'
                        : null;
          if (!status) throw Error('incomplete');
          items.push({
            id: String(j.id),
            headSha: j.head_sha,
            workflowId: `workflow:${r.workflow_id}`,
            slot: `workflow:${r.workflow_id}/job:${j.name}`,
            runId: String(r.id),
            runNumber: r.run_number,
            attempt: r.run_attempt,
            status,
            completedAt: j.completed_at,
          });
          if (items.length > 100) throw Error('incomplete');
        }
      }
      return { ...response, data: { items, hasNext: runs.total_count > request.page * 100 } };
    }
    const response = await get(`${root}/pulls/${g.pr}/reviews?per_page=100&page=${request.page}`);
    if (response.status !== 200) return response;
    const reviews = z.array(review).max(100).parse(response.data),
      items = [];
    const authors = prMonitorAuthors(options.eligibleAuthors ?? [], request.subscription);
    // Inline comments attached to a Centaur review restate that report.
    const centaurReviews = new Set<number>();
    for (const r of reviews) {
      if (r.state === 'PENDING') continue;
      let findings: z.infer<typeof report>['findings'] = [];
      let state = r.state.toLowerCase();
      let verdict: string | undefined;
      if (
        r.commit_id === request.headSha &&
        authors.has(r.user.login.toLowerCase()) &&
        r.state !== 'DISMISSED'
      ) {
        try {
          const centaur = parsePrMonitorCentaur(r.body ?? '');
          if (centaur) {
            if (centaur.headSha !== r.commit_id) continue;
            centaurReviews.add(r.id);
            findings = centaur.findings;
            state = centaur.state;
            verdict = centaur.verdict;
          } else if (r.state === 'CHANGES_REQUESTED') {
            const parsed = report.parse(JSON.parse(r.body ?? ''));
            if (parsed.headSha !== r.commit_id) throw Error('mismatch');
            findings = parsed.findings;
          }
        } catch {
          throw Error('incomplete');
        }
      }
      if (!r.submitted_at) throw Error('incomplete');
      items.push({
        id: String(r.id),
        source: 'review',
        headSha: r.commit_id,
        author: r.user.login,
        revision: r.submitted_at,
        state,
        findings,
        ...(verdict ? { verdict } : {}),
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
        const revision = `${c.id}:${c.updated_at}`;
        if (unparsedReported.has(revision)) continue;
        if (unparsedReported.size >= 1000) unparsedReported.clear();
        unparsedReported.add(revision);
        log.warn('Centaur report on the current head could not be parsed', {
          stage: 'read',
          code: 'centaur_report_unparsed',
          cause: error instanceof Error ? error.message : 'unknown',
          subscriptionId: request.subscription.id,
          conversationId: request.subscription.conversationId,
          commentId: c.id,
        });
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
    // Count (never wake on) every reviewer's thread on this head for the merge
    // queue: the merge gate blocks on any unresolved thread, whoever opened it.
    let headThreads = 0;
    for (const t of threads) {
      if (t.in_reply_to_id !== undefined || t.original_commit_id !== request.headSha) continue;
      if (t.pull_request_review_id && centaurReviews.has(t.pull_request_review_id)) continue;
      headThreads++;
      if (!authors.has(t.user.login.toLowerCase())) continue;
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
    if (items.length > 100) throw Error('incomplete');
    return {
      ...response,
      data: {
        items,
        headThreads,
        hasNext: reviews.length === 100 || comments.length === 100 || threads.length === 100,
      },
    };
  };
}
