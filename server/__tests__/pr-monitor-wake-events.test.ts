import { afterEach, expect, it, vi } from 'vitest';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import {
  PR_MONITOR_REFRESH_ACTIVE_MS,
  PR_MONITOR_REFRESH_AWAITING_REVIEW_MS,
  PR_MONITOR_REFRESH_SETTLED_MS,
  PrMonitorObserver,
  prMonitorRefreshAfter,
  type PrMonitorReadPort,
  type PrMonitorReadRequest,
} from '../pr-monitor-observer.js';
import { createPrMonitorGitHubReader } from '../pr-monitor-github.js';
import type { PrMonitorObservation } from '@mitzo/protocol';

const id = '9c6bb0d4-081f-4f55-86f8-60c703452053',
  head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const repoRequest = (resource: PrMonitorReadRequest['resource']): PrMonitorReadRequest => ({
  method: 'GET',
  resource,
  subscription: {
    id,
    conversationId: 'chat',
    github: {
      connectionId: 'connection',
      identityRevision: '1',
      repositoryId: 'repo-node',
      prNodeId: 'pr-node',
      owner: 'owner',
      name: 'repo',
      pr: 7,
    },
  } as PrMonitorReadRequest['subscription'],
  principalId: 'github:42',
  page: 1,
  headSha: head,
  verifyPrincipal: false,
  maxItems: 100,
  maxBytes: 1048576,
  signal: new AbortController().signal,
  assertCurrent: () => undefined,
  reserveAdditional: () => undefined,
});

const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));

type State = {
  state: 'open' | 'closed' | 'merged';
  mergeable?: boolean | null;
  conflict?: boolean;
  ci: unknown[];
  reviews: unknown[];
  headThreads?: number;
  createdAt?: number;
};
function fixture(options: { published?: (view: PrMonitorObservation) => void } = {}) {
  const store = new EventStore(':memory:');
  stores.push(store);
  store.upsertSession({ sessionId: 'chat' });
  store.prMonitor.create('create', {
    version: 1,
    id,
    revision: 1,
    operatorId: 'ordinary:user',
    conversationId: 'chat',
    github: {
      connectionId: id,
      identityRevision: '1',
      repositoryId: 'repo',
      prNodeId: 'pr',
      owner: 'owner',
      name: 'repo',
      pr: 1,
    },
    head: null,
    execution: {
      binding: {
        version: 2,
        account: { accountId: 'a', provider: 'openai-codex', profileRevision: '1' },
        harness: { implementation: 'codex' },
        execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
      },
      selectionRevision: '1',
      profileRevision: '1',
      workspaceId: 'w',
    },
    watch: null,
    autoFix: null,
    merge: null,
    lifecycle: 'paused',
    lastAttemptAt: null,
    lastSuccessfulRefreshAt: null,
    nextRefreshAt: null,
    snapshotRevision: 0,
    eligibilityRevision: 0,
    eligibilityDigest: '0'.repeat(64),
  });
  let now = 1_000;
  const github: State = { state: 'open', mergeable: true, ci: [], reviews: [] };
  const read = vi.fn<PrMonitorReadPort>(async (r) => ({
    status: 200,
    data:
      r.resource === 'pr'
        ? {
            repositoryId: 'repo',
            prNodeId: 'pr',
            owner: 'owner',
            name: 'repo',
            number: 1,
            headSha: head,
            baseSha: base,
            title: 'PR',
            state: github.state,
            mergeable: github.mergeable,
            conflict: github.conflict ?? false,
            ...(github.createdAt !== undefined ? { createdAt: github.createdAt } : {}),
          }
        : {
            items: r.resource === 'ci' ? github.ci : github.reviews,
            hasNext: false,
            ...(r.resource === 'reviews' && github.headThreads !== undefined
              ? { headThreads: github.headThreads }
              : {}),
          },
  }));
  const observer = new PrMonitorObserver({
    store: store.prMonitor,
    capture: () =>
      Object.assign(() => undefined, { authority: { scope: { githubPrincipalId: 'principal' } } }),
    read,
    reserve: () => undefined,
    now: () => now,
    eligibleAuthors: ['trusted'],
    published: options.published,
  });
  const view = () => store.prMonitor.read('ordinary:user', 'chat', id);
  const outbox = () => {
    const v = view();
    const byId = new Map(v.events.map((e) => [e.id, e]));
    return (v.outbox?.eventIds ?? []).map((eventId) => byId.get(eventId)!);
  };
  return {
    github,
    view,
    outbox,
    observe: async () => {
      now += 60_000;
      await observer.observe('ordinary:user', 'chat', id);
      return now;
    },
  };
}
const job = (status: string, extra: object = {}) => ({
  id: 'job-1',
  headSha: head,
  workflowId: 'workflow:1',
  slot: 'workflow:1/job:test',
  runId: '1',
  runNumber: 1,
  attempt: 1,
  status,
  completedAt: status === 'pending' ? null : '2026-12-03T10:00:00Z',
  ...extra,
});
const centaur = (
  verdict: 'merge' | 'fix' | 'human_decision',
  revision = '2026-12-03T10:05:00Z',
) => ({
  source: 'comment',
  id: '77',
  headSha: head,
  author: 'trusted',
  revision,
  state: verdict === 'merge' ? 'approved' : 'changes_requested',
  verdict,
  findings:
    verdict === 'merge'
      ? []
      : [
          {
            id: verdict === 'human_decision' ? 'centaur-human-decision' : 'centaur-report',
            revision: 'r1',
            blocking: true,
            resolved: false,
          },
        ],
});

