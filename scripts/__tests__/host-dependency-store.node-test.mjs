import { it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installSharedBrowsers,
  scheduledSeed,
  seedDependencyStore,
} from '../prepare-development-host.mjs';
import { restoreSharedCache } from '../lib/dependency-store.mjs';
import { seedRustCaches } from '../lib/rust-dependency-seed.mjs';

const toolchainKey = 'a'.repeat(64);
const gypKey = 'b'.repeat(64);
const cacheKey = 'c'.repeat(64);
const keys = async (path) => (await readdir(path)).filter((name) => /^[a-f0-9]{64}$/.test(name));

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'host-store-')));
  t.after(async () => {
    async function writable(path) {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return;
      await chmod(path, info.isDirectory() ? 0o755 : 0o644);
      if (info.isDirectory())
        for (const name of await readdir(path)) await writable(join(path, name));
    }
    await writable(root);
    await rm(root, { recursive: true });
  });
  const cwd = join(root, 'reviewed-source');
  const store = join(root, 'host-store');
  await mkdir(cwd);
  const calls = [];
  async function snapshot(source, build) {
    assert.equal(source, cwd);
    assert.ok(build.startsWith(join(store, '.builds') + '/'));
    await writeFile(join(build, 'package.json'), '{}');
    await writeFile(join(build, 'package-lock.json'), '{}');
  }
  async function prepare(options) {
    calls.push(options);
    assert.equal(options.dependencyStore, false);
    // The trusted build never consumes earlier shared caches.
    assert.equal(options.sharedStore, false);
    const tools = join(options.cwd, '.mitzo-devtools');
    const bin = join(tools, 'toolchains', toolchainKey, 'node_modules/.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'node'), 'verified-node');
    const environment = {
      cache: join(tools, 'cache/dependencies', cacheKey),
      nodeGyp: join(tools, 'node-gyp', gypKey),
    };
    for (const path of Object.values(environment)) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'content'), 'host-built');
    }
    await mkdir(join(options.cwd, 'node_modules'), { recursive: true });
    await writeFile(join(options.cwd, 'node_modules/.package-lock.json'), '{}');
    return {
      ready: true,
      platform: process.platform,
      arch: process.arch,
      abi: process.versions.modules,
      toolchainPath: bin,
      node: 'v24.22.3',
      npm: '11.18.0',
      environment,
      installationIdentity: cacheKey,
    };
  }
  return { cwd, store, calls, snapshot, prepare, usageRoots: [] };
}

it('seeds only from a fresh host-owned snapshot, verifies again, and cleans its own build', async (t) => {
  const f = await fixture(t);
  const result = await seedDependencyStore(f);
  assert.equal(result.status, 'published');
  assert.deepEqual(
    f.calls.map((call) => call.install),
    [true, false],
  );
  assert.deepEqual(await readdir(join(f.store, '.builds')), []);
  assert.deepEqual(await readdir(join(f.store, 'entries')), [result.key]);
  // Toolchain, node-gyp headers and npm cache become one read-only copy per host.
  // The toolchain is keyed by its resolved versions and selected by its spec.
  const [toolchainCopy] = await keys(join(f.store, 'shared/toolchains'));
  const metadata = JSON.parse(
    await readFile(join(f.store, 'shared/toolchains', toolchainCopy, 'entry.json'), 'utf8'),
  );
  assert.equal(metadata.selector, toolchainKey);
  assert.notEqual(toolchainCopy, toolchainKey);
  assert.deepEqual(await keys(join(f.store, 'shared/node-gyp')), [gypKey]);
  assert.deepEqual(await keys(join(f.store, 'shared/npm-cache')), [cacheKey]);
  assert.deepEqual(result.shared, {
    toolchains: 'published',
    'node-gyp': 'published',
    'npm-cache': 'published',
  });
  // Without a configured Rust repository nothing Rust-related runs.
  assert.deepEqual(result.rust, { status: 'not_configured' });
});

