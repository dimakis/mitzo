import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependencyStoreRoot } from '../scripts/lib/dependency-store.mjs';
import {
  BUILD_CACHE_DIRECTORIES,
  DEVTOOLS,
  SELECTION,
  buildCachesCurrent,
  parseSelection,
  readTaskFile,
  type BuildCacheKinds,
} from '../scripts/lib/workspace-build-caches.mjs';
import { createLogger } from './logger.js';
import { ordinaryWorkspaceTaskRoot } from './ordinary-workspace-runtime.js';

/**
 * Per-workspace build caches: private copy-on-write clones of the host's
 * verified shared caches (docs/operations/dependency-store.md), so a task does
 * not download its own Cargo registry, Rust toolchain or npm cache. Build
 * output (target/) stays per checkout.
 *
 * <workspace>/.mitzo-devtools/cargo-home             clone of `cargo-registry`
 * <workspace>/.mitzo-devtools/npm-cache              clone of `npm-cache`
 * <workspace>/.mitzo-devtools/rust-toolchains/<key>  clone of `rust-toolchain`
 *
 * Only Mitzo task workspaces are provisioned. The clones are made inside the
 * task's OS sandbox (writable: that workspace only), never by the host process
 * in a directory the task can change. The host itself only reads, and appends
 * one line to the host-owned Git exclude file of a Mitzo linked worktree.
 */
const log = createLogger('workspace-build-caches');

export { BUILD_CACHE_DIRECTORIES };
const EXCLUDE_LINE = `${DEVTOOLS}/`;
/** A turn waits at most this long; provisioning then continues for later launches. */
const DEFAULT_WAIT_MS = 15_000;
/** An incomplete result (store miss or failure) is retried after this. */
const RETRY_MS = 10 * 60_000;
/** Cloning and verifying a toolchain and registry is bounded. */
const PROVISION_TIMEOUT_MS = 180_000;

export const WORKSPACE_BUILD_CACHE_INSTRUCTIONS =
  '\nBuild caches: commands already get CARGO_HOME, npm_config_cache and, for a repository that pins a seeded Rust channel, that toolchain (RUSTUP_TOOLCHAIN, also on PATH), as private copy-on-write copies of the host caches in this workspace’s .mitzo-devtools, including for checkouts under .repository-tasks. Use them as provided: do not set CARGO_HOME, RUSTUP_HOME or an npm cache elsewhere, and do not install private Rust toolchains (rustup, rustup-init) or vendor crate registries. The provided toolchain has rustup’s minimal profile (rustc, cargo, rust-std): for rustfmt, clippy or another component, run that command with RUSTUP_TOOLCHAIN unset so the host’s rustup resolves it, and report it if that is unavailable rather than installing one. Build output such as target/ stays per checkout.\n';

export type BuildCacheProvision =
  | { status: 'disabled' | 'ineligible' | 'pending' | 'current' }
  | { status: 'failed'; reason: string }
  | { status: 'ready'; kinds: BuildCacheKinds };

/** Clones the caches into `root` under the task sandbox. Injected in tests. */
export type BuildCacheProvisioner = (input: {
  root: string;
  store: string;
  signal: AbortSignal;
}) => Promise<BuildCacheKinds>;

/** The fixed host store, or null when switched off (tests, or operator choice). */
export function workspaceBuildCacheStore(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.MITZO_WORKSPACE_BUILD_CACHES === 'off') return null;
  try {
    return dependencyStoreRoot();
  } catch {
    // os.userInfo() throws for a uid without a passwd entry (CI containers).
    return null;
  }
}

const contains = (root: string, path: string) => {
  const child = relative(root, path);
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
};

/** The writable workspace root that holds `cwd` (else the first): one cache per session. */
export function buildCacheRoot(cwd: string, roots: readonly string[]): string {
  return roots.find((root) => contains(resolve(root), resolve(cwd))) ?? roots[0] ?? cwd;
}

function realDirectorySync(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Synchronous twin of readTaskFile for the launch-env builder: never follows
 * a link, never blocks on a FIFO, checks and reads the descriptor, bounded. */
function readTaskFileSync(path: string, limit = 4096): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) return null;
    const bytes = Buffer.alloc(limit + 1);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return read > limit ? null : bytes.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Variables for commands run in `root`, from what is provisioned there now.
 * The toolchain is appended to `basePath`, never prepended: these directories
 * are task-writable and must not shadow programs a sandbox launcher resolves.
 * RUSTUP_TOOLCHAIN makes host rustup proxies use the same toolchain.
 */
