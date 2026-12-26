import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants, createReadStream } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
  open,
} from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';

export const dependencyStoreRoot = () =>
  join(userInfo().homedir, '.local', 'share', 'mitzo-dependency-store', 'v1');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const error = (code) => Object.assign(new Error(`Dependency store: ${code}`), { code });
const inside = (root, path) => {
  const scope = relative(root, path);
  return scope !== '..' && !scope.startsWith(`..${sep}`) && !isAbsolute(scope);
};
const keyPattern = /^[a-f0-9]{64}$/;
const toolchainPattern = /^\.mitzo-devtools\/toolchains\/[a-zA-Z0-9-]+$/;

async function exists(path) {
  try {
    return await lstat(path);
  } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  }
}

// Refuse redirected directories before creating/copying descendants. In production
// the OS task sandbox also denies writes to this fixed host-owned store root.
export async function ownedDirectory(root, path = root) {
  root = resolve(root);
  path = resolve(path);
  if (!inside(root, path)) throw error('workspace_escape');
  const parent = dirname(root);
  if (parent !== root && !(await exists(root))) await mkdir(parent, { recursive: true });
  let current = root;
  for (const part of ['', ...relative(root, path).split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    const info = await exists(current);
    if (!info) await mkdir(current);
    else if (!info.isDirectory() || info.isSymbolicLink()) throw error('redirected_directory');
  }
  return path;
}

async function fileDigest(path) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest('hex');
}

async function inventory(root, { nativeSource = false } = {}) {
  const rows = [];
  async function walk(path, name) {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      if (isAbsolute(target) || !inside(root, resolve(dirname(path), target)))
        throw error('unsafe_link');
      rows.push([name, 'link', target]);
    } else if (info.isDirectory()) {
      rows.push([name, 'directory']);
      for (const child of (await readdir(path)).sort()) {
        if (nativeSource && ['build', 'node_modules', '.git'].includes(child)) continue;
        await walk(join(path, child), name ? `${name}/${child}` : child);
      }
    } else if (info.isFile()) {
      if (info.nlink !== 1) throw error('hardlinked_artifact');
      rows.push([name, 'file', info.mode & 0o111, info.size, await fileDigest(path)]);
    } else throw error('special_artifact');
  }
  if (await exists(root)) await walk(root, '');
  return rows;
}

async function workspacePaths(cwd) {
  const lock = JSON.parse(await readFile(join(cwd, 'package-lock.json'), 'utf8'));
  return Object.keys(lock.packages ?? {})
    .filter(
      (path) =>
        path &&
        !path.split('/').includes('node_modules') &&
        !isAbsolute(path) &&
        !path.split('/').some((part) => ['..', '.'].includes(part)),
    )
    .sort();
}

