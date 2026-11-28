import { it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedDependencyStore } from '../prepare-development-host.mjs';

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
  assert.deepEqual(await keys(join(f.store, 'shared/toolchains')), [toolchainKey]);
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
import process from 'node:process';
