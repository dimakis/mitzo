import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  realpath,
  symlink,
  chmod,
  rm,
  readdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dependencyIdentity,
  defaultConsumerContainers,
  findDependencySet,
  hostPlaywrightBrowsers,
  lifecycleInputs,
  managedDependencyConsumers,
  publishDependencySet,
  publishSharedCache,
  restoreSharedCache,
  restoreDependencySet,
  pruneDependencyStore,
  sharedCacheKinds,
} from '../lib/dependency-store.mjs';

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    const writable = async (path) => {
      const { lstat } = await import('node:fs/promises');
      const info = await lstat(path);
      if (info.isSymbolicLink()) return;
      await chmod(path, info.isDirectory() ? 0o755 : 0o644);
      if (info.isDirectory())
        for (const name of await readdir(path)) await writable(join(path, name));
    };
    await writable(root);
    await rm(root, { recursive: true, force: true });
  }
});
const runtime = { platform: process.platform, arch: process.arch, abi: process.versions.modules };
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dependency-store-')));
  roots.push(root);
  const store = join(root, 'store');
  const cwd = join(store, '.builds', 'trusted');
  const manifest = JSON.stringify({ name: 'fixture', workspaces: ['packages/*'] });
  const lock = JSON.stringify({
    packages: {
      '': { name: 'fixture' },
      'packages/example': { name: '@mitzo/example' },
      'node_modules/@mitzo/example': { resolved: 'packages/example', link: true },
    },
  });
  const source = async (path) => {
    await mkdir(join(path, 'packages/example'), { recursive: true });
    await mkdir(join(path, 'packages/sqlite-file-owner'), { recursive: true });
    await writeFile(join(path, 'package.json'), manifest);
    await writeFile(join(path, 'package-lock.json'), lock);
    await writeFile(join(path, 'packages/example/package.json'), '{"name":"@mitzo/example"}');
    await writeFile(join(path, 'packages/sqlite-file-owner/owner.cc'), 'native-source');
  };
  await source(cwd);
  await mkdir(join(cwd, 'node_modules/@mitzo'), { recursive: true });
  await writeFile(join(cwd, 'node_modules/.package-lock.json'), lock);
  await writeFile(join(cwd, 'node_modules/value'), 'original');
  await symlink('../../packages/example', join(cwd, 'node_modules/@mitzo/example'));
  const target = join(root, 'session');
  await source(target);
  const toolchain = '.mitzo-devtools/toolchains/fixture';
  await mkdir(join(cwd, toolchain), { recursive: true });
  await writeFile(join(cwd, toolchain, 'receipt.json'), 'verified-toolchain');
  await mkdir(join(cwd, 'packages/sqlite-file-owner/build/Release'), { recursive: true });
  await writeFile(join(cwd, 'packages/sqlite-file-owner/build/Release/addon.node'), 'native');
  const publish = () =>
    publishDependencySet({ store, cwd, runtime, toolchain, verify: async () => ({ ready: true }) });
  return { root, store, cwd, target, source, toolchain, publish };
}

it('clones a verified entry privately with session-local workspace links and native output', async () => {
  const f = await fixture();
  const entry = await f.publish();
  const start = performance.now();
  const restored = await restoreDependencySet({ store: f.store, cwd: f.target });
  assert.equal(restored.status, 'hit');
  assert.equal(restored.key, entry.key);
  assert.ok(performance.now() - start < 60_000);
  assert.equal(
    await realpath(join(f.target, 'node_modules/@mitzo/example')),
    join(f.target, 'packages/example'),
  );
  const second = join(f.root, 'second');
  await f.source(second);
  await restoreDependencySet({ store: f.store, cwd: second });
  await writeFile(join(f.target, 'node_modules/value'), 'session-only');
  assert.equal(await readFile(join(second, 'node_modules/value'), 'utf8'), 'original');
  assert.equal(
    await readFile(join(f.store, 'entries', entry.key, 'payload/node_modules/value'), 'utf8'),
    'original',
  );
  assert.equal(
    await readFile(join(f.target, 'packages/sqlite-file-owner/build/Release/addon.node'), 'utf8'),
    'native',
  );
});

