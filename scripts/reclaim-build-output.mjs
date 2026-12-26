#!/usr/bin/env node
/**
 * Report, and on request remove, the build output (Cargo `target/` and other
 * directories tagged with CACHEDIR.TAG) held by Git checkouts inside Mitzo task
 * workspaces.
 *
 *   node scripts/reclaim-build-output.mjs --events-db PATH            # dry run
 *   node scripts/reclaim-build-output.mjs --events-db PATH --apply    # remove
 *     [--container DIR]... [--idle-hours 12] [--json] [--usage]
 *
 * Host operator tool. Only a build-output directory is ever removed: a real
 * directory (not a link) whose CACHEDIR.TAG carries the specification's
 * signature, that Git ignores, that holds no tracked file, no Git checkout and
 * nothing its tool did not write (ignored notes and scratch crates are work too).
 * Source, .git, branches, uncommitted changes and unpushed commits stay.
 * The output is eligible only while its checkout is:
 *   - offline: no process works in its task workspace, every chat that uses it
 *     has ended or is suspended and was idle for --idle-hours (a retired chat
 *     need not have been idle), and neither files nor output changed since;
 *   - clean: `git status` lists nothing, untracked files included;
 *   - pushed: HEAD (in a standalone clone, every branch) is on a network remote;
 *   - readable by Git without running a program from its config, and not busy.
 * Anything that cannot be proven is kept. --apply needs the chat records, and
 * inspects each checkout again just before it removes anything, so repeating a
 * run is safe. A failed removal is reported, the run continues, and it exits 1.
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { lstat, open, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { promisify } from 'node:util';
import { findForeignEntry } from './lib/tagged-output.mjs';
import { defaultConsumerContainers } from './lib/dependency-store.mjs';
import {
  ALLOWED_GIT_CONFIG,
  SAFE_GIT_OPTIONS,
  isPublishedRemoteUrl,
} from './lib/git-safe-config.mjs';

const run = promisify(execFile);
const HOUR = 60 * 60 * 1000;
/** Checkouts sit a few levels below a container (<task>/.repository-tasks/<name>). */
const CHECKOUT_DEPTH = 4;
/** Build output sits at most this deep below its checkout (crates/x/target). */
const OUTPUT_DEPTH = 3;
/** A larger directory is not proven free of a Git checkout, so it is kept. */
const MAX_ENTRIES = 500_000;
const SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';
const skipNames = new Set(['node_modules', '.git', '.mitzo-devtools']);
/** Session states without a running runtime (packages/protocol session lifecycle). */
const OFFLINE_STATES = new Set(['ENDED', 'SUSPENDED']);

const missing = (cause) => cause.code === 'ENOENT' || cause.code === 'ENOTDIR';
async function exists(path) {
  try {
    return await lstat(path);
  } catch (cause) {
    if (missing(cause)) return null;
    throw cause;
  }
}

/** Map with at most `limit` calls at a time, so the disk stays usable. */
async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** True when `path` is `parent` or below it. */
const inside = (parent, path) => {
  const child = relative(parent, path);
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
};

async function tagged(directory) {
  let handle;
  try {
    const tag = join(directory, 'CACHEDIR.TAG');
    if (!(await lstat(tag)).isFile()) return false;
    handle = await open(tag, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(SIGNATURE.length));
    return buffer.toString('utf8', 0, bytesRead) === SIGNATURE;
  } catch (cause) {
    if (missing(cause) || cause.code === 'EACCES' || cause.code === 'EPERM') return false;
    throw cause;
  } finally {
    await handle?.close();
  }
}

/** Checkouts (a `.git` directory or linked-worktree file) below a container. */
export async function findCheckouts(container) {
  const checkouts = [];
  const unreadable = [];
  async function visit(directory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      if (missing(cause)) return;
      unreadable.push({ path: directory, code: cause.code });
      return;
    }
    if (depth > 0 && entries.some((entry) => entry.name === '.git')) checkouts.push(directory);
    if (depth >= CHECKOUT_DEPTH) return;
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !skipNames.has(entry.name) && !(await tagged(path)))
        await visit(path, depth + 1);
    }
  }
  await visit(resolve(container), 0);
  return { checkouts: checkouts.sort(), unreadable };
}

async function git(cwd, ...args) {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])
    delete env[key];
  const { stdout } = await run('git', ['-C', cwd, ...SAFE_GIT_OPTIONS, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    env,
  });
  return stdout.trim();
}
const lines = (text) => text.split('\n').filter(Boolean);

