#!/usr/bin/env node
/**
 * Post-deploy dependency store check (read-only).
 *
 *   node scripts/check-dependency-store.mjs [--release DIR] [--wait-seconds N]
 *
 * Passes when the com.mitzo.dependency-store launchd job is loaded and the host
 * store either has an entry for this release's dependency identity (`seeded`) or
 * its writer lock is held by a live process (`seeding`). The job runs at load,
 * so the check polls briefly before reporting a miss. One JSON line goes to
 * stdout and to <release>/logs/deploy-checks.jsonl. Exit 1 on fail; deploy.sh
 * reports that as a warning and does not roll back.
 */
import console from 'node:console';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependencyStoreRoot, findDependencySet } from './lib/dependency-store.mjs';
import { developmentToolchainKey } from './prepare-development.mjs';

export const DEPENDENCY_STORE_JOB = 'com.mitzo.dependency-store';

/** Whether launchd has the job loaded in this user's GUI domain. */
export function launchdJobLoaded(label = DEPENDENCY_STORE_JOB) {
  const uid = process.getuid?.();
  if (uid === undefined) return Promise.resolve(false);
  return new Promise((done) =>
    execFile('launchctl', ['print', `gui/${uid}/${label}`], { timeout: 10_000 }, (error) =>
      done(!error),
    ),
  );
}

/** The host writer lock's owner, when that process is alive. */
export async function liveSeedOwner(store) {
  let owner;
  try {
    owner = JSON.parse(await readFile(join(store, '.setup', 'owner.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0) return null;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return null;
  }
  return { pid: owner.pid };
}

const stableCode = (error) =>
  /^[A-Za-z0-9_]{1,64}$/.test(error?.code ?? '') ? error.code : 'check_failed';

/** One check result: pass (seeded or seeding) or fail with a named reason. */
export async function checkDependencyStore({
  release = process.cwd(),
  store = dependencyStoreRoot(),
  toolchain = `.mitzo-devtools/toolchains/${developmentToolchainKey()}`,
  jobLoaded = () => launchdJobLoaded(),
  findEntry = (input) => findDependencySet(input),
  seedOwner = liveSeedOwner,
  waitMs = 60_000,
  intervalMs = 2_000,
  sleep = (ms) => delay(ms),
  now = Date.now,
} = {}) {
  const base = { check: 'dependency-store', job: DEPENDENCY_STORE_JOB, release, store };
  try {
    if (!(await jobLoaded()))
      return { ...base, status: 'fail', state: 'job-not-loaded', reason: 'launchd_job_not_loaded' };
    const deadline = now() + waitMs;
    for (;;) {
      const key = await findEntry({ store, cwd: release, toolchain });
      if (key) return { ...base, status: 'pass', state: 'seeded', entry: key };
      const owner = await seedOwner(store);
      if (owner) return { ...base, status: 'pass', state: 'seeding', ownerPid: owner.pid };
      if (now() >= deadline) break;
      await sleep(intervalMs);
    }
    return {
      ...base,
      status: 'fail',
      state: 'not-seeded',
      reason: 'no_entry_and_no_seed_running',
      hint: 'Inspect logs/dependency-store-stderr.log in the release.',
    };
  } catch (error) {
    return { ...base, status: 'fail', state: 'check-error', reason: stableCode(error) };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const release = await realpath(option('--release') ?? process.cwd());
  const waitSeconds = Number(option('--wait-seconds') ?? 60);
  const result = {
    at: new Date().toISOString(),
    ...(await checkDependencyStore({
      release,
      waitMs: Number.isFinite(waitSeconds) && waitSeconds >= 0 ? waitSeconds * 1000 : 60_000,
    })),
  };
  const line = JSON.stringify(result);
  console.log(line);
  try {
    await mkdir(join(release, 'logs'), { recursive: true });
    await appendFile(join(release, 'logs', 'deploy-checks.jsonl'), `${line}\n`);
  } catch (error) {
    console.error(
      JSON.stringify({
        check: 'dependency-store',
        warning: 'log_write_failed',
        code: stableCode(error),
      }),
    );
  }
  process.exitCode = result.status === 'pass' ? 0 : 1;
}
