import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import process from 'node:process';
import console from 'node:console';
import {
  developmentToolchainKey,
  prepareDevelopment,
  DevelopmentSetupError,
} from './prepare-development.mjs';
import {
  acquireHostLock,
  defaultConsumerContainers,
  dependencyStoreRoot,
  findDependencySet,
  managedDependencyConsumers,
  ownedDirectory,
  publishDependencySet,
  publishSharedCache,
  pruneDependencyStore,
  recordDependencySetUse,
  removeAbandonedBuild,
  restoreDependencySet,
  sharedBrowsersMarker,
} from './lib/dependency-store.mjs';
import { failureCode, git, snapshotCommit } from './lib/host-commands.mjs';
import { seedRustCaches } from './lib/rust-dependency-seed.mjs';

// Only reviewed host code writes the store: an operator's `setup:dev:host` or
// the release's launchd job. Task sandboxes cannot write the fixed store root,
// and no flag or environment variable turns a session into a writer.

/** Shared browsers against the snapshot's locked Playwright, from source only. */
async function browserState(store, build) {
  const lock = JSON.parse(await readFile(join(build, 'package-lock.json'), 'utf8'));
  const version = lock.packages?.['node_modules/playwright-core']?.version;
  if (!version) return 'not_declared';
  try {
    const marker = join(store, 'shared/playwright-browsers', sharedBrowsersMarker);
    return JSON.parse(await readFile(marker, 'utf8'))?.version === version ? 'current' : 'outdated';
  } catch (cause) {
    if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return 'outdated';
    throw cause;
  }
}

// The engines the Playwright configs use (mobile WebKit, Chromium projects).
const sharedBrowsers = ['chromium', 'webkit'];

/** Host-only, under the setup lock. Installs the build's Playwright browsers
 * into a staged directory and swaps it in, so a task never sees a partial
 * install. A failed download is reported and the previous browsers remain. */
