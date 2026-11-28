import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
  symlink,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { describeDependencyStore, prepareDevelopment } from '../prepare-development.mjs';
import { publishDependencySet, publishSharedCache } from '../lib/dependency-store.mjs';

const roots = [];
afterEach(async () => {
  const remove = async (path) => {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return;
    await chmod(path, info.isDirectory() ? 0o755 : 0o644);
    if (info.isDirectory()) for (const name of await readdir(path)) await remove(join(path, name));
  };
  for (const root of roots.splice(0)) {
    await remove(root);
    await rm(root, { recursive: true });
  }
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'development-store-')));
  roots.push(root);
  const store = join(root, 'store');
  const cwd = join(store, '.builds', 'trusted');
  async function source(path) {
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, 'package.json'),
      JSON.stringify({ engines: { node: '>=24', npm: '>=11.18.0' } }),
    );
    await writeFile(join(path, 'package-lock.json'), '{}');
  }
  await source(cwd);
  const calls = [];
  const seen = [];
  let offline = false;
  let brokenProbe = false;
  async function run(command, args, options) {
    calls.push({ command, args, env: options.env });
    if (['install', 'ci'].includes(args[0]) && offline) throw Error('Network access attempted');
    if (args[0] === 'install') {
      const toolchain = args[args.indexOf('--prefix') + 1];
      await mkdir(join(toolchain, 'node_modules/.bin'), { recursive: true });
      for (const name of ['node', 'npm'])
        await writeFile(join(toolchain, 'node_modules/.bin', name), name);
      await mkdir(join(toolchain, 'node_modules/npm/lib'), { recursive: true });
      await writeFile(join(toolchain, 'node_modules/npm/lib/index.js'), 'verified-npm');
      await writeFile(join(toolchain, 'package-lock.json'), '{}');
    }
    if (args[0] === 'ci') {
      const cache = options.env.npm_config_cache;
      const headers = join(options.env.npm_config_devdir, 'include/node.h');
      seen.push({
        cachedTarball: await readFile(join(cache, 'tarball'), 'utf8').catch(() => null),
        headers: await readFile(headers, 'utf8').catch(() => null),
      });
      await writeFile(join(cache, 'tarball'), 'downloaded');
      await mkdir(join(options.env.npm_config_devdir, 'include'), { recursive: true });
      await writeFile(headers, 'node-headers');
      await mkdir(join(options.cwd, 'node_modules'), { recursive: true });
      await writeFile(join(options.cwd, 'node_modules/.package-lock.json'), 'verified-tree');
      brokenProbe = false;
    }
    if (args[0] === '-e' && brokenProbe) throw Error('native probe failed');
    return {
      stdout:
        args[0] === '-p'
          ? JSON.stringify({
              platform: process.platform,
              arch: process.arch,
              abi: process.versions.modules,
            })
          : args[0] === '--version'
            ? command.endsWith('npm')
              ? '11.18.0'
              : 'v24.10.0'
            : '',
      stderr: '',
    };
  }
  const options = {
    cwd,
    run,
    install: true,
    dependencyStore: store,
    freeBytes: async () => 8 * 1024 ** 3,
  };
  return {
    root,
    cwd,
    store,
    source,
    calls,
    seen,
    options,
    goOffline: () => {
      offline = true;
    },
    breakProbe: () => {
      brokenProbe = true;
    },
  };
}

