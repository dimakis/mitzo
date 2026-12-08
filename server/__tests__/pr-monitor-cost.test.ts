import { afterEach, expect, it } from 'vitest';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import { PrMonitorObserver } from '../pr-monitor-observer.js';
import { createPrMonitorGitHubReader } from '../pr-monitor-github.js';

/** Reproducible GitHub REST cost of one watched PR over one hour, through the
 * actual observer, GitHub reader and store scheduling (nextRefreshAt). The
 * previous design observed every 60 s and read every run's jobs: one

 * collection cost 7 + N requests (N workflow runs), whatever the PR's state.
 * Check runs replaced the runs+jobs walk: a collection now costs 9 requests
 * whatever the number of busy workflows (one check-runs page per 100 checks,
 * plus the commit status read that carries the Centaur final LGTM gate). */
const id = '9c6bb0d4-081f-4f55-86f8-60c703452053',
  head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const WORKFLOWS = 3;
const MINUTE = 60_000;
const BEFORE_PER_HOUR = 60 * (7 + WORKFLOWS);
const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));

function simulate(timeline: { ciDoneAt: number; verdictAt: number }) {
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
      repositoryId: 'repo-node',
      prNodeId: 'pr-node',
      owner: 'owner',
      name: 'repo',
      pr: 7,
    },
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
    head: null,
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
  const start = 1_800_000_000_000;
  let now = start;
  let requests = 0;
  const verdict = `<!-- centaur:sha:${head} -->\n## Centaur Review\n\nLGTM — no issues found.\n\n### Convergence\n**Recommendation:** \`merge\` — ok\n\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 0\n- Repeated/deferred findings: 0\n`;
  const reader = createPrMonitorGitHubReader({
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['owner'],
    transport: async (endpoint) => {
      requests++;
      const done = now - start >= timeline.ciDoneAt;
      const data =
        endpoint === '/user'
          ? { id: 42 }
          : endpoint.endsWith('/pulls/7')
            ? {
                node_id: 'pr-node',
                number: 7,
                title: 'PR',
                state: 'open',
                merged: false,
                mergeable: true,
                mergeable_state: 'clean',
                head: { sha: head },
                base: {
                  sha: base,
                  repo: { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } },
                },
              }
            : endpoint.includes('/statuses?')
              ? []
              : endpoint.includes('/check-runs')
                ? {
                    total_count: WORKFLOWS,
                    check_runs: Array.from({ length: WORKFLOWS }, (_, i) => ({
                      id: i + 1,
                      name: `test ${i}`,
                      head_sha: head,
                      status: done ? 'completed' : 'in_progress',
                      conclusion: done ? 'success' : null,
                      started_at: '2026-12-03T09:00:00Z',
                      completed_at: done ? '2026-12-03T09:15:00Z' : null,
                      app: { id: 15368 },
                      check_suite: { id: 100 + i },
                    })),
                  }
                : endpoint.includes('/issues/') && now - start >= timeline.verdictAt
                  ? [
                      {
                        id: 9,
                        body: verdict,
                        updated_at: '2026-12-03T10:00:00Z',
                        user: { login: 'owner' },
                      },
                    ]
                  : [];
      return { status: 200, headers: {}, data };
    },
  });
  const observer = new PrMonitorObserver({
    store: store.prMonitor,
    capture: () =>
      Object.assign(() => undefined, { authority: { scope: { githubPrincipalId: 'github:42' } } }),
    read: reader,
    reserve: () => undefined,
    now: () => now,
    eligibleAuthors: ['owner'],
  });
  return async () => {
    const wakes: { kind: string; at: number }[] = [];
    // The passive scheduler ticks every 5 s and observes what is due.
    for (; now - start < 60 * MINUTE; now += 5_000) {
      const due = store.prMonitor.read('ordinary:user', 'chat', id).subscription.nextRefreshAt;
      if (due !== null && due > now) continue;
      await observer.observe('ordinary:user', 'chat', id);
      const view = store.prMonitor.read('ordinary:user', 'chat', id);
      for (const e of view.events)
        if (e.disposition === 'actionable' && !wakes.some((w) => w.kind === e.kind))
          wakes.push({ kind: e.kind, at: now - start });
    }
    return { requests, wakes };
  };
}

it('costs a fraction of the fixed-cadence design per PR-hour and still sees each milestone promptly', async () => {
  // 15 min of CI, a Centaur merge verdict at 20 min, then a quiet head.
  const busy = await simulate({ ciDoneAt: 15 * MINUTE, verdictAt: 20 * MINUTE })();
  // A head that settled before this hour (for example waiting overnight).
  const quiet = await simulate({ ciDoneAt: 0, verdictAt: 0 })();
  // Recorded for the PR description; asserted so a regression is visible.
  expect({ before: BEFORE_PER_HOUR, busy: busy.requests, quiet: quiet.requests }).toEqual({
    before: 600,
    busy: 198,
    quiet: 54,
  });
  // CI green is observed within one active interval of finishing; the
  // verdict within one review interval of being posted.
  const green = busy.wakes.find((w) => w.kind === 'ci_passed')!;
  const approved = busy.wakes.find((w) => w.kind === 'review_approved')!;
  expect(green.at - 15 * MINUTE).toBeLessThanOrEqual(60_000);
  expect(approved.at - 20 * MINUTE).toBeLessThanOrEqual(120_000);
});
