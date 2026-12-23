import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isIP } from 'node:net';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { Readable, Writable } from 'node:stream';
import { createLogger } from './logger.js';
import { agentProcessCommand } from './agent-process-tier.js';
import { removeTemporaryTree } from './temporary-tree-removal.js';
import {
  HOST_GITHUB_TOKEN_TRANSFER,
  hostGithubEnvironment,
  type HostGithubCredentialResolver,
} from './host-github-credential.js';
import { githubReadAgentLaunch, githubReadShimAdmissible } from './github-read-agent-launch.js';
const log = createLogger('credential-sdk-boundary');

/** Workspaces already reported this process, so each is logged once. Only
 * workspaces with something to report are recorded, so the set stays small. */
const reportedCredentialWorkspaces = new Set<string>();
/** The kernel denial itself is silent to Mitzo. When a launch's own workspace
 * holds credential files the sandbox denies (at any depth the patterns reach),
 * say so once per workspace with workspace-relative paths only, never
 * contents, so an agent's EPERM is explainable. An incomplete or failed scan,
 * or a file without a literal denial, means rename protection is partial. */
function reportWorkspaceCredentialDenials(
  workspace: string,
  scan: { files: readonly string[]; complete: boolean; failure?: unknown; unprotected: number },
) {
  const partial = !scan.complete || scan.unprotected > 0;
  if (reportedCredentialWorkspaces.has(workspace) || (!scan.files.length && !partial)) return;
  reportedCredentialWorkspaces.add(workspace);
  const files = scan.files
    .filter((path) => path.startsWith(workspace + '/'))
    .map((path) => relative(workspace, path));
  if (files.length)
    log.warn('SDK sandbox denies repository credential files in its workspace', {
      stage: 'sdk_launch',
      code: 'sdk_workspace_credential_files_denied',
      workspace,
      files,
    });
  if (partial)
    log.warn('SDK workspace credential rename protection is partial', {
      stage: 'sdk_launch',
      code: scan.failure
        ? 'sdk_workspace_credential_scan_failed'
        : 'sdk_workspace_credential_scan_partial',
      workspace,
      complete: scan.complete,
      unprotected: scan.unprotected,
      ...(scan.failure
        ? { causeCode: (scan.failure as NodeJS.ErrnoException).code ?? 'unknown' }
        : {}),
    });
}
export type ProtectedSdkProcess = SpawnedProcess & {
  stderr: Readable;
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
};

export interface SdkRepositoryReadProjection {
  readonly kind: 'sdk-default-read-deny-only-v1';
  readonly readableRoots: readonly string[];
  readonly workspaceRoots: readonly string[];
  readonly deniedRoots: readonly string[];
  readonly deniedReadPatterns: readonly string[];
  readonly policySha256: string;
  assertCurrentSync(): void;
}
const repositoryReadProjections = new WeakSet<object>();
const repositoryReadOwners = new WeakMap<object, object>();
/** Factory provenance only. Every use still requires the actual current SDK
 * callback or completed-turn owner, and enforces the complete captured policy. */
export function assertSdkRepositoryReadProjection(
  value: SdkRepositoryReadProjection,
  owner?: object,
): void {
  if (
    !repositoryReadProjections.has(value) ||
    (owner !== undefined && repositoryReadOwners.get(value) !== owner)
  )
    throw Error('Original SDK read projection required');
  value.assertCurrentSync();
}
import { canonical, AuthoritySnapshot, validatePath } from './sandbox-authority.js';
import { getCredentialConnectionsRuntime } from './credential-connections-runtime.js';
import type { SandboxWorkerPayload } from './sandboxed-command-worker.js';
import { telosPrivateStorageRoots } from './telos-private-paths.js';
import {
  operatorCredentialStoreRoots,
  repositoryCredentialFilePatterns,
  workspaceRepositoryCredentialFiles,
  withinHomeCredentialStore,
} from './home-credential-stores.js';
import {
  workspaceRuntimeAuthorityPaths,
  workspaceRuntimePrivateFiles,
  workspaceRuntimeSelectorEntries,
} from './workspace-runtime-private-paths.js';
import {
  provisionWorkspaceBuildCaches,
  workspaceBuildCacheEnvironment,
} from './workspace-build-caches.js';

