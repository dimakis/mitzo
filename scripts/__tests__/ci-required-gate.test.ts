import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';
import {
  parseSupplementalShardArgs,
  selectSupplementalShard,
} from '../../tests/integration/telos-s9/integrated-candidate/supplemental-shards.mjs';
const workflow = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  on: Record<string, { types?: string[] }>;
  jobs: Record<
    string,
    {
      needs?: string[];
      if?: string;
      strategy?: { 'fail-fast': boolean; matrix: { shard: number[] } };
      steps: Array<{ name?: string; run?: string; if?: string }>;
    }
  >;
};
it('validates PR candidates, admits ready drafts and revalidates every merge to main', () => {
  expect(workflow.on).toEqual({
    push: { branches: ['main'] },
    pull_request: { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] },
  });
});
const selection = JSON.parse(
  readFileSync(
    'tests/integration/telos-s9/integrated-candidate/closed-supplemental-selection.json',
    'utf8',
  ),
);
function fixture(
  native = 'true',
  prepared = 'true',
  ordinary = 'true',
  draft = 'false',
  ordinaryMacos = ordinary,
) {
  return Object.fromEntries(
    [
      'changes',
      'preflight',
      'frontend-build',
      'core',
      'unit-validation',
      'ordinary-journey',
      'joined-validation',
      'ordinary-supplemental',
      'browser-validation',
      'native',
      'prepared-consumer-validation',
    ].map((name) => [
      name,
      {
        result:
          (name === 'native' && native === 'false') ||
          (name === 'ordinary-supplemental' && ordinary === 'false') ||
          (name === 'ordinary-journey' && ordinaryMacos === 'false')
            ? 'skipped'
            : 'success',
        ...(name === 'changes'
          ? {
              outputs: {
                browser: draft === 'true' ? 'false' : 'true',
                native,
                prepared,
                ordinary,
                ordinary_macos: ordinaryMacos,
                draft,
              },
            }
          : {}),
      },
    ]),
  );
}
function run(needs: unknown) {
  return spawnSync(process.execPath, ['scripts/ci-required-gate.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, CI_REQUIRED_NEEDS: JSON.stringify(needs) },
  });
}
it('waits for preflight and keeps ci required across every selected owner result', () => {
  expect(workflow.jobs.core.needs).toEqual(['preflight', 'frontend-build']);
  expect(workflow.jobs.ci.if).toBe('always()');
  expect(workflow.jobs.ci.needs).toEqual([
    'changes',
    'preflight',
    'frontend-build',
    'core',
    'ordinary-journey',
    'joined-validation',
    'ordinary-supplemental',
    'browser-validation',
    'native',
    'unit-validation',
    'prepared-consumer-validation',
  ]);
  expect(workflow.jobs.ci.steps.some((s) => s.run === 'node scripts/ci-required-gate.mjs')).toBe(
    true,
  );
  expect(workflow.jobs['ordinary-supplemental'].strategy?.['fail-fast']).toBe(false);
  expect(workflow.jobs['ordinary-supplemental'].strategy?.matrix.shard).toEqual([1, 2]);
  expect(
    workflow.jobs['ordinary-joined'].steps.some(
      (s) =>
        s.run ===
        'node tests/integration/telos-s9/integrated-candidate/run-joined-ci.mjs --shard=${{ matrix.shard }}/3',
    ),
  ).toBe(true);
});
it('accepts successful mandatory owners with either explicit native selection', () => {
  expect(run(fixture('true')).status).toBe(0);
  expect(run(fixture('false')).status).toBe(0);
});
it.each(['failure', 'cancelled', 'skipped', ''])(
  'rejects any missing or unsuccessful required owner: %s',
  (result) => {
    for (const name of [
      'changes',
      'preflight',
      'frontend-build',
      'core',
      'unit-validation',
      'ordinary-journey',
      'joined-validation',
      'ordinary-supplemental',
      'browser-validation',
    ]) {
      const needs = fixture();
      needs[name].result = result;
      expect(run(needs).status).toBe(1);
    }
  },
);
it('rejects unknown selections and native outcomes that contradict the selected coverage', () => {
  for (const selected of ['true', 'false', '', 'unknown'])
    for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
      const needs = fixture(selected);
      needs.native.result = result;
      expect(run(needs).status).toBe(
        (selected === 'true' && result === 'success') ||
          (selected === 'false' && result === 'skipped')
          ? 0
          : 1,
      );
    }
  expect(run({}).status).toBe(1);
});
it('executes the unchanged full selection or an exact once-only 8+9 partition', () => {
  expect(selectSupplementalShard(selection.cases, undefined)).toBe(selection.cases);
  const first = selectSupplementalShard(selection.cases, '1/2'),
    second = selectSupplementalShard(selection.cases, '2/2');
  expect([first.length, second.length]).toEqual([8, 9]);
  expect([...first, ...second].map((c) => c.name).sort()).toEqual(
    selection.cases.map((c: { name: string }) => c.name).sort(),
  );
  expect(new Set([...first, ...second]).size).toBe(17);
  expect(() => selectSupplementalShard(selection.cases.slice(1), '1/2')).toThrow(/exactly one/);
  expect(() =>
    selectSupplementalShard([...selection.cases.slice(1), selection.cases[1]], '1/2'),
  ).toThrow(/exactly one/);
  expect(() => selectSupplementalShard(selection.cases, '1/3')).toThrow();
});
it('cannot silently skip coverage using invalid shard arguments', () => {
  expect(parseSupplementalShardArgs([])).toBeUndefined();
  expect(parseSupplementalShardArgs(['--shard=1/2'])).toBe('1/2');
  expect(parseSupplementalShardArgs(['--shard=2/2'])).toBe('2/2');
  for (const args of [
    ['--shard=1/3'],
    ['--shard=0/2'],
    ['--shard=3/2'],
    ['--shard=1/2', 'extra'],
    ['--skip'],
  ])
    expect(() => parseSupplementalShardArgs(args)).toThrow();
});