it('wakes on CI green and on a Centaur merge verdict, once each, and backs off as the head settles', async () => {
  const f = fixture();
  f.github.ci = [job('pending')];
  let at = await f.observe(); // baseline
  expect(f.view().subscription.nextRefreshAt).toBe(at + PR_MONITOR_REFRESH_ACTIVE_MS);
  f.github.ci = [job('passed')];
  at = await f.observe();
  expect(f.outbox().map((e) => e.kind)).toEqual(['ci_passed']);
  expect(f.view().snapshot).toMatchObject({ ci: 'passed', verdict: null, mergeable: true });
  // CI settled, no review yet: wait for Centaur at the review cadence.
  expect(f.view().subscription.nextRefreshAt).toBe(at + PR_MONITOR_REFRESH_AWAITING_REVIEW_MS);
  f.github.reviews = [centaur('merge')];
  at = await f.observe();
  expect(
    f
      .outbox()
      .map((e) => e.kind)
      .sort(),
  ).toEqual(['ci_passed', 'review_approved']);
  const approved = f.outbox().find((e) => e.kind === 'review_approved')!;
  expect(approved.summary).toBe('Centaur recommends merge for this head.');
  expect(approved.references[0]?.url).toBe('https://github.com/owner/repo/pull/1#issuecomment-77');
  expect(f.view().snapshot?.verdict).toBe('merge');
  // Fully settled: only a human, a push or a merge changes anything now.
  expect(f.view().subscription.nextRefreshAt).toBe(at + PR_MONITOR_REFRESH_SETTLED_MS);
  // Re-observing the same evidence creates no new events.
  const events = f.view().events.length;
  await f.observe();
  expect(f.view().events).toHaveLength(events);
});

it('wakes a merge verdict with open follow-ups as actionable, not approved', async () => {
  // Every in-repo gate needs a clean LGTM (Dimitri, 5 Dec 2026), so a chat
  // must be told to fix the follow-ups rather than that the PR is ready.
  const f = fixture();
  await f.observe(); // baseline
  f.github.reviews = [
    {
      ...centaur('merge'),
      state: 'changes_requested',
      findings: [{ id: 'centaur-follow-ups', revision: 'r1', blocking: true, resolved: false }],
    },
  ];
  await f.observe();
  const kinds = f.outbox().map((e) => e.kind);
  expect(kinds).toContain('review_actionable');
  expect(kinds).not.toContain('review_approved');
  expect(f.outbox().find((e) => e.kind === 'review_actionable')!.summary).toBe(
    'Centaur recommends merge but lists follow-up or deferred findings; fix them for a clean LGTM.',
  );
});

