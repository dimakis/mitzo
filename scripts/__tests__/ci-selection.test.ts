import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { isLandingCandidate, selectCiJobs } from '../ci-selection.mjs';

const none = {
  browser: false,
  native: false,
  native_build: false,
  prepared: false,
  ordinary: false,
  ordinary_macos: false,
};
const every = {
  browser: true,
  native: true,
  native_build: true,
  prepared: true,
  ordinary: true,
  ordinary_macos: true,
};

it.each(['AGENTS.md', 'CLAUDE.md', 'skills/land-pr/SKILL.md', '.cursor/rules/ci-discipline.mdc'])(
  'selects composed authority coverage without unrelated browser/native builds: %s',
  (filename) => {
    expect(selectCiJobs({ eventName: 'pull_request', files: [{ filename }] })).toEqual({
      browser: false,
      native: false,
      native_build: false,
      prepared: true,
      ordinary: true,
      ordinary_macos: true,
    });
  },
);

it('retains dependent coverage when a rename crosses the prose boundary', () => {
  expect(
    selectCiJobs({
      eventName: 'pull_request',
      files: [{ filename: 'skills/land-pr/SKILL.md', previous_filename: 'frontend/src/api.ts' }],
    }),
  ).toEqual({
    browser: true,
    native: false,
    native_build: false,
    prepared: true,
    ordinary: true,
    ordinary_macos: true,
  });
});

describe('CI job selection', () => {
  it('keeps all jobs for main and unknown or incomplete change lists', () => {
    for (const input of [
      { eventName: 'push', files: [{ filename: 'README.md' }] },
      { eventName: 'pull_request', files: [] },
      { eventName: 'pull_request', files: [{ filename: 'future/build.config' }] },
      { eventName: 'pull_request', files: [{ filename: 'README.md' }], complete: false },
    ]) {
      expect(selectCiJobs(input)).toEqual({
        browser: true,
        native: true,
        native_build: true,
        prepared: true,
        ordinary: true,
        ordinary_macos: true,
      });
    }
  });

  it.each([
    ['README.md', false, false],
    ['docs/onboarding.md', false, false],
    ['server/app.ts', true, false],
    ['frontend/src/pages/Connections.tsx', true, false],
    ['frontend/ios/MitzoShared/Sources/Client.swift', false, true],
    ['packages/protocol/src/index.ts', true, true],
    ['tests/browser/connections.spec.ts', true, false],
    ['package-lock.json', true, true],
    ['scripts/build-ios.sh', true, true],
    ['skills/land-pr/scripts/check.sh', true, true],
    ['.cursor/rules/helper.js', true, true],
    ['.github/workflows/ci.yml', true, true],
    ['docs/spikes/openshell-codex/knowledge-write-scope.c', true, true],
  ])('selects dependent jobs for %s', (filename, browser, native) => {
    const ordinary = ![
      'README.md',
      'docs/onboarding.md',
      'frontend/ios/MitzoShared/Sources/Client.swift',
    ].includes(filename);
    expect(selectCiJobs({ eventName: 'pull_request', files: [{ filename }] })).toEqual({
      browser,
      native,
      native_build: native,
      prepared: browser,
      ordinary,
      ordinary_macos: ordinary,
    });
  });

  it('includes deleted and previous renamed paths', () => {
    expect(
      selectCiJobs({
        eventName: 'pull_request',
        files: [
          { filename: 'docs/moved.md', previous_filename: 'frontend/ios/Old.swift' },
          { filename: 'tests/browser/removed.spec.ts', status: 'removed' },
        ],
      }),
    ).toEqual({
      browser: true,
      native: true,
      native_build: true,
      prepared: true,
      ordinary: true,
      ordinary_macos: true,
    });
  });
});

it('fails closed on malformed diff entries rather than omitting the composed owner', () => {
  for (const filename of ['', undefined])
    expect(selectCiJobs({ eventName: 'pull_request', files: [{ filename }] })).toEqual({
      browser: true,
      native: true,
      native_build: true,
      prepared: true,
      ordinary: true,
      ordinary_macos: true,
    });
});