/** Force SRT's glob branch so it cannot follow the final selector pointer.
 * macOS Seatbelt sees the pointer's physical directory entry for unlink/create,
 * while operations below a directory link use its resolved target. Thus /tm[p]
 * protects /tmp itself without denying writes throughout /private/tmp.
 */
function selectorWritePattern(entry: string): string {
  if (!isAbsolute(entry) || resolve(entry) !== entry || /[*?[\]{}]/.test(entry))
    throw new Error('SDK runtime selector must have a literal absolute path');
  const parent = dirname(entry);
  if (parent !== '/') validatePath(parent);
  const name = basename(entry);
  let index = name.length - 1;
  while (index >= 0 && !/[a-zA-Z0-9]/.test(name[index]!)) index--;
  if (index < 0) throw new Error('SDK runtime selector requires a literal filename');
  return join(parent, name.slice(0, index) + '[' + name[index] + ']' + name.slice(index + 1));
}

/** The worker reads its launch payload from this inherited descriptor, never
 * from a file. Mirrors sandboxed-command-worker.ts; a test pins the two. */
export const SDK_LAUNCH_PAYLOAD_DESCRIPTOR = '--launch-payload-fd=3';

/** Every SDK launch keeps its private launch files and its scratch below one
 * owner-only parent. Each launch profile denies reads of the whole parent and
 * re-allows only its own scratch, so no session can list or read another's
 * directories, without enumerating which sessions exist at launch time. */
const SDK_SESSIONS_DIRECTORY = 'mitzo-sdk-sessions';
/** Earlier releases created launch and scratch directories directly in the
 * shared temporary root. Deny them too, including any left by a crash. */
const LEGACY_SDK_SESSION_PATTERNS = ['mitzo-sdk-sandbox-*', 'mitzo-sdk-scratch-*'];

function sdkSessionsRoot(): { root: string; legacyPatterns: string[] } {
  const temporaryRoot = canonical(tmpdir());
  validatePath(temporaryRoot);
  const root = join(temporaryRoot, SDK_SESSIONS_DIRECTORY);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const status = lstatSync(root);
  if (!status.isDirectory() || status.uid !== process.getuid?.())
    throw new Error('SDK session directory must be a directory owned by the controller');
  if ((status.mode & 0o077) !== 0) chmodSync(root, 0o700);
  return {
    root,
    legacyPatterns: LEGACY_SDK_SESSION_PATTERNS.map((name) => join(temporaryRoot, name)),
  };
}

/** Canonical private paths are physical; a missing path keeps file protection. */
function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function runtimeFilesystemProtection() {
  const storageRoots = telosPrivateStorageRoots().map(canonical);
  const authorityFiles = workspaceRuntimePrivateFiles().map(canonical);
  const privateFiles = [...new Set([...authorityFiles, ...storageRoots])];
  const sourceRoots = workspaceRuntimeAuthorityPaths().map(canonical);
  const selectors = workspaceRuntimeSelectorEntries();
  // A private file's parent entry is frozen so the file cannot be swapped in
  // place. A private directory is already denied as a whole subtree (including
  // its own entry); freezing its parent would make the enclosing workspace,
  // e.g. REPO_PATH holding REPO_PATH/.mitzo, read-only to the provider.
  const fileParents = authorityFiles.filter((path) => !isDirectory(path)).map(dirname);
  const writeRoots = [...new Set([...fileParents, ...sourceRoots])];
  [...privateFiles, ...writeRoots].forEach(validatePath);
  return { privateFiles, writeRoots, selectors, patterns: selectors.map(selectorWritePattern) };
}