it('wakes for human_decision, merge conflicts and new review threads', async () => {
  const f = fixture();
  await f.observe(); // baseline
  f.github.reviews = [
    centaur('human_decision'),
    {
      source: 'thread',
      id: '501',
      headSha: head,
      author: 'reviewer',
      revision: '2026-12-03T10:00:00Z',
      state: 'commented',
      findings: [],
    },
  ];
  f.github.mergeable = false;
  f.github.conflict = true;
  await f.observe();
  const byKind = Object.fromEntries(f.outbox().map((e) => [e.kind, e]));
  expect(Object.keys(byKind).sort()).toEqual([
    'merge_conflict',
    'review_actionable',
    'review_thread',
  ]);
  expect(byKind.review_actionable!.summary).toContain('human decision');
  expect(byKind.review_thread!.references[0]?.url).toBe(
    'https://github.com/owner/repo/pull/1#discussion_r501',
  );
  expect(f.view().snapshot).toMatchObject({ verdict: 'human_decision', mergeable: false });
});

it('keeps only the merged milestone deliverable once the PR merges', async () => {
  const f = fixture();
  await f.observe(); // baseline
  f.github.ci = [job('failed')];
  await f.observe();
  expect(f.outbox().map((e) => e.kind)).toEqual(['ci_failure']);
  f.github.state = 'merged';
  await f.observe();
  expect(f.view().subscription.lifecycle).toBe('merged');
  expect(f.view().subscription.nextRefreshAt).toBeNull();
  expect(f.outbox().map((e) => e.kind)).toEqual(['pr_merged']);
  expect(f.outbox()[0]!.summary).toBe('The pull request was merged.');
});

it('chooses the refresh interval from CI, verdict and mergeability', () => {
  expect(prMonitorRefreshAfter({ ci: 'pending', verdict: 'merge', mergeable: true })).toBe(
    PR_MONITOR_REFRESH_ACTIVE_MS,
  );
  expect(prMonitorRefreshAfter({ ci: 'passed', verdict: 'merge', mergeable: null })).toBe(
    PR_MONITOR_REFRESH_ACTIVE_MS,
  );
  expect(prMonitorRefreshAfter({ ci: 'failed', verdict: null, mergeable: true })).toBe(
    PR_MONITOR_REFRESH_AWAITING_REVIEW_MS,
  );
  expect(prMonitorRefreshAfter({ ci: 'failed', verdict: 'fix', mergeable: true })).toBe(
    PR_MONITOR_REFRESH_SETTLED_MS,
  );
});

it('reads no job page for runs that completed without failure', async () => {
  const endpoints: string[] = [];
  const reader = createPrMonitorGitHubReader({
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    transport: async (endpoint) => {
      endpoints.push(endpoint);
      return {
        status: 200,
        headers: {},
        data: endpoint.includes('/jobs')
          ? {
              total_count: 1,
              jobs: [
                {
                  id: 90,
                  name: 'test',
                  status: 'completed',
                  conclusion: 'failure',
                  head_sha: head,
                  run_id: 3,
                  run_attempt: 1,
                  completed_at: '2026-12-03T10:00:00Z',
                },
              ],
            }
          : {
              total_count: 3,
              workflow_runs: [1, 2, 3].map((n) => ({
                id: n,
                workflow_id: n,
                run_number: 1,
                run_attempt: 1,
                head_sha: head,
                status: 'completed',
                conclusion: ['success', 'skipped', 'failure'][n - 1],
              })),
            },
      };
    },
  });
  const result = await reader(repoRequest('ci'));
  // One runs page plus a job page for the failed run only.
  expect(endpoints).toHaveLength(2);
  expect(endpoints[1]).toContain('runs/3/attempts/1/jobs');
  expect(result.data).toMatchObject({
    items: [
      { id: 'run:1', slot: 'workflow:1', status: 'passed' },
      { id: 'run:2', status: 'skipped' },
      { id: '90', status: 'failed', completedAt: '2026-12-03T10:00:00Z' },
    ],
  });
});

