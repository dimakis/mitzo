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

it('reads only consumer containers from the release environment', async (t) => {
  const f = await scheduledFixture(t);
  await mkdir(join(f.workspaces, 'task', '.mitzo-devtools'), { recursive: true });
  const seen = [];
  await scheduledSeed({ ...f.options, inspectConsumers: (roots) => seen.push(...roots) });
  assert.deepEqual(seen, [join(f.workspaces, 'task')]);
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
