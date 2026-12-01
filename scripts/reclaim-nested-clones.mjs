#!/usr/bin/env node
/**
 * Report, and on request reclaim, the private node_modules held by standalone
 * repository clones that agents created inside Mitzo task workspaces before
 * AttachRepositoryCheckout and the sandbox-safe dependency store restore.
 *
 *   node scripts/reclaim-nested-clones.mjs                 # dry run (default)
 *   node scripts/reclaim-nested-clones.mjs --json          # machine-readable
 *   node scripts/reclaim-nested-clones.mjs --apply [--idle-days 7]
 *
 * Host operator tool. Only node_modules is ever replaced or removed. Source
 * files, .git, uncommitted changes, unpushed commits and every other directory
 * are never touched. With --apply, for each clone idle at least --idle-days:
 *   - a lockfile that matches a verified store entry gets the store's
 *     copy-on-write node_modules (restoreDependencySet), and
 *   - otherwise the private node_modules is removed; `npm run setup:dev --
 *     --install` recreates it when that checkout is used again.
 * A clone is skipped when Git is busy (index.lock), it tracks node_modules in
 * Git, its node_modules is a link or already a store clone, or it is not idle.
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { promisify } from 'node:util';
import { defaultConsumerContainers, restoreDependencySet } from './lib/dependency-store.mjs';

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
// Clones live a few levels below a task: <task>/.repository-tasks/<name>,
// <task>/.scratch/<name>, <worktree>/implementation/<name> and similar.
const MAX_DEPTH = 4;
const skipNames = new Set(['node_modules', '.git', '.mitzo-devtools', '.claude', 'dist']);

async function exists(path) {
  try {
    return await lstat(path);
  } catch (cause) {
    if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return null;
    throw cause;
  }
}

/** Standalone clones: a real .git directory (not a linked-worktree .git file)
 * next to a real node_modules directory, below a task container. */
export async function findNestedClones(containers, { maxDepth = MAX_DEPTH } = {}) {
  const found = [];
  let unreadable = 0;
  async function visit(directory, depth) {
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      if (['ENOENT', 'ENOTDIR'].includes(cause.code)) return;
      if (!['EACCES', 'EPERM'].includes(cause.code)) throw cause;
      unreadable += 1;
      return;
    }
    const names = new Set(children.map((child) => child.name));
    // depth 0 is the container and depth 1 a task root (a linked worktree);
    // only nested repositories below a task are candidates.
    if (depth >= 2 && names.has('.git') && names.has('node_modules')) {
      const git = children.find((child) => child.name === '.git');
      if (git.isDirectory()) found.push(directory);
    }
    if (depth >= maxDepth) return;
    for (const child of children)
      if (child.isDirectory() && !skipNames.has(child.name))
        await visit(join(directory, child.name), depth + 1);
  }
  for (const container of containers) await visit(resolve(container), 0);
  return { clones: found.sort(), unreadable };
}

