import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  dependencyStoreRoot,
  ownedDirectory,
  restoreSharedCache,
} from '../scripts/lib/dependency-store.mjs';
import { createLogger } from './logger.js';

/**
 * Per-workspace build caches: private copy-on-write clones of the host's
 * verified shared caches (docs/operations/dependency-store.md), so a task does
 * not download its own Cargo registry, Rust toolchain or npm cache. The store
 * is only read; build output (target/) stays per checkout.
 *
 * <workspace>/.mitzo-devtools/cargo-home        clone of `cargo-registry`
 * <workspace>/.mitzo-devtools/npm-cache         clone of `npm-cache`
 * <workspace>/.mitzo-devtools/rust-toolchains/<key>  clone of `rust-toolchain`
 */
const log = createLogger('workspace-build-caches');

export const BUILD_CACHE_DIRECTORIES = ['cargo-home', 'npm-cache', 'rust-toolchains'] as const;
const DEVTOOLS = '.mitzo-devtools';
const SELECTION = 'selection.json';
const EXCLUDE_LINE = `${DEVTOOLS}/`;
/** A turn waits at most this long; provisioning then continues for later launches. */
const DEFAULT_WAIT_MS = 15_000;
/** An incomplete result (store miss or failure) is retried after this. */
const RETRY_MS = 10 * 60_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHANNEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PIN_SCAN_LIMIT = 200;

export const WORKSPACE_BUILD_CACHE_INSTRUCTIONS =
  '\nBuild caches: commands already get CARGO_HOME, npm_config_cache and, when the host has one seeded, a Rust toolchain (RUSTUP_TOOLCHAIN, also on PATH), as private copy-on-write copies of the host caches in this workspace’s .mitzo-devtools, including for checkouts under .repository-tasks. Use them as provided: do not set CARGO_HOME, RUSTUP_HOME or an npm cache elsewhere, and do not install private Rust toolchains (rustup, rustup-init) or vendor crate registries. Build output such as target/ stays per checkout.\n';

type KindStatus =
  'hit' | 'present' | 'miss' | 'ambiguous_pin' | `${'invalid' | 'failed'}:${string}`;
export type BuildCacheProvision =
  | { status: 'disabled' }
  | { status: 'pending' }
  | { status: 'failed'; reason: string }
  | {
      status: 'ready';
      kinds: Record<'cargo-registry' | 'npm-cache' | 'rust-toolchain', KindStatus>;
    };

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

function readSelectionSync(directory: string): { pin: string | null; key: string | null } | null {
  try {
    const info = lstatSync(join(directory, SELECTION));
    if (!info.isFile() || info.size > 4096) return null;
    return parseSelection(readFileSync(join(directory, SELECTION), 'utf8'));
  } catch {
    return null;
  }
}

function parseSelection(text: string): { pin: string | null; key: string | null } | null {
  try {
    const value = JSON.parse(text) as { pin?: unknown; key?: unknown };
    const pin = typeof value.pin === 'string' && CHANNEL.test(value.pin) ? value.pin : null;
    const key = typeof value.key === 'string' && NAME.test(value.key) ? value.key : null;
    return { pin, key };
  } catch {
    return null;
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
  const selected = realDirectorySync(toolchains) ? readSelectionSync(toolchains)?.key : undefined;
  const toolchain = selected ? join(toolchains, selected) : undefined;
  if (toolchain && realDirectorySync(toolchain) && realDirectorySync(join(toolchain, 'bin'))) {
    env.RUSTUP_TOOLCHAIN = toolchain;
    // Without a base PATH the caller's own default stays; rustup still finds it.
    if (basePath) env.PATH = `${basePath}:${join(toolchain, 'bin')}`;
  }
  return env;
}

async function present(path: string): Promise<'empty' | 'full' | null> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return (await readdir(path)).length ? 'full' : 'empty';
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw cause;
  }
}