it('keys the lockfile, runtime and native workspace source, excluding generated output', async () => {
  const f = await fixture();
  const key = await dependencyIdentity(f.cwd, runtime);
  await writeFile(join(f.cwd, 'packages/sqlite-file-owner/build/Release/addon.node'), 'rebuilt');
  assert.equal(await dependencyIdentity(f.cwd, runtime), key);
  assert.notEqual(await dependencyIdentity(f.cwd, { ...runtime, abi: 'different' }), key);
  await writeFile(join(f.cwd, 'packages/sqlite-file-owner/owner.cc'), 'changed-source');
  assert.notEqual(await dependencyIdentity(f.cwd, runtime), key);
});

it('keys install lifecycle inputs, not unrelated repository scripts', async () => {
  const f = await fixture();
  await mkdir(join(f.cwd, 'scripts/lib'), { recursive: true });
  await writeFile(
    join(f.cwd, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      workspaces: ['packages/*'],
      scripts: {
        postinstall: 'node scripts/hook.mjs',
        prepare: 'husky || true',
        test: 'node scripts/unrelated.mjs',
      },
    }),
  );
  await writeFile(join(f.cwd, 'scripts/hook.mjs'), "import { x } from './lib/helper.mjs';");
  await writeFile(join(f.cwd, 'scripts/lib/helper.mjs'), 'export const x = 1;');
  await writeFile(join(f.cwd, 'scripts/unrelated.mjs'), 'one');
  assert.deepEqual(await lifecycleInputs(f.cwd), {
    complete: true,
    files: ['scripts/hook.mjs', 'scripts/lib/helper.mjs'],
  });
  const key = await dependencyIdentity(f.cwd, runtime);
  // Ordinary repository work must not make every task miss the store.
  await writeFile(join(f.cwd, 'scripts/unrelated.mjs'), 'two');
  assert.equal(await dependencyIdentity(f.cwd, runtime), key);
  await writeFile(join(f.cwd, 'scripts/lib/helper.mjs'), 'export const x = 2;');
  const helperKey = await dependencyIdentity(f.cwd, runtime);
  assert.notEqual(helperKey, key);
  await writeFile(join(f.cwd, 'scripts/hook.mjs'), "import { x } from './lib/helper.mjs'; x;");
  assert.notEqual(await dependencyIdentity(f.cwd, runtime), helperKey);
});

it('keys the whole scripts tree when a lifecycle input cannot be resolved', async () => {
  const f = await fixture();
  await mkdir(join(f.cwd, 'scripts'), { recursive: true });
  await writeFile(
    join(f.cwd, 'package.json'),
    JSON.stringify({ name: 'fixture', scripts: { postinstall: 'bash scripts/missing.sh' } }),
  );
  await writeFile(join(f.cwd, 'scripts/unrelated.mjs'), 'one');
  assert.equal((await lifecycleInputs(f.cwd)).complete, false);
  const key = await dependencyIdentity(f.cwd, runtime);
  await writeFile(join(f.cwd, 'scripts/unrelated.mjs'), 'two');
  assert.notEqual(await dependencyIdentity(f.cwd, runtime), key);
});

it('fails closed for hook commands whose inputs it cannot follow', async () => {
  const f = await fixture();
  await writeFile(join(f.cwd, 'install.js'), 'one');
  const inputs = async (postinstall) => {
    await writeFile(
      join(f.cwd, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { postinstall } }),
    );
    return lifecycleInputs(f.cwd);
  };
  assert.deepEqual(await inputs('node install.js'), { complete: true, files: ['install.js'] });
  assert.deepEqual(await inputs('husky || true'), { complete: true, files: [] });
  // node-gyp is input-free only for the native package whose source is hashed.
  for (const command of [
    'npm run build:native',
    'npx tsx scripts/x.ts',
    'bash install.sh',
    'node-gyp rebuild',
    'node "install.js"',
  ])
    assert.equal((await inputs(command)).complete, false, command);
});