export function workspaceBuildCacheEnvironment(
  root: string,
  basePath: string,
): Record<string, string> {
  const devtools = join(root, DEVTOOLS);
  if (!realDirectorySync(devtools)) return {};
  const env: Record<string, string> = {};
  const cargo = join(devtools, 'cargo-home');
  const npm = join(devtools, 'npm-cache');
  if (realDirectorySync(cargo)) env.CARGO_HOME = cargo;
  if (realDirectorySync(npm)) env.npm_config_cache = npm;
  const toolchains = join(devtools, 'rust-toolchains');
  const selection = parseSelection(readTaskFileSync(join(toolchains, SELECTION)) ?? '');
  // Only a toolchain selected for an exact repository pin.
  const toolchain = selection?.pin && selection.key ? join(toolchains, selection.key) : undefined;
  if (toolchain && realDirectorySync(toolchain) && realDirectorySync(join(toolchain, 'bin'))) {
    env.RUSTUP_TOOLCHAIN = toolchain;
    // Without a base PATH the caller's own default stays; rustup still finds it.
    if (basePath) env.PATH = `${basePath}:${join(toolchain, 'bin')}`;
  }
  return env;
}

/** Layouts whose direct children are Mitzo task workspaces (see the
 * retention roots in index.ts); disk retention reclaims their caches. */
const TASK_WORKSPACE_PARENTS = [
  join('.claude', 'worktrees'),
  join('.cursor', 'worktrees'),
  join('.claude', 'repository-tasks'),
];

/**
 * Whether canonical `root` is a Mitzo task workspace: a direct child of a
 * host-owned task root. Its parent is outside the workspace, so a task cannot
 * make another directory qualify. A repository checkout itself (BASE_REPO, a
 * user-chosen cwd, a home directory) does not, so unisolated chats never get
 * shared caches written into them.
 */
export function isMitzoTaskWorkspace(root: string): boolean {
  const parent = dirname(root);
  if (parent === root) return false;
  if (TASK_WORKSPACE_PARENTS.some((layout) => parent.endsWith(`${sep}${layout}`))) return true;
  try {
    return parent === realpathSync(ordinaryWorkspaceTaskRoot());
  } catch {
    return false;
  }
}

/**
 * The host-owned common Git directory when `root` is a Mitzo linked worktree:
 * its `.git` file names an admin directory under `<common>/worktrees/`,
 * outside the workspace, whose `gitdir` points back at this checkout. A
 * self-contained `.git` directory inside the workspace is handled by the
 * sandboxed provisioner instead; a redirected `.git` file gets nothing.
 */
async function linkedWorktreeCommonDir(root: string): Promise<string | null> {
  try {
    const dotGit = join(root, '.git');
    if (!(await lstat(dotGit)).isFile()) return null;
    const target = /^gitdir:\s*(.+)$/m.exec((await readTaskFile(dotGit)) ?? '')?.[1]?.trim();
    if (!target) return null;
    const admin = await realpath(resolve(root, target));
    const common = (await readTaskFile(join(admin, 'commondir')))?.trim();
    const back = (await readTaskFile(join(admin, 'gitdir')))?.trim();
    if (!common || !back) return null;
    const commonDir = await realpath(resolve(admin, common));
    if (
      contains(root, admin) ||
      contains(root, commonDir) ||
      dirname(admin) !== join(commonDir, 'worktrees') ||
      (await realpath(resolve(admin, back))) !== (await realpath(dotGit))
    )
      return null;
    const head = await lstat(join(commonDir, 'HEAD'));
    const info = await lstat(join(commonDir, 'info'));
    return head.isFile() && info.isDirectory() && !info.isSymbolicLink() ? commonDir : null;
  } catch {
    return null;
  }
}

/** Add `.mitzo-devtools/` to the repository's info/exclude. Tracked files are
 * never modified. */
