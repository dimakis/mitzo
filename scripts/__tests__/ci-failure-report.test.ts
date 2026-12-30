import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import {
  MAX_FAILURE_ANNOTATIONS,
  buildReport,
  collectPlaywrightFailures,
  collectStrayCommands,
  collectVitestFailures,
  headline,
  printedFailure,
  publish,
  renderAnnotations,
} from '../ci-failure-report.mjs';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'ci-failure-report-'));
  roots.push(root);
  return root;
}

const repo = '/home/runner/work/mitzo/mitzo';
const realFailure = [
  'AssertionError: expected 2 to be 3 // Object.is equality',
  '',
  '- Expected',
  '+ Received',
  '',
  '- 3',
  '+ 2',
  '',
  ` ❯ ${repo}/server/__tests__/real.test.ts:42:17`,
  `    at ${repo}/node_modules/@vitest/runner/dist/index.js:1:1`,
].join('\n');

function vitestReport() {
  return {
    success: false,
    numTotalTests: 4,
    numFailedTests: 1,
    numFailedTestSuites: 1,
    testResults: [
      {
        name: `${repo}/scripts/__tests__/ci-native-repository-workflows.test.ts`,
        status: 'passed',
        message: '',
        assertionResults: [{ status: 'passed', fullName: 'keeps skip red', failureMessages: [] }],
      },
      {
        name: `${repo}/server/__tests__/real.test.ts`,
        status: 'failed',
        message: '',
        assertionResults: [
          { status: 'passed', fullName: 'admits a send', failureMessages: [] },
          {
            status: 'failed',
            ancestorTitles: ['delivery'],
            title: 'retains the receipt',
            fullName: 'delivery retains the receipt',
            failureMessages: ['\u001b[31m' + realFailure + '\u001b[39m'],
          },
        ],
      },
      {
        name: `${repo}/server/__tests__/broken-import.test.ts`,
        status: 'failed',
        message: `Error: Cannot find module './missing.js'\n    at ${repo}/server/__tests__/broken-import.test.ts:3:1`,
        assertionResults: [],
      },
    ],
  };
}

// The exact noise that hid real failures in #1528, #1542 and #1549.
const nativeNoise = [
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Every required actual App case must pass exactly once with zero skips',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Incomplete native repository evidence for subscription',
  "::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Vitest report unavailable: Error: ENOENT: no such file or directory, open '/tmp/native-ci-12MrIC/test-results/x/run.json'",
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Incomplete native repository evidence for subscription',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Native repository process did not complete successfully',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Every required actual App case must pass exactly once with zero skips',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Every required actual App case must pass exactly once with zero skips',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Native repository account case identity changed',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Every required actual App case must pass exactly once with zero skips',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Incomplete native repository evidence for subscription',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Incomplete native repository evidence for subscription',
  '::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: Incomplete native repository evidence for subscription',
];

function fixture() {
  const root = temporary();
  mkdirSync(join(root, 'unit-results'));
  writeFileSync(join(root, 'unit-results/report-2.json'), JSON.stringify(vitestReport()));
  writeFileSync(
    join(root, 'unit.log'),
    [' RUN  v4.1.12', ...nativeNoise.slice(0, 6), ' ✓ passes', ...nativeNoise.slice(6)].join('\n'),
  );
  return root;
}

it('puts the real failing test first and collapses native-evidence noise into one notice', () => {
  const root = fixture();
  const result = buildReport(
    {
      job: 'Unit tests (2/4)',
      vitest: [join(root, 'unit-results/report-2.json')],
      require: [join(root, 'unit-results/report-2.json')],
      playwright: [],
      log: [join(root, 'unit.log')],
    },
    repo,
  );
  const annotations = renderAnnotations(result);
  expect(annotations).toHaveLength(3);
  expect(annotations[0]).toBe(
    '::error file=server/__tests__/real.test.ts,line=42,col=17,title=server/__tests__/real.test.ts › delivery retains the receipt::' +
      'AssertionError: expected 2 to be 3 // Object.is equality%0A%0A- Expected%0A+ Received%0A%0A- 3%0A+ 2',
  );
  expect(annotations[1]).toMatch(
    /^::error file=server\/__tests__\/broken-import\.test\.ts,line=3,col=1,title=.*test file failed to run::Error: Cannot find module/,
  );
  expect(annotations.filter((line) => line.startsWith('::error'))).toHaveLength(2);
  expect(annotations[2]).toMatch(
    /^::notice title=Collapsed 12 workflow commands printed by test output::/,
  );
  expect(annotations[2]).toContain('5× server/__tests__/native-local-repository-read-registration');

  const summary = result.summary;
  const first = summary.indexOf(
    '### 1. server/__tests__/real.test.ts › delivery retains the receipt',
  );
  expect(first).toBeGreaterThan(0);
  expect(summary).toContain('`server/__tests__/real.test.ts:42:17`');
  expect(summary).toContain(
    '### 2. server/__tests__/broken-import.test.ts › test file failed to run',
  );
  expect(summary.indexOf('Incomplete native repository evidence')).toBeGreaterThan(first);
  expect(summary).toContain(
    '12 workflow commands printed by test output (collapsed, not test results)',
  );
  expect(summary).not.toContain('node_modules');
  expect(summary).not.toContain('\u001b[');
});

