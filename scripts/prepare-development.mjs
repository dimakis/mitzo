import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import {
  readFile,
  statfs,
  mkdtemp,
  writeFile,
  rm,
  access,
  mkdir,
  realpath,
  rename,
  readdir,
  stat,
} from 'node:fs/promises';
import { basename, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import process from 'node:process';
import console from 'node:console';
import { URL } from 'node:url';
import {
  dependencyIdentity,
  dependencyStoreRoot,
  hostPlaywrightBrowsers,
  recordDependencyUse,
  restoreDependencySet,
  restoreSharedCache,
} from './lib/dependency-store.mjs';

const storeAdvice = {
  store_not_seeded:
    'The host store has no entries yet; installing privately. The scheduled host job (com.mitzo.dependency-store) seeds it from reviewed main.',
  identity_not_seeded:
    'No verified entry matches this lockfile, install hooks, Node ABI and platform; installing privately. The host job seeds reviewed main, so a branch-only dependency change stays private.',
  host_store_not_visible:
    'This sandbox cannot see the Mac host store (OpenShell and other Linux containers), so dependencies install privately inside it.',
};
/** One visible line when setup could not use the shared store; null on a hit. */
export function describeDependencyStore(result) {
  if (!result || ['hit', 'not_requested'].includes(result.status)) return null;
  const reason = result.reason ?? 'unknown';
  const advice =
    storeAdvice[reason] ?? `A store entry was not usable (${reason}); installing privately.`;
  return `Dependency store ${result.status} (${reason}): ${advice}`;
}

const execute = promisify(execFile);

// Public diagnostics exclude raw subprocess output, which can contain credentials.
export class DevelopmentSetupError extends Error {
  constructor(phase, reason, message, effectStatus = 'not_started') {
    super(message);
    this.name = 'DevelopmentSetupError';
    Object.assign(this, { phase, reason, effectStatus });
  }
  toJSON() {
    return {
      ready: false,
      phase: this.phase,
      reason: this.reason,
      effectStatus: this.effectStatus,
      message: this.message,
      ...(this.cleanupReason ? { cleanupReason: this.cleanupReason } : {}),
      ...(this.subprocess ? { subprocess: this.subprocess } : {}),
    };
  }
}
const npmError = /^npm (?:error|ERR!)(?: |$)/;
// npm reports per-entry extraction problems as `npm warn` and continues; a
// sandbox that denies .gitmodules or .idea/* must not explain a different
// failure. When npm printed error lines, only those describe the failure.
function failureOutput(cause) {
  const lines = `${cause?.stderr ?? ''}\n${cause?.stdout ?? ''}`.split(/\r?\n/);
  const errors = lines.filter((line) => npmError.test(line));
  return errors.length ? errors : lines.filter((line) => !/^npm (?:warn|WARN)\b/.test(line));
}
// Identity only: exit status, signal, a bounded code and a task-relative path.
// Never env, arguments or output, which can contain credentials.
function subprocessDetail(cause, errors, root) {
  const npmValue = (key) =>
    errors
      .map((line) => line.replace(npmError, '').trim())
      .find((line) => line.startsWith(`${key} `))
      ?.slice(key.length + 1)
      .trim();
  const code = npmValue('code') ?? (typeof cause.code === 'string' ? cause.code : undefined);
  const path = npmValue('path') ?? cause.path;
  const scoped = root && typeof path === 'string' && isAbsolute(path) ? relative(root, path) : '';
  return {
    exitCode: Number.isInteger(cause.code) ? cause.code : null,
    signal: /^SIG[A-Z0-9]{1,16}$/.test(cause.signal ?? '') ? cause.signal : null,
    code: /^[A-Za-z0-9_]{1,64}$/.test(code ?? '') ? code : null,
    failingPath:
      scoped && !scoped.startsWith('..') && !isAbsolute(scoped)
        ? (scoped
            .split(sep)
            .join('/')
            .match(/^[A-Za-z0-9._@+/-]{1,256}$/)?.[0] ?? null)
        : null,
  };
}
function failure(phase, cause, message, effectStatus = 'not_started', root) {
  if (cause instanceof DevelopmentSetupError) return cause;
  const subprocess =
    typeof cause === 'object' &&
    cause !== null &&
    ('stderr' in cause || 'signal' in cause || Number.isInteger(cause.code));
  const errors = subprocess ? failureOutput(cause) : [];
  const detail = [
    typeof cause?.code === 'string' ? cause.code : '',
    subprocess ? '' : (cause?.message ?? ''),
    ...errors,
  ].join('\n');
  const reason =
    cause?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? 'output_limit_exceeded'
      : cause?.killed && cause?.signal
        ? 'timed_out'
        : failureReason(detail, cause);
  const advice = {
    filesystem_denied:
      'A required filesystem write was denied. Check the selected task permissions.',
    insufficient_space: 'The selected task has insufficient disk space.',
    network_unavailable: 'Public npm registry or GitHub access failed.',
    lockfile_mismatch: 'The manifest and pinned lockfile do not agree.',
    native_toolchain: 'Check the Python, make and C++ native build toolchain.',
    output_limit_exceeded: 'The command produced more output than setup retains and was stopped.',
    timed_out: 'The command exceeded its setup time limit and was stopped.',
  }[reason];
  const result = new DevelopmentSetupError(
    phase,
    reason,
    `${message}${advice ? ` ${advice}` : ''}`,
    effectStatus,
  );
  Object.defineProperty(result, 'cause', { value: cause });
  if (subprocess) result.subprocess = subprocessDetail(cause, errors, root);
  if (cause?.cleanupCode) result.cleanupReason = 'cleanup_failed';
  return result;
}
function failureReason(detail, cause) {
  // cp(1) and similar tools report a sandbox refusal only as strerror text
  // ("clonefile failed: Operation not permitted"), without an errno code.
  return /\b(?:EPERM|EACCES)\b|Operation not permitted/.test(detail)
    ? 'filesystem_denied'
    : /\bENOSPC\b/.test(detail)
      ? 'insufficient_space'
      : // node-gyp downloads Node headers with undici, which reports a refused
        // transport as a cancelled request or fetch failure rather than an errno.
        /\b(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_[A-Z_]+)\b|Request was cancelled|fetch failed/.test(
            detail,
          )
        ? 'network_unavailable'
        : /package(?:-lock)?\.json.*(?:in sync|synchron)|npm ci.*(?:in sync|lock)/i.test(detail)
          ? 'lockfile_mismatch'
          : /gyp (?:ERR|error)|(?:python|make|c\+\+).*(?:not found|missing)/i.test(detail)
            ? 'native_toolchain'
            : cause?.code === 'ENOENT'
              ? 'missing_tool_or_file'
              : 'command_failed';
}
// The caller selects an admitted task root. Refuse pre-existing setup symlinks
// outside it before creating descendants, rather than borrowing host caches.
async function directory(root, ...parts) {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    await mkdir(current).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const actual = await realpath(current);
    const path = relative(root, actual);
    if (
      path === '..' ||
      path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
      isAbsolute(path)
    )
      throw new DevelopmentSetupError(
        'environment',
        'workspace_escape',
        'Development setup directories must remain inside the selected task.',
      );
  }
  return current;
}
const digest = (value) => createHash('sha256').update(value).digest('hex');
/** The task toolchain's specification key; its directory name under
 * .mitzo-devtools/toolchains. A new Node major (new ABI) changes it. */
