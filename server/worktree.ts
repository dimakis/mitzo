/* eslint no-empty: ["error", { allowEmptyCatch: true }] */
import { execFile as execFileCb, execFileSync } from 'child_process';
import { promisify } from 'util';
import {
  existsSync,
  realpathSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  lstatSync,
  readlinkSync,
  unlinkSync,
} from 'fs';
import { mkdir, mkdtemp, realpath, rm, stat as statAsync } from 'fs/promises';
import { join, resolve, dirname } from 'path';
import { tmpdir } from 'os';
import { observeLocalCodexPhase, observeLocalCodexSyncPhase } from './local-codex-observation.js';

const execFileAsync = promisify(execFileCb);
import {
  WORKTREE_BRANCH_PREFIX,
  WORKTREE_STALE_HOURS,
  WORKTREE_GIT_TIMEOUT_MS,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from './constants.js';
import { assertDiskSpaceForAllocation } from './disk-guard.js';
import { createLogger } from './logger.js';
import type { WorktreeCleanupPolicy } from './development-isolation.js';

const log = createLogger('worktree');

/**
 * Detect the default branch of a repo (e.g. 'main' or 'master').
 * Prefers origin/HEAD (remote truth) since session worktrees should branch
 * from the canonical default, not whatever is locally checked out.
 * Falls back to 'main' (verified) or HEAD for repos without a remote.
 *
 * NOTE: Uses execFileSync intentionally — called during session setup (not hot path).
 * Worktree creation is a one-time initialization per session, so blocking is acceptable.
 */
export function detectDefaultBranch(repoPath: string): string {
  try {
    const ref = execFileSync('git', ['-C', repoPath, 'symbolic-ref', 'refs/remotes/origin/HEAD'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: WORKTREE_GIT_TIMEOUT_MS,
    }).trim();
    // ref looks like "refs/remotes/origin/main" or "refs/remotes/origin/release/stable"
    const branch = ref.replace('refs/remotes/origin/', '');
    if (branch) return branch;
  } catch {
    // No origin or symbolic-ref not set — fall back
  }

  // Verify 'main' exists before using it as fallback
  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--verify', 'main'], {
      stdio: 'pipe',
      timeout: WORKTREE_GIT_TIMEOUT_MS,
    });
    return 'main';
  } catch {
    // 'main' doesn't exist — fall back to HEAD
  }

  return 'HEAD';
}