it('resolves every install lifecycle input of this repository precisely', async () => {
  const repository = join(import.meta.dirname, '..', '..');
  const inputs = await lifecycleInputs(repository);
  assert.equal(inputs.complete, true);
  assert.ok(inputs.files.includes('scripts/prepare-terminal-native.mjs'));
});

it('names why the store was not used, including sandboxes that cannot see the host', async () => {
  const f = await fixture();
  assert.deepEqual(await restoreDependencySet({ store: f.store, cwd: f.target }), {
    status: 'miss',
    reason: 'store_not_seeded',
  });
  // OpenShell (Linux container) sandboxes never mount the Mac host store.
  assert.deepEqual(
    await restoreDependencySet({ store: join(f.root, 'absent'), cwd: f.target, platform: 'linux' }),
    { status: 'unavailable', reason: 'host_store_not_visible' },
  );
  await f.publish();
  await writeFile(join(f.target, 'package-lock.json'), '{"packages":{"":{}}}');
  assert.deepEqual(await restoreDependencySet({ store: f.store, cwd: f.target }), {
    status: 'miss',
    reason: 'identity_not_seeded',
  });
});

it('bounds shared caches, refuses task sources and never uses or overwrites with a damaged copy', async () => {
  const f = await fixture();
  const source = join(f.cwd, '.mitzo-devtools/cache-source');
  await mkdir(source, { recursive: true });
  await writeFile(join(source, 'tarball'), 'host');
  const [older, newer] = ['a', 'b'].map((c) => c.repeat(64));
  await assert.rejects(
    publishSharedCache({ store: f.store, kind: 'npm-cache', key: older, source: f.target }),
    { code: 'untrusted_build' },
  );
  await publishSharedCache({ store: f.store, kind: 'npm-cache', key: older, source, now: 1 });
  const second = await publishSharedCache({
    store: f.store,
    kind: 'npm-cache',
    key: newer,
    source,
    now: 2,
  });
  assert.deepEqual(second.removed, [older]);
  const target = join(f.target, '.mitzo-devtools/cache/npm');
  await mkdir(target, { recursive: true });
  assert.deepEqual(await restoreSharedCache({ store: f.store, kind: 'npm-cache', target }), {
    status: 'hit',
    key: newer,
  });
  await writeFile(join(target, 'tarball'), 'session-only');
  assert.equal(
    await readFile(join(f.store, 'shared/npm-cache', newer, 'payload/tarball'), 'utf8'),
    'host',
  );
  // A task's own populated cache is never replaced.
  assert.deepEqual(await restoreSharedCache({ store: f.store, kind: 'npm-cache', target }), {
    status: 'present',
  });
  const empty = join(f.root, 'empty-cache');
  await mkdir(empty);
  const stored = join(f.store, 'shared/npm-cache', newer, 'payload/tarball');
  await chmod(stored, 0o644);
  await writeFile(stored, 'tampered');
  assert.deepEqual(await restoreSharedCache({ store: f.store, kind: 'npm-cache', target: empty }), {
    status: 'invalid',
    reason: 'integrity_mismatch',
  });
  assert.deepEqual(await readdir(empty), []);
  assert.deepEqual(
    (await readdir(f.root)).filter((name) => name.startsWith('.shared-')),
    [],
  );
});

it('treats an entry built with another toolchain or platform as not current', async () => {
  const f = await fixture();
  const entry = await f.publish();
  const find = (toolchain) => findDependencySet({ store: f.store, cwd: f.cwd, toolchain });
  assert.equal(await find(f.toolchain), entry.key);
  // A Node specification change (new ABI) must rebuild, not stay "current".
  assert.equal(await find('.mitzo-devtools/toolchains/other'), null);
});

