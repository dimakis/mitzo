import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { measureBucket } from './disk-guard.js';
import {
  ALLOWED_GIT_CONFIG,
  SAFE_GIT_OPTIONS,
  isPublishedRemoteUrl,
} from '../scripts/lib/git-safe-config.mjs';
import { findForeignEntry } from '../scripts/lib/tagged-output.mjs';
import { createLogger, type Logger } from './logger.js';
import { BUILD_CACHE_DIRECTORIES } from './workspace-build-caches.js';

const log = createLogger('workspace-retirement');

/** Retirement of a Git workspace without byte-copying it.
 *
 * A clean workspace whose commits are all reachable from a published (network)
 * remote is deleted outright. Otherwise only what cannot be regenerated is kept:
 * a bundle of the unpushed commits, a binary patch of tracked and untracked
 * changes, and a tar of meaningful ignored files. Regenerable caches
 * (node_modules, toolchains, build caches) are never archived. Nested clones
 * inside the workspace are treated the same way, recursively.
 *
 * Git is run with hooks and fsmonitor disabled, without lazy fetches, and only
 * for repositories whose local config contains no keys that could execute a
 * program (filters, textconv, includes and so on); anything else is refused and
 * the workspace is retained.
 */

export class GitRetirementError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GitRetirementError';
  }
}

/** Regenerable directory names skipped anywhere in a workspace. */
export const REGENERABLE_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'test-results',
  'playwright-report',
  'coverage',
  '.vite',
  '.turbo',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);
/** Regenerable children of the per-workspace `.mitzo-devtools` directory,
 * including the build caches cloned from the host store (workspace-build-caches.ts). */
export const REGENERABLE_DEVTOOLS: ReadonlySet<string> = new Set([
  'tmp',
  'cache',
  'node-gyp',
  'browsers',
  'toolchains',
  'prefix',
  ...BUILD_CACHE_DIRECTORIES,
]);
const IGNORED_FILE_NAMES = new Set(['.DS_Store']);
const MAX_IGNORED_BYTES = 256 * 1024 * 1024;
const MAX_IGNORED_FILES = 20_000;
const MAX_PATCH_BYTES = 256 * 1024 * 1024;
const MAX_NESTING = 3;
const GIT_TIMEOUT_MS = 120_000;

/** The subset of `paths` (relative to `repository`) that Git ignores. Tracked
 * paths are never reported, even when an ignore pattern matches them. */
export async function gitIgnoredDirectories(
  repository: string,
  paths: readonly string[],
): Promise<string[]> {
  if (!paths.length) return [];
  const { stdout } = await git(repository, ['check-ignore', '--stdin', '-z'], {
    input: paths.join('\0') + '\0',
    allowExit: [1],
  });
  const ignored = new Set(stdout.split('\0').filter(Boolean));
  return paths.filter((path) => ignored.has(path));
}

export { isPublishedRemoteUrl };

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    ...extra,
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'])
    delete env[key];
  if (!extra.GIT_INDEX_FILE) delete env.GIT_INDEX_FILE;
  return env;
}

function git(
  cwd: string,
  args: string[],
  options: { env?: Record<string, string>; input?: string; allowExit?: number[] } = {},
): Promise<{ stdout: string; code: number }> {
  return new Promise((done, fail) => {
    const child = execFile(
      'git',
      ['-C', cwd, ...SAFE_GIT_OPTIONS, ...args],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS,
        env: gitEnv(options.env),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code as number)
            : error
              ? -1
              : 0;
        if (!error || options.allowExit?.includes(code)) return done({ stdout, code });
        fail(
          new GitRetirementError(
            'git_command_failed',
            `git ${args[0]} failed: ${stderr.trim().split('\n').at(-1) ?? 'unknown error'}`,
          ),
        );
      },
    );
    // Git may exit before reading stdin; that EPIPE is expected and its exit
    // status (handled above) decides the outcome. Any other stdin error fails.
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE')
        fail(new GitRetirementError('git_stdin_failed', `git ${args[0]} stdin failed`));
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/** Stream a Git command's stdout to a file, bounded by `maxBytes`. */
async function gitToFile(
  cwd: string,
  args: string[],
  file: string,
  env: Record<string, string>,
  maxBytes: number,
): Promise<number> {
  const handle = await open(file, 'wx', 0o600);
  try {
    return await new Promise<number>((done, fail) => {
      const child = spawn('git', ['-C', cwd, ...SAFE_GIT_OPTIONS, ...args], {
        env: gitEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: GIT_TIMEOUT_MS,
      });
      let bytes = 0;
      let stderr = '';
      let chain = Promise.resolve();
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          child.kill();
          return;
        }
        chain = chain.then(() => handle.write(chunk).then(() => undefined));
      });
      child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-2000)));
      child.on('error', fail);
      child.on('close', (code) => {
        void chain.then(() => {
          if (bytes > maxBytes)
            return fail(
              new GitRetirementError(
                'patch_too_large',
                'Uncommitted changes are too large to keep as a patch',
              ),
            );
          if (code !== 0)
            return fail(
              new GitRetirementError(
                'git_command_failed',
                `git ${args[0]} failed: ${stderr.trim().split('\n').at(-1) ?? 'unknown error'}`,
              ),
            );
          done(bytes);
        }, fail);
      });
    });
  } finally {
    await handle.close();
  }
}

async function exists(path: string) {
  return !!(await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }));
}

/** Give the owner write access to every directory of a tree about to be deleted.
 * Links are never followed. */
async function unlockTree(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory()) return;
  const { mode } = info;
  if ((mode & 0o700) !== 0o700) await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await unlockTree(join(directory, entry.name));
}