export function developmentToolchainKey(platform = process.platform, arch = process.arch) {
  return digest(JSON.stringify({ schema: 1, platform, arch, node: 'node@24', npm: 'npm@11.18.0' }));
}
async function readReceipt(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}
async function saveReceipt(path, value, temporary) {
  const pending = join(temporary, 'receipt.json');
  await writeFile(pending, JSON.stringify(value), { flag: 'wx' });
  await rename(pending, path);
}
async function toolchainArtifacts(root, bin) {
  const hash = createHash('sha256');
  try {
    for (const path of [join(bin, 'node'), join(bin, 'npm'), join(root, 'package-lock.json')]) {
      const actual = await realpath(path);
      const scope = relative(root, actual);
      if (scope === '..' || scope.startsWith(`..${sep}`) || isAbsolute(scope)) return null;
      const info = await stat(actual);
      if (!info.isFile() || info.size > 256 * 1024 * 1024) return null;
      const content = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(actual)) {
        if ((size += chunk.length) > 256 * 1024 * 1024) return null;
        content.update(chunk);
      }
      hash.update(JSON.stringify([scope, info.mode & 0o7777, size, content.digest('hex')]));
    }
    // npm's entrypoint loads its implementation and bundled dependencies later.
    // A valid CLI shim cannot establish that those artifacts are still intact.
    let entries = 0,
      bytes = 0;
    const tree = async (path, label, ancestors = new Set()) => {
      if (++entries > 50000) return false;
      const actual = await realpath(path);
      const scope = relative(root, actual);
      if (scope === '..' || scope.startsWith(`..${sep}`) || isAbsolute(scope)) return false;
      const info = await stat(actual);
      if (!info.isDirectory() && !info.isFile()) return false;
      hash.update(
        JSON.stringify([
          label,
          scope,
          info.isDirectory() ? 'directory' : 'file',
          info.mode & 0o7777,
        ]),
      );
      if (info.isDirectory()) {
        if (ancestors.has(actual)) return false;
        const nested = new Set([...ancestors, actual]);
        for (const name of (await readdir(actual)).sort())
          if (!(await tree(join(actual, name), `${label}/${name}`, nested))) return false;
        return true;
      }
      if (bytes + info.size > 256 * 1024 * 1024) return false;
      const content = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(actual)) {
        if ((bytes += chunk.length) > 256 * 1024 * 1024) return false;
        size += chunk.length;
        content.update(chunk);
      }
      hash.update(JSON.stringify([size, content.digest('hex')]));
      return true;
    };
    if (!(await tree(join(root, 'node_modules', 'npm'), 'npm-runtime'))) return null;
    return hash.digest('hex');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}