it('selects the newest shared toolchain for the task toolchain specification', async () => {
  const f = await fixture();
  const spec = 'd'.repeat(64);
  const publish = async (key, selector, version, now) => {
    const source = join(f.cwd, '.mitzo-devtools', `toolchain-${version}`);
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'node'), version);
    await publishSharedCache({ store: f.store, kind: 'toolchains', key, selector, source, now });
  };
  await publish('1'.repeat(64), spec, '24.1.0', 1);
  await publish('2'.repeat(64), spec, '24.2.0', 2);
  await publish('3'.repeat(64), 'e'.repeat(64), '26.0.0', 3);
  const target = join(f.target, '.mitzo-devtools/toolchains/spec');
  await mkdir(target, { recursive: true });
  const restored = await restoreSharedCache({
    store: f.store,
    kind: 'toolchains',
    selector: spec,
    target,
    replace: true,
  });
  assert.deepEqual(restored, { status: 'hit', key: '2'.repeat(64) });
  assert.equal(await readFile(join(target, 'node'), 'utf8'), '24.2.0');
  assert.deepEqual(
    await restoreSharedCache({
      store: f.store,
      kind: 'toolchains',
      selector: 'f'.repeat(64),
      target,
      replace: true,
    }),
    { status: 'miss' },
  );
});

it('keeps one cargo registry and two Rust toolchains keyed by version and host', async () => {
  const f = await fixture();
  assert.deepEqual(sharedCacheKinds, [
    'toolchains',
    'node-gyp',
    'npm-cache',
    'cargo-registry',
    'rust-toolchain',
  ]);
  const publish = async (kind, key, selector, now) => {
    const source = join(f.cwd, '.mitzo-devtools', `${kind}-${now}`);
    await mkdir(join(source, 'bin'), { recursive: true });
    await writeFile(join(source, 'bin', 'cargo'), key);
    return publishSharedCache({ store: f.store, kind, key, selector, source, now });
  };
  const [first, second, third] = ['1.95.0', '1.96.0', '1.96.1'].map(
    (version) => `${version}-aarch64-apple-darwin`,
  );
  await publish('rust-toolchain', first, '1.95.0', 1);
  await publish('rust-toolchain', second, 'stable', 2);
  assert.deepEqual((await publish('rust-toolchain', third, '1.96.1', 3)).removed, [first]);
  // Directory-shaped keys only: no ledger names, traversal or bare channels.
  for (const [key, selector] of [
    ['usage.json', undefined],
    ['../1.96.1', undefined],
    ['stable', undefined],
    [third, 'Stable/x'],
  ])
    await assert.rejects(publish('rust-toolchain', key, selector, 4), {
      code: 'invalid_shared_cache',
    });
  const target = join(f.target, '.mitzo-devtools/rust');
  await mkdir(target, { recursive: true });
  for (const [selector, key] of [
    ['1.96.1', third],
    ['stable', second],
  ]) {
    assert.deepEqual(
      await restoreSharedCache({
        store: f.store,
        kind: 'rust-toolchain',
        selector,
        target,
        replace: true,
      }),
      { status: 'hit', key },
    );
    assert.equal(await readFile(join(target, 'bin/cargo'), 'utf8'), key);
  }
  await publish('cargo-registry', 'a'.repeat(64), undefined, 1);
  const registry = await publish('cargo-registry', 'b'.repeat(64), undefined, 2);
  assert.deepEqual(registry.removed, ['a'.repeat(64)]);
  await assert.rejects(publish('cargo-registry', third, undefined, 3), {
    code: 'invalid_shared_cache',
  });
});

