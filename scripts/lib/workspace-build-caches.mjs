// Task-side provisioning of a workspace's build caches. The server runs this
// file inside the task's OS sandbox (writable: the workspace only), so every
// path operation here is confined like the task's own commands; nothing below
// trusts the workspace contents for host authority.
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  ownedDirectory,
  restoreSharedCache,
  rustChannelPattern,
  SEEDED_TOOLCHAIN_COMPONENTS,
} from './dependency-store.mjs';

export const BUILD_CACHE_DIRECTORIES = ['cargo-home', 'npm-cache', 'rust-toolchains'];
export const DEVTOOLS = '.mitzo-devtools';
export const SELECTION = 'selection.json';
export const TOOLCHAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PIN_SCAN_LIMIT = 200;

async function present(path) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return (await readdir(path)).length ? 'full' : 'empty';
  } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  }
}

/** Read a small task-writable regular file, or null. The host also reads
 * these files: O_NOFOLLOW refuses a swapped-in link and O_NONBLOCK a planted
 * FIFO, and the descriptor (not the path) is checked and read, bounded. */
export async function readTaskFile(path, limit = 4096) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) return null;
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return bytesRead > limit ? null : bytes.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}
const readSmallFile = readTaskFile;

/** A structured pin the seed can serve: no path or targets, the minimal or
 * default profile, and only components the seed installs (clippy, rustfmt). */
function seededShape(text) {
  if (/^\s*(?:targets|path)\s*=/m.test(text)) return false;
  const profile = /^\s*profile\s*=\s*["']([^"'\n]*)["']\s*$/m.exec(text);
  if (/^\s*profile\s*=/m.test(text) && !['minimal', 'default'].includes(profile?.[1] ?? ''))
    return false;
  if (!/^\s*components\s*=/m.test(text)) return true;
  const list = /^\s*components\s*=\s*\[([^\]]*)\]/m.exec(text)?.[1];
  if (list === undefined) return false;
  const items = list
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.every((item) => {
    const name = /^["']([^"']+)["']$/.exec(item)?.[1];
    return !!name && SEEDED_TOOLCHAIN_COMPONENTS.includes(name);
  });
}

/** A checkout's pin: null without a pin file, `{ channel }` for a supported
 * seeded shape, `{ unsupported }` otherwise (a path toolchain, targets, an
 * unusual channel, or components the seed does not install). */
