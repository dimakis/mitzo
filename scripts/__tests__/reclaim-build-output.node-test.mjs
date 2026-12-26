import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { findForeignEntry } from '../lib/tagged-output.mjs';
import {
  findCheckouts,
  inspectCheckout,
  readChats,
  reclaimCheckout,
} from '../reclaim-build-output.mjs';

const HOUR = 60 * 60 * 1000;
const old = new Date(Date.now() - 48 * HOUR);
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
};
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args],
    {
      env,
      encoding: 'utf8',
    },
  ).trim();
const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function container() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'reclaim-output-')));
  roots.push(root);
  await mkdir(join(root, 'tasks'));
  return join(root, 'tasks');
}

/** Age everything, so only what a test changes afterwards is recent. */
async function age(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await age(path);
    else if (!entry.isSymbolicLink()) await utimes(path, old, old);
  }
  await utimes(directory, old, old);
}

const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# cargo\n';
async function buildOutput(path, tag = TAG) {
  await mkdir(join(path, 'debug', 'deps'), { recursive: true });
  await mkdir(join(path, 'debug', '.fingerprint'));
  await writeFile(join(path, 'CACHEDIR.TAG'), tag);
  await writeFile(
    join(path, 'debug', 'deps', 'libserde_core-0123456789abcdef.rlib'),
    'x'.repeat(20_000),
  );
  await writeFile(join(path, 'debug', 'deps', 'app-0123456789abcdef'), 'x'.repeat(20_000));
}

/** A clean checkout whose only commit is on a network remote, with build output. */
async function checkout(tasks, name, { remote = 'https://example.invalid/o/r.git' } = {}) {
  const path = join(tasks, name, '.repository-tasks', 'core');
  await mkdir(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  await writeFile(join(path, '.gitignore'), 'target\n');
  await writeFile(join(path, 'main.rs'), 'fn main() {}\n');
  await writeFile(
    join(path, 'Cargo.lock'),
    '[[package]]\nname = "app"\n\n[[package]]\nname = "serde-core"\nsource = "registry+https://x"\n',
  );
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'base');
  if (remote) git(path, 'remote', 'add', 'origin', remote);
  git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await buildOutput(join(path, 'target'));
  await age(path);
  return path;
}

const context = (tasks, extra = {}) => ({
  container: tasks,
  chats: [],
  processes: async () => ['/'],
  ...extra,
});
const chat = (cwd, extra = {}) => ({
  id: 'chat-1',
  cwd,
  state: 'ENDED',
  updatedAt: old.getTime(),
  retiredAt: null,
  ...extra,
});
/** Everything except build output, with contents, and the Git refs. */
async function snapshot(path) {
  const files = {};
  for (const name of await readdir(path))
    if (!['target', '.git'].includes(name) && (await lstat(join(path, name))).isFile())
      files[name] = await readFile(join(path, name), 'utf8');
  return { files, refs: git(path, 'for-each-ref'), status: git(path, 'status', '--porcelain') };
}

it('removes only the build output of an offline, clean and pushed checkout, once', async () => {
  const tasks = await container();
  const path = await checkout(tasks, 'a');
  const before = await snapshot(path);
  assert.deepEqual((await findCheckouts(tasks)).checkouts, [path]);

  const facts = await inspectCheckout(path, context(tasks, { chats: [chat(join(tasks, 'a'))] }));
  assert.equal(facts.reason, null);
  assert.deepEqual(facts.owners, [{ id: 'chat-1', state: 'ENDED', retired: false }]);
  assert.ok(existsSync(join(path, 'target')), 'inspection removes nothing');
  const [output] = facts.output;
  assert.ok(output.registryBytes > 0 && output.registryBytes < output.bytes);

  assert.deepEqual((await reclaimCheckout(path, context(tasks))).removed, [join(path, 'target')]);
  assert.equal(existsSync(join(path, 'target')), false);
  assert.deepEqual(await snapshot(path), before);
  const again = await reclaimCheckout(path, context(tasks));
  assert.deepEqual([again.removed, again.failed], [[], []]);
});

const keeps = {
  dirty: async (path) => {
    await writeFile(join(path, 'untracked.rs'), 'work\n');
    await utimes(join(path, 'untracked.rs'), old, old);
    await utimes(path, old, old);
  },
  unpushed: async (path) => {
    git(path, 'commit', '-q', '--allow-empty', '-m', 'local');
    await age(join(path, '.git'));
  },
  'unpushed on another branch': async (path) => {
    git(path, 'checkout', '-q', '-b', 'other');
    git(path, 'commit', '-q', '--allow-empty', '-m', 'local');
    git(path, 'checkout', '-q', 'main');
    await age(path);
  },
  git_busy: async (path) => writeFile(join(path, '.git', 'index.lock'), ''),
  git_config_not_allowlisted: async (path) =>
    git(path, 'config', 'filter.x.clean', `touch ${join(path, 'executed')}`),
  'live:recently_changed': async (path) => writeFile(join(path, 'target', 'debug', 'new'), 'x'),
};
for (const [name, change] of Object.entries(keeps))
  it(`keeps build output: ${name}`, async () => {
    const tasks = await container();
    const path = await checkout(tasks, 'a');
    await change(path);
    const result = await reclaimCheckout(path, context(tasks));
    assert.equal(result.reason, name.startsWith('unpushed') ? 'unpushed' : name);
    assert.deepEqual(result.removed, []);
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')));
    assert.equal(existsSync(join(path, 'executed')), false);
  });

