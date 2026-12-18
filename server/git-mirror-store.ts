/**
 * One host-owned bare Git mirror per GitHub repository.
 *
 * Every Mitzo-created checkout of a GitHub repository is seeded from its mirror
 * instead of a fresh network clone. The checkout's `.git` receives copy-on-write
 * clones of the mirror's pack files (APFS clonefile on the Mac host; a plain copy
 * on filesystems without reflinks), then a local ref-only fetch. Consequences:
 *
 * - A second checkout of the same repository adds only its working-tree bytes
 *   plus objects it creates itself; pack blocks stay shared on disk.
 * - Each checkout's `.git` stays self-contained: no alternates, no `commondir`
 *   and no shared refs. Workspaces cannot alter each other's files, refs or
 *   objects, and a mirror repack or deletion never corrupts an existing checkout.
 * - Sandboxed sessions may read the mirror namespace but never write it (see
 *   `workspace-runtime-private-paths.ts`). Only the host server fetches into it.
 *
 * A Git linked worktree (`git worktree add`) was rejected for agent workspaces:
 * it shares refs, the index of other worktrees and the object store through
 * `commondir`, which would require granting every sandbox write access to the
 * shared mirror and break native commits in OS-sandboxed sessions.
 */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isGitBranchName } from './git-branch.js';
import { createLogger } from './logger.js';

const log = createLogger('git-mirror');

export type GitMirrorCommand = (
  command: string,
  args: readonly string[],
  signal: AbortSignal,
) => Promise<{ stdout: string; stderr: string }>;

export type GitMirrorErrorCode =
  | 'repository_invalid'
  | 'ref_invalid'
  | 'ref_not_found'
  | 'destination_exists'
  | 'destination_invalid'
  | 'mirror_busy'
  | 'mirror_invalid'
  | 'mirror_fetch_failed';

export class GitMirrorError extends Error {
  constructor(
    readonly code: GitMirrorErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'GitMirrorError';
  }
}

const repositoryPattern =
  /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?\/[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/;
const commitPattern = /^[a-f0-9]{40}$/;
const packPattern = /^pack-[a-f0-9]{40,64}\.(?:pack|idx|rev)$/;
// Longer than any bounded Git command sequence under the lock (each has a timeout).
const LOCK_STALE_MS = 60 * 60_000;
// Waiters queue behind a long first fetch instead of failing: the caller's
// signal bounds the wait, and the stale-owner bound caps it.
const LOCK_WAIT_MS = LOCK_STALE_MS;
// A fetch this recent may serve queued authorized preparations (see below).
const FETCH_REUSE_MS = 2 * 60_000;
const FETCH_STAMP = 'mitzo-fetched-at';
// Consultation head commits are pinned under refs/mitzo/pinned/<sha> so a
// repack cannot drop a commit that is reachable only from a by-ID fetch
// between resolution and seeding. Pins are swept after this window.
const PIN_STAMPS = 'mitzo-pinned.json';
const PIN_RETENTION_MS = 7 * 24 * 60 * 60_000;
const pinRef = (oid: string) => `refs/mitzo/pinned/${oid}`;

/** Fixed host namespace, outside Mitzo's private data, like the dependency store. */
export function gitMirrorNamespace(home = userInfo().homedir): string {
  return join(home, '.local', 'share', 'mitzo-git-mirrors');
}

/** The versioned root. `MITZO_GIT_MIRROR_ROOT` overrides it for tests and hosts. */
export function gitMirrorRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.MITZO_GIT_MIRROR_ROOT;
  if (configured && isAbsolute(configured)) return resolve(configured);
  // Safety net only: tests pass an explicit per-test root, and never fetch into
  // the operator's real mirrors even when one forgets.
  if (env.NODE_ENV === 'test' || env.VITEST)
    return join(tmpdir(), `mitzo-test-git-mirrors-${process.pid}`);
  return join(gitMirrorNamespace(), 'v1');
}

function canonicalRepository(repository: string): string {
  if (!repositoryPattern.test(repository) || repository.includes('..'))
    throw new GitMirrorError('repository_invalid', 'Select a GitHub owner/repository');
  return repository;
}

export function gitMirrorPath(repository: string, root = gitMirrorRoot()): string {
  const [owner, name] = canonicalRepository(repository).split('/') as [string, string];
  return join(root, 'github.com', owner, `${name}.git`);
}