it('keeps every failure: overflow becomes one error naming the rest, never a silent drop', () => {
  const report = vitestReport();
  const many = Array.from({ length: 12 }, (_, index) => ({
    status: 'failed',
    fullName: `case ${index}`,
    failureMessages: [
      `Error: boom ${index}\n    at ${repo}/server/__tests__/real.test.ts:${index + 1}:1`,
    ],
  }));
  report.testResults[1].assertionResults = many;
  report.testResults.splice(2, 1);
  const failures = collectVitestFailures(report, { root: repo });
  const annotations = renderAnnotations({ failures, stray: { count: 0, groups: [] } });
  expect(annotations).toHaveLength(MAX_FAILURE_ANNOTATIONS + 1);
  expect(annotations.at(-1)).toMatch(/^::error title=4 more failing tests \(see job summary\)::/);
  for (const index of [8, 9, 10, 11]) expect(annotations.at(-1)).toContain(`case ${index}`);
});

it('reports a failed run without a failing test and a missing report as real failures', () => {
  const failures = collectVitestFailures(
    { success: false, numTotalTests: 3, testResults: [] },
    { root: repo, source: 'unit-results/report-1.json' },
  );
  expect(failures).toEqual([expect.objectContaining({ kind: 'run' })]);
  const root = temporary();
  const result = buildReport(
    {
      job: 'Unit tests (1/4)',
      vitest: [join(root, 'absent.json')],
      require: [join(root, 'absent.json')],
      playwright: [],
      log: [],
    },
    root,
  );
  expect(result.summary).toContain('`absent.json`');
  expect(renderAnnotations(result)).toEqual([
    '::error title=Test report missing::Not produced: absent.json',
  ]);
});

it('reads only vitest-shaped JSON from a report directory and notes truncated reports', () => {
  const root = temporary();
  writeFileSync(join(root, 'evidence.json'), JSON.stringify({ account: 'api' }));
  writeFileSync(join(root, 'truncated.json'), '{"testResults": [');
  writeFileSync(join(root, 'notes.txt'), 'not json');
  writeFileSync(join(root, 'run.json'), JSON.stringify(vitestReport()));
  const result = buildReport(
    { job: 'Native', vitest: [root], require: [], playwright: [], log: [] },
    repo,
  );
  expect(result.failures.map((f) => f.name)).toEqual([
    'delivery retains the receipt',
    'test file failed to run',
  ]);
  expect(result.missing).toEqual([expect.stringMatching(/truncated\.json \(unreadable\)$/)]);
});

it('builds Playwright entries from the browser failure records with the failing line', () => {
  const failures = collectPlaywrightFailures(
    [
      JSON.stringify({
        kind: 'test',
        project: 'mobile-webkit',
        titlePath: ['keeps the header visible'],
        file: `${repo}/tests/offline/layout.spec.ts`,
        line: 12,
        errorFile: `${repo}/tests/offline/layout.spec.ts`,
        errorLine: 20,
        errorColumn: 5,
        message: 'Error: expect(locator).toBeVisible() failed',
        stack: `Error: expect(locator).toBeVisible() failed\n    at ${repo}/tests/offline/layout.spec.ts:20:5`,
      }),
      JSON.stringify({ kind: 'error', title: 'Browser suite error', message: 'worker crashed' }),
    ].join('\n'),
    { root: repo },
  );
  expect(failures[0]).toMatchObject({
    kind: 'test',
    file: 'tests/offline/layout.spec.ts',
    name: 'mobile-webkit › keeps the header visible',
    location: { file: 'tests/offline/layout.spec.ts', line: 20, column: 5 },
  });
  expect(failures[0].message).not.toContain('    at ');
  expect(failures[1]).toMatchObject({ kind: 'run', message: 'worker crashed' });
});

