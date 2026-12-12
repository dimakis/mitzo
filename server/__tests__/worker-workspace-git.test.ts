import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkerGitState } from '../worker-workspace-git.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const env = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (directory: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', directory, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { encoding: 'utf8', env },
  ).trim();

// The successor's handover records the inherited tree exactly as the
// predecessor left it (docs/features/worker-rotation.md, "Workspace transfer").
it('records branch, HEAD, ahead/behind, dirty and untracked paths and stashes without changing anything', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-worker-git-'));
  roots.push(root);
  const remote = join(root, 'remote.git');
  const tree = join(root, 'tree');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  execFileSync('git', ['clone', '-q', remote, tree], { env });
  git(tree, 'config', 'user.name', 'Offline');
  git(tree, 'config', 'user.email', 'offline@example.invalid');
  writeFileSync(join(tree, 'a.txt'), 'one');
  git(tree, 'add', 'a.txt');
  git(tree, 'commit', '-qm', 'base');
  git(tree, 'push', '-q', '-u', 'origin', 'main');
  git(tree, 'checkout', '-qb', 'feature');
  git(tree, 'push', '-q', '-u', 'origin', 'feature');
  writeFileSync(join(tree, 'b.txt'), 'local only');
  git(tree, 'add', 'b.txt');
  git(tree, 'commit', '-qm', 'local commit');
  writeFileSync(join(tree, 'stashed.txt'), 'stash me');
  git(tree, 'add', 'stashed.txt');
  git(tree, 'stash', 'push', '-q', '-m', 'parked work');
  writeFileSync(join(tree, 'a.txt'), 'edited');
  writeFileSync(join(tree, 'new file.txt'), 'untracked');
  const head = git(tree, 'rev-parse', 'HEAD');
  const status = git(tree, 'status', '--porcelain=v2', '--branch');
  const before = { status, index: statSync(join(tree, '.git', 'index')).mtimeMs };

  const state = await readWorkerGitState(tree);

  expect(state).toEqual({
    branch: 'feature',
    head,
    upstream: 'origin/feature',
    ahead: 1,
    behind: 0,
    dirty: 1,
    dirtyPaths: ['a.txt'],
    untracked: 1,
    untrackedPaths: ['new file.txt'],
    stashes: 1,
    stashEntries: ['stash@{0}: On feature: parked work'],
  });
  // Read-only: no index refresh (checked first: this test's own status may
  // refresh it), and no clean, reset, checkout or stash.
  expect(statSync(join(tree, '.git', 'index')).mtimeMs).toBe(before.index);
  expect(git(tree, 'status', '--porcelain=v2', '--branch')).toBe(before.status);
});

it('never runs a program the agent-written repository config names (fsmonitor, hooks, filters)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-worker-git-'));
  roots.push(root);
  const tree = join(root, 'tree');
  execFileSync('git', ['init', '-q', '-b', 'main', tree], { env });
  git(tree, 'config', 'user.name', 'Offline');
  git(tree, 'config', 'user.email', 'offline@example.invalid');
  writeFileSync(join(tree, 'a.txt'), 'one');
  git(tree, 'add', 'a.txt');
  git(tree, 'commit', '-qm', 'base');
  writeFileSync(join(tree, 'a.txt'), 'edited');
  const marker = join(root, 'ran');
  const probe = join(root, 'probe.sh');
  writeFileSync(probe, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
  // fsmonitor and hooks are overridden on every invocation...
  git(tree, 'config', 'core.fsmonitor', probe);
  git(tree, 'config', 'core.hooksPath', root);
  await expect(readWorkerGitState(tree)).resolves.toMatchObject({ dirty: 1 });
  expect(existsSync(marker)).toBe(false);
  // ...and a key outside the allowlist (a clean filter) refuses the read.
  writeFileSync(join(tree, '.gitattributes'), 'a.txt filter=probe\n');
  git(tree, 'config', 'filter.probe.clean', probe);
  await expect(readWorkerGitState(tree)).rejects.toMatchObject({
    code: 'git_config_not_allowlisted',
  });
  expect(existsSync(marker)).toBe(false);
});

it('reports an unreadable tree as an error instead of guessing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-worker-git-'));
  roots.push(root);
  await expect(readWorkerGitState(join(root, 'missing'))).rejects.toThrow();
});