it('reports an unexpected shared clone failure instead of failing setup', async () => {
  const f = await fixture();
  const source = join(f.cwd, '.mitzo-devtools/cache-source');
  await mkdir(join(source, 'locked'), { recursive: true });
  await writeFile(join(source, 'locked', 'tarball'), 'host');
  const key = 'a'.repeat(64);
  await publishSharedCache({ store: f.store, kind: 'npm-cache', key, source });
  // An unreadable payload stands in for EXDEV/EPERM clone failures.
  const locked = join(f.store, 'shared/npm-cache', key, 'payload', 'locked');
  await chmod(locked, 0o000);
  const target = join(f.root, 'cache');
  await mkdir(target);
  const result = await restoreSharedCache({ store: f.store, kind: 'npm-cache', target });
  await chmod(locked, 0o555);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /^[A-Za-z_]+$/);
  assert.deepEqual(await readdir(target), []);
});

it('refuses promotion from session-owned paths and failed verification', async () => {
  const f = await fixture();
  await assert.rejects(
    publishDependencySet({
      store: f.store,
      cwd: f.target,
      runtime,
      toolchain: f.toolchain,
      verify: async () => ({ ready: true }),
    }),
    { code: 'untrusted_build' },
  );
  await assert.rejects(
    publishDependencySet({
      store: f.store,
      cwd: f.cwd,
      runtime,
      toolchain: f.toolchain,
      verify: async () => {
        throw Error('native probe failed');
      },
    }),
    /native probe failed/,
  );
  assert.equal((await restoreDependencySet({ store: f.store, cwd: f.target })).status, 'miss');
});

it('rejects external links, corrupted contents and redirected session destinations', async () => {
  const f = await fixture();
  await symlink('/etc/passwd', join(f.cwd, 'node_modules/escape'));
  await assert.rejects(f.publish(), { code: 'unsafe_link' });
  assert.ok(!(await readdir(f.store)).some((name) => name.startsWith('.pending-')));
  await rm(join(f.cwd, 'node_modules/escape'));
  const entry = await f.publish();
  const file = join(f.store, 'entries', entry.key, 'payload/node_modules/value');
  await chmod(file, 0o644);
  await writeFile(file, 'corrupt');
  const result = await restoreDependencySet({ store: f.store, cwd: f.target });
  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'integrity_mismatch');
  await assert.rejects(readFile(join(f.target, 'node_modules/value')), { code: 'ENOENT' });
});

it('prunes only owned entries by host-recorded LRU with a finite entry/age bound', async () => {
  const f = await fixture();
  const first = await f.publish();
  await writeFile(join(f.cwd, 'package-lock.json'), '{"packages":{}}');
  const second = await f.publish();
  const unrelated = join(f.store, 'keep-user-data');
  await writeFile(unrelated, 'keep');
  await pruneDependencyStore({ store: f.store, maxEntries: 1, maxAgeMs: 30 * 86400_000 });
  assert.deepEqual(await readdir(join(f.store, 'entries')), [second.key]);
  assert.notEqual(second.key, first.key);
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
});

it('rejects malformed metadata before replacing task files', async () => {
  const f = await fixture();
  const entry = await f.publish();
  const path = join(f.store, 'entries', entry.key, 'entry.json');
  const metadata = JSON.parse(await readFile(path, 'utf8'));
  await chmod(path, 0o644);
  metadata.parts = ['.mitzo-devtools/toolchains/../../package.json'];
  await writeFile(path, JSON.stringify(metadata));
  const before = await readFile(join(f.target, 'package.json'), 'utf8');
  const result = await restoreDependencySet({ store: f.store, cwd: f.target });
  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'invalid_entry');
  assert.equal(await readFile(join(f.target, 'package.json'), 'utf8'), before);
});

it('refuses symlinked install destinations without changing their target', async () => {
  const f = await fixture();
  await f.publish();
  const outside = join(f.root, 'other-session');
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'original');
  await symlink(outside, join(f.target, 'node_modules'));
  await assert.rejects(restoreDependencySet({ store: f.store, cwd: f.target }), {
    code: 'redirected_directory',
  });
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'original');
});