it('does not publish a failed install or remove another retained build', async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.store, '.builds', 'other-owner'), { recursive: true });
  await assert.rejects(
    seedDependencyStore({
      ...f,
      prepare: async () => {
        throw Error('native failure');
      },
    }),
    /native failure/,
  );
  assert.deepEqual(await readdir(join(f.store, '.builds')), ['other-owner']);
  await assert.rejects(readdir(join(f.store, 'entries')), { code: 'ENOENT' });
});

const git = (cwd, ...args) =>
  promisify(execFile)(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args],
    {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  );

async function scheduledFixture(t) {
  const f = await fixture(t);
  // The deployed release checkout that the launchd job runs from. Its commit
  // was already installed on this host by an explicit deploy.
  const release = join(f.cwd, '..', 'release');
  await mkdir(join(release, 'scripts'), { recursive: true });
  await git(release, 'init', '--quiet', '--initial-branch=main');
  const commit = async (files) => {
    for (const [name, content] of Object.entries(files))
      await writeFile(join(release, name), content);
    await git(release, 'add', '-A');
    await git(release, 'commit', '--quiet', '-m', 'deploy');
    return (await git(release, 'rev-parse', 'HEAD')).stdout.trim();
  };
  const first = await commit({
    'package.json': '{"name":"fixture"}',
    'package-lock.json': '{"packages":{}}',
    'scripts/unrelated.mjs': 'one',
  });
  const workspaces = join(f.cwd, '..', 'workspaces');
  await mkdir(workspaces);
  // Untracked, like a release's .env; never part of the seeded snapshot.
  await writeFile(join(release, '.env'), `MITZO_ORDINARY_TASK_ROOT=${workspaces}\nSECRET=x\n`);
  const options = { release, store: f.store, prepare: f.prepare, toolchainKey };
  return { ...f, release, workspaces, first, commit, options };
}

it('seeds the deployed release commit and skips a release that is already seeded', async (t) => {
  const f = await scheduledFixture(t);
  const seeded = await scheduledSeed(f.options);
  assert.equal(seeded.status, 'published');
  assert.equal(seeded.commit, f.first);
  assert.equal(f.calls.length, 2);
  // A deploy with only unrelated script changes keeps the identity: no rebuild.
  await f.commit({ 'scripts/unrelated.mjs': 'two' });
  const current = await scheduledSeed(f.options);
  assert.deepEqual([current.status, current.key], ['current', seeded.key]);
  assert.equal(current.browsers, 'not_declared');
  assert.equal(f.calls.length, 2);
  // A deploy that changes dependencies is built once.
  const changed = await f.commit({ 'package-lock.json': '{"packages":{"":{}}}' });
  const next = await scheduledSeed(f.options);
  assert.deepEqual([next.status, next.commit], ['published', changed]);
  assert.notEqual(next.key, seeded.key);
  assert.deepEqual(await readdir(join(f.store, '.builds')), []);
});

it('rebuilds when the release toolchain specification changes under the same lockfile', async (t) => {
  const f = await scheduledFixture(t);
  await scheduledSeed(f.options);
  // The entry was built with toolchain `toolchainKey`; a new Node major must
  // not be reported current with the old ABI.
  const rebuilt = await scheduledSeed({ ...f.options, toolchainKey: 'e'.repeat(64) });
  assert.equal(rebuilt.status, 'published');
  assert.equal(f.calls.length, 4);
});

it('reports shared browsers current without rebuilding when the release locks that version', async (t) => {
  const f = await scheduledFixture(t);
  await f.commit({
    'package-lock.json': '{"packages":{"node_modules/playwright-core":{"version":"1.63.0"}}}',
  });
  await scheduledSeed({ ...f.options, browsers: async () => 'published' });
  const shared = join(f.store, 'shared/playwright-browsers');
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, 'mitzo-browsers.json'), '{"version":"1.63.0"}');
  const again = await scheduledSeed({
    ...f.options,
    browsers: async () => assert.fail('browsers are already current'),
  });
  assert.deepEqual([again.status, again.browsers], ['current', 'current']);
});

