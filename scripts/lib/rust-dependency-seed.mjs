import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, parse } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import {
  ownedDirectory,
  publishSharedCache,
  recordSharedCacheUse,
  removeAbandonedBuild,
  rustChannelPattern,
  SEEDED_TOOLCHAIN_COMPONENTS,
  hasSeededComponents,
  sharedCacheRetention,
} from './dependency-store.mjs';
import { failureCode, git, snapshotCommit } from './host-commands.mjs';

// Host-only seeding of the shared Rust caches (`rust-toolchain`,
// `cargo-registry`) for the repositories an operator configured. It runs under
// the host setup lock, inside that run's protected build, and every failure is
// reported per repository or channel instead of failing the Node seed.

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const coded = (code) => Object.assign(new Error(`Rust seeding: ${code}`), { code });
const reason = (cause) => failureCode(cause) ?? 'failed';
const day = 24 * 60 * 60 * 1000;
const commandLimits = { timeout: 30 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 };
// What tasks receive: download caches only. Extracted sources, installed
// binaries, configuration and credentials never leave the host build.
const registrySubset = ['registry/index', 'registry/cache', 'git/db'];
const exactVersion = /^\d+\.\d+\.\d+$/;
// An exact version or a dated nightly/beta never changes; any other channel
// (`stable`, `nightly`, `1.96`) is re-resolved at most once a day.
const moving = (channel) =>
  !exactVersion.test(channel) && !/^(?:nightly|beta)-\d{4}-\d{2}-\d{2}$/.test(channel);
const hostTriples = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
};

/** The host PATH, then rustup's standard location (launchd's PATH is minimal). */
export const defaultRustSearchPath = () =>
  [process.env.PATH, join(userInfo().homedir, '.cargo', 'bin')].filter(Boolean).join(delimiter);

async function exists(path) {
  try {
    return await lstat(path);
  } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  }
}

async function findExecutable(name, searchPath) {
  for (const directory of searchPath.split(delimiter).filter(isAbsolute)) {
    try {
      await access(join(directory, name), constants.X_OK);
      return join(directory, name);
    } catch (cause) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(cause.code)) throw cause;
    }
  }
  return null;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (cause) {
    if (['ENOENT', 'ENOTDIR'].includes(cause.code) || cause instanceof SyntaxError) return null;
    throw cause;
  }
}

/** The channel a repository pins, as rustup reads it (legacy file first). */
async function toolchainPin(source) {
  for (const name of ['rust-toolchain', 'rust-toolchain.toml']) {
    let text;
    try {
      text = await readFile(join(source, name), 'utf8');
    } catch (cause) {
      if (cause.code === 'ENOENT') continue;
      throw cause;
    }
    const channel =
      /^\s*channel\s*=\s*["']([^"']*)["']/m.exec(text)?.[1] ??
      (name === 'rust-toolchain' && !text.includes('[') ? text.trim() : undefined);
    if (!rustChannelPattern.test(channel ?? '')) throw coded('unsupported_toolchain_pin');
    return channel;
  }
  return null;
}

/** Snapshot a configured repository's default branch. `origin/HEAD` is the
 * remote default branch as the operator last fetched it: the reviewed state,
 * whichever branch the checkout has. Nothing in the snapshot is executed. */
async function snapshotRepository({ repository, source, home }) {
  let commit;
  try {
    const resolved = ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}'];
    commit = (await git(['-C', repository, ...resolved], home)).stdout.trim();
  } catch (cause) {
    // `--quiet` exits 1 only for a missing ref; anything else keeps its code.
    throw cause.code === 1 ? coded('no_default_branch') : cause;
  }
  await snapshotCommit(repository, source, commit);
  let lock;
  try {
    lock = await readFile(join(source, 'Cargo.lock'));
  } catch (cause) {
    throw cause.code === 'ENOENT' ? coded('no_cargo_lock') : cause;
  }
  // Repository cargo configuration (credential providers, source replacement,
  // registries) never applies to the host fetch; the link itself is removed.
  await rm(join(source, '.cargo'), { recursive: true, force: true });
  return { lock: sha256(lock), channel: await toolchainPin(source) };
}

async function seededToolchains(parent) {
  const seeded = [];
  for (const key of (await exists(parent)) ? await readdir(parent) : []) {
    if (!/^\d/.test(key)) continue;
    const metadata = await readJson(join(parent, key, 'entry.json'));
    if (hasSeededComponents(metadata)) seeded.push({ key, selector: metadata.selector });
  }
  return seeded;
}

/** The minimal profile plus the components agents run on every change. */
const TOOLCHAIN_PROFILE = [
  '--profile',
  'minimal',
  ...SEEDED_TOOLCHAIN_COMPONENTS.flatMap((component) => ['--component', component]),
];

/** Install `channel` into a private rustup home inside the build and read its
 * key (`<version>-<host triple>`; prerelease versions add the commit date,
 * because every nightly reports the same `release`). */