async function git(cwd, ...args) {
  const { stdout } = await run('git', ['-C', cwd, ...args], {
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

async function kilobytes(path) {
  try {
    const { stdout } = await run('du', ['-sk', path], { maxBuffer: 1024 * 1024 });
    return Number(stdout.split(/\s+/)[0]) || 0;
  } catch {
    return null;
  }
}

/** Latest change to anything a person or agent edits: Git state and top-level
 * source entries. Dependency trees and tool caches do not count as activity. */
async function lastActivity(clone) {
  let latest = 0;
  const consider = async (path) => {
    const info = await exists(path);
    if (info) latest = Math.max(latest, info.mtimeMs);
  };
  for (const name of ['HEAD', 'index', 'FETCH_HEAD', 'ORIG_HEAD', 'logs/HEAD'])
    await consider(join(clone, '.git', name));
  for (const name of await readdir(clone))
    if (!skipNames.has(name) && name !== '.mitzo-devtools') await consider(join(clone, name));
  return latest;
}

async function storeClone(clone) {
  try {
    const receipt = JSON.parse(
      await readFile(join(clone, '.mitzo-devtools', 'dependency-store-use.json'), 'utf8'),
    );
    return /^[a-f0-9]{64}$/.test(receipt?.key ?? '');
  } catch {
    return false;
  }
}

export async function inspectClone(clone, { now = Date.now(), measure = true } = {}) {
  const modules = join(clone, 'node_modules');
  const info = await lstat(modules);
  const facts = {
    path: clone,
    remote: null,
    idleDays: Math.floor((now - (await lastActivity(clone))) / DAY),
    dirtyFiles: null,
    unpushedCommits: null,
    nodeModulesKiB: null,
    gitKiB: null,
    skip: null,
  };
  if (info.isSymbolicLink() || !info.isDirectory()) facts.skip = 'node_modules_not_directory';
  else if (await storeClone(clone)) facts.skip = 'already_store_clone';
  else if (await exists(join(clone, '.git', 'index.lock'))) facts.skip = 'git_busy';
  try {
    facts.remote = (await git(clone, 'remote', 'get-url', 'origin').catch(() => '')) || null;
    if (!facts.skip && (await git(clone, 'ls-files', '--', 'node_modules')).length > 0)
      facts.skip = 'node_modules_tracked';
    facts.dirtyFiles = (await git(clone, 'status', '--porcelain', '--ignore-submodules'))
      .split('\n')
      .filter(Boolean).length;
    facts.unpushedCommits = Number(
      await git(clone, 'rev-list', '--count', '--branches', '--not', '--remotes'),
    );
  } catch {
    facts.skip ??= 'git_unreadable';
  }
  if (measure) {
    facts.nodeModulesKiB = await kilobytes(modules);
    facts.gitKiB = await kilobytes(join(clone, '.git'));
  }
  return facts;
}

/** Apply to one inspected clone. Returns the action taken. */
export async function reclaimClone(facts, { idleDays, restore = restoreDependencySet }) {
  if (facts.skip) return { action: 'skipped', reason: facts.skip };
  if (facts.idleDays < idleDays) return { action: 'skipped', reason: 'recently_active' };
  const modules = join(facts.path, 'node_modules');
  const current = await lstat(modules);
  if (current.isSymbolicLink() || !current.isDirectory())
    return { action: 'skipped', reason: 'node_modules_not_directory' };
  if (await exists(join(facts.path, '.git', 'index.lock')))
    return { action: 'skipped', reason: 'git_busy' };
  try {
    const restored = await restore({ cwd: facts.path });
    if (restored.status === 'hit') return { action: 'store_clone', key: restored.key };
  } catch {
    // Mismatched or unreadable checkouts fall through to a plain removal.
  }
  await rm(modules, { recursive: true, force: true });
  return { action: 'removed' };
}

function parseArgs(argv) {
  const options = { apply: false, json: false, idleDays: 7, containers: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--idle-days') options.idleDays = Number(argv[++index]);
    else if (arg === '--container') (options.containers ??= []).push(resolve(argv[++index]));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.idleDays) || options.idleDays < 1)
    throw new Error('--idle-days must be a whole number of days, at least 1');
  return options;
}

function containersFromEnvironment() {
  const repositories = (process.env.MITZO_RECLAIM_REPOSITORIES ?? '').split(':').filter(Boolean);
  return defaultConsumerContainers(process.env, undefined, repositories);
}

const gib = (kib) => (kib == null ? '?' : (kib / 1024 / 1024).toFixed(2));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const containers = options.containers ?? containersFromEnvironment();
  const { clones, unreadable } = await findNestedClones(containers);
  const rows = [];
  for (const clone of clones) {
    const facts = await inspectClone(clone);
    const eligible = !facts.skip && facts.idleDays >= options.idleDays;
    const result = options.apply
      ? await reclaimClone(facts, options)
      : {
          action: eligible ? 'would_reclaim' : 'skipped',
          reason: facts.skip ?? (eligible ? undefined : 'recently_active'),
        };
    rows.push({ ...facts, ...result });
  }
  const reclaimable = rows
    .filter((row) => ['would_reclaim', 'store_clone', 'removed'].includes(row.action))
    .reduce((total, row) => total + (row.nodeModulesKiB ?? 0), 0);
  const all = rows
    .filter((row) => !['node_modules_not_directory', 'already_store_clone'].includes(row.skip))
    .reduce((total, row) => total + (row.nodeModulesKiB ?? 0), 0);
  const summary = {
    containers,
    unreadableDirectories: unreadable,
    clones: rows.length,
    privateNodeModulesGiB: Number(gib(all)),
    [options.apply ? 'reclaimedGiB' : 'reclaimableGiB']: Number(gib(reclaimable)),
    idleDays: options.idleDays,
  };
  if (options.json) {
    console.log(JSON.stringify({ summary, clones: rows }, null, 2));
    return;
  }
  for (const row of rows)
    console.log(
      [
        row.action.padEnd(13),
        `${gib(row.nodeModulesKiB).padStart(6)} GiB`,
        `idle ${String(row.idleDays).padStart(3)}d`,
        `dirty ${row.dirtyFiles ?? '?'}`,
        `unpushed ${row.unpushedCommits ?? '?'}`,
        row.reason ?? '',
        row.path,
      ].join('  '),
    );
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