export async function installSharedBrowsers({
  store,
  build,
  run = (command, args, options) => promisify(execFile)(command, args, options),
}) {
  let version;
  try {
    ({ version } = JSON.parse(
      await readFile(join(build, 'node_modules/playwright-core/package.json'), 'utf8'),
    ));
  } catch (cause) {
    if (cause.code === 'ENOENT') return 'not_declared';
    throw cause;
  }
  const shared = await ownedDirectory(store, join(store, 'shared'));
  const current = join(shared, 'playwright-browsers');
  try {
    const marker = JSON.parse(await readFile(join(current, sharedBrowsersMarker), 'utf8'));
    if (marker?.version === version) return 'current';
  } catch (cause) {
    if (cause.code !== 'ENOENT' && !(cause instanceof SyntaxError)) throw cause;
  }
  const pending = await mkdtemp(join(shared, '.browsers-'));
  let retired;
  try {
    try {
      const home = await ownedDirectory(pending, join(pending, '.home'));
      await run(
        process.execPath,
        [join(build, 'node_modules/playwright-core/cli.js'), 'install', ...sharedBrowsers],
        {
          cwd: build,
          env: { PATH: process.env.PATH, HOME: home, PLAYWRIGHT_BROWSERS_PATH: pending },
          timeout: 30 * 60 * 1000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      await rm(home, { recursive: true });
    } catch (cause) {
      return `failed:${failureCode(cause) ?? 'install_failed'}`;
    }
    await writeFile(
      join(pending, sharedBrowsersMarker),
      JSON.stringify({ version, browsers: sharedBrowsers, installedAt: Date.now() }),
    );
    try {
      retired = join(shared, `.browsers-retired-${randomUUID()}`);
      await rename(current, retired);
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
      retired = undefined;
    }
    await rename(pending, current);
    return 'published';
  } finally {
    for (const path of [pending, retired].filter(Boolean))
      await rm(path, { recursive: true, force: true });
  }
}

export async function seedDependencyStore({
  cwd = process.cwd(),
  store = dependencyStoreRoot(),
  snapshot = snapshotCommit,
  prepare = prepareDevelopment,
  usageRoots,
  containers,
  skipCurrent = false,
  inspectConsumers,
  browsers = installSharedBrowsers,
  // The toolchain specification this setup implementation builds with.
  toolchainKey = developmentToolchainKey(),
  // Local Rust repositories whose download caches and toolchains to share.
  cargoRepositories,
  rustSearchPath,
  rust = seedRustCaches,
} = {}) {
  cwd = await realpath(cwd);
  store = await ownedDirectory(store);
  const lock = join(store, '.setup');
  let owner;
  try {
    owner = await acquireHostLock(lock, {
      onReclaim: ({ build }) => removeAbandonedBuild(store, build),
    });
  } catch (cause) {
    if (cause.code === 'writer_busy')
      cause.message =
        'Host dependency setup is already running or its owner is unidentified; inspect it before recovery.';
    throw cause;
  }
  let build;
  let primary;
  let result;
  try {
    const builds = await ownedDirectory(store, join(store, '.builds'));
    build = await mkdtemp(join(builds, 'setup-'));
    await owner.update({ build });
    await snapshot(cwd, build);
    const current = skipCurrent
      ? await findDependencySet({
          store,
          cwd: build,
          toolchain: `.mitzo-devtools/toolchains/${toolchainKey}`,
        })
      : null;
    let published;
    if (current) {
      // This reviewed source is already seeded: no rebuild, just keep it recent.
      await recordDependencySetUse({ store, key: current });
      published = { key: current, status: 'current' };
      published.browsers = await browserState(store, build);
      if (published.browsers === 'outdated') {
        // Retry a missing or outdated browser install from a clone of the entry.
        const restored = await restoreDependencySet({ store, cwd: build });
        published.browsers =
          restored.status === 'hit'
            ? await browsers({ store, build })
            : `restore_${restored.status}${restored.reason ? `:${restored.reason}` : ''}`;
      }
    } else {
      // Always install into a fresh protected build, never attest a task's mutable
      // receipt/node_modules. The existing setup owns credential/cache isolation.
      // A clean build: it neither restores a store entry nor clones shared caches.
      const options = { cwd: build, install: true, dependencyStore: false, sharedStore: false };
      const ready = await prepare(options);
      if (!ready.ready || !ready.toolchainPath)
        throw Error('Host setup did not establish readiness');
      const toolchain = resolve(ready.toolchainPath, '../..');
      published = await publishDependencySet({
        store,
        cwd: build,
        runtime: { platform: ready.platform, arch: ready.arch, abi: ready.abi },
        toolchain: relative(build, toolchain),
        verify: () => prepare({ ...options, install: false }),
      });
      published.shared = {};
      // Toolchains are keyed by the resolved Node/npm versions, so each build
      // publishes its own (newest wins) and the node-gyp headers that match
      // it stay retained; tasks select by their specification key.
      const resolvedToolchain = createHash('sha256')
        .update(JSON.stringify({ spec: basename(toolchain), node: ready.node, npm: ready.npm }))
        .digest('hex');
      for (const [kind, source, key, selector] of [
        ['toolchains', toolchain, resolvedToolchain, basename(toolchain)],
        ['node-gyp', ready.environment.nodeGyp, basename(ready.environment.nodeGyp)],
        ['npm-cache', ready.environment.cache, ready.installationIdentity],
      ]) {
        try {
          published.shared[kind] = (
            await publishSharedCache({ store, kind, key, selector, source })
          ).status;
        } catch (cause) {
          // The verified dependency entry stands; an unsupported cache shape
          // (for example hard links) is reported and that cache stays per task.
          if (!['hardlinked_artifact', 'special_artifact', 'unsafe_link'].includes(cause.code))
            throw cause;
          published.shared[kind] = `rejected:${cause.code}`;
        }
      }
      published.browsers = await browsers({ store, build });
    }
    // Rust caches are independent of the Node entry: every failure is reported
    // in `rust` and never blocks the Node seed, retention or cleanup.
    try {
      published.rust = await rust({
        store,
        build,
        repositories: cargoRepositories,
        searchPath: rustSearchPath,
      });
    } catch (cause) {
      published.rust = { status: `failed:${failureCode(cause) ?? 'rust_seed_failed'}` };
    }
    let consumers = usageRoots;
    if (!consumers) {
      const scan = await managedDependencyConsumers({ containers });
      consumers = scan.roots;
      published.consumers = { found: scan.roots.length, unreadable: scan.unreadable };
    }
    inspectConsumers?.(consumers);
    const removed = await pruneDependencyStore({ store, usageRoots: consumers });
    result = { ...published, removed };
  } catch (cause) {
    primary = cause;
  } finally {
    // Only this invocation's mkdtemp and lock are eligible; preserve all other
    // builds/workspaces and never replace the primary error with cleanup noise.
    for (const path of [build, lock].filter(Boolean)) {
      try {
        await rm(path, { recursive: true });
      } catch (cause) {
        if (primary) primary.cleanupCode = cause.code;
        else primary = cause;
      }
    }
  }
  if (primary) throw primary;
  return result;
}

/** The release's own consumer locations: REPO_PATH and MITZO_ORDINARY_TASK_ROOT
 * from its .env (no other value is read) and REPO_PATH's .mitzo.json `repos`,
 * plus that file's optional `dependencyStore.cargoRepositories` to seed. */
async function releaseConfiguration(release) {
  const read = async (path, parse) => {
    try {
      return parse(await readFile(path, 'utf8'));
    } catch (cause) {
      if (cause.code === 'ENOENT') return {};
      throw cause;
    }
  };
  const env = await read(join(release, '.env'), parseEnv);
  const config = isAbsolute(env.REPO_PATH ?? '')
    ? await read(join(env.REPO_PATH, '.mitzo.json'), JSON.parse)
    : {};
  const repos = config.repos ?? {};
  const cargoRepositories = config.dependencyStore?.cargoRepositories;
  return {
    containers: defaultConsumerContainers(
      { REPO_PATH: env.REPO_PATH, MITZO_ORDINARY_TASK_ROOT: env.MITZO_ORDINARY_TASK_ROOT },
      undefined,
      typeof repos === 'object' && repos ? Object.values(repos) : [],
    ),
    cargoRepositories: Array.isArray(cargoRepositories) ? cargoRepositories : [],
  };
}

/** The launchd job (com.mitzo.dependency-store). Seeds the deployed release's
 * own commit, which an explicit deploy already installed on this host, so the
 * job runs no code that a deploy has not. It skips a release that is already
 * seeded, then applies retention using receipts from every workspace kind. */
export async function scheduledSeed({
  release = process.cwd(),
  store = dependencyStoreRoot(),
  prepare = prepareDevelopment,
  inspectConsumers,
  browsers,
  toolchainKey,
} = {}) {
  release = await realpath(release);
  const commit = (await git(['-C', release, 'rev-parse', 'HEAD^{commit}'], release)).stdout.trim();
  const { containers, cargoRepositories } = await releaseConfiguration(release);
  const result = await seedDependencyStore({
    cwd: release,
    store,
    // Exactly the resolved commit, even if the checkout moves meanwhile.
    snapshot: (repository, build) => snapshotCommit(repository, build, commit),
    prepare,
    containers,
    cargoRepositories,
    skipCurrent: true,
    inspectConsumers,
    browsers,
    toolchainKey,
  });
  return { ...result, commit };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const scheduled = process.argv.length === 3 && process.argv[2] === '--scheduled';
  if (process.argv.length !== 2 && !scheduled) {
    console.error(
      'Usage: npm run setup:dev:host (trusted host terminal, reviewed committed source)\n' +
        '       node scripts/prepare-development-host.mjs --scheduled (release launchd job)',
    );
    process.exitCode = 2;
  } else {
    try {
      const result = await (scheduled ? scheduledSeed() : seedDependencyStore());
      console.log(JSON.stringify({ at: new Date().toISOString(), ...result }));
    } catch (cause) {
      console.error(
        JSON.stringify(
          cause instanceof DevelopmentSetupError
            ? cause.toJSON()
            : {
                ready: false,
                at: new Date().toISOString(),
                phase: 'host_dependency_store',
                reason: ['EACCES', 'EPERM'].includes(cause.code)
                  ? 'host_writer_required'
                  : cause.code === 'writer_busy'
                    ? 'writer_busy'
                    : 'host_setup_failed',
                // A stable code only; raw messages can carry paths or output.
                ...(/^[A-Za-z_]{1,64}$/.test(cause.code ?? '') ? { code: cause.code } : {}),
                message:
                  'Run the reviewed host setup outside task sandboxes; inspect the original operation before retrying.',
                ...(cause.cleanupCode ? { cleanupFailed: true } : {}),
              },
        ),
      );
      process.exitCode = 1;
    }
  }
}