it('does not admit executable or proof documentation as unrelated prose', () => {
  for (const filename of [
    'docs/spikes/openshell-codex/runtime.md',
    'docs/evidence/telos-s9/acceptance.md',
    'docs/evidence/new-proof.json',
  ])
    expect(selectCiJobs({ eventName: 'pull_request', files: [{ filename }] })).toEqual({
      browser: true,
      native: true,
      native_build: true,
      prepared: true,
      ordinary: true,
      ordinary_macos: true,
    });
});

it('requires the ordinary owner for any changed dependency across the complete PR', () => {
  expect(
    selectCiJobs({
      eventName: 'pull_request',
      files: [{ filename: 'docs/onboarding.md' }, { filename: 'server/codex-conversation.ts' }],
    }).ordinary,
  ).toBe(true);
  expect(
    selectCiJobs({
      eventName: 'pull_request',
      files: [
        {
          filename: 'docs/moved.md',
          previous_filename: 'server/old-runtime.ts',
          status: 'renamed',
        },
      ],
    }).ordinary,
  ).toBe(true);
  expect(
    selectCiJobs({
      eventName: 'pull_request',
      files: [
        {
          filename: 'tests/integration/telos-s9/integrated-candidate/removed.ts',
          status: 'removed',
        },
      ],
    }).ordinary,
  ).toBe(true);
});

it('fails closed on malformed filenames and previous rename paths', () => {
  for (const files of [
    null,
    {},
    [null],
    [{ filename: '/docs/readme.md' }],
    [{ filename: 'docs/../server/runtime.md' }],
    [{ filename: 'docs/readme.md', previous_filename: 1 }],
    [{ filename: 'docs/readme.md', previous_filename: '' }],
  ])
    expect(selectCiJobs({ eventName: 'pull_request', files })).toEqual({
      browser: true,
      native: true,
      native_build: true,
      prepared: true,
      ordinary: true,
      ordinary_macos: true,
    });
});

it('keeps an iOS-only change in its native build owner without the unrelated server journey matrix', () => {
  expect(
    selectCiJobs({
      eventName: 'pull_request',
      files: [{ filename: 'frontend/ios/App/App/NotificationBridge.swift' }],
    }),
  ).toEqual({
    browser: false,
    native: true,
    native_build: true,
    prepared: false,
    ordinary: false,
    ordinary_macos: false,
  });
  expect(
    selectCiJobs({
      eventName: 'pull_request',
      files: [
        { filename: 'frontend/ios/App/App/NotificationBridge.swift' },
        { filename: 'packages/protocol/src/index.ts' },
      ],
    }),
  ).toEqual({
    browser: true,
    native: true,
    native_build: true,
    prepared: true,
    ordinary: true,
    ordinary_macos: true,
  });
});

describe('draft pull requests', () => {
  it('run only the cheap owners whatever the diff touches', () => {
    for (const files of [
      [{ filename: 'server/app.ts' }],
      [{ filename: 'frontend/ios/App/App/NotificationBridge.swift' }],
      [{ filename: '.github/workflows/ci.yml' }],
      [],
    ])
      for (const complete of [true, false])
        expect(selectCiJobs({ eventName: 'pull_request', files, complete, draft: true })).toEqual(
          none,
        );
  });

  it('run the full selection once ready, and only a strict true counts as draft', () => {
    const files = [{ filename: 'server/app.ts' }];
    for (const draft of [false, undefined, 'true', 1, null])
      expect(selectCiJobs({ eventName: 'pull_request', files, draft })).toEqual({
        browser: true,
        native: false,
        native_build: false,
        prepared: true,
        ordinary: true,
        ordinary_macos: true,
      });
  });

  it('never reduce coverage for a push to main', () => {
    expect(
      selectCiJobs({ eventName: 'push', files: [{ filename: 'README.md' }], draft: true }),
    ).toEqual(every);
  });
});