it('preserves only the sandbox loopback proxy while excluding unrelated credentials', async () => {
  const f = await fixture();
  const previous = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  process.env.HTTPS_PROXY = 'http://session:private-proxy-token@localhost:43123';
  process.env.OPENAI_API_KEY = 'must-not-reach-npm';
  try {
    await prepareDevelopment(f.options);
    const install = f.calls.find(({ args }) => args[0] === 'ci');
    assert.equal(install.env.HTTPS_PROXY, process.env.HTTPS_PROXY);
    assert.equal(install.env.OPENAI_API_KEY, undefined);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

it('a verified host miss becomes an offline hit in a fresh task, including its toolchain', async () => {
  const f = await fixture();
  const first = await prepareDevelopment(f.options);
  assert.equal(first.dependencyStore.status, 'miss');
  await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime: { platform: first.platform, arch: first.arch, abi: first.abi },
    toolchain: relative(f.cwd, resolve(first.toolchainPath, '../..')),
    verify: () => prepareDevelopment({ ...f.options, install: false }),
  });
  const target = join(f.root, 'session');
  await f.source(target);
  f.calls.length = 0;
  f.goOffline();
  const started = performance.now();
  const result = await prepareDevelopment({ ...f.options, cwd: target });
  assert.equal(result.ready, true);
  assert.equal(result.dependencyStore.status, 'hit');
  assert.ok(performance.now() - started < 60_000);
  assert.ok(!f.calls.some(({ args }) => ['ci', 'install'].includes(args[0])));
  assert.ok(f.calls.some(({ args }) => args[0] === '-e'));
  // The skipped npm ci would have run the root prepare lifecycle (Git hooks).
  const lifecycle = f.calls.filter(({ args }) => args[0] === 'run' && args[1] === 'prepare');
  assert.equal(lifecycle.length, 1);
  assert.ok(
    JSON.parse(await readFile(join(target, '.mitzo-devtools/readiness.json'), 'utf8'))
      .installationIdentity,
  );
});

it('refreshes the live-use receipt while a task keeps its store dependencies', async () => {
  const f = await fixture();
  const first = await prepareDevelopment(f.options);
  await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime: { platform: first.platform, arch: first.arch, abi: first.abi },
    toolchain: relative(f.cwd, resolve(first.toolchainPath, '../..')),
    verify: () => prepareDevelopment({ ...f.options, install: false }),
  });
  const target = join(f.root, 'session');
  await f.source(target);
  assert.equal(
    (await prepareDevelopment({ ...f.options, cwd: target })).dependencyStore.status,
    'hit',
  );
  const receipt = join(target, '.mitzo-devtools/dependency-store-use.json');
  const old = new Date(Date.now() - 20 * 86400_000);
  await utimes(receipt, old, old);
  const again = await prepareDevelopment({ ...f.options, cwd: target });
  assert.equal(again.reused, true);
  assert.ok((await lstat(receipt)).mtimeMs > old.getTime() + 86400_000);
  // A private reinstall no longer uses the entry, so it stops claiming retention.
  f.breakProbe();
  const reinstalled = await prepareDevelopment({ ...f.options, cwd: target });
  assert.equal(reinstalled.dependencyStore.status, 'rejected');
  await assert.rejects(lstat(receipt), { code: 'ENOENT' });
});

it('a lockfile miss clones the host toolchain, node-gyp headers and npm cache privately', async () => {
  const f = await fixture();
  const host = await prepareDevelopment({ ...f.options, dependencyStore: false });
  const toolchain = resolve(host.toolchainPath, '../..');
  const keys = {
    toolchains: '9'.repeat(64),
    'node-gyp': basename(host.environment.nodeGyp),
    'npm-cache': host.installationIdentity,
  };
  const sources = {
    toolchains: toolchain,
    'node-gyp': host.environment.nodeGyp,
    'npm-cache': host.environment.cache,
  };
  for (const kind of Object.keys(keys))
    await publishSharedCache({
      store: f.store,
      kind,
      key: keys[kind],
      // The host keys toolchains by resolved versions; tasks select by spec.
      selector: kind === 'toolchains' ? basename(toolchain) : undefined,
      source: sources[kind],
    });
  // No dependency entry was published: this task's lockfile is new.
  const target = join(f.root, 'session');
  await f.source(target);
  f.calls.length = 0;
  f.seen.length = 0;
  const result = await prepareDevelopment({ ...f.options, cwd: target });
  assert.equal(result.dependencyStore.status, 'miss');
  assert.deepEqual(result.sharedCaches, {
    toolchains: 'hit',
    'node-gyp': 'hit',
    'npm-cache': 'hit',
  });
  assert.ok(!f.calls.some(({ args }) => args[0] === 'install'), 'toolchain was downloaded');
  // Browsers are reported, never silently assumed (no shared copy here).
  assert.ok(['not_seeded', 'unavailable', 'configured'].includes(result.browsers.status));
  assert.deepEqual(f.seen, [{ cachedTarball: 'downloaded', headers: 'node-headers' }]);
  // The task wrote its private clones; the host copies are unchanged.
  const stored = join(f.store, 'shared/npm-cache', keys['npm-cache'], 'payload/tarball');
  assert.equal(await readFile(stored, 'utf8'), 'downloaded');
  await writeFile(join(result.environment.cache, 'tarball'), 'session-only');
  assert.equal(await readFile(stored, 'utf8'), 'downloaded');
});

