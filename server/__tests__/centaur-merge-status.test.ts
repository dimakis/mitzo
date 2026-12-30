import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

const head = 'a'.repeat(40);
const body = `<!-- centaur:sha:${head} -->\n## Centaur Review\nLGTM — no issues found.\n\n### Convergence\n**Recommendation:** \`merge\`\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 0\n- Repeated/deferred findings: 0\n`;
const script = readFileSync('.github/workflows/centaur-gate.yml', 'utf8')
  .split('          script: |\n')[1]
  .split('\n')
  .map((line) => line.slice(12))
  .join('\n');
const review = {
  user: { login: 'dimakis' },
  body,
  commit_id: head,
  state: 'COMMENTED',
  submitted_at: '2026-10-09T10:00:00Z',
  created_at: '2026-10-09T10:00:00Z',
  updated_at: '2026-10-09T10:00:00Z',
};

// PR numbers the writer fetched, in order, during the latest execute().
const reconciled: number[] = [];
// When the harness's GitHub says each PR was read (whole seconds, as in Date).
const readAt = Date.parse('2026-10-09T12:00:00Z');
// 1-based index of a status write that fails (0: none), reset by each test.
let failingWrite = 0;
// Status writes attempted during the latest execute(), including a failed one.
let attemptedWrites = 0;
// When true, listing open PRs fails (transient error or rate limit).
let failingList = false;
// Reviews returned from the second review read onward (null: unchanged), to
// model a review changing while a run is in flight.
let laterReviews: Partial<typeof review>[] | null = null;
// Run warnings, notices and errors (core.*) from the latest execute().
const warnings: string[] = [];
const notices: string[] = [];
const errors: string[] = [];
// API cost of the latest execute(): open-PR list calls, status-page reads and
// GraphQL requests.
const calls = { lists: 0, statusReads: 0, graphql: 0 };
// Parameters of each open-PR list call during the latest execute().
const listParams: Record<string, unknown>[] = [];
// Adjusts each GraphQL pull-request node (for example a truncated review list).
type GraphqlNode = {
  number: number;
  reviews: { totalCount: number; nodes: unknown[] };
  [field: string]: unknown;
};
let graphqlNode: (node: GraphqlNode) => GraphqlNode = (node) => node;
// GraphQL pagination: PRs per page (the real query asks for 25).
let graphqlPageSize = 25;
// GraphQL `errors` returned with HTTP 200, and extra response headers.
let graphqlErrors: { type?: string; message: string }[] | null = null;
let graphqlHeaders: Record<string, string> = {};
// The snapshot's status context, when it differs from what a fresh REST read
// returns (for example another run wrote after the snapshot was taken).
let snapshotStatuses: { state: string; creator: { login: string }; target_url?: string }[] | null =
  null;
// GraphQL actor: an App's bot login has no "[bot]" suffix; __typename says Bot.
const actor = (login?: string) =>
  login?.endsWith('[bot]')
    ? { __typename: 'Bot', login: login.slice(0, -'[bot]'.length) }
    : { __typename: 'User', login };
// After `skip` successful PR reads, makes the next `times` fail with GitHub's
// rate-limit response, resetting `resetInMs` from now (negative: already reset).
let rateLimited: { skip?: number; times: number; resetInMs: number } | null = null;
const rateLimitError = (resetInMs: number) =>
  Object.assign(new Error('API rate limit exceeded for installation ID 167368454.'), {
    status: 403,
    response: {
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-resource': 'core',
        'x-ratelimit-reset': String(Math.floor((Date.now() + resetInMs) / 1000)),
      },
    },
  });
beforeEach(() => {
  failingWrite = 0;
  attemptedWrites = 0;
  failingList = false;
  laterReviews = null;
  graphqlNode = (node) => node;
  rateLimited = null;
  graphqlPageSize = 25;
  graphqlErrors = null;
  graphqlHeaders = {};
  snapshotStatuses = null;
});