/** The SDK's own sandbox settings are mutable provider policy. An outer OS sandbox
 * protects the whole provider process, including native Read, arbitrary Bash,
 * project hooks and stdio MCP descendants, independently of those settings. */
export function credentialSdkBoundary(
  platform: NodeJS.Platform = process.platform,
  selectedAuthorityWriteRoots: readonly string[] = [],
  selectedProviderBaseUrl?: string,
  repositoryOwner?: object,
  /** Explicit opt-in (ordinary SDK chats only): expose the host operator's own
   * github.com login to native git/gh. Resolved again for every launch. */
  hostGithubCredential?: HostGithubCredentialResolver,
) {
  return createSdkBoundary(
    platform,
    false,
    selectedAuthorityWriteRoots,
    selectedProviderBaseUrl,
    false,
    repositoryOwner,
    hostGithubCredential,
  );
}

/** Only the fixed native `auth login` supervisor may allocate a terminal.
 * Claude's manual fallback after a denied callback bind requires terminal stdin.
 * Network restrictions, including loopback access, remain unchanged.
 */
export function claudeLoginSdkBoundary(platform: NodeJS.Platform = process.platform) {
  return createSdkBoundary(platform, false, [], 'https://api.anthropic.com', true);
}

/** Controller project commands need the runtime fence for every provider, with
 * no change to their credential environment or network policy. */
export function runtimeFilesystemSdkBoundary(platform: NodeJS.Platform = process.platform) {
  return createSdkBoundary(platform, true);
}

