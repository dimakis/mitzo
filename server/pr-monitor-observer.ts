import { z } from 'zod';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  PrMonitorDiagnostic,
  PrMonitorReadFinding,
  PrMonitorObservation,
  PrMonitorSnapshot,
  PrMonitorSubscription,
} from '@mitzo/protocol';
import {
  GITHUB_READ_BACKGROUND_BURST,
  type EventStore,
  type GitHubQuotaDelay,
} from './event-store.js';
import { createLogger } from './logger.js';
import { prMonitorAuthors, type PrMonitorAuthorPolicy } from './pr-monitor-author-policy.js';
import {
  incomplete,
  knownFailureCause,
  prMonitorIncompleteCause,
} from './pr-monitor-incomplete.js';
const log = createLogger('pr-monitor');

const ref = z.string().min(1).max(200);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const pullSchema = z.object({
  repositoryId: ref,
  prNodeId: ref,
  owner: ref,
  name: ref,
  number: z.number().int().positive(),
  headSha: sha,
  baseSha: sha,
  title: z.string().max(1024),
  state: z.enum(['open', 'closed', 'merged']),
  // GitHub computes mergeability lazily; it may change between the bracketing
  // reads without the head or base moving, so it is not part of PR identity.
  mergeable: z.boolean().nullable().optional(),
  conflict: z.boolean().optional(),
  // When the PR was opened (epoch ms); display only, not identity.
  createdAt: z.number().int().nonnegative().optional(),
  // A merged PR's merge commit: deploy tracking only, not identity.
  mergeCommit: sha.optional(),
  // It landed inside a batch, so GitHub itself shows it as closed.
  batched: z.boolean().optional(),
});
const ciSchema = z.object({
  id: ref,
  headSha: sha,
  slot: ref,
  workflowId: ref.optional(),
  runId: ref,
  runNumber: z.number().int().positive(),
  attempt: z.number().int().positive(),
  status: z.enum(['pending', 'passed', 'failed', 'cancelled', 'neutral', 'skipped']),
  completedAt: z.iso.datetime().nullable(),
  /** Check runs: start time, so duplicates of one check name collapse to the
   * newest live run (see collapseChecks). Absent for workflow-shaped items. */
  rank: z.number().int().nonnegative().optional(),
  /** Check runs: app and name across suites. Only a cancelled run there is a
   * droppable duplicate; a failure in another suite always stays visible. */
  group: ref.optional(),
  /** Exact GitHub page for this check, when GitHub supplied one. */
  url: z
    .string()
    .regex(/^https:\/\/github\.com\/[^?#\s]+$/)
    .max(500)
    .optional(),
});
/** Latest check per slot (one check suite and name): a live or finished run
 * beats a cancelled attempt, then the newest start wins. */
function collapseChecks(items: z.infer<typeof ciSchema>[]) {
  const ranked = new Map<string, z.infer<typeof ciSchema>>();
  const rest: z.infer<typeof ciSchema>[] = [];
  for (const item of items) {
    if (item.rank === undefined) {
      rest.push(item);
      continue;
    }
    const prior = ranked.get(item.slot);
    const key = (c: z.infer<typeof ciSchema>) =>
      [c.status === 'cancelled' ? 0 : 1, c.rank ?? 0, Number(c.id) || 0] as const;
    if (!prior) ranked.set(item.slot, item);
    else {
      const [a, b] = [key(item), key(prior)];
      if (a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2]))))
        ranked.set(item.slot, item);
    }
  }
  // Across suites, a cancelled same-named run is a duplicate of a live or
  // finished one (re-triggered or concurrency-cancelled). Anything else,
  // including a failure next to a later pass from another workflow, stays.
  const settled = new Set(
    [...ranked.values()].filter((c) => c.status !== 'cancelled').map((c) => c.group),
  );
  const kept = [...ranked.values()].filter(
    (c) => c.status !== 'cancelled' || c.group === undefined || !settled.has(c.group),
  );
  return [...rest, ...kept];
}
const reviewSchema = z.object({
  source: z.enum(['review', 'comment', 'thread']).default('review'),
  id: ref,
  headSha: sha,
  author: ref,
  revision: z.iso.datetime(),
  state: z.enum(['changes_requested', 'approved', 'dismissed', 'commented']),
  verdict: z.enum(['merge', 'fix', 'human_decision']).optional(),
  /** Issues the Centaur report lists, follow-ups included (absent when unstated). */
  issues: z.number().int().nonnegative().optional(),
  findings: z
    .array(z.object({ id: ref, revision: ref, blocking: z.boolean(), resolved: z.boolean() }))
    .max(100),
});
// A CI page holds up to 100 check runs plus up to 100 commit statuses.
const pageSchema = z.object({
  items: z.array(z.unknown()).max(200),
  hasNext: z.boolean(),
  /** "Centaur final LGTM" commit status; null when not reported (first CI page). */
  gate: z.enum(['success', 'pending', 'failure', 'error', 'unverified']).nullable().optional(),
  /** Top-level review threads on the head (reviews pages). */
  threads: z.number().int().nonnegative().optional(),
});
export type PrMonitorReadRequest = {
  method: 'GET';
  resource: 'pr' | 'ci' | 'reviews';
  subscription: PrMonitorSubscription;
  principalId: string;
  page: number;
  headSha?: string;
  /** Re-attest the authenticated principal. Set for the opening and closing PR
   * reads, which bracket every CI and review read in the same collection. */
  verifyPrincipal: boolean;
  /** A recorded wake is held back until this read confirms the PR's head. */
  wakeWaiting: boolean;
  maxItems: 100;
  maxBytes: 1048576;
  signal: AbortSignal;
  assertCurrent(): void;
  reserveAdditional(): (() => void) | void;
};
/** The authenticated GitHub owner supplies normalized, head-associated evidence.
 * Reviews need structured finding revision/resolution evidence; free text alone
 * cannot satisfy this port. Missing adapter support stays unavailable. */