it('takes the printed message and diff when the JSON report kept only a stack', () => {
  // Real vitest 4.1 output: the JSON report of a timed-out test holds only vitest's
  // declaration-site `STACK_TRACE_ERROR` (seen on #1555 run 47662777598), and an
  // assertion's JSON message drops the diff. The default reporter prints both.
  const file = 'server/__tests__/delivery.test.ts';
  const log = [
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ` FAIL  ${file} > delivery > times out waiting`,
    'Error: Test timed out in 50ms.',
    'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".',
    ` ❯ ${file}:4:3`,
    "      4|   it('times out waiting', async () => {",
    '',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
    '',
    ` FAIL  ${file} > delivery > compares receipts`,
    "AssertionError: expected { state: 'admitted' } to deeply equal { state: 'completed' }",
    '',
    '- Expected',
    '+ Received',
    '',
    '  {',
    '-   "state": "completed",',
    '+   "state": "admitted",',
    '  }',
    '',
    ` ❯ ${file}:8:48`,
    '',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯',
  ].join('\n');
  const root = temporary();
  writeFileSync(join(root, 'test.log'), log);
  writeFileSync(
    join(root, 'report.json'),
    JSON.stringify({
      success: false,
      numTotalTests: 2,
      testResults: [
        {
          name: `${repo}/${file}`,
          status: 'failed',
          assertionResults: [
            {
              status: 'failed',
              ancestorTitles: ['delivery'],
              title: 'times out waiting',
              fullName: 'delivery times out waiting',
              failureMessages: [
                `Error: STACK_TRACE_ERROR\n    at task (file://${repo}/node_modules/@vitest/runner/dist/chunk-artifact.js:1784:27)\n    at ${repo}/${file}:4:3`,
              ],
            },
            {
              status: 'failed',
              ancestorTitles: ['delivery'],
              title: 'compares receipts',
              fullName: 'delivery compares receipts',
              failureMessages: [
                `AssertionError: expected { state: 'admitted' } to deeply equal { state: 'completed' }\n    at ${repo}/${file}:8:48`,
              ],
            },
          ],
        },
      ],
    }),
  );
  const result = buildReport(
    {
      job: 'Unit tests (3/4)',
      vitest: [join(root, 'report.json')],
      require: [],
      playwright: [],
      log: [join(root, 'test.log')],
    },
    repo,
  );
  expect(result.failures.map((f) => [f.message.split('\n')[0], f.location])).toEqual([
    ['Error: Test timed out in 50ms.', { file, line: 4, column: 3 }],
    [
      "AssertionError: expected { state: 'admitted' } to deeply equal { state: 'completed' }",
      { file, line: 8, column: 48 },
    ],
  ]);
  expect(result.failures[1].message).toContain(
    '-   "state": "completed",\n+   "state": "admitted",',
  );
  expect(result.summary).not.toContain('STACK_TRACE_ERROR');
  // The original JSON evidence is retained in the full check-run text.
  expect(result.text).toContain('STACK_TRACE_ERROR');
  // Without a captured log the JSON message is still reported, never dropped.
  expect(printedFailure('', file, ['delivery', 'times out waiting'])).toBeUndefined();
});

it('trims stacks from the headline and keeps the assertion and diff', () => {
  expect(headline(realFailure)).toBe(
    'AssertionError: expected 2 to be 3 // Object.is equality\n\n- Expected\n+ Received\n\n- 3\n+ 2',
  );
  expect(collectStrayCommands('::error::x\nplain ::error::y\n::warning file=a.ts::z').count).toBe(
    2,
  );
});

// The CI unit step itself arms a deadline; nested wrapper runs must not inherit it.
function stepEnvironment(overrides: Record<string, string> = {}) {
  const environment = { ...process.env };
  for (const name of Object.keys(environment))
    if (name.startsWith('CI_TEST_STEP_')) delete environment[name];
  return { ...environment, ...overrides };
}