it('describes a store miss or refusal visibly, and stays quiet on a hit', () => {
  assert.equal(describeDependencyStore({ status: 'hit', key: 'k' }), null);
  assert.match(
    describeDependencyStore({ status: 'unavailable', reason: 'host_store_not_visible' }),
    /^Dependency store unavailable \(host_store_not_visible\): .*OpenShell/,
  );
  assert.match(
    describeDependencyStore({ status: 'miss', reason: 'store_not_seeded' }),
    /^Dependency store miss \(store_not_seeded\): /,
  );
});

it('a restrictive host toolchain stays verified after a cache hit without reinstalling', async () => {
  const f = await fixture();
  const first = await prepareDevelopment(f.options);
  const toolchain = resolve(first.toolchainPath, '../..');
  // Host setup under umask 077.
  await chmod(join(toolchain, 'package-lock.json'), 0o600);
  await chmod(toolchain, 0o700);
  // Re-establish the host's receipt for those exact modes.
  await prepareDevelopment({ ...f.options, dependencyStore: false });
  await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime: { platform: first.platform, arch: first.arch, abi: first.abi },
    toolchain: relative(f.cwd, toolchain),
    verify: () => prepareDevelopment({ ...f.options, install: false }),
  });
  const target = join(f.root, 'session');
  await f.source(target);
  f.calls.length = 0;
  f.goOffline();
  const result = await prepareDevelopment({ ...f.options, cwd: target });
  assert.equal(result.dependencyStore.status, 'hit');
  assert.ok(!f.calls.some(({ args }) => ['ci', 'install'].includes(args[0])));
});

it('a fresh store miss does not run the lifecycle separately from npm ci', async () => {
  const f = await fixture();
  await prepareDevelopment(f.options);
  assert.ok(!f.calls.some(({ args }) => args[0] === 'run' && args[1] === 'prepare'));
});

it('a failed cache native probe falls back to the isolated install and reports the rejection', async () => {
  const f = await fixture();
  const first = await prepareDevelopment(f.options);
  await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime: { platform: first.platform, arch: first.arch, abi: first.abi },
    toolchain: relative(f.cwd, resolve(first.toolchainPath, '../..')),
    verify: () => prepareDevelopment({ ...f.options, install: false }),
  });
  const target = join(f.root, 'session');
  await f.source(target);
  f.calls.length = 0;
  f.breakProbe();
  const result = await prepareDevelopment({ ...f.options, cwd: target });
  assert.equal(result.ready, true);
  assert.equal(result.dependencyStore.status, 'rejected');
  assert.equal(result.dependencyStore.reason, 'native_probe_failed');
  assert.equal(f.calls.filter(({ args }) => args[0] === 'ci').length, 1);
});

it('reports a rejected cache destination as potentially changed and retains its internal cause', async () => {
  const f = await fixture();
  const first = await prepareDevelopment(f.options);
  await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime: { platform: first.platform, arch: first.arch, abi: first.abi },
    toolchain: relative(f.cwd, resolve(first.toolchainPath, '../..')),
    verify: () => prepareDevelopment({ ...f.options, install: false }),
  });
  const target = join(f.root, 'session');
  await f.source(target);
  await symlink(f.cwd, join(target, 'node_modules'));
  await assert.rejects(prepareDevelopment({ ...f.options, cwd: target }), (error) => {
    assert.equal(error.phase, 'dependency_store');
    assert.equal(error.effectStatus, 'may_have_changed');
    assert.equal(error.cause?.code, 'redirected_directory');
    assert.ok(!JSON.stringify(error).includes(f.root));
    return true;
  });
});
import process from 'node:process';
import { performance } from 'node:perf_hooks';
