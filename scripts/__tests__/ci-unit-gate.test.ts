import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { preparedConsumerCases } from '../ci-prepared-consumers.mjs';
import { afterEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../ci-unit-gate.mjs', import.meta.url));
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ci-unit-gate-'));
  roots.push(root);
  const files = [1, 2, 3, 4].map((shard) => ({ file: `/checkout/test-${shard}.test.ts` }));
  const transferred = preparedConsumerCases.map((c) => ({ file: '/checkout/' + c.file }));
  const reports = files.map(({ file }) => ({
    success: true,
    numPassedTests: 100,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    testResults: [
      {
        name: file,
        status: 'passed',
        assertionResults: [
          { fullName: 'case', status: 'passed', duration: 5, meta: { timeoutMs: 5000 } },
        ],
      },
    ],
  }));
  const needs: Record<string, { result: string }> = {
    core: { result: 'success' },
    unit: { result: 'success' },
  };
  // The repository's exemptions name real tests; fixtures supply their own.
  const exemptions = {
    reasons: {} as Record<string, string>,
    exemptions: [] as { file: string; test: string; reason: string }[],
  };
  function write() {
    writeFileSync(join(root, 'exemptions.json'), JSON.stringify(exemptions));
    reports.forEach((report, index) => {
      writeFileSync(join(root, `report-${index + 1}.json`), JSON.stringify(report));
      writeFileSync(
        join(root, `files-${index + 1}.json`),
        JSON.stringify([...files, ...transferred]),
      );
    });
  }
  // Outside a pull request the budget only reports. pullRequest() makes the
  // fixture a real PR merge commit whose second parent changes `changed`.
  let event = 'push';
  function pullRequest(changed: string) {
    const git = (...args: string[]) => {
      const result = spawnSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
        { cwd: root, encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
    };
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'base.txt'), 'base');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'pr');
    writeFileSync(join(root, changed), 'changed');
    git('add', changed);
    git('commit', '-q', '-m', 'change');
    git('checkout', '-q', 'main');
    writeFileSync(join(root, 'other.txt'), 'later base work');
    git('add', 'other.txt');
    git('commit', '-q', '-m', 'later base');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
    event = 'pull_request';
  }
  function run(summary = '') {
    return spawnSync(process.execPath, [script, root, join(root, 'exemptions.json')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI_CORE_NEEDS: JSON.stringify(needs),
        GITHUB_EVENT_NAME: event,
        // Fixture runs must not write into the enclosing CI job's summary.
        GITHUB_STEP_SUMMARY: summary,
      },
    });
  }
  write();
  return { root, files, reports, needs, exemptions, write, run, pullRequest, transferred };
}

