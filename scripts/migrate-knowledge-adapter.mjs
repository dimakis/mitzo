#!/usr/bin/env node
/**
 * Deploy-time migration of the host MGMT knowledge adapter enrollment.
 *
 *   node scripts/migrate-knowledge-adapter.mjs --release DIR [--private-root DIR]
 *
 * The enrolled builder under ~/tools/mitzo-releases was found deleted on 28
 * November 2026; publication had been blocked since 20 November. This moves the
 * pinned builder commit into a private bare repository, enables MGMT's
 * self-restoring builder source and repins the adapter release named in
 * infra/knowledge-adapter-release.json.
 *
 * It only moves enrollment forward. A builder that already has a source, and a
 * release pin that is not an ancestor of the repository pin (an operator's newer
 * or unrelated pin), are preserved and reported as `preserved`. The pin is
 * reviewed in this repository, so it does not use the enrollment opt-out flag.
 *
 * The candidate is checked first with `--once` against a temporary private state
 * root, so the live adapter state and published store are never written. Only a
 * current candidate replaces adapter.json and knowledge-store.json, each written
 * atomically after a timestamped backup. The old builder stays in place.
 *
 * Exit 0: migrated, already current or unenrolled. Exit 1: failed with the live
 * configuration unchanged; deploy.sh warns and continues, because the current
 * adapter keeps working and Mitzo serves the last verified bundle. Exit 2: a
 * started swap could not be restored; deploy.sh stops. One JSON line goes to
 * stdout and to <release>/logs/deploy-checks.jsonl. Paths, Git and adapter
 * output never enter it.
 */
import console from 'node:console';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { parse } from 'dotenv';

export const CHECK = 'knowledge-adapter-migration';
const commitPattern = /^[a-f0-9]{40}$/;
// Mitzo's admission allows the adapter the same budget for a full conversion.
const ADAPTER_TIMEOUT_MS = 1_100_000;
const READY_MARKER = '.mitzo-adapter-ready';
const publicationFailure =
  /^publication failed: stage=([a-z][a-z-]{0,31}) exit_status=-?[0-9]{1,3}$/;
const execFileAsync = promisify(execFile);

class MigrationError extends Error {
  constructor(state, reason, extra = {}) {
    super(reason);
    this.state = state;
    this.reason = reason;
    this.extra = extra;
  }
}
const fail = (state, reason, extra) => {
  throw new MigrationError(state, reason, extra);
};

export function defaultPrivateRoot() {
  return join(homedir(), '.mitzo', 'private', 'knowledge');
}

/** Child environment: no inherited Git or Python redirection, and Git never
 * prompts, so a credential failure ends as a bounded failure instead of hanging
 * the deploy until its timeout. */
export function childEnv(env) {
  const excluded = new Set(['PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'UV_PROJECT_ENVIRONMENT']);
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([key]) => !key.startsWith('GIT_') && !excluded.has(key)),
    ),
    GIT_TERMINAL_PROMPT: '0',
  };
}

