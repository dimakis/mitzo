import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import {
  attachRepositoryCheckout,
  gitMirrorPath,
  GitMirrorError,
  readMirrorDiff,
  resolveMirrorComparison,
  seedGitDirectoryFromMirror,
  type GitMirrorCommand,
} from '../git-mirror-store.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: baseEnv }).trim();

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'git-mirror-')));
  roots.push(root);
  // A local stand-in for github.com: https://github.com/example/repo.git → remote/example/repo.git
  const work = join(root, 'work');
  execFileSync('git', ['init', '-q', '-b', 'main', work], { env: baseEnv });
  git(work, 'config', 'user.name', 'Test');
  git(work, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(work, 'file.txt'), 'original\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'branch', 'feature');
  const remote = join(root, 'remote', 'example', 'repo.git');
  await mkdir(join(root, 'remote', 'example'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', work, remote], { env: baseEnv });
  const env = {
    ...baseEnv,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${join(root, 'remote')}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  };
  const run = vi.fn<GitMirrorCommand>(async (command, args, signal) => {
    const { stdout, stderr } = await promisify(execFile)(command, [...args], { env, signal });
    return { stdout: String(stdout), stderr: String(stderr) };
  });
  const mirrors = join(root, 'mirrors');
  const workspaces = join(root, 'workspaces');
  await mkdir(workspaces);
  const push = async (content: string) => {
    await writeFile(join(work, 'file.txt'), content);
    git(work, 'commit', '-qam', content.trim());
    git(work, 'push', '-q', remote, 'main');
    return git(work, 'rev-parse', 'HEAD');
  };
  const signal = new AbortController().signal;
  const attach = (name: string, ref: string, branch?: string) =>
    attachRepositoryCheckout({
      repository: 'example/repo',
      ref,
      ...(branch ? { branch } : {}),
      directory: join(workspaces, name),
      run,
      signal,
      root: mirrors,
    });
  const fetches = () =>
    run.mock.calls.filter(
      ([, args]) => args.includes('fetch') && args.includes('https://github.com/example/repo.git'),
    ).length;
  const compare = (baseBranch: string, headOid: string) =>
    resolveMirrorComparison({
      repository: 'example/repo',
      baseBranch,
      headOid,
      run,
      signal,
      root: mirrors,
    });
  return { root, work, remote, run, mirrors, workspaces, push, signal, attach, fetches, compare };
}

it('attaches self-contained checkouts that share one host mirror instead of cloning', async () => {
  const f = await fixture();
  const first = await f.attach('first', 'main');
  const mirror = gitMirrorPath('example/repo', f.mirrors);
  expect(first).toMatchObject({
    repository: 'example/repo',
    branch: 'main',
    upstream: 'origin/main',
    oid: git(f.work, 'rev-parse', 'HEAD'),
  });
  expect(first.sharedPacks).toBeGreaterThan(0);
  expect(await readFile(join(first.directory, 'file.txt'), 'utf8')).toBe('original\n');
  expect(git(first.directory, 'status', '--porcelain')).toBe('');
  expect(git(first.directory, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main');
  expect(git(first.directory, 'remote', 'get-url', 'origin')).toBe(
    'https://github.com/example/repo.git',
  );
  // No full clone: no network clone ran, and the checkout borrows nothing at runtime.
  expect(f.run.mock.calls.some(([, args]) => args.includes('clone'))).toBe(false);
  for (const name of ['objects/info/alternates', 'commondir', 'shallow'])
    expect(existsSync(join(first.directory, '.git', name))).toBe(false);

  const second = await f.attach('second', 'main');
  // Pack files are private copies (copy-on-write on APFS), never hard links.
  const packs = (await readdir(join(second.directory, '.git/objects/pack'))).filter((n) =>
    n.endsWith('.pack'),
  );
  expect(packs.length).toBe(first.sharedPacks);
  for (const pack of packs) {
    const shared = await stat(join(mirror, 'objects/pack', pack));
    const copy = await stat(join(second.directory, '.git/objects/pack', pack));
    expect(copy.size).toBe(shared.size);
    expect(copy.ino).not.toBe(shared.ino);
    expect(copy.nlink).toBe(1);
  }
  // The second attach reuses the mirror: one incremental fetch, no new mirror.
  expect(f.fetches()).toBe(2);
});

it('keeps workspaces and the mirror isolated from each other', async () => {
  const f = await fixture();
  const a = await f.attach('a', 'main');
  const b = await f.attach('b', 'main');
  await writeFile(join(a.directory, 'file.txt'), 'changed in a\n');
  git(
    a.directory,
    '-c',
    'user.name=A',
    '-c',
    'user.email=a@example.invalid',
    'commit',
    '-qam',
    'a',
  );
  const commit = git(a.directory, 'rev-parse', 'HEAD');
  expect(await readFile(join(b.directory, 'file.txt'), 'utf8')).toBe('original\n');
  expect(() => git(b.directory, 'cat-file', '-e', commit)).toThrow();
  const mirror = gitMirrorPath('example/repo', f.mirrors);
  expect(() =>
    execFileSync('git', ['--git-dir', mirror, 'cat-file', '-e', commit], { env: baseEnv }),
  ).toThrow();
  // Removing the mirror never breaks an existing checkout.
  await rm(mirror, { recursive: true, force: true });
  expect(git(b.directory, 'log', '--format=%s', '-1')).toBe('base');
  expect(git(a.directory, 'fsck', '--connectivity-only', '--no-progress')).toBe('');
});

it('attaches a commit detached or on a new branch, and sees new upstream commits', async () => {
  const f = await fixture();
  const base = git(f.work, 'rev-parse', 'HEAD');
  const latest = await f.push('second\n');
  const detached = await f.attach('detached', base);
  expect(detached).toMatchObject({ oid: base, branch: null, upstream: null });
  expect(git(detached.directory, 'rev-parse', 'HEAD')).toBe(base);
  expect(() => git(detached.directory, 'symbolic-ref', '-q', 'HEAD')).toThrow();
  const feature = await f.attach('feature', 'main', 'mitzo/task-1');
  expect(feature).toMatchObject({ oid: latest, branch: 'mitzo/task-1', upstream: null });
  expect(git(feature.directory, 'symbolic-ref', 'HEAD')).toBe('refs/heads/mitzo/task-1');
  expect(await readFile(join(feature.directory, 'file.txt'), 'utf8')).toBe('second\n');
  expect(git(feature.directory, 'rev-parse', 'origin/feature')).toBe(base);
});

it('refuses unknown refs and existing destinations without leaving or touching files', async () => {
  const f = await fixture();
  await expect(f.attach('missing', 'no-such-branch')).rejects.toMatchObject({
    code: 'ref_not_found',
  });
  expect(existsSync(join(f.workspaces, 'missing'))).toBe(false);
  await expect(f.attach('bad', 'main', '../escape')).rejects.toMatchObject({
    code: 'ref_invalid',
  });
  await mkdir(join(f.workspaces, 'taken'));
  await writeFile(join(f.workspaces, 'taken', 'keep.txt'), 'mine');
  await expect(f.attach('taken', 'main')).rejects.toBeInstanceOf(GitMirrorError);
  expect(await readFile(join(f.workspaces, 'taken', 'keep.txt'), 'utf8')).toBe('mine');
  await expect(
    attachRepositoryCheckout({
      repository: '../escape',
      ref: 'main',
      directory: join(f.workspaces, 'x'),
      run: f.run,
      signal: f.signal,
      root: f.mirrors,
    }),
  ).rejects.toMatchObject({ code: 'repository_invalid' });
});

it('seeds a bare Git directory for server-prepared workspaces', async () => {
  const f = await fixture();
  const gitdir = join(f.workspaces, 'seeded.git');
  const seeded = await seedGitDirectoryFromMirror({
    repository: 'example/repo',
    ref: 'feature',
    gitdir,
    run: f.run,
    signal: f.signal,
    root: f.mirrors,
  });
  expect(seeded.oid).toBe(git(f.work, 'rev-parse', 'feature'));
  expect(
    execFileSync('git', ['--git-dir', gitdir, 'rev-parse', 'refs/remotes/origin/feature'], {
      env: baseEnv,
    })
      .toString()
      .trim(),
  ).toBe(seeded.oid);
  await expect(
    seedGitDirectoryFromMirror({
      repository: 'example/repo',
      ref: 'main',
      gitdir,
      run: f.run,
      signal: f.signal,
      root: f.mirrors,
    }),
  ).rejects.toMatchObject({ code: 'destination_exists' });
});

it('keeps a single-branch seed bounded to that branch instead of the whole mirror', async () => {
  const f = await fixture();
  // Another branch carries a large object the selected branch never reaches.
  git(f.work, 'checkout', '-q', '-b', 'large');
  await writeFile(join(f.work, 'large.bin'), Buffer.alloc(4 * 1024 * 1024, 7));
  git(f.work, 'add', 'large.bin');
  git(f.work, 'commit', '-qm', 'large');
  git(f.work, 'push', '-q', f.remote, 'large');
  const large = git(f.work, 'rev-parse', 'HEAD:large.bin');
  await f.attach('warm', 'main'); // The mirror now holds every branch.
  const gitdir = join(f.workspaces, 'single.git');
  const seeded = await seedGitDirectoryFromMirror({
    repository: 'example/repo',
    ref: 'main',
    selectedRefOnly: true,
    gitdir,
    run: f.run,
    signal: f.signal,
    root: f.mirrors,
  });
  expect(seeded.packs).toBe(0);
  const refs = execFileSync('git', ['--git-dir', gitdir, 'for-each-ref', '--format=%(refname)'], {
    env: baseEnv,
  })
    .toString()
    .trim();
  expect(refs).toBe('refs/remotes/origin/main');
  expect(() =>
    execFileSync('git', ['--git-dir', gitdir, 'cat-file', '-e', large], { env: baseEnv }),
  ).toThrow();
});

it('queues concurrent preparations behind a slow fetch and lets authorized ones reuse it', async () => {
  const f = await fixture();
  const original = f.run.getMockImplementation()!;
  let slowed = false;
  f.run.mockImplementation(async (command, args, signal) => {
    // The first network fetch holds the lock well beyond a queued waiter's start.
    if (!slowed && args.includes('fetch') && args.includes('https://github.com/example/repo.git')) {
      slowed = true;
      await new Promise((done) => setTimeout(done, 1500));
    }
    return original(command, args, signal);
  });
  const seed = (name: string, extra: Record<string, unknown> = {}) =>
    seedGitDirectoryFromMirror({
      repository: 'example/repo',
      ref: 'main',
      selectedRefOnly: true,
      reuseRecentFetch: true,
      gitdir: join(f.workspaces, name),
      run: f.run,
      signal: f.signal,
      root: f.mirrors,
      ...extra,
    });
  const [first, second] = await Promise.all([seed('first.git'), seed('second.git')]);
  expect(first.oid).toBe(second.oid);
  // The queued preparation reused the fetch that finished while it waited.
  expect(f.fetches()).toBe(1);

  // A caller that observed a newer commit never accepts a stale reuse.
  const newer = await f.push('newer\n');
  const third = await seed('third.git', { expectedOid: newer });
  expect(third.oid).toBe(newer);
  expect(f.fetches()).toBe(2);

  // The credential-free attach never reuses another caller's fetch.
  await f.attach('attached', 'main');
  expect(f.fetches()).toBe(3);
}, 30_000);

it('stops waiting for a busy mirror when the caller cancels', async () => {
  const f = await fixture();
  const mirror = gitMirrorPath('example/repo', f.mirrors);
  await mkdir(`${mirror}.lock`, { recursive: true });
  await writeFile(
    join(`${mirror}.lock`, 'owner.json'),
    JSON.stringify({ pid: process.pid, token: 'live-owner', createdAt: Date.now() }),
  );
  const controller = new AbortController();
  const waiting = seedGitDirectoryFromMirror({
    repository: 'example/repo',
    ref: 'main',
    gitdir: join(f.workspaces, 'cancelled.git'),
    run: f.run,
    signal: controller.signal,
    root: f.mirrors,
  });
  setTimeout(() => controller.abort(new Error('caller cancelled')), 400);
  await expect(waiting).rejects.toThrow('caller cancelled');
  // The live owner's lock is untouched.
  expect(JSON.parse(await readFile(join(`${mirror}.lock`, 'owner.json'), 'utf8')).token).toBe(
    'live-owner',
  );
});

it('reclaims a mirror lock left by an exited process', async () => {
  const f = await fixture();
  const mirror = gitMirrorPath('example/repo', f.mirrors);
  await mkdir(`${mirror}.lock`, { recursive: true });
  // PIDs are bounded well below this value on macOS and Linux.
  await writeFile(
    join(`${mirror}.lock`, 'owner.json'),
    JSON.stringify({ pid: 2 ** 22 + 7, createdAt: Date.now() }),
  );
  await expect(f.attach('after-crash', 'main')).resolves.toMatchObject({ branch: 'main' });
  expect(existsSync(`${mirror}.lock`)).toBe(false);
});

it('resolves a head-pinned comparison and pins the reviewed commits in the mirror', async () => {
  const f = await fixture();
  const baseTip = git(f.work, 'rev-parse', 'main');
  // A feature branch diverged from main: one new commit, pushed to the remote.
  git(f.work, 'checkout', '-q', 'feature');
  await writeFile(join(f.work, 'file.txt'), 'feature change\n');
  git(f.work, 'commit', '-qam', 'feature');
  git(f.work, 'push', '-q', f.remote, 'feature');
  const head = git(f.work, 'rev-parse', 'HEAD');

  const comparison = await f.compare('main', head);
  expect(comparison).toEqual({ baseTipOid: baseTip, mergeBaseOid: baseTip });
  const mirror = gitMirrorPath('example/repo', f.mirrors);
  // Both pinned refs resolve to the exact commits a later repack must keep.
  for (const oid of [head, baseTip])
    expect(
      execFileSync('git', ['--git-dir', mirror, 'rev-parse', `refs/mitzo/pinned/${oid}`], {
        env: baseEnv,
      })
        .toString()
        .trim(),
    ).toBe(oid);

  // A head pushed after the base branch moved reports both the tip and the
  // merge base, not the naive base-branch tip as the diff base.
  git(f.work, 'checkout', '-q', 'main');
  await f.push('main moved\n');
  const moved = await f.compare('main', head);
  expect(moved.baseTipOid).not.toBe(baseTip);
  expect(moved.mergeBaseOid).toBe(baseTip);
});

it('refuses a comparison for an unknown branch or an unavailable commit', async () => {
  const f = await fixture();
  const head = await f.push('on main\n');
  await expect(f.compare('no-such-branch', head)).rejects.toMatchObject({
    code: 'ref_not_found',
    message: expect.stringContaining('no-such-branch'),
  });
  // A commit the remote never served cannot anchor a review.
  await writeFile(join(f.work, 'file.txt'), 'never pushed\n');
  git(f.work, 'commit', '-qam', 'unpushed');
  const unpushed = git(f.work, 'rev-parse', 'HEAD');
  await expect(f.compare('main', unpushed)).rejects.toMatchObject({
    code: 'ref_not_found',
    message: 'Commit is not available from GitHub',
  });
  // A commit the remote still serves by ID after its branch is gone, like any
  // fork-network commit, cannot anchor a review either: no branch of the
  // repository reaches it.
  git(f.work, 'checkout', '-q', 'feature');
  await writeFile(join(f.work, 'file.txt'), 'dangling change\n');
  git(f.work, 'commit', '-qam', 'dangling');
  git(f.work, 'push', '-q', f.remote, 'feature');
  const dangling = git(f.work, 'rev-parse', 'HEAD');
  git(f.work, 'checkout', '-q', 'main');
  execFileSync('git', ['-C', f.remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true'], {
    env: baseEnv,
  });
  execFileSync('git', ['-C', f.remote, 'branch', '-D', 'feature'], { env: baseEnv });
  await expect(f.compare('main', dangling)).rejects.toMatchObject({
    code: 'ref_not_found',
    message: 'Commit is not reachable from any branch of the repository',
  });
});

it('reads a bounded diff between the merge base and the head', async () => {
  const f = await fixture();
  const baseTip = git(f.work, 'rev-parse', 'main');
  git(f.work, 'checkout', '-q', 'feature');
  await writeFile(join(f.work, 'file.txt'), 'the feature change\n');
  git(f.work, 'commit', '-qam', 'feature');
  git(f.work, 'push', '-q', f.remote, 'feature');
  const head = git(f.work, 'rev-parse', 'HEAD');
  await f.compare('main', head);

  const full = await readMirrorDiff({
    repository: 'example/repo',
    baseOid: baseTip,
    headOid: head,
    capBytes: 64 * 1024,
    run: f.run,
    signal: f.signal,
    root: f.mirrors,
  });
  expect(full.truncated).toBe(false);
  expect(full.text).toContain('the feature change');
  expect(full.totalBytesAtLeast).toBeGreaterThanOrEqual(Buffer.byteLength(full.text, 'utf8'));

  const capped = await readMirrorDiff({
    repository: 'example/repo',
    baseOid: baseTip,
    headOid: head,
    capBytes: 16,
    run: f.run,
    signal: f.signal,
    root: f.mirrors,
  });
  expect(capped.truncated).toBe(true);
  expect(Buffer.byteLength(capped.text, 'utf8')).toBeLessThanOrEqual(16);
  expect(capped.totalBytesAtLeast).toBeGreaterThanOrEqual(Buffer.byteLength(full.text, 'utf8'));

  // A mirror that never fetched the commits refuses instead of refetching.
  await expect(
    readMirrorDiff({
      repository: 'example/repo',
      baseOid: baseTip,
      headOid: head,
      capBytes: 1024,
      run: f.run,
      signal: f.signal,
      root: join(f.root, 'other-mirrors'),
    }),
  ).rejects.toMatchObject({ code: 'ref_not_found' });
});

it('never decodes partial UTF-8 at the diff cap boundary', async () => {
  const f = await fixture();
  const baseTip = git(f.work, 'rev-parse', 'main');
  git(f.work, 'checkout', '-q', 'feature');
  const content = '界'.repeat(300);
  await writeFile(join(f.work, 'file.txt'), content);
  git(f.work, 'commit', '-qam', 'utf8 feature');
  git(f.work, 'push', '-q', f.remote, 'feature');
  const head = git(f.work, 'rev-parse', 'HEAD');
  await f.compare('main', head);
  const read = (capBytes: number) =>
    readMirrorDiff({
      repository: 'example/repo',
      baseOid: baseTip,
      headOid: head,
      capBytes,
      run: f.run,
      signal: f.signal,
      root: f.mirrors,
    });
  const full = await read(64 * 1024);
  expect(full.truncated).toBe(false);
  // A cap one byte into the first multi-byte character drops the whole
  // partial sequence instead of decoding a dangling lead byte to U+FFFD.
  const contentStart = Buffer.byteLength(full.text.slice(0, full.text.indexOf(content)), 'utf8');
  const cut = await read(contentStart + 1);
  expect(cut.truncated).toBe(true);
  expect(cut.text).not.toContain('�');
  expect(Buffer.byteLength(cut.text, 'utf8')).toBe(contentStart);
  // A cap landing on a whole character keeps it exactly.
  const aligned = await read(contentStart + 3);
  expect(aligned.truncated).toBe(true);
  expect(aligned.text).not.toContain('�');
  expect(Buffer.byteLength(aligned.text, 'utf8')).toBe(contentStart + 3);
  expect(aligned.text.endsWith('界')).toBe(true);
});

it('seeds a single-branch checkout at a commit with only the also-ref beside it', async () => {
  const f = await fixture();
  const baseTip = git(f.work, 'rev-parse', 'main');
  git(f.work, 'checkout', '-q', 'feature');
  await writeFile(join(f.work, 'file.txt'), 'feature head\n');
  git(f.work, 'commit', '-qam', 'feature');
  git(f.work, 'push', '-q', f.remote, 'feature');
  const head = git(f.work, 'rev-parse', 'HEAD');
  await f.compare('main', head); // Fetches and pins both commits.

  // An unrelated branch carries an object the seed must not carry over.
  git(f.work, 'checkout', '-q', 'main');
  git(f.work, 'checkout', '-q', '-b', 'large');
  await writeFile(join(f.work, 'large.bin'), Buffer.alloc(1024 * 1024, 7));
  git(f.work, 'add', 'large.bin');
  git(f.work, 'commit', '-qm', 'large');
  git(f.work, 'push', '-q', f.remote, 'large');
  const large = git(f.work, 'rev-parse', 'HEAD:large.bin');
  git(f.work, 'checkout', '-q', 'main');

  const gitdir = join(f.workspaces, 'head.git');
  const seeded = await seedGitDirectoryFromMirror({
    repository: 'example/repo',
    ref: head,
    alsoRef: 'main',
    selectedRefOnly: true,
    gitdir,
    run: f.run,
    signal: f.signal,
    root: f.mirrors,
  });
  expect(seeded.oid).toBe(head);
  expect(seeded.packs).toBe(0);
  expect(
    execFileSync('git', ['--git-dir', gitdir, 'for-each-ref', '--format=%(refname)'], {
      env: baseEnv,
    })
      .toString()
      .trim(),
  ).toBe('refs/remotes/origin/main');
  const rev = (ref: string) =>
    execFileSync('git', ['--git-dir', gitdir, 'rev-parse', ref], { env: baseEnv })
      .toString()
      .trim();
  expect(rev('refs/remotes/origin/main')).toBe(baseTip);
  expect(() =>
    execFileSync('git', ['--git-dir', gitdir, 'cat-file', '-e', large], { env: baseEnv }),
  ).toThrow();
  // The head's tree is fully present: a work-tree checkout would materialize it.
  expect(() =>
    execFileSync('git', ['--git-dir', gitdir, 'ls-tree', head], { env: baseEnv }),
  ).not.toThrow();
});

it('lets an authorized commit-ref seed reuse a recent fetch instead of refetching', async () => {
  const f = await fixture();
  const head = await f.push('reusable\n');
  const seed = (name: string) =>
    seedGitDirectoryFromMirror({
      repository: 'example/repo',
      ref: head,
      selectedRefOnly: true,
      reuseRecentFetch: true,
      gitdir: join(f.workspaces, name),
      run: f.run,
      signal: f.signal,
      root: f.mirrors,
    });
  const [first, second] = await Promise.all([seed('first.git'), seed('second.git')]);
  expect(first.oid).toBe(head);
  expect(second.oid).toBe(head);
  expect(f.fetches()).toBe(1);
});