/** Git facts. Config is checked before any command that could run a filter. */
async function gitFacts(checkout) {
  const facts = { dirtyFiles: null, unpushedCommits: null, skip: null, gitDir: null };
  try {
    facts.gitDir = resolve(checkout, await git(checkout, 'rev-parse', '--absolute-git-dir'));
    const keys = lines(await git(checkout, 'config', '--list', '--name-only', '--local'));
    if (await exists(join(facts.gitDir, 'config.worktree')))
      keys.push(...lines(await git(checkout, 'config', '--list', '--name-only', '--worktree')));
    if (keys.some((key) => !ALLOWED_GIT_CONFIG.some((allowed) => allowed.test(key.toLowerCase()))))
      return { ...facts, skip: 'git_config_not_allowlisted' };
    if (await exists(join(facts.gitDir, 'index.lock'))) facts.skip = 'git_busy';
    facts.dirtyFiles = lines(
      await git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    ).length;
    const published = [];
    for (const remote of lines(await git(checkout, 'remote')))
      if (isPublishedRemoteUrl(await git(checkout, 'remote', 'get-url', remote)))
        published.push(`--remotes=${remote}`);
    if (!published.length) return { ...facts, skip: facts.skip ?? 'no_published_remote' };
    // A linked worktree shares branches with its repository; only HEAD is its own.
    const linked = (await lstat(join(checkout, '.git'))).isFile();
    facts.unpushedCommits = Number(
      await git(
        checkout,
        'rev-list',
        '--count',
        'HEAD',
        ...(linked ? [] : ['--branches']),
        '--not',
        ...published,
      ),
    );
  } catch (cause) {
    return { ...facts, skip: 'git_unreadable', detail: firstLine(cause.stderr || cause.message) };
  }
  return facts;
}
const firstLine = (text) => String(text).trim().split('\n')[0].slice(0, 200);

/** Registry crates in Cargo.lock: the units a shared seed could provide. */
async function registryCrates(checkout) {
  let text;
  try {
    text = await readFile(join(checkout, 'Cargo.lock'), 'utf8');
  } catch (cause) {
    if (missing(cause)) return new Set();
    throw cause;
  }
  const names = new Set();
  for (const block of text.split('[[package]]')) {
    const name = /^name = "([^"]+)"/m.exec(block)?.[1];
    if (name && /^source = "registry\+/m.test(block)) names.add(name.replaceAll('-', '_'));
  }
  return names;
}

/** Allocated size, newest change and any nested `.git`, without following links.
 * `registryBytes` is the part in units (`<crate>-<hash>`) of registry crates. */
async function measureOutput(root, crates) {
  const result = { bytes: 0, registryBytes: 0, newest: 0, complete: true, nestedGit: false };
  const hardLinks = new Set();
  let entries = 0;
  const isRegistryUnit = (name) => {
    const crate = /^(.+)-[0-9a-f]{16}(\..+)?$/.exec(name)?.[1].replaceAll('-', '_');
    return !!crate && (crates.has(crate) || crates.has(crate.replace(/^lib/, '')));
  };
  async function walk(directory, registry) {
    let list;
    try {
      list = await readdir(directory);
    } catch (cause) {
      if (!missing(cause)) result.complete = false;
      return;
    }
    for (const name of list) {
      if (++entries > MAX_ENTRIES) result.complete = false;
      if (!result.complete) return;
      if (name === '.git') result.nestedGit = true;
      const path = join(directory, name);
      const info = await exists(path);
      if (!info) continue;
      result.newest = Math.max(result.newest, info.mtimeMs);
      const unit = registry || isRegistryUnit(name);
      const repeated = info.isFile() && info.nlink > 1 && hardLinks.has(info.ino);
      if (info.nlink > 1) hardLinks.add(info.ino);
      if (!repeated) {
        result.bytes += info.blocks * 512;
        if (unit) result.registryBytes += info.blocks * 512;
      }
      if (info.isDirectory()) await walk(path, unit);
    }
  }
  await walk(root, false);
  return result;
}