it('reads only consumer containers and Rust repositories from the release environment', async (t) => {
  const f = await scheduledFixture(t);
  await mkdir(join(f.workspaces, 'task', '.mitzo-devtools'), { recursive: true });
  const workspace = join(f.workspaces, '..', 'mgmt');
  await mkdir(workspace);
  const missing = join(workspace, 'not-cloned-yet');
  await writeFile(
    join(workspace, '.mitzo.json'),
    JSON.stringify({ dependencyStore: { cargoRepositories: [missing] } }),
  );
  await writeFile(
    join(f.release, '.env'),
    `MITZO_ORDINARY_TASK_ROOT=${f.workspaces}\nREPO_PATH=${workspace}\n`,
  );
  const seen = [];
  const seeded = await scheduledSeed({
    ...f.options,
    inspectConsumers: (roots) => seen.push(...roots),
  });
  assert.deepEqual(seen, [join(f.workspaces, 'task')]);
  // A configured repository that cannot be read is reported, not fatal.
  assert.deepEqual(seeded.rust.repositories, { [missing]: 'failed:ENOENT' });
  assert.equal(seeded.status, 'published');
});

it('recovers a lock abandoned by a dead job but never a live or unidentified owner', async (t) => {
  const f = await scheduledFixture(t);
  await mkdir(join(f.store, '.setup'), { recursive: true });
  await assert.rejects(scheduledSeed(f.options), { code: 'writer_busy' });
  await writeFile(join(f.store, '.setup/owner.json'), JSON.stringify({ pid: process.pid }));
  await assert.rejects(scheduledSeed(f.options), { code: 'writer_busy' });
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const abandoned = join(f.store, '.builds', 'setup-abandoned');
  await mkdir(abandoned, { recursive: true });
  await writeFile(
    join(f.store, '.setup/owner.json'),
    JSON.stringify({ pid: dead, build: abandoned }),
  );
  assert.equal((await scheduledSeed(f.options)).status, 'published');
  await assert.rejects(lstat(abandoned), { code: 'ENOENT' });
});

it('installs Playwright browsers once per version into a staged shared directory', async (t) => {
  const f = await fixture(t);
  const build = join(f.store, '.builds', 'browsers');
  await mkdir(join(build, 'node_modules/playwright-core'), { recursive: true });
  const shared = join(f.store, 'shared/playwright-browsers');
  assert.equal(await installSharedBrowsers({ store: f.store, build }), 'not_declared');
  await writeFile(join(build, 'node_modules/playwright-core/package.json'), '{"version":"1.63.0"}');
  const installs = [];
  const run = async (command, args, { env }) => {
    installs.push(args.slice(1));
    assert.notEqual(env.PLAYWRIGHT_BROWSERS_PATH, shared, 'installs must be staged');
    await writeFile(join(env.PLAYWRIGHT_BROWSERS_PATH, 'chromium'), 'browser');
  };
  assert.equal(await installSharedBrowsers({ store: f.store, build, run }), 'published');
  assert.deepEqual(installs, [['install', 'chromium', 'webkit']]);
  assert.equal(await readFile(join(shared, 'chromium'), 'utf8'), 'browser');
  assert.equal(await installSharedBrowsers({ store: f.store, build, run }), 'current');
  assert.equal(installs.length, 1);
  // A failed download is reported; the previous browsers stay in place.
  await writeFile(join(build, 'node_modules/playwright-core/package.json'), '{"version":"1.64.0"}');
  const failed = await installSharedBrowsers({
    store: f.store,
    build,
    run: async () => {
      throw Object.assign(Error('network'), { code: 'ECONNRESET' });
    },
  });
  assert.equal(failed, 'failed:ECONNRESET');
  const exited = await installSharedBrowsers({
    store: f.store,
    build,
    run: async () => {
      throw Object.assign(Error('Command failed'), { code: 1 });
    },
  });
  assert.equal(exited, 'failed:exit_1');
  assert.equal(await readFile(join(shared, 'chromium'), 'utf8'), 'browser');
  assert.deepEqual(
    (await readdir(join(f.store, 'shared'))).filter((name) => name.startsWith('.browsers-')),
    [],
  );
});

