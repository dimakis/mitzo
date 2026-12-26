import { execFileSync } from 'node:child_process';
import {
  chmod,
  link,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  planWorkspaceRetention,
  resolveRetentionPolicy,
  runRetentionSweep,
  startDiskRetention,
  type RetentionTarget,
} from '../disk-retention.js';

/** Each test spawns tens of git subprocesses; their time scales with host load. */
vi.setConfig({ testTimeout: 20_000 });

const DAY = 86_400_000;
const policy = resolveRetentionPolicy({ MITZO_DISK_RETENTION: 'apply' });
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
const exists = async (path: string) => !!(await lstat(path).catch(() => undefined));

async function age(path: string, days: number) {
  const when = new Date(Date.now() - days * DAY);
  const visit = async (entry: string) => {
    const info = await lstat(entry);
    if (info.isDirectory() && !info.isSymbolicLink())
      for (const child of await readdir(entry)) await visit(join(entry, child));
    await lutimes(entry, when, when);
  };
  await visit(path);
}

describe('retention plan', () => {
  const target = (overrides: Partial<RetentionTarget> = {}): RetentionTarget => ({
    directory: '/w',
    bucket: 'worktrees',
    owner: 'stopped',
    ownerReason: 'session-ended',
    closed: false,
    retirement: 'direct',
    ...overrides,
  });

  it('never touches live or uncertain owners', () => {
    expect(planWorkspaceRetention(target({ owner: 'live' }), { idleDays: 90 }, policy)).toEqual({
      action: 'keep',
      reason: 'owner-live',
    });
    expect(
      planWorkspaceRetention(target({ owner: 'uncertain' }), { idleDays: 90 }, policy),
    ).toEqual({ action: 'keep', reason: 'owner-uncertain' });
  });

  it('drops caches when idle, then retires once files and chat are both idle', () => {
    expect(planWorkspaceRetention(target(), { idleDays: 0.25 }, policy)).toMatchObject({
      action: 'keep',
      reason: 'recently-active',
    });
    expect(planWorkspaceRetention(target(), { idleDays: 4 }, policy)).toMatchObject({
      action: 'drop-caches',
      reason: 'idle',
    });
    // Unmerged work is kept in the snapshot, so it does not hold the workspace.
    expect(planWorkspaceRetention(target(), { idleDays: 20, merged: false }, policy)).toMatchObject(
      { action: 'retire', reason: 'unmerged-and-idle' },
    );
    expect(
      planWorkspaceRetention(target(), { idleDays: 20, usedDays: 2, merged: true }, policy),
    ).toMatchObject({ action: 'drop-caches', reason: 'chat-used-recently' });
    expect(
      planWorkspaceRetention(target(), { idleDays: 20, usedDays: 20, merged: false }, policy),
    ).toMatchObject({ action: 'retire' });
    expect(
      planWorkspaceRetention(
        target({ retirement: 'contents' }),
        { idleDays: 20, checkouts: 0 },
        policy,
      ),
    ).toMatchObject({ action: 'drop-caches', reason: 'no-checkout-to-retire' });
    expect(planWorkspaceRetention(target(), { idleDays: 20, merged: true }, policy)).toMatchObject({
      action: 'retire',
      reason: 'merged-and-idle',
    });
    expect(
      planWorkspaceRetention(target({ closed: true }), { idleDays: 20, merged: false }, policy),
    ).toMatchObject({ action: 'retire', reason: 'closed-and-idle' });
    expect(
      planWorkspaceRetention(
        target({ retirement: 'none' }),
        { idleDays: 20, merged: true },
        policy,
      ),
    ).toMatchObject({ action: 'drop-caches', reason: 'retirement-unsupported' });
    expect(
      planWorkspaceRetention(
        target(),
        { idleDays: 20, merged: true, refusal: 'git_config_not_allowlisted' },
        policy,
      ),
    ).toMatchObject({ action: 'drop-caches', reason: 'retire-refused:git_config_not_allowlisted' });
  });

  it('drops only build output between the build-output and cache idle times', () => {
    expect(planWorkspaceRetention(target(), { idleDays: 0.25 }, policy)).toMatchObject({
      action: 'keep',
      reason: 'recently-active',
    });
    expect(planWorkspaceRetention(target(), { idleDays: 1 }, policy)).toMatchObject({
      action: 'drop-caches',
      reason: 'idle-build-output',
    });
    expect(
      planWorkspaceRetention(target(), { idleDays: 1, hasBuildOutput: false }, policy),
    ).toMatchObject({ action: 'keep', reason: 'no-build-output' });
    expect(
      planWorkspaceRetention(target({ owner: 'live' }), { idleDays: 1 }, policy),
    ).toMatchObject({ action: 'keep', reason: 'owner-live' });
    expect(resolveRetentionPolicy({})).toMatchObject({ buildOutputIdleHours: 12 });
    expect(resolveRetentionPolicy({ MITZO_RETENTION_BUILD_OUTPUT_IDLE_HOURS: '48' })).toMatchObject(
      { buildOutputIdleHours: 48 },
    );
  });

  it('reports by default, makes apply an explicit opt-in and reads overrides', () => {
    expect(resolveRetentionPolicy({})).toMatchObject({
      mode: 'report',
      cacheIdleDays: 3,
      retireIdleDays: 14,
    });
    expect(policy.mode).toBe('apply');
    expect(
      resolveRetentionPolicy({
        MITZO_DISK_RETENTION: 'report',
        MITZO_RETENTION_CACHE_IDLE_DAYS: '7',
      }),
    ).toMatchObject({ mode: 'report', cacheIdleDays: 7 });
    expect(resolveRetentionPolicy({ MITZO_DISK_RETENTION: 'bogus' }).mode).toBe('report');
  });
});