it('wraps the test command without processing its workflow commands and keeps its exit status', () => {
  const root = temporary();
  const log = join(root, 'records/test.log');
  const run = (code: number) =>
    spawnSync(
      'bash',
      [
        'scripts/ci-test-step.sh',
        log,
        'bash',
        '-c',
        `echo '::error file=x.ts::noise'; echo out; echo err >&2; exit ${code}`,
      ],
      { encoding: 'utf8', env: stepEnvironment() },
    );
  for (const code of [0, 1, 7]) {
    const result = run(code);
    expect(result.status).toBe(code);
    const lines = result.stdout.trim().split('\n');
    const token = /^::stop-commands::(ci-test-output-[0-9a-f]{16})$/.exec(lines[0])?.[1];
    expect(token).toBeTruthy();
    expect(lines.at(-1)).toBe(`::${token}::`);
    expect(readFileSync(log, 'utf8')).toBe('::error file=x.ts::noise\nout\nerr\n');
  }
});

// The diagnostics read the process table; agent sandboxes that deny `ps` cannot run them.
const processTableReadable = spawnSync('ps', ['-eo', 'pid=']).status === 0;
it.skipIf(!processTableReadable)(
  'kills a command whose event loop is blocked at its deadline and names the stuck stack',
  () => {
    const root = temporary();
    const diagnostics = join(root, 'diagnostics');
    const started = Date.now();
    // An idle process that handles SIGUSR2 (as Vitest workers do) beside a busy
    // one that does not: SIGUSR2 would terminate the busy one before its capture.
    const node = JSON.stringify(process.execPath);
    const command = [
      `${node} --report-on-signal --report-directory=${JSON.stringify(diagnostics)} -e 'setInterval(() => {}, 1000)' &`,
      `exec ${node} -e 'function blockedEventLoop() { for (;;); } blockedEventLoop();'`,
    ].join('\n');
    const result = spawnSync(
      'bash',
      ['scripts/ci-test-step.sh', join(root, 'records/test.log'), 'bash', '-c', command],
      {
        encoding: 'utf8',
        env: stepEnvironment({
          CI_TEST_STEP_DEADLINE_SECONDS: '2',
          CI_TEST_STEP_DIAGNOSTICS: diagnostics,
        }),
      },
    );
    expect(result.status, result.stderr).toBe(124);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.stdout).toContain('::error title=ci_test_step_deadline_exceeded::');
    const summary = readFileSync(join(diagnostics, 'summary.txt'), 'utf8');
    // A busy event loop never runs a SIGUSR2 report; the inspector still names it.
    expect(summary).toContain('busy event loop; JavaScript stack');
    expect(summary).toContain('at blockedEventLoop');
    // The caught-signal mask that selects report targets is read from Linux /proc.
    if (process.platform === 'linux')
      expect(summary).toContain('idle event loop; Node diagnostic report written');
    // An armed deadline keeps a finished command's own status.
    const quick = spawnSync('bash', ['scripts/ci-test-step.sh', join(root, 'q.log'), 'false'], {
      encoding: 'utf8',
      env: stepEnvironment({ CI_TEST_STEP_DEADLINE_SECONDS: '30' }),
    });
    expect(quick.status).toBe(1);
    expect(quick.stdout).not.toContain('ci_test_step_deadline_exceeded');
  },
  30_000,
);