async function readSmallFile(path: string): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 4096) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** The channel a checkout pins (rust-toolchain.toml or legacy rust-toolchain). */
async function pinIn(directory: string): Promise<string | null> {
  const toml = await readSmallFile(join(directory, 'rust-toolchain.toml'));
  const legacy = toml === null ? await readSmallFile(join(directory, 'rust-toolchain')) : null;
  const text = toml ?? legacy;
  if (text === null) return null;
  const channel = /^\s*channel\s*=\s*["']([^"'\n]+)["']/m.exec(text)?.[1];
  const value = channel ?? (/[[=]/.test(text) ? undefined : text.trim().split('\n')[0]?.trim());
  return value && CHANNEL.test(value) ? value : null;
}

/** Distinct pins of the workspace and its immediate (and .repository-tasks) checkouts. */
async function rustPins(root: string): Promise<string[]> {
  const candidates = [root];
  const children = async (directory: string) => {
    try {
      return (await readdir(directory, { withFileTypes: true }))
        .filter(
          (entry) =>
            entry.isDirectory() && !['.git', DEVTOOLS, 'node_modules'].includes(entry.name),
        )
        .map((entry) => join(directory, entry.name));
    } catch {
      return [];
    }
  };
  for (const child of await children(root)) {
    if (child === join(root, '.repository-tasks')) candidates.push(...(await children(child)));
    else candidates.push(child);
  }
  const pins = new Set<string>();
  for (const directory of candidates.slice(0, PIN_SCAN_LIMIT)) {
    const pin = await pinIn(directory);
    if (pin) pins.add(pin);
  }
  return [...pins];
}

/** Add `.mitzo-devtools/` to the repository's info/exclude (the common Git
 * directory of a linked worktree). Tracked files are never modified. */
async function excludeFromGit(root: string): Promise<void> {
  const dotGit = join(root, '.git');
  let gitDir: string;
  try {
    const info = await lstat(dotGit);
    if (info.isDirectory()) gitDir = dotGit;
    else if (info.isFile()) {
      const target = /^gitdir:\s*(.+)$/m.exec((await readSmallFile(dotGit)) ?? '')?.[1]?.trim();
      if (!target) return;
      gitDir = resolve(root, target);
    } else return;
  } catch {
    return;
  }
  const common = (await readSmallFile(join(gitDir, 'commondir')))?.trim();
  const commonDir = common ? resolve(gitDir, common) : gitDir;
  // Only an existing repository's own info directory: a `.git` file names its
  // Git directory, so nothing is created where it points.
  const head = await lstat(join(commonDir, 'HEAD')).catch(() => null);
  const infoDir = join(commonDir, 'info');
  const info = await lstat(infoDir).catch(() => null);
  if (!head?.isFile() || !info?.isDirectory() || info.isSymbolicLink()) return;
  const exclude = join(infoDir, 'exclude');
  const existing = await lstat(exclude).catch(() => null);
  if (existing && !existing.isFile()) return;
  const text = existing ? await readFile(exclude, 'utf8') : '';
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

const restoreStatus = (result: Awaited<ReturnType<typeof restoreSharedCache>>): KindStatus =>
  result.status === 'invalid' || result.status === 'failed'
    ? `${result.status}:${result.reason}`
    : result.status;

async function provisionDirectory(
  store: string,
  root: string,
  kind: 'cargo-registry' | 'npm-cache',
  name: string,
): Promise<KindStatus> {
  const target = join(root, DEVTOOLS, name);
  if ((await present(target)) === 'full') return 'present';
  const status = restoreStatus(await restoreSharedCache({ store, kind, target }));
  // Without a seeded copy the task still keeps one persistent private cache.
  if (status !== 'hit' && !(await present(target))) await mkdir(target);
  return status;
}

async function provisionToolchain(store: string, root: string): Promise<KindStatus> {
  const pins = await rustPins(root);
  // RUSTUP_TOOLCHAIN overrides every checkout's pin: with conflicting pins, none.
  const pin = pins.length === 1 ? pins[0] : null;
  const parent = await ownedDirectory(root, join(root, DEVTOOLS, 'rust-toolchains'));
  const selection = parseSelection((await readSmallFile(join(parent, SELECTION))) ?? '');
  if (pins.length > 1) {
    await writeSelection(parent, null, null);
    return 'ambiguous_pin';
  }
  if (
    selection?.key &&
    selection.pin === pin &&
    (await present(join(parent, selection.key, 'bin'))) &&
    (await present(join(parent, selection.key))) === 'full'
  )
    return 'present';
  // The store selects by the channel as written; a hashed selector is accepted
  // too, since publication requires selectors to be SHA-256 keys.
  const selectors = pin ? [pin, createHash('sha256').update(pin).digest('hex')] : [undefined];
  const incoming = join(parent, `.incoming-${randomUUID()}`);
  let status: KindStatus = 'miss';
  let key: string | null = null;
  try {
    for (const selector of selectors) {
      const result = await restoreSharedCache({
        store,
        kind: 'rust-toolchain',
        selector,
        target: incoming,
      });
      status = restoreStatus(result);
      if (result.status === 'hit') key = result.key;
      if (result.status !== 'miss') break;
    }
    if (key !== null) {
      if (!NAME.test(key))
        throw Object.assign(Error('Invalid toolchain key'), { code: 'invalid_entry' });
      const destination = join(parent, key);
      if (await present(destination)) await rm(incoming, { recursive: true, force: true });
      else await rename(incoming, destination);
      if (selection?.key && selection.key !== key)
        await rm(join(parent, selection.key), { recursive: true, force: true });
    }
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
  await writeSelection(parent, pin, key);
  return status;
}

async function writeSelection(parent: string, pin: string | null, key: string | null) {
  const pending = join(parent, `.selection-${randomUUID()}`);
  await writeFile(pending, JSON.stringify({ schema: 1, pin, key }), { flag: 'wx' });
  await rename(pending, join(parent, SELECTION));
}

async function provision(root: string, store: string): Promise<BuildCacheProvision> {
  await ownedDirectory(root, join(root, DEVTOOLS));
  await excludeFromGit(root);
  const [cargo, npm, rust] = await Promise.all([
    provisionDirectory(store, root, 'cargo-registry', 'cargo-home'),
    provisionDirectory(store, root, 'npm-cache', 'npm-cache'),
    provisionToolchain(store, root),
  ]);
  return {
    status: 'ready',
    kinds: { 'cargo-registry': cargo, 'npm-cache': npm, 'rust-toolchain': rust },
  };
}

const inflight = new Map<string, Promise<BuildCacheProvision>>();
const incomplete = new Map<string, { at: number; result: BuildCacheProvision }>();

/**
 * Idempotently provision `root`'s build caches. Waits at most `waitMs`;
 * provisioning then continues and later launches pick it up. Never throws:
 * an optimisation failure is logged and the task runs without that cache.
 */
export async function provisionWorkspaceBuildCaches(
  root: string,
  options: { store?: string | null; waitMs?: number; now?: () => number } = {},
): Promise<BuildCacheProvision> {
  const store = options.store === undefined ? workspaceBuildCacheStore() : options.store;
  if (store === null) return { status: 'disabled' };
  const now = options.now ?? Date.now;
  const recent = incomplete.get(root);
  if (recent && now() - recent.at < RETRY_MS) return recent.result;
  let running = inflight.get(root);
  if (!running) {
    running = provision(root, store)
      .catch((cause: unknown): BuildCacheProvision => {
        const code = (cause as NodeJS.ErrnoException)?.code;
        return { status: 'failed', reason: typeof code === 'string' ? code : 'provision_failed' };
      })
      .then((result) => {
        inflight.delete(root);
        const complete =
          result.status === 'ready' &&
          Object.values(result.kinds).every((kind) => kind === 'hit' || kind === 'present');
        if (complete) incomplete.delete(root);
        else incomplete.set(root, { at: now(), result });
        if (
          result.status !== 'ready' ||
          Object.values(result.kinds).some((kind) => kind !== 'present')
        )
          log.info('workspace build caches', { stage: 'workspace_build_caches', root, ...result });
        return result;
      });
    inflight.set(root, running);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<BuildCacheProvision>((settle) => {
    timer = setTimeout(() => settle({ status: 'pending' }), options.waitMs ?? DEFAULT_WAIT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