/** Delete a tree. Package stores and dependency clones hold read-only
 * directories, so on EACCES the tree's own directories are made writable and
 * the delete is retried once. */
export async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
    await unlockTree(path);
    await rm(path, { recursive: true, force: true });
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** First line of a valid `CACHEDIR.TAG` (Cache Directory Tagging Specification,
 * https://bford.info/cachedir/). Cargo writes one into every target directory. */
const CACHEDIR_TAG_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';
const CACHEDIR_TAG_MAX_BYTES = 4096;
/** Directory entries read while proving a tagged directory holds no Git
 * checkout. A mitzo-core target/ has a few thousand; past the bound the
 * directory is not treated as a cache. */
const TAGGED_SCAN_LIMIT = 200_000;

/** The first `.git` (directory, or file of a linked worktree) at or below
 * `directory`, without following symlinks. Past the bound it is undecided, and
 * the entry reached is returned: nothing is proven then. */
async function findGitMetadata(directory: string): Promise<string | undefined> {
  let visited = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        // Removed during the scan (a build cleaning up): nothing left to protect.
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      if (++visited > TAGGED_SCAN_LIMIT || entry.name === '.git') return join(current, entry.name);
      if (entry.isDirectory()) pending.push(join(current, entry.name));
    }
  }
  return undefined;
}

/** Whether a directory is regenerable output its build tool tagged, such as
 * Cargo's `target/`. Callers still require Git to ignore it before treating it as
 * a cache. A missing or invalid tag is not a cache, nor is a tagged directory
 * that holds a Git checkout anywhere inside it, or a file its tool did not write
 * (`checkout`, `foreign`: the first one found). Either may be the only copy of some work, and
 * Git does not report it, so inspection walks the directory like other ignored
 * data. Other read failures throw, so the caller's decision fails visibly. */
export async function inspectTaggedDirectory(
  directory: string,
): Promise<{ regenerable: boolean; foreign?: string; checkout?: string }> {
  const tag = join(directory, 'CACHEDIR.TAG');
  let info;
  try {
    info = await lstat(tag);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { regenerable: false };
    throw error;
  }
  if (
    !info.isFile() ||
    info.size > CACHEDIR_TAG_MAX_BYTES ||
    !(await readFile(tag, 'utf8')).startsWith(CACHEDIR_TAG_SIGNATURE)
  )
    return { regenerable: false };
  const checkout = await findGitMetadata(directory);
  if (checkout) return { regenerable: false, checkout };
  const foreign = await findForeignEntry(directory);
  return foreign ? { regenerable: false, foreign } : { regenerable: true };
}

export const isTaggedCacheDirectory = async (directory: string): Promise<boolean> =>
  (await inspectTaggedDirectory(directory)).regenerable;

function isRegenerable(relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean);
  const name = parts.at(-1) ?? '';
  return (
    REGENERABLE_DIRECTORY_NAMES.has(name) ||
    (parts.at(-2) === '.mitzo-devtools' && REGENERABLE_DEVTOOLS.has(name))
  );
}
/** The first Git checkout in a directory that is a cache by name (`coverage`):
 * it may be unpublished work. Not looked for in `node_modules`, which npm itself
 * replaces, nor in Mitzo's own `.mitzo-devtools`, where tests keep fixtures. */
export async function findCheckoutInCache(directory: string): Promise<string | undefined> {
  const name = basename(directory);
  return name === 'node_modules' || !REGENERABLE_DIRECTORY_NAMES.has(name)
    ? undefined
    : findGitMetadata(directory);
}
/** The regenerable directory containing `relativePath`, if any. */
function regenerablePrefix(relativePath: string): string | undefined {
  const parts = relativePath.split('/').filter(Boolean);
  for (let end = 1; end < parts.length; end++) {
    const prefix = parts.slice(0, end).join('/');
    if (isRegenerable(prefix)) return prefix;
  }
  return undefined;
}

export interface GitWorkspaceInspection {
  directory: string;
  /** Path relative to the retired root, for nested clones. */
  path: string;
  kind: 'linked' | 'independent';
  gitDirectory: string;
  commonDirectory: string;
  head: string | null;
  branch: string | null;
  remotes: Record<string, string>;
  refs: Record<string, string>;
  bundleRefs: string[];
  publishedOids: string[];
  unpushedCommits: number;
  /** HEAD is on a published default branch and nothing local would be lost. */
  merged: boolean;
  dirty: boolean;
  nestedPaths: string[];
  /** Untracked but regenerable directories, excluded from the patch. */
  cachePaths: string[];
  ignoredFiles: string[];
  ignoredBytes: number;
  nested: GitWorkspaceInspection[];
  fingerprint: string;
  cleanAndPushed: boolean;
  refusal?: { code: string; detail: string };
}

function refusal(
  base: Partial<GitWorkspaceInspection> & { directory: string; path: string },
  code: string,
  detail: string,
): GitWorkspaceInspection {
  return {
    kind: 'independent',
    gitDirectory: '',
    commonDirectory: '',
    head: null,
    branch: null,
    remotes: {},
    refs: {},
    bundleRefs: [],
    publishedOids: [],
    unpushedCommits: 0,
    merged: false,
    dirty: false,
    nestedPaths: [],
    cachePaths: [],
    ignoredFiles: [],
    ignoredBytes: 0,
    nested: [],
    fingerprint: '',
    ...base,
    cleanAndPushed: false,
    refusal: { code, detail },
  };
}