it('copies each report into its own check run, falling back to the runner name', async () => {
  const root = temporary();
  for (const [name, entry] of [
    [
      'unit-2',
      { job: 'Unit tests (2/4)', checkRunId: '146001286513', title: 't', summary: 's', text: 'x' },
    ],
    [
      'parity',
      {
        job: 'Parity scenarios (Linux)',
        checkRunId: '',
        runnerName: 'GitHub Actions 7',
        title: 't',
        summary: 's',
        text: '',
      },
    ],
    ['native', { job: 'Native', checkRunId: null, runnerName: 'gone', title: 't', summary: 's' }],
  ] as const) {
    mkdirSync(join(root, `ci-failure-report-${name}-1-1`));
    writeFileSync(join(root, `ci-failure-report-${name}-1-1/report.json`), JSON.stringify(entry));
  }
  // Sorted first: a malformed report must not stop the others from publishing.
  mkdirSync(join(root, 'ci-failure-report-aaa-broken-1-1'));
  writeFileSync(join(root, 'ci-failure-report-aaa-broken-1-1/report.json'), '{"job": "trunc');
  const calls: { path: string; init?: { method?: string; body?: string } }[] = [];
  const logs: string[] = [];
  const result = await publish(root, {
    env: { GITHUB_REPOSITORY: 'dimakis/mitzo', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1' },
    log: { log: (line: string) => logs.push(line) },
    request: async (path: string, init?: { method?: string; body?: string }) => {
      calls.push({ path, init });
      if (path.includes('/jobs?'))
        return {
          jobs: [
            { id: 555, runner_name: 'GitHub Actions 7' },
            { id: 556, runner_name: 'other' },
          ],
        };
      return null;
    },
  });
  expect(result).toEqual({ published: 2, failed: 2 });
  expect(
    logs.some(
      (line) =>
        line.startsWith('::warning') &&
        line.includes('ci-failure-report-aaa-broken-1-1/report.json'),
    ),
  ).toBe(true);
  const patches = calls.filter((call) => call.init?.method === 'PATCH');
  expect(patches.map((call) => call.path).sort()).toEqual([
    '/repos/dimakis/mitzo/check-runs/146001286513',
    '/repos/dimakis/mitzo/check-runs/555',
  ]);
  expect(JSON.parse(patches[0].init!.body!)).toEqual({ output: { title: 't', summary: 's' } });
  expect(calls.filter((call) => call.path.includes('/jobs?'))).toHaveLength(1);
  expect(logs.some((line) => line.startsWith('::warning') && line.includes('Native'))).toBe(true);
});

it('publishes every failure report: each uploading job is a need of the isolated publisher', () => {
  type Step = {
    uses?: string;
    run?: string;
    with?: Record<string, unknown>;
    [key: string]: unknown;
  };
  type Job = { needs?: string[]; if?: string; permissions?: object; steps: Step[] };
  const { jobs } = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
    jobs: Record<string, Job>;
  };
  const uploads = Object.entries(jobs).flatMap(([job, definition]) =>
    definition.steps
      .filter(
        (step) =>
          step.uses?.startsWith('actions/upload-artifact@') &&
          String(step.with?.name).startsWith('ci-failure-report-'),
      )
      .map((step) => ({ job, name: String(step.with!.name) })),
  );
  expect(uploads.map((upload) => upload.job).sort()).toEqual([
    'browser',
    'offline',
    'ordinary-journey',
    'parity',
    'unit',
  ]);
  // Linux reports must not wait for the macOS queue; each publisher downloads
  // exactly the reports of the jobs it waits for.
  const publishers = { 'failure-reports': 'linux', 'failure-reports-macos': 'macos' };
  for (const [name, platform] of Object.entries(publishers)) {
    const publisher = jobs[name];
    const prefix = `ci-failure-report-${platform}-`;
    const covered = uploads.filter((upload) => upload.name.startsWith(prefix));
    expect(covered.length).toBeGreaterThan(0);
    expect([...publisher.needs!].sort()).toEqual(covered.map((upload) => upload.job).sort());
    const download = publisher.steps.find((step) =>
      step.uses?.startsWith('actions/download-artifact@'),
    );
    expect(download?.with?.pattern).toBe(
      `${prefix}*-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    );
    // Superseded runs are released like every other non-required job.
    expect(publisher.if).toBe("${{ !cancelled() && contains(needs.*.result, 'failure') }}");
    expect(publisher.permissions).toEqual({ contents: 'read', actions: 'read', checks: 'write' });
    expect(publisher.steps.every((step) => step['continue-on-error'] === true)).toBe(true);
    expect(publisher.steps.map((step) => step.run).filter(Boolean)).toEqual([
      'node scripts/ci-failure-report.mjs publish failure-reports',
    ]);
    expect(jobs.ci.needs).not.toContain(name);
  }
  // Every report belongs to exactly one publisher.
  for (const upload of uploads)
    expect(
      Object.values(publishers).filter((platform) =>
        upload.name.startsWith(`ci-failure-report-${platform}-`),
      ),
    ).toHaveLength(1);
  // Only the publishers hold checks: write.
  for (const [name, job] of Object.entries(jobs))
    if (!(name in publishers))
      expect(JSON.stringify(job.permissions ?? {})).not.toContain('checks');
});

it('never fails the job: a broken invocation becomes one warning with exit 0', () => {
  const result = spawnSync(process.execPath, ['scripts/ci-failure-report.mjs', 'report'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(
    /^::warning title=CI failure report unavailable::Error: --job is required/,
  );
});
