import { repositoryObservationProgram } from './native-repository-observation.js';
import { GWS_SHELL_ENV_NAMES } from './gws-shell.js';
import { freezeDenyOnlyReadPatterns } from './repository-read-denials.js';
import { createLogger } from './logger.js';
import { joinRetainedFinalizers } from './retained-finalization.js';
import { nativePreparationPublicationWriteRoots } from './native-preparation-publication.js';
import {
  privateRepositoryCheckoutCommand,
  privateRepositoryCheckoutConfig,
  privateRepositoryCheckoutAttributes,
} from './private-repository-checkout.js';
import { spawn } from 'node:child_process';
import { retainCallbackOutcome } from './turn-callbacks.js';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AuthoritySnapshot,
  identity,
  MAX_NATIVE_POLICY_ROOTS,
  validatePath,
} from './sandbox-authority.js';
import type { SandboxWorkerPayload } from './sandboxed-command-worker.js';
import { agentProcessCommand } from './agent-process-tier.js';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  freezeNativeReadExclusions,
  privateNativeFileHelperCommand,
  nativeFileHelperProgram,
  privateNativeFileProgramCommand,
  privateRepositoryObservationCommand,
  projectPrivateNativeFileHelperRequest,
  type NativeReadAnchor,
} from './native-file-operation.js';
const log = createLogger('sandboxed-command');

export interface SandboxedCommandOptions {
  command: string;
  cwd: string;
  writableRoots: string[];
  /** Controller-derived exact metadata paths; unlike workspace roots these may
   * be individual files and never imply discovery of another repository. */
  additionalWritePaths?: readonly string[];
  deniedRoots: string[];
  /** Additional original SDK private-family DENIALS only; no read re-allows. */
  deniedReadPatterns?: readonly string[];
  /** Optional deny-by-default read scope for development runners. Host-owned paths only. */
  readableRoots?: string[];
  env: Record<string, string>;
  /** General proxy egress, only after the caller's network-aware command approval. */
  networkAccess?: 'approved-command' | 'loopback';
  /** Exact host-owned Unix sockets the command may connect to (the gws broker). */
  unixSockets?: string[];
  signal: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Private structured-helper transport; does not change policy or output limits. */
  privateOutput?: 'separate';
  beforeSpawn?: () => void;
  beforeSpawnAsync?: () => Promise<void>;
}

/** Private actor facts only, not a permission grant. Actual callers derive the
 * exact roots from consumed scope plus phase-owned/original pinned identities. */
export interface PrivateNativeFileHelperOptions {
  readonly requestJson: string;
  readonly cwd: string;
  readonly writableRoots: readonly Readonly<{ path: string; parentAnchor: NativeReadAnchor }>[];
  readonly deniedRoots: readonly string[];
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** Restrictive absolute expiry from the genuine consumed operation. */
  readonly deadline?: number;
  readonly maxOutputBytes: number;
  assertCurrentSync(): void;
  revalidate(): Promise<void>;
}
interface PrivateHelperScope {
  readonly repositoryReadJson?: string;
  readonly requestJson?: string;
  readonly checkoutJson?: string;
  readonly ownedAuthority?: ReturnType<AuthoritySnapshot['serialize']>;
  readonly deadline: number;
  readonly cwdIdentity: Readonly<{ dev: string; ino: string }>;
}
const privateLiteral = (path: unknown): path is string =>
  typeof path === 'string' &&
  isAbsolute(path) &&
  path !== '/' &&
  resolve(path) === path &&
  !path.includes('\0') &&
  !/[*?[\]{}]/.test(path) &&
  Buffer.byteLength(path) <= 4096 &&
  path.split('/').length <= 129;
function privateData(value: unknown, key: string): unknown {
  if (
    !value ||
    typeof value !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw Error('Private helper scope unavailable');
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !('value' in descriptor)) throw Error('Private helper scope unavailable');
  return descriptor.value;
}
function privateArray(value: unknown, max: number): unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > max
  )
    throw Error('Private helper scope unavailable');
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor)) throw Error('Private helper scope unavailable');
    items.push(descriptor.value);
  }
  return items;
}

function privateDeadline(original: object, timeout: number) {
  const descriptor = Object.getOwnPropertyDescriptor(original, 'deadline');
  if (!descriptor) {
    if ('deadline' in original) throw Error('Private helper deadline unavailable');
    return Date.now() + timeout;
  }
  if (!('value' in descriptor) || !Number.isSafeInteger(descriptor.value) || descriptor.value <= 0)
    throw Error('Private helper deadline unavailable');
  return Math.min(Date.now() + timeout, descriptor.value);
}
function assertPrivateOwnerCurrent(receiver: object, assertion: unknown, message: string) {
  if (typeof assertion !== 'function') throw Error(message);
  const returned: unknown = Reflect.apply(assertion, receiver, []);
  if (returned !== undefined) {
    const error = Error(message);
    void Promise.resolve(returned).catch((cause) => {
      error.cause = cause;
      log.warn('Private helper synchronous owner rejected', {
        code: 'private_helper_async_owner_rejected',
        stage: 'synchronous_owner',
      });
    });
    throw error;
  }
}