it('rejects omitted unit completeness even when every upstream owner succeeds', () => {
  const needs = fixture();
  delete needs['unit-validation'];
  expect(run(needs).status).toBe(1);
});

it('requires the selected prepared consumer owner and rejects unknown or contradictory selection', () => {
  for (const selected of ['true', 'false', '', 'unknown'])
    for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
      const needs = fixture('true', selected);
      needs['prepared-consumer-validation'].result = result;
      expect(run(needs).status).toBe(
        (selected === 'true' && result === 'success') ||
          (selected === 'false' && result === 'success')
          ? 0
          : 1,
      );
    }
  const needs = fixture();
  delete needs['prepared-consumer-validation'];
  expect(run(needs).status).toBe(1);
});
it('runs the transferred owner offline on Linux with retained structured proof and a finite job bound', () => {
  const job = workflow.jobs['prepared-consumers'];
  expect(job).toBeDefined();
  const value = job as typeof job & {
    'runs-on': string;
    'timeout-minutes': number;
    env: Record<string, string>;
  };
  expect(value['runs-on']).toBe('ubuntu-24.04');
  expect(value['timeout-minutes']).toBe(40);
  expect(value.env.NODE_OPTIONS).toBe('--max-old-space-size=1024');
  expect(job.if).toContain("needs.changes.outputs.prepared == 'true'");
  expect(
    job.steps.some((s) => s.run === 'node scripts/ci-prepared-consumers.mjs ${{ matrix.group }}'),
  ).toBe(true);
  const units = workflow.jobs.unit as typeof job & { env: Record<string, string> };
  expect(units.env.MITZO_CI_PREPARED_CONSUMERS).toBe('1');
  const uploads = job.steps as Array<{ uses?: string; if?: string; with?: Record<string, string> }>;
  expect(uploads.find((s) => s.uses === 'actions/upload-artifact@v7')).toMatchObject({
    if: '${{ always() }}',
    with: { path: 'test-results/prepared-consumers/', 'if-no-files-found': 'error' },
  });
});

it('restores portable prerequisites without repeating package compilation or iOS Vite builds on macOS', () => {
  for (const name of [
    'native',
    'ordinary-journey',
    'ordinary-joined',
    'ordinary-supplemental',
    'prepared-consumers',
  ]) {
    const job = workflow.jobs[name];
    expect(
      job.steps.some((s) =>
        s.run?.includes('npx tsc -b packages/protocol packages/harness packages/client'),
      ),
    ).toBe(false);
    expect(
      job.steps.some((s) => (s as { uses?: string }).uses === './.github/actions/ci-workspace'),
    ).toBe(true);
  }
  expect(workflow.jobs.native.needs).toContain('frontend-build');
  expect(workflow.jobs.native.steps.some((s) => s.run?.includes('npm run build:ios'))).toBe(false);
  expect(
    workflow.jobs.native.steps.some((s) =>
      s.run?.includes('CAPACITOR_WEB_DIR=dist-ios npx cap sync ios'),
    ),
  ).toBe(true);
  const frontend = workflow.jobs['frontend-build'];
  expect(
    frontend.steps.some((s) => s.run?.includes('vite build --mode ios --outDir dist-ios')),
  ).toBe(true);
});

