import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publishSharedCache } from '../../scripts/lib/dependency-store.mjs';
import {
  buildCacheRoot,
  provisionWorkspaceBuildCaches,
  workspaceBuildCacheEnvironment,
  workspaceBuildCacheStore,
} from '../workspace-build-caches.js';

const roots: string[] = [];
afterEach(async () => {
  // Published store entries are read-only; make them removable first.
  const writable = async (path: string): Promise<void> => {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return;
    await chmod(path, info.isDirectory() ? 0o755 : 0o644);
    if (info.isDirectory())
      for (const name of await readdir(path)) await writable(join(path, name));
  };
  for (const root of roots.splice(0)) {
    await writable(root);
    await rm(root, { recursive: true, force: true });
  }
});

const key = (c: string) => c.repeat(64);
// Rust toolchain store keys are `<version>-<host triple>`, selected by channel.
const toolchainKey = (version: string) => `${version}-aarch64-apple-darwin`;

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-build-caches-')));
  roots.push(root);
  const store = join(root, 'store');
  const publish = async (
    kind: string,
    entryKey: string,
    files: Record<string, string>,
    options: { selector?: string; now?: number } = {},
  ) => {
    const source = join(store, '.builds', randomUUID());
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(source, name)), { recursive: true });
      await writeFile(join(source, name), content);
    }
    await publishSharedCache({ store, kind, key: entryKey, source, ...options });
  };
  // A linked worktree: its exclude file lives in the main repository's Git dir.
  const main = join(root, 'main');
  const gitDir = join(main, '.git', 'worktrees', 'task');
  await mkdir(join(main, '.git', 'info'), { recursive: true });
  await writeFile(join(main, '.git', 'info', 'exclude'), '# git ls-files --others\n');
  await writeFile(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await mkdir(gitDir, { recursive: true });
  await writeFile(join(gitDir, 'commondir'), '../..\n');
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, '.git'), `gitdir: ${gitDir}\n`);
  return { root, store, publish, workspace, exclude: join(main, '.git', 'info', 'exclude') };
}