async function installToolchain({ root, channel, index, rustup, run, home }) {
  const rustupHome = join(root, `rustup-${index}`);
  await run(rustup, ['toolchain', 'install', channel, ...TOOLCHAIN_PROFILE, '--no-self-update'], {
    cwd: parse(root).root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      RUSTUP_HOME: rustupHome,
      CARGO_HOME: join(root, `rustup-cargo-${index}`),
    },
    ...commandLimits,
  });
  const toolchains = join(rustupHome, 'toolchains');
  const installed = [];
  for (const name of await readdir(toolchains))
    if ((await lstat(join(toolchains, name))).isDirectory()) installed.push(name);
  if (installed.length !== 1) throw coded('toolchain_not_installed');
  const directory = join(toolchains, installed[0]);
  const { stdout } = await run(join(directory, 'bin', 'rustc'), ['-vV'], {
    env: { PATH: process.env.PATH, HOME: home },
    ...commandLimits,
  });
  const field = (name) => new RegExp(`^${name}: (\\S+)$`, 'm').exec(stdout)?.[1];
  const release = field('release');
  const version = release?.includes('-') ? `${release}-${field('commit-date')}` : release;
  return { key: `${version}-${field('host')}`, directory };
}

/** Seed one toolchain per pinned channel, up to the kind's retention bound.
 * Every toolchain still in use is recorded before anything is published, so a
 * new key never prunes one that a configured repository pins. An existing key
 * is never republished; each channel's resolution is recorded host-side so it
 * is not reinstalled on every run. Returns a status and a usable directory
 * (the stored copy, or the build's own install) per channel. */
async function seedToolchains({ store, root, channels, rustup, run, home, now }) {
  const parent = join(store, 'shared', 'rust-toolchain');
  const statuses = {};
  const directories = new Map();
  const limit = sharedCacheRetention('rust-toolchain');
  for (const channel of channels.slice(limit)) statuses[channel] = 'skipped:retention_limit';
  const seeded = await seededToolchains(parent);
  const statePath = join(parent, '.resolved.json');
  const resolved = (await readJson(statePath)) ?? {};
  const payload = (key) => join(parent, key, 'payload');
  const use = (key) => recordSharedCacheUse({ store, kind: 'rust-toolchain', key, now });
  const triple = hostTriples[`${process.platform}-${process.arch}`];
  // Tasks select by channel: a key stored under another channel is reported.
  const reported = (channel, selector) => (selector === channel ? 'current' : `shared:${selector}`);
  const due = [];
  for (const channel of channels.slice(0, limit)) {
    const last = seeded.some(({ key }) => key === resolved[channel]?.key)
      ? resolved[channel]
      : undefined;
    let key;
    if (last && (!moving(channel) || now - last.at < day)) key = last.key;
    else if (!moving(channel)) {
      const predicted = exactVersion.test(channel) && triple && `${channel}-${triple}`;
      key = seeded.find((entry) => entry.selector === channel || entry.key === predicted)?.key;
    }
    if (key && (await use(key))) {
      statuses[channel] = reported(channel, seeded.find((entry) => entry.key === key).selector);
      directories.set(channel, payload(key));
    } else due.push({ channel, stale: last?.key });
  }
  // A due re-resolution that fails keeps using the last resolved copy.
  const fallBack = async ({ channel, stale }, cause) => {
    if (stale && (await use(stale))) {
      statuses[channel] = `stale:${reason(cause)}`;
      directories.set(channel, payload(stale));
    } else statuses[channel] = `failed:${reason(cause)}`;
  };
  // Install every due channel, and record the fallbacks of those that failed,
  // before publishing anything: a new key must not prune a copy still in use.
  const installed = [];
  const failed = [];
  for (const [index, entry] of due.entries()) {
    try {
      if (!rustup) throw coded('rustup_not_found');
      const { channel } = entry;
      installed.push({
        ...entry,
        ...(await installToolchain({ root, channel, index, rustup, run, home })),
      });
    } catch (cause) {
      failed.push([entry, cause]);
    }
  }
  for (const [entry, cause] of failed) await fallBack(entry, cause);
  for (const entry of installed) {
    const { channel, key, directory } = entry;
    try {
      const existing = (await seededToolchains(parent)).find((seed) => seed.key === key);
      if (existing) {
        await use(key);
        statuses[channel] = reported(channel, existing.selector);
      } else
        statuses[channel] = (
          await publishSharedCache({
            store,
            kind: 'rust-toolchain',
            key,
            selector: channel,
            source: directory,
            now,
          })
        ).status;
      resolved[channel] = { key, at: now };
      directories.set(channel, directory);
    } catch (cause) {
      await fallBack(entry, cause);
    }
  }
  if (installed.length) {
    await ownedDirectory(store, parent);
    const pending = join(parent, `.resolved-${randomUUID()}`);
    await writeFile(pending, JSON.stringify(resolved), { flag: 'wx' });
    await rename(pending, statePath);
  }
  return { statuses, directories };
}