/** SAME runner, fixed private file program only. This is deliberately not a
 * public Bash option to skip Git/authority checks. No source/Git path is passed
 * to host AuthoritySnapshot or gitMetadataRoots. SRT itself normalizes literal
 * roots: the caller must already hold original/phase custody of those roots and
 * each nearest existing parent, under the current original owner. */
export async function executePrivateNativeFileHelper(options: PrivateNativeFileHelperOptions) {
  const original = options;
  const sync = privateData(options, 'assertCurrentSync');
  const async = privateData(options, 'revalidate');
  const signal = privateData(options, 'signal') as AbortSignal;
  const timeoutMs = privateData(options, 'timeoutMs');
  if (
    typeof sync !== 'function' ||
    typeof async !== 'function' ||
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 30000
  )
    throw Error('Private helper owner unavailable');
  const deadline = privateDeadline(original, timeoutMs);
  const current = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline)
      throw Object.assign(Error('Private helper deadline exceeded'), {
        code: 'private_helper_deadline_exceeded',
      });
    assertPrivateOwnerCurrent(original, sync, 'Private helper owner unavailable');
  };
  const revalidate = async () => {
    current();
    const pending: unknown = Reflect.apply(async, original, []);
    if (!(pending instanceof Promise)) throw Error('Private helper owner unavailable');
    if ((await pending) !== undefined) throw Error('Private helper owner unavailable');
    current();
  };
  // Capture immutable plain data before awaiting either owner. No source path
  // lookup/normalization happens in this validation phase.
  const suppliedRequestJson = privateData(options, 'requestJson');
  if (typeof suppliedRequestJson !== 'string') throw Error('Private helper input unavailable');
  const requestJson = projectPrivateNativeFileHelperRequest(suppliedRequestJson);
  const command = privateNativeFileHelperCommand(requestJson);
  const request = JSON.parse(requestJson);
  const unavailable = (
    stage: 'execution' | 'post_result',
    cause: unknown,
    postResultFailure?: { cause: unknown },
  ) => {
    // Keep arbitrary worker/owner details in the internal cause chain only.
    // The existing logger supplies operation trace correlation.
    log.warn('Private native file helper failed', {
      code: 'private_native_file_helper_unavailable',
      stage,
      operation: request.operation,
      deadlineExceeded: Date.now() >= deadline,
    });
    const error = Object.assign(Error('Private native file helper unavailable', { cause }), {
      code: 'private_native_file_helper_unavailable',
      stage,
    });
    if (postResultFailure)
      Object.defineProperty(error, 'postResultCause', { value: postResultFailure.cause });
    return error;
  };
  const cwd = privateData(options, 'cwd');
  const phase = request.operation === 'PublishPreparedRepository';
  const phaseRoots = phase
    ? nativePreparationPublicationWriteRoots(request.preparationPlan)
    : undefined;
  const inputRoots = privateArray(
    privateData(options, 'writableRoots'),
    phase ? 17 : request.operation === 'CreateFileBatch' ? 7 : 2,
  );
  const maxOutputBytes = privateData(options, 'maxOutputBytes');
  const deniedRoots = freezeNativeReadExclusions(
    privateArray(privateData(options, 'deniedRoots'), MAX_NATIVE_POLICY_ROOTS) as string[],
  );
  if (
    !privateLiteral(cwd) ||
    !Array.isArray(inputRoots) ||
    inputRoots.length !==
      (phaseRoots?.length ??
        (request.operation === 'CreateFileBatch' ? request.items.length + 1 : 2)) ||
    typeof maxOutputBytes !== 'number' ||
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes < 1 ||
    maxOutputBytes > 32768
  )
    throw Error('Private helper scope unavailable');
  const roots = Object.freeze(
    inputRoots.map((value) => {
      const path = privateData(value, 'path');
      const parent = privateData(value, 'parentAnchor');
      const parentPath = privateData(parent, 'rootPath');
      const id = privateData(parent, 'identity');
      const dev = privateData(id, 'dev'),
        ino = privateData(id, 'ino');
      if (
        !privateLiteral(path) ||
        !privateLiteral(parentPath) ||
        (phase
          ? !(path === parentPath || path.startsWith(parentPath + '/'))
          : path !== parentPath && dirname(path) !== parentPath) ||
        typeof dev !== 'string' ||
        !/^\d{1,32}$/.test(dev) ||
        typeof ino !== 'string' ||
        !/^\d{1,32}$/.test(ino)
      )
        throw Error('Private helper parent custody unavailable');
      return Object.freeze({
        path,
        parentAnchor: Object.freeze({
          rootPath: parentPath,
          identity: Object.freeze({ dev, ino }),
        }),
      });
    }),
  );
  const targets = request.operation === 'CreateFileBatch' ? request.items : [request];
  if (
    new Set(roots.map((root) => root.path)).size !== roots.length ||
    !roots.some((root) => root.path === cwd && root.parentAnchor.rootPath === cwd) ||
    (!phase &&
      !targets.every(
        (target: { file_path: string; parentIdentity: NativeReadAnchor['identity'] }) =>
          roots.some(
            (root) =>
              root.path === target.file_path &&
              root.parentAnchor.rootPath === dirname(target.file_path) &&
              root.parentAnchor.identity.dev === target.parentIdentity.dev &&
              root.parentAnchor.identity.ino === target.parentIdentity.ino,
          ),
      )) ||
    (phase && JSON.stringify(roots) !== JSON.stringify(phaseRoots)) ||
    JSON.stringify(deniedRoots) !==
      JSON.stringify(
        freezeNativeReadExclusions(
          phase ? request.preparationPlan.deniedRoots : request.deniedRoots,
        ),
      ) ||
    roots.some((root) =>
      deniedRoots.some(
        (denied) =>
          root.path === denied || root.path.startsWith(denied === '/' ? '/' : denied + '/'),
      ),
    ) ||
    (phase &&
      (request.preparationPlan.tree.payload.rootAnchor.rootPath !== cwd ||
        request.preparationPlan.metadata.some(
          (payload: { rootAnchor: NativeReadAnchor }) => payload.rootAnchor.rootPath !== cwd,
        ))) ||
    (['CreateFile', 'CreateFileBatch', 'PublishTree'].includes(request.operation) &&
      !targets.every(
        (target: { payload: { rootAnchor: NativeReadAnchor } }) =>
          target.payload.rootAnchor.rootPath === cwd &&
          roots.some(
            (root) =>
              root.path === cwd &&
              root.parentAnchor.identity.dev === target.payload.rootAnchor.identity.dev &&
              root.parentAnchor.identity.ino === target.payload.rootAnchor.identity.ino,
          ),
      ))
  )
    throw Error('Private helper scope unavailable');
  // Only owned scratch/runtime custody is accessed by private host setup.
  // Source/destination roots remain immutable data until worker sandbox setup,
  // after the full beforeSpawnAsync proof. Do not repeat that proof here.
  current();
  let executionFailure: { cause: unknown } | undefined;
  let result: Awaited<ReturnType<typeof runSandboxedCommand>> | undefined;
  try {
    result = await runSandboxedCommand(
      {
        command,
        cwd,
        writableRoots: roots.map((root) => root.path),
        deniedRoots: [...deniedRoots],
        env: { PATH: '/usr/bin:/bin' },
        signal,
        privateOutput: 'separate',
        timeoutMs: Math.max(1, deadline - Date.now()),
        maxOutputBytes,
        beforeSpawnAsync: revalidate,
        beforeSpawn: current,
      },
      {
        requestJson,
        deadline,
        cwdIdentity: roots.find((root) => root.path === cwd)!.parentAnchor.identity,
      },
    );
  } catch (cause) {
    // Joining/cleanup can fail after a real effect. Never retry or erase it.
    executionFailure = { cause };
  }
  try {
    // Refuse revoked original authority before starting more owner I/O. A
    // joined worker still receives its proof after its own timer expires.
    signal.throwIfAborted();
    assertPrivateOwnerCurrent(original, sync, 'Private helper owner unavailable');
    const pending: unknown = Reflect.apply(async, original, []);
    if (!(pending instanceof Promise) || (await pending) !== undefined)
      throw Error('Private helper owner unavailable');
    current(); // ALSO after rejected joined-worker/cleanup awaits and absolute expiry.
  } catch (cause) {
    throw unavailable(
      'post_result',
      executionFailure ? executionFailure.cause : cause,
      executionFailure ? { cause } : undefined,
    );
  }
  if (executionFailure || !result)
    throw unavailable(
      'execution',
      executionFailure ? executionFailure.cause : Error('Private helper result unavailable'),
    );
  return result;
}