async function execute(
  records: Partial<typeof review>[],
  current = head,
  next = current,
  reviewer = '',
  event: Record<string, unknown> = { pull_request: { number: 704 } },
  previous: { state: string; context: string; creator: { login: string } }[] = [],
  openPulls: { number: number; head?: { ref: string; repo: { full_name: string } } }[] = [
    { number: 704, head: { ref: 'topic', repo: { full_name: 'fork/mitzo' } } },
  ],
) {
  const statuses: { state: string; sha: string; context: string }[] = [];
  reconciled.length = 0;
  let reads = 0;
  let reviewReads = 0;
  let writes = 0;
  const github = {
    rest: {
      pulls: {
        get: async ({ pull_number }: { pull_number: number }) => {
          if (rateLimited && (rateLimited.skip ?? 0) > 0) rateLimited.skip!--;
          else if (rateLimited && rateLimited.times > 0) {
            rateLimited.times--;
            throw rateLimitError(rateLimited.resetInMs);
          }
          reconciled.push(pull_number);
          // GitHub's Date header marks when the PR was read (readAt).
          return {
            headers: { date: new Date(readAt).toUTCString() },
            data: { state: 'open', head: { sha: reads++ ? next : current } },
          };
        },
        listReviews: 'reviews',
        list: 'pulls',
      },
      issues: { listComments: 'comments' },
      // Real Octokit method names only: a misspelled method is undefined here too.
      repos: {
        // One page (newest first) per PR: never paginated, so commits carrying
        // hundreds of old duplicate statuses cost one read, not nine.
        listCommitStatusesForRef: async () => {
          calls.statusReads++;
          return { data: previous };
        },
        createCommitStatus: async (status: (typeof statuses)[number]) => {
          attemptedWrites = ++writes;
          if (writes === failingWrite) {
            throw new Error('Validation failed: This SHA and context has reached the maximum');
          }
          statuses.push(status);
        },
      },
    },
    paginate: async (endpoint: string, params?: Record<string, unknown>) => {
      if (endpoint === 'pulls') {
        calls.lists++;
        listParams.push(params ?? {});
      }
      if (endpoint === 'pulls' && failingList) throw new Error('Server Error');
      if (endpoint === 'reviews') return reviewReads++ && laterReviews ? laterReviews : records;
      return endpoint === 'pulls' ? openPulls : [];
    },
    // The scheduled fallback's GraphQL snapshot, in GitHub's shapes: review and
    // comment authors and the status creator carry GraphQL logins (an App's
    // bot login has no "[bot]" suffix), and states are enum-cased.
    request: async (
      route: string,
      params: { variables: { after: string | null } } = { variables: { after: null } },
    ) => {
      if (route !== 'POST /graphql') throw new Error(`Unexpected route ${route}`);
      calls.graphql++;
      if (failingList) throw new Error('Server Error');
      const headers = { date: new Date(readAt).toUTCString(), ...graphqlHeaders };
      // GitHub reports GraphQL errors, including RATE_LIMITED, with HTTP 200.
      if (graphqlErrors) return { headers, data: { errors: graphqlErrors } };
      // The snapshot is this run's first review read (see laterReviews).
      reviewReads++;
      // GraphQL's status context is the latest status for that context.
      const latest = snapshotStatuses
        ? snapshotStatuses[0]
        : previous.find((s) => s.context === 'Centaur final LGTM');
      const start = Number(params.variables.after ?? 0);
      const end = Math.min(start + graphqlPageSize, openPulls.length);
      return {
        headers,
        data: {
          data: {
            repository: {
              pullRequests: {
                pageInfo: {
                  hasNextPage: end < openPulls.length,
                  endCursor: end < openPulls.length ? String(end) : null,
                },
                nodes: openPulls.slice(start, end).map(({ number }) =>
                  graphqlNode({
                    number,
                    headRefOid: current,
                    reviews: {
                      totalCount: records.length,
                      nodes: records.map((r) => ({
                        // fullDatabaseId is a BigInt, serialized as a string.
                        fullDatabaseId:
                          (r as { id?: number }).id === undefined
                            ? null
                            : String((r as { id?: number }).id),
                        state: r.state,
                        body: r.body,
                        submittedAt: r.submitted_at,
                        author: actor(r.user?.login),
                        commit: { oid: r.commit_id },
                      })),
                    },
                    comments: { totalCount: 0, nodes: [] },
                    commits: {
                      nodes: [
                        {
                          commit: {
                            oid: current,
                            status: latest
                              ? {
                                  context: {
                                    state: latest.state.toUpperCase(),
                                    targetUrl:
                                      (latest as { target_url?: string }).target_url ?? null,
                                    creator: actor(latest.creator.login),
                                  },
                                }
                              : null,
                          },
                        },
                      ],
                    },
                  }),
                ),
              },
            },
          },
        },
      };
    },
  };
  warnings.length = 0;
  notices.length = 0;
  errors.length = 0;
  calls.lists = 0;
  calls.statusReads = 0;
  calls.graphql = 0;
  listParams.length = 0;
  await new Script(`(async () => {${script}})()`).runInNewContext({
    github,
    setTimeout,
    core: {
      warning: (message: string) => warnings.push(String(message)),
      notice: (message: string) => notices.push(String(message)),
      error: (message: string) => errors.push(String(message)),
    },
    process: {
      env: { CENTAUR_STATUS_APP_LOGIN: 'centaur-status[bot]', CENTAUR_REVIEWER_LOGIN: reviewer },
    },
    context: {
      repo: { owner: 'dimakis', repo: 'mitzo' },
      payload: event,
    },
  });
  return statuses;
}

it('sets the required status only for a final current-head Centaur approval', async () => {
  const statuses = await execute([review]);
  expect(statuses.map((s) => s.state)).toEqual(['success']);
  expect(statuses.every((s) => s.sha === head && s.context === 'Centaur final LGTM')).toBe(true);
});

it.each([
  [[], 'pending'],
  [[{ ...review, user: { login: 'untrusted' } }], 'pending'],
  [[{ ...review, state: 'DISMISSED' }], 'failure'],
  [[{ ...review, body: body.replace('`merge`', '`human_decision`') }], 'failure'],
  [
    [
      {
        ...review,
        body: body.replace('Unresolved blocking findings: 0', 'Unresolved blocking findings: 2'),
      },
    ],
    'failure',
  ],
] as const)('blocks unverified or blocking verdicts', async (records, state) => {
  expect((await execute([...records])).at(-1)?.state).toBe(state);
});