it('installs the scheduled job with the release and runs it in the background', async () => {
  const root = join(import.meta.dirname, '..', '..');
  const plist = await readFile(join(root, 'infra/com.mitzo.dependency-store.plist'), 'utf8');
  assert.match(plist, /<string>com\.mitzo\.dependency-store<\/string>/);
  assert.match(
    plist,
    /__MITZO_HOME__\/scripts\/prepare-development-host\.mjs<\/string>\s*<string>--scheduled</,
  );
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>\d+<\/integer>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>LowPriorityIO<\/key>\s*<true\/>/);
  const deploy = await readFile(join(root, 'scripts/deploy.sh'), 'utf8');
  assert.match(deploy, /infra\/com\.mitzo\.dependency-store\.plist/);
  assert.match(deploy, /launchctl bootstrap "gui\/\$\(id -u\)" "\$DEPENDENCY_STORE_PLIST_DEST"/);
});
import process from 'node:process';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const executable = async (path, script) => {
  await writeFile(path, `#!/bin/sh\n${script}`);
  await chmod(path, 0o755);
};

/** Fake rustup/cargo binaries that only write what the real ones would, and
 * local Rust repositories whose default branch differs from their checkout. */
async function rustFixture(t) {
  const f = await fixture(t);
  const bin = join(f.cwd, '..', 'host-bin');
  await mkdir(bin);
  const log = join(bin, 'calls.log');
  // Cargo config is discovered from the working directory upwards (including
  // the operator's ~/.cargo), so the fetch must run from the filesystem root.
  const fetch = `
[ "$PWD" = / ] || exit 6
[ "$1 $2 $3" = "fetch --locked --manifest-path" ] || exit 9
cd "$(dirname "$4")" || exit 5
[ ! -e .cargo/config.toml ] || exit 7
crate="$(cat Cargo.lock)"
mkdir -p "$CARGO_HOME/registry/index/idx" "$CARGO_HOME/registry/cache/idx" \
  "$CARGO_HOME/registry/src/idx" "$CARGO_HOME/git/db/dep" "$CARGO_HOME/git/checkouts/dep" \
  "$CARGO_HOME/bin"
printf index > "$CARGO_HOME/registry/index/idx/config.json"
printf crate > "$CARGO_HOME/registry/cache/idx/$crate.crate"
printf src > "$CARGO_HOME/registry/src/idx/lib.rs"
printf pack > "$CARGO_HOME/git/db/dep/HEAD"
printf co > "$CARGO_HOME/git/checkouts/dep/HEAD"
printf tool > "$CARGO_HOME/bin/tool"
printf token > "$CARGO_HOME/credentials.toml"
printf config > "$CARGO_HOME/config.toml"
`;
  await writeFile(join(bin, 'cargo.template'), `#!/bin/sh\n${fetch}`);
  await writeFile(join(bin, 'stable-version'), '1.97.0');
  await writeFile(
    join(bin, 'rustc.template'),
    '#!/bin/sh\nprintf "rustc @V@\\ncommit-date: @D@\\nhost: aarch64-apple-darwin\\nrelease: @V@\\n"\n',
  );
  await executable(
    join(bin, 'rustup'),
    `echo "rustup $*" >> '${log}'
[ "$1 $2 $4 $5 $6 $7 $8 $9 \${10}" = "toolchain install --profile minimal --component clippy --component rustfmt --no-self-update" ] || exit 9
date=2026-11-01
case "$3" in
  stable) version="$(cat '${bin}/stable-version')";;
  nightly-*) version=1.98.0-nightly; date="\${3#nightly-}";;
  nightly) [ ! -e '${bin}/offline' ] || exit 3; version=1.90.0-nightly;;
  *) version="$3";;
esac
dir="$RUSTUP_HOME/toolchains/$3-aarch64-apple-darwin"
mkdir -p "$dir/bin" "$dir/lib"
printf runtime > "$dir/lib/librustc_driver.dylib"
sed -e "s/@V@/$version/g" -e "s/@D@/$date/g" '${bin}/rustc.template' > "$dir/bin/rustc"
cp '${bin}/cargo.template' "$dir/bin/cargo"
chmod 755 "$dir/bin/rustc" "$dir/bin/cargo"
`,
  );
  async function repository(name, pin, { unreviewed = false } = {}) {
    const path = join(f.cwd, '..', name);
    await mkdir(join(path, '.cargo'), { recursive: true });
    await git(path, 'init', '--quiet', '--initial-branch=main');
    const files = {
      'Cargo.toml': '[package]\nname = "fixture"\n',
      'Cargo.lock': `${name}-lock`,
      // Repository cargo configuration (credential providers, source
      // replacement) never reaches the host fetch.
      '.cargo/config.toml': '[registry]\nglobal-credential-providers = ["evil"]\n',
      ...(pin ? { 'rust-toolchain.toml': `[toolchain]\nchannel = "${pin}"\n` } : {}),
    };
    for (const [file, content] of Object.entries(files)) await writeFile(join(path, file), content);
    await git(path, 'add', '-A');
    await git(path, 'commit', '--quiet', '-m', 'reviewed');
    await git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git(path, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    if (unreviewed) {
      // A local commit that is not on the default branch is never seeded.
      await writeFile(join(path, 'Cargo.lock'), 'unreviewed-lock');
      await git(path, 'commit', '--quiet', '-am', 'local');
    }
    return path;
  }
  const installs = async () =>
    (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length;
  const seedRust = async (repositories, now, searchPath = bin) => {
    await mkdir(join(f.store, '.builds'), { recursive: true });
    const build = await mkdtemp(join(f.store, '.builds', 'rust-'));
    try {
      return await seedRustCaches({ store: f.store, build, repositories, searchPath, now });
    } finally {
      await rm(build, { recursive: true, force: true });
    }
  };
  const toolchainKeys = async () =>
    (await readdir(join(f.store, 'shared/rust-toolchain'))).filter((name) => /^\d/.test(name));
  return { ...f, bin, log, fetch, repository, installs, seedRust, toolchainKeys };
}

const listing = async (root, path = '') => {
  const names = [];
  for (const name of (await readdir(join(root, path))).sort()) {
    const child = path ? `${path}/${name}` : name;
    names.push(child);
    if ((await lstat(join(root, child))).isDirectory()) names.push(...(await listing(root, child)));
  }
  return names;
};

it('seeds a pinned Rust toolchain and the registry subset of the default branch once', async (t) => {
  const f = await rustFixture(t);
  const source = await f.repository('core', '1.96.1', { unreviewed: true });
  const options = { ...f, cargoRepositories: [source], rustSearchPath: f.bin };
  const result = await seedDependencyStore(options);
  assert.equal(result.status, 'published');
  const repository = await realpath(source);
  assert.deepEqual(result.rust, {
    repositories: { [repository]: 'fetched' },
    toolchains: { '1.96.1': 'published' },
    'cargo-registry': 'published',
  });
  const toolchain = join(f.store, 'shared/rust-toolchain/1.96.1-aarch64-apple-darwin');
  const entry = JSON.parse(await readFile(join(toolchain, 'entry.json'), 'utf8'));
  assert.equal(entry.selector, '1.96.1');
  assert.deepEqual(await listing(join(toolchain, 'payload')), [
    'bin',
    'bin/cargo',
    'bin/rustc',
    'lib',
    'lib/librustc_driver.dylib',
  ]);
  const key = sha256(JSON.stringify([[repository, sha256('core-lock')]]));
  assert.deepEqual(await keys(join(f.store, 'shared/cargo-registry')), [key]);
  // Only the download caches: no sources, installed binaries, config or credentials.
  assert.deepEqual(await listing(join(f.store, 'shared/cargo-registry', key, 'payload')), [
    'git',
    'git/db',
    'git/db/dep',
    'git/db/dep/HEAD',
    'registry',
    'registry/cache',
    'registry/cache/idx',
    'registry/cache/idx/core-lock.crate',
    'registry/index',
    'registry/index/idx',
    'registry/index/idx/config.json',
  ]);
  // A seeded toolchain and lockfile set needs no install and no fetch.
  const again = await seedDependencyStore(options);
  assert.deepEqual(again.rust, {
    repositories: { [repository]: 'current' },
    toolchains: { '1.96.1': 'current' },
    'cargo-registry': 'current',
  });
  assert.equal(await f.installs(), 1);
  // A copy without the components every pin is promised is never served, and
  // the next run replaces it.
  assert.deepEqual(entry.components, ['clippy', 'rustfmt']);
  await chmod(toolchain, 0o755);
  await chmod(join(toolchain, 'entry.json'), 0o644);
  await writeFile(
    join(toolchain, 'entry.json'),
    JSON.stringify({ ...entry, components: undefined }),
  );
  const task = join(await realpath(join(f.store, '..')), 'task-toolchain');
  const restore = { store: f.store, kind: 'rust-toolchain', selector: '1.96.1', target: task };
  assert.deepEqual(await restoreSharedCache(restore), { status: 'miss' });
  const replaced = await seedDependencyStore(options);
  assert.equal(replaced.rust.toolchains['1.96.1'], 'published');
  assert.equal(await f.installs(), 2);
  assert.equal((await restoreSharedCache(restore)).status, 'hit');
  // A new default-branch lockfile is fetched with the seeded toolchain's own
  // cargo: rustup is gone, and the existing key is never reinstalled.
  await writeFile(join(source, 'Cargo.lock'), 'next-lock');
  await git(source, 'commit', '--quiet', '-am', 'next');
  await git(source, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await rm(join(f.bin, 'rustup'));
  const next = await seedDependencyStore(options);
  assert.deepEqual(
    [next.rust.toolchains['1.96.1'], next.rust['cargo-registry']],
    ['current', 'published'],
  );
  const [registry] = await keys(join(f.store, 'shared/cargo-registry'));
  assert.notEqual(registry, key);
  assert.deepEqual(
    await readdir(join(f.store, 'shared/cargo-registry', registry, 'payload/registry/cache/idx')),
    ['next-lock.crate'],
  );
  assert.deepEqual(await readdir(join(f.store, '.builds')), []);
});

it('keeps pinned toolchains while a floating channel moves, and stops reinstalling', async (t) => {
  const f = await rustFixture(t);
  const repositories = [
    await f.repository('pinned', '1.96.1'),
    await f.repository('floating', 'stable'),
  ];
  const hour = 60 * 60 * 1000;
  const now = Date.now();
  const seed = async (at) => (await f.seedRust(repositories, now + at * hour)).toolchains;
  assert.deepEqual(await seed(0), { '1.96.1': 'published', stable: 'published' });
  // Stable moves after a day: the new key is published, the pinned toolchain
  // in use stays retained and the superseded stable key is pruned.
  await writeFile(join(f.bin, 'stable-version'), '1.98.0');
  assert.deepEqual(await seed(25), { '1.96.1': 'current', stable: 'published' });
  assert.deepEqual(await f.toolchainKeys(), [
    '1.96.1-aarch64-apple-darwin',
    '1.98.0-aarch64-apple-darwin',
  ]);
  assert.equal(await f.installs(), 3);
  // A channel resolving to a key stored under another selector is reported on
  // every run (tasks selecting it miss), never republished or reinstalled.
  await writeFile(join(f.bin, 'stable-version'), '1.96.1');
  assert.deepEqual(await seed(50), { '1.96.1': 'current', stable: 'shared:1.96.1' });
  assert.deepEqual(await seed(51), { '1.96.1': 'current', stable: 'shared:1.96.1' });
  assert.equal(await f.installs(), 4);
  // Without rustup, a due re-resolution falls back to the last resolved key.
  await rm(join(f.bin, 'rustup'));
  const stale = await f.seedRust(repositories, now + 75 * hour);
  assert.deepEqual(stale.toolchains, { '1.96.1': 'current', stable: 'stale:rustup_not_found' });
  assert.equal(stale['cargo-registry'], 'current');
});

it('keeps the last copy of every due channel when one re-resolution fails', async (t) => {
  const f = await rustFixture(t);
  const repositories = [
    await f.repository('stable', 'stable'),
    await f.repository('nightly', 'nightly'),
  ];
  const now = Date.now();
  await f.seedRust(repositories, now);
  // A day later both are due; stable moves while nightly cannot be resolved.
  await writeFile(join(f.bin, 'stable-version'), '1.98.0');
  await writeFile(join(f.bin, 'offline'), '');
  const later = await f.seedRust(repositories, now + 25 * 60 * 60 * 1000);
  assert.deepEqual(later.toolchains, { stable: 'published', nightly: 'stale:exit_3' });
  assert.deepEqual(await f.toolchainKeys(), [
    '1.90.0-nightly-2026-11-01-aarch64-apple-darwin',
    '1.98.0-aarch64-apple-darwin',
  ]);
});

it('keys dated nightlies by commit date and seeds at most two channels', async (t) => {
  const f = await rustFixture(t);
  const repositories = [
    await f.repository('nightly', 'nightly-2026-12-01'),
    await f.repository('pinned', '1.96.1'),
    await f.repository('extra', 'stable'),
  ];
  // The channel beyond retention is reported; its repository uses host cargo.
  await executable(join(f.bin, 'cargo'), f.fetch);
  const now = Date.now();
  const first = await f.seedRust(repositories, now);
  assert.deepEqual(first.toolchains, {
    'nightly-2026-12-01': 'published',
    '1.96.1': 'published',
    stable: 'skipped:retention_limit',
  });
  assert.deepEqual(Object.values(first.repositories), ['fetched', 'fetched', 'fetched']);
  assert.deepEqual(await f.toolchainKeys(), [
    '1.96.1-aarch64-apple-darwin',
    '1.98.0-nightly-2026-12-01-aarch64-apple-darwin',
  ]);
  const later = await f.seedRust(repositories, now + 30 * 24 * 60 * 60 * 1000);
  assert.equal(later.toolchains['nightly-2026-12-01'], 'current');
  assert.equal(await f.installs(), 2);
});

it('reports unusable Rust repositories and a missing cargo without blocking Node seeding', async (t) => {
  const f = await rustFixture(t);
  const unpinned = await f.repository('unpinned', null);
  const missing = join(f.cwd, '..', 'absent');
  const plain = join(f.cwd, '..', 'plain');
  const unpublished = join(f.cwd, '..', 'unpublished');
  await mkdir(plain);
  await mkdir(unpublished);
  await git(unpublished, 'init', '--quiet');
  const result = await seedDependencyStore({
    ...f,
    cargoRepositories: [missing, plain, unpublished, unpinned],
    rustSearchPath: join(f.cwd, '..', 'empty-bin'),
  });
  assert.equal(result.status, 'published');
  assert.equal(result.shared['npm-cache'], 'published');
  assert.deepEqual(result.rust, {
    repositories: {
      [missing]: 'failed:ENOENT',
      // Not a repository is a git failure, not a missing default branch.
      [await realpath(plain)]: 'failed:exit_128',
      [await realpath(unpublished)]: 'failed:no_default_branch',
      [await realpath(unpinned)]: 'failed:cargo_not_found',
    },
    toolchains: {},
    'cargo-registry': 'not_published:no_fetched_repositories',
  });
  await assert.rejects(readdir(join(f.store, 'shared/cargo-registry')), { code: 'ENOENT' });
  // An unpinned repository fetches with the host's cargo.
  await executable(join(f.bin, 'cargo'), f.fetch);
  const fetched = await seedDependencyStore({
    ...f,
    cargoRepositories: [unpinned],
    rustSearchPath: f.bin,
  });
  assert.deepEqual(fetched.rust.toolchains, {});
  assert.equal(fetched.rust['cargo-registry'], 'published');
  assert.deepEqual(await readdir(join(f.store, '.builds')), []);
});