/** Tagged directories of one checkout, each with why it must stay, if it must. */
async function findBuildOutput(checkout) {
  const outputs = [];
  let crates;
  async function visit(directory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      if (missing(cause) || cause.code === 'EACCES' || cause.code === 'EPERM') return;
      throw cause;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || skipNames.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (await exists(join(path, '.git'))) continue; // a nested checkout has its own row
      if (await tagged(path)) {
        crates ??= await registryCrates(checkout);
        outputs.push({ path, ...(await measureOutput(path, crates)) });
      } else if (depth < OUTPUT_DEPTH) await visit(path, depth + 1);
    }
  }
  await visit(checkout, 1);
  return outputs;
}

/** Why Git (or the directory itself) forbids removing this output, or null. */
async function outputRefusal(checkout, output) {
  if (!output.complete) return 'not_fully_readable';
  if (output.nestedGit) return 'holds_git_checkout';
  try {
    if (await git(checkout, 'ls-files', '--', output.path)) return 'holds_tracked_files';
    await git(checkout, 'check-ignore', '-q', '--', output.path);
  } catch (cause) {
    return cause.code === 1 ? 'not_ignored' : 'git_unreadable';
  }
  output.foreign = await findForeignEntry(output.path);
  return output.foreign ? 'holds_other_files' : null;
}

/** Newest change to Git state or a top-level source entry. */
async function lastSourceChange(checkout, gitDir) {
  let latest = 0;
  const paths = gitDir
    ? ['HEAD', 'index', 'FETCH_HEAD', 'ORIG_HEAD', 'logs/HEAD'].map((name) => join(gitDir, name))
    : [];
  for (const name of await readdir(checkout))
    if (!skipNames.has(name)) {
      const path = join(checkout, name);
      if (!(await tagged(path))) paths.push(path);
    }
  for (const path of paths) latest = Math.max(latest, (await exists(path))?.mtimeMs ?? 0);
  return latest;
}