it('retains the recently read entry and expires old entries without touching other data', async () => {
  const f = await fixture();
  const first = await f.publish();
  await writeFile(join(f.cwd, 'package-lock.json'), '{"packages":{}}');
  await f.publish();
  assert.equal((await restoreDependencySet({ store: f.store, cwd: f.target })).status, 'hit');
  await pruneDependencyStore({ store: f.store, maxEntries: 1, usageRoots: [f.target] });
  assert.deepEqual(await readdir(join(f.store, 'entries')), [first.key]);
  await pruneDependencyStore({ store: f.store, now: Date.now() + 31 * 86400_000 });
  assert.deepEqual(await readdir(join(f.store, 'entries')), []);
});
it('never prunes entries that live workspaces still use, even beyond the entry bound', async () => {
  const f = await fixture();
  const first = await f.publish();
  await writeFile(join(f.cwd, 'package-lock.json'), '{"packages":{}}');
  const second = await f.publish();
  await writeFile(join(f.cwd, 'package-lock.json'), '{"packages":{"":{}}}');
  const third = await f.publish();
  const tasks = [];
  for (const [name, key] of [
    ['live-first', first.key],
    ['live-second', second.key],
    ['live-third', third.key],
  ]) {
    const task = join(f.root, name);
    await mkdir(join(task, '.mitzo-devtools'), { recursive: true });
    await writeFile(
      join(task, '.mitzo-devtools/dependency-store-use.json'),
      JSON.stringify({ key }),
    );
    tasks.push(task);
  }
  assert.deepEqual(
    await pruneDependencyStore({ store: f.store, maxEntries: 2, usageRoots: tasks }),
    [],
  );
  // Live entries still have a hard ceiling of twice the entry bound.
  assert.equal(
    (await pruneDependencyStore({ store: f.store, maxEntries: 1, usageRoots: tasks })).length,
    1,
  );
  // Once no task has used an entry within the age bound, the entry bound applies.
  const later = Date.now() + 31 * 86400_000;
  assert.equal(
    (await pruneDependencyStore({ store: f.store, maxEntries: 1, usageRoots: tasks, now: later }))
      .length,
    2,
  );
});

it('discovers task checkouts in every workspace layout without walking dependencies', async () => {
  const f = await fixture();
  const container = join(f.root, 'workspaces');
  const consumer = async (...parts) => {
    await mkdir(join(container, ...parts, '.mitzo-devtools'), { recursive: true });
    return join(container, ...parts);
  };
  const expected = [
    await consumer('ordinary-1'), // ordinary or specialist task
    await consumer('worktree-1', '.repository-tasks', 'mitzo'), // nested clone in a worktree
    await consumer('worktree-2', '.scratch', 'mitzo'),
  ];
  await mkdir(join(container, 'worktree-3', 'checkout'), { recursive: true });
  await writeFile(join(container, 'worktree-3', 'checkout', 'package-lock.json'), '{}');
  expected.push(await consumer('worktree-3', 'checkout')); // nested non-hidden checkout
  await consumer('worktree-4', 'node_modules', 'pkg'); // dependency trees are never walked
  await mkdir(join(container, 'outside', '.mitzo-devtools'), { recursive: true });
  await symlink(join(container, 'outside'), join(container, 'worktree-5'));
  const { roots } = await managedDependencyConsumers({ containers: [container] });
  assert.deepEqual(roots.sort(), [...expected, join(container, 'outside')].sort());
  await assert.rejects(managedDependencyConsumers({ containers: [container], limit: 3 }), {
    code: 'consumer_scan_limit',
  });
});

it('derives consumer containers for ordinary, repository and worktree tasks', () => {
  const containers = defaultConsumerContainers({ REPO_PATH: '/repo' }, '/home/user');
  assert.deepEqual(containers, [
    '/home/user/.local/share/mitzo/ordinary-tasks',
    '/repo/.claude/worktrees',
    '/repo/.claude/repository-tasks',
    '/repo/.cursor/worktrees',
  ]);
  assert.deepEqual(defaultConsumerContainers({ MITZO_ORDINARY_TASK_ROOT: '/tasks' }, '/h'), [
    '/tasks',
  ]);
  // Secondary repositories (.mitzo.json repos) get their own session worktrees.
  assert.deepEqual(
    defaultConsumerContainers({ MITZO_ORDINARY_TASK_ROOT: '/tasks' }, '/h', ['/mitzo', 'rel']),
    [
      '/tasks',
      '/mitzo/.claude/worktrees',
      '/mitzo/.claude/repository-tasks',
      '/mitzo/.cursor/worktrees',
    ],
  );
});

