import { execFileSync } from 'node:child_process';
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
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  gitIgnoredDirectories,
  inspectGitWorkspace,
  isPublishedRemoteUrl,
  isTaggedCacheDirectory,
  removeTree,
  restoreGitWorkspaceSnapshot,
  retireGitWorkspace,
} from '../git-workspace-retirement.js';

/** Each test spawns tens of git subprocesses; their time scales with host load. */
vi.setConfig({ testTimeout: 20_000 });

const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Offline',
  GIT_AUTHOR_EMAIL: 'offline@example.invalid',
  GIT_COMMITTER_NAME: 'Offline',
  GIT_COMMITTER_EMAIL: 'offline@example.invalid',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    env,
  }).trim();

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** An upstream bare repository, a clone whose origin URL looks published (so
 * its remote-tracking refs count as pushed) and an archive root. */
async function fixture() {
  root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-git-retire-')));
  const upstream = join(root, 'upstream.git');
  const seed = join(root, 'seed');
  await mkdir(seed);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'README.md'), 'base\n');
  await writeFile(join(seed, '.gitignore'), 'node_modules/\n.env\nbuild-output/\n.nested/\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  execFileSync('git', ['clone', '-q', '--bare', seed, upstream], { env });
  const clone = async (name: string) => {
    const path = join(root!, name);
    execFileSync('git', ['clone', '-q', upstream, path], { env });
    git(path, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
    return path;
  };
  const archives = join(root, 'archives');
  await mkdir(archives, { mode: 0o700 });
  return { upstream, clone, archives };
}

async function addCaches(path: string) {
  await mkdir(join(path, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(path, 'node_modules', 'dep', 'index.js'), 'x'.repeat(4096));
  await mkdir(join(path, '.mitzo-devtools', 'cache'), { recursive: true });
  await writeFile(join(path, '.mitzo-devtools', 'cache', 'blob'), 'cache');
}

/** Workspace build caches (workspace-build-caches.ts): private store clones. */
async function addBuildCaches(path: string) {
  const devtools = join(path, '.mitzo-devtools');
  for (const file of [
    'cargo-home/registry/cache/crate.crate',
    'npm-cache/_cacache/tarball',
    `rust-toolchains/${'k'.repeat(64)}/bin/cargo`,
  ]) {
    await mkdir(dirname(join(devtools, file)), { recursive: true });
    await writeFile(join(devtools, file), 'cache');
  }
  await writeFile(join(devtools, 'rust-toolchains', 'selection.json'), '{}');
}

async function exists(path: string) {
  return !!(await lstat(path).catch(() => undefined));
}

describe('published remotes', () => {
  it('counts only network remotes as published', () => {
    expect(isPublishedRemoteUrl('https://github.com/o/r.git')).toBe(true);
    expect(isPublishedRemoteUrl('git@github.com:o/r.git')).toBe(true);
    expect(isPublishedRemoteUrl('ssh://git@host/r.git')).toBe(true);
    expect(isPublishedRemoteUrl('/Users/me/source')).toBe(false);
    expect(isPublishedRemoteUrl('file:///Users/me/source')).toBe(false);
    expect(isPublishedRemoteUrl('../sibling')).toBe(false);
  });
});

describe('tree removal', () => {
  it('never unlocks the target of a link it cannot delete', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-remove-tree-')));
    const outside = join(root, 'outside', 'child');
    const locked = join(root, 'locked');
    await mkdir(outside, { recursive: true });
    await mkdir(locked);
    await symlink(join(root, 'outside'), join(locked, 'link'));
    for (const directory of [outside, locked]) await chmod(directory, 0o500);
    try {
      await expect(removeTree(join(locked, 'link'))).rejects.toMatchObject({ code: 'EACCES' });
      expect((await lstat(outside)).mode & 0o777).toBe(0o500);
    } finally {
      for (const directory of [outside, locked]) await chmod(directory, 0o700);
    }
  });
});

describe('git workspace retirement', () => {
  it('deletes a clean, pushed independent clone without archiving its caches', async () => {
    const f = await fixture();
    const path = await f.clone('clean');
    // Hook and fsmonitor settings (husky sets core.hooksPath) are overridden on every call.
    git(path, 'config', 'core.hooksPath', '.husky/_');
    git(path, 'config', 'core.fsmonitor', 'true');
    await addCaches(path);
    const inspection = await inspectGitWorkspace(path);
    expect(inspection).toMatchObject({ kind: 'independent', cleanAndPushed: true, merged: true });
    const result = await retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-1' });
    expect(result.snapshot.clean).toBe(true);
    expect(await exists(path)).toBe(false);
    const files = await readdir(result.snapshot.directory);
    expect(files).toEqual(['manifest.json']);
  });

  it('logs each workspace deletion with its reason, snapshot and bytes freed', async () => {
    const f = await fixture();
    const path = await f.clone('logged');
    await writeFile(join(path, 'README.md'), 'dirty\n');
    const log = { info: vi.fn(), warn: vi.fn() };
    const result = await retireGitWorkspace(path, {
      archiveRoot: f.archives,
      operationId: 'op-log',
      reason: 'chat-removal',
      log,
    });
    expect(log.info).toHaveBeenCalledWith(
      'workspace deleted',
      expect.objectContaining({
        directory: path,
        reason: 'chat-removal',
        policy: 'git-workspace-retirement',
        snapshot: result.snapshot.directory,
        cleanAndPushed: false,
        freedBytes: expect.any(Number),
      }),
    );
  });

  it('deletes a clean, pushed linked worktree and its worktree registration', async () => {
    const f = await fixture();
    const main = await f.clone('main-checkout');
    const linked = join(root!, 'linked');
    // Per-worktree config enabled, but this worktree has no config.worktree file
    // (Git exits 128 reading it); a worktree that has one is still allowlisted.
    git(main, 'config', 'extensions.worktreeConfig', 'true');
    git(main, 'worktree', 'add', '-q', '-b', 'session/one', linked, 'origin/main');
    const guarded = join(root!, 'guarded');
    git(main, 'worktree', 'add', '-q', '-b', 'session/guarded', guarded, 'origin/main');
    git(guarded, 'config', '--worktree', 'filter.evil.clean', 'touch /tmp/should-not-run');
    expect((await inspectGitWorkspace(guarded)).refusal).toMatchObject({
      code: 'git_config_not_allowlisted',
    });
    await addCaches(linked);
    const inspection = await inspectGitWorkspace(linked);
    expect(inspection).toMatchObject({ kind: 'linked', cleanAndPushed: true });
    expect(inspection.refusal).toBeUndefined();
    await retireGitWorkspace(linked, { archiveRoot: f.archives, operationId: 'op-2' });
    expect(await exists(linked)).toBe(false);
    expect(git(main, 'worktree', 'list', '--porcelain')).not.toContain(linked);
  });

  describe('a retirement that fails before deleting', () => {
    it('removes its partial snapshot and keeps the workspace when the patch is too large', async () => {
      const f = await fixture();
      const path = await f.clone('too-large');
      await writeFile(join(path, 'README.md'), 'an uncommitted change larger than the limit\n');
      await expect(
        retireGitWorkspace(path, {
          archiveRoot: f.archives,
          operationId: 'op-big',
          maxPatchBytes: 16,
        }),
      ).rejects.toMatchObject({ code: 'patch_too_large' });
      expect(await exists(join(f.archives, 'op-big'))).toBe(false);
      expect(await readFile(join(path, 'README.md'), 'utf8')).toContain('uncommitted change');
    });

    it('removes its snapshot when the owner withdraws before deletion', async () => {
      const f = await fixture();
      const path = await f.clone('withdrawn');
      await writeFile(join(path, 'README.md'), 'dirty\n');
      await expect(
        retireGitWorkspace(path, {
          archiveRoot: f.archives,
          operationId: 'op-fence',
          assertCurrent: async (stage) => {
            if (stage === 'before-remove') throw new Error('owner changed');
          },
        }),
      ).rejects.toThrow('owner changed');
      expect(await exists(join(f.archives, 'op-fence'))).toBe(false);
      expect(await exists(path)).toBe(true);
    });

    it('reports the original failure when its snapshot cannot be removed', async () => {
      const f = await fixture();
      const path = await f.clone('stuck-snapshot');
      await writeFile(join(path, 'README.md'), 'dirty\n');
      try {
        await expect(
          retireGitWorkspace(path, {
            archiveRoot: f.archives,
            operationId: 'op-stuck',
            assertCurrent: async (stage) => {
              if (stage !== 'before-remove') return;
              await chmod(f.archives, 0o500);
              throw new Error('owner changed');
            },
          }),
        ).rejects.toThrow('owner changed');
      } finally {
        await chmod(f.archives, 0o700);
      }
      expect(await exists(path)).toBe(true);
    });

    it('never removes a snapshot directory it did not create', async () => {
      const f = await fixture();
      const path = await f.clone('collision');
      await writeFile(join(path, 'README.md'), 'dirty\n');
      await mkdir(join(f.archives, 'op-taken'), { recursive: true });
      await writeFile(join(f.archives, 'op-taken', 'manifest.json'), '{}');
      await expect(
        retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-taken' }),
      ).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(join(f.archives, 'op-taken', 'manifest.json'), 'utf8')).toBe('{}');
      expect(await exists(path)).toBe(true);
    });
  });

  it('keeps unpushed and dirty work as bundle plus patch, never caches, and restores it', async () => {
    const f = await fixture();
    const path = await f.clone('dirty');
    git(path, 'checkout', '-qb', 'feature');
    await writeFile(join(path, 'feature.txt'), 'committed but unpushed\n');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'unpushed');
    await writeFile(join(path, 'README.md'), 'edited and uncommitted\n');
    await writeFile(join(path, 'untracked.txt'), 'new file\n');
    await writeFile(join(path, '.env'), 'SECRET_NAME=value\n');
    await addCaches(path);
    await addBuildCaches(path);
    const inspection = await inspectGitWorkspace(path);
    expect(inspection).toMatchObject({ cleanAndPushed: false, dirty: true, unpushedCommits: 1 });
    expect(inspection.ignoredFiles).toEqual(['.env']);

    const result = await retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-3' });
    expect(await exists(path)).toBe(false);
    const snapshotFiles = (await readdir(result.snapshot.directory)).sort();
    expect(snapshotFiles).toEqual(
      ['ignored.tar', 'manifest.json', 'uncommitted.patch', 'unpushed.bundle'].sort(),
    );
    const tarListing = execFileSync(
      'tar',
      ['-tf', join(result.snapshot.directory, 'ignored.tar')],
      {
        encoding: 'utf8',
      },
    );
    expect(tarListing).toContain('.env');
    expect(tarListing).not.toContain('node_modules');
    expect(tarListing).not.toContain('.mitzo-devtools');
    const patch = await readFile(join(result.snapshot.directory, 'uncommitted.patch'), 'utf8');
    expect(patch).toContain('untracked.txt');
    expect(patch).not.toContain('.mitzo-devtools');

    const restored = join(root!, 'restored');
    await restoreGitWorkspaceSnapshot(result.snapshot.directory, restored, { source: f.upstream });
    expect(git(restored, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature');
    expect(git(restored, 'log', '-1', '--format=%s')).toBe('unpushed');
    expect(await readFile(join(restored, 'feature.txt'), 'utf8')).toBe('committed but unpushed\n');
    expect(await readFile(join(restored, 'README.md'), 'utf8')).toBe('edited and uncommitted\n');
    expect(await readFile(join(restored, 'untracked.txt'), 'utf8')).toBe('new file\n');
    expect(await readFile(join(restored, '.env'), 'utf8')).toBe('SECRET_NAME=value\n');
    expect(await exists(join(restored, 'node_modules'))).toBe(false);
  });

  it('bundles a linked worktree branch so it restores after the branch is deleted', async () => {
    const f = await fixture();
    const main = await f.clone('main-for-linked');
    const linked = join(root!, 'linked-dirty');
    git(main, 'worktree', 'add', '-q', '-b', 'session/two', linked, 'origin/main');
    await writeFile(join(linked, 'work.txt'), 'linked commit\n');
    git(linked, 'add', '.');
    git(linked, 'commit', '-qm', 'linked unpushed');
    await writeFile(join(linked, 'work.txt'), 'linked commit\nand an edit\n');
    const result = await retireGitWorkspace(linked, {
      archiveRoot: f.archives,
      operationId: 'op-4',
    });
    expect(await exists(linked)).toBe(false);
    git(main, 'branch', '-D', 'session/two');
    const restored = join(root!, 'linked-restored');
    await restoreGitWorkspaceSnapshot(result.snapshot.directory, restored, {
      commonRepository: main,
    });
    expect(git(restored, 'log', '-1', '--format=%s')).toBe('linked unpushed');
    expect(await readFile(join(restored, 'work.txt'), 'utf8')).toBe('linked commit\nand an edit\n');
  });

  it('snapshots a nested clone inside an ignored directory and restores it', async () => {
    const f = await fixture();
    const outer = await f.clone('outer');
    const nested = join(outer, '.nested', 'inner');
    await mkdir(join(outer, '.nested'));
    execFileSync('git', ['clone', '-q', f.upstream, nested], { env });
    git(nested, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
    await writeFile(join(nested, 'inner.txt'), 'nested unpushed\n');
    git(nested, 'add', '.');
    git(nested, 'commit', '-qm', 'nested work');
    await addCaches(nested);
    const inspection = await inspectGitWorkspace(outer);
    expect(inspection.cleanAndPushed).toBe(false);
    expect(inspection.nested).toEqual([
      expect.objectContaining({ path: '.nested/inner', unpushedCommits: 1 }),
    ]);
    const result = await retireGitWorkspace(outer, {
      archiveRoot: f.archives,
      operationId: 'op-5',
    });
    expect(await exists(outer)).toBe(false);
    const restored = join(root!, 'outer-restored');
    await restoreGitWorkspaceSnapshot(result.snapshot.directory, restored, {
      sources: { 'https://example.invalid/team/repo.git': f.upstream },
    });
    expect(await readFile(join(restored, '.nested', 'inner', 'inner.txt'), 'utf8')).toBe(
      'nested unpushed\n',
    );
    expect(await exists(join(restored, '.nested', 'inner', 'node_modules'))).toBe(false);
  });

  it('counts only the remote default branch as published, so a deleted remote branch loses nothing', async () => {
    const f = await fixture();
    const path = await f.clone('feature-pushed');
    git(path, 'checkout', '-qb', 'feature');
    await writeFile(join(path, 'feature.txt'), 'pushed but never merged\n');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'feature work');
    git(path, 'push', '-q', f.upstream, 'feature');
    // A remote-tracking ref for the pushed branch, as after a fetch.
    git(path, 'update-ref', 'refs/remotes/origin/feature', 'HEAD');
    const inspection = await inspectGitWorkspace(path);
    expect(inspection).toMatchObject({ unpushedCommits: 1, cleanAndPushed: false });
    const result = await retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-8' });
    execFileSync('git', ['-C', f.upstream, 'branch', '-D', 'feature'], { env });
    const restored = join(root!, 'feature-restored');
    await restoreGitWorkspaceSnapshot(result.snapshot.directory, restored, { source: f.upstream });
    expect(await readFile(join(restored, 'feature.txt'), 'utf8')).toBe('pushed but never merged\n');
  });

  it('fetches the published origin when a local source is older than a clean snapshot head', async () => {
    const f = await fixture();
    const oldSource = await f.clone('old-source');
    const pusher = await f.clone('pusher');
    await writeFile(join(pusher, 'newer.txt'), 'merged upstream later\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-qm', 'newer main');
    git(pusher, 'push', '-q', f.upstream, 'HEAD:main');
    const path = await f.clone('clean-newer');
    const result = await retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-9' });
    expect(result.snapshot.clean).toBe(true);
    // Resolve the published origin URL to the local upstream, as a network would.
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.${f.upstream}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://example.invalid/team/repo.git');
    try {
      const restored = join(root!, 'clean-newer-restored');
      await restoreGitWorkspaceSnapshot(result.snapshot.directory, restored, { source: oldSource });
      expect(git(restored, 'log', '-1', '--format=%s')).toBe('newer main');
      expect(await readFile(join(restored, 'newer.txt'), 'utf8')).toBe('merged upstream later\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is not merged while it has uncommitted work, and ignores unrelated ref updates', async () => {
    const f = await fixture();
    const main = await f.clone('main-busy');
    const linked = join(root!, 'linked-busy');
    git(main, 'worktree', 'add', '-q', '-b', 'session/busy', linked, 'origin/main');
    await writeFile(join(linked, 'README.md'), 'uncommitted edit on main\n');
    expect(await inspectGitWorkspace(linked)).toMatchObject({ merged: false, dirty: true });
    await writeFile(join(linked, 'README.md'), 'base\n');
    const before = await inspectGitWorkspace(linked);
    expect(before).toMatchObject({ merged: true, cleanAndPushed: true });
    // Another session commits on its own branch in the shared repository.
    git(main, 'branch', 'session/other', 'origin/main');
    git(main, 'update-ref', 'refs/remotes/origin/elsewhere', 'origin/main');
    expect((await inspectGitWorkspace(linked)).fingerprint).toBe(before.fingerprint);
  });

  it('reports which directories git ignores so tracked lookalikes are never treated as caches', async () => {
    const f = await fixture();
    const path = await f.clone('lookalike');
    await mkdir(join(path, 'coverage'));
    await writeFile(join(path, 'coverage', 'source.txt'), 'tracked content\n');
    git(path, 'add', 'coverage');
    git(path, 'commit', '-qm', 'tracked coverage directory');
    await addCaches(path);
    expect(await gitIgnoredDirectories(path, ['coverage', 'node_modules'])).toEqual([
      'node_modules',
    ]);
  });

  it('never treats an ignored directory holding tracked files as a cache', async () => {
    const f = await fixture();
    const path = await f.clone('forced');
    await addCaches(path);
    git(path, 'add', '-f', 'node_modules/dep/index.js');
    git(path, 'commit', '-qm', 'vendored dependency');
    expect(await gitIgnoredDirectories(path, ['node_modules'])).toEqual([]);
  });

  it('treats an ignored directory with a cache directory tag as regenerable build output', async () => {
    const f = await fixture();
    const path = await f.clone('cargo');
    // Cargo writes this tag into target/ (Cache Directory Tagging Specification).
    await mkdir(join(path, 'build-output', 'debug', '.fingerprint'), { recursive: true });
    await writeFile(
      join(path, 'build-output', 'CACHEDIR.TAG'),
      'Signature: 8a477f597d28d172789f06886806bc55\n# created by cargo\n',
    );
    await writeFile(join(path, 'build-output', 'debug', 'app'), 'x'.repeat(4096), { mode: 0o755 });
    await mkdir(join(path, 'build-output', 'debug', 'deps'));
    await writeFile(join(path, 'build-output', 'debug', 'deps', 'app-0123456789abcdef'), '');
    expect(await isTaggedCacheDirectory(join(path, 'build-output'))).toBe(true);
    const inspection = await inspectGitWorkspace(path);
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.ignoredFiles).toEqual([]);
    expect(inspection).toMatchObject({ cleanAndPushed: true });

    // A tag without the specification's signature is ordinary ignored data.
    await writeFile(join(path, 'build-output', 'CACHEDIR.TAG'), 'not a cache\n');
    expect(await isTaggedCacheDirectory(join(path, 'build-output'))).toBe(false);
    expect((await inspectGitWorkspace(path)).ignoredFiles).toEqual([
      'build-output/CACHEDIR.TAG',
      'build-output/debug/app',
      'build-output/debug/deps/app-0123456789abcdef',
    ]);
    expect(await isTaggedCacheDirectory(join(path, 'missing'))).toBe(false);
  });

  it('snapshots a file kept by hand inside tagged build output, or refuses to retire it', async () => {
    const f = await fixture();
    const path = await f.clone('cargo-by-hand');
    const target = join(path, 'build-output');
    await mkdir(join(target, 'debug', '.fingerprint'), { recursive: true });
    await writeFile(
      join(target, 'CACHEDIR.TAG'),
      'Signature: 8a477f597d28d172789f06886806bc55\n# created by cargo\n',
    );
    await mkdir(join(target, 'scratch'));
    await writeFile(join(target, 'scratch', 'Cargo.toml'), 'by hand\n');
    const inspection = await inspectGitWorkspace(path);
    expect(inspection.cleanAndPushed).toBe(false);
    expect(inspection.ignoredFiles).toContain('build-output/scratch/Cargo.toml');

    // Real build output is over the archive limit: the workspace stays, naming the file.
    const large = join(target, 'debug', 'libapp-0123456789abcdef.rlib');
    await writeFile(large, '');
    await truncate(large, 300 * 1024 * 1024);
    await expect(
      retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-large' }),
    ).rejects.toMatchObject({
      code: 'ignored_data_too_large',
      message: expect.stringContaining('build-output/scratch/Cargo.toml'),
    });
    expect(await exists(join(target, 'scratch', 'Cargo.toml'))).toBe(true);
    await rm(large);

    const { snapshot } = await retireGitWorkspace(path, {
      archiveRoot: f.archives,
      operationId: 'op-by-hand',
    });
    expect(await exists(path)).toBe(false);
    const restored = join(f.archives, 'restored');
    await mkdir(restored);
    execFileSync('tar', ['-xf', join(snapshot.directory, 'ignored.tar'), '-C', restored]);
    expect(await readFile(join(restored, 'build-output', 'scratch', 'Cargo.toml'), 'utf8')).toBe(
      'by hand\n',
    );
  });

  it.each([
    ['a file beside it', 'notes.md', 'coverage/result.md'],
    ['only the file inside it', undefined, 'coverage/result.md'],
    ['a dependency by name', 'notes.md', 'node_modules/mine/index.js'],
  ])('snapshots a cache name inside build output with other files: %s', async (_, beside, file) => {
    const f = await fixture();
    const path = await f.clone('cargo-cache-name');
    const target = join(path, 'build-output');
    await mkdir(dirname(join(target, file)), { recursive: true });
    await writeFile(
      join(target, 'CACHEDIR.TAG'),
      'Signature: 8a477f597d28d172789f06886806bc55\n# created by cargo\n',
    );
    await writeFile(join(target, file), 'by hand\n');
    if (beside) await writeFile(join(target, beside), 'by hand\n');
    const inspection = await inspectGitWorkspace(path);
    expect(inspection.cleanAndPushed).toBe(false);
    expect(inspection.ignoredFiles).toContain(`build-output/${file}`);
  });

  it.each(['build-output/coverage', 'build-output/tmp/coverage', 'coverage'])(
    'inspects a Git checkout inside a directory named like a cache: %s',
    async (cache) => {
      const f = await fixture();
      const outer = await f.clone('cache-outer');
      await writeFile(join(outer, '.git', 'info', 'exclude'), 'coverage/\n');
      await mkdir(join(outer, 'build-output'));
      await writeFile(
        join(outer, 'build-output', 'CACHEDIR.TAG'),
        'Signature: 8a477f597d28d172789f06886806bc55\n',
      );
      const inner = join(outer, cache, 'inner');
      await mkdir(dirname(inner), { recursive: true });
      await writeFile(join(outer, cache, 'notes.md'), 'by hand\n');
      execFileSync('git', ['clone', '-q', f.upstream, inner], { env });
      git(inner, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
      await writeFile(join(inner, 'work.txt'), 'unpublished\n');
      git(inner, 'add', 'work.txt');
      git(inner, 'commit', '-qm', 'nested work');
      const inspection = await inspectGitWorkspace(outer);
      expect(inspection.nested).toEqual([
        expect.objectContaining({ path: `${cache}/inner`, unpushedCommits: 1 }),
      ]);
      expect(inspection.ignoredFiles).toContain(`${cache}/notes.md`);
    },
  );

  it('never treats a tagged directory that is a Git checkout as build output', async () => {
    const f = await fixture();
    const outer = await f.clone('tagged-outer');
    const nested = join(outer, '.nested');
    execFileSync('git', ['clone', '-q', f.upstream, nested], { env });
    git(nested, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
    await writeFile(join(nested, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    await writeFile(join(nested, 'work.txt'), 'unpublished\n');
    git(nested, 'add', 'work.txt');
    git(nested, 'commit', '-qm', 'nested work');
    expect(await isTaggedCacheDirectory(nested)).toBe(false);
    expect((await inspectGitWorkspace(outer)).nested).toEqual([
      expect.objectContaining({ path: '.nested', unpushedCommits: 1 }),
    ]);
  });

  it('inspects a Git checkout nested deep inside tagged build output instead of skipping it', async () => {
    const f = await fixture();
    const outer = await f.clone('deep-outer');
    const output = join(outer, 'build-output');
    await mkdir(join(output, 'tmp'), { recursive: true });
    await writeFile(join(output, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    const inner = join(output, 'tmp', 'fixture');
    execFileSync('git', ['clone', '-q', f.upstream, inner], { env });
    git(inner, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
    await writeFile(join(inner, 'work.txt'), 'unpublished\n');
    git(inner, 'add', 'work.txt');
    git(inner, 'commit', '-qm', 'deep work');
    expect(await isTaggedCacheDirectory(output)).toBe(false);
    expect((await inspectGitWorkspace(outer)).nested).toEqual([
      expect.objectContaining({ path: 'build-output/tmp/fixture', unpushedCommits: 1 }),
    ]);
  });

  it('retains a workspace whose repository config could execute commands', async () => {
    const f = await fixture();
    const path = await f.clone('filtered');
    git(path, 'config', 'filter.evil.clean', 'touch /tmp/should-not-run');
    const inspection = await inspectGitWorkspace(path);
    expect(inspection.refusal).toMatchObject({ code: 'git_config_not_allowlisted' });
    await expect(
      retireGitWorkspace(path, { archiveRoot: f.archives, operationId: 'op-6' }),
    ).rejects.toMatchObject({ code: 'git_config_not_allowlisted' });
    expect(await exists(path)).toBe(true);
  });

  it('retains a workspace whose object alternates are missing, naming the cause', async () => {
    const f = await fixture();
    const outer = await f.clone('alternates-outer');
    const nested = join(outer, '.nested');
    execFileSync('git', ['clone', '-q', f.upstream, nested], { env });
    git(nested, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
    const alternates = (path: string) => join(path, '.git', 'objects', 'info', 'alternates');
    await writeFile(alternates(nested), `# comment\n${join(root!, 'deleted', 'objects')}\n`);
    const inspection = await inspectGitWorkspace(outer);
    expect(inspection.refusal).toMatchObject({
      code: 'alternates_missing',
      detail: expect.stringContaining('.nested'),
    });
    await expect(
      retireGitWorkspace(outer, { archiveRoot: f.archives, operationId: 'alternates' }),
    ).rejects.toMatchObject({ code: 'alternates_missing' });
    expect(await exists(join(nested, 'README.md'))).toBe(true);
    expect(await readdir(f.archives)).toEqual([]);
    // The workspace's own alternates are checked too; relative paths resolve
    // against its objects directory.
    await rm(nested, { recursive: true });
    await writeFile(alternates(outer), '../../missing-objects\n');
    expect((await inspectGitWorkspace(outer)).refusal?.code).toBe('alternates_missing');
    // Alternates are followed transitively, as Git does.
    const middle = join(root!, 'middle', 'objects');
    await mkdir(join(middle, 'info'), { recursive: true });
    await writeFile(join(middle, 'info', 'alternates'), '../../gone/objects\n');
    await writeFile(alternates(outer), `${middle}\n`);
    expect((await inspectGitWorkspace(outer)).refusal).toMatchObject({
      code: 'alternates_missing',
      detail: expect.stringContaining(join(root!, 'gone', 'objects')),
    });
    // C-quoted entries (Git quotes unusual bytes) are unquoted before checking.
    const quoted = join(root!, 'q"\u00e9', 'objects');
    await mkdir(join(quoted, 'info'), { recursive: true });
    await writeFile(
      join(middle, 'info', 'alternates'),
      `"${join(root!, 'q\\"\\303\\251')}/objects"\n`,
    );
    expect((await inspectGitWorkspace(outer)).refusal).toBeUndefined();
  });

  it('retains the workspace when it changes after the snapshot', async () => {
    const f = await fixture();
    const path = await f.clone('racing');
    await writeFile(join(path, 'README.md'), 'first edit\n');
    let raced = false;
    await expect(
      retireGitWorkspace(path, {
        archiveRoot: f.archives,
        operationId: 'op-7',
        assertCurrent: async (stage) => {
          if (stage === 'before-remove' && !raced) {
            raced = true;
            await writeFile(join(path, 'README.md'), 'edit after snapshot\n');
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'workspace_changed_during_retirement' });
    expect(raced).toBe(true);
    expect(await readFile(join(path, 'README.md'), 'utf8')).toBe('edit after snapshot\n');
  });

  it('retains the workspace when a file appears in its build output after the snapshot', async () => {
    const f = await fixture();
    const path = await f.clone('racing-output');
    const target = join(path, 'build-output');
    await mkdir(join(target, 'debug', '.fingerprint'), { recursive: true });
    await writeFile(
      join(target, 'CACHEDIR.TAG'),
      'Signature: 8a477f597d28d172789f06886806bc55\n# created by cargo\n',
    );
    const late = join(target, 'late.md');
    await expect(
      retireGitWorkspace(path, {
        archiveRoot: f.archives,
        operationId: 'op-late',
        assertCurrent: async (stage) => {
          if (stage === 'before-remove') await writeFile(late, 'by hand\n');
        },
      }),
    ).rejects.toMatchObject({ code: 'workspace_changed_during_retirement' });
    expect(await readFile(late, 'utf8')).toBe('by hand\n');
  });
});

describe('keeping the workspace directory', () => {
  it('empties an independent checkout but keeps its directory identity, and restores it', async () => {
    const f = await fixture();
    const path = await f.clone('kept');
    git(path, 'switch', '-qc', 'feature');
    await writeFile(join(path, 'work.txt'), 'unpushed\n');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'unpushed');
    await writeFile(join(path, 'draft.txt'), 'uncommitted\n');
    const before = await lstat(path);
    const { snapshot } = await retireGitWorkspace(path, {
      archiveRoot: f.archives,
      operationId: 'kept',
      keepDirectory: true,
    });
    const after = await lstat(path);
    expect([after.ino, after.dev, after.mode]).toEqual([before.ino, before.dev, before.mode]);
    expect(await readdir(path)).toEqual([]);
    const restored = join(root!, 'restored');
    await restoreGitWorkspaceSnapshot(snapshot.directory, restored, { source: f.upstream });
    expect(await readFile(join(restored, 'work.txt'), 'utf8')).toBe('unpushed\n');
    expect(await readFile(join(restored, 'draft.txt'), 'utf8')).toBe('uncommitted\n');
  });

  it('refuses a repository that still owns a worktree elsewhere, and a linked root it cannot empty', async () => {
    const f = await fixture();
    const path = await f.clone('owner');
    const linked = join(root!, 'linked');
    git(path, 'worktree', 'add', '-q', '-b', 'side', linked);
    expect((await inspectGitWorkspace(path)).refusal?.code).toBe('linked_worktrees_elsewhere');
    expect(
      (await inspectGitWorkspace(path, { allowWorktrees: new Set([linked]) })).refusal,
    ).toBeUndefined();
    const retire = (directory: string, operationId: string) =>
      retireGitWorkspace(directory, {
        archiveRoot: f.archives,
        operationId,
        keepDirectory: true,
      });
    await expect(retire(path, 'owner')).rejects.toMatchObject({
      code: 'linked_worktrees_elsewhere',
    });
    await expect(retire(linked, 'linked')).rejects.toMatchObject({
      code: 'linked_directory_not_keepable',
    });
    // Refused before anything is written or deleted.
    expect(await readdir(f.archives)).toEqual([]);
    expect(await exists(join(linked, 'README.md'))).toBe(true);
    // A registration whose directory is gone protects nothing.
    await rm(linked, { recursive: true });
    expect((await inspectGitWorkspace(path)).refusal).toBeUndefined();
  });
});
