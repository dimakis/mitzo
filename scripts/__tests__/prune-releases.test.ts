import { lstat, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  pruneReleases,
  releaseRetentionDisabled,
  runtimeDeclarationReferences,
} from '../prune-releases.mjs';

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

it('only ever selects main-<sha12> releases and never touches siblings such as knowledge-builder', async () => {
  const dir = await releases([
    'main-0000000000a1',
    'main-0000000000a2',
    'main-0000000000a3',
    'knowledge-builder-82de82916016',
    'feature-0000000000a4',
    'main-0000000000a5-extra',
  ]);
  await writeFile(join(dir, 'main-0000000000a6'), 'a file, not a release');
  const result = await pruneReleases({
    root: dir,
    live: join(dir, 'main-0000000000a3'),
    previous: join(dir, 'main-0000000000a2'),
    inUse: async () => new Set(),
  });
  expect(result.pruned).toEqual(['main-0000000000a1']);
  for (const sibling of [
    'knowledge-builder-82de82916016',
    'feature-0000000000a4',
    'main-0000000000a5-extra',
    'main-0000000000a6',
  ]) {
    expect(await exists(join(dir, sibling))).toBe(true);
    expect(result.reasons[sibling]).toBeUndefined();
  }
});

it('journals every pruned release with reason, policy and bytes freed', async () => {
  const dir = await releases(['main-0000000000b1', 'main-0000000000b2', 'main-0000000000b3']);
  await writeFile(join(dir, 'main-0000000000b1', 'payload'), 'x'.repeat(4096));
  await pruneReleases({
    root: dir,
    live: join(dir, 'main-0000000000b3'),
    previous: join(dir, 'main-0000000000b2'),
    inUse: async () => new Set(),
  });
  const journal = (await readFile(join(dir, '.release-retention.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(journal).toEqual([
    expect.objectContaining({
      release: 'main-0000000000b1',
      directory: join(dir, 'main-0000000000b1'),
      action: 'prune',
      reason: 'beyond-retention',
      policy: 'release-retention',
      live: 'main-0000000000b3',
      rollback: 'main-0000000000b2',
      at: expect.any(String),
    }),
  ]);
  expect(journal[0].freedBytes).toBeGreaterThanOrEqual(4096);
});

it('keeps a release whose runtime declarations the canonical .env still selects', async () => {
  const dir = await releases([
    'main-000000000001',
    'main-000000000002',
    'main-000000000003',
    'main-000000000004',
  ]);
  const envFile = join(dir, 'canonical.env');
  await writeFile(
    envFile,
    [
      `MITZO_ORDINARY_LOCAL_CODEX_TARGET_FILE=${dir}/main-000000000001/.runtime-targets/old/codex.json`,
      `MITZO_ORDINARY_LOCAL_CODEX_TARGET_FILE="${dir}/main-000000000002/.runtime-targets/r/codex.json"`,
      // Only effective declaration values pin a release; other paths never do.
      `MITZO_OPENSHELL_POLICY=${dir}/main-000000000003/policy.yaml`,
      '',
    ].join('\n'),
  );
  expect([...(await runtimeDeclarationReferences(dir, envFile))]).toEqual(['main-000000000002']);
  const result = await pruneReleases({
    root: dir,
    live: join(dir, 'main-000000000004'),
    previous: join(dir, 'main-000000000003'),
    inUse: async () => new Set(),
    configured: (root: string) => runtimeDeclarationReferences(root, envFile),
  });
  expect(result.reasons['main-000000000002']).toBe('runtime-config');
  expect(result.pruned).toEqual(['main-000000000001']);
});

it('honours MITZO_RELEASE_RETENTION=off from the process or the runtime .env', async () => {
  const dir = await releases(['main-000000000021']);
  const envFile = join(dir, 'runtime.env');
  await writeFile(envFile, 'OTHER=1\nMITZO_RELEASE_RETENTION="off"\n');
  expect(await releaseRetentionDisabled({ envFile, env: {} })).toBe(true);
  expect(await releaseRetentionDisabled({ env: { MITZO_RELEASE_RETENTION: 'off' } })).toBe(true);
  await writeFile(envFile, 'MITZO_RELEASE_RETENTION=on\n');
  expect(await releaseRetentionDisabled({ envFile, env: {} })).toBe(false);
  expect(await releaseRetentionDisabled({ envFile: join(dir, 'missing.env'), env: {} })).toBe(
    false,
  );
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