it('does not count a local mirror as pushed', async () => {
  const tasks = await container();
  const path = await checkout(tasks, 'a', { remote: '/srv/mirror.git' });
  assert.equal((await reclaimCheckout(path, context(tasks))).reason, 'no_published_remote');
  assert.ok(existsSync(join(path, 'target')));
});

it('keeps the output while a process or chat uses the task workspace', async () => {
  const tasks = await container();
  const path = await checkout(tasks, 'a');
  const task = join(tasks, 'a');
  const reason = async (extra) => (await reclaimCheckout(path, context(tasks, extra))).reason;
  const now = Date.now();
  assert.equal(await reason({ processes: async () => [task] }), 'live:process');
  assert.equal(await reason({ processes: async () => [join(path, 'src')] }), 'live:process');
  assert.equal(await reason({ chats: [chat(task, { state: 'ACTIVE' })] }), 'live:chat_running');
  assert.equal(
    await reason({ chats: [chat(task, { state: 'ACTIVE', retiredAt: now })] }),
    'live:chat_running',
  );
  assert.equal(
    await reason({ chats: [chat(task, { updatedAt: now })] }),
    'live:chat_recently_active',
  );
  assert.equal(await reason({ chats: null }), 'chats_unknown');
  await assert.rejects(
    reclaimCheckout(
      path,
      context(tasks, { processes: () => Promise.reject(new Error('no lsof')) }),
    ),
    /no lsof/,
  );
  assert.ok(existsSync(join(path, 'target')));
  // A chat at the repository root or in another task does not hold this one.
  const others = [chat(tasks, { state: 'ACTIVE' }), chat(join(tasks, 'ab'), { state: 'ACTIVE' })];
  // A retired chat that has stopped does not need to have been idle.
  const retired = chat(task, { updatedAt: now, retiredAt: now });
  assert.equal(await reason({ chats: [...others, retired] }), null);
  assert.equal(existsSync(join(path, 'target')), false);
});

it('keeps directories that are not provably regenerable build output', async () => {
  const tasks = await container();
  const path = await checkout(tasks, 'a');
  const outside = join(tasks, '..', 'outside');
  await buildOutput(outside);
  await writeFile(join(path, '.gitignore'), 'target\nfake\nnested\nlinked\ntracked\n');
  await buildOutput(join(path, 'fake'), 'not the signature');
  await buildOutput(join(path, 'nested'));
  await mkdir(join(path, 'nested', 'inner', '.git'), { recursive: true });
  await buildOutput(join(path, 'tracked'));
  await buildOutput(join(path, 'visible'));
  await symlink(outside, join(path, 'linked'));
  await rm(join(path, 'target'), { recursive: true });
  await symlink(outside, join(path, 'target'));
  git(path, 'add', '.gitignore', 'visible');
  git(path, 'add', '-f', 'tracked/CACHEDIR.TAG');
  git(path, 'commit', '-qm', 'more');
  git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await age(path);

  const result = await reclaimCheckout(path, context(tasks));
  assert.equal(result.reason, null);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(
    Object.fromEntries(result.output.map((item) => [item.path.slice(path.length + 1), item.keep])),
    {
      nested: 'holds_git_checkout',
      tracked: 'holds_tracked_files',
      visible: 'holds_tracked_files',
    },
  );
  assert.ok(existsSync(join(outside, 'CACHEDIR.TAG')));
});

const handWritten = {
  'a scratch crate beside the profiles': 'flows-lib/Cargo.toml',
  'only a source directory': 'scratch/src/lib.rs',
  'a note at the top': 'notes.md',
  'a stub in a profile': 'debug/stub_crypto.rs',
  'a stub in deps': 'debug/deps/stub.rs',
  'a file without an extension': 'debug/run',
  'a directory among the build units': 'debug/build/mine/build.rs',
  'a file kept in tmp': 'tmp/data.json',
};
for (const [name, file] of Object.entries(handWritten))
  it(`keeps ignored build output that holds other files: ${name}`, async () => {
    const tasks = await container();
    const path = await checkout(tasks, 'a');
    const written = join(path, 'target', file);
    await mkdir(join(written, '..'), { recursive: true });
    await writeFile(written, 'by hand\n');
    await age(path);
    const result = await reclaimCheckout(path, context(tasks));
    // Git reports a clean, pushed checkout: only the look inside protects it.
    assert.deepEqual([result.reason, result.dirtyFiles], [null, 0]);
    assert.deepEqual(result.removed, []);
    assert.equal(result.output[0].keep, 'holds_other_files');
    assert.ok(written.startsWith(result.output[0].foreign));
    assert.equal(await readFile(written, 'utf8'), 'by hand\n');
  });

