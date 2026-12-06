import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { describePrMonitor } from '@mitzo/protocol';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import { PrMonitorObserver } from '../pr-monitor-observer.js';
import { createPrMonitorGitHubReader } from '../pr-monitor-github.js';
import { readPrStatus, setPrStatusSource } from '../pr-status-tool.js';

/** Real dimakis/mitzo payloads (trimmed to parsed fields). Before this fix every
 * observation of these PRs failed as an unexplained "incomplete": the "Centaur
 * merge gate" pull_request_target run ends startup_failure with zero jobs, and
 * the runs+jobs walk refused any completed run without jobs. */
const recorded = JSON.parse(
  readFileSync(new URL('./fixtures/pr-watch-recorded-dimakis-mitzo.json', import.meta.url), 'utf8'),
);
const id = '9c6bb0d4-081f-4f55-86f8-60c703452053';
const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));

type Recording = {
  pull: Record<string, unknown> & {
    node_id: string;
    number: number;
    head: { sha: string };
    base: { repo: { node_id: string } };
  };
  checkRuns: { total_count: number; check_runs: Record<string, unknown>[] };
  statuses: unknown[];
  reviews?: unknown[];
  comments?: unknown[];
  threads?: unknown[];
};

/** The repository's dedicated Centaur status App (its CENTAUR_STATUS_APP_LOGIN). */
const STATUS_APP = 'dimakis-mitzo-centaur-status[bot]';
function watch(recording: Recording, statusLogin: string | null = STATUS_APP) {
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
      repositoryId: recording.pull.base.repo.node_id,
      prNodeId: recording.pull.node_id,
      owner: 'dimakis',
      name: 'mitzo',
      pr: recording.pull.number,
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
  const pr = recording.pull.number;
  const endpoints: string[] = [];
  const transport = vi.fn(async (endpoint: string) => {
    endpoints.push(endpoint);
    const data =
      endpoint === '/user'
        ? { id: 7 }
        : endpoint.includes('/check-runs?')
          ? recording.checkRuns
          : endpoint.includes('/statuses?')
            ? recording.statuses
            : endpoint.includes(`/pulls/${pr}/reviews?`)
              ? (recording.reviews ?? [])
              : endpoint.includes(`/issues/${pr}/comments?`)
                ? (recording.comments ?? [])
                : endpoint.includes(`/pulls/${pr}/comments?`)
                  ? (recording.threads ?? [])
                  : endpoint === `/repos/dimakis/mitzo/pulls/${pr}`
                    ? recording.pull
                    : undefined;
    if (data === undefined) throw Error(`unrecorded endpoint ${endpoint}`);
    return { status: 200, headers: {}, data };
  });
  const now = Date.parse('2026-12-05T15:00:00Z');
  const observer = new PrMonitorObserver({
    store: store.prMonitor,
    capture: () =>
      Object.assign(() => undefined, { authority: { scope: { githubPrincipalId: 'github:7' } } }),
    read: createPrMonitorGitHubReader({
      transport,
      assertConnection: () => undefined,
      observeQuota: () => undefined,
      eligibleAuthors: ['dimakis'],
      centaurStatusLogin: () => statusLogin ?? undefined,
    }),
    reserve: () => undefined,
    now: () => now,
    eligibleAuthors: ['dimakis'],
  });
  // The projection a watched PR (standing Watch authority) has.
  const watched = () => {
    const p = store.prMonitor.projection('ordinary:user', 'chat', id);
    return {
      ...p,
      subscription: {
        ...p.subscription,
        lifecycle: 'watching' as const,
        watch: { id, revision: 1, expiresAt: null },
      },
      delivery: null,
    };
  };
  return {
    endpoints,
    transport,
    watched,
    observe: () => observer.observe('ordinary:user', 'chat', id),
    view: () => store.prMonitor.read('ordinary:user', 'chat', id),
    status: () => describePrMonitor(watched(), now),
    now,
  };
}
afterEach(() => setPrStatusSource(undefined));

it('serves PrStatus from the PR Watch cache with zero GitHub calls', async () => {
  const w = watch(pr1529());
  await w.observe();
  const calls = w.transport.mock.calls.length;
  setPrStatusSource({
    rows: () => [{ conversationId: 'chat', title: 'Seats', projection: w.watched() }],
  });
  const result = readPrStatus({ repository: 'dimakis/MITZO', pr: 1529 }, 'other-chat', w.now);
  expect(w.transport.mock.calls.length).toBe(calls);
  expect(result).toMatchObject({
    source: 'pr_watch_cache',
    githubCalls: 0,
    watched: true,
    pullRequests: [
      {
        reference: 'dimakis/mitzo#1529',
        head: '2f0ab012714390f854e200bd6acb5c4a05dca702',
        ci: { state: 'passed', checks: { total: 34 } },
        centaurVerdict: 'merge',
        centaurFinalLgtm: 'success',
        reviewThreadsOnHead: 0,
        mergeable: true,
        gateReady: { ready: true },
        freshness: { state: 'current' },
        ownerChat: { conversationId: 'chat', title: 'Seats', isThisChat: false },
      },
    ],
  });
  expect(readPrStatus({ pr: 1 }, 'chat', w.now)).toMatchObject({ watched: false });
  expect(readPrStatus({ thisChatOnly: true }, 'other-chat', w.now)).toMatchObject({
    watched: false,
  });
  setPrStatusSource(undefined);
  expect(() => readPrStatus({}, 'chat')).toThrow('PR Watch is not available');
});