it('reports merge conflicts and only new top-level review threads on the current head', async () => {
  const pull = (mergeable: boolean | null, state: string) => ({
    node_id: 'pr-node',
    number: 7,
    title: 'PR',
    state: 'open',
    merged: false,
    mergeable,
    mergeable_state: state,
    head: { sha: head },
    base: { sha: base, repo: { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } } },
  });
  let current = pull(false, 'dirty');
  const thread = (n: number, extra: object = {}) => ({
    id: n,
    original_commit_id: head,
    created_at: '2026-12-03T10:00:00Z',
    user: { login: 'trusted' },
    ...extra,
  });
  const centaurReview = {
    id: 900,
    commit_id: head,
    state: 'COMMENTED',
    submitted_at: '2026-12-03T09:00:00Z',
    user: { login: 'trusted' },
    body: `<!-- centaur:sha:${head} -->\n## Centaur Review\n\nLGTM — no issues found.\n\n### Convergence\n**Recommendation:** \`merge\` — ok\n\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 0\n- Repeated/deferred findings: 0\n`,
  };
  const reader = createPrMonitorGitHubReader({
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['trusted'],
    transport: async (endpoint) => ({
      status: 200,
      headers: {},
      data: endpoint.endsWith('pulls/7')
        ? current
        : endpoint.includes('pulls/7/reviews')
          ? [centaurReview]
          : endpoint.includes('pulls/7/comments')
            ? [
                thread(501),
                thread(502, { in_reply_to_id: 501 }),
                thread(503, { original_commit_id: base }),
                // Untrusted text from anyone else never wakes the chat.
                thread(504, { user: { login: 'drive-by' } }),
                // Inline comments of the Centaur review repeat its report.
                thread(505, { pull_request_review_id: 900 }),
              ]
            : [],
    }),
  });
  expect((await reader(repoRequest('pr'))).data).toMatchObject({
    mergeable: false,
    conflict: true,
  });
  current = pull(null, 'unknown');
  expect((await reader(repoRequest('pr'))).data).toMatchObject({
    mergeable: null,
    conflict: false,
  });
  expect((await reader(repoRequest('reviews'))).data).toEqual({
    items: [
      {
        id: '900',
        source: 'review',
        headSha: head,
        author: 'trusted',
        revision: '2026-12-03T09:00:00Z',
        state: 'approved',
        verdict: 'merge',
        findings: [],
      },
      {
        id: '501',
        source: 'thread',
        headSha: head,
        author: 'trusted',
        revision: '2026-12-03T10:00:00Z',
        state: 'commented',
        findings: [],
      },
    ],
    // The Merge queue counts every reviewer's top-level thread on this head
    // (501 and the drive-by 504), but only eligible reviewers wake the chat.
    headThreads: 2,
    hasNext: false,
  });
});

it('skips a malformed Centaur comment instead of blinding the whole Watch', async () => {
  const malformed = `<!-- centaur:sha:${head} -->\n## Centaur Review\nno convergence section`;
  const valid = `<!-- centaur:sha:${head} -->\n## Centaur Review\n\nLGTM — no issues found.\n\n### Convergence\n**Recommendation:** \`merge\` — ok\n\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 0\n- Repeated/deferred findings: 0\n`;
  const reader = createPrMonitorGitHubReader({
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['trusted'],
    transport: async (endpoint) => ({
      status: 200,
      headers: {},
      data: endpoint.includes('issues/')
        ? [
            {
              id: 1,
              body: malformed,
              updated_at: '2026-12-03T10:00:00Z',
              user: { login: 'trusted' },
            },
            { id: 2, body: valid, updated_at: '2026-12-03T11:00:00Z', user: { login: 'trusted' } },
          ]
        : [],
    }),
  });
  expect((await reader(repoRequest('reviews'))).data).toMatchObject({
    items: [{ id: '2', source: 'comment', state: 'approved', verdict: 'merge', findings: [] }],
  });
});

it('publishes gate-style CI, head threads and the PR open time, and forwards each published view', async () => {
  const published: PrMonitorObservation[] = [];
  const f = fixture({ published: (view) => published.push(view) });
  f.github.createdAt = 500;
  f.github.headThreads = 1;
  // A skipped job passes the merge gate but not PR Watch's all-passed CI.
  f.github.ci = [job('passed'), job('skipped', { id: 'job-2', slot: 'workflow:1/job:lint' })];
  f.github.reviews = [centaur('merge')];
  await f.observe();
  expect(f.view().snapshot).toMatchObject({
    ci: 'partial',
    ciGate: 'green',
    threads: 1,
    openedAt: 500,
    verdict: 'merge',
  });
  expect(published.map((view) => view.snapshot?.threads)).toEqual([1]);
  f.github.ci = [job('cancelled')];
  await f.observe();
  expect(f.view().snapshot?.ciGate).toBe('red');
});

it('keeps the Watch running when the published-view consumer throws', async () => {
  const f = fixture({
    published: () => {
      throw new Error('feed down');
    },
  });
  f.github.ci = [job('passed')];
  await f.observe();
  expect(f.view().refreshState).toBe('current');
  expect(f.view().failureCount).toBe(0);
});