it('accepts explicitly unselected ordinary owners only with a successful selector and joined gate', () => {
  const needs = fixture('false', 'false', 'false');
  expect(run(needs).status).toBe(0);
  for (const owner of ['ordinary-journey', 'ordinary-supplemental']) {
    needs[owner].result = 'success';
    expect(run(needs).status).toBe(1);
    needs[owner].result = 'skipped';
  }
  needs['joined-validation'].result = 'skipped';
  expect(run(needs).status).toBe(1);
});

it('rejects missing or invalid ordinary selection even when all statuses are successful', () => {
  for (const selected of ['', 'unknown', undefined, false, true]) {
    const needs = fixture();
    Object.assign(needs.changes.outputs!, { ordinary: selected });
    expect(run(needs).status).toBe(1);
  }
});

it.each(['ordinary-journey', 'ordinary-supplemental'])(
  'checks all selected and unselected ordinary outcomes for %s',
  (owner) => {
    for (const selected of ['true', 'false'])
      for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
        const needs = fixture('true', 'true', selected);
        needs[owner].result = result;
        expect(run(needs).status).toBe(
          result === (selected === 'true' ? 'success' : 'skipped') ? 0 : 1,
        );
      }
  },
);

it('validates the cheap owners of a draft run and then fails ci by design so it can never be merged', () => {
  const result = run(fixture('false', 'false', 'false', 'true'));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Draft PR: cheap checks passed');
});

it.each(['browser', 'native', 'prepared', 'ordinary'])(
  'rejects a draft selection that claims %s coverage was still selected',
  (owner) => {
    const needs = fixture('false', 'false', 'false', 'true');
    needs.changes.outputs![owner] = 'true';
    const result = run(needs);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('inconsistent with selected owners');
  },
);

it('rejects missing or invalid draft selection', () => {
  for (const draft of ['', 'unknown', undefined, true, false]) {
    const needs = fixture();
    Object.assign(needs.changes.outputs!, { draft });
    expect(run(needs).status).toBe(1);
  }
});

it.each(['core', 'unit-validation', 'preflight', 'frontend-build'])(
  'reports a failed cheap %s owner on a draft before the draft verdict',
  (owner) => {
    const needs = fixture('false', 'false', 'false', 'true');
    needs[owner].result = 'failure';
    const result = run(needs);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Required CI owner incomplete: ' + owner);
    expect(result.stderr).not.toContain('Draft PR');
  },
);

it('requires the full selected owner set for a ready PR', () => {
  const needs = fixture();
  for (const owner of ['native', 'ordinary-journey', 'ordinary-supplemental']) {
    needs[owner].result = 'skipped';
    expect(run(needs).status).toBe(1);
    needs[owner].result = 'success';
  }
  expect(run(needs).status).toBe(0);
});

it('gives the ci job no draft bypass and no extra token scope', () => {
  const job = workflow.jobs.ci as (typeof workflow.jobs)['ci'] & {
    permissions: Record<string, string>;
  };
  expect(job.permissions).toEqual({ contents: 'read' });
  expect(job.steps.map((s) => s.run ?? (s as { uses?: string }).uses)).toEqual([
    'actions/checkout@v7',
    'node scripts/ci-required-gate.mjs',
  ]);
});

it('accepts a pre-landing run whose macOS ordinary owner is deferred while Linux journeys pass', () => {
  const needs = fixture('false', 'true', 'true', 'false', 'false');
  expect(needs['ordinary-journey'].result).toBe('skipped');
  expect(needs['ordinary-supplemental'].result).toBe('success');
  expect(run(needs).status).toBe(0);
});
it('requires the macOS ordinary owner exactly when it is selected', () => {
  for (const selected of ['true', 'false', '', 'unknown'])
    for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
      const needs = fixture('true', 'true', 'true', 'false', selected);
      needs['ordinary-journey'].result = result;
      expect(run(needs).status).toBe(
        (selected === 'true' && result === 'success') ||
          (selected === 'false' && result === 'skipped')
          ? 0
          : 1,
      );
    }
});
it('rejects a macOS ordinary selection without the ordinary owner, and in a draft', () => {
  expect(run(fixture('true', 'true', 'false', 'false', 'true')).status).toBe(1);
  const draft = fixture('false', 'false', 'false', 'true', 'true');
  draft['ordinary-journey'].result = 'success';
  expect(run(draft).status).toBe(1);
});