it('never carries an older approval onto a new head', async () => {
  expect((await execute([review], 'b'.repeat(40))).at(-1)?.state).toBe('pending');
  expect((await execute([review], head, 'b'.repeat(40))).some((s) => s.state === 'success')).toBe(
    false,
  );
});

it('accepts only the configured trusted Centaur publishing account', async () => {
  expect(
    (await execute([{ ...review, user: { login: 'centaur-bot' } }], head, head, 'centaur-bot')).at(
      -1,
    )?.state,
  ).toBe('success');
  expect((await execute([review], head, head, 'centaur-bot')).at(-1)?.state).toBe('pending');
});

it('resolves fork review signals through canonical PR metadata', async () => {
  const statuses = await execute([review], head, head, '', {
    workflow_run: {
      pull_requests: [],
      head_repository: { full_name: 'fork/mitzo' },
      head_branch: 'topic',
    },
  });
  expect(statuses.at(-1)?.state).toBe('success');
});

it('isolates the status identity and serializes every trigger', () => {
  const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
  expect(gate).not.toContain('  pull_request_review:');
  // GitHub's default Actions policy (enforced 2 Dec 2026) blocks
  // pull_request_target in public repositories: every such run ended in
  // startup_failure. PR events reach the writer through the signal instead.
  expect(gate).not.toMatch(/^\s*pull_request_target:/m);
  expect(gate).toContain('  workflow_run:');
  expect(gate).toContain('environment: centaur-status-writer');
  expect(gate).toContain('actions/create-github-app-token@v2');
  expect(gate).toContain('github-token: ${{ steps.status-token.outputs.token }}');
  expect(gate).toContain('centaur-status-writer-${{');
  expect(gate).toContain('cancel-in-progress: false');
});

it('places the writer concurrency group on the admitted job, not the workflow', () => {
  // A workflow-level group admits runs before the job `if` is evaluated, so a
  // filtered event (a comment on a plain issue) could take the single pending
  // slot, cancel a queued review wake and then skip without reconciling.
  const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
  expect(gate).not.toMatch(/^concurrency:/m);
  expect(gate).toMatch(
    /\n {2}centaur:\n[\s\S]*?\n {4}concurrency:\n {6}group: >-\n {8}centaur-status-writer-\$\{\{[\s\S]*?\}\}\n {6}cancel-in-progress: false\n/,
  );
});

const threeOpen = [{ number: 704 }, { number: 705 }, { number: 706 }];

it.each([
  [{ pull_request: { number: 705 } }],
  [{ issue: { number: 705, pull_request: {} } }],
  [{ inputs: { pr_number: '705' } }],
  [{ workflow_run: { event: 'pull_request', pull_requests: [{ number: 705 }] } }],
  [{ workflow_run: { event: 'pull_request_review', pull_requests: [{ number: 705 }] } }],
])('reconciles only the event PR and never lists open PRs (%j)', async (event) => {
  // Every run used to re-read every open PR through the one shared App
  // installation: ~434 reads per run on this repo, which exhausted the
  // installation's rate limit (9 Dec 2026). An event now costs only its PR.
  const statuses = await execute([review], head, head, '', event, [], threeOpen);
  expect([...new Set(reconciled)]).toEqual([705]);
  expect(statuses).toHaveLength(1);
  expect(calls.lists).toBe(0);
  expect(calls.statusReads).toBe(1);
});

it('resolves a fork signal to its PR with one filtered list call', async () => {
  // GitHub omits pull_requests for fork signals; the head repository and
  // branch identify the PR, and the writer re-reads it from the API.
  const statuses = await execute(
    [review],
    head,
    head,
    '',
    {
      workflow_run: {
        event: 'pull_request',
        pull_requests: [],
        head_repository: { full_name: 'fork/mitzo' },
        head_branch: 'topic',
      },
    },
    [],
    [
      { number: 704, head: { ref: 'topic', repo: { full_name: 'fork/mitzo' } } },
      ...threeOpen.slice(1),
    ],
  );
  expect([...new Set(reconciled)]).toEqual([704]);
  expect(statuses).toHaveLength(1);
  expect(calls.lists).toBe(1);
  // The head filter must reach GitHub, or the lookup pages every open PR again.
  expect(listParams[0]).toMatchObject({ state: 'open', head: 'fork:topic' });
});

it('does nothing, visibly, for a signal it cannot resolve to a PR', async () => {
  // Cheaper than a full reconcile; the scheduled run is the fallback.
  const statuses = await execute(
    [review],
    head,
    head,
    '',
    { workflow_run: { event: 'pull_request', pull_requests: [] } },
    [],
    threeOpen,
  );
  expect(statuses).toEqual([]);
  expect(reconciled).toEqual([]);
  expect(notices).toEqual([
    'Centaur status: signal names no open PR; the scheduled reconciliation covers it',
  ]);
});