const remoteUrl = (repository: string) => `https://github.com/${repository}.git`;

async function exists(path: string) {
  try {
    return await lstat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw cause;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface LockOwner {
  pid?: unknown;
  token?: unknown;
  createdAt?: unknown;
}
async function readOwner(lock: string): Promise<LockOwner | null> {
  try {
    return JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')) as LockOwner;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT' || cause instanceof SyntaxError)
      return null;
    throw cause;
  }
}
const isDirectoryTaken = (cause: unknown) =>
  ['EEXIST', 'ENOTEMPTY'].includes((cause as NodeJS.ErrnoException).code ?? '');

/**
 * Host-wide exclusive lock per mirror. The lock directory always contains its
 * owner (pid, unique token) because it appears by an atomic rename of a fully
 * written directory. Only an owner whose process has exited, or one older than
 * LOCK_STALE_MS, is reclaimed, again by atomic rename; a reclaimer that finds it
 * moved a different, newer owner puts that lock back. Release removes the lock
 * only while it still carries this holder's token.
 */
async function withMirrorLock<T>(
  mirror: string,
  signal: AbortSignal,
  work: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  const lock = `${mirror}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal.throwIfAborted();
    const pending = `${lock}.pending-${token}`;
    await mkdir(pending, { mode: 0o700 });
    await writeFile(
      join(pending, 'owner.json'),
      JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
    );
    try {
      await rename(pending, lock);
      break;
    } catch (cause) {
      await rm(pending, { recursive: true, force: true });
      if (!isDirectoryTaken(cause)) throw cause;
    }
    const owner = await readOwner(lock);
    const createdAt = typeof owner?.createdAt === 'number' ? owner.createdAt : Date.now();
    const dead = typeof owner?.pid === 'number' && owner.pid !== process.pid && !alive(owner.pid);
    if (owner && (dead || Date.now() - createdAt > LOCK_STALE_MS)) {
      const stale = `${lock}.stale-${randomUUID()}`;
      try {
        await rename(lock, stale);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        continue; // Another waiter reclaimed it first.
      }
      const moved = await readOwner(stale);
      if (moved?.token !== owner.token) {
        // A newer owner took the lock between our read and rename: restore it.
        await rename(stale, lock).catch((cause: unknown) => {
          if (!isDirectoryTaken(cause)) throw cause;
        });
        continue;
      }
      log.warn('reclaimed repository mirror lock', {
        mirror,
        ownerPid: owner.pid,
        code: 'mirror_lock_reclaimed',
        reason: dead ? 'owner_exited' : 'owner_expired',
      });
      await rm(stale, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= deadline)
      throw new GitMirrorError('mirror_busy', 'Repository mirror is busy; retry shortly');
    await new Promise((done) => setTimeout(done, 250));
  }
  try {
    return await work();
  } finally {
    const owner = await readOwner(lock).catch(() => null);
    if (owner?.token === token) {
      const released = `${lock}.released-${token}`;
      await rename(lock, released);
      await rm(released, { recursive: true, force: true });
    } else {
      log.warn('repository mirror lock was reclaimed before release', {
        mirror,
        code: 'mirror_lock_lost',
      });
    }
  }
}

// No configured remote: every fetch names the canonical GitHub URL and refspec
// explicitly, so the command line shows exactly what is transferred.
const MIRROR_REFSPEC = '+refs/heads/*:refs/remotes/origin/*';
const mirrorConfig: ReadonlyArray<readonly [string, string]> = [
  // Keep every fetch as a pack so checkouts can share it copy-on-write.
  ['fetch.unpackLimit', '1'],
  ['transfer.unpackLimit', '1'],
  // A repack would stop sharing blocks with checkouts seeded earlier.
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
];

async function createMirror(
  repository: string,
  mirror: string,
  run: GitMirrorCommand,
  signal: AbortSignal,
) {
  await mkdir(dirname(mirror), { recursive: true, mode: 0o755 });
  const pending = `${mirror}.init-${randomUUID()}`;
  try {
    await run('git', ['init', '--quiet', '--bare', '--template=', pending], signal);
    await run('git', [`--git-dir=${pending}`, 'config', 'mitzo.repository', repository], signal);
    for (const [key, value] of mirrorConfig)
      await run('git', [`--git-dir=${pending}`, 'config', key, value], signal);
    await rename(pending, mirror);
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

async function assertMirror(
  repository: string,
  mirror: string,
  run: GitMirrorCommand,
  signal: AbortSignal,
) {
  const info = await exists(mirror);
  if (!info?.isDirectory() || info.isSymbolicLink())
    throw new GitMirrorError('mirror_invalid', 'Repository mirror is not a directory');
  for (const name of ['commondir', 'objects/info/alternates', 'shallow'])
    if (await exists(join(mirror, name)))
      throw new GitMirrorError('mirror_invalid', 'Repository mirror has external objects');
  let recorded = '';
  try {
    recorded = (
      await run('git', [`--git-dir=${mirror}`, 'config', '--get', 'mitzo.repository'], signal)
    ).stdout.trim();
  } catch {
    signal.throwIfAborted();
  }
  if (recorded !== repository)
    throw new GitMirrorError('mirror_invalid', 'Repository mirror belongs to another repository');
}

/** The repository's default branch as GitHub advertises it (remote HEAD). */
export async function resolveDefaultBranch(
  repository: string,
  run: GitMirrorCommand,
  signal: AbortSignal,
): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      'git',
      ['ls-remote', '--symref', remoteUrl(canonicalRepository(repository)), 'HEAD'],
      signal,
    ));
  } catch (cause) {
    signal.throwIfAborted();
    throw new GitMirrorError('mirror_fetch_failed', 'Repository default branch lookup failed', {
      cause,
    });
  }
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(stdout)?.[1];
  if (!branch || !isGitBranchName(branch))
    throw new GitMirrorError('ref_not_found', 'Repository has no default branch');
  return branch;
}

/** Fetch all branches, or one commit by ID, from the repository's GitHub URL. */
async function fetchMirror(
  repository: string,
  mirror: string,
  run: GitMirrorCommand,
  signal: AbortSignal,
  commit?: string,
) {
  try {
    await run(
      'git',
      [
        `--git-dir=${mirror}`,
        'fetch',
        '--quiet',
        '--no-tags',
        ...(commit
          ? [remoteUrl(repository), commit]
          : ['--prune', remoteUrl(repository), MIRROR_REFSPEC]),
      ],
      signal,
    );
  } catch (cause) {
    signal.throwIfAborted();
    throw new GitMirrorError('mirror_fetch_failed', 'Repository mirror fetch failed', { cause });
  }
}

async function hasCommit(mirror: string, oid: string, run: GitMirrorCommand, signal: AbortSignal) {
  try {
    await run('git', [`--git-dir=${mirror}`, 'cat-file', '-e', `${oid}^{commit}`], signal);
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export interface MirrorTarget {
  /** Canonical lower-case `owner/name`. */
  repository: string;
  /** A branch name or a full 40-character commit ID. */
  ref: string;
  /** Commit the caller already observed for `ref`; a mirror behind it refetches. */
  expectedOid?: string;
}

export interface MirrorAccess {
  run: GitMirrorCommand;
  signal: AbortSignal;
  root?: string;
  /**
   * Accept a fetch that finished within FETCH_REUSE_MS instead of fetching
   * again, so queued preparations do not each repeat it. Only for callers
   * already authorized for the repository: a credential-free caller must always
   * fetch itself, or it could seed a private repository fetched by someone else.
   */
  reuseRecentFetch?: boolean;
}

async function recentlyFetched(mirror: string): Promise<boolean> {
  try {
    const at = Number(await readFile(join(mirror, FETCH_STAMP), 'utf8'));
    return Number.isFinite(at) && Date.now() - at >= 0 && Date.now() - at < FETCH_REUSE_MS;
  } catch {
    return false;
  }
}

async function branchTip(
  mirror: string,
  ref: string,
  run: GitMirrorCommand,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    return (
      await run(
        'git',
        [`--git-dir=${mirror}`, 'rev-parse', '--verify', `refs/remotes/origin/${ref}^{commit}`],
        signal,
      )
    ).stdout.trim();
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/** Ensure the mirror exists, fetch it, and resolve `ref` to a commit. Runs `work`
 * while still holding the mirror lock so pack files cannot change mid-copy. */
async function withFreshMirror<T>(
  target: MirrorTarget,
  options: MirrorAccess,
  work: (mirror: string, oid: string) => Promise<T>,
): Promise<T> {
  const repository = canonicalRepository(target.repository);
  const isCommit = commitPattern.test(target.ref);
  if (!isCommit && !isGitBranchName(target.ref))
    throw new GitMirrorError('ref_invalid', 'Select a branch name or a full commit ID');
  const mirror = gitMirrorPath(repository, options.root);
  const { run, signal } = options;
  await mkdir(dirname(mirror), { recursive: true, mode: 0o755 });
  return withMirrorLock(mirror, signal, async () => {
    if (!(await exists(mirror))) {
      await createMirror(repository, mirror, run, signal);
      log.info('created repository mirror', { repository, mirror });
    }
    await assertMirror(repository, mirror, run, signal);
    const reuse =
      options.reuseRecentFetch === true &&
      (await recentlyFetched(mirror)) &&
      (isCommit
        ? // A commit the mirror already holds needs no refetch; a recent
          // fetch of the same repository may have brought it in.
          await hasCommit(mirror, target.ref, run, signal)
        : (await branchTip(mirror, target.ref, run, signal)) !== null &&
          (target.expectedOid === undefined ||
            (await branchTip(mirror, target.ref, run, signal)) === target.expectedOid));
    if (reuse) {
      log.info('reused recent repository mirror fetch', { repository, mirror });
    } else {
      await fetchMirror(repository, mirror, run, signal);
      await writeFile(join(mirror, FETCH_STAMP), String(Date.now()));
      await consolidateMirror(mirror, run, signal);
    }
    let oid: string;
    if (isCommit) {
      if (!(await hasCommit(mirror, target.ref, run, signal)))
        await fetchMirror(repository, mirror, run, signal, target.ref).catch((cause: unknown) => {
          throw new GitMirrorError('ref_not_found', 'Commit is not available from GitHub', {
            cause,
          });
        });
      if (!(await hasCommit(mirror, target.ref, run, signal)))
        throw new GitMirrorError('ref_not_found', 'Commit is not available from GitHub');
      oid = target.ref;
    } else {
      try {
        oid = (
          await run(
            'git',
            [
              `--git-dir=${mirror}`,
              'rev-parse',
              '--verify',
              `refs/remotes/origin/${target.ref}^{commit}`,
            ],
            signal,
          )
        ).stdout.trim();
      } catch (cause) {
        signal.throwIfAborted();
        throw new GitMirrorError('ref_not_found', `Branch ${target.ref} does not exist on GitHub`, {
          cause,
        });
      }
    }
    return work(mirror, oid);
  });
}

/** Pin a commit (and any co-listed pins) under the fixed pin namespace,
 * sweeping stamps older than the retention window with their refs. Best
 * effort: a sweep failure never fails the work that holds the lock. */
async function pinMirrorCommit(
  mirror: string,
  oids: readonly string[],
  run: GitMirrorCommand,
  signal: AbortSignal,
) {
  const stampsFile = join(mirror, PIN_STAMPS);
  let stamps: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(stampsFile, 'utf8')) as unknown;
    stamps =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn('repository mirror pin stamps unreadable', {
        mirror,
        code: 'mirror_pins_unreadable',
        err: cause,
      });
    stamps = {};
  }
  const now = Date.now();
  const retained: Record<string, number> = {};
  for (const [pinned, at] of Object.entries(stamps)) {
    const fresh =
      commitPattern.test(pinned) &&
      typeof at === 'number' &&
      at <= now &&
      now - at <= PIN_RETENTION_MS;
    if (fresh) {
      retained[pinned] = at;
      continue;
    }
    if (commitPattern.test(pinned))
      await run('git', [`--git-dir=${mirror}`, 'update-ref', '-d', pinRef(pinned)], signal).catch(
        (cause: unknown) => {
          log.warn('repository mirror pin sweep failed', {
            mirror,
            code: 'mirror_pin_sweep_failed',
            err: cause,
          });
        },
      );
  }
  for (const oid of oids) {
    if (!(oid in retained)) {
      await run('git', [`--git-dir=${mirror}`, 'update-ref', pinRef(oid), oid], signal);
      log.info('pinned repository mirror commit', { mirror, oid });
    }
    retained[oid] = now;
  }
  await writeFile(stampsFile, JSON.stringify(retained));
}

export interface MirrorComparisonInput {
  /** Canonical lower-case `owner/name`. */
  repository: string;
  /** Base branch the head is reviewed against. */
  baseBranch: string;
  /** Full 40-character commit ID of the reviewed head. */
  headOid: string;
  run: GitMirrorCommand;
  signal: AbortSignal;
  root?: string;
}
export interface MirrorComparison {
  /** The base branch tip as fetched with the head. */
  baseTipOid: string;
  /** merge-base(baseTipOid, headOid): the diff base the review shows. */
  mergeBaseOid: string;
}

/** Fetch the repository mirror, make the head commit available in it and
 * resolve the base-branch tip plus merge base for a head-pinned review.
 * Both commits are pinned so a later repack cannot drop them before the
 * caller seeds a checkout. */
export async function resolveMirrorComparison(
  input: MirrorComparisonInput,
): Promise<MirrorComparison> {
  const repository = canonicalRepository(input.repository);
  if (!isGitBranchName(input.baseBranch))
    throw new GitMirrorError('ref_invalid', 'Select a base branch name');
  if (!commitPattern.test(input.headOid))
    throw new GitMirrorError('ref_invalid', 'Select a full commit ID');
  const mirror = gitMirrorPath(repository, input.root);
  const { run, signal } = input;
  await mkdir(dirname(mirror), { recursive: true, mode: 0o755 });
  return withMirrorLock(mirror, signal, async () => {
    if (!(await exists(mirror))) {
      await createMirror(repository, mirror, run, signal);
      log.info('created repository mirror', { repository, mirror });
    }
    await assertMirror(repository, mirror, run, signal);
    await fetchMirror(repository, mirror, run, signal);
    await writeFile(join(mirror, FETCH_STAMP), String(Date.now()));
    const baseTipOid = await branchTip(mirror, input.baseBranch, run, signal);
    if (baseTipOid === null)
      throw new GitMirrorError(
        'ref_not_found',
        `Branch ${input.baseBranch} does not exist on GitHub`,
      );
    if (!(await hasCommit(mirror, input.headOid, run, signal)))
      await fetchMirror(repository, mirror, run, signal, input.headOid).catch((cause: unknown) => {
        signal.throwIfAborted();
        throw new GitMirrorError('ref_not_found', 'Commit is not available from GitHub', {
          cause,
        });
      });
    if (!(await hasCommit(mirror, input.headOid, run, signal)))
      throw new GitMirrorError('ref_not_found', 'Commit is not available from GitHub');
    // GitHub serves any commit in the fork network by ID, so a bare fetch is
    // not provenance: the head must also be reachable from a branch of this
    // repository before it can anchor a reviewer's checkout.
    const reachable = (
      await run(
        'git',
        [
          `--git-dir=${mirror}`,
          'for-each-ref',
          `--contains=${input.headOid}`,
          '--format=%(refname)',
          'refs/remotes/origin',
        ],
        signal,
      )
    ).stdout.trim();
    if (!reachable)
      throw new GitMirrorError(
        'ref_not_found',
        'Commit is not reachable from any branch of the repository',
      );
    let mergeBaseOid: string;
    try {
      mergeBaseOid = (
        await run('git', [`--git-dir=${mirror}`, 'merge-base', baseTipOid, input.headOid], signal)
      ).stdout.trim();
    } catch (cause) {
      signal.throwIfAborted();
      throw new GitMirrorError('ref_not_found', 'Head commit and base branch share no history', {
        cause,
      });
    }
    if (!commitPattern.test(mergeBaseOid))
      throw new GitMirrorError(
        'mirror_invalid',
        'Repository mirror produced an invalid merge base',
      );
    await pinMirrorCommit(mirror, [input.headOid, baseTipOid, mergeBaseOid], run, signal);
    await consolidateMirror(mirror, run, signal);
    return { baseTipOid, mergeBaseOid };
  });
}

/** Bounded stdout reader for one git command: keeps at most `capBytes` of
 * output and reports whether more existed. Never decodes partial UTF-8. */
export type GitMirrorBoundedReader = (
  mirror: string,
  args: readonly string[],
  capBytes: number,
  signal: AbortSignal,
) => Promise<{ bytes: Buffer; truncated: boolean; totalBytesAtLeast: number }>;

const defaultBoundedReader: GitMirrorBoundedReader = (mirror, args, capBytes, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', [`--git-dir=${mirror}`, ...args], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      signal,
    });
    const chunks: Buffer[] = [];
    let kept = 0,
      total = 0,
      truncated = false,
      settled = false;
    const settle = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      const output = Buffer.concat(chunks);
      // Trim a possibly split multi-byte UTF-8 sequence at the cap boundary,
      // backing up to the sequence's lead byte so no partial sequence decodes
      // to U+FFFD. Untruncated output passes through untouched: a complete
      // trailing character is never damaged.
      let end = output.length;
      if (truncated && end > 0) {
        const sequenceLength = (byte: number) => (byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2);
        const byte = output[end - 1]!;
        if ((byte & 0xc0) === 0x80) {
          let lead = end - 1;
          while (lead > 0 && (output[lead]! & 0xc0) === 0x80) lead--;
          const leadByte = output[lead]!;
          if ((leadByte & 0xc0) !== 0xc0 || lead + sequenceLength(leadByte) > end) end = lead;
        } else if ((byte & 0xc0) === 0xc0 && end - 1 + sequenceLength(byte) > end) end--;
      }
      resolve({ bytes: output.subarray(0, end), truncated, totalBytesAtLeast: total });
    };
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (kept >= capBytes) {
        truncated = true;
        return;
      }
      if (kept + chunk.length > capBytes) {
        chunks.push(chunk.subarray(0, capBytes - kept));
        kept = capBytes;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      kept += chunk.length;
    });
    child.stderr.on('data', () => {
      /* stderr is not part of the diff; exit status carries failures */
    });
    child.on('error', settle);
    child.on('close', (code) => {
      if (signal.aborted) settle(new Error('Mirror diff read aborted'));
      else if (code === 0) settle(undefined);
      else settle(new Error(`git ${args[0]} exited with code ${code}`));
    });
  });

export interface MirrorDiffInput {
  /** Canonical lower-case `owner/name`. */
  repository: string;
  /** Diff base commit, normally the recorded merge base. */
  baseOid: string;
  /** Reviewed head commit. */
  headOid: string;
  /** Hard byte ceiling for the returned diff text. */
  capBytes: number;
  run: GitMirrorCommand;
  signal: AbortSignal;
  root?: string;
  readBounded?: GitMirrorBoundedReader;
}
export interface MirrorDiff {
  /** Diff text (UTF-8 safe); at most `capBytes` bytes before truncation. */
  text: string;
  /** True when the diff exceeded the cap and was cut. */
  truncated: boolean;
  /** Lower bound on the full diff size: at least this many bytes existed. */
  totalBytesAtLeast: number;
}

/** Read the diff `baseOid..headOid` from the mirror under its lock, bounded
 * by `capBytes`. Assumes resolveMirrorComparison already fetched and pinned
 * the commits; refuses to fetch here so a diff read never blocks on network. */
export async function readMirrorDiff(input: MirrorDiffInput): Promise<MirrorDiff> {
  const repository = canonicalRepository(input.repository);
  if (!commitPattern.test(input.baseOid) || !commitPattern.test(input.headOid))
    throw new GitMirrorError('ref_invalid', 'Select full commit IDs for the diff');
  if (!(input.capBytes >= 0)) throw new GitMirrorError('ref_invalid', 'Select a diff byte cap');
  const mirror = gitMirrorPath(repository, input.root);
  const readBounded = input.readBounded ?? defaultBoundedReader;
  const { run, signal } = input;
  await mkdir(dirname(mirror), { recursive: true, mode: 0o755 });
  return withMirrorLock(mirror, signal, async () => {
    // Under the lock the mirror must already hold both pinned commits; a
    // missing object here means the mirror was recreated, which the caller
    // treats as a consultation-head failure rather than a silent fetch.
    for (const oid of [input.baseOid, input.headOid])
      if (!(await hasCommit(mirror, oid, run, signal)))
        throw new GitMirrorError('ref_not_found', 'Commit is not available from GitHub');
    const {
      bytes: raw,
      truncated,
      totalBytesAtLeast,
    } = await readBounded(
      mirror,
      ['diff', '--no-color', '--no-ext-diff', '--no-textconv', input.baseOid, input.headOid],
      input.capBytes,
      signal,
    );
    return { text: raw.toString('utf8'), truncated, totalBytesAtLeast };
  });
}

/** Copy-on-write clone of every complete mirror pack into a new Git directory. */
async function clonePacks(mirror: string, gitdir: string): Promise<number> {
  const source = join(mirror, 'objects', 'pack');
  const names = (await exists(source))
    ? (await readdir(source)).filter((n) => packPattern.test(n))
    : [];
  const complete = names.filter(
    (name) => name.endsWith('.pack') && names.includes(name.replace(/\.pack$/, '.idx')),
  );
  const target = join(gitdir, 'objects', 'pack');
  await mkdir(target, { recursive: true });
  let count = 0;
  for (const pack of complete) {
    const stem = pack.replace(/\.pack$/, '');
    // The index goes last: Git only uses a pack once its .idx exists.
    for (const name of [`${stem}.pack`, `${stem}.rev`, `${stem}.idx`]) {
      if (!names.includes(name)) continue;
      await copyFile(join(source, name), join(target, name), constants.COPYFILE_FICLONE);
      await chmod(join(target, name), 0o444);
    }
    count += 1;
  }
  return count;
}

export interface SeedGitDirectoryInput extends MirrorTarget, MirrorAccess {
  /** New, absent Git directory; its parent must exist. */
  gitdir: string;
  /**
   * Single-branch layout: copy only the selected branch's ref and the objects
   * it reaches (a local transfer, no shared packs). Used where the checkout's
   * `.git` is size-bounded or archived byte for byte, so it never grows with
   * other branches or the mirror's history.
   */
  selectedRefOnly?: boolean;
  /**
   * With `selectedRefOnly` and a commit `ref`, additionally transfer this one
   * branch's remote-tracking ref (for example the base branch a head-pinned
   * review compares against). Objects still arrive only for the selected ref,
   * the also-ref and anything fetched by ID, never the whole mirror.
   */
  alsoRef?: string;
}

// Consolidate once fetches have left this many packs: lookups stay fast and new
// checkouts copy one pack. Existing checkouts keep their own copies.
const MAX_MIRROR_PACKS = 16;
async function consolidateMirror(mirror: string, run: GitMirrorCommand, signal: AbortSignal) {
  const directory = join(mirror, 'objects', 'pack');
  const packs = (await exists(directory))
    ? (await readdir(directory)).filter((name) => /^pack-[a-f0-9]+\.pack$/.test(name)).length
    : 0;
  if (packs <= MAX_MIRROR_PACKS) return;
  await run('git', [`--git-dir=${mirror}`, 'repack', '-a', '-d', '-q'], signal);
  log.info('consolidated repository mirror packs', { mirror, packs });
}

/**
 * Create a bare Git directory at the freshly fetched state of GitHub. By default
 * it holds every mirror pack copy-on-write and all remote-tracking refs; with
 * `selectedRefOnly` it holds just the selected branch (see above). Callers
 * configure HEAD, branches and the work tree themselves.
 */
export async function seedGitDirectoryFromMirror(input: SeedGitDirectoryInput) {
  const { gitdir, run, signal } = input;
  if (!isAbsolute(gitdir) || resolve(gitdir) !== gitdir)
    throw new GitMirrorError('destination_invalid', 'Git directory must be an absolute path');
  if (await exists(gitdir))
    throw new GitMirrorError('destination_exists', 'Git directory already exists');
  if (input.alsoRef !== undefined && !isGitBranchName(input.alsoRef))
    throw new GitMirrorError('ref_invalid', 'Select a valid also-ref branch name');
  return withFreshMirror(input, input, async (mirror, oid) => {
    await run('git', ['init', '--quiet', '--bare', '--template=', gitdir], signal);
    const packs = input.selectedRefOnly ? 0 : await clonePacks(mirror, gitdir);
    // With shared packs every object is present and this transfers refs only.
    const isCommit = commitPattern.test(input.ref);
    const refspec = !input.selectedRefOnly
      ? '+refs/remotes/origin/*:refs/remotes/origin/*'
      : isCommit && input.alsoRef !== undefined
        ? `+refs/remotes/origin/${input.alsoRef}:refs/remotes/origin/${input.alsoRef}`
        : isCommit
          ? '+refs/remotes/origin/*:refs/remotes/origin/*'
          : `+refs/remotes/origin/${input.ref}:refs/remotes/origin/${input.ref}`;
    await run(
      'git',
      [
        `--git-dir=${gitdir}`,
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        mirror,
        refspec,
      ],
      signal,
    );
    if (!(await hasCommit(gitdir, oid, run, signal)))
      await run(
        'git',
        [`--git-dir=${gitdir}`, 'fetch', '--quiet', '--no-tags', mirror, oid],
        signal,
      );
    const repository = canonicalRepository(input.repository);
    await run(
      'git',
      [`--git-dir=${gitdir}`, 'config', 'remote.origin.url', remoteUrl(repository)],
      signal,
    );
    await run(
      'git',
      [
        `--git-dir=${gitdir}`,
        'config',
        'remote.origin.fetch',
        '+refs/heads/*:refs/remotes/origin/*',
      ],
      signal,
    );
    log.info('seeded git directory from mirror', { repository, gitdir, packs });
    return { mirror, oid, packs };
  });
}

export interface AttachCheckoutInput extends MirrorTarget {
  /** New, absent checkout directory; its parent must exist. */
  directory: string;
  /** Optional new local branch to create at the selected commit. */
  branch?: string;
  run: GitMirrorCommand;
  signal: AbortSignal;
  root?: string;
}

export interface AttachedCheckout {
  directory: string;
  repository: string;
  ref: string;
  oid: string;
  /** Local branch checked out, or null for a detached commit. */
  branch: string | null;
  upstream: string | null;
  sharedPacks: number;
}

/** A complete, self-contained checkout whose objects are shared with the mirror. */
export async function attachRepositoryCheckout(
  input: AttachCheckoutInput,
): Promise<AttachedCheckout> {
  const { directory, run, signal } = input;
  const repository = canonicalRepository(input.repository);
  if (input.branch !== undefined && !isGitBranchName(input.branch))
    throw new GitMirrorError('ref_invalid', 'Select a valid new branch name');
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    throw new GitMirrorError('destination_invalid', 'Checkout directory must be absolute');
  // Non-recursive: never create or adopt an unexpected parent or destination.
  try {
    await mkdir(directory, { mode: 0o755 });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'EEXIST')
      throw new GitMirrorError('destination_exists', 'Checkout directory already exists');
    if (code === 'ENOENT')
      throw new GitMirrorError('destination_invalid', 'Checkout parent directory does not exist');
    throw cause;
  }
  const gitdir = join(directory, '.git');
  try {
    const seeded = await seedGitDirectoryFromMirror({ ...input, repository, gitdir });
    const git = (...args: string[]) =>
      run('git', [`--git-dir=${gitdir}`, `--work-tree=${directory}`, ...args], signal);
    await git('config', 'core.bare', 'false');
    const isCommit = commitPattern.test(input.ref);
    const local = input.branch ?? (isCommit ? null : input.ref);
    let upstream: string | null = null;
    if (local) {
      await git('update-ref', `refs/heads/${local}`, seeded.oid, '');
      await git('symbolic-ref', 'HEAD', `refs/heads/${local}`);
      if (!isCommit && local === input.ref) {
        await git('config', `branch.${local}.remote`, 'origin');
        await git('config', `branch.${local}.merge`, `refs/heads/${input.ref}`);
        upstream = `origin/${input.ref}`;
      }
    } else {
      await git('update-ref', '--no-deref', 'HEAD', seeded.oid);
    }
    await git('read-tree', '--reset', '-u', 'HEAD');
    return {
      directory,
      repository,
      ref: input.ref,
      oid: seeded.oid,
      branch: local,
      upstream,
      sharedPacks: seeded.packs,
    };
  } catch (error) {
    // Only this call created the directory; nothing else can be inside it yet.
    await rm(directory, { recursive: true, force: true }).catch((cleanup: unknown) =>
      log.error('failed to remove incomplete checkout', {
        directory,
        code: 'checkout_cleanup_failed',
        error: cleanup instanceof Error ? cleanup.message : String(cleanup),
      }),
    );
    throw error;
  }
}