async function excludeFromGit(commonDir: string): Promise<void> {
  const exclude = join(commonDir, 'info', 'exclude');
  const existing = await lstat(exclude).catch(() => null);
  if (existing && !existing.isFile()) return;
  const text = existing ? await readTaskFile(exclude, 1024 * 1024) : '';
  if (text === null) return;
  const lines = text.split('\n').map((line) => line.trim());
  if ([EXCLUDE_LINE, `/${EXCLUDE_LINE}`, DEVTOOLS, `/${DEVTOOLS}`].some((l) => lines.includes(l)))
    return;
  const file = await open(
    exclude,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await file.write(`${text && !text.endsWith('\n') ? '\n' : ''}${EXCLUDE_LINE}\n`);
  } finally {
    await file.close();
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw cause;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

/** Runs scripts/lib/workspace-build-caches.mjs as a bounded sandboxed command
 * that can write only the workspace, with no network and no private roots. */
export const sandboxedBuildCacheProvisioner: BuildCacheProvisioner = async ({
  root,
  store,
  signal,
}) => {
  const [{ executeSandboxedCommand }, { loadAccountProfiles }, { privateCodexRoots }] =
    await Promise.all([
      import('./sandboxed-command.js'),
      import('./account-profiles.js'),
      import('./codex-private-path.js'),
    ]);
  const deniedRoots = await Promise.all(
    privateCodexRoots(loadAccountProfiles().privateCodexRoots()).map(canonicalPath),
  );
  const script = fileURLToPath(
    new URL('../scripts/lib/workspace-build-caches.mjs', import.meta.url),
  );
  const quote = (part: string) => "'" + part.replaceAll("'", "'\\''") + "'";
  const output = await executeSandboxedCommand({
    command: [process.execPath, script, root, store].map(quote).join(' '),
    cwd: root,
    writableRoots: [root],
    deniedRoots,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    signal,
    timeoutMs: PROVISION_TIMEOUT_MS,
    maxOutputBytes: 16 * 1024,
  });
  const line = output.content.trim().split('\n').at(-1) ?? '';
  let parsed:
    { kinds?: BuildCacheKinds; error?: unknown; stage?: unknown; message?: unknown } | undefined;
  try {
    parsed = JSON.parse(line) as typeof parsed;
  } catch {
    parsed = undefined;
  }
  if (!output.isError && parsed?.kinds) return parsed.kinds;
  const code = typeof parsed?.error === 'string' ? parsed.error : 'sandboxed_provision_failed';
  const stage = typeof parsed?.stage === 'string' ? parsed.stage : 'sandbox';
  // The child's own message, else a bounded tail of what the sandbox printed.
  const detail =
    typeof parsed?.message === 'string' ? parsed.message : output.content.trim().slice(-500);
  throw Object.assign(new Error(`Workspace build cache provisioning failed: ${code}: ${detail}`), {
    code,
    stage,
  });
};

const inflight = new Map<string, Promise<BuildCacheProvision>>();
const incomplete = new Map<string, { at: number; result: BuildCacheProvision }>();
const settled = (kind: string) => ['hit', 'present', 'unpinned'].includes(kind);

async function provision(
  root: string,
  store: string,
  run: BuildCacheProvisioner,
): Promise<BuildCacheProvision> {
  if (!isMitzoTaskWorkspace(root)) return { status: 'ineligible' };
  const commonDir = await linkedWorktreeCommonDir(root);
  if (commonDir) await excludeFromGit(commonDir);
  if (await buildCachesCurrent(root)) return { status: 'current' };
  const kinds = await run({ root, store, signal: AbortSignal.timeout(PROVISION_TIMEOUT_MS) });
  return { status: 'ready', kinds };
}

/**
 * Idempotently provision `root`'s build caches. Waits at most `waitMs` (or
 * until `signal` aborts); provisioning then continues and later launches pick
 * it up. Never throws: a failure is logged and the task runs without caches.
 */
export async function provisionWorkspaceBuildCaches(
  root: string,
  options: {
    store?: string | null;
    waitMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    provisioner?: BuildCacheProvisioner;
  } = {},
): Promise<BuildCacheProvision> {
  const store = options.store === undefined ? workspaceBuildCacheStore() : options.store;
  if (store === null) return { status: 'disabled' };
  const now = options.now ?? Date.now;
  const recent = incomplete.get(root);
  if (recent && now() - recent.at < RETRY_MS) return recent.result;
  let running = inflight.get(root);
  if (!running) {
    running = (async () => {
      const canonical = await realpath(root);
      return provision(canonical, store, options.provisioner ?? sandboxedBuildCacheProvisioner);
    })()
      .catch((cause: unknown): BuildCacheProvision => {
        const code = (cause as NodeJS.ErrnoException)?.code;
        const reason = typeof code === 'string' ? code : 'provision_failed';
        const failedStage = (cause as { stage?: unknown })?.stage;
        log.warn('Workspace build caches unavailable', {
          stage: 'workspace_build_caches',
          code: 'workspace_build_cache_failed',
          reason,
          failedStage: typeof failedStage === 'string' ? failedStage : 'host',
          root,
          err: cause,
        });
        return { status: 'failed', reason };
      })
      .then((result) => {
        inflight.delete(root);
        const complete =
          result.status === 'current' ||
          result.status === 'ineligible' ||
          (result.status === 'ready' && Object.values(result.kinds).every(settled));
        if (complete) incomplete.delete(root);
        else incomplete.set(root, { at: now(), result });
        if (result.status === 'ready') {
          const failed = Object.values(result.kinds).some((kind) =>
            /^(invalid|failed):/.test(kind),
          );
          (failed ? log.warn : log.info).call(log, 'workspace build caches', {
            stage: 'workspace_build_caches',
            ...(failed ? { code: 'workspace_build_cache_failed' } : {}),
            root,
            kinds: result.kinds,
          });
        }
        return result;
      });
    inflight.set(root, running);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const pending = new Promise<BuildCacheProvision>((settle) => {
    const stop = () => settle({ status: 'pending' });
    timer = setTimeout(stop, options.waitMs ?? DEFAULT_WAIT_MS);
    timer.unref?.();
    onAbort = stop;
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
  });
  try {
    const result = await Promise.race([running, pending]);
    if (result.status === 'pending' && !options.signal?.aborted)
      log.info('Workspace build caches not ready; continuing without them', {
        stage: 'workspace_build_caches',
        code: 'workspace_build_cache_pending',
        root,
      });
    return result;
  } finally {
    clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
  }
}