// npm runs these during `npm ci`; their code shapes the installed tree.
const installHooks = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
];
// Hook commands this module can follow precisely. Anything else (npm run, npx,
// shells, quoting, substitution) is incomplete and keys the whole scripts tree.
const inputFreeCommands = new Set(['husky', 'true']);
const nodeScript = /^(?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[cm]?js$/;
function hookInputs(command, path) {
  if (/[`$"'\\<>()]/.test(command)) return null;
  const inputs = [];
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const [program, first, ...rest] = segment.trim().split(/\s+/).filter(Boolean);
    if (!program || (inputFreeCommands.has(program) && first === undefined)) continue;
    // node-gyp builds from native source the identity already hashes.
    if (program === 'node-gyp' && path === 'packages/sqlite-file-owner') continue;
    if (program === 'node' && nodeScript.test(first ?? '') && !rest.some((a) => a.includes('/')))
      inputs.push(first);
    else return null;
  }
  return inputs;
}
const relativeImport =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"](\.\.?\/[^'"]+)['"]/gm;
const lifecycleFileLimit = 200;

/** Files that install lifecycle hooks execute, with their relative imports.
 * Anything not provably resolved is incomplete, and the identity then keys
 * the whole scripts tree as before rather than trusting a partial list. */
export async function lifecycleInputs(cwd) {
  const files = new Set();
  const pending = [];
  for (const path of ['', ...(await workspacePaths(cwd))]) {
    const filename = join(cwd, path, 'package.json');
    if (!(await exists(filename))) continue;
    const scripts = JSON.parse(await readFile(filename, 'utf8')).scripts ?? {};
    for (const hook of installHooks) {
      if (typeof scripts[hook] !== 'string') continue;
      const inputs = hookInputs(scripts[hook], path);
      if (!inputs) return { complete: false, files: [] };
      for (const reference of inputs) pending.push(join(cwd, path, reference));
    }
  }
  while (pending.length) {
    const file = resolve(pending.pop());
    const name = relative(cwd, file);
    if (files.has(name)) continue;
    const info = inside(cwd, file) ? await exists(file) : null;
    if (!info?.isFile() || files.size >= lifecycleFileLimit) return { complete: false, files: [] };
    files.add(name);
    if (!/\.[cm]?js$/.test(file)) continue;
    for (const [, specifier] of (await readFile(file, 'utf8')).matchAll(relativeImport))
      pending.push(join(dirname(file), specifier));
  }
  return { complete: true, files: [...files].sort() };
}

export async function dependencyIdentity(cwd, runtime) {
  const manifests = [];
  for (const path of ['', ...(await workspacePaths(cwd))]) {
    const filename = join(cwd, path, 'package.json');
    if (await exists(filename)) manifests.push([path, await fileDigest(filename)]);
  }
  const lifecycle = await lifecycleInputs(cwd);
  return hash(
    JSON.stringify({
      schema: 3,
      lock: await fileDigest(join(cwd, 'package-lock.json')),
      runtime,
      manifests,
      native: await inventory(join(cwd, 'packages/sqlite-file-owner'), { nativeSource: true }),
      // Install hooks and vendored packages can change without a lock edit.
      // Unrelated scripts are excluded so ordinary work keeps its store hit.
      lifecycle: lifecycle.complete
        ? await Promise.all(
            lifecycle.files.map(async (name) => [name, await fileDigest(join(cwd, name))]),
          )
        : await inventory(join(cwd, 'scripts'), { nativeSource: true }),
      vendor: await inventory(join(cwd, 'vendor'), { nativeSource: true }),
    }),
  );
}

async function partsFor(cwd, toolchain) {
  if (!toolchainPattern.test(toolchain)) throw error('invalid_toolchain');
  const parts = ['node_modules', toolchain];
  for (const path of await workspacePaths(cwd)) {
    if (await exists(join(cwd, path, 'node_modules'))) parts.push(`${path}/node_modules`);
  }
  if (await exists(join(cwd, 'packages/sqlite-file-owner/build')))
    parts.push('packages/sqlite-file-owner/build');
  return parts.sort();
}

async function clone(source, target) {
  if (process.platform === 'darwin') {
    // libuv's COPYFILE_FICLONE_FORCE is ENOSYS on macOS. The system cp -c
    // uses clonefile(2); -P preserves symlinks rather than following them.
    try {
      await promisify(execFile)('/bin/cp', ['-cR', '-P', source, target]);
    } catch (cause) {
      // cp reports a missing source (for example an entry pruned while it was
      // read) as exit status 1, not ENOENT. Translate only that case into the
      // missing-entry contract; unsupported cloning and other failures stay explicit.
      if (!(await exists(source)) || /No such file or directory/.test(String(cause.stderr ?? '')))
        throw Object.assign(error('source_missing'), { code: 'ENOENT', cause });
      throw cause;
    }
    return;
  }
  await cp(source, target, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
    // On APFS failure is explicit: never silently promise CoW while copying bytes.
    mode: constants.COPYFILE_FICLONE,
  });
}

// Published entries are read-only. Restoration reapplies the exact modes the
// host build had, because the copied toolchain receipt hashes full modes.
async function permissions(root, rows, writable, modes) {
  for (const [name, kind, executable] of [...rows].reverse()) {
    if (kind === 'link') continue;
    if (writable) await chmod(join(root, name), modes[name]);
    else await chmod(join(root, name), kind === 'directory' ? 0o555 : 0o444 | executable);
  }
}

async function originalModes(root, rows) {
  const modes = {};
  for (const [name, kind] of rows)
    if (kind !== 'link') modes[name] = (await lstat(join(root, name))).mode & 0o777;
  return modes;
}

function validModes(modes, rows) {
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) return false;
  const named = rows.filter(([, kind]) => kind !== 'link');
  return (
    Object.keys(modes).length === named.length &&
    named.every(([name, kind]) => {
      const mode = modes[name];
      // The task must be able to read, traverse, move and later remove its clone.
      const owner = kind === 'directory' ? 0o700 : 0o400;
      return Number.isInteger(mode) && mode >= 0 && mode <= 0o777 && (mode & owner) === owner;
    })
  );
}

// The host ledger is the retention source of truth. Publishing (or re-publishing)
// an identity is a use, so retention cannot prune what it just verified.
async function recordLedgerUse(store, key, now) {
  const ledgerPath = join(store, 'usage.json');
  const previous = (await exists(ledgerPath)) ? JSON.parse(await readFile(ledgerPath, 'utf8')) : {};
  previous[key] = Math.max(Number.isFinite(previous[key]) ? previous[key] : 0, now);
  const pending = join(store, `.usage-${randomUUID()}`);
  await writeFile(pending, JSON.stringify(previous), { flag: 'wx' });
  await rename(pending, ledgerPath);
}

async function removeOwned(path) {
  if (!(await exists(path))) return;
  // Cleanup never follows links or re-hashes rejected content. In particular an
  // unsafe symlink must not prevent removal of our own unpublished temporary.
  async function writable(entry) {
    const info = await lstat(entry);
    if (info.isSymbolicLink()) return;
    await chmod(entry, info.isDirectory() ? 0o755 : 0o644 | (info.mode & 0o111));
    if (info.isDirectory())
      for (const name of await readdir(entry)) await writable(join(entry, name));
  }
  await writable(path);
  await rm(path, { recursive: true });
}

// Cleanup can fail a successful operation, but never replace its original
// failure. Callers returning a fallback also expose the secondary failure.
async function cleanupAfter(work, primary) {
  try {
    await work();
  } catch (cause) {
    if (!primary) throw cause;
    primary.cleanupCode = cause.code ?? 'cleanup_failed';
    return primary.cleanupCode;
  }
}

async function readOwner(lock) {
  try {
    return JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'));
  } catch (cause) {
    if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return null;
    throw cause;
  }
}
async function writeOwner(lock, owner) {
  const pending = join(lock, `.owner-${randomUUID()}`);
  await writeFile(pending, JSON.stringify(owner), { flag: 'wx' });
  await rename(pending, join(lock, 'owner.json'));
}
/** Only a recorded owner process that has exited is recoverable. */
async function deadOwner(lock) {
  const owner = await readOwner(lock);
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0) return null;
  try {
    process.kill(owner.pid, 0);
    return null;
  } catch (cause) {
    return cause.code === 'ESRCH' ? owner : null;
  }
}

/** Host writer locks record their owner process. A scheduled job killed while
 * holding one must not block every later run, so a lock whose recorded owner
 * has exited is recovered; an unidentified or live owner remains busy. */
export async function acquireHostLock(lock, { onReclaim } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock);
    } catch (cause) {
      if (cause.code !== 'EEXIST') throw cause;
      const owner = attempt === 0 ? await deadOwner(lock) : null;
      if (!owner) throw error('writer_busy');
      const tomb = `${lock}.stale-${randomUUID()}`;
      await rename(lock, tomb);
      if ((await readOwner(tomb))?.pid !== owner.pid) {
        // Another process replaced the lock between the check and the move:
        // put it back, and report if that is impossible (inspect both paths).
        const busy = error('writer_busy');
        await cleanupAfter(() => rename(tomb, lock), busy);
        throw busy;
      }
      await onReclaim?.(owner);
      await rm(tomb, { recursive: true });
      continue;
    }
    await writeOwner(lock, { pid: process.pid, startedAt: Date.now() });
    return {
      update: (fields) => writeOwner(lock, { pid: process.pid, startedAt: Date.now(), ...fields }),
    };
  }
}

/** Host-only. Remove a recorded abandoned build, never anything outside .builds. */
export async function removeAbandonedBuild(store, build) {
  if (typeof build !== 'string' || !isAbsolute(build)) return;
  const builds = join(resolve(store), '.builds');
  if (!inside(builds, resolve(build)) || resolve(build) === builds) return;
  await removeOwned(resolve(build));
}

async function withWriter(store, work) {
  await ownedDirectory(store);
  const lock = join(store, '.writer');
  await acquireHostLock(lock, {
    // Pending publications exist only under this lock: a dead writer's remain.
    onReclaim: async () => {
      for (const name of await readdir(store))
        if (name.startsWith('.pending-')) await removeOwned(join(store, name));
    },
  });
  let primary;
  try {
    return await work();
  } catch (cause) {
    primary = cause;
    throw cause;
  } finally {
    await cleanupAfter(() => rm(lock, { recursive: true }), primary);
  }
}

/** Host-only. Never promote a task's receipt or mutable node_modules. The host
 * creates a clean build under .builds, runs isolated setup, then verifies again. */
export async function publishDependencySet({
  store = dependencyStoreRoot(),
  cwd,
  runtime,
  toolchain,
  verify,
  now = Date.now(),
}) {
  store = resolve(store);
  cwd = await realpath(cwd);
  if (!inside(join(store, '.builds'), cwd) || cwd === join(store, '.builds'))
    throw error('untrusted_build');
  return withWriter(store, async () => {
    if (!(await verify()).ready) throw error('verification_failed');
    const key = await dependencyIdentity(cwd, runtime);
    const parts = await partsFor(cwd, toolchain);
    const entries = await ownedDirectory(store, join(store, 'entries'));
    const pending = await mkdtemp(join(store, '.pending-'));
    let primary;
    try {
      const payload = await ownedDirectory(pending, join(pending, 'payload'));
      for (const part of parts) {
        await ownedDirectory(payload, dirname(join(payload, part)));
        await clone(join(cwd, part), join(payload, part));
      }
      const rows = await inventory(payload);
      // Record the build's own modes (not the clone's umask-adjusted ones).
      const modes = await originalModes(cwd, rows);
      if (!validModes(modes, rows)) throw error('unsupported_mode');
      const metadata = { schema: 2, key, runtime, parts, inventory: rows, modes, createdAt: now };
      await writeFile(join(pending, 'entry.json'), JSON.stringify(metadata), { flag: 'wx' });
      await permissions(pending, await inventory(pending), false);
      const destination = join(entries, key);
      if (await exists(destination)) {
        // Never replace an entry while another session could be reading it.
        const retained = JSON.parse(await readFile(join(destination, 'entry.json'), 'utf8'));
        if (
          JSON.stringify(await inventory(join(destination, 'payload'))) !==
          JSON.stringify(retained.inventory)
        )
          throw error('integrity_mismatch');
      } else {
        // macOS needs write permission on a directory moved between parents.
        // The OS sandbox, not mode bits, is the session trust boundary.
        await chmod(pending, 0o755);
        await rename(pending, destination);
        await chmod(destination, 0o555);
      }
      await recordLedgerUse(store, key, now);
      return { key, status: 'published' };
    } catch (cause) {
      primary = cause;
      throw cause;
    } finally {
      await cleanupAfter(() => removeOwned(pending), primary);
    }
  });
}

/** Host-only, read-only lookup: the published entry for this source, built
 * with the expected toolchain on this platform, if any. The toolchain part
 * names the Node/npm specification, so a new Node major (new ABI) rebuilds
 * rather than reusing an entry that tasks on the new runtime cannot match. */
export async function findDependencySet({ store = dependencyStoreRoot(), cwd, toolchain }) {
  if (!toolchainPattern.test(toolchain ?? '')) throw error('invalid_toolchain');
  const entries = join(store, 'entries');
  if (!(await exists(entries))) return null;
  for (const key of (await readdir(entries)).filter((name) => keyPattern.test(name)).sort()) {
    let metadata;
    try {
      metadata = JSON.parse(await readFile(join(entries, key, 'entry.json'), 'utf8'));
    } catch (cause) {
      if (cause.code === 'ENOENT' || cause instanceof SyntaxError) continue;
      throw cause;
    }
    if (metadata?.schema !== 2 || metadata.key !== key || !metadata.runtime) continue;
    if (
      metadata.runtime.platform !== process.platform ||
      metadata.runtime.arch !== process.arch ||
      !Array.isArray(metadata.parts) ||
      !metadata.parts.includes(toolchain)
    )
      continue;
    if ((await dependencyIdentity(cwd, metadata.runtime)) === key) return key;
  }
  return null;
}

/** Host-only. A scheduled run that finds main already seeded records a use. */
export async function recordDependencySetUse({
  store = dependencyStoreRoot(),
  key,
  now = Date.now(),
}) {
  if (!keyPattern.test(key ?? '')) throw error('invalid_entry');
  return withWriter(store, () => recordLedgerUse(store, key, now));
}

// The Claude Code OS sandbox refuses writes to these names anywhere in a task,
// including inside node_modules (for example a package's .idea or .gitmodules).
// They are editor and VCS metadata that no installed package loads at runtime.
const sandboxProtectedNames = new Set(['.vscode', '.idea', '.gitmodules', '.mcp.json']);
const sandboxProtectedPairs = [
  ['.claude', 'commands'],
  ['.claude', 'agents'],
  ['.git', 'hooks'],
];
export function sandboxProtectedPath(name) {
  const parts = name.split('/');
  return parts.some(
    (part, index) =>
      sandboxProtectedNames.has(part) ||
      sandboxProtectedPairs.some(
        ([parent, child]) => part === parent && parts[index + 1] === child,
      ),
  );
}

/** Clone a published payload. A task sandbox may refuse only the protected
 * metadata paths above; the caller verifies everything else that was cloned. */
async function clonePayload(source, target, cloneTree) {
  try {
    await cloneTree(source, target);
    return false;
  } catch (cause) {
    if (cause.code === 'ENOENT' || !(await exists(target))) throw cause;
    return cause;
  }
}

/** The clone must equal the entry, except that sandbox-refused protected paths
 * may be absent. Any other missing, extra or changed row is a mismatch. */
function verifiedInventory(actual, expected, partial) {
  if (!partial) return JSON.stringify(actual) === JSON.stringify(expected);
  const present = new Set(actual.map(([name]) => name));
  const required = expected.filter(([name]) => present.has(name) || !sandboxProtectedPath(name));
  return JSON.stringify(actual) === JSON.stringify(required);
}

/** Read-only store access. Stage and hash the private clone before any install
 * path is replaced. A missing or damaged entry falls back to isolated setup. */
export async function restoreDependencySet({
  store = dependencyStoreRoot(),
  cwd,
  platform = process.platform,
  cloneTree = clone,
}) {
  const entries = join(store, 'entries');
  if (!(await exists(entries)))
    // The store is a Mac host namespace. A Linux sandbox (OpenShell) without
    // it cannot use the store at all; say so rather than report a plain miss.
    return (await exists(store)) || platform === 'darwin'
      ? { status: 'miss', reason: 'store_not_seeded' }
      : { status: 'unavailable', reason: 'host_store_not_visible' };
  if ((await lstat(entries)).isSymbolicLink()) throw error('redirected_directory');
  cwd = await realpath(cwd);
  for (const key of (await readdir(entries)).filter((name) => keyPattern.test(name)).sort()) {
    const entry = join(entries, key);
    let temporary;
    let primary;
    let fallback;
    try {
      if (!(await lstat(entry)).isDirectory()) throw error('invalid_entry');
      const metadata = JSON.parse(await readFile(join(entry, 'entry.json'), 'utf8'));
      // Schema 1 entries lack original modes and can never match the schema 2
      // identity; host retention removes them.
      if (metadata?.schema === 1) continue;
      if (
        metadata?.schema !== 2 ||
        metadata.key !== key ||
        !metadata.runtime ||
        !Array.isArray(metadata.parts) ||
        !metadata.parts.every((part) => typeof part === 'string') ||
        !Array.isArray(metadata.inventory) ||
        !validModes(metadata.modes, metadata.inventory)
      )
        throw error('invalid_entry');
      if (metadata.runtime.platform !== process.platform || metadata.runtime.arch !== process.arch)
        continue;
      if ((await dependencyIdentity(cwd, metadata.runtime)) !== key) continue;
      const toolchain = metadata.parts.find((part) =>
        part.startsWith('.mitzo-devtools/toolchains/'),
      );
      // Parts are strictly limited; no arbitrary metadata-directed task writes.
      const allowed = new Set([
        'node_modules',
        toolchain,
        'packages/sqlite-file-owner/build',
        ...(await workspacePaths(cwd)).map((path) => `${path}/node_modules`),
      ]);
      if (
        !toolchain ||
        !toolchainPattern.test(toolchain) ||
        !metadata.parts.includes('node_modules') ||
        metadata.parts.some((part) => !allowed.has(part)) ||
        new Set(metadata.parts).size !== metadata.parts.length
      )
        throw error('invalid_entry');
      const scratch = await ownedDirectory(cwd, join(cwd, '.mitzo-devtools', 'tmp'));
      temporary = await mkdtemp(join(scratch, 'dependency-clone-'));
      const partial = await clonePayload(
        join(entry, 'payload'),
        join(temporary, 'payload'),
        cloneTree,
      );
      const payload = join(temporary, 'payload');
      const rows = await inventory(payload);
      if (!verifiedInventory(rows, metadata.inventory, partial)) {
        // A clone failure that is not explained by protected paths stays explicit.
        if (partial) throw partial;
        throw error('integrity_mismatch');
      }
      await permissions(payload, rows, true, metadata.modes);
      for (const part of metadata.parts) {
        const target = join(cwd, part);
        await ownedDirectory(cwd, dirname(target));
        const existing = await exists(target);
        if (existing?.isSymbolicLink() || (existing && !existing.isDirectory()))
          throw error('redirected_directory');
      }
      for (const part of metadata.parts) {
        const target = join(cwd, part);
        if (await exists(target)) await rename(target, join(temporary, `old-${randomUUID()}`));
        await rename(join(payload, part), target);
      }
      // APFS may not update atime. Sessions record use in their own writable
      // task; only the host adopts these bounded advisory receipts for LRU.
      const usage = join(temporary, 'usage.json');
      await writeFile(usage, JSON.stringify({ key }), { flag: 'wx' });
      await rename(usage, join(cwd, '.mitzo-devtools', 'dependency-store-use.json'));
      return {
        status: 'hit',
        key,
        clone: process.platform === 'darwin' ? 'apfs' : 'reflink-or-copy',
      };
    } catch (cause) {
      primary = cause;
      if (
        ['integrity_mismatch', 'unsafe_link', 'invalid_entry', 'ENOENT'].includes(cause.code) ||
        cause instanceof SyntaxError
      )
        return (fallback = {
          status: 'invalid',
          reason: cause.code === 'ENOENT' ? 'entry_removed' : (cause.code ?? 'invalid_entry'),
        });
      throw cause;
    } finally {
      if (temporary) {
        const cleanupCode = await cleanupAfter(() => removeOwned(temporary), primary);
        if (fallback && cleanupCode) fallback.cleanupReason = 'cleanup_failed';
      }
    }
  }
  return { status: 'miss', reason: 'identity_not_seeded' };
}

// Per-host copies of caches every task otherwise builds or downloads itself.
// Tasks receive private copy-on-write clones; they never write these copies.
export const sharedCacheKinds = [
  'toolchains',
  'node-gyp',
  'npm-cache',
  'cargo-registry',
  'rust-toolchain',
];
const sharedRetention = {
  toolchains: 2,
  'node-gyp': 2,
  'npm-cache': 1,
  'cargo-registry': 1,
  'rust-toolchain': 2,
};
// Rust toolchains are keyed `<version>-<host triple>` and selected by the
// channel a repository pins (`1.96.1`, `stable`). A key starts with a digit, so
// it can never name the usage ledger, a hidden file or a parent directory.
const rustToolchainKey = /^[0-9][a-z0-9._-]{0,127}$/;
// Components a seeded toolchain carries beyond rustup's minimal profile. A task
// pin asking only for these is served from the store.
export const SEEDED_TOOLCHAIN_COMPONENTS = ['clippy', 'rustfmt'];
/** Whether a stored toolchain carries every promised component. One that does
 * not is neither served nor counted as seeded, and is replaced when reseeded. */
export const hasSeededComponents = (metadata) =>
  SEEDED_TOOLCHAIN_COMPONENTS.every((name) => metadata?.components?.includes?.(name));
export const rustChannelPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const sharedKey = (kind) => (kind === 'rust-toolchain' ? rustToolchainKey : keyPattern);
const sharedSelector = (kind) => (kind === 'rust-toolchain' ? rustChannelPattern : keyPattern);

async function outdatedToolchain(kind, entry) {
  if (kind !== 'rust-toolchain' || !(await exists(entry))) return false;
  try {
    return !hasSeededComponents(JSON.parse(await readFile(join(entry, 'entry.json'), 'utf8')));
  } catch (cause) {
    // An unreadable entry is never served either, for example after an
    // interrupted replacement.
    if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return true;
    throw cause;
  }
}

/** Host-only, from a fresh trusted build. An existing key is never replaced
 * while a task could be cloning it; retention removes superseded keys. Only a
 * toolchain without the promised components, which no task is served, is. */
export async function publishSharedCache({
  store = dependencyStoreRoot(),
  kind,
  key,
  // Optional task-computable lookup key when `key` itself is not (toolchains
  // are keyed by resolved versions but selected by specification).
  selector,
  source,
  now = Date.now(),
}) {
  if (
    !sharedCacheKinds.includes(kind) ||
    !sharedKey(kind).test(key ?? '') ||
    (selector !== undefined && !sharedSelector(kind).test(selector))
  )
    throw error('invalid_shared_cache');
  store = resolve(store);
  source = await realpath(source);
  if (!inside(join(store, '.builds'), source)) throw error('untrusted_build');
  return withWriter(store, async () => {
    const parent = await ownedDirectory(store, join(store, 'shared', kind));
    const destination = join(parent, key);
    const outdated = await outdatedToolchain(kind, destination);
    if (outdated || !(await exists(destination))) {
      const pending = await mkdtemp(join(store, '.pending-'));
      let primary;
      try {
        await clone(source, join(pending, 'payload'));
        const rows = await inventory(join(pending, 'payload'));
        const modes = await originalModes(source, rows);
        if (!validModes(modes, rows)) throw error('unsupported_mode');
        const metadata = {
          schema: 1,
          kind,
          key,
          ...(selector ? { selector } : {}),
          ...(kind === 'rust-toolchain' ? { components: SEEDED_TOOLCHAIN_COMPONENTS } : {}),
          inventory: rows,
          modes,
          createdAt: now,
        };
        await writeFile(join(pending, 'entry.json'), JSON.stringify(metadata), { flag: 'wx' });
        await permissions(pending, await inventory(pending), false);
        await chmod(pending, 0o755);
        if (outdated) await removeOwned(destination);
        await rename(pending, destination);
        await chmod(destination, 0o555);
      } catch (cause) {
        primary = cause;
        throw cause;
      } finally {
        await cleanupAfter(() => removeOwned(pending), primary);
      }
    }
    // Keep the newest keys of this kind (by publication, re-publication or use).
    const ledger = await readSharedLedger(parent);
    ledger[key] = now;
    const keep = Object.entries(ledger)
      .sort(([a, x], [b, y]) => y - x || b.localeCompare(a))
      .slice(0, sharedRetention[kind])
      .map(([name]) => name);
    const removed = [];
    for (const name of (await readdir(parent)).filter((name) => sharedKey(kind).test(name))) {
      if (keep.includes(name)) continue;
      await removeOwned(join(parent, name));
      removed.push(name);
    }
    await writeSharedLedger(parent, Object.fromEntries(keep.map((k) => [k, ledger[k]])));
    return { kind, key, status: 'published', removed };
  });
}

async function readSharedLedger(parent) {
  const path = join(parent, 'usage.json');
  return (await exists(path)) ? JSON.parse(await readFile(path, 'utf8')) : {};
}
async function writeSharedLedger(parent, ledger) {
  const pending = join(parent, `.usage-${randomUUID()}`);
  await writeFile(pending, JSON.stringify(ledger), { flag: 'wx' });
  await rename(pending, join(parent, 'usage.json'));
}

/** How many keys of a shared kind retention keeps. */
export const sharedCacheRetention = (kind) => sharedRetention[kind];

/** Host-only. Record that a stored shared copy is still in use, so a later
 * publication of the same kind does not prune it as superseded. Returns
 * false when the key is no longer stored. */
export async function recordSharedCacheUse({
  store = dependencyStoreRoot(),
  kind,
  key,
  now = Date.now(),
}) {
  if (!sharedCacheKinds.includes(kind) || !sharedKey(kind).test(key ?? ''))
    throw error('invalid_shared_cache');
  store = resolve(store);
  return withWriter(store, async () => {
    const parent = join(store, 'shared', kind);
    if (!(await exists(join(parent, key)))) return false;
    const ledger = await readSharedLedger(parent);
    ledger[key] = now;
    await writeSharedLedger(parent, ledger);
    return true;
  });
}

/** Task-side, read-only store access. Clones a verified shared cache into an
 * empty task directory (or replaces an unverified one when `replace`). A
 * missing, removed or damaged copy is reported and the task proceeds without. */
export async function restoreSharedCache({
  store = dependencyStoreRoot(),
  kind,
  key,
  selector,
  target,
  replace = false,
}) {
  if (!sharedCacheKinds.includes(kind)) throw error('invalid_shared_cache');
  const parent = join(store, 'shared', kind);
  if (!(await exists(parent))) return { status: 'miss' };
  if ((await lstat(parent)).isSymbolicLink()) throw error('redirected_directory');
  target = resolve(target);
  const current = await exists(target);
  if (current && (!current.isDirectory() || current.isSymbolicLink()))
    throw error('redirected_directory');
  if (current && !replace && (await readdir(target)).length) return { status: 'present' };
  let selected = key;
  if (selected === undefined) {
    // Without a task-computable key, use the newest copy (of this selector).
    let newest = -1;
    for (const name of (await readdir(parent)).filter((name) => sharedKey(kind).test(name))) {
      try {
        const metadata = JSON.parse(await readFile(join(parent, name, 'entry.json'), 'utf8'));
        if (selector !== undefined && metadata?.selector !== selector) continue;
        if (kind === 'rust-toolchain' && !hasSeededComponents(metadata)) continue;
        if (Number.isFinite(metadata?.createdAt) && metadata.createdAt > newest)
          [newest, selected] = [metadata.createdAt, name];
      } catch (cause) {
        if (cause.code !== 'ENOENT' && !(cause instanceof SyntaxError)) throw cause;
      }
    }
  }
  if (!sharedKey(kind).test(selected ?? '') || !(await exists(join(parent, selected))))
    return { status: 'miss' };
  const entry = join(parent, selected);
  const temporary = await mkdtemp(join(dirname(target), '.shared-'));
  let primary;
  let fallback;
  try {
    const metadata = JSON.parse(await readFile(join(entry, 'entry.json'), 'utf8'));
    if (
      metadata?.schema !== 1 ||
      metadata.kind !== kind ||
      metadata.key !== selected ||
      !Array.isArray(metadata.inventory) ||
      !validModes(metadata.modes, metadata.inventory)
    )
      throw error('invalid_entry');
    const payload = join(temporary, 'payload');
    await clone(join(entry, 'payload'), payload);
    const rows = await inventory(payload);
    if (JSON.stringify(rows) !== JSON.stringify(metadata.inventory))
      throw error('integrity_mismatch');
    await permissions(payload, rows, true, metadata.modes);
    if (current) await rename(target, join(temporary, 'previous'));
    await rename(payload, target);
    return { status: 'hit', key: selected };
  } catch (cause) {
    primary = cause;
    if (
      ['integrity_mismatch', 'unsafe_link', 'invalid_entry', 'ENOENT'].includes(cause.code) ||
      cause instanceof SyntaxError
    )
      return (fallback = {
        status: 'invalid',
        reason: cause.code === 'ENOENT' ? 'entry_removed' : (cause.code ?? 'invalid_entry'),
      });
    // Shared caches are an optimisation: any other clone failure (another
    // volume, a read denial) is reported and the task installs privately.
    // A redirected task destination remains an explicit refusal.
    if (['redirected_directory', 'workspace_escape'].includes(cause.code)) throw cause;
    const code =
      typeof cause.code === 'string' && /^[A-Za-z_]{1,64}$/.test(cause.code)
        ? cause.code
        : 'clone_failed';
    return (fallback = { status: 'failed', reason: code });
  } finally {
    const cleanupCode = await cleanupAfter(() => removeOwned(temporary), primary);
    if (fallback && cleanupCode) fallback.cleanupReason = 'cleanup_failed';
  }
}

// One Playwright browser installation per host, staged by the host job and
// selected only for the exact Playwright version a task has installed.
export const sharedBrowsersMarker = 'mitzo-browsers.json';
export async function hostPlaywrightBrowsers({
  store,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (env.PLAYWRIGHT_BROWSERS_PATH)
    return { status: 'configured', path: env.PLAYWRIGHT_BROWSERS_PATH };
  if (platform !== 'darwin') return { status: 'unavailable' };
  // Resolved only now: CI containers can run as a uid without a passwd entry,
  // where os.userInfo() throws, and they always set PLAYWRIGHT_BROWSERS_PATH.
  const path = join(store ?? dependencyStoreRoot(), 'shared', 'playwright-browsers');
  const read = async (file) => {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (cause) {
      if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return null;
      throw cause;
    }
  };
  const marker = await read(join(path, sharedBrowsersMarker));
  if (!marker) return { status: 'not_seeded' };
  const installed = await read(join(cwd, 'node_modules', 'playwright-core', 'package.json'));
  if (!installed?.version || installed.version !== marker.version)
    return { status: 'version_mismatch' };
  return { status: 'shared', path };
}

/** Task-side. Keep the advisory receipt fresh while the task still uses the
 * entry's dependencies; drop it once a private install replaced them. */
export async function recordDependencyUse({ cwd, key, current }) {
  const path = join(cwd, '.mitzo-devtools', 'dependency-store-use.json');
  let receipt = null;
  try {
    if (current) receipt = JSON.parse(await readFile(path, 'utf8'));
  } catch (cause) {
    if (cause.code === 'ENOENT') return;
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  if (receipt?.key !== key) return rm(path, { force: true });
  const now = new Date();
  await lutimes(path, now, now);
}

/** Directories that hold task workspaces of every kind: ordinary and Symposium
 * specialist tasks, repository tasks, and Claude/Cursor session worktrees. */
export function defaultConsumerContainers(
  env = process.env,
  home = userInfo().homedir,
  // Secondary repositories (.mitzo.json `repos`) get session worktrees too.
  repositories = [],
) {
  const containers = [
    env.MITZO_ORDINARY_TASK_ROOT || join(home, '.local', 'share', 'mitzo', 'ordinary-tasks'),
  ];
  for (const repository of [env.REPO_PATH, ...repositories])
    if (typeof repository === 'string' && isAbsolute(repository))
      for (const path of ['.claude/worktrees', '.claude/repository-tasks', '.cursor/worktrees'])
        containers.push(join(repository, path));
  return [...new Set(containers)];
}

const consumerSkip = new Set(['node_modules', '.git', '.mitzo-devtools']);
/** Host-only, bounded. Finds task checkouts (directories holding .mitzo-devtools)
 * up to `maxDepth` below each container: every workspace, then only hidden or
 * lockfile-bearing children (nested clones such as .repository-tasks/<repo>).
 * Symlinks and dependency trees are never followed. Results are advisory: they
 * affect retention only. Unreadable directories are counted, not fatal. */
export async function managedDependencyConsumers({
  containers = defaultConsumerContainers(),
  maxDepth = 4,
  limit = 200_000,
} = {}) {
  const roots = new Set();
  let visited = 0;
  let unreadable = 0;
  async function visit(directory, depth) {
    if (++visited > limit) throw error('consumer_scan_limit');
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      if (['ENOENT', 'ENOTDIR'].includes(cause.code)) return;
      if (!['EACCES', 'EPERM'].includes(cause.code)) throw cause;
      unreadable += 1;
      return;
    }
    if (children.some((child) => child.name === '.mitzo-devtools' && child.isDirectory()))
      roots.add(directory);
    if (depth >= maxDepth) return;
    for (const child of children) {
      if (!child.isDirectory() || consumerSkip.has(child.name)) continue;
      const path = join(directory, child.name);
      if (
        depth === 0 ||
        child.name.startsWith('.') ||
        basename(directory).startsWith('.') ||
        (await exists(join(path, 'package-lock.json')))
      )
        await visit(path, depth + 1);
    }
  }
  for (const container of containers) await visit(resolve(container), 0);
  return { roots: [...roots], unreadable };
}

const receiptLimit = 1024;
async function usageReceipts(roots, now) {
  const usage = {};
  for (const root of roots) {
    const directory = join(root, '.mitzo-devtools');
    const path = join(directory, 'dependency-store-use.json');
    // Task receipts are advisory only: never follow a redirected directory or
    // file, retain payloads, or let a receipt expand the candidate deletion set.
    if (!(await exists(directory))) continue;
    if ((await realpath(directory)) !== resolve(directory)) continue;
    let file;
    try {
      // O_NONBLOCK: a task-planted FIFO must not block host setup (and its
      // writer locks) before the isFile() check below rejects it.
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > receiptLimit ||
        info.uid !== process.getuid?.()
      )
        continue;
      // Enforce the bound while reading too: the file can grow after stat().
      const bytes = Buffer.alloc(receiptLimit + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > receiptLimit) continue;
      const receipt = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      if (keyPattern.test(receipt?.key ?? ''))
        usage[receipt.key] = Math.max(usage[receipt.key] ?? 0, Math.min(now, info.mtimeMs));
    } catch (cause) {
      // A removed, redirected or malformed task hint grants no retention claim.
      if (!['ENOENT', 'ELOOP', 'ENOTDIR'].includes(cause.code) && !(cause instanceof SyntaxError))
        throw cause;
    } finally {
      if (file) await file.close();
    }
  }
  return usage;
}

/** Host-only LRU. Private session receipts update a host-owned ledger, without
 * granting any session writes to entries or trusting atime on APFS. */
export async function pruneDependencyStore({
  store = dependencyStoreRoot(),
  maxEntries = 8,
  maxAgeMs = 30 * 86400_000,
  now = Date.now(),
  usageRoots = [],
} = {}) {
  if (
    !Number.isInteger(maxEntries) ||
    maxEntries < 1 ||
    !Number.isFinite(maxAgeMs) ||
    maxAgeMs <= 0
  )
    throw error('invalid_retention');
  return withWriter(store, async () => {
    const entries = join(store, 'entries');
    if (!(await exists(entries))) return [];
    const candidates = [];
    const ledgerPath = join(store, 'usage.json');
    const previous = (await exists(ledgerPath))
      ? JSON.parse(await readFile(ledgerPath, 'utf8'))
      : {};
    const usage = await usageReceipts(usageRoots, now);
    for (const key of (await readdir(entries)).filter((name) => keyPattern.test(name))) {
      const path = join(entries, key);
      if (!(await lstat(path)).isDirectory()) throw error('invalid_entry');
      const metadata = JSON.parse(await readFile(join(path, 'entry.json'), 'utf8'));
      if (![1, 2].includes(metadata.schema) || metadata.key !== key) throw error('invalid_entry');
      if (!Number.isFinite(metadata.createdAt)) throw error('invalid_entry');
      // Schema 1 entries are unusable by restore; retention always removes them.
      const legacy = metadata.schema === 1;
      candidates.push({
        key,
        path,
        legacy,
        // A live task (recent receipt) keeps its entry regardless of the count.
        live: !legacy && Number.isFinite(usage[key]) && now - usage[key] <= maxAgeMs,
        used: legacy
          ? 0
          : Math.max(
              Math.min(now, metadata.createdAt),
              Number.isFinite(previous[key]) ? Math.min(now, previous[key]) : 0,
              usage[key] ?? 0,
            ),
      });
    }
    candidates.sort((a, b) => b.used - a.used || b.key.localeCompare(a.key));
    const removed = [];
    for (const [index, item] of candidates.entries()) {
      // Live entries may exceed the entry bound, up to a hard ceiling of twice
      // it: a pruned entry never breaks a task's existing private clone.
      if (
        (item.live && index < 2 * maxEntries) ||
        (!item.legacy && index < maxEntries && now - item.used <= maxAgeMs)
      )
        continue;
      await removeOwned(item.path);
      removed.push(item.key);
    }
    const pending = join(store, `.usage-${randomUUID()}`);
    await writeFile(
      pending,
      JSON.stringify(
        Object.fromEntries(
          candidates
            .filter((item) => !removed.includes(item.key))
            .map((item) => [item.key, item.used]),
        ),
      ),
      { flag: 'wx' },
    );
    await rename(pending, ledgerPath);
    return removed;
  });
}