it('recognises the names Cargo and rustc write', async () => {
  const target = join(await container(), 'target');
  // Taken from a real build, test, release --target and doc run of Cargo 1.96.1.
  const files = [
    '.rustc_info.json',
    '.rustdoc_fingerprint.json',
    'doc/static.files/main.js',
    'doc/app_x/index.html',
    ...['debug', 'aarch64-apple-darwin/release'].flatMap((profile) =>
      [
        '.cargo-lock',
        'app-x.d',
        'libapp_x.rlib',
        'libapp_x.dylib',
        'deps/libapp_x.dylib',
        'deps/app_x-0123456789abcdef.app_x.7a1b-cgu.0.rcgu.o',
        'examples/ex-0123456789abcdef.d',
        '.fingerprint/app-x-0123456789abcdef/invoked.timestamp',
        'build/app-x-0123456789abcdef/out/gen.rs',
        'incremental/app_x-1a9zk3f0q2x/s-h1/dep-graph.bin',
      ].map((file) => `${profile}/${file}`),
    ),
  ];
  await buildOutput(target);
  for (const file of files) {
    await mkdir(join(target, file, '..'), { recursive: true });
    await writeFile(join(target, file), '');
  }
  await writeFile(join(target, 'debug', 'app-x'), '', { mode: 0o755 });
  await mkdir(join(target, 'tmp'));
  assert.equal(await findForeignEntry(target), null);
});

it('recognises a Cargo registry and a Python environment, but not a file beside them', async () => {
  const tasks = await container();
  const layouts = {
    registry: ['index', 'cache', 'src'],
    '.venv': ['bin', 'lib', 'pyvenv.cfg', '.gitignore'],
  };
  for (const [name, entries] of Object.entries(layouts)) {
    const directory = join(tasks, name);
    await mkdir(directory);
    for (const entry of ['CACHEDIR.TAG', ...entries]) await writeFile(join(directory, entry), '');
    assert.equal(await findForeignEntry(directory), null);
    await writeFile(join(directory, 'notes.md'), 'by hand');
    assert.equal(await findForeignEntry(directory), join(directory, 'notes.md'));
  }
});

it('checks only HEAD of a linked worktree and never touches its siblings', async () => {
  const tasks = await container();
  const main = await checkout(tasks, 'a');
  git(main, 'branch', 'unpushed');
  const linked = join(tasks, 'b');
  git(main, 'worktree', 'add', '-q', '--detach', linked);
  git(main, 'checkout', '-q', 'unpushed');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'local');
  await buildOutput(join(linked, 'target'));
  await age(join(tasks, '..'));
  assert.deepEqual((await reclaimCheckout(linked, context(tasks))).removed, [
    join(linked, 'target'),
  ]);
  assert.equal((await reclaimCheckout(main, context(tasks))).reason, 'unpushed');
  assert.ok(existsSync(join(main, 'target')));
});

it('reports a failed removal and still removes the rest', async () => {
  const tasks = await container();
  const path = await checkout(tasks, 'a');
  await buildOutput(join(path, 'crate', 'target'));
  await age(path);
  const result = await reclaimCheckout(path, context(tasks), async (target) => {
    if (target === join(path, 'target'))
      throw Object.assign(new Error('denied\nmore'), { code: 'EACCES' });
    await rm(target, { recursive: true });
  });
  assert.deepEqual(result.removed, [join(path, 'crate', 'target')]);
  assert.deepEqual(result.failed, [
    { path: join(path, 'target'), code: 'EACCES', message: 'denied' },
  ]);
});

it('reads chats with and without the retirement column, and refuses --apply without them', async () => {
  const tasks = await container();
  const file = join(tasks, 'events.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE sessions (session_id TEXT, cwd TEXT, state TEXT, updated_at INTEGER)');
  db.exec("INSERT INTO sessions VALUES ('s1', '/w', 'ENDED', 5), ('s2', NULL, 'ACTIVE', 6)");
  const read = async () => (await readChats(file)).map((row) => ({ ...row }));
  const row = { id: 's1', cwd: '/w', state: 'ENDED', updatedAt: 5, retiredAt: null };
  assert.deepEqual(await read(), [row]);
  db.exec('ALTER TABLE sessions ADD COLUMN retired_at INTEGER; UPDATE sessions SET retired_at = 7');
  assert.deepEqual(await read(), [{ ...row, retiredAt: 7 }]);
  db.close();

  const script = join(import.meta.dirname, '..', 'reclaim-build-output.mjs');
  const refused = spawnSync(process.execPath, [script, '--apply', '--container', tasks], {
    encoding: 'utf8',
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--apply needs --events-db/);
});
