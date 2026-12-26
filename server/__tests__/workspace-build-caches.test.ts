import { execFileSync } from 'node:child_process';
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
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { publishSharedCache } from '../../scripts/lib/dependency-store.mjs';
import {
  buildCachesCurrent,
  provisionBuildCaches,
  readTaskFile,
} from '../../scripts/lib/workspace-build-caches.mjs';

const sandbox = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../sandboxed-command.js', () => ({ executeSandboxedCommand: sandbox.execute }));
vi.mock('../account-profiles.js', () => ({
  loadAccountProfiles: () => ({ privateCodexRoots: () => [] }),
}));
vi.mock('../codex-private-path.js', () => ({ privateCodexRoots: () => ['/private/auth'] }));

import {
  buildCacheRoot,
  provisionWorkspaceBuildCaches,
  sandboxedBuildCacheProvisioner,
  workspaceBuildCacheEnvironment,
  workspaceBuildCacheStore,
  type BuildCacheProvisioner,
} from '../workspace-build-caches.js';

const roots: string[] = [];
afterEach(async () => {
  sandbox.execute.mockReset();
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
// Stands in for the task sandbox: the same task-side code, in process.
const inProcess = vi.fn<BuildCacheProvisioner>(({ root, store }) =>
  provisionBuildCaches({ root, store }),
);

async function write(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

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
    for (const [name, content] of Object.entries(files)) await write(join(source, name), content);
    await publishSharedCache({ store, kind, key: entryKey, source, ...options });
  };
  /** A Mitzo linked worktree: its exclude file is in the main repository's Git dir. */
  const worktree = async (name: string) => {
    const main = join(root, `${name}-main`);
    const admin = join(main, '.git', 'worktrees', name);
    const workspace = join(main, '.claude', 'worktrees', name);
    await write(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await write(join(main, '.git', 'info', 'exclude'), '# git ls-files --others\n');
    await write(join(admin, 'commondir'), '../..\n');
    await write(join(admin, 'gitdir'), `${join(workspace, '.git')}\n`);
    await write(join(workspace, '.git'), `gitdir: ${admin}\n`);
    return { workspace, admin, exclude: join(main, '.git', 'info', 'exclude') };
  };
  return { root, store, publish, worktree };
}

describe('workspace build caches', () => {
  it('provisions private clones once through the sandboxed provisioner and keeps them out of Git', async () => {
    const f = await fixture();
    const { workspace, exclude } = await f.worktree('task');
    await f.publish('cargo-registry', key('a'), { 'registry/index/crate': 'index' });
    await f.publish('npm-cache', key('b'), { '_cacache/tarball': 'tarball' });
    for (const [version, now] of [
      ['1.95.0', 1],
      ['1.96.0', 2],
    ] as const)
      await f.publish(
        'rust-toolchain',
        toolchainKey(version),
        { 'bin/cargo': `cargo-${version}`, 'bin/rustc': `rustc-${version}` },
        { selector: version, now },
      );
    // Agents clone Rust repositories into nested task checkouts.
    const nested = join(workspace, '.repository-tasks', 'mitzo-core');
    await write(join(nested, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.95.0"\n');
    inProcess.mockClear();

    const options = { store: f.store, provisioner: inProcess };
    expect(await provisionWorkspaceBuildCaches(workspace, options)).toEqual({
      status: 'ready',
      kinds: { 'cargo-registry': 'hit', 'npm-cache': 'hit', 'rust-toolchain': 'hit' },
    });
    const devtools = join(workspace, '.mitzo-devtools');
    const toolchain = join(devtools, 'rust-toolchains', toolchainKey('1.95.0'));
    expect(workspaceBuildCacheEnvironment(workspace, '/usr/bin:/bin')).toEqual({
      CARGO_HOME: join(devtools, 'cargo-home'),
      npm_config_cache: join(devtools, 'npm-cache'),
      RUSTUP_TOOLCHAIN: toolchain,
      // Appended: a task-writable directory never shadows host programs.
      PATH: `/usr/bin:/bin:${join(toolchain, 'bin')}`,
    });
    expect(await readFile(join(toolchain, 'bin', 'cargo'), 'utf8')).toBe('cargo-1.95.0');
    expect((await readFile(exclude, 'utf8')).split('\n')).toContain('.mitzo-devtools/');

    // The task may write its private copy; the store and that copy stay separate.
    await writeFile(join(devtools, 'cargo-home/registry/index/crate'), 'task-update');
    expect(await provisionWorkspaceBuildCaches(workspace, options)).toEqual({ status: 'current' });
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(await readFile(join(devtools, 'cargo-home/registry/index/crate'), 'utf8')).toBe(
      'task-update',
    );
    const stored = join(f.store, 'shared/cargo-registry', key('a'), 'payload/registry/index/crate');
    expect(await readFile(stored, 'utf8')).toBe('index');
    expect((await readFile(exclude, 'utf8')).match(/\.mitzo-devtools\//g)).toHaveLength(1);
    expect(buildCacheRoot(join(nested, 'src'), ['/elsewhere', workspace])).toBe(workspace);
  });

  it('provides a toolchain only for one exact, supported, seeded pin', async () => {
    const f = await fixture();
    await f.publish(
      'rust-toolchain',
      toolchainKey('1.96.0'),
      { 'bin/cargo': 'cargo' },
      { selector: '1.96.0' },
    );
    const cases: Array<[string, Record<string, string>, string]> = [
      // Without a pin the host's default toolchain and overrides stay in effect.
      ['unpinned', {}, 'unpinned'],
      ['seeded', { 'rust-toolchain': '1.96.0\n' }, 'hit'],
      ['unseeded', { 'rust-toolchain': 'nightly-2026-01-01\n' }, 'miss'],
      // The seed carries clippy and rustfmt, so a pin asking only for those (as
      // mitzo-core's does, with the minimal profile) is still served.
      [
        'seeded-components',
        {
          'rust-toolchain.toml':
            '[toolchain]\nchannel = "1.96.0"\ncomponents = ["rustfmt", "clippy"]\nprofile = "minimal"\n',
        },
        'hit',
      ],
      [
        'multiline-components',
        {
          'rust-toolchain.toml':
            '[toolchain]\nchannel = "1.96.0"\ncomponents = [\n  "clippy",\n]\n',
        },
        'hit',
      ],
      [
        'other-components',
        { 'rust-toolchain.toml': '[toolchain]\nchannel = "1.96.0"\ncomponents = ["rust-src"]\n' },
        'unsupported_pin',
      ],
      // rustup's default profile also carries rust-docs, which the seed lacks.
      [
        'default-profile',
        { 'rust-toolchain.toml': '[toolchain]\nchannel = "1.96.0"\nprofile = "default"\n' },
        'unsupported_pin',
      ],
      [
        'targets',
        {
          'rust-toolchain.toml':
            '[toolchain]\nchannel = "1.96.0"\ntargets = ["wasm32-unknown-unknown"]\n',
        },
        'unsupported_pin',
      ],
      ['path', { 'rust-toolchain.toml': '[toolchain]\npath = "/opt/rust"\n' }, 'unsupported_pin'],
      ['unusual', { 'rust-toolchain': 'Stable\n' }, 'unsupported_pin'],
      [
        'conflicting',
        { 'rust-toolchain': '1.96.0\n', 'other/rust-toolchain': '1.95.0\n' },
        'ambiguous_pin',
      ],
    ];
    for (const [name, files, expected] of cases) {
      const workspace = join(f.root, name);
      await mkdir(workspace);
      for (const [file, content] of Object.entries(files))
        await write(join(workspace, file), content);
      const kinds = await provisionBuildCaches({ root: workspace, store: f.store });
      expect([name, kinds['rust-toolchain']]).toEqual([name, expected]);
      expect(
        Object.hasOwn(workspaceBuildCacheEnvironment(workspace, '/bin'), 'RUSTUP_TOOLCHAIN'),
      ).toBe(expected === 'hit');
    }
    // Removing the pin withdraws a previously provided toolchain.
    await rm(join(f.root, 'seeded', 'rust-toolchain'));
    await provisionBuildCaches({ root: join(f.root, 'seeded'), store: f.store });
    expect(workspaceBuildCacheEnvironment(join(f.root, 'seeded'), '/bin')).not.toHaveProperty(
      'RUSTUP_TOOLCHAIN',
    );
  });

  it('runs without the store and provisions only Mitzo task workspaces', async () => {
    const f = await fixture();
    const { workspace } = await f.worktree('missing');
    expect(
      await provisionWorkspaceBuildCaches(workspace, { store: f.store, provisioner: inProcess }),
    ).toEqual({
      status: 'ready',
      kinds: { 'cargo-registry': 'miss', 'npm-cache': 'miss', 'rust-toolchain': 'unpinned' },
    });
    // An empty CARGO_HOME would hide the host's ~/.cargo configuration; an
    // empty npm cache still replaces a per-launch one.
    expect(workspaceBuildCacheEnvironment(workspace, '/bin')).toEqual({
      npm_config_cache: join(workspace, '.mitzo-devtools', 'npm-cache'),
    });

    inProcess.mockClear();
    // A checkout that is not a task workspace (BASE_REPO, a chosen cwd, $HOME).
    const main = join(f.root, 'main-checkout');
    await write(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await mkdir(join(main, '.git', 'info'));
    const plain = join(f.root, 'plain');
    await mkdir(plain);
    for (const directory of [plain, main])
      expect(
        await provisionWorkspaceBuildCaches(directory, { store: f.store, provisioner: inProcess }),
      ).toEqual({ status: 'ineligible' });
    expect(inProcess).not.toHaveBeenCalled();
    expect(await readdir(plain)).toEqual([]);

    // A self-contained task clone gets its in-workspace exclude from the
    // sandboxed side; a `.git` file naming another worktree's admin directory
    // never makes the host write that repository's exclude file.
    const other = await f.worktree('other');
    const clone = join(main, '.claude', 'repository-tasks', 'clone');
    await write(join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const forged = join(main, '.claude', 'repository-tasks', 'forged');
    await write(join(forged, '.git'), `gitdir: ${other.admin}\n`);
    for (const directory of [clone, forged])
      expect(
        await provisionWorkspaceBuildCaches(directory, { store: f.store, provisioner: inProcess }),
      ).toMatchObject({ status: 'ready' });
    expect(await readFile(join(clone, '.git', 'info', 'exclude'), 'utf8')).toBe(
      '.mitzo-devtools/\n',
    );
    expect(await readFile(other.exclude, 'utf8')).not.toContain('.mitzo-devtools');

    // vitest.config.ts switches the host store off, so runtimes under test
    // never clone the developer's real store into fixture workspaces.
    expect(workspaceBuildCacheStore()).toBeNull();
    expect(await provisionWorkspaceBuildCaches(workspace)).toEqual({ status: 'disabled' });
  });

  it('never follows a link or blocks on a FIFO the task plants in files the host reads', async () => {
    const f = await fixture();
    const workspace = join(f.root, 'planted');
    const toolchains = join(workspace, '.mitzo-devtools', 'rust-toolchains');
    await write(join(toolchains, 'k', 'bin', 'cargo'), 'cargo');
    await write(join(f.root, 'outside.json'), JSON.stringify({ pin: '1.96.0', key: 'k' }));
    await symlink(join(f.root, 'outside.json'), join(toolchains, 'selection.json'));
    expect(workspaceBuildCacheEnvironment(workspace, '/bin')).toEqual({});
    await rm(join(toolchains, 'selection.json'));
    execFileSync('/usr/bin/mkfifo', [join(toolchains, 'selection.json')]);
    execFileSync('/usr/bin/mkfifo', [join(workspace, 'rust-toolchain')]);
    // Both return instead of hanging the server's event loop or a pool thread.
    expect(workspaceBuildCacheEnvironment(workspace, '/bin')).toEqual({});
    expect(await buildCachesCurrent(workspace)).toBe(false);
    expect(await readTaskFile(join(workspace, 'rust-toolchain'))).toBeNull();
  });

  it('stops waiting when the turn is cancelled while provisioning continues', async () => {
    const f = await fixture();
    const { workspace } = await f.worktree('slow');
    let finish!: () => void;
    const slow = vi.fn<BuildCacheProvisioner>(
      () =>
        new Promise((settle) => {
          finish = () =>
            settle({ 'cargo-registry': 'hit', 'npm-cache': 'hit', 'rust-toolchain': 'unpinned' });
        }),
    );
    const abort = new AbortController();
    const waiting = provisionWorkspaceBuildCaches(workspace, {
      store: f.store,
      provisioner: slow,
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    abort.abort();
    expect(await waiting).toEqual({ status: 'pending' });
    // A later launch joins the same provisioning instead of starting another.
    const joined = provisionWorkspaceBuildCaches(workspace, { store: f.store, provisioner: slow });
    finish();
    expect(await joined).toMatchObject({ status: 'ready' });
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('provisions in a sandboxed command that can write only the workspace, without network', async () => {
    sandbox.execute.mockResolvedValueOnce({
      content:
        'progress\n{"kinds":{"cargo-registry":"hit","npm-cache":"miss","rust-toolchain":"unpinned"}}\n',
      isError: false,
    });
    const signal = new AbortController().signal;
    expect(await sandboxedBuildCacheProvisioner({ root: '/ws', store: '/store', signal })).toEqual({
      'cargo-registry': 'hit',
      'npm-cache': 'miss',
      'rust-toolchain': 'unpinned',
    });
    const options = sandbox.execute.mock.calls[0][0];
    expect(options).toMatchObject({
      cwd: '/ws',
      writableRoots: ['/ws'],
      deniedRoots: ['/private/auth'],
      signal,
    });
    expect(options).not.toHaveProperty('networkAccess');
    expect(options.command).toMatch(/scripts\/lib\/workspace-build-caches\.mjs' '\/ws' '\/store'$/);

    sandbox.execute.mockResolvedValueOnce({
      content: '{"error":"EACCES","stage":"npm","message":"EACCES: permission denied"}',
      isError: true,
    });
    await expect(
      sandboxedBuildCacheProvisioner({ root: '/ws', store: '/store', signal }),
    ).rejects.toMatchObject({ code: 'EACCES', stage: 'npm', message: /permission denied/ });
    // A sandbox that fails before the child reports keeps a bounded output tail.
    sandbox.execute.mockResolvedValueOnce({ content: 'sandbox-exec: denied', isError: true });
    await expect(
      sandboxedBuildCacheProvisioner({ root: '/ws', store: '/store', signal }),
    ).rejects.toMatchObject({
      code: 'sandboxed_provision_failed',
      message: /sandbox-exec: denied/,
    });
  });
});
