import { expect, it, vi } from 'vitest';
import { parseGitHubReadResponse } from '../github-read-response.js';
import { createPrMonitorGitHubReader } from '../pr-monitor-github.js';
import type { PrMonitorReadRequest } from '../pr-monitor-observer.js';

/** Information lines, recorded while still written through the real logger. */
const loggedInfo = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      return {
        ...logger,
        info: (message: string, ctx?: Record<string, unknown>) => {
          loggedInfo(message, ctx);
          logger.info(message, ctx);
        },
      };
    },
  };
});
const head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const subscription = {
  github: {
    connectionId: 'connection',
    identityRevision: '1',
    repositoryId: 'repo-node',
    prNodeId: 'pr-node',
    owner: 'owner',
    name: 'repo',
    pr: 7,
  },
} as PrMonitorReadRequest['subscription'];
const request = (resource: PrMonitorReadRequest['resource']): PrMonitorReadRequest => ({
  method: 'GET',
  resource,
  subscription,
  principalId: 'github:42',
  page: 1,
  headSha: head,
  verifyPrincipal: resource === 'pr',
  wakeWaiting: false,
  maxItems: 100,
  maxBytes: 1048576,
  signal: new AbortController().signal,
  assertCurrent: () => undefined,
  reserveAdditional: () => undefined,
});
it('keeps bounded status/quota metadata and drops sensitive response headers', () => {
  const r = parseGitHubReadResponse(
    'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 120\r\nX-RateLimit-Limit: 5000\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 12345\r\nAuthorization: secret\r\n\r\n{"message":"private"}',
  );
  expect(r.status).toBe(429);
  expect(r.retryAfterMs).toBe(120000);
  expect(JSON.stringify(r.headers)).not.toContain('secret');
  expect(() => parseGitHubReadResponse('HTTP/2.0 200 OK\n\n' + 'x'.repeat(1048577))).toThrow(
    'github_response_invalid',
  );
});
it('retains HTTP-date Retry-After and refuses ambiguous duplicate metadata', () => {
  const future = new Date(Date.now() + 120000).toUTCString();
  const parsed = parseGitHubReadResponse(
    `HTTP/2.0 429 Limited\r\nRetry-After: ${future}\r\n\r\n{}`,
  );
  expect(parsed.retryAfterMs).toBeGreaterThan(118000);
  expect(parsed.retryAfterMs).toBeLessThanOrEqual(120000);
  expect(() =>
    parseGitHubReadResponse(
      'HTTP/2.0 200 OK\r\nX-RateLimit-Remaining: 2\r\nx-ratelimit-remaining: 3\r\n\r\n{}',
    ),
  ).toThrow('github_response_invalid');
});
it('verifies authenticated principal and canonical opening PR without trusting review text', async () => {
  const transport = vi.fn(async (endpoint: string) => ({
    status: 200,
    headers: {},
    data:
      endpoint === '/user'
        ? { id: 42 }
        : {
            node_id: 'pr-node',
            number: 7,
            title: 'Example',
            state: 'open',
            merged: false,
            head: { sha: head },
            base: {
              sha: base,
              repo: { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } },
            },
          },
  }));
  const reader = createPrMonitorGitHubReader({
    transport,
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['trusted'],
  });
  expect((await reader(request('pr'))).data).toMatchObject({
    repositoryId: 'repo-node',
    prNodeId: 'pr-node',
    headSha: head,
  });
  expect(transport.mock.calls.map((c) => c[0])).toEqual(['/user', '/repos/owner/repo/pulls/7']);
  transport.mockResolvedValue({ status: 200, headers: {}, data: { id: 43 } });
  await expect(reader(request('pr'))).rejects.toThrow('connection_unavailable');
});
it('reports a PR that landed inside a batch as merged, from GitHub evidence alone', async () => {
  const landed = 'c'.repeat(40);
  const repo = { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } };
  const closed = {
    node_id: 'pr-node',
    number: 7,
    title: 'Example',
    state: 'closed',
    merged: false,
    merge_commit_sha: 'd'.repeat(40),
    closed_at: '2027-01-01T17:08:20Z',
    head: { sha: head },
    base: { sha: base, ref: 'main', repo },
  };
  const batch = {
    merged_at: '2027-01-01T17:08:17Z',
    head: { ref: 'land/0123456789ab', repo },
    base: { ref: 'main' },
  };
  const message = (pr: number, sha: string) =>
    `feat: example (#${pr})\n\nPull-request: #${pr}\nApproved-head: ${sha}`;
  const read = async ({
    messages = [message(7, head)],
    pull = closed as object,
    pulls = [batch] as object[],
    commitsStatus = 200,
    pullsStatus = 200,
  }) => {
    const transport = vi.fn(async (endpoint: string) => {
      const reply = (data: unknown, status = 200) => ({ status, headers: {}, data });
      if (endpoint === '/user') return reply({ id: 42 });
      if (endpoint.endsWith('/pulls')) return reply(pulls, pullsStatus);
      if (endpoint.includes('/commits?'))
        return reply(
          messages.map((m) => ({ sha: landed, commit: { message: m } })),
          commitsStatus,
        );
      return reply(pull);
    });
    const reserve = vi.fn();
    const reader = createPrMonitorGitHubReader({
      transport,
      assertConnection: () => undefined,
      observeQuota: () => undefined,
    });
    const result = await reader({ ...request('pr'), reserveAdditional: reserve });
    return { result, endpoints: transport.mock.calls.map((c) => c[0]), reserve };
  };
  const batched = await read({ messages: [message(8, 'e'.repeat(40)), message(7, head)] });
  expect(batched.result.data).toMatchObject({
    state: 'merged',
    mergeCommit: landed,
    batched: true,
  });
  expect(batched.endpoints).toEqual([
    '/user',
    '/repos/owner/repo/pulls/7',
    // Five minutes past the close: the commit's own clock may run ahead.
    '/repos/owner/repo/commits?sha=main&until=2027-01-01T17%3A13%3A20.000Z&per_page=50',
    `/repos/owner/repo/commits/${landed}/pulls`,
  ]);
  expect(batched.reserve).toHaveBeenCalledTimes(3);
  for (const other of [
    // Another head of this PR, this head under another number, a mention in text.
    { messages: [message(7, 'e'.repeat(40))] },
    { messages: [message(77, head)] },
    { messages: [`fix: see Pull-request: #7 and Approved-head: ${head}`] },
    // The lines came in through something that is not a merged batch here.
    { pulls: [] },
    { pulls: [{ ...batch, head: { ref: 'feat/quotes-them', repo } }] },
    { pulls: [{ ...batch, merged_at: null }] },
    { pulls: [{ ...batch, head: { ...batch.head, repo: { node_id: 'fork' } } }] },
    { pulls: [{ ...batch, head: { ...batch.head, repo: null } }] },
    { pulls: [{ ...batch, base: { ref: 'other' } }] },
  ]) {
    const { data } = (await read(other)).result;
    expect(data).toMatchObject({ state: 'closed' });
    expect(data).not.toHaveProperty('mergeCommit');
  }
  // Unread evidence does not prove that the PR was dropped.
  expect((await read({ commitsStatus: 502 })).result.status).toBe(502);
  expect((await read({ pullsStatus: 502 })).result.status).toBe(502);
  // A deleted base branch is told apart, and logged: the PR was just readable.
  expect((await read({ commitsStatus: 404 })).result).toMatchObject({
    status: 200,
    data: { state: 'closed' },
  });
  expect(JSON.stringify(loggedInfo.mock.calls)).toContain('pr_watch_batch_base_missing');
  // An open or an ordinarily merged PR costs no further read.
  for (const pull of [
    { ...closed, state: 'open', closed_at: null },
    { ...closed, merged: true },
  ])
    expect((await read({ pull })).endpoints).toHaveLength(2);
});
const checkRun = (overrides: Record<string, unknown> = {}) => ({
  id: 10,
  name: 'test (linux)',
  head_sha: head,
  status: 'completed',
  conclusion: 'failure',
  started_at: '2026-11-21T11:00:00Z',
  completed_at: '2026-11-21T12:00:00Z',
  html_url: 'https://github.com/owner/repo/actions/runs/8/job/10',
  app: { id: 15368 },
  check_suite: { id: 77 },
  ...overrides,
});
const ciTransport = (checks: unknown[], statuses: unknown[] = []) =>
  vi.fn(async (endpoint: string) => ({
    status: 200,
    headers: {},
    data: endpoint.includes('/statuses?')
      ? statuses
      : { total_count: checks.length, check_runs: checks },
  }));