function worktreeBase(repoPath: string, selectedBranch?: string) {
  const read = (...args: string[]) =>
    execFileSync('git', ['-C', repoPath, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: WORKTREE_GIT_TIMEOUT_MS,
    }).trim();
  const branch = selectedBranch ?? detectDefaultBranch(repoPath);
  const remotes = read('remote').split('\n');
  const tracking = read('for-each-ref', '--format=%(upstream:remotename)', `refs/heads/${branch}`);
  const remote =
    tracking ||
    (remotes.includes('origin') ? 'origin' : remotes.includes('upstream') ? 'upstream' : undefined);
  const ref = remote ? `refs/remotes/${remote}/${branch}` : branch;
  const args = [
    '-C',
    repoPath,
    '-c',
    'core.hooksPath=/dev/null',
    'fetch',
    '--no-tags',
    '--no-write-fetch-head',
    '--',
    remote!,
    `+refs/heads/${branch}:${ref}`,
  ];
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const options = {
    env: { ...environment, GIT_TERMINAL_PROMPT: '0' },
    timeout: 60000,
    maxBuffer: 65536,
  };
  return {
    remote,
    args,
    options,
    commit: () => read('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`),
  };
}
/** Shared by all local providers. Refresh remote refs; leave local branches and working files alone. */
export async function fetchWorktreeBase(
  repoPath: string,
  signal?: AbortSignal,
  selectedBranch?: string,
): Promise<string> {
  signal?.throwIfAborted();
  const base = observeLocalCodexSyncPhase('repository_base_resolution', () =>
    worktreeBase(repoPath, selectedBranch),
  );
  if (base.remote)
    await observeLocalCodexPhase('repository_fetch', () =>
      execFileAsync('git', base.args, { ...base.options, signal }),
    );
  signal?.throwIfAborted();
  return observeLocalCodexSyncPhase('repository_commit_resolution', base.commit);
}
function fetchWorktreeBaseSync(repoPath: string): string {
  const base = observeLocalCodexSyncPhase('repository_base_resolution', () =>
    worktreeBase(repoPath),
  );
  if (base.remote)
    observeLocalCodexSyncPhase('repository_fetch', () =>
      execFileSync('git', base.args, base.options),
    );
  return observeLocalCodexSyncPhase('repository_commit_resolution', base.commit);
}

/** Worktrees live inside each repo at .claude/worktrees/<sessionId>. */
function worktreesDir(baseRepo: string): string {
  return join(baseRepo, '.claude', 'worktrees');
}

/**
 * Parse creation age from a worktree directory name (YYYY-MM-DD-<hex> format).
 * Accepts 6–12 hex chars after the date (generateWtId produces 12).
 * Returns age in milliseconds, or null if the name doesn't match the convention.
 */
export function parseWorktreeAge(entry: string): number | null {
  const match = entry.match(/^(\d{4})-(\d{2})-(\d{2})-[a-f0-9]{6,12}$/);
  if (!match) return null;
  const [, year, month, day] = match;
  const created = new Date(`${year}-${month}-${day}T00:00:00Z`);
  if (isNaN(created.getTime())) return null;
  // Reject impossible dates that Date normalizes (e.g. Feb 31 → Mar 3)
  if (created.getUTCMonth() + 1 !== Number(month) || created.getUTCDate() !== Number(day)) {
    return null;
  }
  const age = Date.now() - created.getTime();
  if (age < 0) return null;
  return age;
}

export interface SafeLocalWorktreeFilesystem {
  mkdir(path: string): Promise<void>;
  git(
    args: string[],
    environment: Record<string, string>,
    scratch?: string,
  ): Promise<{ stdout: string; stderr: string }>;
}

export interface CreateWorktreeOptions {
  dir?: string;
  branch?: string;
  prefix?: '.claude' | '.cursor';
  /** Git ref to branch from. Defaults to the repo's default branch (detected dynamically, falls back to 'main'). */
  startPoint?: string;
  /** Existing arbitrary repositories may supply content, never executable Git
   * configuration during allocation. Requires an explicit, already pinned ref. */
  safeLocalPreparation?: boolean;
  /** The SDK's writable destination is adversarial throughout each subprocess. */
  safeLocalFilesystem?: SafeLocalWorktreeFilesystem;
  /** Private current operation fence, used only by the safe arbitrary-source route. */
  safeLocalBeforeEffect?: () => Promise<void>;
  /** An initial pending owner must never reuse an unowned directory or branch. */
  safeLocalRequireNew?: boolean;
  /** A retained completion permits reopening its checkout, never allocating another. */
  safeLocalRequireExisting?: boolean;
  abortSignal?: AbortSignal;
}

function safeLocalWorktreeGit(
  beforeEffect?: () => Promise<void>,
  signal?: AbortSignal,
  filesystem?: SafeLocalWorktreeFilesystem,
) {
  const config = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'gc.auto=0',
    '-c',
    'maintenance.auto=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'core.sparseCheckout=false',
  ];
  const options = {
    cwd: '/',
    timeout: WORKTREE_GIT_TIMEOUT_MS,
    maxBuffer: 65536,
    env: {
      PATH: '/usr/bin:/bin',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ATTR_NOSYSTEM: '1',
    },
  };
  return async (
    args: string[],
    environment: Readonly<Record<string, string>> = {},
    scratch?: string,
  ) => {
    signal?.throwIfAborted();
    await beforeEffect?.();
    signal?.throwIfAborted();
    const result = filesystem
      ? await filesystem.git(
          ['--no-replace-objects', ...config, ...args],
          { ...options.env, ...environment },
          scratch,
        )
      : await execFileAsync('git', ['--no-replace-objects', ...config, ...args], {
          ...options,
          signal,
          env: { ...options.env, ...environment },
        });
    signal?.throwIfAborted();
    await beforeEffect?.();
    return result;
  };
}

