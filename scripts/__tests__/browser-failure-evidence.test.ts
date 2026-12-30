import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';

// Inspect config metadata without admitting a browser run. Host admission has
// separate tests; this file never launches a browser or changes sandbox markers.
vi.mock('../../tests/support/playwright-host', () => ({ assertPlaywrightHost: vi.fn() }));
import browser from '../../playwright.config.js';
import offline from '../../playwright.offline.config.js';

type Step = {
  id?: string;
  run?: string;
  uses?: string;
  if?: string;
  with?: Record<string, unknown>;
};
const workflow = load(
  readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
) as {
  jobs: Record<
    string,
    {
      steps: Step[];
      permissions: Record<string, string>;
      needs: string | string[];
      if?: string;
      'runs-on': string;
      'timeout-minutes': number;
      strategy?: {
        matrix: {
          include: { project: string; browser: string; shard: number; shards: number }[];
        };
        'fail-fast': boolean;
      };
    }
  >;
};

describe('browser failure evidence', () => {
  it('prepares each offline project engine while retaining both interaction engines', () => {
    const projects = offline.projects!.filter((p) => !p.name!.startsWith('browser-startup-'));
    const installs = workflow.jobs.offline.strategy?.matrix.include ?? [];
    expect([...new Set(installs.map((entry) => entry.project))]).toEqual(
      projects.map((p) => p.name),
    );
    for (const entry of installs) {
      const project = projects.find((project) => project.name === entry.project)!;
      expect(entry.browser).toBe(
        project.use?.browserName ?? project.use?.defaultBrowserType ?? 'chromium',
      );
    }
    expect(
      workflow.jobs.offline.steps.find((step) => step.uses === './.github/actions/ci-playwright')
        ?.with?.browsers,
    ).toBe('${{ matrix.browser }}');
    expect(
      workflow.jobs.browser.steps.find((step) => step.uses === './.github/actions/ci-playwright')
        ?.with?.browsers,
    ).toBe('webkit chromium');
  });

  it('isolates suite output and HTML reports so a later run cannot erase earlier failure evidence', () => {
    expect(browser.outputDir).toBe('test-results/browser');
    expect(offline.outputDir).toBe('test-results/offline');
    for (const [config, directory] of [
      [browser, 'browser'],
      [offline, 'offline'],
    ] as const) {
      expect(config.use?.trace).toBe('retain-on-failure');
      expect(config.use?.screenshot).toBe('only-on-failure');
      expect(config.reporter).toContainEqual([
        'html',
        { outputFolder: `playwright-report/${directory}`, open: 'never' },
      ]);
      expect(config.retries ?? 0).toBe(0);
      expect(config.reporter).toContainEqual(['./scripts/ci-browser-failure-reporter.mjs']);
    }
  });

  it.each([
    [
      'browser',
      'browser-tests',
      'bash scripts/ci-browser-container.sh node scripts/ci-browser-run.mjs test:browser',
    ],
    [
      'offline',
      'offline-tests',
      'bash scripts/ci-browser-container.sh node scripts/ci-browser-run.mjs test:ui:ci:prebuilt --project=${{ matrix.project }} --shard=${{ matrix.shard }}/${{ matrix.shards }}',
    ],
  ])(
    'uploads %s failure evidence immediately after its suite and keeps rerun attempts separate',
    (suite, id, command) => {
      const steps = workflow.jobs[suite].steps;
      const index = steps.findIndex((step) => step.run === command);
      expect(index).toBeGreaterThan(-1);
      expect(steps[index].id).toBe(id);
      const upload = steps[index + 1];
      expect(upload.uses).toMatch(/^actions\/upload-artifact@/);
      expect(upload.if).toBe(`\${{ always() && steps.${id}.outcome != 'success' }}`);
      expect(String(upload.with?.path).trim().split(/\s+/)).toEqual([
        `test-results/${suite}/`,
        `playwright-report/${suite}/`,
        `test-results/browser-diagnostics/`,
      ]);
      expect(upload.with?.name).toBe(
        `playwright-${suite}-failure-${suite === 'offline' ? '${{ matrix.project }}-shard-${{ matrix.shard }}-' : ''}\${{ github.run_id }}-\${{ github.run_attempt }}`,
      );
      expect(upload.with?.['retention-days']).toBe(7);
      expect(upload.with?.['if-no-files-found']).toBe('warn');
      expect(upload.with?.['include-hidden-files']).not.toBe(true);
      expect(steps[index]['continue-on-error' as keyof Step]).toBeUndefined();
    },
  );

  it('runs suites independently after compile preflight and keeps every configured layout project', () => {
    expect(workflow.jobs.browser.needs).toEqual(['changes', 'preflight']);
    expect(workflow.jobs.offline.needs).toEqual(['changes', 'preflight', 'frontend-build']);
    expect(workflow.jobs.offline.if).toContain("needs['frontend-build'].result == 'success'");
    expect(workflow.jobs.browser.if).not.toContain('frontend-build');
    expect(workflow.jobs.offline.strategy?.['fail-fast']).toBe(false);
    const projects = offline.projects!.filter((p) => !p.name!.startsWith('browser-startup-'));
    const matrix = workflow.jobs.offline.strategy!.matrix;
    expect(Object.keys(matrix)).toEqual(['include']);
    expect([...new Set(matrix.include.map((entry) => entry.project))]).toEqual(
      projects.map((p) => p.name),
    );
    for (const project of projects) {
      const entries = matrix.include.filter((entry) => entry.project === project.name);
      const count = project.name === 'mobile-webkit' ? 4 : 3;
      expect(entries.map((entry) => entry.shard).sort((a, b) => a - b)).toEqual(
        Array.from({ length: count }, (_, index) => index + 1),
      );
      expect(entries.every((entry) => entry.shards === count)).toBe(true);
    }
    expect(offline.workers).toBe(1);
    for (const job of ['browser', 'offline']) {
      expect(workflow.jobs[job]['runs-on']).toBe('ubuntu-24.04');
      // 20 minutes of tests plus the browser image step's extra 7 (8 -> 15 min)
      // for a slow MCR pull; see scripts/ci-browser-container.sh.
      expect(workflow.jobs[job]['timeout-minutes']).toBe(27);
    }
    for (const job of ['browser', 'offline', 'browser-validation']) {
      expect(workflow.jobs[job].permissions).toEqual({ contents: 'read' });
    }
    const gate = workflow.jobs['browser-validation'];
    expect(gate.needs).toEqual(['changes', 'browser', 'offline']);
    expect(gate.if).toBe('always()');
    expect(gate.steps.some((step) => step.run === 'node scripts/ci-browser-gate.mjs')).toBe(true);
    for (const step of workflow.jobs.offline.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    )) {
      expect(step.with?.name).toContain('${{ matrix.project }}');
      expect(step.with?.name).toContain('shard-${{ matrix.shard }}');
    }
  });
});