describe('workspace build caches', () => {
  it('provisions private clones once, pins the Rust toolchain and keeps them out of Git', async () => {
    const f = await fixture();
    await f.publish('cargo-registry', key('a'), { 'registry/index/crate': 'index' });
    await f.publish('npm-cache', key('b'), { '_cacache/tarball': 'tarball' });
    await f.publish(
      'rust-toolchain',
      toolchainKey('1.95.0'),
      { 'bin/cargo': 'cargo-1.95', 'bin/rustc': 'rustc-1.95' },
      { selector: '1.95.0', now: 1 },
    );
    await f.publish(
      'rust-toolchain',
      toolchainKey('1.96.0'),
      { 'bin/cargo': 'cargo-1.96', 'bin/rustc': 'rustc-1.96' },
      { selector: '1.96.0', now: 2 },
    );
    // Agents clone Rust repositories into nested task checkouts.
    const nested = join(f.workspace, '.repository-tasks', 'mitzo-core');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.95.0"\n');

    const first = await provisionWorkspaceBuildCaches(f.workspace, { store: f.store });
    expect(first).toMatchObject({
      status: 'ready',
      kinds: { 'cargo-registry': 'hit', 'npm-cache': 'hit', 'rust-toolchain': 'hit' },
    });
    const devtools = join(f.workspace, '.mitzo-devtools');
    const toolchain = join(devtools, 'rust-toolchains', toolchainKey('1.95.0'));
    expect(workspaceBuildCacheEnvironment(f.workspace, '/usr/bin:/bin')).toEqual({
      CARGO_HOME: join(devtools, 'cargo-home'),
      npm_config_cache: join(devtools, 'npm-cache'),
      RUSTUP_TOOLCHAIN: toolchain,
      // Appended: a task-writable directory never shadows host programs.
      PATH: `/usr/bin:/bin:${join(toolchain, 'bin')}`,
    });
    expect(await readFile(join(toolchain, 'bin', 'cargo'), 'utf8')).toBe('cargo-1.95');
    expect(await readFile(join(devtools, 'cargo-home/registry/index/crate'), 'utf8')).toBe('index');
    expect((await readFile(f.exclude, 'utf8')).split('\n')).toContain('.mitzo-devtools/');

    // The task may write its private copy; the store and that copy stay separate.
    await writeFile(join(devtools, 'cargo-home/registry/index/crate'), 'task-update');
    const second = await provisionWorkspaceBuildCaches(f.workspace, { store: f.store });
    expect(second).toEqual({
      status: 'ready',
      kinds: { 'cargo-registry': 'present', 'npm-cache': 'present', 'rust-toolchain': 'present' },
    });
    expect(await readFile(join(devtools, 'cargo-home/registry/index/crate'), 'utf8')).toBe(
      'task-update',
    );
    expect(
      await readFile(
        join(f.store, 'shared/cargo-registry', key('a'), 'payload/registry/index/crate'),
        'utf8',
      ),
    ).toBe('index');
    expect((await readFile(f.exclude, 'utf8')).match(/\.mitzo-devtools\//g)).toHaveLength(1);
    expect(buildCacheRoot(join(nested, 'src'), ['/elsewhere', f.workspace])).toBe(f.workspace);
  });

  it('uses the newest toolchain without a pin and none for an unseeded pin', async () => {
    const f = await fixture();
    for (const [channel, now] of [
      ['1.95.0', 1],
      ['1.96.0', 2],
    ] as const)
      await f.publish(
        'rust-toolchain',
        toolchainKey(channel),
        { 'bin/cargo': channel },
        { selector: channel, now },
      );
    await provisionWorkspaceBuildCaches(f.workspace, { store: f.store });
    expect(workspaceBuildCacheEnvironment(f.workspace, '/bin').RUSTUP_TOOLCHAIN).toBe(
      join(f.workspace, '.mitzo-devtools', 'rust-toolchains', toolchainKey('1.96.0')),
    );

    const pinned = join(f.root, 'pinned');
    await mkdir(pinned);
    await writeFile(join(pinned, 'rust-toolchain'), 'nightly-2026-01-01\n');
    // RUSTUP_TOOLCHAIN would override the repository's pin: provide none.
    const result = await provisionWorkspaceBuildCaches(pinned, { store: f.store });
    expect(result).toMatchObject({ status: 'ready', kinds: { 'rust-toolchain': 'miss' } });
    expect(workspaceBuildCacheEnvironment(pinned, '/bin')).not.toHaveProperty('RUSTUP_TOOLCHAIN');
  });

  it('runs without the store: a miss leaves persistent private caches, disabled leaves nothing', async () => {
    const f = await fixture();
    const result = await provisionWorkspaceBuildCaches(f.workspace, { store: f.store });
    expect(result).toMatchObject({
      status: 'ready',
      kinds: { 'cargo-registry': 'miss', 'npm-cache': 'miss', 'rust-toolchain': 'miss' },
    });
    expect(workspaceBuildCacheEnvironment(f.workspace, '/bin')).toEqual({
      CARGO_HOME: join(f.workspace, '.mitzo-devtools', 'cargo-home'),
      npm_config_cache: join(f.workspace, '.mitzo-devtools', 'npm-cache'),
    });

    // A `.git` file that names a directory which is not a repository gets no
    // exclude entry written where it points.
    const redirected = join(f.root, 'redirected');
    const elsewhere = join(f.root, 'elsewhere', 'info');
    await mkdir(elsewhere, { recursive: true });
    await mkdir(redirected);
    await writeFile(join(redirected, '.git'), `gitdir: ${dirname(elsewhere)}\n`);
    await provisionWorkspaceBuildCaches(redirected, { store: f.store });
    expect(await readdir(elsewhere)).toEqual([]);

    // vitest.config.ts switches the host store off, so runtimes under test
    // never clone the developer's real store into fixture workspaces.
    expect(workspaceBuildCacheStore()).toBeNull();
    const disabled = join(f.root, 'disabled');
    await mkdir(disabled);
    expect(await provisionWorkspaceBuildCaches(disabled, { store: null })).toEqual({
      status: 'disabled',
    });
    expect(await readdir(disabled)).toEqual([]);
    expect(workspaceBuildCacheEnvironment(disabled, '/bin')).toEqual({});
  });
});