// #1529 was merged after recording; observe it as the open PR it was then.
const pr1529 = (): Recording => ({
  ...recorded.pr1529,
  pull: { ...recorded.pr1529.pull, state: 'open', merged: false, mergeable: true },
});

it('publishes complete evidence for a real gate-ready dimakis/mitzo PR head', async () => {
  const w = watch(pr1529());
  await w.observe();
  const view = w.view();
  expect(view.diagnostic).toBeNull();
  expect(view.snapshot).toMatchObject({
    complete: true,
    headSha: '2f0ab012714390f854e200bd6acb5c4a05dca702',
    ci: 'passed',
    checks: { total: 34, passed: 34, failed: 0, pending: 0 },
    verdict: 'merge',
    centaurIssues: 0,
    gate: 'success',
    threads: 0,
    mergeable: true,
  });
  // One PR read, one check-runs page, one status, three review pages, one PR
  // read: 7 GitHub requests plus two principal attestations, whatever the
  // number of jobs (the runs+jobs walk paid one more request per busy run).
  expect(w.endpoints.filter((e) => e !== '/user')).toHaveLength(7);
  const status = w.status();
  expect(status.ci.label).toBe('All 34 checks passed');
  expect(status.review.label).toBe('Centaur: LGTM, no issues found');
  expect(status.gate.label).toBe('Centaur final LGTM: success');
  expect(status.gateReady).toEqual({
    ready: true,
    label: 'Gate-ready for this head · review-thread resolution not verified',
  });
});

it('treats the real startup_failure gate run as absent and reports running and failed checks', async () => {
  const r = recorded.pr1526;
  // The recorded runs payload that blinded the old reader: a completed run with no jobs.
  expect(r.workflowRuns.workflow_runs).toContainEqual(
    expect.objectContaining({ name: 'Centaur merge gate', conclusion: 'startup_failure' }),
  );
  expect(r.startupFailureJobs).toEqual({ total_count: 0, jobs: [] });
  const w = watch(r);
  await w.observe();
  const view = w.view();
  expect(view.diagnostic).toBeNull();
  expect(view.snapshot).toMatchObject({
    complete: true,
    ci: 'failed',
    checks: { total: 29, passed: 14, failed: 6, pending: 9 },
    gate: 'pending',
    verdict: null,
    threads: 0,
  });
  expect(view.events.filter((e) => e.kind === 'ci_failure')).toHaveLength(6);
  for (const e of view.events.filter((e) => e.kind === 'ci_failure'))
    expect(e.references[0].url).toMatch(
      /^https:\/\/github\.com\/dimakis\/mitzo\/actions\/runs\/\d+\/job\/\d+$/,
    );
  const status = w.status();
  expect(status.ci.label).toBe('6 of 29 checks failing');
  expect(status.gateReady.ready).toBe(false);
  expect(status.gateReady.label).toContain('green CI');
});

it('is not gate-ready for a merge verdict with follow-ups or a review thread on the head', async () => {
  // Dimitri's merge rule: only "LGTM — no issues found" with 0 threads merges.
  const base = pr1529();
  const reviews = (base.reviews as { commit_id: string; body: string }[]).map((r) =>
    r.commit_id === base.pull.head.sha
      ? {
          ...r,
          body: r.body
            .replace('LGTM — no issues found.', 'Found **2** issue(s).')
            .replace('- Non-blocking follow-ups: 0', '- Non-blocking follow-ups: 2'),
        }
      : r,
  );
  const followUps = watch({ ...base, reviews });
  await followUps.observe();
  expect(followUps.view().snapshot).toMatchObject({ verdict: 'merge', centaurIssues: 2 });
  const status = followUps.status();
  expect(status.review).toEqual({
    state: 'centaur_merge_followups',
    label: 'Centaur: merge, 2 follow-ups open',
  });
  expect(status.gateReady).toEqual({
    ready: false,
    label: 'Waiting for 2 Centaur follow-ups fixed',
  });

  const thread = watch({
    ...base,
    threads: [
      {
        id: 1,
        original_commit_id: base.pull.head.sha,
        created_at: '2026-12-03T03:40:00Z',
        user: { login: 'someone' },
      },
    ],
  });
  await thread.observe();
  expect(thread.view().snapshot).toMatchObject({ centaurIssues: 0, threads: 1 });
  // REST shows no resolution: thread evidence is labelled, never decisive.
  expect(thread.status().threads.label).toBe(
    '1 review thread opened on this head (resolution not read)',
  );
  expect(thread.status().gateReady).toEqual({
    ready: true,
    label:
      'Gate-ready for this head · review-thread resolution not verified (1 opened on this head)',
  });
});

