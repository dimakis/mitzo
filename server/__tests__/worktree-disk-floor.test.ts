import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorktree, createWorktreeAsync } from '../worktree.js';

let root: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function repository() {
  root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-worktree-floor-')));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Offline',
    GIT_AUTHOR_EMAIL: 'offline@example.invalid',
    GIT_COMMITTER_NAME: 'Offline',
    GIT_COMMITTER_EMAIL: 'offline@example.invalid',
  };
  execFileSync('git', ['init', '-q', '-b', 'main', root], { env });
  await writeFile(join(root, 'README.md'), 'base\n');
  execFileSync('git', ['-C', root, 'add', '.'], { env });
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'], { env });
  return root;
}

it('reattaches existing worktrees below the floor and refuses only new ones', async () => {
  const repo = await repository();
  vi.stubEnv('MITZO_DISK_FLOOR_GB', '0');
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const existing = createWorktree('existing', repo, { startPoint: head });
  // An impossible floor: every new allocation is below it.
  vi.stubEnv('MITZO_DISK_FLOOR_GB', '1000000000');
  expect(createWorktree('existing', repo, { startPoint: head })).toBe(existing);
  await expect(createWorktreeAsync('existing', repo, { startPoint: head })).resolves.toBe(existing);
  expect(() => createWorktree('fresh', repo, { startPoint: head })).toThrow(
    expect.objectContaining({ code: 'disk_space_below_floor' }),
  );
  await expect(
    createWorktreeAsync('fresh-async', repo, { startPoint: head }),
  ).rejects.toMatchObject({ code: 'disk_space_below_floor' });
});