function createSdkBoundary(
  platform: NodeJS.Platform,
  runtimeOnly: boolean,
  selectedAuthorityWriteRoots: readonly string[] = [],
  selectedProviderBaseUrl?: string,
  nativeLogin = false,
  repositoryOwner?: object,
  hostGithubCredential?: HostGithubCredentialResolver,
) {
  const selectedWriteRoots = [...new Set(selectedAuthorityWriteRoots.map(canonical))];
  selectedWriteRoots.forEach(validatePath);
  Object.freeze(selectedWriteRoots);
  const initialRuntime = runtimeFilesystemProtection();
  const storage = [
    join(homedir(), '.mitzo', 'keychain-helper'),
    join(homedir(), '.mitzo', 'credential-connections'),
    ...(process.env.MITZO_KEYCHAIN_CONNECTIONS_DIR
      ? [process.env.MITZO_KEYCHAIN_CONNECTIONS_DIR]
      : []),
  ];
  const credentialIsolation =
    !runtimeOnly &&
    (process.env.MITZO_SECRET_RELAY_ENABLED === '1' ||
      process.env.MITZO_KEYCHAIN_CONNECTIONS_ENABLED === '1' ||
      !!getCredentialConnectionsRuntime() ||
      storage.some(existsSync));
  if (
    !credentialIsolation &&
    initialRuntime.privateFiles.length === 0 &&
    initialRuntime.writeRoots.length === 0 &&
    selectedWriteRoots.length === 0
  )
    return undefined;
  const deniedRoots = [
    ...new Set(
      [
        ...initialRuntime.privateFiles,
        join(process.cwd(), '.env'),
        ...(credentialIsolation
          ? [
              ...storage,
              join(homedir(), '.mitzo'),
              join(homedir(), '.mitzo', 'internal-token'),
              join(homedir(), 'Library', 'Keychains'),
              join(homedir(), '.config', 'openshell'),
              ...(process.env.MITZO_KEYCHAIN_HELPER ? [process.env.MITZO_KEYCHAIN_HELPER] : []),
            ]
          : []),
      ].map(canonical),
    ),
  ];
  const providerBaseUrl = credentialIsolation
    ? (selectedProviderBaseUrl ?? process.env.ANTHROPIC_BASE_URL)
    : undefined;
  const providerDomain = providerBaseUrl ? new URL(providerBaseUrl).hostname : undefined;
  if (
    providerDomain &&
    (providerDomain === 'localhost' || isIP(providerDomain.replace(/^\[|\]$/g, '')))
  )
    throw new Error(
      'Keychain SDK sandbox requires a hostname provider endpoint outside local controller addresses',
    );
  const trustedExecutableRoots = [
    ...new Set((process.env.PATH ?? '').split(':').filter(isAbsolute).map(canonical)),
  ];
  trustedExecutableRoots.forEach(validatePath);
  deniedRoots.forEach(validatePath);
  Object.freeze(deniedRoots);
  // Deployment retains complete environment copies. Fixed family patterns also
  // fence interrupted/future copies across restart without scanning the directory.
  const environmentRoot = canonical(process.cwd());
  validatePath(environmentRoot);
  const privateEnvironmentPatterns = ['.env.before-runtime-*', '.env.runtime-*'].map((name) =>
    join(environmentRoot, name),
  );
  // Operator credential stores are read- and list-denied for every launch,
  // independent of Keychain enrollment. Writes are already default-denied.
  const homeCredentialRoots = Object.freeze([
    ...new Set(operatorCredentialStoreRoots(homedir()).map(canonical)),
  ]);
  homeCredentialRoots.forEach(validatePath);
  // Other repositories' .env files hold host credentials (a GitHub token in
  // ~/projects/centaur/.env). Denied for every chat launch, including one
  // whose workspace is that repository; see repositoryCredentialFilePatterns.
  const repositoryCredentialPatterns = Object.freeze(
    repositoryCredentialFilePatterns(canonical(homedir())),
  );
  let readProjection: Readonly<SdkRepositoryReadProjection> | undefined;
  return {
    credentialIsolation,
    deniedRoots,
    /** This launch freezes writes to its workspace, scratch and account roots,
     * so a worktree created elsewhere after spawn is not writable by the provider. */
    confinesWorkspaceWrites: !runtimeOnly,
    /** Original OS-policy producer only. A current SDK callback/barrier must add
     * its own operator/account/root/query fence. Presence grants no source read.
     * Do not replace private patterns with a guessed literal-root projection. */
    captureRepositoryReadProjection() {
      if (!readProjection) throw Error('Original SDK read projection unavailable');
      readProjection.assertCurrentSync();
      return readProjection;
    },
    spawnClaudeCodeProcess(
      options: SpawnOptions & { captureStderr?: boolean },
    ): ProtectedSdkProcess {
      options.signal.throwIfAborted();
      if (platform !== 'darwin')
        throw new Error('Protected Claude SDK process isolation requires macOS');
      const dependencies = SandboxManager.checkDependencies();
      if (dependencies.errors.length || dependencies.warnings.length)
        throw new Error(
          'Protected Claude SDK requires complete OS sandbox dependencies; install them before retrying',
        );
      // A factory can be retained while a host operator changes enrollment.
      // Reconcile known authority immediately before each provider launch.
      const runtime = runtimeFilesystemProtection();
      const launchDeniedRoots = [...new Set([...deniedRoots, ...runtime.privateFiles])];
      const authority = new AuthoritySnapshot();
      const gitWorkRoot = canonical(options.cwd ?? process.cwd());
      validatePath(gitWorkRoot);
      authority.capture(gitWorkRoot);
      launchDeniedRoots.forEach((root) =>
        authority.capture(root, runtime.privateFiles.includes(root)),
      );
      runtime.writeRoots.forEach((root) => authority.capture(root));
      selectedWriteRoots.forEach((root) => authority.capture(root));
      runtime.selectors.forEach((entry) => authority.capture(dirname(entry)));
      const sessions = sdkSessionsRoot();
      const temporary = realpathSync(mkdtempSync(join(sessions.root, 'launch-')));
      // Keep provider/command scratch separate from the unreadable launch files.
      // Children inherit this exact directory; other sessions cannot read it.
      const scratch = realpathSync(mkdtempSync(join(sessions.root, 'scratch-')));
      // Vertex retains the SDK's default history directory when no explicit
      // account directory was selected. Do not grant its entire home directory.
      const accountDirectory = canonical(
        options.env?.CLAUDE_CONFIG_DIR ?? join(options.env?.HOME ?? homedir(), '.claude'),
      );
      const writableRoots = runtimeOnly
        ? ['/']
        : [...new Set([gitWorkRoot, scratch, accountDirectory])];
      // Launches without an awaited provision (chat.ts awaits it for turns)
      // start it here for the next launch. Bounded, read-only store access.
      if (!runtimeOnly) void provisionWorkspaceBuildCaches(gitWorkRoot, { waitMs: 0 });
      for (const root of writableRoots) if (root !== '/') validatePath(root);
      for (const root of writableRoots)
        if (root !== '/' && (root !== accountDirectory || existsSync(root)))
          authority.capture(root);
      // Deny-by-default home credential stores. Only this provider's own
      // workspace, account directory, global config file (when no account
      // directory was selected) and Vertex credential file are re-allowed;
      // sibling accounts and every other store stay unreadable and unlistable.
      const providerPaths = runtimeOnly
        ? []
        : [
            ...writableRoots,
            ...(options.env?.CLAUDE_CONFIG_DIR
              ? []
              : [join(options.env?.HOME ?? homedir(), '.claude.json')]),
            ...(options.env?.GOOGLE_APPLICATION_CREDENTIALS
              ? [options.env.GOOGLE_APPLICATION_CREDENTIALS]
              : []),
          ]
            .filter((path) => isAbsolute(path))
            .map(canonical);
      const homeReadDenials = runtimeOnly ? [] : homeCredentialRoots;
      // Read- and write-denied with no re-allowance, even inside the workspace.
      const repositoryCredentialDenials = runtimeOnly ? [] : repositoryCredentialPatterns;
      const homeReadAllowances = providerPaths.filter((path) =>
        withinHomeCredentialStore(path, homeReadDenials),
      );
      homeReadAllowances.forEach(validatePath);
      // Writes are already outside allowWrite; also refuse them explicitly
      // unless the store holds this launch's own writable account directory.
      const homeWriteDenials = homeReadDenials.filter(
        (root) =>
          !writableRoots.some((path) => path !== '/' && withinHomeCredentialStore(path, [root])),
      );
      const cleanup = () => {
        // The private launch directory holds a few files; scratch is unbounded.
        try {
          rmSync(temporary, { recursive: true, force: true });
        } catch (cause) {
          log.warn('SDK temporary cleanup failed', {
            stage: 'sdk_cleanup',
            code: 'sdk_temporary_cleanup_failed',
            err: cause,
          });
        }
        removeTemporaryTree(scratch);
      };
      // The patterns deny reads by current path. Existing matches inside the
      // workspace are also denied literally, so the sandbox refuses to rename
      // their parent directories below the pattern depth. Only the git work
      // root is a repository: scratch is outside home and account directories
      // are credential stores. Rename protection is defense in depth over the
      // read denial, so an incomplete or failed scan degrades (reported once
      // per workspace) rather than refusing the chat.
      let repositoryCredentialFiles: string[] = [];
      if (!runtimeOnly) {
        let scan: { files: string[]; complete: boolean; failure?: unknown };
        try {
          scan = workspaceRepositoryCredentialFiles(canonical(homedir()), gitWorkRoot, (path) =>
            withinHomeCredentialStore(path, homeCredentialRoots),
          );
        } catch (failure) {
          scan = { files: [], complete: false, failure };
        }
        // A name the policy cannot express literally keeps only the pattern.
        repositoryCredentialFiles = scan.files.filter((path) => {
          try {
            validatePath(path);
            return true;
          } catch {
            return false;
          }
        });
        reportWorkspaceCredentialDenials(gitWorkRoot, {
          ...scan,
          unprotected: scan.files.length - repositoryCredentialFiles.length,
        });
      }
      // SRT keeps hooks read-only. Git's stock template copies sample hooks on
      // init/clone, so give setup an empty, immutable template instead.
      const gitTemplate = join(temporary, 'git-template');
      mkdirSync(gitTemplate, { mode: 0o500 });
      const bootstrapConfig = join(temporary, 'tsconfig.json');
      writeFileSync(bootstrapConfig, '{}', { mode: 0o600 });
      const worker = fileURLToPath(
        new URL(
          import.meta.url.endsWith('.ts')
            ? './sandboxed-command-worker.ts'
            : './sandboxed-command-worker.js',
          import.meta.url,
        ),
      );
      const require = createRequire(import.meta.url);
      let dependencyRoot = dirname(require.resolve('@anthropic-ai/sandbox-runtime'));
      while (
        basename(dependencyRoot) !== 'node_modules' &&
        dirname(dependencyRoot) !== dependencyRoot
      )
        dependencyRoot = dirname(dependencyRoot);
      if (basename(dependencyRoot) !== 'node_modules')
        throw new Error('Keychain SDK sandbox requires an immutable dependency installation');
      const executable = canonical(process.execPath);
      const runtimeInstallation = executable.startsWith('/opt/homebrew/')
        ? '/opt/homebrew'
        : executable.startsWith('/usr/local/')
          ? '/usr/local'
          : dirname(dirname(executable));
      const workerArgs = import.meta.url.endsWith('.ts')
        ? ['--import', require.resolve('tsx/esm'), worker]
        : [worker];
      const quote = (part: string) => "'" + part.replaceAll("'", "'\\''") + "'";
      const targetEnv: NodeJS.ProcessEnv = {
        ...options.env,
        GIT_TEMPLATE_DIR: gitTemplate,
        ...(!runtimeOnly
          ? {
              TMPDIR: scratch,
              // Claude Code's native Bash allocates claude-<uid> here, not under TMPDIR.
              CLAUDE_CODE_TMPDIR: scratch,
              XDG_CACHE_HOME: join(scratch, 'cache'),
              npm_config_cache: join(scratch, 'npm'),
              PIP_CACHE_DIR: join(scratch, 'pip'),
              // Persistent workspace build caches replace the wiped scratch npm
              // cache and give Cargo/rustup a home (workspace-build-caches.ts).
              ...workspaceBuildCacheEnvironment(gitWorkRoot, options.env?.PATH ?? ''),
            }
          : {}),
      };
      // Source-import authority belongs to the controller in every SDK mode.
      delete targetEnv.MITZO_TELOS_IMPORT_TOKEN;
      if (credentialIsolation || selectedWriteRoots.length > 0) {
        for (const name of [
          'AUTH_PASSPHRASE',
          'AUTH_SECRET',
          'NTFY_AUTH_TOKEN',
          'GH_TOKEN',
          'GITHUB_TOKEN',
        ])
          delete targetEnv[name];
        for (const name of Object.keys(targetEnv))
          if (/^MITZO_.*(?:TOKEN|SECRET|CAPABILITY|PASSPHRASE)$/.test(name)) delete targetEnv[name];
      }
      // The controller's publisher token was removed above and is never reused.
      // Only the host operator's own login is transferred, outside the policy file.
      const hostGithub =
        !runtimeOnly && !nativeLogin && hostGithubCredential ? hostGithubCredential() : undefined;
      if (hostGithub) Object.assign(targetEnv, hostGithubEnvironment(hostGithub.gh, targetEnv));
      // Only a launch already holding the host login gets the shared read front.
      // Its directory must be outside every root this launch may write.
      const githubReads = hostGithub ? githubReadAgentLaunch() : undefined;
      const sharedGithubReads =
        githubReads &&
        githubReadShimAdmissible(githubReads.binDirectory, {
          readableRoots: ['/'],
          deniedRoots: launchDeniedRoots,
          workspaceRoots: writableRoots,
          temporaryRoots: [sessions.root],
        })
          ? githubReads
          : undefined;
      if (sharedGithubReads)
        Object.assign(targetEnv, sharedGithubReads.environment(targetEnv.PATH));
      const payload: SandboxWorkerPayload = {
        cwd: gitWorkRoot,
        command: [options.command, ...options.args].map(quote).join(' '),
        authority: authority.serialize(),
        sdkGitWorkRoot: gitWorkRoot,
        ...(credentialIsolation ? {} : { filesystemOnly: true }),
        ...(hostGithub ? { hostGithubToken: true as const } : {}),
        env: targetEnv,
        config: {
          filesystem: {
            denyRead: [
              ...launchDeniedRoots,
              ...homeReadDenials,
              ...privateEnvironmentPatterns,
              ...repositoryCredentialDenials,
              ...repositoryCredentialFiles,
              ...sessions.legacyPatterns,
              sessions.root,
              temporary,
            ],
            allowRead: [gitTemplate, scratch, ...homeReadAllowances],
            allowWrite: writableRoots,
            // The worker adds an immutable OS fence around Git metadata:
            // only repositories inside this launch's workspace may change.
            allowGitConfig: true,
            denyWrite: [
              ...launchDeniedRoots,
              ...homeWriteDenials,
              ...privateEnvironmentPatterns,
              ...repositoryCredentialDenials,
              ...repositoryCredentialFiles,
              ...runtime.writeRoots,
              ...selectedWriteRoots,
              ...runtime.patterns,
              ...trustedExecutableRoots,
              temporary,
              dirname(worker),
              runtimeInstallation,
              worker,
              fileURLToPath(
                new URL(
                  import.meta.url.endsWith('.ts')
                    ? './sandbox-authority.ts'
                    : './sandbox-authority.js',
                  import.meta.url,
                ),
              ),
              dependencyRoot,
              process.execPath,
              ...(import.meta.url.endsWith('.ts') ? [dirname(require.resolve('tsx/esm'))] : []),
              ...(sharedGithubReads ? [sharedGithubReads.root, sharedGithubReads.socketPath] : []),
            ],
          },
          network: {
            allowedDomains: [
              'api.anthropic.com',
              'claude.ai',
              // Native Claude OAuth code exchange and token refresh.
              'platform.claude.com',
              '*.anthropic.com',
              '*.googleapis.com',
              'github.com',
              '*.github.com',
              'raw.githubusercontent.com',
              'registry.npmjs.org',
              'pypi.org',
              'files.pythonhosted.org',
              ...(providerDomain ? [providerDomain] : []),
              ...(hostGithub ? ['*.githubusercontent.com'] : []),
            ],
            deniedDomains: ['169.254.169.254', 'metadata.google.internal'],
            allowLocalBinding: false,
            allowAllUnixSockets: false,
            // Exactly the owner-only shared GitHub read socket, nothing else local.
            ...(sharedGithubReads ? { allowUnixSockets: [sharedGithubReads.socketPath] } : {}),
            // gh (Go) verifies TLS through trustd. This one service is narrower
            // than SRT's weaker network isolation, which stays disabled.
            ...(hostGithub ? { allowMachLookup: ['com.apple.trustd.agent'] } : {}),
          },
          enableWeakerNestedSandbox: false,
          enableWeakerNetworkIsolation: false,
          allowAppleEvents: false,
          allowPty: nativeLogin,
        },
      };
      let child;
      try {
        authority.verify();
        // The payload holds the target environment. It crosses to the worker on
        // an inherited pipe and is never written to disk, argv or environment.
        const [launcher, launcherArgs] = agentProcessCommand(process.execPath, [
          ...workerArgs,
          SDK_LAUNCH_PAYLOAD_DESCRIPTOR,
        ]);
        child = spawn(launcher, launcherArgs, {
          cwd: gitWorkRoot,
          env: {
            PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
            HOME: homedir(),
            TMPDIR: tmpdir(),
            TSX_TSCONFIG_PATH: bootstrapConfig,
            TSX_DISABLE_CACHE: '1',
            ...(hostGithub ? { [HOST_GITHUB_TOKEN_TRANSFER]: hostGithub.token } : {}),
          },
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        });
        const transfer = child.stdio[3] as Writable | null;
        if (!transfer) throw new Error('SDK launch payload descriptor unavailable');
        const workerPid = child.pid;
        transfer.on('error', (cause: Error) => {
          // The worker fails closed on an incomplete payload; keep the cause visible.
          log.warn('SDK launch payload transfer failed', {
            stage: 'sdk_launch_transfer',
            code: 'sdk_launch_payload_transfer_failed',
            pid: workerPid,
            err: cause,
          });
        });
        transfer.end(JSON.stringify(payload));
        // The read projection omits this provider's own account re-allowance;
        // repository helpers never need a model account or credential store.
        const literalDenials = Object.freeze([
          ...launchDeniedRoots,
          ...homeReadDenials,
          ...repositoryCredentialFiles,
          sessions.root,
          temporary,
        ]);
        const patternDenials = Object.freeze([
          ...privateEnvironmentPatterns,
          ...repositoryCredentialDenials,
          ...sessions.legacyPatterns,
        ]);
        const originalRuntime = JSON.stringify(runtime);
        const snapshot = Object.freeze({
          kind: 'sdk-default-read-deny-only-v1' as const,
          // SRT's default-read policy, exactly as constructed above. The helper
          // omits the provider's git-template re-allow, a stricter read ceiling.
          readableRoots: Object.freeze(['/']),
          workspaceRoots: Object.freeze([] as string[]),
          deniedRoots: literalDenials,
          deniedReadPatterns: patternDenials,
          policySha256: createHash('sha256')
            .update(
              JSON.stringify({
                defaultRead: true,
                denyRead: payload.config.filesystem.denyRead,
              }),
            )
            .digest('hex'),
          assertCurrentSync() {
            if (
              readProjection !== snapshot ||
              JSON.stringify(runtimeFilesystemProtection()) !== originalRuntime
            )
              throw Error('Original SDK read projection changed');
            authority.verify();
          },
        });
        repositoryReadProjections.add(snapshot);
        if (repositoryOwner) repositoryReadOwners.set(snapshot, repositoryOwner);
        readProjection = snapshot;
      } catch (error) {
        cleanup();
        throw error;
      }
      let killed = false;
      const kill = (signal: NodeJS.Signals = 'SIGTERM') => {
        killed = true;
        if (!child.pid) return false;
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch (cause) {
          if (!(cause instanceof Error && 'code' in cause && cause.code === 'ESRCH'))
            log.warn('SDK process group termination failed', {
              stage: 'sdk_stop',
              code: 'sdk_process_termination_failed',
              pid: child.pid,
              err: cause,
            });
          return false;
        }
      };
      const abort = () => kill('SIGKILL');
      options.signal.addEventListener('abort', abort, { once: true });
      if (options.signal.aborted) abort();
      child.once('exit', () => kill('SIGKILL'));
      child.once('close', () => {
        kill('SIGKILL');
        options.signal.removeEventListener('abort', abort);
        cleanup();
      });
      // SDK protocol is confined to stdout; startup failures go to stderr.
      // Consume stderr to avoid backpressure while exposing actionable sandbox failures.
      if (!options.captureStderr)
        child.stderr.on('data', (data: Buffer) => {
          process.stderr.write(data);
        });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        get killed() {
          return killed;
        },
        get exitCode() {
          return child.exitCode;
        },
        kill,
        on: child.on.bind(child),
        once: child.once.bind(child),
        off: child.off.bind(child),
      };
    },
  };
}