async function dependencyArtifacts(cwd) {
  try {
    return digest(await readFile(join(cwd, 'node_modules', '.package-lock.json')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
// This project's engines declare minimum stable versions. Fail closed if a
// future manifest changes that contract rather than guessing at a semver range.
function meetsMinimum(version, requirement) {
  const actual = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const minimum = /^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(requirement);
  if (!actual || !minimum) return false;
  for (let i = 1; i <= 3; i++) {
    const difference = Number(actual[i]) - Number(minimum[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
/** Run inside the selected task. Only the verified host store may seed a private clone. */
export async function prepareDevelopment({
  cwd = process.cwd(),
  install = false,
  dependencyStore = dependencyStoreRoot(),
  sharedStore = dependencyStore,
  run = async (command, args, options) => {
    const result = await execute(command, args, { ...options, encoding: 'utf8' });
    return { stdout: String(result.stdout), stderr: String(result.stderr) };
  },
  freeBytes = async () => {
    const s = await statfs(cwd);
    return s.bavail * s.bsize;
  },
} = {}) {
  let phase = 'capacity';
  let effectStatus = 'not_started';
  let temporary;
  let pendingError;
  let storeResult = { status: 'not_requested' };
  const sharedCaches = {};
  try {
    const available = await freeBytes();
    if (available < 2 * 1024 ** 3)
      throw new DevelopmentSetupError(
        phase,
        'insufficient_space',
        'Development setup needs at least 2 GiB free for dependencies and builds. Free space in this sandbox and retry.',
      );
    phase = 'manifest';
    cwd = await realpath(cwd);
    const [manifest, lockfile] = await Promise.all(
      ['package.json', 'package-lock.json'].map((name) => readFile(join(cwd, name), 'utf8')),
    );
    const { engines } = JSON.parse(manifest);
    if (install && dependencyStore !== false) {
      phase = 'dependency_store';
      effectStatus = 'may_have_changed';
      storeResult = await restoreDependencySet({ store: dependencyStore, cwd });
    }
    phase = 'environment';
    const tools = await directory(cwd, '.mitzo-devtools');
    const environment = {
      home: await directory(tools, 'home'),
      tmp: await directory(tools, 'tmp'),
      cache: await directory(tools, 'cache'),
      config: await directory(tools, 'config'),
      data: await directory(tools, 'data'),
      nodeGyp: await directory(tools, 'node-gyp'),
      prefix: await directory(tools, 'prefix'),
    };
    temporary = await mkdtemp(join(environment.tmp, 'install-'));
    await writeFile(join(temporary, 'user.npmrc'), '');
    await writeFile(join(temporary, 'global.npmrc'), '');
    // Only executable/platform settings and the sandbox's loopback network
    // transport are inherited. Without its proxy npm attempts denied direct DNS.
    // HOME, temp, npm, node-gyp and XDG writes all belong to the selected task.
    const env = Object.fromEntries(
      ['PATH', 'SystemRoot'].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])),
    );
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      const value = process.env[key];
      if (!value) continue;
      let proxy;
      try {
        proxy = new URL(value);
      } catch {
        continue;
      } // An optional non-URL proxy is not an admitted transport.
      if (
        ['http:', 'https:'].includes(proxy.protocol) &&
        ['localhost', '127.0.0.1', '[::1]'].includes(proxy.hostname) &&
        proxy.port &&
        proxy.pathname === '/' &&
        !proxy.search &&
        !proxy.hash
      )
        env[key] = value;
    }
    Object.assign(env, {
      HOME: environment.home,
      USERPROFILE: environment.home,
      TMPDIR: environment.tmp,
      TMP: environment.tmp,
      TEMP: environment.tmp,
      XDG_CACHE_HOME: environment.cache,
      XDG_CONFIG_HOME: environment.config,
      XDG_DATA_HOME: environment.data,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'url.https://github.com/.insteadOf',
      GIT_CONFIG_VALUE_0: 'ssh://git@github.com/',
      GIT_CONFIG_KEY_1: 'url.https://github.com/.insteadOf',
      GIT_CONFIG_VALUE_1: 'git@github.com:',
      GIT_CONFIG_KEY_2: 'credential.helper',
      GIT_CONFIG_VALUE_2: '',
      npm_config_userconfig: join(temporary, 'user.npmrc'),
      npm_config_globalconfig: join(temporary, 'global.npmrc'),
      npm_config_cache: environment.cache,
      npm_config_prefix: environment.prefix,
      npm_config_devdir: environment.nodeGyp,
      npm_package_config_node_gyp_devdir: environment.nodeGyp,
      npm_config_jobs: '1',
      npm_package_config_node_gyp_jobs: '1',
    });
    const options = { cwd, env, timeout: 15 * 60 * 1000, maxBuffer: 2 * 1024 * 1024 };
    phase = 'prerequisites';
    const prerequisites = {};
    for (const tool of ['npm', 'git', 'python3', 'make', 'c++']) {
      try {
        prerequisites[tool] = (await run(tool, ['--version'], options)).stdout.trim();
      } catch (cause) {
        throw failure(
          phase,
          cause,
          `Development setup is missing ${tool}. Use a sandbox image with the Node/native build toolchain.`,
          undefined,
          cwd,
        );
      }
    }
    const toolchainKey = developmentToolchainKey();
    const toolchain = await directory(tools, 'toolchains', toolchainKey);
    env.npm_config_cache = await directory(tools, 'cache', 'toolchains', toolchainKey);
    // node-gyp imports Python from npm's verified implementation tree. Keep
    // generated bytecode out of that tree so a native build cannot invalidate
    // the toolchain receipt that admitted it. Python also reads this same cache.
    env.PYTHONPYCACHEPREFIX = await directory(temporary, 'python-cache');
    const bin = join(toolchain, 'node_modules', '.bin');
    const toolchainReceiptPath = join(toolchain, 'receipt.json');
    let previousToolchain, previousArtifacts, verifiedToolchain;
    const inspectToolchain = async () => {
      previousToolchain = await readReceipt(toolchainReceiptPath);
      previousArtifacts = await toolchainArtifacts(toolchain, bin);
      verifiedToolchain =
        previousArtifacts !== null &&
        previousToolchain?.toolchainKey === toolchainKey &&
        previousToolchain?.artifacts === previousArtifacts;
    };
    await inspectToolchain();
    if (install && !verifiedToolchain && sharedStore) {
      // The host's verified toolchain, cloned, instead of a per-task download.
      // The same receipt check below must still accept the clone.
      phase = 'shared_cache';
      effectStatus = 'may_have_changed';
      const restored = await restoreSharedCache({
        store: sharedStore,
        kind: 'toolchains',
        // Newest verified copy of this specification (resolved Node/npm vary).
        selector: toolchainKey,
        target: toolchain,
        replace: true,
      });
      sharedCaches.toolchains = restored.status;
      if (restored.status === 'hit') await inspectToolchain();
    }
    let npm = 'npm',
      node = process.execPath;
    const local = await access(join(bin, 'node')).then(
      () => true,
      () => false,
    );
    if (install && !verifiedToolchain) {
      phase = 'toolchain';
      effectStatus = 'may_have_changed';
      try {
        // Repair only this platform/specification scope. Downloads live elsewhere.
        await rm(join(toolchain, 'node_modules'), { recursive: true, force: true });
        await run(
          'npm',
          [
            'install',
            '--prefix',
            toolchain,
            '--engine-strict=false',
            '--no-audit',
            '--no-fund',
            'node@24',
            'npm@11.18.0',
          ],
          { ...options, cwd: temporary },
        );
      } catch (cause) {
        throw failure(
          phase,
          cause,
          'Development toolchain installation failed.',
          effectStatus,
          cwd,
        );
      }
    } else if (!install && local && !verifiedToolchain) {
      throw new DevelopmentSetupError(
        'toolchain',
        'unverified_toolchain',
        'The workspace toolchain changed. Run npm run setup:dev -- --install to verify and repair it.',
      );
    }
    if (install || local) {
      env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
      npm = join(bin, 'npm');
      node = join(bin, 'node');
    }
    phase = 'versions';
    const nodeVersion = (await run(node, ['--version'], options)).stdout.trim();
    const npmVersion = (await run(npm, ['--version'], options)).stdout.trim();
    if (!meetsMinimum(nodeVersion, engines?.node) || !meetsMinimum(npmVersion, engines?.npm))
      throw new DevelopmentSetupError(
        phase,
        'incompatible_toolchain',
        `Development needs Node.js ${engines?.node} and npm ${engines?.npm}. Run npm run setup:dev -- --install to prepare them inside this workspace.`,
        effectStatus,
      );
    const runtime = JSON.parse(
      (
        await run(
          node,
          [
            '-p',
            'JSON.stringify({platform:process.platform,arch:process.arch,abi:process.versions.modules})',
          ],
          options,
        )
      ).stdout,
    );
    if (
      runtime.platform !== process.platform ||
      runtime.arch !== process.arch ||
      !/^\d+$/.test(runtime.abi)
    )
      throw new DevelopmentSetupError(
        'versions',
        'incompatible_toolchain',
        'The selected Node runtime platform, architecture or ABI is incompatible.',
        effectStatus,
      );
    if (install) {
      phase = 'receipt';
      const artifacts = verifiedToolchain
        ? previousArtifacts
        : await toolchainArtifacts(toolchain, bin);
      if (artifacts === null)
        throw new DevelopmentSetupError(
          phase,
          'missing_artifacts',
          'Toolchain installation completed without its required workspace artifacts.',
          effectStatus,
        );
      // Toolchain completion survives a later project-install failure. Project
      // readiness is recorded separately only after its actual native probes.
      await saveReceipt(
        toolchainReceiptPath,
        { toolchainKey, artifacts, node: nodeVersion, npm: npmVersion, abi: runtime.abi },
        temporary,
      );
    }
    const dependencyKey = await dependencyIdentity(cwd, runtime);
    const installationIdentity = digest(
      JSON.stringify({
        schema: 1,
        cwd,
        platform: runtime.platform,
        arch: runtime.arch,
        abi: runtime.abi,
        node: nodeVersion,
        npm: npmVersion,
        toolchainKey,
        prerequisites,
        manifest,
        lockfile,
        dependencyKey,
      }),
    );
    environment.cache = await directory(tools, 'cache', 'dependencies', installationIdentity);
    environment.nodeGyp = await directory(
      tools,
      'node-gyp',
      digest(JSON.stringify({ toolchainKey, node: nodeVersion, abi: runtime.abi })),
    );
    env.npm_config_cache = environment.cache;
    env.npm_config_devdir = env.npm_package_config_node_gyp_devdir = environment.nodeGyp;
    const receiptPath = join(tools, 'readiness.json');
    const previous = await readReceipt(receiptPath);
    const artifacts = await dependencyArtifacts(cwd);
    const verify = async () => {
      await run(npm, ['ls', '--depth=0', '--include=dev'], options);
      await run(
        node,
        [
          '-e',
          "const Database = require('better-sqlite3'); new Database(':memory:').close(); require('node-pty'); require.resolve('vitest'); require.resolve('typescript'); require.resolve('vite'); if (require('node:fs').existsSync('packages/sqlite-file-owner/package.json')) require('./packages/sqlite-file-owner/build/Release/mitzo_sqlite_file_owner.node');",
        ],
        options,
      );
    };
    const unchanged =
      previous?.installationIdentity === installationIdentity &&
      artifacts !== null &&
      previous?.artifacts === artifacts;
    if (!install && !unchanged)
      throw new DevelopmentSetupError(
        'verification',
        'setup_required',
        'Development setup has no unchanged verified installation. Run npm run setup:dev -- --install in this task.',
      );
    let reused = false;
    if (install && (unchanged || storeResult.status === 'hit')) {
      phase = 'verification';
      try {
        await verify();
        reused = true;
      } catch (cause) {
        // A failed actual probe invalidates readiness; only explicit --install
        // authorizes repair. Filesystem/network failures keep their precise cause.
        const classified = failure(
          phase,
          cause,
          'Development dependency verification failed.',
          undefined,
          cwd,
        );
        if (
          ['filesystem_denied', 'network_unavailable', 'insufficient_space'].includes(
            classified.reason,
          )
        )
          throw classified;
        if (storeResult.status === 'hit')
          storeResult = { ...storeResult, status: 'rejected', reason: 'native_probe_failed' };
      }
    }
    if (reused && storeResult.status === 'hit') {
      // A cache hit skips npm ci and so the root prepare lifecycle, which installs
      // this checkout's Git hooks (Husky). Run only that checkout-local step.
      phase = 'lifecycle';
      try {
        await run(npm, ['run', 'prepare', '--if-present'], options);
      } catch (cause) {
        throw failure(phase, cause, 'Checkout lifecycle setup failed.', effectStatus, cwd);
      }
    }
    if (install && !reused && sharedStore) {
      // Native headers and package tarballs from the host's last trusted build,
      // as private clones: npm still verifies every tarball's lockfile integrity.
      phase = 'shared_cache';
      effectStatus = 'may_have_changed';
      for (const [kind, target, key] of [
        ['node-gyp', environment.nodeGyp, basename(environment.nodeGyp)],
        ['npm-cache', environment.cache, undefined],
      ])
        sharedCaches[kind] = (
          await restoreSharedCache({ store: sharedStore, kind, key, target })
        ).status;
    }
    if (install && !reused) {
      phase = 'dependencies';
      effectStatus = 'may_have_changed';
      try {
        await rm(receiptPath, { force: true });
        await run(npm, ['ci', '--include=dev', '--no-audit', '--no-fund'], options);
      } catch (cause) {
        throw failure(phase, cause, 'Dependency installation failed.', effectStatus, cwd);
      }
    }
    if (!reused) {
      phase = 'verification';
      try {
        await verify();
      } catch (cause) {
        throw failure(
          phase,
          cause,
          'Development dependencies are missing, stale, or built for another platform. Run npm run setup:dev -- --install in this sandbox.',
          effectStatus,
          cwd,
        );
      }
    }
    if (install) {
      phase = 'receipt';
      const installedDependencies = await dependencyArtifacts(cwd);
      if (installedDependencies === null)
        throw new DevelopmentSetupError(
          phase,
          'missing_artifacts',
          'Installation completed without the required workspace artifacts.',
          effectStatus,
        );
      await saveReceipt(
        receiptPath,
        { installationIdentity, artifacts: installedDependencies },
        temporary,
      );
      // Host retention keeps entries that live tasks still use.
      await recordDependencyUse({ cwd, key: dependencyKey, current: reused });
    }
    return {
      ready: true,
      platform: runtime.platform,
      arch: runtime.arch,
      abi: runtime.abi,
      node: nodeVersion,
      npm: npmVersion,
      toolchainPath: install || local ? bin : null,
      availableBytes: available,
      environment,
      installationIdentity,
      reused,
      dependencyStore: storeResult,
      sharedCaches,
      // npm run test:browser / test:ui select a shared copy automatically.
      browsers: sharedStore
        ? await hostPlaywrightBrowsers({ store: sharedStore, cwd })
        : { status: 'not_requested' },
    };
  } catch (cause) {
    pendingError = failure(phase, cause, 'Development setup failed.', effectStatus, cwd);
    throw pendingError;
  } finally {
    if (temporary) {
      await rm(temporary, { recursive: true, force: true }).catch((cause) => {
        const cleanup = failure(
          'cleanup',
          cause,
          'Development setup could not remove its temporary configuration.',
          effectStatus,
        );
        if (pendingError) pendingError.cleanupReason = cleanup.reason;
        else throw cleanup;
      });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.slice(2).some((arg) => arg !== '--install')) {
    console.error('Usage: npm run setup:dev [-- --install]');
    process.exitCode = 2;
  } else {
    try {
      const result = await prepareDevelopment({ install: process.argv.includes('--install') });
      const notice = describeDependencyStore(result.dependencyStore);
      if (notice) console.error(notice);
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(
        JSON.stringify(
          error instanceof DevelopmentSetupError
            ? error.toJSON()
            : { ready: false, phase: 'unknown', reason: 'command_failed' },
        ),
      );
      process.exitCode = 1;
    }
  }
}