/** Register with the existing owner, then let Git materialize through a private
 * config/index view. Source filters, includes and hooks never own checkout. */
async function materializeLocalWorktree(
  git: ReturnType<typeof safeLocalWorktreeGit>,
  baseRepo: string,
  worktreePath: string,
  branch: string,
  beforeEffect?: () => Promise<void>,
) {
  const { stdout: common } = await git([
    '-C',
    baseRepo,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  const { stdout: identity } = await git(['-C', worktreePath, ...WORKTREE_IDENTITY_ARGS]);
  assertWorktreeIdentity(worktreePath, branch, identity, common);
  const linkedGitDirectory = identity.trim().split('\n')[2]!;
  const head = (await git(['-C', worktreePath, 'rev-parse', '--verify', 'HEAD'])).stdout.trim();
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head)) throw Error('Invalid local worktree HEAD');
  const format = (await git(['-C', baseRepo, 'rev-parse', '--show-object-format'])).stdout.trim();
  if (!['sha1', 'sha256'].includes(format)) throw Error('Unsupported local Git object format');
  await beforeEffect?.();
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-worktree-materialization-')));
  try {
    await git(
      [
        'init',
        '--quiet',
        '--template=',
        '--initial-branch=mitzo-materialize',
        `--object-format=${format}`,
        scratch,
      ],
      {},
      scratch,
    );
    const environment = {
      GIT_DIR: join(scratch, '.git'),
      GIT_WORK_TREE: worktreePath,
      GIT_INDEX_FILE: join(linkedGitDirectory, 'index'),
      GIT_OBJECT_DIRECTORY: join(common.trim(), 'objects'),
    };
    // Match the existing repository-source checkout pattern: only Git-generated
    // private config is loaded; .gitattributes cannot install a filter driver.
    await git(['read-tree', head], environment, scratch);
    await git(['checkout-index', '--all'], environment, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Request absolute paths so linked base checkouts and symlinked repo paths
// compare against the same Git storage, rather than their working directories.
const WORKTREE_IDENTITY_ARGS = [
  'rev-parse',
  '--show-toplevel',
  '--path-format=absolute',
  '--git-common-dir',
  '--absolute-git-dir',
  '--symbolic-full-name',
  'HEAD',
];

function assertWorktreeIdentity(
  worktreePath: string,
  branch: string,
  identity: string,
  baseCommonDir: string,
): void {
  const fields = identity.trim().split('\n');
  const [topLevel, commonDir, gitDir, headRef] = fields;
  if (
    fields.length !== 4 ||
    realpathSync(topLevel) !== realpathSync(worktreePath) ||
    realpathSync(commonDir) !== realpathSync(baseCommonDir.trim()) ||
    realpathSync(gitDir) === realpathSync(commonDir) ||
    headRef !== `refs/heads/${branch}`
  ) {
    throw new Error(
      `Existing path is not the expected session worktree; preserved: ${worktreePath}`,
    );
  }
}

export function createWorktree(
  sessionId: string,
  baseRepo: string,
  opts?: CreateWorktreeOptions,
): string {
  const prefix = opts?.prefix ?? '.claude';
  const dir = opts?.dir ?? join(baseRepo, prefix, 'worktrees');
  mkdirSync(dir, { recursive: true });

  const worktreePath = join(dir, sessionId);
  const branch = opts?.branch ?? `${WORKTREE_BRANCH_PREFIX}${sessionId}`;

  // Validation failure is not proof that a directory is disposable. Preserve it
  // and let the caller report the failure instead of attempting destructive repair.
  if (existsSync(worktreePath)) {
    const identity = execFileSync('git', ['-C', worktreePath, ...WORKTREE_IDENTITY_ARGS], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: WORKTREE_GIT_TIMEOUT_MS,
    });
    const baseCommonDir = execFileSync(
      'git',
      ['-C', baseRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: 'pipe', timeout: WORKTREE_GIT_TIMEOUT_MS },
    );
    assertWorktreeIdentity(worktreePath, branch, identity, baseCommonDir);
    log.info(`reusing existing worktree: ${worktreePath} (${branch})`);
    return worktreePath;
  }

  // Only a new checkout allocates disk; reattaching above must stay possible.
  assertDiskSpaceForAllocation('workspace', dir);
  const startPoint = opts?.startPoint ?? fetchWorktreeBaseSync(baseRepo);
  try {
    execFileSync(
      'git',
      ['-C', baseRepo, 'worktree', 'add', '-b', branch, worktreePath, startPoint],
      { stdio: 'pipe', timeout: WORKTREE_GIT_TIMEOUT_MS },
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('already exists')) {
      // Reattach at its existing tip: it may contain unfinished session commits.
      execFileSync('git', ['-C', baseRepo, 'worktree', 'add', worktreePath, branch], {
        stdio: 'pipe',
        timeout: WORKTREE_GIT_TIMEOUT_MS,
      });
    } else {
      throw err;
    }
  }

  log.info(`created: ${worktreePath} (${branch}) from ${startPoint}`);
  return worktreePath;
}

/**
 * Async version of createWorktree — does not block the event loop.
 * Used for on-demand secondary worktree creation in the permission handler.
 */
export async function createWorktreeAsync(
  sessionId: string,
  baseRepo: string,
  opts?: CreateWorktreeOptions,
): Promise<string> {
  if (opts?.safeLocalPreparation && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(opts.startPoint ?? ''))
    throw Error('Safe local repository preparation requires a pinned source ref');
  const safeGit = opts?.safeLocalPreparation
    ? safeLocalWorktreeGit(opts.safeLocalBeforeEffect, opts.abortSignal, opts.safeLocalFilesystem)
    : undefined;
  const runGit = safeGit
    ? safeGit
    : (args: string[]) =>
        execFileAsync('git', args, { timeout: WORKTREE_GIT_TIMEOUT_MS, signal: opts?.abortSignal });
  const prefix = opts?.prefix ?? '.claude';
  const dir = opts?.dir ?? join(baseRepo, prefix, 'worktrees');
  if (safeGit) {
    opts?.abortSignal?.throwIfAborted();
    await opts?.safeLocalBeforeEffect?.();
  }
  opts?.abortSignal?.throwIfAborted();
  if (opts?.safeLocalFilesystem) await opts.safeLocalFilesystem.mkdir(dir);
  else await mkdir(dir, { recursive: true });
  opts?.abortSignal?.throwIfAborted();
  if (safeGit) {
    opts?.abortSignal?.throwIfAborted();
    await opts?.safeLocalBeforeEffect?.();
  }

  const worktreePath = join(dir, sessionId);
  const branch = opts?.branch ?? `${WORKTREE_BRANCH_PREFIX}${sessionId}`;

  if (existsSync(worktreePath)) {
    if (safeGit && opts?.safeLocalRequireNew)
      throw Error('Pending worktree destination already exists');
    const { stdout: identity } = await runGit(['-C', worktreePath, ...WORKTREE_IDENTITY_ARGS]);
    const { stdout: baseCommonDir } = await runGit([
      '-C',
      baseRepo,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    assertWorktreeIdentity(worktreePath, branch, identity, baseCommonDir);
    log.info(`reusing existing worktree: ${worktreePath} (${branch})`);
    return worktreePath;
  }

  if (safeGit && opts?.safeLocalRequireExisting)
    throw Error('Completed worktree is missing; preserve its original completion history');

  // Only a new checkout allocates disk; reattaching above must stay possible.
  assertDiskSpaceForAllocation('workspace', dir);
  const startPoint = opts?.startPoint ?? (await fetchWorktreeBase(baseRepo, opts?.abortSignal));
  const checkout = safeGit ? ['--no-checkout'] : [];
  if (safeGit && opts?.safeLocalRequireNew) {
    const { stdout: common } = await runGit([
      '-C',
      baseRepo,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    if (existsSync(join(common.trim(), 'worktrees', sessionId)))
      throw Error('Pending worktree administration already exists');
    const existing = await runGit([
      '-C',
      baseRepo,
      'for-each-ref',
      '--format=%(refname)',
      `refs/heads/${branch}`,
    ]);
    if (existing.stdout.trim()) throw Error('Pending worktree branch already exists');
  }
  try {
    await runGit([
      '-C',
      baseRepo,
      'worktree',
      'add',
      ...checkout,
      '-b',
      branch,
      worktreePath,
      startPoint,
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (!(safeGit && opts?.safeLocalRequireNew) && message.includes('already exists')) {
      // Reattach at its existing tip: it may contain unfinished session commits.
      await runGit(['-C', baseRepo, 'worktree', 'add', ...checkout, worktreePath, branch]);
    } else {
      throw err;
    }
  }

  if (safeGit)
    await materializeLocalWorktree(
      safeGit,
      baseRepo,
      worktreePath,
      branch,
      opts?.safeLocalBeforeEffect,
    );

  log.info(`created: ${worktreePath} (${branch}) from ${startPoint}`);
  return worktreePath;
}

/**
 * Scan disk for existing worktrees matching a session ID across all configured repos.
 * Used on resume to rebuild session.worktreePaths after server restart.
 * Checks both .claude/worktrees/ and .cursor/worktrees/ prefixes.
 */
export function discoverSessionWorktrees(
  wtId: string,
  primaryRepo: string,
  secondaryRepos: Record<string, string>,
): Map<string, { path: string; wtId: string }> {
  const result = new Map<string, { path: string; wtId: string }>();
  const prefixes = ['.claude', '.cursor'] as const;

  const allRepos: Array<[string, string]> = [['primary', primaryRepo]];
  for (const [name, repoPath] of Object.entries(secondaryRepos)) {
    // Skip secondary repos that resolve to the same path as the primary —
    // otherwise both "primary" and "mgmt" map to the same worktree, and
    // cleanupSessionWorktrees removes the primary thinking it's a secondary.
    if (resolve(repoPath) === resolve(primaryRepo)) continue;
    allRepos.push([name, repoPath]);
  }

  for (const [name, repoPath] of allRepos) {
    for (const prefix of prefixes) {
      const candidate = join(repoPath, prefix, 'worktrees', wtId);
      if (existsSync(candidate)) {
        result.set(name, { path: candidate, wtId });
        break;
      }
    }
  }

  return result;
}

/**
 * Create symlinks for runtime directories (e.g. .venv, node_modules) from the
 * source repo into a worktree. Opt-in escape hatch for CWD-relative tool
 * resolution. Symlinked dirs are shared mutable state across sessions.
 *
 * Idempotent: skips dirs that don't exist in the source, and handles
 * already-existing symlinks (e.g. on resume).
 */
export function symlinkRuntimeDirs(repoPath: string, worktreePath: string, dirs: string[]): void {
  for (const dir of dirs) {
    const source = join(repoPath, dir);
    const target = join(worktreePath, dir);

    if (!existsSync(source)) continue;

    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink()) {
        const existing = readlinkSync(target);
        if (existing === source) continue;
        log.warn('replacing stale runtime symlink', { dir, existing, expected: source });
        unlinkSync(target);
      }
    } catch {
      // target doesn't exist — proceed to create
    }

    try {
      symlinkSync(source, target);
      log.info('runtime symlink created', { dir, source, target });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('EEXIST')) continue;
      log.warn('failed to create runtime symlink', { dir, source, target, error: message });
    }
  }
}

/**
 * Create worktrees for the primary repo and all configured secondary repos.
 * All worktrees share the same session ID and branch name.
 * Returns a map of repo name → { path, branch }.
 */
export function createSessionWorktrees(
  sessionId: string,
  primaryRepo: string,
  secondaryRepos: Record<string, string>,
  opts?: { prefix?: '.claude' | '.cursor' },
): Record<string, { path: string; branch: string }> {
  const branch = `${WORKTREE_BRANCH_PREFIX}${sessionId}`;
  const prefix = opts?.prefix ?? '.claude';
  const results: Record<string, { path: string; branch: string }> = {};

  const primaryPath = createWorktree(sessionId, primaryRepo, { branch, prefix });
  results.primary = { path: primaryPath, branch };

  for (const [name, repoPath] of Object.entries(secondaryRepos)) {
    try {
      const path = createWorktree(sessionId, repoPath, { branch, prefix });
      results[name] = { path, branch };
    } catch (err: unknown) {
      log.warn('secondary worktree creation failed', {
        repo: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

/**
 * Remove a worktree directory. Branches are preserved — they persist for PRs
 * and are cleaned up separately by pruning logic.
 */
export function removeWorktree(sessionId: string, baseRepo: string): boolean {
  const worktreePath = join(worktreesDir(baseRepo), sessionId);
  try {
    // Normal Git refusal is final. Force deletion and unrelated prune operations
    // cannot establish ownership or preserve unpublished/ignored task data.
    execFileSync('git', ['-C', baseRepo, 'worktree', 'remove', worktreePath], {
      stdio: 'pipe',
      timeout: WORKTREE_REMOVE_TIMEOUT_MS,
    });
  } catch (error: unknown) {
    log.warn('worktree removal refused; preserving path and administration', {
      path: worktreePath,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return false;
  }
  return !existsSync(worktreePath);
}

export function getWorktreePath(sessionId: string, baseRepo: string): string | null {
  const worktreePath = join(worktreesDir(baseRepo), sessionId);
  return existsSync(worktreePath) ? worktreePath : null;
}

/**
 * Check if a worktree has uncommitted changes (modified, staged, or untracked files).
 */
/**
 * Check if a worktree has uncommitted changes (modified, staged, or untracked files).
 * Returns the porcelain output if dirty, empty string if clean, or a sentinel
 * error message if git status itself fails (so we don't delete potentially dirty worktrees).
 */
export function hasUncommittedWork(
  worktreePath: string,
  options?: { readOnly?: boolean },
): string | null {
  try {
    const output = execFileSync(
      'git',
      [
        '-C',
        worktreePath,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'status',
        '--porcelain',
        '--ignore-submodules=all',
      ],
      {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: WORKTREE_GIT_TIMEOUT_MS,
        env: options?.readOnly ? { ...process.env, GIT_OPTIONAL_LOCKS: '0' } : process.env,
      },
    ).trim();
    return output || null;
  } catch (err: unknown) {
    // Treat git failure as dirty — better to skip than to delete potentially dirty work
    const message = err instanceof Error ? err.message : 'unknown';
    log.warn('git status failed on worktree, treating as dirty', {
      path: worktreePath,
      error: message,
    });
    return `[git status failed: ${message}]`;
  }
}

/**
 * Async version of hasUncommittedWork — does not block the event loop.
 * Used by SessionOverviewEmitter's background refresh loop.
 */
export async function hasUncommittedWorkAsync(worktreePath: string): Promise<string | null> {
  try {
    if (!(await statAsync(worktreePath)).isDirectory()) return '[not a local Git directory]';
    let directory = resolve(worktreePath);
    for (;;) {
      try {
        const git = await statAsync(join(directory, '.git'));
        if (git.isFile() || git.isDirectory()) break;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      const parent = dirname(directory);
      if (parent === directory) return '[not a local Git repository]';
      directory = parent;
    }
    const { stdout } = await execFileAsync(
      'git',
      [
        '-C',
        worktreePath,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'status',
        '--porcelain',
        '--ignore-submodules=all',
      ],
      {
        encoding: 'utf-8',
        timeout: WORKTREE_GIT_TIMEOUT_MS,
      },
    );
    const output = stdout.trim();
    return output || null;
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT')
      return '[local Git directory unavailable]';
    const message = err instanceof Error ? err.message : 'unknown';
    log.warn('Local Git status unavailable', {
      path: worktreePath,
      error: message,
    });
    return `[git status failed: ${message}]`;
  }
}

/** Legacy inventory only. Age/status never grants retirement authority here;
 * reclamation is owned by the disk retention policy (disk-retention.ts). */
export interface WorktreeCleanupSummary {
  policy: WorktreeCleanupPolicy;
  scanned: number;
  eligible: number;
  protected: number;
  protectedActive: number;
  protectedRecent: number;
  dirty: number;
  unknown: number;
  wouldRemove: number;
  removed: number;
}

export function cleanupStaleWorktrees(
  baseRepo: string,
  _inboxDir?: string,
  activeSessionIds?: ReadonlySet<string>,
  requestedPolicy: WorktreeCleanupPolicy = 'report',
): WorktreeCleanupSummary {
  const summary: WorktreeCleanupSummary = {
    policy: 'report',
    scanned: 0,
    eligible: 0,
    protected: 0,
    protectedActive: 0,
    protectedRecent: 0,
    dirty: 0,
    unknown: 0,
    wouldRemove: 0,
    removed: 0,
  };
  const now = Date.now();
  const cutoff = WORKTREE_STALE_HOURS * 60 * 60 * 1000;
  for (const prefix of ['.claude', '.cursor']) {
    const dir = join(baseRepo, prefix, 'worktrees');
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      summary.scanned++;
      if (activeSessionIds?.has(entry)) {
        summary.protected++;
        summary.protectedActive++;
        continue;
      }
      const fullPath = join(dir, entry);
      try {
        const info = lstatSync(fullPath);
        if (!info.isDirectory() || info.isSymbolicLink()) {
          summary.protected++;
          summary.unknown++;
          continue;
        }
        const nameAge = parseWorktreeAge(entry);
        const mtimeAge = now - info.mtimeMs;
        const isStale =
          nameAge !== null ? nameAge > cutoff && mtimeAge > cutoff : mtimeAge > cutoff;
        if (!isStale) {
          summary.protected++;
          summary.protectedRecent++;
          continue;
        }
        summary.eligible++;
        // Directory inventory cannot execute repository Git: even status can
        // run configured clean/process filters. Age alone says nothing about
        // edits, ignored files, unpublished commits or retained provider cwd.
        summary.unknown++;
        summary.protected++;
      } catch (error: unknown) {
        summary.unknown++;
        summary.protected++;
        log.warn('failed to inventory worktree; preserving allocation', {
          repo: baseRepo,
          entry,
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
  }
  log.info('worktree inventory summary', { repo: baseRepo, requestedPolicy, ...summary });
  return summary;
}

/**
 * Count worktrees in a repo's .claude/worktrees/ directory.
 * Used for inventory logging at startup and periodic health checks.
 */
export function countWorktrees(baseRepo: string): number {
  const dir = worktreesDir(baseRepo);
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir).filter((e) => {
      try {
        return statSync(join(dir, e)).isDirectory();
      } catch {
        return false;
      }
    }).length;
  } catch {
    return 0;
  }
}

/** Also check legacy -sessions/ sibling dir for backward compat. */
function legacySessionsDir(baseRepo: string): string {
  return `${baseRepo}-sessions`;
}

export function listWorktrees(
  baseRepo: string,
): Array<{ name: string; path: string; age: string }> {
  const results: Array<{ name: string; path: string; age: string }> = [];
  const now = Date.now();

  // Check new location (.claude/worktrees/)
  const dir = worktreesDir(baseRepo);
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      try {
        const nameAge = parseWorktreeAge(entry);
        const ageMs = nameAge ?? now - statSync(fullPath).mtimeMs;
        const hours = Math.floor(ageMs / 3_600_000);
        results.push({ name: entry, path: fullPath, age: hours < 1 ? '<1h' : `${hours}h` });
      } catch {
        results.push({ name: entry, path: fullPath, age: 'unknown' });
      }
    }
  }

  // Check legacy location (<repo>-sessions/)
  const legacyDir = legacySessionsDir(baseRepo);
  if (existsSync(legacyDir)) {
    for (const entry of readdirSync(legacyDir)) {
      if (!entry.startsWith('session-')) continue;
      const fullPath = join(legacyDir, entry);
      try {
        const stat = statSync(fullPath);
        const hours = Math.floor((now - stat.mtimeMs) / 3_600_000);
        results.push({
          name: `${entry} (legacy)`,
          path: fullPath,
          age: hours < 1 ? '<1h' : `${hours}h`,
        });
      } catch {
        results.push({ name: `${entry} (legacy)`, path: fullPath, age: 'unknown' });
      }
    }
  }

  return results;
}
