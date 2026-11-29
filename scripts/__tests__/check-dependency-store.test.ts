import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { checkDependencyStore, liveSeedOwner } from '../check-dependency-store.mjs';

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

const base = {
  release: '/releases/main-0123456789ab',
  store: '/store',
  toolchain: '.mitzo-devtools/toolchains/abc',
  sleep: async () => {},
};

it('passes when the job is loaded and the release identity is seeded', async () => {
  const seen: unknown[] = [];
  const result = await checkDependencyStore({
    ...base,
    jobLoaded: async () => true,
    findEntry: async (input: unknown) => {
      seen.push(input);
      return 'k'.repeat(64);
    },
    seedOwner: async () => null,
  });
  expect(result).toMatchObject({ status: 'pass', state: 'seeded', entry: 'k'.repeat(64) });
  expect(seen).toEqual([{ store: '/store', cwd: base.release, toolchain: base.toolchain }]);
});

it('passes while a live seed is running for the release', async () => {
  const result = await checkDependencyStore({
    ...base,
    jobLoaded: async () => true,
    findEntry: async () => null,
    seedOwner: async () => ({ pid: 4242 }),
  });
  expect(result).toMatchObject({ status: 'pass', state: 'seeding', ownerPid: 4242 });
});

it('fails, naming the reason, when the launchd job is not loaded', async () => {
  const result = await checkDependencyStore({
    ...base,
    jobLoaded: async () => false,
    findEntry: async () => 'k'.repeat(64),
  });
  expect(result).toMatchObject({
    status: 'fail',
    state: 'job-not-loaded',
    reason: 'launchd_job_not_loaded',
    job: 'com.mitzo.dependency-store',
  });
});

it('waits for the job to start, then fails when nothing is seeded or seeding', async () => {
  let clock = 0;
  let polls = 0;
  const result = await checkDependencyStore({
    ...base,
    jobLoaded: async () => true,
    findEntry: async () => {
      polls++;
      return null;
    },
    seedOwner: async () => null,
    waitMs: 10_000,
    intervalMs: 2_000,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  });
  expect(result).toMatchObject({
    status: 'fail',
    state: 'not-seeded',
    reason: 'no_entry_and_no_seed_running',
  });
  expect(polls).toBe(6);
});

it('picks up a seed that starts during the wait', async () => {
  let polls = 0;
  const result = await checkDependencyStore({
    ...base,
    jobLoaded: async () => true,
    findEntry: async () => null,
    seedOwner: async () => (++polls >= 3 ? { pid: 7 } : null),
  });
  expect(result).toMatchObject({ status: 'pass', state: 'seeding' });
});

it('reports a lookup error as a failure with a stable code', async () => {
  const result = await checkDependencyStore({
    ...base,
    jobLoaded: async () => true,
    findEntry: async () => {
      throw Object.assign(new Error('/secret/path denied'), { code: 'EACCES' });
    },
  });
  expect(result).toEqual(
    expect.objectContaining({ status: 'fail', state: 'check-error', reason: 'EACCES' }),
  );
  expect(JSON.stringify(result)).not.toContain('/secret/path');
});

it('recognises only a live recorded seed owner', async () => {
  root = await mkdtemp(join(tmpdir(), 'mitzo-store-check-'));
  expect(await liveSeedOwner(root)).toBeNull();
  await mkdir(join(root, '.setup'));
  await writeFile(join(root, '.setup', 'owner.json'), JSON.stringify({ pid: process.pid }));
  expect(await liveSeedOwner(root)).toEqual({ pid: process.pid });
  // A pid that cannot exist (beyond the platform maximum) is not live.
  await writeFile(join(root, '.setup', 'owner.json'), JSON.stringify({ pid: 2 ** 30 }));
  expect(await liveSeedOwner(root)).toBeNull();
  await writeFile(join(root, '.setup', 'owner.json'), '{not json');
  expect(await liveSeedOwner(root)).toBeNull();
});