const scheduled = { schedule: '*/30 * * * *' };
// Event runs read through REST; the scheduled run reads a GraphQL snapshot.
const paths = [
  ['an event run (REST)', { pull_request: { number: 704 } }],
  ['a scheduled run (GraphQL)', scheduled],
] as const;

it('reads every open PR for the scheduled fallback in one GraphQL page, not per-PR REST', async () => {
  // Writes still use REST (head refresh, success re-check, status write).
  const statuses = await execute([review], head, head, '', scheduled, [], threeOpen);
  expect(statuses.map((s) => s.state)).toEqual(['success', 'success', 'success']);
  expect(calls.graphql).toBe(1);
  expect(calls.lists).toBe(0);
  // One fresh status read per write re-applies the ordering fence; PRs whose
  // verdict is unchanged cost none (next test).
  expect(calls.statusReads).toBe(3);
});

it('costs one GraphQL request and no REST reads when every verdict is unchanged', async () => {
  // GraphQL reports an App's bot login without "[bot]"; it is still our status.
  const statuses = await execute(
    [review],
    head,
    head,
    '',
    scheduled,
    [prior('success')],
    threeOpen,
  );
  expect(statuses).toEqual([]);
  expect(calls.graphql).toBe(1);
  expect(reconciled).toEqual([]);
  expect(calls.statusReads).toBe(0);
});

it('falls back to REST for a PR whose reviews exceed the GraphQL page', async () => {
  graphqlNode = (node) =>
    node.number === 705 ? { ...node, reviews: { ...node.reviews, totalCount: 101 } } : node;
  const statuses = await execute(
    [review],
    head,
    head,
    '',
    scheduled,
    [prior('success')],
    threeOpen,
  );
  expect(statuses).toEqual([]);
  expect(calls.statusReads).toBe(1);
  expect(reconciled).toEqual([705]);
});

it('stops on an exhausted rate limit with a structured diagnostic, not a bare failure', async () => {
  rateLimited = { times: 1, resetInMs: 30 * 60_000 };
  await expect(execute([review])).rejects.toThrow(
    /Centaur status reconciliation stopped: GitHub rate limit exhausted \(core, 0\/5000 remaining, resets at \d{4}-\d\d-\d\dT[\d:.]+Z\) at stage read-pr for #704; 1 PR\(s\) not reconciled/,
  );
  const diagnostic = JSON.parse(errors.at(-1)!);
  expect(diagnostic).toMatchObject({
    code: 'github_rate_limited',
    stage: 'read-pr',
    pr: 704,
    resource: 'core',
    remaining: 0,
    limit: 5000,
  });
  expect(Date.parse(diagnostic.reset)).toBeGreaterThan(Date.now());
});

it('backs off and retries once when the rate limit resets within a minute', async () => {
  rateLimited = { times: 1, resetInMs: -5000 };
  const statuses = await execute([review]);
  expect(statuses.map((s) => s.state)).toEqual(['success']);
  expect(errors).toEqual([]);
});

it('stops a scheduled run at an exhausted limit instead of hammering the remaining PRs', async () => {
  // GraphQL read every PR. 704's REST head refresh and write succeed; 705's
  // refresh hits the limit (reset 30 minutes away); 706 is never touched.
  rateLimited = { skip: 1, times: 1, resetInMs: 30 * 60_000 };
  await expect(execute([review], head, head, '', scheduled, [], threeOpen)).rejects.toThrow(
    // The PR that hit the limit counts as not reconciled, with the rest.
    /at stage refresh-pr for #705; 2 PR\(s\) not reconciled/,
  );
  expect(reconciled).toEqual([704]);
  expect(attemptedWrites).toBe(1);
});