it('selects the host Playwright browsers only for the installed Playwright version', async () => {
  const f = await fixture();
  await mkdir(join(f.target, 'node_modules/playwright-core'), { recursive: true });
  await writeFile(
    join(f.target, 'node_modules/playwright-core/package.json'),
    '{"version":"1.63.0"}',
  );
  const select = (env = {}) =>
    hostPlaywrightBrowsers({ store: f.store, cwd: f.target, env, platform: 'darwin' });
  assert.deepEqual(await select({ PLAYWRIGHT_BROWSERS_PATH: '/ci' }), {
    status: 'configured',
    path: '/ci',
  });
  assert.deepEqual(await select(), { status: 'not_seeded' });
  const shared = join(f.store, 'shared/playwright-browsers');
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, 'mitzo-browsers.json'), '{"version":"1.62.0"}');
  assert.deepEqual(await select(), { status: 'version_mismatch' });
  await writeFile(join(shared, 'mitzo-browsers.json'), '{"version":"1.63.0"}');
  assert.deepEqual(await select(), { status: 'shared', path: shared });
  assert.deepEqual(
    await hostPlaywrightBrowsers({ store: f.store, cwd: f.target, env: {}, platform: 'linux' }),
    { status: 'unavailable' },
  );
});

it('restores the host build modes that the copied toolchain receipt hashes', async () => {
  const f = await fixture();
  // A host installation created under umask 077.
  await chmod(join(f.cwd, f.toolchain, 'receipt.json'), 0o600);
  await chmod(join(f.cwd, f.toolchain), 0o700);
  await f.publish();
  assert.equal((await restoreDependencySet({ store: f.store, cwd: f.target })).status, 'hit');
  const mode = async (path) => (await lstat(join(f.target, path))).mode & 0o777;
  assert.equal(await mode(f.toolchain), 0o700);
  assert.equal(await mode(`${f.toolchain}/receipt.json`), 0o600);
  assert.equal(await mode('node_modules/value'), 0o644 & ~process.umask());
});

it('refreshes host usage when re-publishing so retention keeps the verified identity', async () => {
  const f = await fixture();
  const old = Date.now() - 40 * 86400_000;
  const entry = await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime,
    toolchain: f.toolchain,
    verify: async () => ({ ready: true }),
    now: old,
  });
  const republished = await f.publish();
  assert.equal(republished.key, entry.key);
  assert.deepEqual(await pruneDependencyStore({ store: f.store }), []);
  assert.deepEqual(await readdir(join(f.store, 'entries')), [entry.key]);
});

it('does not block on a task-planted FIFO usage receipt', async () => {
  const f = await fixture();
  await f.publish();
  await mkdir(join(f.target, '.mitzo-devtools'), { recursive: true });
  await promisify(execFile)('mkfifo', [
    join(f.target, '.mitzo-devtools/dependency-store-use.json'),
  ]);
  const outcome = await Promise.race([
    pruneDependencyStore({ store: f.store, usageRoots: [f.target] }).then(() => 'completed'),
    new Promise((settle) => setTimeout(() => settle('blocked'), 5_000).unref()),
  ]);
  assert.equal(outcome, 'completed');
  await assert.rejects(lstat(join(f.store, '.writer')), { code: 'ENOENT' });
});