export type PrMonitorReadPort = (request: PrMonitorReadRequest) => Promise<{
  status: number;
  data: unknown;
  retryAfterMs?: number;
  /** Bounded, non-sensitive response headers (lower-case names). */
  headers?: Readonly<Record<string, string>>;
}>;
/** Back off for GitHub rate limits, including primary-limit 403 responses that
 * carry no Retry-After but report exhausted quota and its reset time. */
export function prMonitorRateLimitDelay(
  response: Awaited<ReturnType<PrMonitorReadPort>>,
  now: number,
): number | null {
  const remaining = response.headers?.['x-ratelimit-remaining'];
  const primaryExhausted = response.status === 403 && remaining === '0';
  if (
    response.status !== 429 &&
    !(response.status === 403 && response.retryAfterMs !== undefined) &&
    !primaryExhausted
  )
    return null;
  const reset = Number(response.headers?.['x-ratelimit-reset']);
  const untilReset =
    remaining === '0' && Number.isSafeInteger(reset) && reset > 0 ? reset * 1000 - now : 0;
  return Math.max(60000, Math.min(Math.max(response.retryAfterMs ?? 0, untilReset), 86400000));
}
type Capture = (() => void) & { authority: { scope: { githubPrincipalId: string } } };
type Options = {
  store: EventStore['prMonitor'];
  capture(conversationId: string, id: string): Capture;
  read: PrMonitorReadPort;
  reserve(request: PrMonitorReadRequest): (() => void) | void;
  eligibleAuthors: PrMonitorAuthorPolicy;
  now?: () => number;
  /** Called after an observation is published (seat merge-queue feed). It
   * reads the stored view only; a failure is logged and never fails the Watch. */
  published?(view: PrMonitorObservation): void;
  /** Chats with a live session; absent, every owner is treated as live. */
  liveOwners?(): ReadonlySet<string>;
};
/** One scheduler pass keeps refreshing due PRs for this long (a refresh takes
 * about four seconds), then returns so the next pass starts with renewals. */
export const PR_MONITOR_PASS_MS = 20_000;
/** Shortest pause of routine refreshes after Mitzo's background share ran out,
 * so that several reads, not one, are available when they resume. */