/** Working directory of every process this user can see. */
export async function processDirectories() {
  const { stdout } = await run('lsof', ['-n', '-P', '-w', '-d', 'cwd', '-F', 'n'], {
    maxBuffer: 64 * 1024 * 1024,
    // macOS keeps lsof in a directory that is not always on PATH.
    env: { ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/sbin:/usr/bin` },
  }).catch((cause) => {
    // lsof exits 1 when it cannot read some processes; its listing is still valid.
    if (cause.code === 1 && cause.stdout) return cause;
    throw new Error(`Running processes could not be listed: ${firstLine(cause.message)}`, {
      cause,
    });
  });
  const directories = lines(stdout)
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1));
  if (!directories.length) throw new Error('Running processes could not be listed: empty result');
  return directories;
}

/** Chats in Mitzo's event store (opened read-only). */
export async function readChats(eventsDb) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(eventsDb, { readOnly: true });
  try {
    const columns = db.prepare('PRAGMA table_info(sessions)').all();
    const retired = columns.some((column) => column.name === 'retired_at') ? 'retired_at' : 'NULL';
    return db
      .prepare(
        `SELECT session_id AS id, cwd, state, updated_at AS updatedAt, ${retired} AS retiredAt
         FROM sessions WHERE cwd IS NOT NULL AND cwd <> ''`,
      )
      .all();
  } finally {
    db.close();
  }
}

/** `cwd` is in the checkout, or in the task workspace around it. A directory at
 * or above the container (the repository root) does not make every task live. */
const worksIn = (cwd, checkout, container) =>
  inside(checkout, cwd) ||
  (inside(cwd, checkout) && inside(container, cwd) && cwd !== resolve(container));

export async function inspectCheckout(checkout, context) {
  const { container, chats, idleHours = 12, now = Date.now() } = context;
  const idleSince = now - idleHours * HOUR;
  const output = await findBuildOutput(checkout);
  const { gitDir, ...facts } = await gitFacts(checkout);
  const owners = chats?.filter((chat) => worksIn(resolve(chat.cwd), checkout, container)) ?? null;
  for (const item of output) item.keep = facts.skip ?? (await outputRefusal(checkout, item));
  const changed = Math.max(
    await lastSourceChange(checkout, gitDir),
    ...output.map((item) => item.newest),
  );
  // Read last: measuring a large target can take a while.
  const processes = await context.processes();
  let live = null;
  if (processes.some((cwd) => worksIn(resolve(cwd), checkout, container))) live = 'process';
  else if (owners?.some((chat) => chat.state && !OFFLINE_STATES.has(chat.state)))
    live = 'chat_running';
  else if (owners?.some((chat) => chat.retiredAt == null && chat.updatedAt >= idleSince))
    live = 'chat_recently_active';
  else if (changed >= idleSince) live = 'recently_changed';
  const reason =
    facts.skip ??
    (live && `live:${live}`) ??
    (facts.dirtyFiles !== 0 ? 'dirty' : null) ??
    (facts.unpushedCommits !== 0 ? 'unpushed' : null) ??
    (owners ? null : 'chats_unknown');
  return {
    path: checkout,
    ...facts,
    live,
    owners:
      owners?.map((chat) => ({
        id: chat.id,
        state: chat.state,
        retired: chat.retiredAt != null,
      })) ?? null,
    output,
    reason,
  };
}

/** Inspect again and remove what is still eligible. One failure stops nothing else. */
export async function reclaimCheckout(
  checkout,
  context,
  remove = (path) => rm(path, { recursive: true }),
) {
  const facts = await inspectCheckout(checkout, context);
  const removed = [];
  const failed = [];
  if (!facts.reason)
    for (const item of facts.output) {
      if (item.keep) continue;
      try {
        await remove(item.path);
        removed.push(item.path);
      } catch (cause) {
        failed.push({
          path: item.path,
          code: cause.code ?? 'remove_failed',
          message: firstLine(cause.message),
        });
      }
    }
  return { ...facts, removed, failed };
}

/** `du` totals for the main consumers; read-only. */
async function usage(containers, checkouts) {
  const home = homedir();
  const groups = [
    ...containers.map((path) => [path, [path]]),
    ['node_modules in checkouts', checkouts.map((path) => join(path, 'node_modules'))],
    ['build caches in checkouts', checkouts.map((path) => join(path, '.mitzo-devtools'))],
    ['standalone Git objects', checkouts.map((path) => join(path, '.git', 'objects'))],
    ['dependency store', [join(home, '.local/share/mitzo-dependency-store')]],
    ['Mitzo data', [join(home, '.local/share/mitzo')]],
    ['Podman machine', [join(home, '.local/share/containers')]],
    ['Docker', [join(home, 'Library/Containers/com.docker.docker')]],
    ['Cargo home', [join(home, '.cargo')]],
    ['Rust toolchains', [join(home, '.rustup')]],
    ['npm cache', [join(home, '.npm')]],
    ['Library caches', [join(home, 'Library/Caches')]],
    ['Xcode', [join(home, 'Library/Developer')]],
  ];
  const jobs = groups.flatMap(([name, paths]) => paths.map((path) => ({ name, path })));
  const sizes = await mapLimit(jobs, 4, async ({ name, path }) => {
    if (!(await exists(path))) return { name, kib: null };
    return run('du', ['-skx', path], { maxBuffer: 64 * 1024 * 1024 }).then(
      ({ stdout }) => ({ name, kib: parseInt(stdout, 10) }),
      // du exits non-zero for unreadable entries but still prints its total.
      (cause) => ({
        name,
        kib: parseInt(cause.stdout, 10) || 0,
        error: `${path}: ${firstLine(cause.stderr || cause.message)}`,
      }),
    );
  });
  const report = {};
  for (const [name] of groups) {
    const found = sizes.filter((size) => size.name === name && size.kib !== null);
    const errors = found.flatMap((size) => size.error ?? []);
    report[name] = {
      gib: found.length ? gib(total(found, 'kib') * 1024) : 'none',
      ...(errors.length ? { incomplete: errors.length, example: errors[0] } : {}),
    };
  }
  report['local Time Machine snapshots'] = await run('tmutil', ['listlocalsnapshots', '/']).then(
    ({ stdout }) => ({ count: lines(stdout).filter((line) => line.startsWith('com.')).length }),
    (cause) => ({ error: firstLine(cause.message) }),
  );
  return report;
}

function parseArgs(argv) {
  const options = { apply: false, json: false, usage: false, idleHours: 12, containers: [] };
  const value = (index) => {
    if (argv[index] === undefined) throw new Error(`${argv[index - 1]} needs a value`);
    return argv[index];
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--usage') options.usage = true;
    else if (arg === '--idle-hours') options.idleHours = Number(value(++index));
    else if (arg === '--container') options.containers.push(resolve(value(++index)));
    else if (arg === '--events-db') options.eventsDb = resolve(value(++index));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isFinite(options.idleHours) || options.idleHours < 1)
    throw new Error('--idle-hours must be at least 1');
  if (options.apply && !options.eventsDb)
    throw new Error('--apply needs --events-db to tell which chats are offline');
  if (!options.containers.length)
    options.containers = defaultConsumerContainers(
      process.env,
      undefined,
      (process.env.MITZO_RECLAIM_REPOSITORIES ?? '').split(':').filter(Boolean),
    );
  return options;
}

const gib = (bytes) => Number((bytes / 1024 ** 3).toFixed(2));
const total = (items, key) => items.reduce((sum, item) => sum + item[key], 0);

function describe(row, item, apply) {
  const failure = row.failed?.find((entry) => entry.path === item.path);
  // Files somebody wrote are named even while the checkout is kept anyway.
  const keep = [...new Set([row.reason, item.keep])].filter(Boolean).join('+');
  const action = failure
    ? `FAILED ${failure.code}`
    : keep
      ? `keep ${keep}`
      : apply
        ? 'removed'
        : 'would remove';
  return [
    `${gib(item.bytes).toFixed(2).padStart(6)} GiB`,
    action.padEnd(30),
    row.live ? 'live   ' : 'offline',
    row.dirtyFiles === 0 ? 'clean' : `dirty ${row.dirtyFiles ?? '?'}`,
    row.unpushedCommits === 0 ? 'pushed' : `unpushed ${row.unpushedCommits ?? '?'}`,
    `chat ${row.owners ? row.owners.map((chat) => `${chat.id.slice(0, 8)}${chat.retired ? ' (retired)' : ''}`).join(',') || 'none' : 'unknown'}`,
    item.foreign ? `${item.path} (holds ${relative(item.path, item.foreign)})` : item.path,
  ].join('  ');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const chats = options.eventsDb ? await readChats(options.eventsDb) : null;
  const unreadable = [];
  const containerOf = new Map();
  for (const container of options.containers) {
    const found = await findCheckouts(container);
    unreadable.push(...found.unreadable);
    for (const checkout of found.checkouts)
      if (!containerOf.has(checkout)) containerOf.set(checkout, container);
  }
  const checkouts = [...containerOf.keys()];
  // The dry run reads processes once; --apply reads them again for each checkout.
  let listed;
  const processes = options.apply ? processDirectories : () => (listed ??= processDirectories());
  const inspect = options.apply ? reclaimCheckout : inspectCheckout;
  const inspected = await mapLimit(checkouts, options.apply ? 1 : 4, async (checkout) => {
    try {
      return await inspect(checkout, {
        container: containerOf.get(checkout),
        chats: options.apply ? await readChats(options.eventsDb) : chats,
        processes,
        idleHours: options.idleHours,
      });
    } catch (cause) {
      const code = cause.code ?? 'inspection_failed';
      const failure = { path: checkout, code, message: firstLine(cause.message) };
      return { path: checkout, output: [], failed: [failure] };
    }
  });
  const rows = inspected.filter((row) => row.output.length || row.failed?.length);
  const items = rows.flatMap((row) => row.output.map((item) => ({ ...item, row })));
  const eligible = items.filter(({ row, keep, path }) =>
    options.apply ? row.removed?.includes(path) : !row.reason && !keep,
  );
  const failed = rows.flatMap((row) => row.failed ?? []);
  const summary = {
    checkouts: checkouts.length,
    withBuildOutput: rows.filter((row) => row.output.length).length,
    buildOutputGiB: gib(total(items, 'bytes')),
    registryUnitsGiB: gib(total(items, 'registryBytes')),
    [options.apply ? 'removedGiB' : 'removableGiB']: gib(total(eligible, 'bytes')),
    failed: failed.length,
    unreadableDirectories: unreadable.length,
    idleHours: options.idleHours,
  };
  if (options.json) {
    if (options.usage) summary.usage = await usage(options.containers, checkouts);
    console.log(JSON.stringify({ summary, checkouts: rows, unreadable }, null, 2));
  } else {
    for (const { row, ...item } of items.sort((a, b) => b.bytes - a.bytes))
      console.log(describe(row, item, options.apply));
    console.log(JSON.stringify(summary));
    // Measured last: it can take minutes on a full disk.
    if (options.usage)
      console.log(JSON.stringify(await usage(options.containers, checkouts), null, 1));
  }
  for (const failure of failed)
    console.error(`failed: ${failure.code} ${failure.path}: ${failure.message}`);
  if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