export interface PrivateRepositoryStagingCheckoutOptions {
  readonly scratchAnchor: NativeReadAnchor;
  readonly gitIdentity: NativeReadAnchor['identity'];
  readonly stagingIdentity: NativeReadAnchor['identity'];
  readonly privateAuthority: ReturnType<AuthoritySnapshot['serialize']>;
  readonly baseOid: string;
  readonly objectFormat: 'sha1' | 'sha256';
  readonly deniedRoots: readonly string[];
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** Restrictive absolute expiry from the genuine consumed operation. */
  readonly deadline?: number;
  assertCurrentSync(): void;
  revalidate(): Promise<void>;
}
/** Fixed checkout into independently-owned PRIVATE staging only. No real source,
 * task or admin path enters Git argv/cwd/config, AuthoritySnapshot or write roots.
 * The worker rechecks these exact owned config/directory facts AFTER SRT wrapping. */
export async function executePrivateRepositoryStagingCheckout(
  options: PrivateRepositoryStagingCheckoutOptions,
): Promise<void> {
  const sync = privateData(options, 'assertCurrentSync'),
    async = privateData(options, 'revalidate');
  const signal = privateData(options, 'signal') as AbortSignal,
    timeout = privateData(options, 'timeoutMs');
  const anchor = privateData(options, 'scratchAnchor');
  const scratch = privateData(anchor, 'rootPath');
  const expected = privateData(anchor, 'identity');
  const dev = privateData(expected, 'dev'),
    ino = privateData(expected, 'ino');
  const gitIdentity = privateData(options, 'gitIdentity'),
    stagingIdentity = privateData(options, 'stagingIdentity');
  const expectedIds = [expected, gitIdentity, stagingIdentity].map((item) => {
    const dev = privateData(item, 'dev'),
      ino = privateData(item, 'ino');
    if (
      typeof dev !== 'string' ||
      typeof ino !== 'string' ||
      !/^\d{1,32}$/.test(dev) ||
      !/^\d{1,32}$/.test(ino)
    )
      throw Error('Private checkout unavailable');
    return Object.freeze({ dev, ino });
  });
  const privateInputs = privateArray(privateData(options, 'privateAuthority'), 5000);
  const baseOid = privateData(options, 'baseOid'),
    objectFormat = privateData(options, 'objectFormat');
  const deniedRoots = freezeNativeReadExclusions(
    privateArray(privateData(options, 'deniedRoots'), MAX_NATIVE_POLICY_ROOTS) as string[],
  );
  if (
    typeof sync !== 'function' ||
    typeof async !== 'function' ||
    typeof timeout !== 'number' ||
    !Number.isSafeInteger(timeout) ||
    timeout <= 0 ||
    timeout > 30000 ||
    !privateLiteral(scratch) ||
    typeof dev !== 'string' ||
    typeof ino !== 'string'
  )
    throw Error('Private checkout unavailable');
  const deadline = privateDeadline(options, timeout);
  const current = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw Error('Private checkout unavailable');
    assertPrivateOwnerCurrent(options, sync, 'Private checkout unavailable');
  };
  const revalidate = async () => {
    current();
    const pending: unknown = Reflect.apply(async, options, []);
    if (!(pending instanceof Promise) || (await pending) !== undefined)
      throw Error('Private checkout unavailable');
    current();
  };
  const requestJson = JSON.stringify({ scratch, baseOid, objectFormat });
  const command = privateRepositoryCheckoutCommand(requestJson);
  if (deniedRoots.some((root) => contains(root, scratch) || contains(scratch, root)))
    throw Error('Private checkout unavailable');
  const inputs = privateInputs.map((item) => {
    const path = privateData(item, 'path'),
      stat = privateData(item, 'stat');
    if (typeof path !== 'string' || !(path === scratch || path.startsWith(scratch + '/')))
      throw Error('Private checkout unavailable');
    const dev = privateData(stat, 'dev'),
      ino = privateData(stat, 'ino'),
      mode = privateData(stat, 'mode');
    if (![dev, ino, mode].every((value) => typeof value === 'string' && /^\d{1,32}$/.test(value)))
      throw Error('Private checkout unavailable');
    const digestProperty = Object.getOwnPropertyDescriptor(item, 'digest');
    if (
      digestProperty &&
      (!('value' in digestProperty) ||
        (digestProperty.value !== undefined &&
          (typeof digestProperty.value !== 'string' ||
            !/^[a-f0-9]{64}$/.test(digestProperty.value))))
    )
      throw Error('Private checkout unavailable');
    return {
      path,
      stat: { dev: dev as string, ino: ino as string, mode: mode as string },
      ...(digestProperty?.value !== undefined ? { digest: digestProperty.value as string } : {}),
    };
  });
  if (
    !inputs.some(
      (item) => item.path === join(scratch, 'git-admin', 'config') && item.digest !== undefined,
    ) ||
    !inputs.some(
      (item) =>
        item.path === join(scratch, 'git-admin', 'info', 'attributes') && item.digest !== undefined,
    )
  )
    throw Error('Private checkout unavailable');
  if (Buffer.byteLength(JSON.stringify(inputs)) > 2 * 1024 * 1024)
    throw Error('Private checkout unavailable');
  // Setup reads only independently owned staging/config bytes. Full authority
  // is refreshed at worker execution and after its joined result, within the
  // same original deadline; no source/task setup occurs before that proof.
  current();
  let failed = false;
  try {
    const git = join(scratch, 'git-admin'),
      staging = join(scratch, 'checkout');
    for (const [index, path] of [scratch, git, staging].entries()) {
      validatePath(path);
      const actual = identity(path),
        expected = expectedIds[index];
      if (
        !actual?.isDirectory() ||
        actual.dev.toString() !== expected.dev ||
        actual.ino.toString() !== expected.ino
      )
        throw Error('Private checkout unavailable');
    }
    const config = join(git, 'config'),
      attributes = join(git, 'info', 'attributes');
    for (const [path, bytes] of [
      [config, privateRepositoryCheckoutConfig(objectFormat as 'sha1' | 'sha256')],
      [attributes, privateRepositoryCheckoutAttributes],
    ]) {
      const actual = identity(path);
      if (
        !actual?.isFile() ||
        actual.nlink !== 1n ||
        actual.size > 8192n ||
        readFileSync(path, 'utf8') !== bytes
      )
        throw Error('Private checkout unavailable');
    }
    // Synthetic metadata is pinned WITH bytes across setup and wrapping. Other
    // host actors are not excluded globally; controlled replacements refuse.
    const owned = AuthoritySnapshot.restore(inputs);
    owned.verify();
    for (const path of [scratch, git, staging, join(git, 'objects')]) owned.capture(path);
    owned.capture(config, true);
    owned.capture(attributes, true);
    if (identity(join(git, 'index')) || identity(join(git, 'index.lock')))
      throw Error('Private checkout unavailable');
    owned.capture(join(git, 'index'));
    owned.capture(join(git, 'index.lock'));
    const result = await runSandboxedCommand(
      {
        command,
        cwd: scratch,
        writableRoots: [scratch],
        deniedRoots: [...deniedRoots],
        env: { PATH: '/usr/bin:/bin' },
        signal,
        timeoutMs: Math.max(1, deadline - Date.now()),
        maxOutputBytes: 32768,
        privateOutput: 'separate',
        beforeSpawnAsync: revalidate,
        beforeSpawn: current,
      },
      {
        checkoutJson: requestJson,
        deadline,
        cwdIdentity: expectedIds[0],
        ownedAuthority: owned.serialize(),
      },
    );
    if (result.isError) throw Error('Private checkout unavailable');
  } catch {
    failed = true;
  }
  signal.throwIfAborted();
  assertPrivateOwnerCurrent(options, sync, 'Private checkout unavailable');
  const joinedOwner: unknown = Reflect.apply(async, options, []);
  if (!(joinedOwner instanceof Promise) || (await joinedOwner) !== undefined)
    throw Error('Private checkout unavailable');
  current(); // Also after joined failures/cleanup and absolute expiry; never replay.
  if (failed) throw Error('Private checkout unavailable');
}