export interface GitInspectionOptions {
  path?: string;
  depth?: number;
  /** The directory being retired; worktrees inside it go with the repository. */
  root?: string;
  /** Linked worktrees the caller retires before this repository. */
  allowWorktrees?: ReadonlySet<string>;
}

const MAX_ALTERNATE_DEPTH = 5; // Git ignores alternates nested deeper than this.
const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
};

/** Git's C-style quoting (`"a\"b\303\251"`), used for unusual bytes in paths.
 * Undefined when malformed. */
function unquoteC(line: string): string | undefined {
  const bytes: number[] = [];
  for (let index = 1; index < line.length; index++) {
    const char = line[index];
    if (char === '"') return index === line.length - 1 ? Buffer.from(bytes).toString() : undefined;
    if (char !== '\\') {
      bytes.push(...Buffer.from(char));
      continue;
    }
    const next = line[++index];
    const octal = line.slice(index, index + 3);
    if (/^[0-3][0-7]{2}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      index += 2;
    } else if (next in C_ESCAPES) bytes.push(C_ESCAPES[next]);
    else return undefined;
  }
  return undefined;
}

/** The first object directory reachable through `objects/info/alternates`
 * (followed transitively, as Git does) that does not exist. Objects borrowed
 * from it are gone, so Git reports them as bad. */
async function findMissingAlternate(
  objects: string,
  depth = 0,
  seen = new Set<string>(),
): Promise<string | undefined> {
  if (depth > MAX_ALTERNATE_DEPTH || seen.has(objects)) return undefined;
  seen.add(objects);
  const list = await readFile(join(objects, 'info', 'alternates'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    },
  );
  for (const raw of list.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const entry = line.startsWith('"') ? unquoteC(line) : line;
    const path = resolve(objects, entry ?? line);
    if (entry === undefined || !(await stat(path).catch(() => undefined))?.isDirectory())
      return path;
    const missing = await findMissingAlternate(path, depth + 1, seen);
    if (missing) return missing;
  }
  return undefined;
}

