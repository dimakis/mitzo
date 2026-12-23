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
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import {
  ownedDirectory,
  publishSharedCache,
  removeAbandonedBuild,
  rustChannelPattern,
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
// Channels that move; anything else (`1.96.1`, `nightly-2026-12-01`) is fixed.
const floatingChannel = /^(stable|beta|nightly)$/;
const exactVersion = /^\d+\.\d+\.\d+$/;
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
    const resolved = ['rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}'];
    commit = (await git(['-C', repository, ...resolved], home)).stdout.trim();
  } catch {
    throw coded('no_default_branch');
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
    if (metadata) seeded.push({ key, selector: metadata.selector });
  }
  return seeded;
}

/** The seeded toolchain directory for `channel`, installing and publishing it
 * when no entry exists. An existing key is never republished. Floating
 * channels are re-resolved at most once a day (recorded host-side only). */
async function rustToolchain({ store, root, channel, index, rustup, run, home, now }) {
  const parent = join(store, 'shared', 'rust-toolchain');
  const seeded = await seededToolchains(parent);
  const statePath = join(parent, '.resolved.json');
  const resolved = (await readJson(statePath)) ?? {};
  const floating = floatingChannel.test(channel);
  const predicted =
    exactVersion.test(channel) && hostTriples[`${process.platform}-${process.arch}`];
  const current = floating
    ? now - resolved[channel]?.at < day && seeded.find(({ key }) => key === resolved[channel].key)
    : seeded.find(
        ({ key, selector }) =>
          selector === channel || (predicted && key === `${channel}-${predicted}`),
      );
  if (current) return { status: 'current', directory: join(parent, current.key, 'payload') };
  if (!rustup) throw coded('rustup_not_found');
  const rustupHome = join(root, `rustup-${index}`);
  await run(rustup, ['toolchain', 'install', channel, '--profile', 'minimal', '--no-self-update'], {
    cwd: root,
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
  const key = `${field('release')}-${field('host')}`;
  const status = seeded.some((entry) => entry.key === key)
    ? 'current'
    : (
        await publishSharedCache({
          store,
          kind: 'rust-toolchain',
          key,
          selector: channel,
          source: directory,
          now,
        })
      ).status;
  if (floating) {
    await ownedDirectory(store, parent);
    const pending = join(parent, `.resolved-${randomUUID()}`);
    await writeFile(pending, JSON.stringify({ ...resolved, [channel]: { key, at: now } }), {
      flag: 'wx',
    });
    await rename(pending, statePath);
  }
  return { status, directory };
}

/** Fetch with the pinned toolchain's own cargo (no rustup proxy involved), or
 * the host cargo for an unpinned repository. cargo fetch runs no build scripts
 * and verifies each downloaded crate against the lockfile's checksum. */
async function fetchRepository({ source, toolchain, cargo, cargoHome, home, run }) {
  const bin = toolchain && join(toolchain, 'bin');
  await run(bin ? join(bin, 'cargo') : cargo, ['fetch', '--locked'], {
    cwd: source,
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
    const toolchains = new Map();
    for (const [index, channel] of [
      ...new Set(candidates.map((c) => c.channel).filter(Boolean)),
    ].entries()) {
      try {
        const seeded = await rustToolchain({ store, root, channel, index, rustup, run, home, now });
        toolchains.set(channel, seeded.directory);
        result.toolchains[channel] = seeded.status;
      } catch (cause) {
        result.toolchains[channel] = `failed:${reason(cause)}`;
      }
    }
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
          if (candidate.channel && !toolchain) throw coded('toolchain_unavailable');
          if (!toolchain && !cargo) throw coded('cargo_not_found');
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