const SHARE_PAUSE_MS = 15_000;
/** Longest pause before the quota owner is asked again. Asking costs nothing. */
const QUOTA_PAUSE_MS = 60_000;
/** Observation cadence for an open PR. Something is about to change while CI
 * runs or GitHub is still computing mergeability (1 min); a head with settled
 * CI and no review verdict yet waits for Centaur (2 min); a fully settled head
 * only waits for a human, a push or a merge (10 min). The store lengthens the
 * first two while nothing changes. A push detected in the
 * owning chat's checkout brings the next observation forward immediately. */
export const PR_MONITOR_REFRESH_ACTIVE_MS = 60_000;
export const PR_MONITOR_REFRESH_AWAITING_REVIEW_MS = 120_000;
export const PR_MONITOR_REFRESH_SETTLED_MS = 600_000;
export function prMonitorRefreshAfter(input: {
  ci: PrMonitorSnapshot['ci'];
  verdict: PrMonitorSnapshot['verdict'];
  mergeable: boolean | null;
}): number {
  if (input.ci === 'pending' || input.mergeable === null) return PR_MONITOR_REFRESH_ACTIVE_MS;
  if (!input.verdict) return PR_MONITOR_REFRESH_AWAITING_REVIEW_MS;
  return PR_MONITOR_REFRESH_SETTLED_MS;
}
/** Actual GitHub requests per collection. One head costs 8 + N requests for N
 * workflow runs that are running or did not succeed (opening/closing PR reads
 * with principal attestation, one runs page, N job pages, one reviews, one
 * issue-comments and one review-comments page). Runs that completed with
 * success, skipped, neutral or cancelled need no job page. This admits typical
 * multi-workflow heads; principal quota admission still bounds the hourly rate. */
// A whole collection must fit the quota's per-epoch background burst.
export const PR_MONITOR_MAX_REQUESTS = GITHUB_READ_BACKGROUND_BURST;
class ObservationFailure extends Error {
  constructor(
    readonly code: PrMonitorDiagnostic['code'],
    readonly delay: number | null,
    readonly detail: { cause?: string; field?: string } = {},
  ) {
    super(code);
  }
}
const incompleteFailure = (cause: string, field: string) =>
  new ObservationFailure('incomplete', 60000, prMonitorIncompleteCause(incomplete(cause, field)));
const lostCustody = (error: unknown) =>
  error instanceof Error &&
  ['observation_claim_lost', 'revision_conflict', 'subscription_unavailable'].includes(
    error.message,
  );
const storageCode = (error: unknown) => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^SQLITE_[A-Z_]+$/.test(code) ? code : undefined;
};
/** Deterministic observation only. No provider, command, publication or delivery
 * port exists here. The existing scheduler calls reconcile; there is no timer. */