it('trusts the Centaur gate only from the dedicated status App', async () => {
  const base = pr1529();
  // A newer forged "success" from another identity (any statuses:write token).
  const forged = {
    id: 1,
    context: 'Centaur final LGTM',
    state: 'success',
    updated_at: '2026-12-03T04:00:00Z',
    creator: { login: 'someone-else' },
  };
  const appPending = { ...(base.statuses[0] as object), state: 'pending' };
  const w = watch({ ...base, statuses: [forged, appPending] });
  await w.observe();
  expect(w.view().snapshot).toMatchObject({ gate: 'pending' });
  expect(w.status().gateReady.ready).toBe(false);

  const onlyForged = watch({ ...base, statuses: [forged] });
  await onlyForged.observe();
  expect(onlyForged.view().snapshot).toMatchObject({ gate: null });
  expect(onlyForged.status().gate.label).toBe('Centaur final LGTM: not reported');

  // Without a configured App login the gate is unverified and never ready.
  const unconfigured = watch(base, null);
  await unconfigured.observe();
  expect(unconfigured.view().snapshot).toMatchObject({ gate: 'unverified' });
  expect(unconfigured.status().gateReady).toEqual({
    ready: false,
    label: 'Waiting for a verified Centaur final LGTM',
  });
});

it('keeps a failure visible when another workflow passes a job with the same name', async () => {
  const base = pr1529();
  const runs = base.checkRuns.check_runs;
  const unit = runs.find((c) => c.name === 'Unit tests (1/4)')!;
  // Another workflow (another check suite) with a same-named job that failed
  // earlier; the recorded suite's job passed later.
  const other = {
    ...unit,
    id: 3,
    conclusion: 'failure',
    started_at: '2026-12-03T00:00:00Z',
    check_suite: { id: 99 },
  };
  const w = watch({
    ...base,
    checkRuns: { total_count: runs.length + 1, check_runs: [...runs, other] },
  });
  await w.observe();
  expect(w.view().snapshot).toMatchObject({ ci: 'failed', checks: { total: 35, failed: 1 } });
  expect(w.status().gateReady.ready).toBe(false);
});

it('hashes long check names and status contexts instead of failing the observation', async () => {
  const base = pr1529();
  const runs = base.checkRuns.check_runs.map((c, i) =>
    i === 0 ? { ...c, name: 'n'.repeat(200) } : c,
  );
  const w = watch({
    ...base,
    checkRuns: { ...base.checkRuns, check_runs: runs },
    statuses: [
      ...base.statuses,
      {
        id: 2,
        context: 'c'.repeat(255),
        state: 'success',
        updated_at: '2026-12-03T03:30:00Z',
        creator: { login: 'ci-bot' },
      },
    ],
  });
  await w.observe();
  expect(w.view().diagnostic).toBeNull();
  expect(w.view().snapshot).toMatchObject({ ci: 'passed', checks: { total: 35, passed: 35 } });
});

it('keeps the latest live run per check name over cancelled or superseded duplicates', async () => {
  const base = pr1529();
  const runs = base.checkRuns.check_runs;
  const unit = runs.find((c) => c.name === 'Unit tests (1/4)')!;
  const duplicates = [
    // A concurrency-cancelled duplicate that started later must not mask the result.
    { ...unit, id: 1, conclusion: 'cancelled', started_at: '2026-12-03T04:00:00Z' },
    // An older superseded failure of the same check.
    { ...unit, id: 2, conclusion: 'failure', started_at: '2026-12-03T00:00:00Z' },
  ];
  const w = watch({
    ...base,
    checkRuns: { total_count: runs.length + 2, check_runs: [...runs, ...duplicates] },
  });
  await w.observe();
  expect(w.view().snapshot).toMatchObject({ ci: 'passed', checks: { total: 34, passed: 34 } });
});

it('logs and retains a stable cause and field instead of an unexplained incomplete', async () => {
  const base = pr1529();
  const runs = base.checkRuns.check_runs.map((c, i) =>
    i === 3 ? { ...c, head_sha: 'f'.repeat(40) } : c,
  );
  const w = watch({ ...base, checkRuns: { ...base.checkRuns, check_runs: runs } });
  await w.observe();
  expect(w.view().diagnostic).toMatchObject({
    code: 'incomplete',
    stage: 'read',
    cause: 'ci_check_head_mismatch',
    field: 'check_runs[3].head_sha',
  });
  const status = w.status();
  expect(status.freshness).toMatchObject({
    state: 'error',
    label: 'First observation failed · retrying',
  });
  expect(status.freshness.detail).toBe(
    'Evidence is incomplete (ci_check_head_mismatch at check_runs[3].head_sha).',
  );

  const schema = watch({
    ...base,
    statuses: [{ id: 1, context: 'x', state: 'weird', updated_at: '2026-12-03T03:30:00Z' }],
  });
  await schema.observe();
  expect(schema.view().diagnostic).toMatchObject({
    code: 'incomplete',
    cause: 'schema_mismatch',
    field: '[0].state',
  });
});
