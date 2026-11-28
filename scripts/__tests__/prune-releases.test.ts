import { lstat, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { pruneReleases } from '../prune-releases.mjs';

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});
const exists = async (path: string) => !!(await lstat(path).catch(() => undefined));

async function releases(names: string[]) {
  root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-releases-')));
  for (const [index, name] of names.entries()) {
    const dir = join(root, name);
    await mkdir(join(dir, 'node_modules'), { recursive: true });
    await writeFile(join(dir, 'release.txt'), `source_commit=${name}\n`);
    const when = new Date(Date.now() - (names.length - index) * 3600_000);
    await utimes(dir, when, when);
  }
  return root;
}

it('keeps the live release and one rollback and prunes the rest', async () => {
  const dir = await releases([
    'main-000000000001',
    'main-000000000002',
    'main-000000000003',
    'main-000000000004',
  ]);
  await mkdir(join(dir, '.build.abc123'));
  const result = await pruneReleases({
    root: dir,
    live: join(dir, 'main-000000000004'),
    previous: join(dir, 'main-000000000002'),
    inUse: async () => new Set(),
  });
  expect(result.kept.sort()).toEqual(['main-000000000002', 'main-000000000004']);
  expect(result.pruned.sort()).toEqual(['main-000000000001', 'main-000000000003']);
  expect(await exists(join(dir, 'main-000000000001'))).toBe(false);
  expect(await exists(join(dir, 'main-000000000004'))).toBe(true);
  // An in-progress build directory is not a release.
  expect(await exists(join(dir, '.build.abc123'))).toBe(true);
});

it('picks the newest other release as rollback when none is named and never prunes one in use', async () => {
  const dir = await releases(['main-00000000000a', 'main-00000000000b', 'main-00000000000c']);
  const result = await pruneReleases({
    root: dir,
    live: join(dir, 'main-00000000000c'),
    inUse: async () => new Set([join(dir, 'main-00000000000a')]),
  });
  expect(result.kept.sort()).toEqual([
    'main-00000000000a',
    'main-00000000000b',
    'main-00000000000c',
  ]);
  expect(result.reasons['main-00000000000a']).toBe('in-use');
  expect(result.reasons['main-00000000000b']).toBe('rollback');
  expect(result.pruned).toEqual([]);
});

it('reports without deleting in dry-run mode and refuses a live release outside the root', async () => {
  const dir = await releases(['main-000000000011', 'main-000000000012', 'main-000000000013']);
  const result = await pruneReleases({
    root: dir,
    live: join(dir, 'main-000000000013'),
    apply: false,
    inUse: async () => new Set(),
  });
  expect(result.pruned).toEqual(['main-000000000011']);
  expect(await exists(join(dir, 'main-000000000011'))).toBe(true);
  await expect(
    pruneReleases({
      root: dir,
      live: '/elsewhere/main-000000000013',
      inUse: async () => new Set(),
    }),
  ).rejects.toThrow(/live release/i);
});
