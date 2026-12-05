import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUDGET_MS,
  WATCH_MS,
  evaluateDurationBudget,
  formatDurationAnnotation,
  formatDurationSummary,
  loadExemptions,
} from '../ci-unit-duration-budget.mjs';

type Assertion = { fullName: string; status: string; duration?: number };
const report = (files: Record<string, Assertion[]>) => ({
  testResults: Object.entries(files).map(([name, assertionResults]) => ({
    name: '/runner/work/mitzo/' + name,
    assertionResults,
  })),
});
const passed = (fullName: string, duration: number): Assertion => ({
  fullName,
  status: 'passed',
  duration,
});
const none = { reasons: {}, entries: [] };
const evaluate = (reports: unknown[], exemptions: unknown) =>
  evaluateDurationBudget(reports, exemptions, { root: '/runner/work/mitzo/' });

describe('unit test duration budget', () => {
  it('ranks passed tests by checkout-relative file and ignores skipped or failed durations', () => {
    const result = evaluate(
      [
        report({ 'server/__tests__/a.test.ts': [passed('fast', 3), passed('slow', 1500)] }),
        report({
          'frontend/src/b.test.tsx': [
            { fullName: 'skipped', status: 'skipped' },
            { fullName: 'failed', status: 'failed', duration: 9000 },
          ],
        }),
      ],
      none,
    );
    expect(result.slowest.map((test) => [test.file, test.test])).toEqual([
      ['server/__tests__/a.test.ts', 'slow'],
      ['server/__tests__/a.test.ts', 'fast'],
    ]);
    expect(result.violations).toEqual([]);
    expect(result.watch.map((test) => test.test)).toEqual(['slow']);
  });

  it('budgets the slowest of same-named tests and only at strictly more than the budget', () => {
    const result = evaluate(
      [
        report({
          'server/x.test.ts': [passed('each', 10), passed('each', BUDGET_MS + 1)],
          'server/y.test.ts': [passed('edge', BUDGET_MS)],
        }),
      ],
      none,
    );
    expect(result.violations.map((test) => [test.test, test.duration])).toEqual([
      ['each', BUDGET_MS + 1],
    ]);
  });

  it('exempts only the exact named test, keeps it in the summary and reports stale entries', () => {
    const exemptions = {
      reasons: { process: 'Spawns a real child process to prove its exit path.' },
      entries: [
        { file: 'server/x.test.ts', test: 'slow', reason: 'process' },
        { file: 'server/x.test.ts', test: 'gone', reason: 'process' },
      ],
    };
    const result = evaluate(
      [report({ 'server/x.test.ts': [passed('slow', 4000), passed('also slow', 2100)] })],
      exemptions,
    );
    expect(result.violations.map((test) => test.test)).toEqual(['also slow']);
    expect(result.stale.map((entry) => entry.test)).toEqual(['gone']);
    const summary = formatDurationSummary(result);
    expect(summary).toContain('| 1 | 4000 ms | `server/x.test.ts` › slow | process |');
    expect(summary).toContain('| 2 | 2100 ms | `server/x.test.ts` › also slow | **over budget** |');
    expect(summary).toContain('Stale exemptions');
    // Failures are readable as one check annotation without opening job logs.
    expect(formatDurationAnnotation(result)).toBe(
      '::error title=Unit test duration budget::2100 ms over budget: server/x.test.ts › also slow%0Astale exemption: server/x.test.ts › gone',
    );
  });

  it('caps the failure annotation and stays silent when the budget holds', () => {
    const many = Array.from({ length: 45 }, (_, i) => passed(`slow ${i}`, BUDGET_MS + 1));
    const annotation = formatDurationAnnotation(evaluate([report({ 'a/x.test.ts': many })], none));
    expect(annotation?.split('%0A')).toHaveLength(41);
    expect(annotation).toMatch(/… and 5 more$/);
    expect(
      formatDurationAnnotation(evaluate([report({ 'a/x.test.ts': [passed('ok', 1)] })], none)),
    ).toBeNull();
  });

  it('lists tests approaching the budget without failing them', () => {
    const result = evaluate(
      [report({ 'a/x.test.ts': [passed('near', WATCH_MS + 1)], 'b/y.test.ts': [passed('ok', 1)] })],
      none,
    );
    expect(result.violations).toEqual([]);
    expect(formatDurationSummary(result)).toContain(
      '1 unexempted tests between 1000 ms and the budget',
    );
  });

  const roots: string[] = [];
  afterEach(() =>
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })),
  );
  function exemptionsFile(content: unknown) {
    const root = mkdtempSync(join(tmpdir(), 'duration-exemptions-'));
    roots.push(root);
    writeFileSync(join(root, 'e.json'), JSON.stringify(content));
    return join(root, 'e.json');
  }

  it.each([
    ['missing arrays', {}],
    ['unwritten reason', { reasons: { r: 'slow' }, exemptions: [] }],
    ['unknown reason', { reasons: {}, exemptions: [{ file: 'a', test: 'b', reason: 'r' }] }],
    [
      'duplicate entry',
      {
        reasons: { r: 'Spawns a real child process to prove its exit path.' },
        exemptions: [
          { file: 'a', test: 'b', reason: 'r' },
          { file: 'a', test: 'b', reason: 'r' },
        ],
      },
    ],
  ])('rejects an exemptions file with %s', (_, content) => {
    expect(() => loadExemptions(exemptionsFile(content))).toThrow();
  });

  it('loads the repository exemptions file', () => {
    expect(() => loadExemptions()).not.toThrow();
  });
});
