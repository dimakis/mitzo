import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { findNestedClones, inspectClone, reclaimClone } from '../reclaim-nested-clones.mjs';

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

async function clone(container, task, name, { dirty = false, trackModules = false } = {}) {
  const path = join(container, task, '.repository-tasks', name);
  await mkdir(join(path, 'node_modules', 'pkg'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', path], { env });
  await writeFile(join(path, 'source.txt'), 'committed\n');
  await writeFile(join(path, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1');
  if (!trackModules) await writeFile(join(path, '.gitignore'), 'node_modules/\n');
  git(path, 'add', '.');
  git(path, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  if (dirty) await writeFile(join(path, 'source.txt'), 'uncommitted work\n');
  for (const entry of ['source.txt', '.gitignore', '.git/HEAD', '.git/index', '.git/logs/HEAD'])
    if (existsSync(join(path, entry))) await utimes(join(path, entry), old, old);
  return path;
}

it('finds nested standalone clones and removes only idle private node_modules', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'reclaim-clones-')));
  roots.push(root);
  const container = join(root, 'worktrees');
  const idle = await clone(container, 'task-a', 'mitzo');
  const dirty = await clone(container, 'task-b', 'mitzo', { dirty: true });
  const tracked = await clone(container, 'task-c', 'vendored', { trackModules: true });
  const active = await clone(container, 'task-d', 'mitzo');
  await writeFile(join(active, 'new-file.txt'), 'fresh work');
  const busy = await clone(container, 'task-e', 'mitzo');
  await writeFile(join(busy, '.git', 'index.lock'), '');

  const { clones } = await findNestedClones([container]);
  assert.deepEqual(clones, [idle, dirty, tracked, active, busy].sort());

  const miss = async () => ({ status: 'miss', reason: 'identity_not_seeded' });
  const results = {};
  for (const path of clones) {
    const facts = await inspectClone(path, { measure: false });
    results[path] = { facts, result: await reclaimClone(facts, { idleDays: 7, restore: miss }) };
  }
  assert.equal(results[idle].result.action, 'removed');
  assert.equal(results[dirty].result.action, 'removed');
  assert.equal(results[dirty].facts.dirtyFiles, 1);
  assert.deepEqual(results[tracked].result, { action: 'skipped', reason: 'node_modules_tracked' });
  assert.deepEqual(results[active].result, { action: 'skipped', reason: 'recently_active' });
  assert.deepEqual(results[busy].result, { action: 'skipped', reason: 'git_busy' });

  // Work is never touched: only node_modules disappears from reclaimed clones.
  assert.equal(existsSync(join(idle, 'node_modules')), false);
  assert.equal(await readFile(join(dirty, 'source.txt'), 'utf8'), 'uncommitted work\n');
  assert.equal(git(dirty, 'log', '--format=%s').trim(), 'base');
  for (const kept of [tracked, active, busy])
    assert.equal(existsSync(join(kept, 'node_modules', 'pkg', 'index.js')), true);
});

it('prefers a verified store clone when the lockfile matches', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'reclaim-clones-')));
  roots.push(root);
  const path = await clone(join(root, 'worktrees'), 'task', 'mitzo');
  const facts = await inspectClone(path, { measure: false });
  const hit = async ({ cwd }) => {
    assert.equal(cwd, path);
    return { status: 'hit', key: 'a'.repeat(64) };
  };
  assert.deepEqual(await reclaimClone(facts, { idleDays: 7, restore: hit }), {
    action: 'store_clone',
    key: 'a'.repeat(64),
  });
});