export async function pinIn(directory) {
  const toml = await readSmallFile(join(directory, 'rust-toolchain.toml'));
  const text = toml ?? (await readSmallFile(join(directory, 'rust-toolchain')));
  if (text === null) {
    const exists = async (name) => !!(await lstat(join(directory, name)).catch(() => null));
    // An unreadable or oversized pin file is still a pin.
    return (await exists('rust-toolchain.toml')) || (await exists('rust-toolchain'))
      ? { unsupported: true }
      : null;
  }
  const structured = /[[=]/.test(text);
  const channel = structured
    ? /^\s*channel\s*=\s*["']([^"'\n]+)["']\s*$/m.exec(text)?.[1]
    : text.trim().split('\n')[0]?.trim();
  if (structured && !seededShape(text)) return { unsupported: true };
  return channel && rustChannelPattern.test(channel) ? { channel } : { unsupported: true };
}

/** Pins of the workspace and its immediate (and .repository-tasks) checkouts. */
export async function rustPins(root) {
  const candidates = [root];
  const children = async (directory) => {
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
  const channels = new Set();
  let unsupported = false;
  for (const directory of candidates.slice(0, PIN_SCAN_LIMIT)) {
    const pin = await pinIn(directory);
    if (pin?.channel) channels.add(pin.channel);
    if (pin?.unsupported) unsupported = true;
  }
  return { channels: [...channels], unsupported };
}

/** The single channel a toolchain may be provided for, or why there is none.
 * RUSTUP_TOOLCHAIN overrides every checkout's pin and the host default, so a
 * toolchain is provided only for one exact, supported pin. */
export async function toolchainPin(root) {
  const pins = await rustPins(root);
  if (pins.unsupported) return { reason: 'unsupported_pin' };
  if (pins.channels.length > 1) return { reason: 'ambiguous_pin' };
  if (!pins.channels.length) return { reason: 'unpinned' };
  return { channel: pins.channels[0] };
}

export function parseSelection(text) {
  try {
    const value = JSON.parse(text);
    const pin =
      typeof value?.pin === 'string' && rustChannelPattern.test(value.pin) ? value.pin : null;
    const key = typeof value?.key === 'string' && TOOLCHAIN_NAME.test(value.key) ? value.key : null;
    return { pin, key };
  } catch {
    return null;
  }
}

const restoreStatus = (result) =>
  result.status === 'invalid' || result.status === 'failed'
    ? `${result.status}:${result.reason}`
    : result.status;

async function provisionDirectory(store, root, kind, name, keepEmpty) {
  const target = join(root, DEVTOOLS, name);
  if ((await present(target)) === 'full') return 'present';
  const status = restoreStatus(await restoreSharedCache({ store, kind, target }));
  if (status !== 'hit' && keepEmpty && !(await present(target))) await mkdir(target);
  return status;
}

async function writeSelection(parent, pin, key) {
  const pending = join(parent, `.selection-${randomUUID()}`);
  await writeFile(pending, JSON.stringify({ schema: 1, pin, key }), { flag: 'wx' });
  await rename(pending, join(parent, SELECTION));
}

async function provisionToolchain(store, root) {
  const parent = join(root, DEVTOOLS, 'rust-toolchains');
  const pin = await toolchainPin(root);
  const selection = parseSelection((await readSmallFile(join(parent, SELECTION))) ?? '');
  if (!pin.channel) {
    if (selection?.key) await writeSelection(parent, null, null);
    return pin.reason;
  }
  if (
    selection?.key &&
    selection.pin === pin.channel &&
    (await present(join(parent, selection.key, 'bin'))) === 'full'
  )
    return 'present';
  await ownedDirectory(root, parent);
  const incoming = join(parent, `.incoming-${randomUUID()}`);
  let key = null;
  let status;
  try {
    // Selected by the channel exactly as the repository pins it.
    const result = await restoreSharedCache({
      store,
      kind: 'rust-toolchain',
      selector: pin.channel,
      target: incoming,
    });
    status = restoreStatus(result);
    if (result.status === 'hit') {
      if (!TOOLCHAIN_NAME.test(result.key))
        throw Object.assign(Error('key'), { code: 'invalid_entry' });
      key = result.key;
      const destination = join(parent, key);
      if (await present(destination)) await rm(incoming, { recursive: true, force: true });
      else await rename(incoming, destination);
      // Confined by the sandbox to this workspace, like any task deletion.
      if (selection?.key && selection.key !== key)
        await rm(join(parent, selection.key), { recursive: true, force: true });
    }
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
  await writeSelection(parent, pin.channel, key);
  return status;
}

/** Keep `.mitzo-devtools/` out of a self-contained checkout's Git status. A
 * linked worktree's exclude file is outside the workspace; the host writes it. */
async function excludeInWorkspaceGit(root) {
  const info = join(root, '.git', 'info');
  try {
    const dotGit = await lstat(join(root, '.git'));
    if (!dotGit.isDirectory()) return;
    await mkdir(info, { recursive: true });
    const exclude = join(info, 'exclude');
    const text = (await readSmallFile(exclude, 1024 * 1024)) ?? '';
    const lines = text.split('\n').map((line) => line.trim());
    if ([`${DEVTOOLS}/`, `/${DEVTOOLS}/`, DEVTOOLS, `/${DEVTOOLS}`].some((l) => lines.includes(l)))
      return;
    await writeFile(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}${DEVTOOLS}/\n`, {
      flag: 'a',
    });
  } catch {
    // Git may protect parts of .git from task writes; the caches still work.
  }
}

/** Clone missing caches into `root`. An empty npm cache is kept on a miss (it
 * replaces a per-launch one); an empty CARGO_HOME is not, so a miss leaves the
 * host's own ~/.cargo configuration in effect. */
export async function provisionBuildCaches({ root, store }) {
  root = resolve(root);
  await ownedDirectory(root, join(root, DEVTOOLS)).catch((cause) => {
    if (cause && typeof cause === 'object') cause.stage = 'devtools';
    throw cause;
  });
  await excludeInWorkspaceGit(root);
  const stage = (name) => (cause) => {
    if (cause && typeof cause === 'object') cause.stage ??= name;
    throw cause;
  };
  const [cargo, npm, rust] = await Promise.all([
    provisionDirectory(store, root, 'cargo-registry', 'cargo-home', false).catch(stage('cargo')),
    provisionDirectory(store, root, 'npm-cache', 'npm-cache', true).catch(stage('npm')),
    provisionToolchain(store, root).catch(stage('rust-toolchain')),
  ]);
  return { 'cargo-registry': cargo, 'npm-cache': npm, 'rust-toolchain': rust };
}

/** Whether `provisionBuildCaches` would change nothing (read-only). */
export async function buildCachesCurrent(root) {
  const devtools = join(root, DEVTOOLS);
  if ((await present(join(devtools, 'cargo-home'))) !== 'full') return false;
  if ((await present(join(devtools, 'npm-cache'))) !== 'full') return false;
  const pin = await toolchainPin(root);
  const parent = join(devtools, 'rust-toolchains');
  const selection = parseSelection((await readSmallFile(join(parent, SELECTION))) ?? '');
  if (!pin.channel) return !selection?.key;
  return (
    !!selection?.key &&
    selection.pin === pin.channel &&
    (await present(join(parent, selection.key, 'bin'))) === 'full'
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, store] = process.argv.slice(2);
  provisionBuildCaches({ root, store }).then(
    (kinds) => process.stdout.write(`${JSON.stringify({ kinds })}\n`),
    (cause) => {
      const code = typeof cause?.code === 'string' ? cause.code : 'provision_failed';
      const stage = typeof cause?.stage === 'string' ? cause.stage : 'provision';
      const message = String(cause?.message ?? cause).slice(0, 300);
      process.stdout.write(`${JSON.stringify({ error: code, stage, message })}\n`);
      process.exitCode = 1;
    },
  );
}