describe('draft selection in the workflow', () => {
  const workflow = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
    jobs: Record<
      string,
      {
        outputs?: Record<string, string>;
        if?: string;
        steps: Array<{ id?: string; with?: { script?: string } }>;
      }
    >;
  };
  const script = workflow.jobs.changes.steps.find((s) => s.id === 'select')!.with!.script!;

  it('publishes the draft decision beside the owner selection', () => {
    expect(workflow.jobs.changes.outputs?.draft).toBe('${{ steps.select.outputs.draft }}');
    expect(script).toContain("core.setOutput('draft', String(draft));");
    expect(script).toContain(
      'selectCiJobs({ eventName: context.eventName, files, complete, draft, landing })',
    );
  });

  it('requires both the event payload and the live PR to say draft', () => {
    expect(script).toContain('context.payload.pull_request?.draft === true');
    expect(script).toContain('github.rest.pulls.get');
    expect(script).toContain('draft = live.draft === true;');
    expect(script).toContain('let draft = false;');
  });

  it.each([
    'browser',
    'offline',
    'native',
    'ordinary-journey',
    'ordinary-joined',
    'ordinary-supplemental',
    'prepared-consumers',
  ])('%s is gated by a selection output that drafts force off', (name) => {
    expect(workflow.jobs[name].if).toMatch(
      /needs\.changes\.outputs\.(browser|native|prepared|ordinary|ordinary_macos) == 'true'/,
    );
  });

  it.each(['preflight', 'frontend-build', 'core', 'unit'])(
    '%s stays independent of draft selection',
    (name) => {
      expect(workflow.jobs[name].if ?? '').not.toMatch(/needs\.changes\.outputs/);
    },
  );
});

describe('macOS owners run only for a landing candidate', () => {
  it('treats a push, a landing label or a head containing current main as landing', () => {
    expect(isLandingCandidate({ eventName: 'push' })).toBe(true);
    expect(
      isLandingCandidate({ eventName: 'pull_request', labels: ['landing'], behindBy: 7 }),
    ).toBe(true);
    expect(isLandingCandidate({ eventName: 'pull_request', labels: [], behindBy: 0 })).toBe(true);
  });

  it('defers macOS only for a PR head known to be behind main', () => {
    expect(isLandingCandidate({ eventName: 'pull_request', labels: ['other'], behindBy: 3 })).toBe(
      false,
    );
  });

  it.each([undefined, null, NaN, -1, 1.5, '0', '2'])(
    'fails safe to landing when the comparison is unknown: %s',
    (behindBy) => {
      expect(isLandingCandidate({ eventName: 'pull_request', labels: [], behindBy })).toBe(true);
    },
  );

  it('fails safe to landing when the labels could not be read', () => {
    for (const labels of [undefined, null, 'landing', {}])
      expect(isLandingCandidate({ eventName: 'pull_request', labels, behindBy: 2 })).toBe(true);
  });

  it('ignores malformed label entries rather than trusting them', () => {
    for (const labels of [[{ name: 'landing' }], [1], [null], ['Landing']])
      expect(isLandingCandidate({ eventName: 'pull_request', labels, behindBy: 2 })).toBe(false);
  });

  it('keeps the Linux iOS-mode build on the diff while deferring macOS native', () => {
    const files = [{ filename: 'frontend/ios/App/App/NotificationBridge.swift' }];
    expect(selectCiJobs({ eventName: 'pull_request', files, landing: false })).toMatchObject({
      native: false,
      native_build: true,
    });
    expect(
      selectCiJobs({
        eventName: 'pull_request',
        files: [{ filename: 'README.md' }],
        landing: false,
      }).native_build,
    ).toBe(false);
  });

  it('defers Native Swift and the macOS ordinary owners, but not their Linux peers', () => {
    expect(
      selectCiJobs({
        eventName: 'pull_request',
        files: [{ filename: 'packages/protocol/src/index.ts' }],
        landing: false,
      }),
    ).toEqual({
      browser: true,
      native: false,
      native_build: true,
      prepared: true,
      ordinary: true,
      ordinary_macos: false,
    });
    // Unknown or incomplete diffs still select every Linux owner.
    expect(
      selectCiJobs({
        eventName: 'pull_request',
        files: [{ filename: 'server/app.ts' }],
        complete: false,
        landing: false,
      }),
    ).toEqual({
      browser: true,
      native: false,
      native_build: true,
      prepared: true,
      ordinary: true,
      ordinary_macos: false,
    });
  });

  it('runs every selected macOS owner for a landing candidate', () => {
    expect(
      selectCiJobs({
        eventName: 'pull_request',
        files: [{ filename: 'packages/protocol/src/index.ts' }],
        landing: true,
      }),
    ).toEqual(every);
    // The diff still decides: a prose-only PR skips them even at landing.
    expect(
      selectCiJobs({
        eventName: 'pull_request',
        files: [{ filename: 'README.md' }],
        landing: true,
      }),
    ).toEqual(none);
  });

  it('only a strict false defers, and a push to main never does', () => {
    const files = [{ filename: 'packages/protocol/src/index.ts' }];
    for (const landing of [undefined, null, 'false', 0, true])
      expect(selectCiJobs({ eventName: 'pull_request', files, landing })).toEqual(every);
    expect(selectCiJobs({ eventName: 'push', files, landing: false })).toEqual(every);
  });
});