it('ignores an oversized usage receipt as a retention claim', async () => {
  const f = await fixture();
  const old = Date.now() - 40 * 86400_000;
  const entry = await publishDependencySet({
    store: f.store,
    cwd: f.cwd,
    runtime,
    toolchain: f.toolchain,
    verify: async () => ({ ready: true }),
    now: old,
  });
  await mkdir(join(f.target, '.mitzo-devtools'), { recursive: true });
  await writeFile(
    join(f.target, '.mitzo-devtools/dependency-store-use.json'),
    JSON.stringify({ key: entry.key, padding: 'x'.repeat(2048) }),
  );
  assert.deepEqual(await pruneDependencyStore({ store: f.store, usageRoots: [f.target] }), [
    entry.key,
  ]);
});

it('falls back to the isolated install when an entry payload is removed', async () => {
  const f = await fixture();
  const entry = await f.publish();
  const payload = join(f.store, 'entries', entry.key, 'payload');
  await chmod(join(f.store, 'entries', entry.key), 0o755);
  const writable = async (path) => {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return;
    await chmod(path, info.isDirectory() ? 0o755 : 0o644);
    if (info.isDirectory())
      for (const name of await readdir(path)) await writable(join(path, name));
  };
  await writable(payload);
  await rm(payload, { recursive: true });
  const result = await restoreDependencySet({ store: f.store, cwd: f.target });
  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'entry_removed');
  await assert.rejects(readFile(join(f.target, 'node_modules/value')), { code: 'ENOENT' });
});

it('skips schema 1 entries on restore and retention removes them', async () => {
  const f = await fixture();
  const entry = await f.publish();
  const path = join(f.store, 'entries', entry.key, 'entry.json');
  const metadata = JSON.parse(await readFile(path, 'utf8'));
  await chmod(path, 0o644);
  await writeFile(path, JSON.stringify({ ...metadata, schema: 1, modes: undefined }));
  assert.equal((await restoreDependencySet({ store: f.store, cwd: f.target })).status, 'miss');
  assert.deepEqual(await pruneDependencyStore({ store: f.store }), [entry.key]);
});

it('restores in a sandbox that refuses protected editor metadata inside packages', async () => {
  const f = await fixture();
  await mkdir(join(f.cwd, 'node_modules/pkg/.idea'), { recursive: true });
  await writeFile(join(f.cwd, 'node_modules/pkg/.idea/vcs.xml'), 'editor');
  await writeFile(join(f.cwd, 'node_modules/pkg/.gitmodules'), 'vcs');
  await writeFile(join(f.cwd, 'node_modules/pkg/index.js'), 'module.exports = 1');
  const entry = await f.publish();
  const { cp } = await import('node:fs/promises');
  // Like the Claude Code sandbox: everything else is cloned, protected paths are refused.
  const refused = (path) => path.includes('/.idea/') || path.endsWith('/.gitmodules');
  const sandboxClone = async (source, target) => {
    await cp(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => !refused(path),
    });
    throw Object.assign(new Error('clonefile failed: Operation not permitted'), { code: 1 });
  };
  const restored = await restoreDependencySet({
    store: f.store,
    cwd: f.target,
    cloneTree: sandboxClone,
  });
  assert.equal(restored.status, 'hit');
  assert.equal(restored.key, entry.key);
  assert.equal(
    await readFile(join(f.target, 'node_modules/pkg/index.js'), 'utf8'),
    'module.exports = 1',
  );

  // Anything else missing stays an explicit failure, never a silent partial install.
  const other = join(f.root, 'other');
  await f.source(other);
  const lossyClone = async (source, target) => {
    await cp(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => !path.endsWith('pkg/index.js'),
    });
    throw Object.assign(new Error('copy failed'), { code: 1 });
  };
  await assert.rejects(
    restoreDependencySet({ store: f.store, cwd: other, cloneTree: lossyClone }),
    /copy failed/,
  );
  await assert.rejects(readFile(join(other, 'node_modules/pkg/index.js')), { code: 'ENOENT' });
});
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat } from 'node:fs/promises';
import { setTimeout } from 'node:timers';
