import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateDurationBudget,
  formatDurationAnnotation,
  formatDurationSummary,
  loadExemptions,
} from '../ci-unit-duration-budget.mjs';

type Assertion = {
  fullName: string;
  status: string;
  duration?: number;
  meta?: { timeoutMs?: number };
};
const report = (files: Record<string, Assertion[]>) => ({
  testResults: Object.entries(files).map(([name, assertionResults]) => ({
    name: '/runner/work/mitzo/' + name,
    assertionResults,
  })),
});
const passed = (fullName: string, duration: number, timeoutMs = 5000): Assertion => ({
  fullName,
  status: 'passed',
  duration,
  meta: { timeoutMs },
});
const none = { reasons: {}, entries: [] };
const evaluate = (reports: unknown[], exemptions: unknown) =>
  evaluateDurationBudget(reports, exemptions, { root: '/runner/work/mitzo/' });

describe('unit test duration budget', () => {
  it('holds each passed test to 40% of its own timeout and watches tests above 20%', () => {
    const result = evaluate(
      [
        report({
          'server/__tests__/a.test.ts': [
            passed('default over', 2001),
            passed('default at budget', 2000),
            passed('default watched', 1200),
            passed('default fast', 3),
            // A declared 30 s journey may take 12 s; past that it is near its deadline.
            passed('declared within', 11_000, 30_000),
            passed('declared over', 12_500, 30_000),
          ],
        }),
        report({
          'frontend/src/b.test.tsx': [
            { fullName: 'skipped', status: 'skipped' },
            { fullName: 'failed', status: 'failed', duration: 9000 },
          ],
        }),
      ],
      none,
    );
    expect(result.violations.map((test) => test.test)).toEqual(['declared over', 'default over']);
    expect(result.watch.map((test) => test.test)).toEqual([
      'default at budget',
      'declared within',
      'default watched',
    ]);
    expect(result.slowest[0]).toMatchObject({
      file: 'server/__tests__/a.test.ts',
      test: 'declared over',
      timeoutMs: 30_000,
    });
    expect(result.measured).toBe(6);
  });

  it('holds a disabled timeout to the default deadline and refuses missing timeout evidence', () => {
    const disabled = evaluate([report({ 'a/x.test.ts': [passed('no deadline', 2100, 0)] })], none);
    expect(disabled.violations.map((test) => test.timeoutMs)).toEqual([5000]);
    expect(() =>
      evaluate(
        [report({ 'a/x.test.ts': [{ fullName: 'unmeasured', status: 'passed', duration: 1 }] })],
        none,
      ),
    ).toThrow('Missing timeout evidence for a/x.test.ts › unmeasured');
  });

  it('budgets the largest share among same-named tests', () => {
    const result = evaluate(
      [report({ 'server/x.test.ts': [passed('each', 10), passed('each', 2500)] })],
      none,
    );
    expect(result.violations.map((test) => test.duration)).toEqual([2500]);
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
    expect(summary).toContain(
      '| 1 | 4000 ms | 5000 ms | 80% | `server/x.test.ts` › slow | process |',
    );
    expect(summary).toContain(
      '| 2 | 2100 ms | 5000 ms | 42% | `server/x.test.ts` › also slow | **over budget** |',
    );
    expect(summary).toContain('Stale exemptions');
    // Failures are readable as one check annotation without opening job logs.
    expect(formatDurationAnnotation(result)).toBe(
      '::error title=Unit test duration budget::2100 ms (42%25 of 5000 ms): server/x.test.ts › also slow%0Astale exemption: server/x.test.ts › gone',
    );
  });

  it('bounds the failure annotation and stays silent when the budget holds', () => {
    const many = Array.from({ length: 15 }, (_, i) => passed(`slow ${i} ${'x'.repeat(400)}`, 4000));
    const annotation = formatDurationAnnotation(evaluate([report({ 'a/x.test.ts': many })], none))!;
    const rows = annotation.split('%0A');
    expect(rows.at(-1)).toMatch(/^… and \d+ more in the job summary$/);
    expect(rows.length).toBeLessThanOrEqual(11);
    expect(annotation.length).toBeLessThan(4000);
    expect(
      formatDurationAnnotation(evaluate([report({ 'a/x.test.ts': [passed('ok', 1)] })], none)),
    ).toBeNull();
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