async function git(env, args, timeout = 30_000) {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    env: childEnv(env),
    timeout,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

async function hasCommit(env, repo, commit) {
  if (!existsSync(repo)) return false;
  try {
    await git(env, ['-C', repo, 'cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    // Absence is the expected answer here; callers report a bounded reason.
    return false;
  }
}

async function cleanDetached(env, release, commit) {
  try {
    const status = (await git(env, ['-C', release, 'status', '--porcelain=v2', '--branch'])).split(
      '\n',
    );
    return (
      status.length === 2 &&
      status.includes(`# branch.oid ${commit}`) &&
      status.includes('# branch.head (detached)') &&
      !(await git(env, ['-C', release, 'branch', '--show-current']))
    );
  } catch {
    // An unreadable release is not ready; it is rebuilt or reported by the caller.
    return false;
  }
}

async function releaseReady(env, release, commit) {
  try {
    const marker = await readFile(join(release, '.venv', READY_MARKER), 'utf8');
    return (
      marker.trim() === commit &&
      existsSync(join(release, '.venv', 'bin', 'python')) &&
      (await cleanDetached(env, release, commit))
    );
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** Install the release's locked runtime without development dependencies. */
export async function syncRelease(release, env = process.env) {
  await execFileAsync('uv', ['sync', '--frozen', '--no-dev'], {
    cwd: release,
    env: childEnv(env),
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** Replace a file atomically, keeping its permissions. */
export async function atomicWrite(path, text) {
  const { mode } = await stat(path);
  const temporary = `${path}.tmp-${process.pid}`;
  try {
    const handle = await open(temporary, 'wx', mode & 0o777);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent + sep);
}

async function privateRootPath(requested) {
  await mkdir(requested, { recursive: true, mode: 0o700 });
  await chmod(requested, 0o700);
  const root = await realpath(requested);
  for (let ancestor = root; ; ancestor = dirname(ancestor)) {
    if (existsSync(join(ancestor, '.git'))) fail('enrollment', 'private_root_in_checkout');
    if (dirname(ancestor) === ancestor) break;
  }
  return root;
}

/** Candidate scratch roots must stay outside the live state, and Mitzo refuses
 * state inside the release or builder. A sibling under the private root is fine. */
async function checkStateOverlap(adapterRoot, root, managed) {
  const state = existsSync(adapterRoot) ? await realpath(adapterRoot) : resolve(adapterRoot);
  if (inside(root, state) || managed.some((path) => inside(state, path)))
    fail('enrollment', 'private_root_overlaps_state');
}

async function isStrictAncestor(env, repo, older, newer) {
  if (!commitPattern.test(older ?? '') || older === newer) return false;
  try {
    await git(env, ['-C', repo, 'merge-base', '--is-ancestor', older, newer]);
    return true;
  } catch {
    // Not an ancestor, or unknown to accepted history: an operator's own pin.
    return false;
  }
}

function readEnrollment(storeText, adapterText) {
  let store, adapter;
  try {
    store = JSON.parse(storeText);
    adapter = JSON.parse(adapterText);
  } catch {
    fail('enrollment', 'enrollment_unreadable');
  }
  const selected = Array.isArray(store?.stores)
    ? store.stores.filter((entry) => entry?.id === store.defaultStore)
    : [];
  if (selected.length !== 1) fail('enrollment', 'store_unselected');
  if (
    !commitPattern.test(adapter?.builderCommit ?? '') ||
    !isAbsolute(adapter?.mitzoRepo ?? '') ||
    !isAbsolute(adapter?.root ?? '')
  )
    fail('enrollment', 'adapter_config_invalid');
  return { store, selected: selected[0], adapter };
}

function validatePin(pin) {
  const source = (value) =>
    typeof value === 'string' && (value.startsWith('https://') || isAbsolute(value));
  if (
    !commitPattern.test(pin?.mgmtCommit ?? '') ||
    !source(pin?.mgmtSourceUrl) ||
    !source(pin?.builderSourceUrl)
  )
    fail('enrollment', 'pin_invalid');
}

async function ensureBuilder({ env, builder, adapter, pin, privateRoot }) {
  const commit = adapter.builderCommit;
  if (await hasCommit(env, builder, commit)) return;
  // Copy the pinned commit from the current builder when it still has it, so
  // the switch needs no network; otherwise fetch it from the configured source.
  const sources = [];
  if (await hasCommit(env, adapter.mitzoRepo, commit)) sources.push(adapter.mitzoRepo);
  sources.push(pin.builderSourceUrl);
  const exists = existsSync(builder);
  const target = exists ? builder : await mkdtemp(join(privateRoot, '.builder-'));
  try {
    if (!exists) await git(env, ['init', '-q', '--bare', target]);
    // `git -C` discovers ancestors: never fetch into another repository.
    const located = await realpath(
      await git(env, ['-C', target, 'rev-parse', '--absolute-git-dir']),
    );
    if (located !== (await realpath(target))) fail('builder', 'builder_not_repository');
    for (const source of sources) {
      try {
        await git(
          env,
          [
            '-C',
            target,
            'fetch',
            '--quiet',
            '--no-tags',
            '--depth=1',
            '--no-write-fetch-head',
            source,
            // A ref keeps the commit reachable so maintenance cannot prune it.
            `${commit}:refs/pinned/${commit}`,
          ],
          120_000,
        );
      } catch {
        // Try the next source; the verification below decides the outcome.
        continue;
      }
      if (await hasCommit(env, target, commit)) break;
    }
    if (!(await hasCommit(env, target, commit))) fail('builder', 'builder_unavailable');
    await chmod(target, 0o700);
    if (!exists) await rename(target, builder);
  } finally {
    if (!exists) await rm(target, { recursive: true, force: true });
  }
}

async function ensureRelease({ env, release, pin, liveRelease, sync }) {
  const commit = pin.mgmtCommit;
  if (await releaseReady(env, release, commit)) return;
  if (existsSync(release)) {
    // Only an incomplete build of ours is replaced, never an enrolled release.
    if (liveRelease === release) fail('release', 'enrolled_release_not_ready');
    await rm(release, { recursive: true, force: true });
  }
  try {
    await buildRelease({ env, release, pin, sync });
  } catch (error) {
    // Never leave a half-built release behind; the next deploy rebuilds it.
    await rm(release, { recursive: true, force: true });
    throw error;
  }
}

async function buildRelease({ env, release, pin, sync }) {
  const commit = pin.mgmtCommit;
  try {
    await git(env, ['clone', '--quiet', '--no-checkout', pin.mgmtSourceUrl, release], 600_000);
    await git(env, ['-C', release, 'checkout', '--quiet', '--detach', commit]);
  } catch {
    fail('release', 'release_clone_failed');
  }
  try {
    await git(env, [
      '-C',
      release,
      'merge-base',
      '--is-ancestor',
      commit,
      'refs/remotes/origin/main',
    ]);
  } catch {
    fail('release', 'release_not_accepted');
  }
  try {
    await sync(release, env);
  } catch {
    fail('release', 'release_sync_failed');
  }
  if (!existsSync(join(release, '.venv', 'bin', 'python')))
    fail('release', 'release_python_missing');
  if (!(await cleanDetached(env, release, commit))) fail('release', 'release_not_clean');
  await writeFile(join(release, '.venv', READY_MARKER), `${commit}\n`);
  await chmod(release, 0o700);
}

/** Run the candidate adapter once against temporary private state only. */
async function verifyCandidate({ env, privateRoot, release, python, candidate }) {
  const scratch = await mkdtemp(join(privateRoot, '.verify-'));
  try {
    await chmod(scratch, 0o700);
    const root = join(scratch, 'state');
    await mkdir(root, { mode: 0o700 });
    const config = join(scratch, 'adapter.json');
    await writeFile(config, `${JSON.stringify({ ...candidate, root }, null, 2)}\n`, {
      mode: 0o600,
    });
    let stdout = '';
    let exited = true;
    try {
      ({ stdout } = await execFileAsync(
        python,
        ['-m', 'mgmt_lib.knowledge_publication', '--config', config, '--once'],
        { cwd: release, env: childEnv(env), timeout: ADAPTER_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      ));
    } catch (error) {
      // A blocked adapter exits 1 after printing its state; keep it for the stage.
      stdout = typeof error.stdout === 'string' ? error.stdout : '';
      exited = false;
    }
    let state;
    try {
      state = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
    } catch {
      fail('verify', exited ? 'candidate_output_invalid' : 'candidate_not_current');
    }
    if (
      !exited ||
      state?.status !== 'current' ||
      state?.receipt?.builderCommit !== candidate.builderCommit
    ) {
      const stage = publicationFailure.exec(String(state?.lastError))?.[1];
      fail('verify', 'candidate_not_current', stage ? { adapterStage: stage } : {});
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function backupStamp(date) {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

async function swap({ adapterPath, storePath, adapterText, storeText, next, writeConfig, now }) {
  // Another operator may have edited the configuration during the long check.
  const [currentAdapter, currentStore] = await Promise.all([
    readFile(adapterPath, 'utf8'),
    readFile(storePath, 'utf8'),
  ]);
  if (currentAdapter !== adapterText || currentStore !== storeText)
    fail('swap', 'config_changed_during_migration');
  const stamp = backupStamp(now());
  try {
    await copyFile(adapterPath, `${adapterPath}.bak-${stamp}`, constants.COPYFILE_EXCL);
    await copyFile(storePath, `${storePath}.bak-${stamp}`, constants.COPYFILE_EXCL);
  } catch {
    fail('swap', 'backup_failed');
  }
  try {
    await writeConfig(adapterPath, next.adapterText);
  } catch {
    // Atomic replacement: the previous adapter.json is still in place.
    fail('swap', 'adapter_write_failed');
  }
  const restore = async (reason) => {
    try {
      await writeConfig(adapterPath, adapterText);
      if ((await readFile(storePath, 'utf8')) !== storeText)
        await writeConfig(storePath, storeText);
    } catch {
      throw new MigrationError('swap', 'restore_failed', { fatal: true });
    }
    fail('swap', reason);
  };
  try {
    await writeConfig(storePath, next.storeText);
  } catch {
    await restore('store_write_failed');
  }
  const [writtenAdapter, writtenStore] = await Promise.all([
    readFile(adapterPath, 'utf8'),
    readFile(storePath, 'utf8'),
  ]);
  if (writtenAdapter !== next.adapterText || writtenStore !== next.storeText)
    await restore('swap_unverified');
}

/**
 * @param {object} options
 * @param {string | undefined} options.storeConfigPath MITZO_KNOWLEDGE_STORE_CONFIG of the candidate service.
 * @param {{mgmtCommit: string, mgmtSourceUrl: string, builderSourceUrl: string}} options.pin
 */
export async function migrateKnowledgeAdapter({
  storeConfigPath,
  pin,
  privateRoot = defaultPrivateRoot(),
  env = process.env,
  sync = syncRelease,
  writeConfig = atomicWrite,
  now = () => new Date(),
}) {
  if (!storeConfigPath) return { status: 'pass', state: 'unenrolled' };
  let stage = 'enrollment';
  try {
    if (!isAbsolute(storeConfigPath)) fail('enrollment', 'enrollment_unreadable');
    validatePin(pin);
    let storeText, adapterText, adapterPath;
    try {
      storeText = await readFile(storeConfigPath, 'utf8');
      const parsed = JSON.parse(storeText);
      adapterPath = parsed?.stores?.find?.((entry) => entry?.id === parsed.defaultStore)?.adapter
        ?.config;
      if (!isAbsolute(adapterPath ?? '')) fail('enrollment', 'adapter_unsupported');
      adapterText = await readFile(adapterPath, 'utf8');
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      fail('enrollment', 'enrollment_unreadable');
    }
    const { store, selected, adapter } = readEnrollment(storeText, adapterText);
    if (selected.adapter?.kind !== 'mgmt-v1') fail('enrollment', 'adapter_unsupported');
    const root = await privateRootPath(privateRoot);
    const builder = join(root, `knowledge-builder-${adapter.builderCommit.slice(0, 12)}.git`);
    const release = join(root, `mgmt-adapter-${pin.mgmtCommit.slice(0, 12)}`);
    const python = join(release, '.venv', 'bin', 'python');
    await checkStateOverlap(adapter.root, root, [builder, release]);
    const current = selected.adapter;
    const preserved = [];

    // Builder: migrate only the pre-migration layout (no source). Afterwards the
    // operator owns it; a builder we manage is still kept healthy.
    stage = 'builder';
    const migrateBuilder = !adapter.builderSourceUrl;
    if (migrateBuilder || adapter.mitzoRepo === builder)
      await ensureBuilder({ env, builder, adapter, pin, privateRoot: root });
    if (!migrateBuilder && adapter.mitzoRepo !== builder) preserved.push('builder');
    const nextAdapter = migrateBuilder
      ? { ...adapter, mitzoRepo: builder, builderSourceUrl: pin.builderSourceUrl }
      : adapter;

    // Release: repin only forward, from an ancestor of the reviewed pin.
    stage = 'release';
    let repin = false;
    if (current.releaseCommit !== pin.mgmtCommit) {
      await ensureRelease({ env, release, pin, liveRelease: current.release, sync });
      repin = await isStrictAncestor(env, release, current.releaseCommit, pin.mgmtCommit);
      if (!repin) preserved.push('release');
    } else if (current.release === release) {
      await ensureRelease({ env, release, pin, liveRelease: current.release, sync });
    }
    const nextRelease = repin
      ? { release, releaseCommit: pin.mgmtCommit, python }
      : { release: current.release, python: current.python };
    const outcome = (state) => ({
      status: 'pass',
      state,
      ...(preserved.length ? { preserved } : {}),
    });
    if (nextAdapter === adapter && !repin) return outcome('current');

    stage = 'verify';
    await verifyCandidate({
      env,
      privateRoot: root,
      release: nextRelease.release,
      python: nextRelease.python,
      candidate: nextAdapter,
    });

    stage = 'swap';
    const nextStore = {
      ...store,
      stores: store.stores.map((entry) =>
        entry === selected ? { ...entry, adapter: { ...entry.adapter, ...nextRelease } } : entry,
      ),
    };
    await swap({
      adapterPath,
      storePath: storeConfigPath,
      adapterText,
      storeText,
      next: {
        adapterText:
          nextAdapter === adapter ? adapterText : `${JSON.stringify(nextAdapter, null, 2)}\n`,
        storeText: repin ? `${JSON.stringify(nextStore, null, 2)}\n` : storeText,
      },
      writeConfig,
      now,
    });
    return outcome('migrated');
  } catch (error) {
    if (error instanceof MigrationError) {
      const { fatal, ...extra } = error.extra ?? {};
      return {
        status: fatal ? 'fatal' : 'fail',
        state: error.state,
        reason: error.reason,
        ...extra,
      };
    }
    // Unexpected: keep a stable code, never a message carrying paths.
    return {
      status: 'fail',
      state: stage,
      reason: 'unexpected_error',
      ...(typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code)
        ? { code: error.code }
        : {}),
    };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { values } = parseArgs({
    options: {
      release: { type: 'string' },
      env: { type: 'string' },
      pin: { type: 'string' },
      'private-root': { type: 'string' },
    },
  });
  const release = await realpath(values.release ?? process.cwd());
  let outcome;
  try {
    const dotenv = parse(await readFile(values.env ?? join(release, '.env')));
    const pin = JSON.parse(
      await readFile(
        values.pin ?? join(release, 'infra', 'knowledge-adapter-release.json'),
        'utf8',
      ),
    );
    outcome = await migrateKnowledgeAdapter({
      storeConfigPath: dotenv.MITZO_KNOWLEDGE_STORE_CONFIG,
      pin,
      ...(values['private-root'] ? { privateRoot: values['private-root'] } : {}),
    });
  } catch {
    outcome = { status: 'fail', state: 'enrollment', reason: 'deployment_inputs_unreadable' };
  }
  const line = JSON.stringify({ at: new Date().toISOString(), check: CHECK, ...outcome });
  console.log(line);
  try {
    await mkdir(join(release, 'logs'), { recursive: true });
    await appendFile(join(release, 'logs', 'deploy-checks.jsonl'), `${line}\n`);
  } catch (error) {
    console.error(
      JSON.stringify({ check: CHECK, warning: 'log_write_failed', code: error?.code ?? 'unknown' }),
    );
  }
  process.exitCode = outcome.status === 'pass' ? 0 : outcome.status === 'fatal' ? 2 : 1;
}