/** Read-only inspection. Never writes to the repository (optional locks off). */
export async function inspectGitWorkspace(
  directory: string,
  options: GitInspectionOptions = {},
): Promise<GitWorkspaceInspection> {
  const path = options.path ?? '';
  const depth = options.depth ?? 0;
  const root = options.root ?? directory;
  const base = { directory, path };
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    return refusal(base, 'workspace_path_invalid', 'Workspace path must be canonical');
  const info = await lstat(directory).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink() || (await realpath(directory)) !== directory)
    return refusal(
      base,
      'workspace_identity_unavailable',
      'Workspace is not a canonical directory',
    );
  const dotGit = await lstat(join(directory, '.git')).catch(() => undefined);
  if (!dotGit || dotGit.isSymbolicLink() || !(dotGit.isFile() || dotGit.isDirectory()))
    return refusal(base, 'not_a_git_workspace', 'Workspace has no Git metadata');
  if (depth > MAX_NESTING)
    return refusal(base, 'nesting_too_deep', 'Nested clones are deeper than supported');
  if (await exists(join(directory, '.gitmodules')))
    return refusal(base, 'submodules_unsupported', 'Workspaces with submodules are retained');

  const [gitDir, commonDir] = (
    await git(directory, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
  ).stdout
    .trim()
    .split('\n');
  const kind = gitDir === commonDir ? 'independent' : 'linked';
  if (dotGit.isFile() && kind === 'independent')
    return refusal(base, 'external_git_directory', 'Workspace Git directory is external');
  if (kind === 'linked' && (await exists(join(gitDir, 'locked'))))
    return refusal(base, 'worktree_locked', 'Locked worktrees are retained');
  const missingAlternate = await findMissingAlternate(join(commonDir, 'objects'));
  if (missingAlternate)
    return refusal(
      { ...base, kind, gitDirectory: gitDir, commonDirectory: commonDir },
      'alternates_missing',
      `Object alternates point at a missing directory: ${missingAlternate}`,
    );

  const configKeys = new Set(
    (
      await git(directory, ['config', '--local', '--list', '--name-only'], { allowExit: [1] })
    ).stdout
      .split('\n')
      .filter(Boolean)
      .map((key) => key.toLowerCase()),
  );
  // Git exits 128 listing per-worktree config when the worktree has none.
  if (
    configKeys.has('extensions.worktreeconfig') &&
    (await exists(join(gitDir, 'config.worktree')))
  )
    for (const key of (
      await git(directory, ['config', '--worktree', '--list', '--name-only'], { allowExit: [1] })
    ).stdout.split('\n'))
      if (key) configKeys.add(key.toLowerCase());
  const unsafe = [...configKeys].filter(
    (key) => !ALLOWED_GIT_CONFIG.some((pattern) => pattern.test(key)),
  );
  if (unsafe.length || [...configKeys].some((key) => key.startsWith('submodule.')))
    return refusal(
      { ...base, kind, gitDirectory: gitDir, commonDirectory: commonDir },
      unsafe.length ? 'git_config_not_allowlisted' : 'submodules_unsupported',
      `Repository config keys require review: ${unsafe.slice(0, 5).join(', ')}`,
    );

  // Deleting a repository breaks every worktree linked to it, so one that is in
  // use outside the retired directory keeps its repository.
  if (kind === 'independent')
    for (const line of (
      await git(directory, ['worktree', 'list', '--porcelain', '-z'])
    ).stdout.split('\0')) {
      const worktree = line.startsWith('worktree ') ? line.slice('worktree '.length) : undefined;
      if (
        worktree &&
        worktree !== root &&
        !worktree.startsWith(root + sep) &&
        !options.allowWorktrees?.has(worktree) &&
        (await exists(join(worktree, '.git')))
      )
        return refusal(
          { ...base, kind, gitDirectory: gitDir, commonDirectory: commonDir },
          'linked_worktrees_elsewhere',
          `Repository owns a worktree outside the retired directory: ${worktree}`,
        );
    }

  const head =
    (
      await git(directory, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { allowExit: [1] })
    ).stdout.trim() || null;
  const branch =
    (
      await git(directory, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowExit: [1] })
    ).stdout.trim() || null;
  const remotes: Record<string, string> = {};
  for (const name of (await git(directory, ['remote'])).stdout.split('\n').filter(Boolean)) {
    const url = (
      await git(directory, ['config', '--get', `remote.${name}.url`], { allowExit: [1] })
    ).stdout.trim();
    if (url) remotes[name] = url;
  }
  const refs: Record<string, string> = {};
  for (const line of (
    await git(directory, ['for-each-ref', '--format=%(objectname) %(refname)'])
  ).stdout.split('\n')) {
    const at = line.indexOf(' ');
    if (at > 0) refs[line.slice(at + 1)] = line.slice(0, at);
  }
  const published = Object.entries(remotes)
    .filter(([, url]) => isPublishedRemoteUrl(url))
    .map(([name]) => name);
  // Only a published remote's default branch counts as durable: feature branches
  // are deleted after squash merges or force-pushed, and remote-tracking refs can
  // be stale. Commits not on a default branch are always bundled.
  const defaultBranches: string[] = [];
  for (const remote of published) {
    const symbolic = (
      await git(directory, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`], {
        allowExit: [1],
      })
    ).stdout.trim();
    const found = [symbolic, `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`].find(
      (ref) => ref && refs[ref],
    );
    if (found) defaultBranches.push(found);
  }
  const publishedOids = [...new Set(defaultBranches.map((ref) => refs[ref]))];
  const bundleRefs =
    kind === 'linked'
      ? head
        ? ['HEAD']
        : []
      : [
          ...Object.keys(refs).filter((name) =>
            /^refs\/(heads|tags|notes)\/|^refs\/stash$/.test(name),
          ),
          ...(head && !branch ? ['HEAD'] : []),
        ];
  const unpushedCommits = bundleRefs.length
    ? Number(
        (
          await git(directory, ['rev-list', '--count', '--stdin'], {
            input: [...bundleRefs, ...publishedOids.map((oid) => `^${oid}`)].join('\n') + '\n',
          })
        ).stdout.trim(),
      )
    : 0;

  let headOnDefaultBranch = false;
  if (head)
    for (const ref of defaultBranches)
      if (
        (await git(directory, ['merge-base', '--is-ancestor', 'HEAD', ref], { allowExit: [1] }))
          .code === 0
      ) {
        headOnDefaultBranch = true;
        break;
      }

  const status = (
    await git(directory, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
      '--ignore-submodules=all',
    ])
  ).stdout;
  const tokens = status.split('\0').filter(Boolean);
  let dirty = false;
  const nestedPaths: string[] = [];
  const cachePaths: string[] = [];
  const ignoredFiles: string[] = [];
  const fingerprintFiles: string[] = [];
  let ignoredBytes = 0;
  let foreign: string | undefined;
  const statFingerprint = async (relativePath: string) => {
    const info = await lstat(join(directory, relativePath)).catch(() => undefined);
    fingerprintFiles.push(
      `${relativePath}:${info ? `${info.size}:${info.mtimeMs}:${info.ino}` : 'missing'}`,
    );
    return info;
  };
  const walkIgnored = async (relativePath: string, mixed: boolean): Promise<void> => {
    const entries = await readdir(join(directory, relativePath), { withFileTypes: true });
    for (const entry of entries) {
      const child = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      await visitIgnored(
        child,
        entry.isDirectory(),
        entry.isFile() || entry.isSymbolicLink(),
        mixed,
      );
    }
  };
  /** `mixed`: inside build output that holds anything its tool did not write, where
   * a name such as `coverage` proves nothing. */
  const visitIgnored = async (
    relativePath: string,
    isDirectory: boolean,
    isData: boolean,
    mixed = false,
  ) => {
    if (
      !mixed &&
      isRegenerable(relativePath) &&
      !(isDirectory && (await findCheckoutInCache(join(directory, relativePath))))
    )
      return;
    const name = relativePath.split('/').at(-1)!;
    if (isDirectory) {
      // Tagged build output (Cargo's target/) is regenerated, never archived.
      const tagged = await inspectTaggedDirectory(join(directory, relativePath));
      if (tagged.regenerable) return;
      foreign ??= tagged.foreign && relative(directory, tagged.foreign);
      if (await exists(join(directory, relativePath, '.git'))) nestedPaths.push(relativePath);
      else await walkIgnored(relativePath, mixed || !!(tagged.foreign ?? tagged.checkout));
      return;
    }
    if (!isData || IGNORED_FILE_NAMES.has(name)) return;
    const info = await statFingerprint(relativePath);
    ignoredFiles.push(relativePath);
    ignoredBytes += info?.size ?? 0;
    if (ignoredFiles.length > MAX_IGNORED_FILES || ignoredBytes > MAX_IGNORED_BYTES)
      throw new GitRetirementError(
        'ignored_data_too_large',
        'Ignored files that are not regenerable caches exceed the retirement limit' +
          (foreign ? `; build output holds a file its tool did not write: ${foreign}` : ''),
      );
  };
  try {
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const code = token.slice(0, 2);
      const entry = token.slice(3);
      if (code[0] === 'R' || code[0] === 'C') index++;
      if (code === '!!') {
        const isDirectory = entry.endsWith('/');
        const relativePath = isDirectory ? entry.slice(0, -1) : entry;
        const info = isDirectory ? undefined : await lstat(join(directory, relativePath));
        await visitIgnored(
          relativePath,
          isDirectory,
          !!info && (info.isFile() || info.isSymbolicLink()),
        );
      } else if (code === '??' && entry.endsWith('/')) {
        nestedPaths.push(entry.slice(0, -1));
      } else if (code === '??' && regenerablePrefix(entry)) {
        // An unignored cache (for example .mitzo-devtools/cache) is still a cache.
        const prefix = regenerablePrefix(entry)!;
        if (!cachePaths.includes(prefix)) cachePaths.push(prefix);
      } else {
        dirty = true;
        await statFingerprint(entry);
      }
    }
  } catch (error) {
    if (error instanceof GitRetirementError)
      return refusal(
        { ...base, kind, gitDirectory: gitDir, commonDirectory: commonDir },
        error.code,
        error.message,
      );
    throw error;
  }

  const nested: GitWorkspaceInspection[] = [];
  for (const nestedPath of nestedPaths) {
    const inspection = await inspectGitWorkspace(join(directory, ...nestedPath.split('/')), {
      path: path ? `${path}/${nestedPath}` : nestedPath,
      depth: depth + 1,
      root,
      allowWorktrees: options.allowWorktrees,
    });
    nested.push(inspection);
  }
  const nestedRefusal = nested.find((inspection) => inspection.refusal);
  const cleanAndPushed =
    !dirty &&
    unpushedCommits === 0 &&
    ignoredFiles.length === 0 &&
    nested.every((child) => child.cleanAndPushed);
  // Only refs this workspace owns: a linked worktree shares the common
  // repository's refs, which other sessions and fetches update constantly.
  const owned = new Set([...bundleRefs, ...(branch ? [`refs/heads/${branch}`] : [])]);
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        head,
        branch,
        status,
        refs: Object.fromEntries(Object.entries(refs).filter(([name]) => owned.has(name))),
        files: fingerprintFiles.sort(),
        nested: nested.map((inspection) => inspection.fingerprint),
      }),
    )
    .digest('hex');
  const inspection: GitWorkspaceInspection = {
    directory,
    path,
    kind,
    gitDirectory: gitDir,
    commonDirectory: commonDir,
    head,
    branch,
    remotes,
    refs,
    bundleRefs,
    publishedOids,
    unpushedCommits,
    merged: headOnDefaultBranch && cleanAndPushed,
    dirty,
    nestedPaths,
    cachePaths,
    ignoredFiles,
    ignoredBytes,
    nested,
    fingerprint,
    cleanAndPushed,
  };
  if (nestedRefusal?.refusal)
    inspection.refusal = {
      code: nestedRefusal.refusal.code,
      detail: `Nested clone ${nestedRefusal.path}: ${nestedRefusal.refusal.detail}`,
    };
  return inspection;
}

const FileEntrySchema = z.strictObject({
  name: z.string().regex(/^[a-z.-]+$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
});
const ManifestSchema: z.ZodType<GitSnapshotManifest> = z.lazy(() =>
  z.strictObject({
    version: z.literal(2),
    kind: z.enum(['linked', 'independent']),
    directory: z.string(),
    head: z.string().nullable(),
    branch: z.string().nullable(),
    remotes: z.record(z.string(), z.string()),
    refs: z.record(z.string(), z.string()),
    fingerprint: z.string(),
    createdAt: z.string(),
    bundle: FileEntrySchema.optional(),
    patch: FileEntrySchema.optional(),
    ignored: FileEntrySchema.extend({ files: z.number().int().nonnegative() }).optional(),
    nested: z.array(
      z.strictObject({
        path: z.string(),
        directory: z.string().regex(/^nested\/\d+$/),
        manifest: ManifestSchema,
      }),
    ),
  }),
);
export interface GitSnapshotManifest {
  version: 2;
  kind: 'linked' | 'independent';
  directory: string;
  head: string | null;
  branch: string | null;
  remotes: Record<string, string>;
  refs: Record<string, string>;
  fingerprint: string;
  createdAt: string;
  bundle?: z.infer<typeof FileEntrySchema>;
  patch?: z.infer<typeof FileEntrySchema>;
  ignored?: z.infer<typeof FileEntrySchema> & { files: number };
  nested: Array<{ path: string; directory: string; manifest: GitSnapshotManifest }>;
}
export interface GitSnapshotReceipt {
  directory: string;
  manifestSha256: string;
  clean: boolean;
}

async function emptyTree(directory: string) {
  return (
    await git(directory, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })
  ).stdout.trim();
}

async function entry(directory: string, name: string) {
  const path = join(directory, name);
  return { name, sha256: await sha256File(path), bytes: (await lstat(path)).size };
}

export interface SnapshotOptions {
  /** Largest uncommitted patch kept; a larger one refuses the snapshot. */
  maxPatchBytes?: number;
}

/** Write bundle/patch/ignored tar and a manifest for an inspected workspace into
 * a fresh private directory. Each artefact is verified before it counts. A
 * snapshot that fails is removed: it preserves nothing, and the workspace is
 * still there. */
export async function snapshotInspectedWorkspace(
  inspection: GitWorkspaceInspection,
  destination: string,
  options: SnapshotOptions = {},
): Promise<GitSnapshotManifest> {
  if (inspection.refusal)
    throw new GitRetirementError(inspection.refusal.code, inspection.refusal.detail);
  await mkdir(destination, { mode: 0o700 });
  try {
    return await writeSnapshot(inspection, destination, options);
  } catch (error) {
    await discardSnapshot(destination, 'snapshot');
    throw error;
  }
}

/** Remove a snapshot that preserves nothing. A failure to remove it is logged
 * and never replaces the failure that made it useless. */
async function discardSnapshot(destination: string, stage: 'snapshot' | 'before-remove') {
  await removeTree(destination).catch((error: unknown) =>
    log.warn('failed snapshot not removed', {
      destination,
      stage,
      code: (error as NodeJS.ErrnoException).code ?? 'unknown',
    }),
  );
}

async function writeSnapshot(
  inspection: GitWorkspaceInspection,
  destination: string,
  options: SnapshotOptions,
): Promise<GitSnapshotManifest> {
  const { directory } = inspection;
  const manifest: GitSnapshotManifest = {
    version: 2,
    kind: inspection.kind,
    directory,
    head: inspection.head,
    branch: inspection.branch,
    remotes: inspection.remotes,
    refs: inspection.refs,
    fingerprint: inspection.fingerprint,
    createdAt: new Date().toISOString(),
    nested: [],
  };
  if (inspection.unpushedCommits > 0) {
    const bundle = join(destination, 'unpushed.bundle');
    await git(directory, ['bundle', 'create', '-q', bundle, '--stdin'], {
      input:
        [...inspection.bundleRefs, ...inspection.publishedOids.map((oid) => `^${oid}`)].join('\n') +
        '\n',
    });
    await git(directory, ['bundle', 'verify', '-q', bundle]);
    manifest.bundle = await entry(destination, 'unpushed.bundle');
  }
  if (inspection.dirty) {
    const index = join(destination, `.index-${randomUUID()}`);
    const verifyIndex = join(destination, `.index-${randomUUID()}`);
    const patch = join(destination, 'uncommitted.patch');
    const base = inspection.head ?? (await emptyTree(directory));
    try {
      await git(directory, inspection.head ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], {
        env: { GIT_INDEX_FILE: index },
      });
      await git(
        directory,
        [
          'add',
          '-A',
          '--',
          '.',
          ...[...inspection.nestedPaths, ...inspection.cachePaths].map(
            (excluded) => `:(exclude,literal)${excluded}`,
          ),
        ],
        { env: { GIT_INDEX_FILE: index } },
      );
      await gitToFile(
        directory,
        [
          'diff',
          '--cached',
          '--binary',
          '--full-index',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          base,
        ],
        patch,
        { GIT_INDEX_FILE: index },
        options.maxPatchBytes ?? MAX_PATCH_BYTES,
      );
      if ((await lstat(patch)).size > 0) {
        await git(directory, inspection.head ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], {
          env: { GIT_INDEX_FILE: verifyIndex },
        });
        await git(directory, ['apply', '--cached', '--check', '--binary', patch], {
          env: { GIT_INDEX_FILE: verifyIndex },
        });
        manifest.patch = await entry(destination, 'uncommitted.patch');
      } else await rm(patch);
    } finally {
      await rm(index, { force: true });
      await rm(verifyIndex, { force: true });
    }
  }
  if (inspection.ignoredFiles.length) {
    const list = join(destination, `.ignored-${randomUUID()}`);
    await writeFile(list, inspection.ignoredFiles.join('\0') + '\0', { mode: 0o600 });
    try {
      await run('tar', [
        '-cf',
        join(destination, 'ignored.tar'),
        '-C',
        directory,
        '--no-recursion',
        '--null',
        '-T',
        list,
      ]);
      const listed = (await run('tar', ['-tf', join(destination, 'ignored.tar')]))
        .split('\n')
        .filter(Boolean);
      if (listed.length !== inspection.ignoredFiles.length)
        throw new GitRetirementError(
          'ignored_archive_incomplete',
          'Ignored file archive is incomplete',
        );
    } finally {
      await rm(list, { force: true });
    }
    manifest.ignored = {
      ...(await entry(destination, 'ignored.tar')),
      files: inspection.ignoredFiles.length,
    };
  }
  for (const [index, nested] of inspection.nested.entries()) {
    const nestedDirectory = `nested/${index}`;
    await mkdir(join(destination, 'nested'), { recursive: true, mode: 0o700 });
    manifest.nested.push({
      path: nested.path.slice(inspection.path ? inspection.path.length + 1 : 0),
      directory: nestedDirectory,
      manifest: await snapshotInspectedWorkspace(
        nested,
        join(destination, nestedDirectory),
        options,
      ),
    });
  }
  await writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2), {
    mode: 0o600,
    flag: 'wx',
  });
  return manifest;
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((done, fail) =>
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        // A restore clone may reach the network: never prompt, and allow it time.
        timeout: command === 'git' ? 10 * GIT_TIMEOUT_MS : GIT_TIMEOUT_MS,
        env: command === 'git' ? gitEnv() : process.env,
      },
      (error, stdout, stderr) =>
        error
          ? fail(
              new GitRetirementError(
                `${command}_failed`,
                `${command} failed: ${stderr.trim().split('\n').at(-1) ?? ''}`,
              ),
            )
          : done(stdout),
    ),
  );
}

/** Delete an inspected workspace only if a fresh inspection still matches. */
export interface WorkspaceDeletionRecord {
  /** Why the owner retired it, for example `chat-removal` or `closed-and-idle`. */
  reason: string;
  /** The snapshot that preserves anything not published. */
  snapshot?: string;
  /** Empty the directory instead of removing it (see RetireGitWorkspaceOptions). */
  keepDirectory?: boolean;
  log?: Pick<Logger, 'info'>;
  /** Called after the fresh inspection matches, just before anything is deleted. */
  onDeleting?(): void;
}

/** Every workspace deletion is logged here, whichever owner requested it. */
export async function removeInspectedWorkspace(
  inspection: GitWorkspaceInspection,
  deletion: WorkspaceDeletionRecord,
): Promise<void> {
  const current = await inspectGitWorkspace(inspection.directory, { path: inspection.path });
  if (current.refusal || current.fingerprint !== inspection.fingerprint)
    throw new GitRetirementError(
      'workspace_changed_during_retirement',
      'Workspace changed after it was inspected; it was retained',
    );
  const measured = await measureBucket({ name: 'retirement', path: inspection.directory });
  deletion.onDeleting?.();
  if (inspection.kind === 'linked') {
    // Before, not after a failure: Git drops the worktree's record even when it
    // cannot delete every file, so the removal cannot be retried.
    await unlockTree(inspection.directory);
    await git(inspection.commonDirectory, [
      `--git-dir=${inspection.commonDirectory}`,
      'worktree',
      'remove',
      '--force',
      inspection.directory,
    ]);
  } else if (deletion.keepDirectory)
    for (const name of await readdir(inspection.directory))
      await removeTree(join(inspection.directory, name));
  else await removeTree(inspection.directory);
  if (
    deletion.keepDirectory
      ? (await readdir(inspection.directory)).length
      : await exists(inspection.directory)
  )
    throw new GitRetirementError(
      'workspace_removal_incomplete',
      'Workspace was not removed completely',
    );
  (deletion.log ?? log).info('workspace deleted', {
    directory: inspection.directory,
    kind: inspection.kind,
    reason: deletion.reason,
    policy: 'git-workspace-retirement',
    snapshot: deletion.snapshot,
    head: inspection.head,
    branch: inspection.branch,
    cleanAndPushed: inspection.cleanAndPushed,
    unpushedCommits: inspection.unpushedCommits,
    freedBytes: measured.available ? measured.bytes : null,
    ...(measured.available ? {} : { sizeUnavailable: measured.code }),
  });
}

export interface RetireGitWorkspaceOptions extends SnapshotOptions {
  archiveRoot: string;
  operationId: string;
  /** Owner fence, called before each effect. Throwing retains the workspace. */
  assertCurrent?(stage: 'inspected' | 'before-remove'): Promise<void>;
  /** Empty the checkout but keep its directory, for an owner that identifies the
   * directory itself. Not possible for a linked worktree. */
  keepDirectory?: boolean;
  /** Why the workspace is retired; recorded with the deletion. */
  reason?: string;
  log?: Pick<Logger, 'info'>;
}

/** Inspect, keep only what cannot be regenerated, verify it, then delete. */
export async function retireGitWorkspace(
  directory: string,
  options: RetireGitWorkspaceOptions,
): Promise<{ snapshot: GitSnapshotReceipt; inspection: GitWorkspaceInspection }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(options.operationId))
    throw new GitRetirementError('operation_id_invalid', 'Invalid retirement operation ID');
  const archiveRoot = resolve(options.archiveRoot);
  const inside = relative(directory, archiveRoot);
  if (!inside || (!inside.startsWith('..') && !isAbsolute(inside)))
    throw new GitRetirementError(
      'archive_inside_workspace',
      'Archive root must be outside the workspace',
    );
  const inspection = await inspectGitWorkspace(directory);
  if (inspection.refusal)
    throw new GitRetirementError(inspection.refusal.code, inspection.refusal.detail);
  if (options.keepDirectory && inspection.kind === 'linked')
    throw new GitRetirementError(
      'linked_directory_not_keepable',
      'A linked worktree cannot be emptied in place',
    );
  await options.assertCurrent?.('inspected');
  const destination = join(archiveRoot, options.operationId);
  await snapshotInspectedWorkspace(inspection, destination, options);
  let snapshot: GitSnapshotReceipt;
  let deleting = false;
  try {
    snapshot = {
      directory: destination,
      manifestSha256: await sha256File(join(destination, 'manifest.json')),
      clean: inspection.cleanAndPushed,
    };
    await options.assertCurrent?.('before-remove');
    await removeInspectedWorkspace(inspection, {
      reason: options.reason ?? 'retirement',
      snapshot: destination,
      keepDirectory: options.keepDirectory,
      log: options.log,
      onDeleting: () => (deleting = true),
    });
  } catch (error) {
    // Nothing was deleted yet, so the workspace keeps its own work and a sweep
    // will try again with a fresh snapshot. Once deletion has begun the snapshot
    // may be the only copy, so it stays.
    if (!deleting) await discardSnapshot(destination, 'before-remove');
    throw error;
  }
  return { snapshot, inspection };
}

export async function readGitSnapshotManifest(directory: string): Promise<GitSnapshotManifest> {
  return ManifestSchema.parse(JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')));
}

export interface RestoreGitSnapshotOptions {
  /** Clone source for the top-level independent workspace (overrides origin). */
  source?: string;
  /** Clone sources by original remote URL, for any nesting level. */
  sources?: Record<string, string>;
  /** Repository that owns a linked worktree. */
  commonRepository?: string;
}

/** Restore a snapshot to a fresh destination: commits from the bundle, then the
 * uncommitted patch, then ignored files, then nested clones. Caches are not
 * restored; run setup again. */
export async function restoreGitWorkspaceSnapshot(
  snapshotDirectory: string,
  destination: string,
  options: RestoreGitSnapshotOptions = {},
  manifest?: GitSnapshotManifest,
): Promise<void> {
  const value = manifest ?? (await readGitSnapshotManifest(snapshotDirectory));
  if (await exists(destination))
    throw new GitRetirementError(
      'restore_destination_exists',
      'Restore destination already exists',
    );
  const bundle = value.bundle && join(snapshotDirectory, value.bundle.name);
  if (value.bundle && (await sha256File(bundle!)) !== value.bundle.sha256)
    throw new GitRetirementError('snapshot_corrupt', 'Snapshot bundle digest mismatch');
  if (value.kind === 'linked') {
    const common = options.commonRepository;
    if (!common)
      throw new GitRetirementError(
        'restore_source_required',
        'Linked worktree restore needs its repository',
      );
    const target = value.branch ? `refs/heads/${value.branch}` : undefined;
    const has = async (ref: string) =>
      (await git(common, ['rev-parse', '--verify', '-q', ref], { allowExit: [1] })).code === 0;
    if (target && !(await has(target)) && bundle)
      await git(common, ['fetch', '-q', bundle, `HEAD:${target}`]);
    if (!target && value.head && !(await has(`${value.head}^{commit}`)) && bundle)
      await git(common, ['fetch', '-q', bundle, 'HEAD']);
    await git(common, [
      'worktree',
      'add',
      '-q',
      ...(value.branch ? [destination, value.branch] : ['--detach', destination, value.head!]),
    ]);
  } else {
    const origin = value.remotes.origin;
    const source = (origin && options.sources?.[origin]) ?? options.source ?? (origin || undefined);
    if (source) await run('git', ['clone', '-q', '--no-checkout', source, destination]);
    else await run('git', ['init', '-q', destination]);
    // A local source may be older than the snapshot: fetch the published origin
    // when the bundle's base or any recorded commit is missing after the bundle.
    const canFetchOrigin = !!origin && source !== origin && isPublishedRemoteUrl(origin);
    let fetchedOrigin = false;
    const fetchOrigin = async () => {
      fetchedOrigin = true;
      await git(destination, ['fetch', '-q', origin!, '+refs/heads/*:refs/remotes/origin/*']);
    };
    const hasObject = async (oid: string) =>
      (await git(destination, ['cat-file', '-e', `${oid}^{object}`], { allowExit: [1, 128] }))
        .code === 0;
    if (
      bundle &&
      canFetchOrigin &&
      (await git(destination, ['bundle', 'verify', '-q', bundle], { allowExit: [1, 128] })).code !==
        0
    )
      await fetchOrigin();
    if (bundle) {
      const heads = (await git(destination, ['bundle', 'list-heads', bundle])).stdout
        .split('\n')
        .map((line) => line.split(' ')[1])
        .filter((ref): ref is string => !!ref);
      const specs = heads.map((ref) =>
        ref === 'HEAD' ? 'HEAD:refs/mitzo-restore/HEAD' : `+${ref}:${ref}`,
      );
      if (specs.length)
        await git(destination, ['fetch', '-q', '--update-head-ok', bundle, ...specs]);
    }
    const recorded = Object.entries(value.refs).filter(([ref]) =>
      /^refs\/(heads|tags)\//.test(ref),
    );
    if (canFetchOrigin && !fetchedOrigin)
      for (const oid of [...(value.head ? [value.head] : []), ...recorded.map(([, oid]) => oid)])
        if (!(await hasObject(oid))) {
          await fetchOrigin();
          break;
        }
    for (const [ref, oid] of recorded)
      if (await hasObject(oid)) await git(destination, ['update-ref', ref, oid]);
    if (value.head && !(await hasObject(value.head)))
      throw new GitRetirementError(
        'snapshot_base_unavailable',
        'The snapshot head is not in the local source, the bundle or the published origin',
      );
    // Recreate exactly the original remotes; a local clone source is not one.
    const present = (await git(destination, ['remote'])).stdout.split('\n').filter(Boolean);
    for (const name of present)
      if (!(name in value.remotes)) await git(destination, ['remote', 'remove', name]);
    for (const [name, url] of Object.entries(value.remotes))
      await git(
        destination,
        present.includes(name) ? ['remote', 'set-url', name, url] : ['remote', 'add', name, url],
      );
    if (value.branch) await git(destination, ['checkout', '-q', value.branch]);
    else if (value.head) await git(destination, ['checkout', '-q', '--detach', value.head]);
  }
  if (value.patch) {
    const patch = join(snapshotDirectory, value.patch.name);
    if ((await sha256File(patch)) !== value.patch.sha256)
      throw new GitRetirementError('snapshot_corrupt', 'Snapshot patch digest mismatch');
    await git(destination, ['apply', '--binary', '--whitespace=nowarn', patch]);
  }
  if (value.ignored) {
    const tar = join(snapshotDirectory, value.ignored.name);
    if ((await sha256File(tar)) !== value.ignored.sha256)
      throw new GitRetirementError(
        'snapshot_corrupt',
        'Snapshot ignored-file archive digest mismatch',
      );
    await run('tar', ['-xf', tar, '-C', destination]);
  }
  for (const nested of value.nested) {
    const target = join(destination, ...nested.path.split('/'));
    const inside = relative(destination, target);
    if (!inside || inside.startsWith('..') || isAbsolute(inside))
      throw new GitRetirementError(
        'snapshot_corrupt',
        'Nested snapshot path escapes the workspace',
      );
    await mkdir(join(target, '..'), { recursive: true });
    await restoreGitWorkspaceSnapshot(
      join(snapshotDirectory, nested.directory),
      target,
      { sources: options.sources },
      nested.manifest,
    );
  }
}
