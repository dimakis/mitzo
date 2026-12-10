import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../ci-native-gate.mjs', import.meta.url));
function run(selection: string, native: string, changes = 'success') {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CI_NATIVE_NEEDS: JSON.stringify({
        changes: { result: changes, outputs: { native: selection } },
        native: { result: native },
      }),
    },
  });
}

type Job = { name?: string; needs?: string[]; if?: string; 'runs-on'?: unknown };
const { jobs } = load(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  jobs: Record<string, Job>;
};

describe('required native verdict', () => {
  it('passes for a successful selected native run, or an explicit not-needed selection', () => {
    const ran = run('true', 'success');
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain('Native Swift tests and builds passed');
    const deselected = run('false', 'skipped');
    expect(deselected.status).toBe(0);
    expect(deselected.stdout).toContain('Native Swift tests and builds not needed');
  });

  it.each(['failure', 'cancelled', 'skipped', ''])(
    'fails a selected native run with result %j',
    (result) => {
      const outcome = run('true', result);
      expect(outcome.status).toBe(1);
      expect(outcome.stderr).toContain('Native validation incomplete');
    },
  );

  it.each(['failure', 'cancelled', 'skipped'])(
    'fails when job selection did not succeed: %s',
    (changes) => {
      // A failed selection runs the native owner anyway; the verdict still
      // cannot know the selection, so it fails closed like ci does.
      for (const native of ['success', 'skipped']) {
        const outcome = run('false', native, changes);
        expect(outcome.status).toBe(1);
        expect(outcome.stderr).toContain('CI job selection did not succeed');
      }
    },
  );

  it('fails on a missing selection or a native run the selection did not ask for', () => {
    expect(run('', 'skipped').status).toBe(1);
    expect(run('false', 'success').status).toBe(1);
    expect(run('false', 'failure').status).toBe(1);
    const outcome = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, CI_NATIVE_NEEDS: '{}' },
    });
    expect(outcome.status).toBe(1);
  });
});

describe('required native context', () => {
  // Branch protection requires `Native Swift tests and builds` from GitHub
  // Actions. A path-filtered job that is skipped reports `skipped`, which the
  // merge gate refuses for a required check (mgmt#392), so docs-only PRs could
  // never land. The required context therefore comes from a verdict job that
  // always runs on Linux, never from the path-filtered macOS job.
  it('is reported by an always-running Linux verdict over the selection and the macOS job', () => {
    const required = Object.entries(jobs).filter(
      ([, job]) => job.name === 'Native Swift tests and builds',
    );
    expect(required.map(([id]) => id)).toEqual(['native-validation']);
    const verdict = jobs['native-validation'];
    expect(verdict.if).toBe('always()');
    expect(verdict['runs-on']).toBe('ubuntu-latest');
    expect(verdict.needs).toEqual(['changes', 'native']);
  });

  it('keeps the path-filtered macOS job under a distinct name', () => {
    expect(jobs.native.name).toBe('Native Swift tests and builds (macOS)');
    expect(jobs.native.if).toContain("needs.changes.outputs.native == 'true'");
  });
});