function contains(root: string, path: string) {
  return path === root || path.startsWith(root === '/' ? '/' : root + '/');
}

/** Verify both halves of Git's linked-worktree registration before granting its
 * metadata. A forged .git file alone must never grant an arbitrary host directory.
 * Standard repositories already hold their metadata inside the authorized root.
 */
function gitMetadataRoots(
  root: string,
  authority: AuthoritySnapshot,
): { writable: string[]; protected: string[] } {
  const marker = join(root, '.git');
  authority.capture(marker, true);
  const entry = identity(marker);
  if (!entry) return { writable: [], protected: [] };
  if (entry.isDirectory()) {
    if (realpathSync(marker) !== marker)
      throw new Error('Git metadata must be a real directory inside the workspace');
    return { writable: [], protected: [marker] };
  }
  if (!entry.isFile()) throw new Error('Git worktree marker must be a regular file');
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(marker, 'utf8'));
  if (!match) throw new Error('Invalid Git worktree marker');
  const admin = resolve(root, match[1]);
  validatePath(admin);
  authority.capture(admin);
  for (const name of ['commondir', 'gitdir', 'HEAD']) authority.capture(join(admin, name), true);
  const common = resolve(admin, readFileSync(join(admin, 'commondir'), 'utf8').trim());
  validatePath(common);
  authority.capture(common);
  if (basename(common) !== '.git' || dirname(admin) !== join(common, 'worktrees'))
    throw new Error('Unsupported Git worktree metadata layout');
  const backlink = readFileSync(join(admin, 'gitdir'), 'utf8').trim();
  if (backlink !== marker || realpathSync(backlink) !== marker)
    throw new Error('Git worktree registration does not match authorized workspace');
  // Only the current branch's ref and reflog are writable outside the worktree.
  const head = readFileSync(join(admin, 'HEAD'), 'utf8').trim();
  const branch = /^ref: (refs\/heads\/[^\s]+)$/.exec(head)?.[1];
  if (!branch) throw new Error('Sandboxed Git worktree commands require a symbolic branch HEAD');
  const paths = [admin];
  if (branch) {
    const ref = resolve(common, branch);
    if (!contains(join(common, 'refs', 'heads'), ref)) throw new Error('Invalid Git branch path');
    const log = join(common, 'logs', branch);
    paths.push(ref, ref + '.lock', log, log + '.lock');
  }
  [...paths, join(common, 'objects')].forEach(validatePath);
  return {
    writable: paths,
    // These files define the scope granted on the NEXT command. Never let this
    // command rewrite its own authority (including by atomic lock-and-rename).
    protected: [
      // The object store belongs to every linked worktree. Writable access would
      // allow arbitrary shell commands to delete or corrupt other branches.
      // Git add/commit need a separate trusted append-only object service.
      join(common, 'objects'),
      marker,
      join(admin, 'HEAD'),
      ...['commondir', 'gitdir'].flatMap((name) => [
        join(admin, name),
        join(admin, name + '.lock'),
      ]),
    ],
  };
}