it('reports a GraphQL rate limit, which GitHub sends as HTTP 200, as a structured diagnostic', async () => {
  graphqlErrors = [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for installation.' }];
  graphqlHeaders = {
    'x-ratelimit-remaining': '0',
    'x-ratelimit-limit': '5000',
    'x-ratelimit-resource': 'graphql',
    'x-ratelimit-reset': String(Math.floor((Date.now() + 30 * 60_000) / 1000)),
  };
  await expect(execute([review], head, head, '', scheduled, [], threeOpen)).rejects.toThrow(
    /GitHub rate limit exhausted \(graphql, 0\/5000 remaining, resets at .+\) at stage graphql-open-prs for the open PR list; all PR\(s\) not reconciled/,
  );
  expect(JSON.parse(errors.at(-1)!)).toMatchObject({
    code: 'github_rate_limited',
    stage: 'graphql-open-prs',
    resource: 'graphql',
    remaining: 0,
  });
});

it('fails a scheduled run visibly on other GraphQL errors', async () => {
  graphqlErrors = [{ message: 'Something went wrong' }];
  await expect(execute([review], head, head, '', scheduled, [], threeOpen)).rejects.toThrow(
    'open PR list failed (GraphQL: Something went wrong)',
  );
});

it('follows GraphQL pagination across every open PR', async () => {
  graphqlPageSize = 2;
  const statuses = await execute([review], head, head, '', scheduled, [], threeOpen);
  expect(calls.graphql).toBe(2);
  expect(statuses).toHaveLength(3);
});

it('falls back to REST for a PR whose comments exceed the GraphQL page', async () => {
  graphqlNode = (node) =>
    node.number === 705 ? { ...node, comments: { totalCount: 101, nodes: [] } } : node;
  const statuses = await execute(
    [review],
    head,
    head,
    '',
    scheduled,
    [prior('success')],
    threeOpen,
  );
  expect(statuses).toEqual([]);
  expect(calls.statusReads).toBe(1);
});

it.each(paths)('matches report IDs beyond 32 bits on re-check, over %s', async (_path, event) => {
  // GitHub IDs passed 2^31, so GraphQL's Int databaseId can overflow; the
  // snapshot uses fullDatabaseId and both sides compare as strings.
  const record = { ...review, id: 3_000_000_123 };
  const statuses = await execute([record], head, head, '', event);
  expect(statuses.map((s) => s.state)).toEqual(['success']);
});

it('re-reads the status before a scheduled write instead of trusting the snapshot', async () => {
  // An event run wrote success at a later reading after the snapshot was
  // taken; the scheduled run's older failure must not overwrite it.
  snapshotStatuses = [{ state: 'pending', creator: { login: 'centaur-status[bot]' } }];
  const statuses = await execute(
    [{ ...review, body: body.replace('`merge`', '`fix`') }],
    head,
    head,
    '',
    scheduled,
    [prior('success', undefined, rev + 1000)],
  );
  expect(statuses).toEqual([]);
  expect(calls.statusReads).toBe(1);
});

it("ignores a snapshot status that belongs to a commit other than the PR's head", async () => {
  // GitHub orders PR commits by date, so commits(last: 1) may not be the head.
  graphqlNode = (node) => ({
    ...node,
    commits: { nodes: [{ commit: { oid: 'b'.repeat(40), status: null } }] },
  });
  const statuses = await execute([review], head, head, '', scheduled, [prior('success')]);
  expect(statuses).toEqual([]);
  expect(calls.statusReads).toBe(1);
});

it('compares identities exactly: a user named like the status App is not the App', async () => {
  // GraphQL Bot logins regain their "[bot]" suffix; nothing strips it on REST.
  const statuses = await execute([review], head, head, '', undefined, [
    prior('success', 'centaur-status'),
  ]);
  expect(statuses.map((s) => s.state)).toEqual(['success']);
});

it('runs the fallback every 30 minutes, not every 5', () => {
  const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
  expect(gate).toMatch(/\n {2}schedule:\n {4}- cron: '\*\/30 \* \* \* \*'\n/);
});

it('makes its only raw request to the GraphQL endpoint', () => {
  // github.request keeps GitHub's Date header (one clock for every runner),
  // which github.graphql would drop.
  expect([...script.matchAll(/github\.request\('([^']+)'/g)].map(([, route]) => route)).toEqual([
    'POST /graphql',
  ]);
});

it('calls only Octokit REST methods that exist', () => {
  // `repos.listCommitStatuses` does not exist (the method is
  // `listCommitStatusesForRef`, GET /repos/{owner}/{repo}/commits/{ref}/statuses
  // in octokit/plugin-rest-endpoint-methods.js src/generated/endpoints.ts).
  // With the wrong name the previous-status read silently found nothing, so
  // every run rewrote every status until commits hit GitHub's 1000-status cap.
  const used = [...script.matchAll(/github\.rest\.(\w+)\.(\w+)/g)].map(([, s, m]) => `${s}.${m}`);
  expect([...new Set(used)].sort()).toEqual([
    'issues.listComments',
    'pulls.get',
    'pulls.list',
    'pulls.listReviews',
    'repos.createCommitStatus',
    'repos.listCommitStatusesForRef',
  ]);
});

it('keeps reconciling other PRs when one status write fails, then fails visibly', async () => {
  // A commit at GitHub's status cap must not stop every later open PR from
  // being reconciled; the run still fails and names the PR.
  failingWrite = 2;
  await expect(
    execute([review], head, head, '', {}, [], [{ number: 704 }, { number: 705 }, { number: 706 }]),
  ).rejects.toThrow(/#705.*maximum/);
  expect([...new Set(reconciled)].sort()).toEqual([704, 705, 706]);
  expect(attemptedWrites).toBe(3);
});

it('fails a full run when the open PR list fails', async () => {
  failingList = true;
  await expect(execute([review], head, head, '', {})).rejects.toThrow('open PR list failed');
  expect(reconciled).toEqual([]);
});

it('fails a fork signal run when its PR lookup fails', async () => {
  failingList = true;
  await expect(
    execute([review], head, head, '', {
      workflow_run: {
        event: 'pull_request',
        pull_requests: [],
        head_repository: { full_name: 'fork/mitzo' },
        head_branch: 'topic',
      },
    }),
  ).rejects.toThrow('open PR list failed');
});

it("fails the targeted run when the target PR's own write fails", async () => {
  failingWrite = 1;
  await expect(
    execute([review], head, head, '', { pull_request: { number: 705 } }, [], [{ number: 704 }]),
  ).rejects.toThrow(/#705.*maximum/);
});

it('rejects an invalid targeted PR before any status write', async () => {
  await expect(execute([review], head, head, '', { inputs: { pr_number: '-1' } })).rejects.toThrow(
    'Invalid PR',
  );
});

it('normalizes configured GitHub reviewer capitalization', async () => {
  expect(
    (await execute([{ ...review, user: { login: 'Centaur-Bot' } }], head, head, 'CENTAUR-BOT')).at(
      -1,
    )?.state,
  ).toBe('success');
});

it('rejects a quoted LGTM inside a blocking authoritative review', async () => {
  const blocking = body
    .replace('LGTM — no issues found.', 'Found issues.')
    .replace('`merge`', '`fix`');
  expect(
    (await execute([{ ...review, body: blocking + '\n```\n' + body + '\n```\n' }])).at(-1)?.state,
  ).toBe('failure');
});

const withFindings = (summary: string, recommendation: string, newBlocking: number) =>
  body
    .replace('LGTM — no issues found.', summary)
    .replace('`merge`', `\`${recommendation}\``)
    .replace('- New blocking findings: 0', `- New blocking findings: ${newBlocking}`)
    .replace('- Non-blocking follow-ups: 0', '- Non-blocking follow-ups: 1') +
  '\n### `server/x.ts`\n- 🔵 **missing_tests** `[follow-up]`\n';

it('rejects a merge verdict that still lists non-blocking follow-ups', async () => {
  // Every finding, including non-blocking follow-ups, must be fixed before
  // merge (Dimitri, 5 Dec 2026; mirrors dimakis/mgmt#383).
  for (const summary of ['Found **1** issue(s).', 'Found **2** issue(s) (1 warning).']) {
    expect(
      (await execute([{ ...review, body: withFindings(summary, 'merge', 0) }])).at(-1)?.state,
    ).toBe('failure');
  }
});

const followUps = '- Non-blocking follow-ups: 0\n';
const deferred = '- Repeated/deferred findings: 0\n';
// Clean LGTM header, but an open, missing, reformatted or duplicated count.
const openOrMalformedCounts = [
  body.replace(followUps, '- Non-blocking follow-ups: 2\n'),
  body.replace(deferred, '- Repeated/deferred findings: 1\n'),
  body.replace(followUps, '- Non-blocking follow-ups: 2 (style)\n'),
  body.replace(followUps, '**Non-blocking follow-ups:** 2\n'),
  body.replace(followUps, ''),
  body.replace(deferred, ''),
  body + followUps,
  body + '\n> **Non-blocking follow-ups:** 3\n',
];

it.each(openOrMalformedCounts)(
  'requires exactly one zero follow-up and deferred count %#',
  async (counts) => {
    expect((await execute([{ ...review, body: counts }])).at(-1)?.state).toBe('failure');
  },
);

it('still rejects findings with blockers, critical findings or a non-merge verdict', async () => {
  for (const blocked of [
    withFindings('Found **1** issue(s).', 'merge', 1),
    withFindings('Found **1** issue(s) (1 critical).', 'merge', 0),
    withFindings('Found **1** issue(s).', 'fix', 0),
    withFindings('Found **1** issue(s).', 'human_decision', 0),
  ]) {
    expect((await execute([{ ...review, body: blocked }])).at(-1)?.state).toBe('failure');
  }
});

const prior = (state: string, login = 'centaur-status[bot]', rev?: number) => ({
  state,
  context: 'Centaur final LGTM',
  creator: { login },
  ...(rev === undefined
    ? {}
    : { target_url: `https://github.com/dimakis/mitzo/pull/704#centaur-rev=${rev}` }),
});

// When the run read the PR: GitHub's Date header in the harness, in ms.
const rev = readAt;

// The event path (REST reads) and the scheduled path (GraphQL snapshot) must give the same verdicts.
describe.each(paths)('over %s', (_path, event) => {
  it.each([
    // A status from a later reading is never overwritten by an earlier one (the
    // scheduled run and an event run may overlap on one PR).
    [prior('failure', undefined, rev + 1000), 'success', false],
    [prior('success', undefined, rev + 1000), 'failure', false],
    // A status from an earlier reading is replaced, whatever it said: this covers
    // a deleted LGTM comment and a review edited to a clean LGTM, neither of
    // which makes a report timestamp newer.
    [prior('failure', undefined, rev - 1000), 'success', true],
    [prior('success', undefined, rev - 1000), 'pending', true],
    // Same second (the Date header has second resolution): stricter wins.
    [prior('success', undefined, rev), 'failure', true],
    [prior('failure', undefined, rev), 'success', false],
    // Legacy statuses without a revision are replaced when they differ.
    [prior('failure'), 'success', true],
    [prior('success'), 'success', false],
    // An unchanged verdict is never rewritten, whatever its revision: rewriting
    // it every run would spend the shared quota and pile up statuses towards
    // GitHub's 1000-per-commit cap.
    [prior('success', undefined, rev - 1000), 'success', false],
    [prior('failure', undefined, rev - 1000), 'failure', false],
    [prior('pending', undefined, rev - 1000), 'pending', false],
  ] as const)('orders status writes by reading time %#', async (existing, mine, writes) => {
    const records =
      mine === 'pending'
        ? []
        : [mine === 'failure' ? { ...review, body: body.replace('`merge`', '`fix`') } : review];
    const statuses = await execute(records, head, head, '', event, [existing]);
    expect(statuses.length > 0).toBe(writes);
    if (writes) {
      expect(statuses.at(-1)?.state).toBe(mine);
      expect((statuses.at(-1) as { target_url?: string }).target_url).toMatch(
        new RegExp(`#centaur-rev=${rev}$`),
      );
    }
  });

  it('never publishes success once the approving report has changed mid-run', async () => {
    // Unchanged verdicts are not rewritten, so a newer run that agrees with the
    // existing failure leaves no newer revision behind. An overlapping older
    // reading that saw the LGTM before it was dismissed must therefore re-check
    // the report before it may publish success.
    laterReviews = [{ ...review, state: 'DISMISSED' }];
    const statuses = await execute([review], head, head, '', event, [
      prior('failure', undefined, rev - 1000),
    ]);
    expect(statuses).toEqual([]);
  });

  it('publishes success when the approving report is unchanged on re-check', async () => {
    const statuses = await execute([review], head, head, '', event, [
      prior('failure', undefined, rev - 1000),
    ]);
    expect(statuses.map((s) => s.state)).toEqual(['success']);
  });

  it('withdraws success when the LGTM report is deleted', async () => {
    // No approving report remains on record, so the earlier success must not
    // survive (branch protection would allow a UI merge).
    const statuses = await execute([], head, head, '', event, [
      prior('success', undefined, rev - 60_000),
    ]);
    expect(statuses.at(-1)?.state).toBe('pending');
  });
});

const forkSignal = (branch: string) => ({
  workflow_run: {
    pull_requests: [],
    head_repository: { full_name: 'fork/mitzo' },
    head_branch: branch,
  },
});

it.each([
  ['schedule', {}, 'centaur-status-writer-schedule'],
  ['issue_comment', { issue: { number: 7 } }, 'centaur-status-writer-pr-7'],
  ['workflow_dispatch', { inputs: { pr_number: '7' } }, 'centaur-status-writer-pr-7'],
  [
    'workflow_run',
    { workflow_run: { pull_requests: [{ number: 7 }] } },
    'centaur-status-writer-pr-7',
  ],
  // Fork signals carry no PR number: their own namespace keeps a branch named
  // "schedule", "pr-7" or "7" from cancelling the fallback or a PR's wake,
  // and the head repository separates forks sharing a branch name.
  ['workflow_run', forkSignal('topic'), 'centaur-status-writer-fork-fork/mitzo-topic'],
  ['workflow_run', forkSignal('schedule'), 'centaur-status-writer-fork-fork/mitzo-schedule'],
  ['workflow_run', forkSignal('pr-7'), 'centaur-status-writer-fork-fork/mitzo-pr-7'],
  ['workflow_run', forkSignal('7'), 'centaur-status-writer-fork-fork/mitzo-7'],
  ['workflow_run', { workflow_run: { pull_requests: [] } }, 'centaur-status-writer-unresolved'],
])(
  'keeps wakes for different PRs and the fallback in separate groups (%s)',
  (name, event, group) => {
    // GitHub keeps one pending job per group and a newer one cancels it. With
    // one shared group a later PR event could cancel the pending scheduled
    // fallback or another PR's wake; per-PR groups confine replacement to a
    // newer wake for the same PR.
    const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
    const expression = gate.match(/ {6}group: >-\n([\s\S]+?)\n {6}cancel-in-progress/)![1];
    const [prefix, rest] = expression.trim().replace(/\s+/g, ' ').split('${{');
    // GitHub yields null for missing properties; optional chaining matches it.
    const js = rest!
      .slice(0, rest!.lastIndexOf('}}'))
      .replace(/\./g, '?.')
      .replace(/\[0\]/g, '?.[0]')
      .replace('github?.event_name', 'github.event_name');
    const value = new Script(`String(${js})`).runInNewContext({
      github: { event_name: name, event },
      // GitHub's format(): positional {N} placeholders.
      format: (text: string, ...args: unknown[]) =>
        text.replace(/\{(\d+)\}/g, (_: string, i: string) => String(args[Number(i)])),
    });
    expect(prefix + value).toBe(group);
  },
);
// The event path (REST reads) and the scheduled path (GraphQL snapshot) must give the same verdicts.
describe.each(paths)('over %s', (_path, event) => {
  it('does not consume status quota for unchanged periodic verdicts', async () => {
    expect(await execute([review], head, head, '', event, [prior('success')])).toEqual([]);
    expect(await execute([], head, head, '', event, [prior('pending')])).toEqual([]);
  });
  it('replaces prior approval when a blocking review arrives', async () => {
    expect(
      (
        await execute(
          [{ ...review, body: body.replace('`merge`', '`fix`') }],
          head,
          head,
          '',
          event,
          [prior('success')],
        )
      ).at(-1)?.state,
    ).toBe('failure');
  });
  it('ignores foreign status identities when deciding whether to publish', async () => {
    expect(
      (
        await execute([review], head, head, '', event, [prior('success', 'github-actions[bot]')])
      ).at(-1)?.state,
    ).toBe('success');
  });

  it('revokes approval when an older trusted comment is edited to block later', async () => {
    const records = [
      {
        ...review,
        submitted_at: undefined,
        body: body.replace('`merge`', '`fix`'),
        created_at: '2026-10-09T09:00:00Z',
        updated_at: '2026-10-09T11:00:00Z',
      },
      review,
    ];
    expect((await execute(records, head, head, '', event, [prior('success')])).at(-1)?.state).toBe(
      'failure',
    );
  });
});

it.each([
  [[{ ...review, updated_at: 'invalid' }]],
  [[{ ...review, created_at: 'invalid' }]],
  [[{ ...review, submitted_at: undefined, created_at: undefined, updated_at: undefined }]],
  [[{ ...review, body: body.replace('`merge`', '`fix`') }, review]],
])('fails closed on unknown or tied trusted verdict chronology', async (records) => {
  expect((await execute(records)).at(-1)?.state).not.toBe('success');
});

it('stacked non-default-base triggers cannot hold the trusted writer environment or shared queue', () => {
  const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
  const condition = gate.match(/centaur:\n {4}if: >-\n([\s\S]+?)\n {4}runs-on:/)?.[1].trim();
  expect(condition).toBeTruthy();
  const allowed = (eventName: string, event: Record<string, unknown>) =>
    new Script(condition!).runInNewContext({ github: { event_name: eventName, event } });
  // Stacked PRs (base other than main) never fire the PR-event signal, so
  // their pushes cannot wake the writer or hold its queue.
  const bridge = readFileSync('.github/workflows/centaur-review-event.yml', 'utf8');
  expect(bridge).toMatch(
    /\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened\]\n {4}branches: \[main\]\n/,
  );
  expect(allowed('issue_comment', { issue: {} })).toBeFalsy();
  expect(allowed('issue_comment', { issue: { pull_request: {} } })).toBeTruthy();
  expect(allowed('schedule', {})).toBe(true);
  expect(allowed('workflow_dispatch', {})).toBe(true);
  expect(gate).toContain('environment: centaur-status-writer');
  expect(gate).toContain('cancel-in-progress: false');
});

it('bridges submitted, edited and dismissed reviews without privileged PR execution', () => {
  const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
  const bridge = readFileSync('.github/workflows/centaur-review-event.yml', 'utf8');
  expect(bridge).toContain('name: Centaur review event');
  expect(bridge).toContain('pull_request_review:');
  expect(bridge).toContain('types: [submitted, edited, dismissed]');
  // pull_request, not pull_request_target: no secrets or write token, and not
  // blocked by GitHub's default policy for public repositories.
  expect(bridge).toMatch(/\n {2}pull_request:\n/);
  expect(bridge).not.toMatch(/^\s*pull_request_target:/m);
  expect(bridge).toContain('permissions: {}');
  expect(bridge.replace(/^#.*$/gm, '')).not.toMatch(/secrets|checkout|uses:|environment:/);
  expect(gate).toContain('workflows: [Centaur review event]');
  expect(gate).toContain('types: [completed]');
  expect(gate.replace(/^\s*#.*$/gm, '')).not.toMatch(/checkout|download-artifact/);
});

it('admits only review-event workflow completions to the privileged bridge', () => {
  const gate = readFileSync('.github/workflows/centaur-gate.yml', 'utf8');
  const condition = gate.match(/centaur:\n {4}if: >-\n([\s\S]+?)\n {4}runs-on:/)?.[1].trim();
  const allowed = (event: Record<string, unknown>) =>
    new Script(condition!).runInNewContext({ github: { event_name: 'workflow_run', event } });
  expect(allowed({ workflow_run: { event: 'pull_request_review' } })).toBe(true);
  expect(allowed({ workflow_run: { event: 'pull_request' } })).toBe(true);
  expect(allowed({ workflow_run: { event: 'pull_request_target' } })).toBe(false);
  expect(allowed({ workflow_run: { event: 'push' } })).toBe(false);
  expect(allowed({ workflow_run: { event: 'workflow_dispatch' } })).toBe(false);
});

it.each(['COMMENTED', 'DISMISSED'])(
  'recomputes %s reviews from the API despite forged bridge payload',
  async (state) => {
    const statuses = await execute([{ ...review, state }], head, head, '', {
      workflow_run: {
        pull_requests: [{ number: 704 }],
        head_sha: 'b'.repeat(40),
        conclusion: 'success',
      },
    });
    expect(statuses.at(-1)?.state).toBe(state === 'DISMISSED' ? 'failure' : 'success');
    expect(statuses.at(-1)?.sha).toBe(head);
  },
);