describe('required core CI gate', () => {
  it('accepts all four successful shards and reports the combined count', () => {
    const result = fixture().run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('400 passed tests across 4 files');
    expect(result.stdout).toContain('### Unit test duration budget');
  });

  // The next three build a real PR merge commit (about ten git processes) and spawn
  // the gate; their cost is that real subprocess work, so they declare 15 s.
  const GIT_FIXTURE_TIMEOUT = 15_000;

  it(
    'reports over-budget tests outside a changed file as debt without failing',
    () => {
      const f = fixture();
      f.reports[2].testResults[0].assertionResults[0].duration = 2500;
      f.write();
      const onMain = f.run();
      expect(onMain.status, onMain.stderr).toBe(0);
      expect(onMain.stdout).toContain('Report only');
      expect(onMain.stdout).toContain('1 existing over-budget tests outside this change (debt)');
      f.pullRequest('test-1.test.ts');
      const unrelated = f.run();
      expect(unrelated.status, unrelated.stderr).toBe(0);
      expect(unrelated.stdout).toContain('Enforced on the 1 files this pull request changes');
      expect(unrelated.stdout).not.toContain('::error');
    },
    GIT_FIXTURE_TIMEOUT,
  );

  it(
    'refuses to guess the scope of a pull request that is not a merge commit',
    () => {
      const f = fixture();
      f.pullRequest('test-1.test.ts');
      spawnSync('git', ['-c', 'commit.gpgsign=false', 'reset', '-q', '--hard', 'HEAD^1'], {
        cwd: f.root,
      });
      const result = f.run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('is not a pull request merge commit');
    },
    GIT_FIXTURE_TIMEOUT,
  );

  it(
    'fails an over-budget test in a changed file until a reviewed exemption names it, and fails stale exemptions',
    () => {
      const f = fixture();
      f.reports[2].testResults[0].assertionResults[0].duration = 2500;
      f.write();
      f.pullRequest('test-3.test.ts');
      const over = f.run();
      expect(over.status).toBe(1);
      expect(over.stderr).toContain('1 unit tests in this change exceeded their duration budget');
      expect(over.stdout).toContain('2500 ms (50% of 5000 ms) `test-3.test.ts` › case');
      expect(over.stdout).toContain(
        '::error title=Unit test duration budget::2500 ms (50%25 of 5000 ms): test-3.test.ts › case',
      );

      f.exemptions.reasons['real-subprocess'] =
        'Spawns a real child process to prove its exit path.';
      f.exemptions.exemptions.push({
        file: 'test-3.test.ts',
        test: 'case',
        reason: 'real-subprocess',
      });
      f.write();
      const exempted = f.run();
      expect(exempted.status, exempted.stderr).toBe(0);
      expect(exempted.stdout).toContain('| real-subprocess |');

      f.exemptions.exemptions.push({
        file: 'test-3.test.ts',
        test: 'renamed',
        reason: 'real-subprocess',
      });
      f.write();
      const stale = f.run();
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('1 exemptions are stale');
    },
    GIT_FIXTURE_TIMEOUT,
  );

  it('names the failed check in an annotation and the step summary, not only the log', () => {
    const f = fixture();
    delete (f.reports[1].testResults[0] as { assertionResults?: unknown }).assertionResults;
    f.write();
    const summary = join(f.root, 'summary.md');
    const result = f.run(summary);
    expect(result.status).toBe(1);
    const reason = 'Core CI incomplete: Missing per-test results for /checkout/test-2.test.ts';
    expect(result.stderr).toContain(reason);
    expect(result.stdout).toContain(`::error title=Unit gate::${reason}`);
    expect(readFileSync(summary, 'utf8')).toContain(`### Unit gate failed\n\n${reason}\n`);
  });

  it('rejects shard evidence without per-test results', () => {
    const f = fixture();
    delete (f.reports[1].testResults[0] as { assertionResults?: unknown }).assertionResults;
    f.write();
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Missing per-test results');
  });

  it.each(['failure', 'cancelled', 'skipped', ''])('rejects job result %j', (result) => {
    for (const job of ['core', 'unit']) {
      const f = fixture();
      f.needs[job].result = result;
      expect(f.run().status).toBe(1);
    }
  });

  it('rejects a missing job or missing shard even if the matrix reports success', () => {
    const f = fixture();
    delete f.needs.unit;
    expect(f.run().status).toBe(1);
    f.needs.unit = { result: 'success' };
    rmSync(join(f.root, 'report-4.json'));
    expect(f.run().status).toBe(1);
  });

  it('rejects duplicated, missing and unexpected test file coverage', () => {
    const f = fixture();
    f.reports[3].testResults[0].name = f.files[0].file;
    f.write();
    expect(f.run().status).toBe(1);
    f.reports[3].testResults[0].name = '/checkout/unexpected.test.ts';
    f.write();
    expect(f.run().status).toBe(1);
  });

  it('rejects inconsistent full-suite discovery and malformed evidence', () => {
    const f = fixture();
    writeFileSync(join(f.root, 'files-4.json'), JSON.stringify(f.files.slice(1)));
    expect(f.run().status).toBe(1);
    f.write();
    writeFileSync(join(f.root, 'report-4.json'), '{}');
    expect(f.run().status).toBe(1);
  });

  it.each(['success', 'numFailedTests', 'numFailedTestSuites', 'numPassedTests', 'testResults'])(
    'rejects unsuccessful or invalid report %s',
    (field) => {
      const f = fixture();
      const report = f.reports[2] as Record<string, unknown>;
      report[field] = field === 'success' ? false : field === 'testResults' ? [] : -1;
      f.write();
      expect(f.run().status).toBe(1);
    },
  );

  it('accepts real Vitest discovery and four JSON shard reports, including skipped files', () => {
    const f = fixture();
    const vitest = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url));
    symlinkSync(
      fileURLToPath(new URL('../../node_modules', import.meta.url)),
      join(f.root, 'node_modules'),
    );
    writeFileSync(
      join(f.root, 'vitest.config.mjs'),
      `import Sequencer from ${JSON.stringify(new URL('../ci-unit-sequencer.ts', import.meta.url).href)};
export default {test:{include:['**/*.test.js','**/*.test.ts'],sequence:{sequencer:Sequencer},setupFiles:[${JSON.stringify(fileURLToPath(new URL('../../tests/support/test-timeout-meta.ts', import.meta.url)))}]}};`,
    );
    for (let file = 1; file <= 4; file++)
      writeFileSync(
        join(f.root, `test-${file}.test.js`),
        "import { test, expect } from 'vitest'; for (let i=0; i<70; i++) test('case '+i, () => expect(i).toBe(i));\n",
      );
    for (const c of preparedConsumerCases) {
      mkdirSync(dirname(join(f.root, c.file)), { recursive: true });
      writeFileSync(
        join(f.root, c.file),
        "import {test} from 'vitest';test('dedicated owner',()=>{throw Error('must never run in Linux shards')});",
      );
    }
    writeFileSync(
      join(f.root, 'skipped.test.js'),
      "import { test } from 'vitest'; test.skip('intentional skip', () => {});\n",
    );
    function vitestRun(args: string[]) {
      const result = spawnSync(process.execPath, [vitest, ...args, '--maxWorkers=1'], {
        cwd: f.root,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: '--max-old-space-size=1024',
          MITZO_CI_PREPARED_CONSUMERS: '1',
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    vitestRun(['list', '--filesOnly', '--json=files-1.json']);
    for (let shard = 1; shard <= 4; shard++) {
      if (shard !== 1)
        copyFileSync(join(f.root, 'files-1.json'), join(f.root, `files-${shard}.json`));
      vitestRun([
        'run',
        `--shard=${shard}/4`,
        '--reporter=json',
        `--outputFile=report-${shard}.json`,
      ]);
    }
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('280 passed tests across 5 files');
  }, 20000);

  it('preserves the combined passed-test count floor', () => {
    const f = fixture();
    f.reports.forEach((report) => (report.numPassedTests = 50));
    f.write();
    expect(f.run().status).toBe(1);
  });
});

type Job = {
  needs?: string[];
  if?: string;
  strategy?: { 'fail-fast': boolean; matrix: { shard: number[] } };
  steps: { run?: string; uses?: string; with?: Record<string, unknown> }[];
};
const { jobs } = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  jobs: Record<string, Job>;
};
it('runs four complete unit shards after compile preflight and alongside remaining core validation', () => {
  expect(jobs.unit?.needs).toEqual(['preflight', 'frontend-build']);
  expect(jobs.unit?.strategy).toEqual({ 'fail-fast': false, matrix: { shard: [1, 2, 3, 4] } });
  const commands = jobs.unit?.steps.map((step) => step.run).join('\n');
  expect(commands).toContain('ci-build-output.py restore');
  expect(commands).not.toContain('npm run build');
  expect(commands!.indexOf('ci-build-output.py restore')).toBeLessThan(
    commands!.indexOf('--shard='),
  );
  expect(commands).toContain('vitest list --filesOnly');
  expect(commands).toContain('--shard=${{ matrix.shard }}/4');
  expect(commands).toContain('--reporter=json');
  // Failing unit tests must be readable as check annotations without job logs. The
  // failure report emits them from the JSON report, real failures first; workflow
  // commands printed by test output are not processed (ci-test-step.sh).
  expect(commands).toContain('bash scripts/ci-test-step.sh ci-failure-records/unit.log npm test');
  expect(commands).not.toContain('--reporter=github-actions');
  const steps = jobs.unit!.steps as (Job['steps'][number] & { id?: string; if?: string })[];
  const test = steps.findIndex((step) => step.id === 'test');
  const report = steps[test + 1];
  expect(report.if).toBe("${{ failure() && steps.test.outcome == 'failure' }}");
  expect(report.run).toContain('node scripts/ci-failure-report.mjs report');
  expect(report.run).toContain('--vitest unit-results/report-${{ matrix.shard }}.json');
  expect(report.run).toContain('--log ci-failure-records/unit.log');
  expect(report.run).not.toContain('--no-annotations');
  expect(steps[test + 2].uses).toMatch(/^actions\/upload-artifact@/);
  expect(steps[test + 2].with?.name).toBe(
    'ci-failure-report-linux-unit-${{ matrix.shard }}-${{ github.run_id }}-${{ github.run_attempt }}',
  );
  expect(jobs['unit-validation'].needs).toEqual(['core', 'unit']);
  expect(jobs['unit-validation'].if).toBe('always()');
  expect(
    jobs['unit-validation'].steps.some(
      (step) => step.run === 'node scripts/ci-unit-gate.mjs unit-results',
    ),
  ).toBe(true);
});

it('rejects missing transferred discovery and any duplicate execution in Linux', () => {
  const f = fixture();
  f.reports[0].testResults.push({ name: f.transferred[0].file, status: 'passed' });
  f.write();
  expect(f.run().status).toBe(1);
  f.reports[0].testResults.pop();
  f.write();
  for (let i = 1; i <= 4; i++)
    writeFileSync(join(f.root, `files-${i}.json`), JSON.stringify(f.files));
  expect(f.run().status).toBe(1);
});