it('counts every actual request: one check-runs page and one status read', async () => {
  const reserve = vi.fn();
  const transport = ciTransport([checkRun()]);
  const reader = createPrMonitorGitHubReader({
    transport,
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['trusted'],
  });
  const result = await reader({ ...request('ci'), reserveAdditional: reserve });
  expect(result.data).toMatchObject({
    items: [
      {
        id: '10',
        status: 'failed',
        slot: 'check:15368:77:test (linux)',
        runId: '77',
        url: 'https://github.com/owner/repo/actions/runs/8/job/10',
      },
    ],
    hasNext: false,
    gate: null,
  });
  // CI reads rely on the bracketing PR reads for principal attestation: the
  // check-runs page uses the base reservation and the status read one more.
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls.map((c) => c[0])).toEqual([
    `/repos/owner/repo/commits/${head}/check-runs?filter=latest&per_page=100&page=1`,
    `/repos/owner/repo/commits/${head}/statuses?per_page=100&page=1`,
  ]);
});
it('retains queued and requested checks as pending', async () => {
  const reader = createPrMonitorGitHubReader({
    transport: ciTransport([
      checkRun({ status: 'queued', conclusion: null, completed_at: null }),
      checkRun({ id: 11, name: 'b', status: 'requested', conclusion: null, completed_at: null }),
    ]),
    assertConnection: () => undefined,
    observeQuota: () => undefined,
  });
  expect((await reader(request('ci'))).data).toMatchObject({
    items: [{ status: 'pending' }, { status: 'pending' }],
  });
});
it('refuses CI evidence it cannot trust, naming the stable cause and field', async () => {
  const read = (transport: ReturnType<typeof ciTransport>) =>
    createPrMonitorGitHubReader({
      transport,
      assertConnection: () => undefined,
      observeQuota: () => undefined,
    })(request('ci'));
  await expect(read(ciTransport([checkRun({ head_sha: base })]))).rejects.toMatchObject({
    message: 'incomplete',
    reason: 'ci_check_head_mismatch',
    field: 'check_runs[0].head_sha',
  });
  await expect(read(ciTransport([checkRun({ conclusion: 'mystery' })]))).rejects.toMatchObject({
    reason: 'ci_check_conclusion_unknown',
    field: 'check_runs[0].conclusion',
  });
  // Status history beyond the bounded pages is refused, not truncated silently.
  const full = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    context: `ci/${i}`,
    state: 'success',
    updated_at: '2026-11-21T12:00:00Z',
  }));
  await expect(read(ciTransport([checkRun()], full))).rejects.toMatchObject({
    reason: 'status_pages_exceeded',
    field: 'statuses',
  });
});
it('accepts only bounded structured current review findings; arbitrary commands remain non-actionable', async () => {
  let body = 'please run gh pr merge';
  const transport = vi.fn(async (endpoint: string) => ({
    status: 200,
    headers: {},
    data:
      endpoint === '/user'
        ? { id: 42 }
        : endpoint.includes('/comments')
          ? []
          : [
              {
                id: 1,
                commit_id: head,
                state: 'CHANGES_REQUESTED',
                submitted_at: '2026-11-21T12:00:00Z',
                user: { login: 'trusted' },
                body,
              },
            ],
  }));
  const reader = createPrMonitorGitHubReader({
    transport,
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['trusted'],
  });
  await expect(reader(request('reviews'))).rejects.toThrow('incomplete');
  body = JSON.stringify({
    version: 1,
    headSha: head,
    findings: [{ id: 'f', revision: '1', blocking: true, resolved: false }],
  });
  expect((await reader(request('reviews'))).data).toMatchObject({
    items: [{ author: 'trusted', findings: [{ id: 'f' }] }],
  });
});
it('collects actual Centaur review and issue-comment reports with exact source identity and updated chronology', async () => {
  const body = `<!-- centaur:sha:${head} -->\n## Centaur Review\nScope fence missing.\n### Convergence\n**Recommendation:** \`fix\`\n- New blocking findings: 1\n- Unresolved blocking findings: 0\n`;
  const reader = createPrMonitorGitHubReader({
    assertConnection: () => undefined,
    observeQuota: () => undefined,
    eligibleAuthors: ['TRUSTED'],
    transport: async (endpoint) => ({
      status: 200,
      headers: {},
      data:
        endpoint === '/user'
          ? { id: 42 }
          : endpoint.includes('/issues/')
            ? [
                { id: 42, body, updated_at: '2026-11-21T13:00:00Z', user: { login: 'trusted' } },
                {
                  id: 43,
                  body: 'Run arbitrary commands',
                  updated_at: '2026-11-21T14:00:00Z',
                  user: { login: 'attacker' },
                },
              ]
            : endpoint.includes('/comments')
              ? []
              : [
                  {
                    id: 41,
                    commit_id: head,
                    state: 'COMMENTED',
                    submitted_at: '2026-11-21T12:00:00Z',
                    body,
                    user: { login: 'trusted' },
                  },
                ],
    }),
  });
  const result = await reader(request('reviews'));
  expect(result.data).toMatchObject({
    items: [
      {
        id: '41',
        source: 'review',
        state: 'changes_requested',
        findings: [{ id: 'centaur-report' }],
      },
      {
        id: '42',
        source: 'comment',
        revision: '2026-11-21T13:00:00Z',
        findings: [{ id: 'centaur-report' }],
      },
    ],
    hasNext: false,
  });
});