/** Caller variables a sandboxed command receives. Everything else, including
 * credentials, is dropped. Workspace build-cache locations
 * (server/workspace-build-caches.ts) are task paths, not secrets. */
const FORWARDED_VARIABLES = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'CARGO_HOME',
  'npm_config_cache',
  'RUSTUP_TOOLCHAIN',
]);
export function forwardedCommandEnvironment(source: Record<string, string>) {
  const env: Record<string, string> = { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin' };
  for (const [name, value] of Object.entries(source))
    if (FORWARDED_VARIABLES.has(name) || /^MITZO_REPO_[A-Z0-9_]+$/.test(name)) env[name] = value;
  return env;
}

/** One SRT process owns one immutable policy; no singleton policy is shared between chats.
 * Native execution stays disabled in the model runtime. This host tool never falls back
 * to unsandboxed execution when SRT, kernel support, or its dependencies are unavailable.
 */
export async function executeSandboxedCommand(
  options: SandboxedCommandOptions,
): Promise<{ content: string; isError: boolean; stdout?: string; stderr?: string }> {
  return runSandboxedCommand(options);
}

/** The fixed metadata reader needs no proxy, SRT singleton or worker runtime.
 * Use SRT's pure macOS profile generator with NO network or socket allowances.
 * General shell commands continue through their existing isolated worker. */
export async function executePrivateRepositoryObservation(
  options: SandboxedCommandOptions & { requestJson: string },
) {
  const command = privateRepositoryObservationCommand(options.requestJson);
  const request = JSON.parse(options.requestJson);
  if (
    process.platform !== 'darwin' ||
    command !== options.command ||
    options.networkAccess ||
    options.privateOutput !== 'separate' ||
    !privateLiteral(options.cwd) ||
    options.writableRoots.length !== 1 ||
    options.writableRoots[0] !== options.cwd ||
    Object.keys(options.env).length !== 1 ||
    options.env.PATH !== '/usr/bin:/bin' ||
    JSON.stringify(freezeNativeReadExclusions(options.deniedRoots)) !==
      JSON.stringify(freezeNativeReadExclusions(request.repositoryPlan.deniedRoots))
  )
    throw Error('Private repository reader unavailable');
  const cwd = identity(options.cwd);
  if (!cwd?.isDirectory()) throw Error('Private repository reader unavailable');
  return runSandboxedCommand(options, {
    repositoryReadJson: options.requestJson,
    deadline: Date.now() + Math.min(options.timeoutMs ?? 30000, request.timeoutMs),
    cwdIdentity: { dev: cwd.dev.toString(), ino: cwd.ino.toString() },
  });
}

async function runSandboxedCommand(
  options: SandboxedCommandOptions,
  privateHelper?: PrivateHelperScope,
): Promise<{ content: string; isError: boolean; stdout?: string; stderr?: string }> {
  options.signal.throwIfAborted();
  if (options.privateOutput !== undefined && options.privateOutput !== 'separate')
    throw new Error('Invalid private command output transport');
  if (
    options.networkAccess !== undefined &&
    !['approved-command', 'loopback'].includes(options.networkAccess)
  )
    throw new Error('Invalid command network authorization');
  if (!['darwin', 'linux'].includes(process.platform))
    throw new Error('OS sandbox is unavailable on this platform');
  // Copy caller-owned collections: later mutations cannot silently change grants.
  options = {
    ...options,
    writableRoots: [...options.writableRoots],
    additionalWritePaths: [...(options.additionalWritePaths ?? [])],
    deniedRoots: [...options.deniedRoots],
    deniedReadPatterns: freezeDenyOnlyReadPatterns(options.deniedReadPatterns ?? []),
    ...(options.readableRoots ? { readableRoots: [...options.readableRoots] } : {}),
    ...(options.unixSockets ? { unixSockets: [...options.unixSockets] } : {}),
    env: { ...options.env },
  };
  if (options.unixSockets?.some((path) => !isAbsolute(path) || path.includes('\0')))
    throw new Error('Invalid command socket authorization');
  if (privateHelper && options.additionalWritePaths!.length)
    throw new Error('Private helpers cannot extend their write scope');
  const authority = privateHelper?.ownedAuthority
    ? AuthoritySnapshot.restore(privateHelper.ownedAuthority)
    : new AuthoritySnapshot();
  if (privateHelper?.ownedAuthority) authority.verify();
  for (const path of privateHelper
    ? [options.cwd, process.execPath]
    : [
        options.cwd,
        ...options.writableRoots,
        ...options.additionalWritePaths!,
        ...options.deniedRoots,
        ...(options.readableRoots ?? []),
      ]) {
    validatePath(path);
    authority.capture(path);
  }
  if (privateHelper) {
    const current = identity(options.cwd);
    if (
      !current?.isDirectory() ||
      current.dev.toString() !== privateHelper.cwdIdentity.dev ||
      current.ino.toString() !== privateHelper.cwdIdentity.ino
    )
      throw Error('Private helper scratch custody changed');
  }
  if (
    options.readableRoots &&
    [...options.readableRoots, ...options.writableRoots].some((readable) =>
      options.deniedRoots.some(
        (denied) => contains(readable, denied) || contains(denied, readable),
      ),
    )
  )
    throw Error('Sandbox readable scope overlaps private storage');
  const metadata = privateHelper
    ? []
    : options.writableRoots.map((root) => gitMetadataRoots(root, authority));
  const metadataRoots = metadata.flatMap((entry) => entry.writable);
  const protectedMetadata = metadata.flatMap((entry) => entry.protected);
  for (const path of [...metadataRoots, ...protectedMetadata]) authority.capture(path);
  if (!options.writableRoots.some((root) => contains(root, options.cwd)))
    throw new Error('Command cwd is outside authorized workspaces');
  if (options.deniedRoots.some((root) => contains(root, options.cwd)))
    throw new Error('Command cwd is private');
  if (!options.command.trim()) throw new Error('Command is required');
  const timeout = options.timeoutMs ?? 60_000;
  const limit = options.maxOutputBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || !Number.isSafeInteger(limit) || limit <= 0)
    throw new Error('Invalid command limits');
  // SRT treats missing Linux seccomp as a warning. For a credential-isolating
  // host executor that degradation is unacceptable: Unix sockets must stay fenced.
  const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
  const dependencies = SandboxManager.checkDependencies();
  if (dependencies.errors.length || dependencies.warnings.length)
    throw new Error('Complete OS sandbox dependencies are unavailable');
  const require = createRequire(import.meta.url);
  const sourceRuntime = import.meta.url.endsWith('.ts');
  const worker = fileURLToPath(
    new URL(
      sourceRuntime ? './sandboxed-command-worker.ts' : './sandboxed-command-worker.js',
      import.meta.url,
    ),
  );
  const workerArgs = sourceRuntime ? ['--import', require.resolve('tsx/esm'), worker] : [worker];
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-shell-')));
  let executionFailure: { cause: unknown } | undefined;
  try {
    const home = join(temporary, 'home');
    const scratch = join(temporary, 'tmp');
    const gitTemplate = join(temporary, 'git-template');
    await Promise.all([mkdir(home), mkdir(scratch), mkdir(gitTemplate, { mode: 0o500 })]);
    const settings = join(temporary, 'policy.json');
    const payload: SandboxWorkerPayload = {
      cwd: options.cwd,
      command: options.command,
      ...(privateHelper?.requestJson
        ? { privateNativeFileRequestJson: privateHelper.requestJson }
        : {}),
      ...(privateHelper?.checkoutJson
        ? { privateRepositoryCheckoutJson: privateHelper.checkoutJson }
        : {}),
      ...(options.networkAccess ? { networkAccess: options.networkAccess } : {}),
      authority: authority.serialize(),
      config: {
        filesystem: {
          denyRead: [
            ...(options.readableRoots ? ['/'] : []),
            ...options.deniedRoots,
            ...options.deniedReadPatterns!,
          ],
          allowRead: options.readableRoots
            ? [...options.readableRoots, home, scratch, gitTemplate]
            : [],
          allowWrite: [
            ...options.writableRoots,
            ...options.additionalWritePaths!,
            ...metadataRoots,
            home,
            scratch,
          ],
          // In-root child repositories may be initialized/cloned. Existing
          // workspace Git authority remains fenced by protectedMetadata above.
          ...(!privateHelper ? { allowGitConfig: true } : {}),
          // Override SRT's shared default scratch grants; each call has its own scratch.
          denyWrite: [
            ...options.deniedRoots,
            ...protectedMetadata,
            '/tmp/claude',
            '/private/tmp/claude',
          ],
        },
        network: {
          allowedDomains:
            options.networkAccess === 'loopback' ? ['localhost', '127.0.0.1', '[::1]'] : [],
          // Deny explicit local/metadata destinations even if a caller later
          // weakens hostname validation. Redirect targets remain subject to
          // this deny-first list and the exact allowlist in SRT's proxy.
          deniedDomains: [
            ...(options.networkAccess === 'loopback' ? [] : ['localhost', '127.0.0.1', '[::1]']),
            '169.254.169.254',
            'metadata.google.internal',
          ],
          allowLocalBinding: options.networkAccess !== undefined,
          allowAllUnixSockets: false,
          ...(options.unixSockets?.length ? { allowUnixSockets: options.unixSockets } : {}),
        },
        enableWeakerNestedSandbox: false,
        enableWeakerNetworkIsolation: false,
        allowAppleEvents: false,
      },
    };
    if (privateHelper?.requestJson) {
      const programPath = join(temporary, 'helper.py'),
        requestPath = join(temporary, 'request.json');
      await writeFile(programPath, nativeFileHelperProgram, { flag: 'wx', mode: 0o400 });
      await writeFile(requestPath, privateHelper.requestJson, { flag: 'wx', mode: 0o400 });
      authority.capture(programPath, true);
      authority.capture(requestPath, true);
      payload.authority = authority.serialize();
      payload.command = privateNativeFileProgramCommand(programPath, requestPath);
      payload.privateNativeFileProgram = { programPath, requestPath };
    }
    await writeFile(settings, JSON.stringify(payload), { mode: 0o600 });
    const env = forwardedCommandEnvironment(options.env);
    // The gws broker variables reach only a command that may reach its socket.
    if (options.unixSockets?.length)
      for (const name of GWS_SHELL_ENV_NAMES)
        if (options.env[name] !== undefined) env[name] = options.env[name];
    Object.assign(env, {
      HOME: home,
      TMPDIR: scratch,
      CLAUDE_CODE_TMPDIR: scratch,
      // Keep SRT's mandatory hook deny; avoid copying Git's sample hooks.
      ...(!privateHelper ? { GIT_TEMPLATE_DIR: gitTemplate } : {}),
    });
    let repositoryCommand: string | undefined;
    if (privateHelper?.repositoryReadJson) {
      if (options.command !== privateRepositoryObservationCommand(privateHelper.repositoryReadJson))
        throw Error('Private repository reader unavailable');
      const directory = dirname(require.resolve('@anthropic-ai/sandbox-runtime'));
      const { wrapCommandWithSandboxMacOS } = await import(
        pathToFileURL(join(directory, 'sandbox', 'macos-sandbox-utils.js')).href
      );
      const program = join(temporary, 'repository-read.py');
      await writeFile(program, repositoryObservationProgram, { flag: 'wx', mode: 0o400 });
      authority.capture(program, true);
      const quotedProgram = "'" + program.replaceAll("'", "'\\''") + "'";
      repositoryCommand = await wrapCommandWithSandboxMacOS({
        command: `/usr/bin/python3 -I ${quotedProgram}`,
        binShell: '/bin/sh',
        needsNetworkRestriction: true,
        allowAllUnixSockets: false,
        allowLocalBinding: false,
        allowAppleEvents: false,
        allowPty: false,
        enableWeakerNetworkIsolation: false,
        readConfig: {
          denyOnly: payload.config.filesystem.denyRead,
          allowWithinDeny: payload.config.filesystem.allowRead,
        },
        writeConfig: {
          allowOnly: payload.config.filesystem.allowWrite,
          denyWithinAllow: payload.config.filesystem.denyWrite,
        },
      });
    }
    options.signal.throwIfAborted();
    await options.beforeSpawnAsync?.();
    return await new Promise((resolveResult) => {
      options.signal.throwIfAborted();
      if (!privateHelper) options.beforeSpawn?.();
      // No await between revalidating authority and handing policy to the child.
      authority.verify();
      if (privateHelper) options.beforeSpawn?.();
      const target = repositoryCommand ? '/bin/sh' : process.execPath;
      const targetArgs = repositoryCommand ? ['-c', repositoryCommand] : [...workerArgs, settings];
      // Private helpers are the server's own short reads and keep its tier.
      const child = spawn(
        ...(privateHelper
          ? ([target, targetArgs] as const)
          : agentProcessCommand(target, targetArgs)),
        {
          cwd: options.cwd,
          env,
          detached: true,
          stdio: [repositoryCommand ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        },
      );
      if (repositoryCommand) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(privateHelper!.repositoryReadJson);
      }
      let failure: string | undefined;
      let size = 0;
      const chunks: Buffer[] = [];
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const kill = () => {
        if (child.pid)
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            /* Already exited. */
          }
      };
      const stop = (reason: string) => {
        failure ??= reason;
        kill();
      };
      const onAbort = () => stop('Command cancelled');
      const timer = setTimeout(
        () => stop('Command timed out'),
        privateHelper ? Math.max(1, privateHelper.deadline - Date.now()) : timeout,
      );
      options.signal.addEventListener('abort', onAbort, { once: true });
      if (options.signal.aborted) onAbort();
      const collect = (chunk: Buffer, stream: Buffer[]) => {
        size += chunk.length;
        if (size > limit) stop('Command output limit exceeded');
        else if (options.privateOutput) stream.push(chunk);
        else chunks.push(chunk);
      };
      child.stdout!.on('data', (chunk: Buffer) => collect(chunk, stdout));
      child.stderr!.on('data', (chunk: Buffer) => collect(chunk, stderr));
      child.on('error', () => {
        failure = 'Sandbox process could not start';
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        options.signal.removeEventListener('abort', onAbort);
        // Also terminate background children that outlived a successful foreground command.
        kill();
        let output = Buffer.concat(chunks).toString('utf8');
        const isError = !!failure || code !== 0 || signal !== null;
        // A normal nonzero exit, including Git's fatal-error code 128, is a
        // completed failure. Shell signal encodings start at 129; those and
        // missing termination evidence cannot settle effects or permit a retry.
        const outcome =
          !failure && code !== null && code >= 0 && code <= 128 && signal === null
            ? 'settled'
            : 'unknown';
        log.info('Sandbox command terminated', {
          exitCode: code,
          exitSignal: signal,
          effectOutcome: outcome,
          ...(failure ? { failureReason: failure } : {}),
        });
        if (options.privateOutput) {
          resolveResult(
            retainCallbackOutcome(
              {
                content: failure ?? '',
                isError,
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
              },
              outcome,
            ),
          );
          return;
        }
        if (isError) {
          const termination = signal
            ? `signal ${signal}`
            : code !== null
              ? `exit code ${code}`
              : 'no exit status';
          output = `Command failed (${termination}). ${
            outcome === 'unknown'
              ? 'Outcome uncertain. Inspect the original operation and partial work before retrying; do not repeat it automatically.'
              : 'The command completed with a failure. Inspect its output and correct the cause before retrying.'
          }\n${output}`;
        }
        if (
          isError &&
          metadataRoots.length > 0 &&
          /unable to create temporary file|insufficient permission for adding an object|failed to insert into database|failed to write commit object|unable to write.*object/i.test(
            output,
          )
        ) {
          output +=
            '\nShared Git objects are read-only in this sandbox. Git add/commit that create objects require a trusted Git operation outside this command sandbox. File edits and tests remain available.\n';
        }
        resolveResult(
          retainCallbackOutcome(
            {
              content: failure ? `${failure}\n${output}` : output,
              isError,
            },
            outcome,
          ),
        );
      });
    });
  } catch (cause) {
    executionFailure = { cause };
    throw cause;
  } finally {
    await joinRetainedFinalizers(
      'sandbox_command',
      [() => rm(temporary, { recursive: true, force: true })],
      executionFailure,
    );
  }
}