/** Fetch with the pinned toolchain's own cargo (no rustup proxy involved), or
 * the host cargo when there is no seeded toolchain for the repository. cargo fetch runs no build scripts
 * and verifies each downloaded crate against the lockfile's checksum. */
async function fetchRepository({ source, toolchain, cargo, cargoHome, home, run }) {
  const bin = toolchain && join(toolchain, 'bin');
  const manifest = join(source, 'Cargo.toml');
  await run(bin ? join(bin, 'cargo') : cargo, ['fetch', '--locked', '--manifest-path', manifest], {
    // Cargo reads `.cargo/config.toml` from every ancestor of its working
    // directory (the store is under the operator's home, so ~/.cargo too):
    // run from the filesystem root so only the private CARGO_HOME applies.
    cwd: parse(source).root,
    env: {
      PATH: bin ? `${bin}${delimiter}${process.env.PATH}` : process.env.PATH,
      HOME: home,
      CARGO_HOME: cargoHome,
      CARGO_TERM_COLOR: 'never',
      // A host rustup proxy still needs the operator's toolchains.
      ...(bin
        ? { RUSTC: join(bin, 'rustc') }
        : { RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(userInfo().homedir, '.rustup') }),
    },
    ...commandLimits,
  });
}

export async function seedRustCaches({
  store,
  build,
  repositories,
  searchPath = defaultRustSearchPath(),
  run = (command, args, options) => promisify(execFile)(command, args, options),
  now = Date.now(),
}) {
  if (!Array.isArray(repositories) || !repositories.length) return { status: 'not_configured' };
  const root = await ownedDirectory(build, join(build, 'rust'));
  try {
    const home = await ownedDirectory(root, join(root, 'home'));
    const cargo = await findExecutable('cargo', searchPath);
    const rustup = await findExecutable('rustup', searchPath);
    const result = { repositories: {}, toolchains: {} };
    const candidates = [];
    for (const [index, configured] of repositories.entries()) {
      let name = String(configured);
      try {
        if (typeof configured !== 'string' || !isAbsolute(configured))
          throw coded('invalid_repository_path');
        name = await realpath(configured);
        const source = await ownedDirectory(root, join(root, `source-${index}`));
        candidates.push({
          name,
          source,
          ...(await snapshotRepository({ repository: name, source, home })),
        });
      } catch (cause) {
        result.repositories[name] = `failed:${reason(cause)}`;
      }
    }
    const channels = [...new Set(candidates.map(({ channel }) => channel).filter(Boolean))];
    const { statuses, directories: toolchains } = await seedToolchains({
      store,
      root,
      channels,
      rustup,
      run,
      home,
      now,
    });
    result.toolchains = statuses;
    // One registry for the configured set, keyed by each repository's lockfile.
    const registryKey = (list) =>
      sha256(
        JSON.stringify(
          list
            .map(({ name, lock }) => [name, lock])
            .sort((a, b) => (a.join('\0') < b.join('\0') ? -1 : 1)),
        ),
      );
    if (!candidates.length) result['cargo-registry'] = 'not_published:no_repositories';
    else if (await exists(join(store, 'shared', 'cargo-registry', registryKey(candidates)))) {
      for (const { name } of candidates) result.repositories[name] = 'current';
      result['cargo-registry'] = 'current';
    } else {
      const cargoHome = join(root, 'cargo-home');
      const fetched = [];
      for (const candidate of candidates) {
        try {
          const toolchain = candidate.channel && toolchains.get(candidate.channel);
          if (!toolchain && !cargo)
            throw coded(candidate.channel ? 'toolchain_unavailable' : 'cargo_not_found');
          await fetchRepository({
            source: candidate.source,
            toolchain,
            cargo,
            cargoHome,
            home,
            run,
          });
          fetched.push(candidate);
          result.repositories[candidate.name] = 'fetched';
        } catch (cause) {
          result.repositories[candidate.name] = `failed:${reason(cause)}`;
        }
      }
      if (!fetched.length) result['cargo-registry'] = 'not_published:no_fetched_repositories';
      else
        try {
          const payload = await ownedDirectory(root, join(root, 'cargo-registry'));
          for (const part of registrySubset) {
            if (!(await exists(join(cargoHome, part)))) continue;
            await mkdir(dirname(join(payload, part)), { recursive: true });
            await rename(join(cargoHome, part), join(payload, part));
          }
          const key = registryKey(fetched);
          result['cargo-registry'] = (
            await publishSharedCache({ store, kind: 'cargo-registry', key, source: payload, now })
          ).status;
        } catch (cause) {
          result['cargo-registry'] = `failed:${reason(cause)}`;
        }
    }
    return result;
  } finally {
    // Cargo writes read-only git objects; this removal handles them and only
    // ever removes a path inside the store's protected builds.
    await removeAbandonedBuild(store, root);
  }
}