describe('landing selection in the workflow', () => {
  const workflow = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
    on: Record<string, { types?: string[] }>;
    jobs: Record<
      string,
      {
        outputs?: Record<string, string>;
        if?: string;
        steps: Array<{ id?: string; with?: { script?: string } }>;
      }
    >;
  };
  const script = workflow.jobs.changes.steps.find((s) => s.id === 'select')!.with!.script!;

  it('publishes the macOS ordinary selection beside the others', () => {
    expect(workflow.jobs.changes.outputs?.ordinary_macos).toBe(
      '${{ steps.select.outputs.ordinary_macos }}',
    );
  });

  it('decides landing from live labels and a comparison with the default branch', () => {
    expect(script).toContain('isLandingCandidate');
    expect(script).toContain('github.rest.pulls.get');
    expect(script).toContain('github.rest.repos.compareCommitsWithBasehead');
    expect(script).toContain('context.payload.repository.default_branch');
    expect(script).toContain('context.payload.pull_request.head.sha');
    expect(script).toContain(
      'selectCiJobs({ eventName: context.eventName, files, complete, draft, landing })',
    );
  });

  it('reads the live PR once for draft state and labels, and skips landing reads for drafts', () => {
    expect(script.split('github.rest.pulls.get').length - 1).toBe(1);
    expect(script).toContain("context.eventName === 'pull_request' && !draft");
    expect(script.indexOf("context.eventName === 'pull_request' && !draft")).toBeLessThan(
      script.indexOf('github.rest.repos.compareCommitsWithBasehead'),
    );
  });

  it('builds the iOS-mode web assets on the diff-based native selection', () => {
    expect(workflow.jobs.changes.outputs?.native_build).toBe(
      '${{ steps.select.outputs.native_build }}',
    );
    const ios = (
      workflow.jobs['frontend-build'] as unknown as { steps: Array<{ if?: string }> }
    ).steps.filter((step) => step.if?.includes('outputs.native'));
    expect(ios.length).toBeGreaterThan(0);
    for (const step of ios)
      expect(step.if).toContain("needs.changes.outputs.native_build == 'true'");
    expect(workflow.jobs.native.if).toContain("needs.changes.outputs.native == 'true'");
  });

  it.each(['ordinary-journey', 'ordinary-joined'])(
    '%s runs on the macOS ordinary selection',
    (name) => {
      expect(workflow.jobs[name].if).toContain("needs.changes.outputs.ordinary_macos == 'true'");
    },
  );

  it('keeps the Linux supplemental journeys on the ordinary selection', () => {
    expect(workflow.jobs['ordinary-supplemental'].if).toContain(
      "needs.changes.outputs.ordinary == 'true'",
    );
  });

  it('adds no trigger: a label takes effect on the next run or a full re-run', () => {
    expect(workflow.on.pull_request.types).toEqual([
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
    ]);
  });
});