describe('retention sweep', () => {
  async function fixture() {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-retention-')));
    const upstream = join(root, 'upstream.git');
    const seed = join(root, 'seed');
    await mkdir(seed);
    git(seed, 'init', '-q', '-b', 'main');
    await writeFile(join(seed, '.gitignore'), 'node_modules/\n');
    await writeFile(join(seed, 'README.md'), 'base\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-qm', 'base');
    execFileSync('git', ['clone', '-q', '--bare', seed, upstream], { env });
    const worktrees = join(root, 'worktrees');
    await mkdir(worktrees);
    const workspace = async (name: string, days: number) => {
      const path = join(worktrees, name);
      execFileSync('git', ['clone', '-q', upstream, path], { env });
      git(path, 'remote', 'set-url', 'origin', 'https://example.invalid/team/repo.git');
      await mkdir(join(path, 'node_modules', 'dep'), { recursive: true });
      await writeFile(join(path, 'node_modules', 'dep', 'index.js'), 'x'.repeat(2048));
      await age(path, days);
      return path;
    };
    const snapshots = join(root, 'snapshots');
    await mkdir(snapshots, { mode: 0o700 });
    return { workspace, snapshots };
  }

  it('applies decisions, reports reasons, and leaves live and uncertain owners untouched', async () => {
    const f = await fixture();
    const live = await f.workspace('live', 40);
    const uncertain = await f.workspace('uncertain', 40);
    const idle = await f.workspace('idle', 5);
    const merged = await f.workspace('merged', 20);
    const recent = await f.workspace('recent', 0);
    const targets: RetentionTarget[] = [
      {
        directory: live,
        bucket: 'worktrees',
        owner: 'live',
        ownerReason: 'running',
        closed: false,
        retirement: 'direct',
      },
      {
        directory: uncertain,
        bucket: 'worktrees',
        owner: 'uncertain',
        ownerReason: 'uncertain-command',
        closed: true,
        retirement: 'direct',
      },
      {
        directory: idle,
        bucket: 'worktrees',
        owner: 'stopped',
        ownerReason: 'ended',
        closed: false,
        retirement: 'direct',
      },
      {
        directory: merged,
        bucket: 'worktrees',
        owner: 'unowned',
        ownerReason: 'no-claim',
        closed: true,
        retirement: 'direct',
      },
      {
        directory: recent,
        bucket: 'worktrees',
        owner: 'stopped',
        ownerReason: 'ended',
        closed: false,
        retirement: 'direct',
      },
    ];
    const recheck = vi.fn(async () => {});
    const report = await runRetentionSweep({
      targets,
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: recheck,
    });
    const byDir = Object.fromEntries(report.decisions.map((d) => [d.directory, d]));
    expect(byDir[live]).toMatchObject({
      action: 'keep',
      reason: 'owner-live',
      ownerReason: 'running',
    });
    expect(byDir[uncertain]).toMatchObject({
      action: 'keep',
      reason: 'owner-uncertain',
      ownerReason: 'uncertain-command',
    });
    expect(byDir[recent]).not.toHaveProperty('ownerReason');
    // Keep counts per reason (owner keeps name the owner reason) make a sweep that
    // keeps everything visible in /api/disk.
    expect(report.kept).toEqual({
      'owner-live:running': 1,
      'owner-uncertain:uncertain-command': 1,
      'recently-active': 1,
    });
    expect(byDir[idle]).toMatchObject({ action: 'drop-caches', outcome: 'applied' });
    expect(byDir[merged]).toMatchObject({
      action: 'retire',
      reason: 'closed-and-idle',
      outcome: 'applied',
    });
    expect(byDir[recent]).toMatchObject({ action: 'keep', reason: 'recently-active' });
    expect(await exists(join(live, 'node_modules'))).toBe(true);
    expect(await exists(join(uncertain, 'node_modules'))).toBe(true);
    expect(await exists(join(idle, 'node_modules'))).toBe(false);
    expect(await exists(join(idle, 'README.md'))).toBe(true);
    expect(await exists(merged)).toBe(false);
    expect(await exists(join(recent, 'node_modules'))).toBe(true);
    expect(recheck).toHaveBeenCalledWith(expect.objectContaining({ directory: idle }));
    expect(byDir[idle].freedBytes).toBeGreaterThan(0);
  });

  it('retires an owned workspace through its owner, inspecting its nested checkout', async () => {
    const f = await fixture();
    const checkout = await f.workspace('owned-checkout', 20);
    const parent = join(root!, 'worktrees');
    await age(parent, 20);
    const retire = vi.fn(async () => {});
    const report = await runRetentionSweep({
      targets: [
        {
          directory: parent,
          inspectDirectory: checkout,
          bucket: 'repository-tasks',
          owner: 'stopped',
          ownerReason: 'session-stopped',
          closed: false,
          retirement: 'owned',
          retire,
        },
      ],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
    });
    expect(report.decisions[0]).toMatchObject({
      action: 'retire',
      reason: 'merged-and-idle',
      outcome: 'applied',
    });
    expect(retire).toHaveBeenCalledOnce();
  });

  it('retires the checkouts of an idle ordinary chat and keeps its directory', async () => {
    const f = await fixture();
    const chat = join(root!, 'worktrees', 'ordinary-chat');
    await mkdir(chat, { mode: 0o700 });
    const repository = await f.workspace('ordinary-chat/repository', 0);
    git(repository, 'switch', '-qc', 'feature');
    await writeFile(join(repository, 'work.txt'), 'unpushed\n');
    git(repository, 'add', '.');
    git(repository, 'commit', '-qm', 'unpushed');
    // Linked to the repository beside it: both go, the worktree first.
    const linked = join(chat, 'a-linked');
    git(repository, 'worktree', 'add', '-q', '-b', 'side', linked);
    // Refused for its config; it must not hold back the others.
    const refused = await f.workspace('ordinary-chat/refused', 0);
    git(refused, 'config', 'filter.x.clean', 'cat');
    await writeFile(join(chat, 'notes.md'), 'kept\n');
    await age(chat, 20);
    const target: RetentionTarget = {
      directory: chat,
      bucket: 'ordinary-tasks',
      owner: 'stopped',
      ownerReason: 'session-stopped',
      closed: false,
      retirement: 'contents',
      assertStopped: vi.fn(() => {
        throw Object.assign(new Error('queued'), { code: 'commands_pending' });
      }),
    };
    const before = await lstat(chat);
    const sweep = () =>
      runRetentionSweep({
        targets: [target],
        policy,
        snapshotRoot: f.snapshots,
        assertStillEligible: async () => {},
      });
    expect((await sweep()).decisions[0]).toMatchObject({
      outcome: 'failed',
      error: { code: 'commands_pending' },
    });
    expect(await exists(repository)).toBe(true);
    expect(await readdir(f.snapshots)).toEqual([]);

    target.assertStopped = vi.fn();
    const [decision] = (await sweep()).decisions;
    expect(decision).toMatchObject({
      action: 'retire',
      reason: 'unmerged-and-idle',
      outcome: 'applied',
      deletedPaths: [linked, repository],
    });
    expect(decision.snapshots).toHaveLength(2);
    expect(await exists(join(decision.snapshots![1], 'unpushed.bundle'))).toBe(true);
    expect((await lstat(chat)).ino).toBe(before.ino);
    expect((await readdir(chat)).sort()).toEqual(['RETIRED-CHECKOUTS.md', 'notes.md', 'refused']);
    // A partial retirement names what stayed and why.
    expect(decision.retained).toEqual([
      {
        path: refused,
        code: 'git_config_not_allowlisted',
        detail: expect.stringContaining('filter.x.clean'),
      },
    ]);
    // The chat learns which snapshot to ask for, not where the private store is.
    const note = await readFile(join(chat, 'RETIRED-CHECKOUTS.md'), 'utf8');
    expect(note).toContain(basename(decision.snapshots![1]));
    expect(note).not.toContain(f.snapshots);
  });

  it.each(['symlink', 'hard link', 'fifo'])(
    'never writes the retirement note through a planted %s',
    async (kind) => {
      const f = await fixture();
      const chat = join(root!, 'worktrees', 'ordinary-planted');
      await mkdir(chat, { mode: 0o700 });
      const repository = await f.workspace('ordinary-planted/repository', 0);
      const outside = join(root!, 'outside.txt');
      await writeFile(outside, 'private\n');
      const note = join(chat, 'RETIRED-CHECKOUTS.md');
      if (kind === 'symlink') await symlink(outside, note);
      else if (kind === 'hard link') await link(outside, note);
      else execFileSync('mkfifo', [note]);
      await age(chat, 20);
      const report = await runRetentionSweep({
        targets: [
          {
            directory: chat,
            bucket: 'ordinary-tasks',
            owner: 'stopped',
            ownerReason: 'session-stopped',
            closed: false,
            retirement: 'contents',
            assertStopped: () => {},
          },
        ],
        policy,
        snapshotRoot: f.snapshots,
        assertStillEligible: async () => {},
      });
      expect(await readFile(outside, 'utf8')).toBe('private\n');
      // The checkout was already retired: the failure still records it.
      expect(report.decisions[0]).toMatchObject({
        outcome: 'failed',
        error: { code: 'retirement_note_unsafe' },
        deletedPaths: [repository],
      });
      expect(report.decisions[0].snapshots).toHaveLength(1);
    },
  );

  it('drops only caches git ignores, never tracked lookalikes or unproven directories', async () => {
    const f = await fixture();
    const path = await f.workspace('lookalike', 5);
    await mkdir(join(path, 'coverage'));
    await writeFile(join(path, 'coverage', 'source.txt'), 'tracked content\n');
    git(path, 'add', 'coverage');
    git(path, 'commit', '-qm', 'tracked coverage directory');
    await mkdir(join(path, '.mitzo-devtools', 'cache'), { recursive: true });
    await writeFile(join(path, '.mitzo-devtools', 'cache', 'blob'), 'tool cache');
    // Workspace build caches are private store clones, re-provisioned on use.
    const buildCaches = ['cargo-home', 'npm-cache', 'rust-toolchains'];
    for (const name of buildCaches) {
      await mkdir(join(path, '.mitzo-devtools', name), { recursive: true });
      await writeFile(join(path, '.mitzo-devtools', name, 'blob'), 'build cache');
    }
    const plain = join(root!, 'worktrees', 'not-git');
    await mkdir(join(plain, 'node_modules'), { recursive: true });
    await writeFile(join(plain, 'node_modules', 'file.js'), 'unknown provenance');
    await age(path, 5);
    await age(plain, 5);
    const target = (directory: string): RetentionTarget => ({
      directory,
      bucket: 'worktrees',
      owner: 'stopped',
      ownerReason: 'ended',
      closed: false,
      retirement: 'direct',
    });
    await runRetentionSweep({
      targets: [target(path), target(plain)],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
    });
    expect(await exists(join(path, 'node_modules'))).toBe(false);
    expect(await exists(join(path, '.mitzo-devtools', 'cache'))).toBe(false);
    for (const name of buildCaches)
      expect(await exists(join(path, '.mitzo-devtools', name))).toBe(false);
    expect(await exists(join(path, 'coverage', 'source.txt'))).toBe(true);
    expect(await exists(join(plain, 'node_modules', 'file.js'))).toBe(true);
  });

  /** Cargo's target/: ignored, tagged per the Cache Directory Tagging Specification. */
  async function addBuildOutput(path: string) {
    await writeFile(join(path, '.git', 'info', 'exclude'), 'target/\n');
    await mkdir(join(path, 'target', 'debug', '.fingerprint'), { recursive: true });
    await writeFile(
      join(path, 'target', 'CACHEDIR.TAG'),
      'Signature: 8a477f597d28d172789f06886806bc55\n# created by cargo\n',
    );
    await writeFile(join(path, 'target', 'debug', 'app'), 'x'.repeat(4096), { mode: 0o755 });
    await mkdir(join(path, 'target', 'debug', 'deps'));
    await writeFile(join(path, 'target', 'debug', 'deps', 'app-0123456789abcdef'), 'x');
  }

  it('drops tagged build output after the shorter build-output idle time, keeping other caches', async () => {
    const f = await fixture();
    const path = await f.workspace('cargo', 0);
    await addBuildOutput(path);
    await age(path, 1);
    // A build moments ago is not editing activity: the source is a day old.
    await utimes(join(path, 'target', 'debug', 'app'), new Date(), new Date());
    const log = { info: vi.fn(), warn: vi.fn() };
    const report = await runRetentionSweep({
      targets: [
        {
          directory: path,
          bucket: 'repository-tasks',
          owner: 'stopped',
          ownerReason: 'ended',
          closed: false,
          retirement: 'direct',
        },
      ],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
      log,
    });
    expect(report.decisions[0]).toMatchObject({
      action: 'drop-caches',
      reason: 'idle-build-output',
      outcome: 'applied',
      deletedPaths: [join(path, 'target')],
      freedBytes: expect.any(Number),
    });
    expect(await exists(join(path, 'target'))).toBe(false);
    expect(await exists(join(path, 'node_modules'))).toBe(true);
    expect(await exists(join(path, 'README.md'))).toBe(true);
  });

  it('keeps a workspace without build output in the build-output window, without logging', async () => {
    const f = await fixture();
    const path = await f.workspace('node-only', 1);
    const log = { info: vi.fn(), warn: vi.fn() };
    const report = await runRetentionSweep({
      targets: [
        {
          directory: path,
          bucket: 'repository-tasks',
          owner: 'stopped',
          ownerReason: 'ended',
          closed: false,
          retirement: 'direct',
        },
      ],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
      log,
    });
    expect(report.decisions[0]).toMatchObject({ action: 'keep', reason: 'no-build-output' });
    expect(report.kept).toEqual({ 'no-build-output': 1 });
    expect(log.info).not.toHaveBeenCalledWith('disk retention decision', expect.anything());
    expect(await exists(join(path, 'node_modules'))).toBe(true);
  });

  it('drops build output with the other caches and retires a workspace that holds it', async () => {
    const f = await fixture();
    const idle = await f.workspace('cargo-idle', 0);
    const merged = await f.workspace('cargo-merged', 0);
    for (const path of [idle, merged]) await addBuildOutput(path);
    await age(idle, 5);
    await age(merged, 20);
    const target = (directory: string, closed: boolean): RetentionTarget => ({
      directory,
      bucket: 'worktrees',
      owner: 'stopped',
      ownerReason: 'ended',
      closed,
      retirement: 'direct',
    });
    const report = await runRetentionSweep({
      targets: [target(idle, false), target(merged, true)],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
    });
    const byDir = Object.fromEntries(report.decisions.map((d) => [d.directory, d]));
    expect(byDir[idle]).toMatchObject({
      action: 'drop-caches',
      reason: 'idle',
      outcome: 'applied',
    });
    expect(byDir[idle].deletedPaths).toEqual(
      expect.arrayContaining([join(idle, 'node_modules'), join(idle, 'target')]),
    );
    expect(byDir[merged]).toMatchObject({ action: 'retire', outcome: 'applied' });
    expect(await exists(merged)).toBe(false);
  });

  it('logs a structured failure and keeps the rest when build output cannot be deleted', async () => {
    const f = await fixture();
    const path = await f.workspace('cargo-locked', 0);
    await addBuildOutput(path);
    await age(path, 1);
    // The workspace itself is read-only; only a cache's own directories are unlocked.
    await chmod(path, 0o500);
    const log = { info: vi.fn(), warn: vi.fn() };
    try {
      const report = await runRetentionSweep({
        targets: [
          {
            directory: path,
            bucket: 'repository-tasks',
            owner: 'stopped',
            ownerReason: 'ended',
            closed: false,
            retirement: 'direct',
          },
        ],
        policy,
        snapshotRoot: f.snapshots,
        assertStillEligible: async () => {},
        log,
      });
      expect(report.failed).toBe(1);
      expect(log.warn).toHaveBeenCalledWith(
        'disk retention decision failed',
        expect.objectContaining({
          directory: path,
          reason: 'idle-build-output',
          outcome: 'failed',
          error: {
            code: 'EACCES',
            stage: 'drop-caches',
            message: expect.stringContaining('EACCES'),
          },
        }),
      );
      expect(await exists(join(path, 'README.md'))).toBe(true);
    } finally {
      await chmod(path, 0o700);
    }
  });

  const stopped = (directory: string, overrides: Partial<RetentionTarget> = {}) => ({
    directory,
    bucket: 'repository-tasks',
    owner: 'stopped' as const,
    ownerReason: 'ended',
    closed: false,
    retirement: 'direct' as const,
    ...overrides,
  });
  async function sweep(
    f: Awaited<ReturnType<typeof fixture>>,
    targets: RetentionTarget[],
    onCheck: (checks: number) => Promise<void> = async () => {},
  ) {
    let checks = 0;
    const log = { info: vi.fn(), warn: vi.fn() };
    const report = await runRetentionSweep({
      targets,
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: () => onCheck(++checks),
      log,
    });
    return { report, log };
  }

  /** Git ignores both layouts whole, so only looking inside finds the files. */
  async function addHandWritten(f: Awaited<ReturnType<typeof fixture>>, name: string) {
    const path = await f.workspace(name, 0);
    await addBuildOutput(path);
    const scratch = join(path, 'target', 'flows-lib');
    await mkdir(scratch);
    await writeFile(join(scratch, 'Cargo.toml'), 'by hand\n');
    return { path, file: join(scratch, 'Cargo.toml') };
  }

  it('keeps tagged build output that holds a hand-written file, naming it', async () => {
    const f = await fixture();
    const window = await addHandWritten(f, 'cargo-window');
    const idle = await addHandWritten(f, 'cargo-idle');
    // Whichever file is found first, an edit to any of them counts.
    const edited = await addHandWritten(f, 'cargo-edited');
    const nested = await addHandWritten(f, 'cargo-edited-nested');
    const deep = join(nested.path, 'target', 'flows-lib', 'a', 'b', 'c', 'd');
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'lib.rs'), 'by hand\n');
    await age(window.path, 1);
    await age(idle.path, 5);
    await age(edited.path, 5);
    await age(nested.path, 5);
    // A build moments ago is not editing activity; a change to the file is.
    for (const { path } of [window, idle])
      await utimes(join(path, 'target', 'debug', 'app'), new Date(), new Date());
    await utimes(edited.file, new Date(), new Date());
    await utimes(join(deep, 'lib.rs'), new Date(), new Date());
    const { report, log } = await sweep(f, [
      stopped(window.path),
      stopped(idle.path),
      stopped(edited.path),
      stopped(nested.path),
    ]);
    const kept = ({ path, file }: { path: string; file: string }) => [
      { path: join(path, 'target'), holds: file },
    ];
    expect(report.decisions).toMatchObject([
      {
        action: 'keep',
        reason: 'build-output-holds-other-files',
        keptBuildOutput: kept(window),
      },
      {
        action: 'drop-caches',
        reason: 'idle',
        outcome: 'applied',
        deletedPaths: [join(idle.path, 'node_modules')],
        keptBuildOutput: kept(idle),
      },
      { action: 'keep', reason: 'recently-active' },
      { action: 'keep', reason: 'recently-active' },
    ]);
    for (const item of [window, idle]) {
      expect(await readFile(item.file, 'utf8')).toBe('by hand\n');
      expect(await exists(join(item.path, 'target', 'debug', 'app'))).toBe(true);
      expect(log.info).toHaveBeenCalledWith(
        'disk retention kept build output',
        expect.objectContaining({ directory: item.path, keptBuildOutput: kept(item) }),
      );
    }
  });

  it('drops only the tagged folders nested in an untagged target, sparing files beside them', async () => {
    const f = await fixture();
    const { path, file } = await addHandWritten(f, 'cargo-nested');
    const target = join(path, 'target');
    await rm(join(target, 'debug'), { recursive: true });
    const tag = await readFile(join(target, 'CACHEDIR.TAG'), 'utf8');
    await rm(join(target, 'CACHEDIR.TAG'));
    // The layout the live sweep met on 23 December 2026.
    const registry = join(target, 'cargo-home', 'registry');
    const build = join(target, 'flows-build');
    const scratchBuild = join(target, 'flows-lib', 'target');
    const mixed = join(target, 'mixed');
    await mkdir(join(registry, 'index'), { recursive: true });
    await mkdir(join(registry, 'src'));
    for (const output of [build, scratchBuild, mixed])
      await mkdir(join(output, 'debug', '.fingerprint'), { recursive: true });
    await writeFile(join(mixed, 'debug', 'stub.rs'), 'by hand\n');
    for (const output of [registry, build, scratchBuild, mixed])
      await writeFile(join(output, 'CACHEDIR.TAG'), tag);
    await age(path, 1);
    const { report } = await sweep(f, [stopped(path)]);
    expect(report.decisions[0]).toMatchObject({
      reason: 'idle-build-output',
      outcome: 'applied',
      keptBuildOutput: [{ path: mixed, holds: join(mixed, 'debug', 'stub.rs') }],
    });
    expect(report.decisions[0].deletedPaths!.sort()).toEqual([registry, build, scratchBuild]);
    expect(await readFile(file, 'utf8')).toBe('by hand\n');
    expect(await exists(join(mixed, 'debug', 'stub.rs'))).toBe(true);
  });

  it('keeps files in build output that only have a plausible name', async () => {
    const f = await fixture();
    const files = ['debug/rescue', 'debug/custom.o', 'doc/notes.md'];
    const paths = await Promise.all(
      files.map(async (file, index) => {
        const path = await f.workspace(`cargo-name-${index}`, 0);
        await addBuildOutput(path);
        await mkdir(dirname(join(path, 'target', file)), { recursive: true });
        await writeFile(join(path, 'target', file), 'by hand\n', { mode: 0o755 });
        await age(path, 5);
        return path;
      }),
    );
    const { report } = await sweep(
      f,
      paths.map((path) => stopped(path)),
    );
    for (const [index, path] of paths.entries()) {
      const file = join(path, 'target', files[index]);
      expect(report.decisions[index].keptBuildOutput).toEqual([
        { path: join(path, 'target'), holds: file },
      ]);
      expect(await readFile(file, 'utf8')).toBe('by hand\n');
    }
  });

  it('does not trust cache names inside build output that holds other files', async () => {
    const f = await fixture();
    const window = await addHandWritten(f, 'cargo-names-window');
    const idle = await addHandWritten(f, 'cargo-names-idle');
    const only = await f.workspace('cargo-names-only', 0);
    await addBuildOutput(only);
    const paths = [window.path, idle.path, only];
    for (const path of paths) {
      await mkdir(join(path, 'target', 'coverage', 'inner', '.git'), { recursive: true });
      await writeFile(join(path, 'target', 'coverage', 'notes.md'), 'by hand\n');
    }
    await age(window.path, 1);
    for (const path of [idle.path, only]) await age(path, 5);
    const { report } = await sweep(
      f,
      paths.map((path) => stopped(path)),
    );
    for (const [index, path] of paths.entries()) {
      expect(report.decisions[index].deletedPaths ?? []).not.toContain(
        join(path, 'target', 'coverage'),
      );
      expect(report.decisions[index].keptBuildOutput).toContainEqual(
        expect.objectContaining({ path: join(path, 'target') }),
      );
      expect(await readFile(join(path, 'target', 'coverage', 'notes.md'), 'utf8')).toBe(
        'by hand\n',
      );
      expect(await exists(join(path, 'target', 'coverage', 'inner', '.git'))).toBe(true);
    }
  });

  it('keeps a cache by name that holds a Git checkout', async () => {
    const f = await fixture();
    const path = await f.workspace('coverage-checkout', 0);
    await writeFile(join(path, '.git', 'info', 'exclude'), 'coverage/\nnode_modules/\n');
    await mkdir(join(path, 'coverage', 'inner', '.git'), { recursive: true });
    await age(path, 5);
    const { report } = await sweep(f, [stopped(path)]);
    expect(report.decisions[0]).toMatchObject({
      deletedPaths: [join(path, 'node_modules')],
      keptBuildOutput: [
        { path: join(path, 'coverage'), holds: join(path, 'coverage', 'inner', '.git') },
      ],
    });
    expect(await exists(join(path, 'coverage', 'inner', '.git'))).toBe(true);
  });

  it('looks again right before deleting: a file written since the first look stays', async () => {
    const f = await fixture();
    const path = await f.workspace('cargo-late-file', 0);
    await addBuildOutput(path);
    await age(path, 5);
    const late = join(path, 'target', 'late.md');
    const { report } = await sweep(f, [stopped(path)], async (checks) => {
      // The first check precedes the search; the second follows measuring.
      if (checks === 2) await writeFile(late, 'by hand\n');
    });
    expect(report.decisions[0]).toMatchObject({
      outcome: 'applied',
      deletedPaths: [join(path, 'node_modules')],
      keptBuildOutput: [{ path: join(path, 'target'), holds: late }],
    });
    expect(await readFile(late, 'utf8')).toBe('by hand\n');
  });

  it.each([2, 3])('deletes nothing once a chat uses the workspace (check %i)', async (at) => {
    const f = await fixture();
    const path = await f.workspace('cargo-late-owner', 0);
    await addBuildOutput(path);
    await age(path, 1);
    const { report } = await sweep(f, [stopped(path)], async (checks) => {
      if (checks === at) throw Object.assign(new Error('in use'), { code: 'owner_live' });
    });
    expect(report.decisions[0]).toMatchObject({ outcome: 'failed', error: { code: 'owner_live' } });
    expect(await exists(join(path, 'target', 'debug', 'app'))).toBe(true);
  });

  it('keeps build output it cannot look through, and says so', async () => {
    const f = await fixture();
    const path = await f.workspace('cargo-unreadable', 0);
    await addBuildOutput(path);
    await age(path, 1);
    const locked = join(path, 'target', 'debug', '.fingerprint');
    await chmod(locked, 0o000);
    try {
      const { report, log } = await sweep(f, [stopped(path)]);
      expect(report.decisions[0]).toMatchObject({ outcome: 'failed', error: { code: 'EACCES' } });
      expect(log.warn).toHaveBeenCalledWith(
        'disk retention decision failed',
        expect.objectContaining({ directory: path }),
      );
      expect(await exists(join(path, 'target', 'debug', 'app'))).toBe(true);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it('drops caches holding read-only directories without following links out of them', async () => {
    const f = await fixture();
    const path = await f.workspace('read-only-cache', 0);
    const payload = join(path, '.mitzo-devtools', 'tmp', 'dependency-clone', 'payload');
    const outside = join(root!, 'outside');
    for (const directory of [payload, outside]) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'file'), 'x');
    }
    await symlink(outside, join(payload, 'link'));
    await age(path, 5);
    for (const directory of [payload, outside]) await chmod(directory, 0o500);
    try {
      const { report } = await sweep(f, [stopped(path)]);
      expect(report.failed).toBe(0);
      expect(report.decisions[0].deletedPaths).toContain(join(path, '.mitzo-devtools', 'tmp'));
      expect(await exists(join(path, '.mitzo-devtools', 'tmp'))).toBe(false);
      expect((await lstat(outside)).mode & 0o777).toBe(0o500);
      expect(await exists(join(outside, 'file'))).toBe(true);
    } finally {
      await chmod(outside, 0o700);
    }
  });

  it('still drops caches when the workspace cannot be inspected for retirement', async () => {
    const f = await fixture();
    // An empty .git directory above a real checkout, and a ref whose object is gone.
    const parent = join(root!, 'worktrees', 'empty-git');
    await mkdir(join(parent, '.git'), { recursive: true });
    const nested = await f.workspace('empty-git/checkout', 0);
    const broken = await f.workspace('broken-ref', 0);
    await mkdir(join(broken, '.git', 'refs', 'tags'), { recursive: true });
    await writeFile(join(broken, '.git', 'refs', 'tags', 'gone'), `${'1'.repeat(40)}\n`);
    // Objects borrowed from a deleted directory: refused by name, and warned
    // about on every sweep like any other repository Git cannot read.
    const borrowed = await f.workspace('missing-alternates', 0);
    const gone = join(root!, 'deleted', 'objects');
    await writeFile(join(borrowed, '.git', 'objects', 'info', 'alternates'), `${gone}\n`);
    for (const path of [parent, broken, borrowed]) await age(path, 20);
    const { report, log } = await sweep(f, [stopped(parent), stopped(broken), stopped(borrowed)]);
    expect(report.decisions[2]).toMatchObject({
      action: 'drop-caches',
      reason: 'retire-refused:alternates_missing',
      refusalDetail: expect.stringContaining(gone),
      outcome: 'applied',
    });
    expect(log.warn).toHaveBeenCalledWith(
      'disk retention workspace unreadable',
      expect.objectContaining({
        directory: borrowed,
        error: {
          code: 'alternates_missing',
          stage: 'inspect',
          message: expect.stringContaining(gone),
        },
      }),
    );
    // With the caches gone, later sweeps still name the unreadable workspace.
    await age(broken, 20);
    const later = await sweep(f, [stopped(broken)]);
    expect(later.log.warn).toHaveBeenCalledWith(
      'disk retention workspace unreadable',
      expect.objectContaining({
        directory: broken,
        outcome: 'unchanged',
        error: {
          code: 'git_command_failed',
          stage: 'inspect',
          message: expect.stringContaining('bad object'),
        },
      }),
    );
    for (const [index, checkout] of [nested, broken].entries()) {
      expect(report.decisions[index]).toMatchObject({
        action: 'drop-caches',
        reason: 'retire-refused:git_command_failed',
        outcome: 'applied',
        deletedPaths: [join(checkout, 'node_modules')],
      });
      expect(await exists(join(checkout, 'README.md'))).toBe(true);
      expect(log.info).toHaveBeenCalledWith(
        'disk retention decision',
        expect.objectContaining({ deletedPaths: [join(checkout, 'node_modules')] }),
      );
    }
  });

  it('reports build output whose repository Git cannot read', async () => {
    const f = await fixture();
    const path = await f.workspace('cargo-broken', 0);
    await addBuildOutput(path);
    await writeFile(join(path, '.git', 'HEAD'), 'not a ref\n');
    await age(path, 1);
    const { report } = await sweep(f, [stopped(path)]);
    expect(report.decisions[0]).toMatchObject({
      reason: 'idle-build-output',
      outcome: 'failed',
      error: { code: 'git_command_failed', stage: 'drop-caches' },
    });
    expect(await exists(join(path, 'target'))).toBe(true);
  });

  it('logs a workspace it could not read and does not report empty drops as applied', async () => {
    const f = await fixture();
    const bare = await f.workspace('nothing-to-drop', 0);
    await rm(join(bare, 'node_modules'), { recursive: true });
    await age(bare, 5);
    const missing = join(root!, 'worktrees', 'missing');
    const { report, log } = await sweep(f, [stopped(bare), stopped(missing)]);
    expect(report.decisions[0]).toMatchObject({ action: 'drop-caches', outcome: 'unchanged' });
    expect(log.info).not.toHaveBeenCalledWith('disk retention decision', expect.anything());
    expect(log.warn).toHaveBeenCalledWith(
      'disk retention decision failed',
      expect.objectContaining({
        directory: missing,
        reason: 'inspection-failed',
        error: { code: 'ENOENT', stage: 'inspect', message: expect.stringContaining('ENOENT') },
      }),
    );
    expect(log.info).toHaveBeenCalledWith(
      'disk retention sweep',
      expect.objectContaining({ applied: 0, unchanged: 1, failed: 1 }),
    );
  });

  it('logs every deletion with what was removed, why, the policy and the bytes freed', async () => {
    const f = await fixture();
    const idle = await f.workspace('logged-idle', 5);
    const merged = await f.workspace('logged-merged', 20);
    const log = { info: vi.fn(), warn: vi.fn() };
    const target = (directory: string, closed: boolean): RetentionTarget => ({
      directory,
      bucket: 'worktrees',
      owner: 'stopped',
      ownerReason: 'ended',
      closed,
      retirement: 'direct',
    });
    await runRetentionSweep({
      targets: [target(idle, false), target(merged, true)],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
      log,
    });
    const deletions = log.info.mock.calls.filter(([msg]) => msg === 'disk retention decision');
    expect(deletions).toContainEqual([
      'disk retention decision',
      expect.objectContaining({
        directory: idle,
        action: 'drop-caches',
        reason: 'idle',
        policy: 'disk-retention:apply',
        outcome: 'applied',
        deletedPaths: [join(idle, 'node_modules')],
        freedBytes: expect.any(Number),
      }),
    ]);
    expect(deletions).toContainEqual([
      'disk retention decision',
      expect.objectContaining({
        directory: merged,
        action: 'retire',
        reason: 'closed-and-idle',
        policy: 'disk-retention:apply',
        deletedPaths: [merged],
        snapshot: expect.stringContaining(f.snapshots),
      }),
    ]);
  });

  it('reports without changing anything in report mode', async () => {
    const f = await fixture();
    const idle = await f.workspace('idle', 30);
    const report = await runRetentionSweep({
      targets: [
        {
          directory: idle,
          bucket: 'worktrees',
          owner: 'stopped',
          ownerReason: 'ended',
          closed: true,
          retirement: 'direct',
        },
      ],
      policy: { ...policy, mode: 'report' },
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
    });
    expect(report.decisions[0]).toMatchObject({ action: 'retire', outcome: 'reported' });
    expect(await exists(join(idle, 'node_modules'))).toBe(true);
  });

  it('in apply mode, records a dry run before the first deletion after start', async () => {
    const f = await fixture();
    const idle = await f.workspace('idle', 30);
    const live = await f.workspace('live', 30);
    const targets: RetentionTarget[] = [
      {
        directory: idle,
        bucket: 'worktrees',
        owner: 'stopped',
        ownerReason: 'ended',
        closed: true,
        retirement: 'direct',
      },
      {
        directory: live,
        bucket: 'worktrees',
        owner: 'live',
        ownerReason: 'running',
        closed: false,
        retirement: 'direct',
      },
    ];
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    const logger = {
      info: (message: string, fields?: Record<string, unknown>) => logged.push([message, fields]),
      warn: (message: string, fields?: Record<string, unknown>) => logged.push([message, fields]),
    };
    const retention = startDiskRetention({
      policy,
      snapshotRoot: f.snapshots,
      collectTargets: async () => targets,
      assertStillEligible: async () => {},
      initialDelayMs: 3_600_000,
      intervalMs: 3_600_000,
      log: logger as never,
    });
    try {
      const dryRun = await retention.runNow();
      expect(dryRun).toMatchObject({ mode: 'report', dryRunFor: 'apply' });
      expect(dryRun!.decisions).toContainEqual(
        expect.objectContaining({
          directory: idle,
          action: 'retire',
          reason: 'closed-and-idle',
          outcome: 'reported',
        }),
      );
      expect(dryRun!.decisions).toContainEqual(
        expect.objectContaining({ directory: live, action: 'keep', reason: 'owner-live' }),
      );
      // Nothing deleted, and the decisions are logged and served by /api/disk.
      expect(await exists(join(idle, 'node_modules'))).toBe(true);
      expect(logged).toContainEqual([
        'disk retention decision',
        expect.objectContaining({ directory: idle, action: 'retire', outcome: 'reported' }),
      ]);
      expect(logged).toContainEqual([
        'disk retention dry run before first apply',
        expect.objectContaining({ mode: 'apply', wouldRetire: 1 }),
      ]);
      expect(retention.preview()).toMatchObject({ dryRunFor: 'apply' });

      const applied = await retention.runNow();
      expect(applied).toMatchObject({ mode: 'apply' });
      expect(applied!.dryRunFor).toBeUndefined();
      expect(applied!.decisions).toContainEqual(
        expect.objectContaining({ directory: idle, action: 'retire', outcome: 'applied' }),
      );
      expect(await exists(idle)).toBe(false);
      expect(await exists(join(live, 'node_modules'))).toBe(true);
      // The preview stays visible after apply for audit.
      expect(retention.preview()!.decisions).toContainEqual(
        expect.objectContaining({ directory: idle, outcome: 'reported' }),
      );
    } finally {
      retention.stop();
    }
  });

  it('does not dry-run first in report mode', async () => {
    const f = await fixture();
    const retention = startDiskRetention({
      policy: { ...policy, mode: 'report' },
      snapshotRoot: f.snapshots,
      collectTargets: async () => [],
      assertStillEligible: async () => {},
      initialDelayMs: 3_600_000,
      intervalMs: 3_600_000,
    });
    try {
      expect((await retention.runNow())!.dryRunFor).toBeUndefined();
      expect(retention.preview()).toBeUndefined();
    } finally {
      retention.stop();
    }
  });

  it('keeps a workspace whose owner became live before the effect, recording why', async () => {
    const f = await fixture();
    const idle = await f.workspace('idle', 30);
    const uncoded = await f.workspace('uncoded', 30);
    const target = (directory: string): RetentionTarget => ({
      directory,
      bucket: 'worktrees',
      owner: 'stopped',
      ownerReason: 'ended',
      closed: true,
      retirement: 'direct',
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const report = await runRetentionSweep({
      targets: [target(idle), target(uncoded)],
      policy,
      snapshotRoot: f.snapshots,
      log,
      assertStillEligible: async ({ directory }) => {
        if (directory === idle)
          throw Object.assign(new Error('owner resumed'), { code: 'owner_live' });
        // An error without a code keeps its (first line, capped) message.
        throw new Error(`unexpected ${'x'.repeat(300)}\nsecond line`);
      },
    });
    expect(report.decisions[0]).toMatchObject({
      action: 'retire',
      outcome: 'failed',
      error: { code: 'owner_live', message: 'owner resumed' },
    });
    const message = `unexpected ${'x'.repeat(300)}`.slice(0, 200);
    expect(report.decisions[1]).toMatchObject({
      outcome: 'failed',
      error: { code: 'retention_failed', stage: 'retire', message },
    });
    expect(log.warn).toHaveBeenCalledWith(
      'disk retention decision failed',
      expect.objectContaining({
        directory: uncoded,
        error: { code: 'retention_failed', stage: 'retire', message },
      }),
    );
    for (const directory of [idle, uncoded])
      expect(await exists(join(directory, 'node_modules'))).toBe(true);
  });

  it('prunes retention snapshots beyond the snapshot retention period', async () => {
    const f = await fixture();
    const old = join(f.snapshots, 'old-op');
    const fresh = join(f.snapshots, 'fresh-op');
    for (const dir of [old, fresh]) {
      await mkdir(dir);
      await writeFile(join(dir, 'manifest.json'), '{}');
    }
    await age(old, policy.snapshotRetentionDays + 1);
    const report = await runRetentionSweep({
      targets: [],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
    });
    expect(await exists(old)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(report.decisions).toContainEqual(
      expect.objectContaining({ directory: old, action: 'prune', reason: 'snapshot-expired' }),
    );
  });

  it('prunes settled archive leftovers named by their owner once past the archive period', async () => {
    const f = await fixture();
    const stale = join(root!, 'archives', 'op', 'interrupted');
    const young = join(root!, 'archives', 'op', 'scratch');
    for (const dir of [stale, young]) await mkdir(dir, { recursive: true });
    await age(stale, policy.archivePruneDays + 1);
    const report = await runRetentionSweep({
      targets: [],
      policy,
      snapshotRoot: f.snapshots,
      assertStillEligible: async () => {},
      archivePrunes: async () => [
        { directory: stale, reason: 'interrupted-attempt' },
        { directory: young, reason: 'restore-scratch' },
      ],
    });
    expect(await exists(stale)).toBe(false);
    expect(await exists(young)).toBe(true);
    expect(report.decisions).toContainEqual(
      expect.objectContaining({
        directory: stale,
        bucket: 'archives',
        action: 'prune',
        reason: 'interrupted-attempt',
        outcome: 'applied',
      }),
    );
  });
});