export class PrMonitorObserver {
  private closed = false;
  private readonly controllers = new Set<{ conversationId: string; controller: AbortController }>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly now: () => number;
  /** Until when the quota owner refuses this connection's reads: routine ones,
   * and those a waiting wake needs (not subject to the background share). */
  private readonly quotaPauses = new Map<string, { routine: number; waking: number }>();
  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
  }
  observe(operatorId: string, conversationId: string, id: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const view = this.options.store.read(operatorId, conversationId, id);
    const key = JSON.stringify([
      operatorId,
      conversationId,
      id,
      view.subscription.revision,
      view.subscription.github.connectionId,
      view.subscription.github.identityRevision,
    ]);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const operation = this.collect(view.subscription).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, operation);
    return operation;
  }
  async reconcileDue(): Promise<void> {
    const until = this.now() + PR_MONITOR_PASS_MS;
    const attempted = new Set<string>();
    // The order is re-read for every PR, so a wake that starts waiting during
    // this pass is served next, not after everything that was already due.
    while (!this.closed && this.now() < until) {
      const now = this.now();
      const next = this.options.store.due(now, this.options.liveOwners?.()).find((s) => {
        const pause = this.quotaPauses.get(s.github.connectionId);
        return !attempted.has(s.id) && now >= (pause?.[s.wakeWaiting ? 'waking' : 'routine'] ?? 0);
      });
      if (!next) return;
      attempted.add(next.id);
      await this.observe(next.operatorId, next.conversationId, next.id);
    }
  }
  /** Stop asking for what the quota owner just refused, for every PR of the
   * connection: one refusal speaks for all of them. Returns when to ask again. */
  private pauseForQuota(connectionId: string, error: unknown) {
    const { limit, retryAt } = error as Partial<GitHubQuotaDelay>;
    const now = this.now();
    const share = limit === 'background_share';
    const at = Math.min(
      now + QUOTA_PAUSE_MS,
      Math.max(retryAt ?? now + QUOTA_PAUSE_MS, now + (share ? SHARE_PAUSE_MS : 0)),
    );
    const prior = this.quotaPauses.get(connectionId) ?? { routine: 0, waking: 0 };
    this.quotaPauses.set(connectionId, { routine: at, waking: share ? prior.waking : at });
    return at;
  }
  cancelConversation(conversationId: string) {
    for (const entry of this.controllers)
      if (entry.conversationId === conversationId) entry.controller.abort();
  }
  async close() {
    this.closed = true;
    for (const entry of this.controllers) entry.controller.abort();
    await Promise.allSettled(this.inFlight.values());
  }
  /** The observation is already durable; a consumer failure is reported, never rethrown. */
  private notifyPublished(view: PrMonitorObservation) {
    if (!this.options.published) return;
    try {
      this.options.published(view);
    } catch (error) {
      log.error('Published PR observation could not be forwarded', {
        stage: 'published',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'consumer_failed',
        subscriptionId: view.subscription.id,
        conversationId: view.subscription.conversationId,
      });
    }
  }
  private async collect(s: PrMonitorSubscription) {
    const initial = this.options.store.read(s.operatorId, s.conversationId, s.id);
    const wakeWaiting =
      typeof this.options.store.sharedObservation(
        s.operatorId,
        s.github.repositoryId,
        s.github.prNodeId,
      )?.wakeWaitingAt === 'number';
    let claim;
    try {
      claim = this.options.store.leases.acquire(s, this.now());
    } catch (error) {
      log.error('PR observation custody could not be acquired', {
        stage: 'claim',
        code: storageCode(error) ?? 'observation_storage_failed',
        subscriptionId: s.id,
        conversationId: s.conversationId,
      });
      throw error;
    }
    // Another collector owns this revision. This is coalescing, not failure;
    // no authenticated read, quota charge or outbox mutation belongs to us.
    if (!claim) return;
    const entry = { conversationId: s.conversationId, controller: new AbortController() };
    this.controllers.add(entry);
    const signal = AbortSignal.any([AbortSignal.timeout(20000), entry.controller.signal]);
    let requests = 0;
    let operationError: unknown;
    let cleanupError: unknown;
    let stage: 'read' | 'publish' = 'read';
    try {
      const authority = this.options.capture(s.conversationId, s.id);
      const assertCurrent = () => {
        this.options.store.leases.assert(claim, this.now());
        signal.throwIfAborted();
        authority();
      };
      const read = async (
        resource: PrMonitorReadRequest['resource'],
        page = 1,
        headSha?: string,
      ) => {
        assertCurrent();
        if (++requests > PR_MONITOR_MAX_REQUESTS)
          throw incompleteFailure('request_budget_exceeded', 'requests');
        const request: PrMonitorReadRequest = {
          method: 'GET',
          resource,
          subscription: s,
          principalId: authority.authority.scope.githubPrincipalId,
          page,
          headSha,
          verifyPrincipal: resource === 'pr',
          wakeWaiting,
          maxItems: 100,
          maxBytes: 1048576,
          signal,
          assertCurrent,
          reserveAdditional: () => {
            assertCurrent();
            if (++requests > PR_MONITOR_MAX_REQUESTS)
              throw incompleteFailure('request_budget_exceeded', 'requests');
            return this.options.reserve(request);
          },
        };
        const release = this.options.reserve(request);
        assertCurrent();
        let response: Awaited<ReturnType<PrMonitorReadPort>>;
        let rejectAborted: () => void = () => undefined;
        try {
          const aborted = new Promise<never>((_resolve, reject) => {
            rejectAborted = () => reject(Error('read_failed'));
            signal.addEventListener('abort', rejectAborted, { once: true });
          });
          response = await Promise.race([this.options.read(request), aborted]);
        } finally {
          signal.removeEventListener('abort', rejectAborted);
          release?.();
        }
        assertCurrent();
        const rateLimited = prMonitorRateLimitDelay(response, this.now());
        if (rateLimited !== null) throw new ObservationFailure('rate_limited', rateLimited);
        if ([401, 403, 404].includes(response.status))
          throw new ObservationFailure('connection_unavailable', null);
        if (response.status !== 200) throw new ObservationFailure('read_failed', 60000);
        if (Buffer.byteLength(JSON.stringify(response.data)) > request.maxBytes)
          throw incompleteFailure('response_too_large', resource);
        return response.data;
      };
      const opening = pullSchema.parse(await read('pr'));
      if (
        opening.repositoryId !== s.github.repositoryId ||
        opening.prNodeId !== s.github.prNodeId ||
        opening.number !== s.github.pr ||
        opening.owner.toLowerCase() !== s.github.owner.toLowerCase() ||
        opening.name.toLowerCase() !== s.github.name.toLowerCase()
      )
        throw new ObservationFailure('connection_unavailable', null);
      // Gate and thread evidence stay undefined when a server/reader does not
      // supply them, so the UI says "not read" instead of inventing "none".
      let gate: z.infer<typeof pageSchema>['gate'];
      let threads: number | undefined;
      const pages = async (resource: 'ci' | 'reviews') => {
        const items: unknown[] = [];
        for (let page = 1; ; page++) {
          if (requests >= PR_MONITOR_MAX_REQUESTS - 2)
            throw incompleteFailure('request_budget_exceeded', `${resource}.page`);
          const parsed = pageSchema.parse(await read(resource, page, opening.headSha));
          items.push(...parsed.items);
          if (parsed.gate !== undefined) gate = parsed.gate;
          if (parsed.threads !== undefined) threads = (threads ?? 0) + parsed.threads;
          if (!parsed.hasNext) return items;
        }
      };
      const ci =
        opening.state === 'open'
          ? collapseChecks((await pages('ci')).map((c) => ciSchema.parse(c)))
          : [];
      const reviews =
        opening.state === 'open' ? (await pages('reviews')).map((r) => reviewSchema.parse(r)) : [];
      const closing = pullSchema.parse(await read('pr'));
      const identity = ({
        title: _t,
        mergeable: _m,
        conflict: _c,
        createdAt: _o,
        mergeCommit: _mc,
        ...rest
      }: typeof opening) => rest;
      const openingIdentity = identity(opening);
      const closingIdentity = identity(closing);
      if (!isDeepStrictEqual(openingIdentity, closingIdentity))
        throw new ObservationFailure('head_changed', 60000);
      const latest = new Map<string, z.infer<typeof ciSchema>>();
      const workflowRuns = new Map<string, z.infer<typeof ciSchema>>();
      for (const candidate of ci) {
        if (!candidate.workflowId) continue;
        const previous = workflowRuns.get(candidate.workflowId);
        if (
          previous &&
          previous.runNumber === candidate.runNumber &&
          previous.runId !== candidate.runId
        )
          throw incompleteFailure('ci_duplicate_run_number', 'ci.runNumber');
        if (
          !previous ||
          candidate.runNumber > previous.runNumber ||
          (candidate.runNumber === previous.runNumber && candidate.attempt > previous.attempt)
        )
          workflowRuns.set(candidate.workflowId, candidate);
      }
      for (const candidate of ci) {
        if (candidate.headSha !== opening.headSha)
          throw incompleteFailure('ci_head_mismatch', 'ci.headSha');
        const newest = candidate.workflowId ? workflowRuns.get(candidate.workflowId) : undefined;
        if (
          newest &&
          (candidate.runNumber !== newest.runNumber || candidate.attempt !== newest.attempt)
        )
          continue;
        const prior = latest.get(candidate.slot);
        if (prior && prior.runNumber === candidate.runNumber && prior.runId !== candidate.runId)
          throw incompleteFailure('ci_duplicate_slot', 'ci.slot');
        if (
          !prior ||
          candidate.runNumber > prior.runNumber ||
          (candidate.runNumber === prior.runNumber && candidate.attempt > prior.attempt)
        )
          latest.set(candidate.slot, candidate);
        else if (
          candidate.runNumber === prior.runNumber &&
          candidate.attempt === prior.attempt &&
          !isDeepStrictEqual(candidate, prior)
        )
          throw incompleteFailure('ci_duplicate_slot', 'ci.slot');
      }
      const findings: PrMonitorReadFinding[] = [];
      const url = `https://github.com/${s.github.owner}/${s.github.name}`;
      for (const job of latest.values())
        if (job.status === 'failed') {
          if (!job.completedAt)
            throw incompleteFailure('ci_failure_without_completion', 'ci.completedAt');
          findings.push({
            kind: 'ci_failure',
            sourceIds: [`${job.runId}:${job.attempt}:${job.id}:${job.completedAt}:failed`],
            summary: 'Current-head CI job failed.',
            occurredAt: Date.parse(job.completedAt),
            references: [
              {
                kind: 'job',
                id: job.id,
                url:
                  job.url ??
                  (job.slot.startsWith('status:')
                    ? `${url}/commit/${opening.headSha}`
                    : `${url}/actions/runs/${encodeURIComponent(job.runId)}/job/${encodeURIComponent(job.id)}`),
              },
            ],
            truncated: false,
          });
        }
      const currentReviews = new Map<string, z.infer<typeof reviewSchema>>();
      const authors = prMonitorAuthors(this.options.eligibleAuthors, s);
      const pull = `${url}/pull/${s.github.pr}`;
      for (const review of reviews) {
        if (review.source === 'thread') {
          // A new inline review thread on this head, from any reviewer.
          if (review.headSha !== opening.headSha) continue;
          findings.push({
            kind: 'review_thread',
            sourceIds: [`thread:${review.id}`],
            summary: 'A new review thread was opened on this head.',
            occurredAt: Date.parse(review.revision),
            references: [
              { kind: 'comment', id: review.id, url: `${pull}#discussion_r${review.id}` },
            ],
            truncated: false,
          });
          continue;
        }
        if (review.state === 'commented') continue;
        if (review.headSha !== opening.headSha || !authors.has(review.author.toLowerCase()))
          continue;
        const author = review.author.toLowerCase();
        const prior = currentReviews.get(author);
        if (!prior || review.revision > prior.revision) currentReviews.set(author, review);
        else if (prior.revision === review.revision && !isDeepStrictEqual(prior, review))
          throw incompleteFailure('review_duplicate_revision', 'reviews.revision');
      }
      const reviewReference = (review: z.infer<typeof reviewSchema>) => ({
        kind: review.source === 'comment' ? ('comment' as const) : ('review' as const),
        id: review.id,
        url:
          review.source === 'comment'
            ? `${pull}#issuecomment-${review.id}`
            : `${pull}/reviews/${encodeURIComponent(review.id)}`,
      });
      // The newest eligible verdict on this head (Centaur publishes one per head).
      const newestVerdict = [...currentReviews.values()]
        .filter((r) => r.verdict)
        .sort((a, b) => (a.revision < b.revision ? 1 : -1))[0];
      const verdict = newestVerdict?.verdict ?? null;
      // Issues that report lists, follow-ups included; null when it states none.
      const centaurIssues = newestVerdict ? (newestVerdict.issues ?? null) : undefined;
      for (const review of currentReviews.values()) {
        if (review.state === 'approved')
          findings.push({
            kind: 'review_approved',
            sourceIds: [`${review.source}:${review.id}:${review.headSha}:${review.revision}`],
            summary:
              review.verdict === 'merge'
                ? 'Centaur recommends merge for this head.'
                : 'Eligible current-head review approved this head.',
            occurredAt: Date.parse(review.revision),
            references: [reviewReference(review)],
            truncated: false,
          });
        if (review.state === 'changes_requested')
          for (const finding of review.findings)
            if (finding.blocking && !finding.resolved)
              findings.push({
                kind: 'review_actionable',
                sourceIds: [
                  `${review.source}:${review.id}:${review.headSha}:${review.revision}:${finding.id}:${finding.revision}`,
                ],
                summary:
                  review.verdict === 'human_decision'
                    ? 'Centaur asks for a human decision: earlier blocking findings remain.'
                    : review.verdict === 'merge'
                      ? 'Centaur recommends merge but lists follow-up or deferred findings; fix them for a clean LGTM.'
                      : 'Eligible current-head review has an unresolved blocking finding.',
                occurredAt: Date.parse(review.revision),
                references: [reviewReference(review)],
                truncated: false,
              });
      }
      const jobs = [...latest.values()];
      const ciState: PrMonitorSnapshot['ci'] = jobs.some((j) => j.status === 'failed')
        ? 'failed'
        : jobs.some((j) => j.status === 'pending')
          ? 'pending'
          : jobs.length
            ? // GitHub counts skipped and neutral checks as passing; cancelled is not.
              jobs.some((j) => j.status === 'passed') &&
              jobs.every((j) => ['passed', 'skipped', 'neutral'].includes(j.status))
              ? 'passed'
              : 'partial'
            : 'none';
      const checks = {
        total: jobs.length,
        passed: jobs.filter((j) => ['passed', 'skipped', 'neutral'].includes(j.status)).length,
        failed: jobs.filter((j) => j.status === 'failed').length,
        pending: jobs.filter((j) => j.status === 'pending').length,
      };
      if (opening.state === 'open' && ciState === 'passed') {
        // CI passed when its last job finished; unknown if a job has no time.
        const finishedAt = Math.max(...jobs.map((j) => Date.parse(j.completedAt ?? '')));
        findings.push({
          kind: 'ci_passed',
          sourceIds: [
            `ci-passed:${createHash('sha256')
              .update(JSON.stringify(jobs.map((j) => `${j.runId}:${j.attempt}:${j.id}`).sort()))
              .digest('hex')}`,
          ],
          summary: 'All current-head CI jobs passed.',
          ...(Number.isFinite(finishedAt) ? { occurredAt: finishedAt } : {}),
          references: [],
          truncated: false,
        });
      }
      if (opening.state === 'open' && closing.conflict)
        findings.push({
          kind: 'merge_conflict',
          sourceIds: [`conflict:${opening.headSha}`],
          summary: 'GitHub reports a merge conflict with the base branch.',
          references: [],
          truncated: false,
        });
      if (closing.state !== 'open')
        findings.push({
          kind: closing.state === 'merged' ? 'pr_merged' : 'pr_closed',
          sourceIds: [`${closing.state}:${closing.headSha}`],
          summary:
            closing.state === 'merged'
              ? closing.batched
                ? `The pull request landed on its base branch as ${closing.mergeCommit}, in a batch. GitHub shows it as closed, not merged.`
                : 'The pull request was merged.'
              : 'The pull request was closed without merging.',
          references: [],
          truncated: false,
        });
      const openedAt = closing.createdAt ?? opening.createdAt;
      stage = 'publish';
      const { view: published, fanout } = this.options.store.publishShared({
        claim,
        now: this.now,
        operatorId: s.operatorId,
        conversationId: s.conversationId,
        subscriptionId: s.id,
        expectedRevision: s.revision,
        expectedSnapshotRevision: s.snapshotRevision,
        baseline: initial.baselinePending,
        snapshot: {
          title: opening.title,
          state: opening.state,
          headSha: opening.headSha,
          baseSha: opening.baseSha,
          complete: true,
          observedAt: this.now(),
          ci: ciState,
          review: findings.some((f) => f.kind === 'review_actionable') ? 'actionable' : 'none',
          verdict,
          mergeable: closing.mergeable ?? null,
          ...(opening.state === 'open' ? { checks } : {}),
          ...(gate !== undefined ? { gate } : {}),
          ...(threads !== undefined ? { threads } : {}),
          ...(centaurIssues !== undefined ? { centaurIssues } : {}),
          ...(openedAt !== undefined ? { openedAt } : {}),
          ...(closing.state === 'merged' && closing.mergeCommit
            ? { mergeCommit: closing.mergeCommit }
            : {}),
        },
        findings,
        refreshAfterMs: prMonitorRefreshAfter({
          ci: ciState,
          verdict,
          mergeable: closing.mergeable ?? null,
        }),
        assertCurrent,
      });
      this.notifyPublished(published);
      // One read serves every Watch of the PR: each one that took it is
      // forwarded like the reader's own, so owner-keyed consumers (the Merge
      // queue) follow whichever chat owns the PR, never a stale row.
      for (const sibling of fanout.siblings) this.notifyPublished(sibling);
      for (const failure of fanout.failures)
        log.warn('A Watch of this PR could not take the shared observation', {
          stage: 'fanout',
          code: 'pr_watch_fanout_failed',
          cause: failure.code,
          repository: `${s.github.owner}/${s.github.name}`,
          pr: s.github.pr,
          readerSubscriptionId: s.id,
          subscriptionId: failure.subscriptionId,
          conversationId: failure.conversationId,
        });
    } catch (error) {
      operationError = error;
      if (lostCustody(error)) return;
      // Raw transport/review/log diagnostics never enter retained projection.
      const message =
        error instanceof Error
          ? error.message === 'quota_retention_limit'
            ? 'retention_limit'
            : error.message
          : undefined;
      const known =
        message &&
        [
          'authority_unavailable',
          'conversation_unavailable',
          'connection_unavailable',
          // In-flight turns and pending connection changes are transient.
          'conversation_busy',
          'connection_busy',
          'quota_delayed',
          'retention_limit',
        ].includes(message)
          ? (message as PrMonitorDiagnostic['code'])
          : undefined;
      // This Watch's retained evidence could not take the read (stage
      // publish): a Watch-owned failure, like a sibling's in the fan-out,
      // never the PR's shared read state.
      const failure =
        error instanceof ObservationFailure
          ? error
          : message === 'event_conflict'
            ? new ObservationFailure('incomplete', 60000, { cause: 'event_conflict' })
            : new ObservationFailure(
                known ?? 'incomplete',
                known?.endsWith('unavailable') ? null : 60000,
                known
                  ? knownFailureCause(error)
                  : {
                      cause: 'unclassified',
                      ...prMonitorIncompleteCause(error),
                    },
              );
      const retryAt =
        failure.code === 'quota_delayed'
          ? this.pauseForQuota(s.github.connectionId, error)
          : failure.delay === null
            ? null
            : this.now() + failure.delay;
      try {
        const failed = this.options.store.fail({
          operatorId: s.operatorId,
          conversationId: s.conversationId,
          subscriptionId: s.id,
          expectedRevision: s.revision,
          expectedSnapshotRevision: s.snapshotRevision,
          claim,
          now: this.now,
          diagnostic: {
            code: failure.code,
            stage,
            nextRefreshAt: retryAt,
            ...failure.detail,
          },
        });
        log.warn('PR observation could not publish complete evidence', {
          stage,
          code: failure.code,
          // Stable cause and response field (never response text), so an
          // incomplete observation is diagnosable from the log alone.
          cause: failure.detail.cause,
          field: failure.detail.field,
          ...(failure.code === 'quota_delayed' ? { retryAt, wakeWaiting } : {}),
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          causeCode: storageCode(error),
          subscriptionId: s.id,
          conversationId: s.conversationId,
        });
        // A failure that ended observation (lost connection, authority or
        // chat; retention) is forwarded at once, so owner-keyed consumers
        // stop showing this Watch's evidence as current (the Merge queue marks
        // the row watch-lost) without waiting for a sync. Transient read
        // failures keep the Watch running and are not forwarded.
        if (failed.subscription.lifecycle !== s.lifecycle) this.notifyPublished(failed);
      } catch (persistenceError) {
        if (lostCustody(persistenceError)) return;
        log.error('PR observation failure could not be persisted', {
          stage: 'fail',
          code: storageCode(persistenceError) ?? 'observation_storage_failed',
          observationCode: failure.code,
          subscriptionId: s.id,
          conversationId: s.conversationId,
        });
        throw new AggregateError([error, persistenceError], 'observation_failure_not_persisted', {
          cause: persistenceError,
        });
      }
    } finally {
      this.controllers.delete(entry);
      try {
        this.options.store.leases.release(claim);
      } catch (error) {
        log.error('PR observation custody release is unconfirmed; expiry is required', {
          stage: 'release',
          code: storageCode(error) ?? 'observation_storage_failed',
          subscriptionId: s.id,
          conversationId: s.conversationId,
        });
        cleanupError = error;
      }
    }
    if (cleanupError && !operationError) throw cleanupError;
  }
}
