import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { sdkLaunchChild, sdkLaunchPayload } from './fixtures/sdk-launch-child.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonical } from '../sandbox-authority.js';
import { credentialSdkBoundary } from '../credential-sdk-boundary.js';
import { privateCodexPathSnapshot } from '../codex-private-path.js';
import {
  codexNativeExecutionPolicy,
  codexNativePermissionProfiles,
} from '../codex-native-execution-policy.js';
import {
  HOME_CREDENTIAL_STORES,
  MAX_NATIVE_POLICY_ROOTS,
  homeCredentialStoreRoots,
  MAX_WORKSPACE_CREDENTIAL_DIRECTORIES,
  MAX_WORKSPACE_CREDENTIAL_FILES,
  repositoryCredentialFilePatterns,
  workspaceRepositoryCredentialFiles,
} from '../home-credential-stores.js';
import { deniedByReadPattern } from '../repository-read-denials.js';
import { nativeGrantFence } from '../codex-native-grant-fence.js';
import { NativeApprovalRequestSchema } from '../codex-native-permission-protocol.js';
import { existsSync } from 'node:fs';

const mocked = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('../temporary-tree-removal.js', () => import('./fixtures/in-process-tree-removal.js'));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  spawn: mocked.spawn,
}));
vi.mock('@anthropic-ai/sandbox-runtime', () => ({
  SandboxManager: { checkDependencies: () => ({ errors: [], warnings: [] }) },
}));
const boundaryWarn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) =>
      module === 'credential-sdk-boundary'
        ? { warn: boundaryWarn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }
        : actual.createLogger(module),
  };
});

// The finding that motivated this catalog (5 Dec 2026): these were listable
// from a live chat. They must stay denied on every route.
const REQUIRED = [
  '.ssh',
  '.claude-mitzo-accounts',
  '.config/gh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.config/gcloud',
  '.codex',
  '.mitzo',
  'Library/Keychains',
  '.netrc',
  '.git-credentials',
  '.zsh_history',
];

beforeEach(() => {
  resetOfflineUserEnvironment();
  vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin');
  mocked.spawn.mockReset();
  mocked.spawn.mockImplementation(() => sdkLaunchChild(99999));
  vi.spyOn(process, 'kill').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function sdkPolicy(
  env: NodeJS.ProcessEnv,
  keychain: '0' | '1',
  writeRoots: string[] = [],
  cwd?: string,
) {
  vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', keychain);
  const boundary = credentialSdkBoundary('darwin', writeRoots);
  expect(boundary).toBeDefined();
  boundary!.spawnClaudeCodeProcess({
    command: '/usr/bin/true',
    args: [],
    env,
    ...(cwd ? { cwd } : {}),
    signal: new AbortController().signal,
  });
  const payload = sdkLaunchPayload(mocked.spawn.mock.results.at(-1)!.value);
  const projection = boundary!.captureRepositoryReadProjection();
  mocked.spawn.mock.results.at(-1)!.value.emit('close', 0, null);
  return { filesystem: payload.config.filesystem, projection };
}

it('catalogs every store from the finding exactly once', () => {
  const names = HOME_CREDENTIAL_STORES.map(([name]) => name);
  expect(new Set(names).size).toBe(names.length);
  expect(names).toEqual(expect.arrayContaining(REQUIRED));
});

it.each(['0', '1'] as const)(
  'SDK chat sandbox (Keychain %s) denies read and list of every home store except its own account',
  (keychain) => {
    const accounts = join(homedir(), '.claude-mitzo-accounts');
    const own = join(accounts, 'claude-own');
    mkdirSync(own, { recursive: true });
    const authority = join(homedir(), 'selected-authority');
    mkdirSync(authority, { recursive: true });
    try {
      const { filesystem, projection } = sdkPolicy(
        { CLAUDE_CONFIG_DIR: own },
        keychain,
        keychain === '0' ? [authority] : [],
      );
      const stores = homeCredentialStoreRoots(homedir()).map(canonical);
      // SRT emits each literal denyRead as a subtree deny: the entry itself
      // (directory listing) and every descendant (file contents).
      expect(filesystem.denyRead).toEqual(expect.arrayContaining(stores));
      expect(projection.deniedRoots).toEqual(expect.arrayContaining(stores));
      // Only the selected account is re-allowed; sibling accounts stay denied.
      expect(filesystem.allowRead).toContain(canonical(own));
      expect(filesystem.allowRead).not.toContain(canonical(accounts));
      expect(
        filesystem.allowRead!.filter((path) => path.startsWith(canonical(homedir()) + '/')),
      ).toEqual([canonical(own)]);
      // The writable account keeps its store writable; every other store is
      // explicitly write-denied as well as outside allowWrite.
      expect(filesystem.allowWrite).toContain(canonical(own));
      expect(filesystem.denyWrite).not.toContain(canonical(accounts));
      expect(filesystem.denyWrite).toContain(canonical(join(homedir(), '.ssh')));
      expect(filesystem.denyWrite).toContain(canonical(join(homedir(), '.config', 'gh')));
    } finally {
      rmSync(accounts, { recursive: true, force: true });
      rmSync(authority, { recursive: true, force: true });
    }
  },
);

it.each(['0', '1'] as const)(
  'SDK chat sandbox (Keychain %s) denies repository .env files, even in its own workspace',
  (keychain) => {
    // A local/primary chat rooted in the repository whose .env holds a token.
    // One workspace per case: the diagnostic is reported once per process.
    const workspace = join(homedir(), 'projects', `centaur-${keychain}`);
    for (const name of [
      '.env',
      '.env.local',
      '.envrc',
      'README.md',
      'frontend/.env',
      'deep/a/.env',
    ]) {
      mkdirSync(dirname(join(workspace, name)), { recursive: true });
      writeFileSync(join(workspace, name), 'synthetic');
    }
    const authority = join(homedir(), 'selected-authority');
    mkdirSync(authority, { recursive: true });
    try {
      const { filesystem, projection } = sdkPolicy(
        {},
        keychain,
        keychain === '0' ? [authority] : [],
        workspace,
      );
      const patterns = repositoryCredentialFilePatterns(canonical(homedir()));
      expect(filesystem.denyRead).toEqual(expect.arrayContaining(patterns));
      expect(filesystem.denyWrite).toEqual(expect.arrayContaining(patterns));
      expect(projection.deniedReadPatterns).toEqual(expect.arrayContaining(patterns));
      // No re-allowance opens a matched file: the workspace is writable and
      // default-readable, but nothing in allowRead falls under the patterns.
      expect(filesystem.allowWrite).toContain(canonical(workspace));
      const denied = (path: string) =>
        patterns.some((pattern) => deniedByReadPattern(pattern, path));
      expect(filesystem.allowRead!.filter(denied)).toEqual([]);
      expect(denied(join(canonical(workspace), '.env'))).toBe(true);
      expect(denied(join(canonical(workspace), 'README.md'))).toBe(false);
      // Existing matches inside the writable workspace are also literal
      // denials, so the sandbox refuses to rename their parent directories
      // (mv frontend a/b/) below the pattern depth. Depth 4 is not matched.
      const literals = ['.env', '.env.local', 'frontend/.env'].map((name) =>
        join(canonical(workspace), name),
      );
      for (const list of [filesystem.denyRead, filesystem.denyWrite, projection.deniedRoots])
        expect(list).toEqual(expect.arrayContaining(literals));
      expect(filesystem.denyRead).not.toContain(join(canonical(workspace), 'deep/a/.env'));
      // Sanitized, workspace-relative paths only, once per workspace.
      expect(boundaryWarn).toHaveBeenCalledWith(
        'SDK sandbox denies repository credential files in its workspace',
        {
          stage: 'sdk_launch',
          code: 'sdk_workspace_credential_files_denied',
          workspace: canonical(workspace),
          files: ['.env', '.env.local', 'frontend/.env'],
        },
      );
      const reports = boundaryWarn.mock.calls.filter(
        ([, fields]) => fields?.code === 'sdk_workspace_credential_files_denied',
      ).length;
      sdkPolicy({}, keychain, keychain === '0' ? [authority] : [], workspace);
      expect(
        boundaryWarn.mock.calls.filter(
          ([, fields]) => fields?.code === 'sdk_workspace_credential_files_denied',
        ),
      ).toHaveLength(reports);
    } finally {
      rmSync(join(homedir(), 'projects'), { recursive: true, force: true });
      rmSync(authority, { recursive: true, force: true });
    }
  },
);

it('scans a workspace only within the pattern depth, skips stores and stops at its bounds', () => {
  const home = canonical(homedir());
  const repository = join(home, 'projects', 'scan-repo');
  const task = join(home, 'redhat', 'mgmt', '.claude', 'repository-tasks', 't1');
  for (const file of [join(repository, 'app', '.env.ios'), join(task, '.env')]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'synthetic');
  }
  try {
    // Deep task checkouts and paths outside home are never scanned.
    const none = { files: [], complete: true };
    expect(workspaceRepositoryCredentialFiles(home, task)).toEqual(none);
    expect(workspaceRepositoryCredentialFiles(home, '/usr')).toEqual(none);
    expect(workspaceRepositoryCredentialFiles(home, repository)).toEqual({
      files: [join(repository, 'app', '.env.ios')],
      complete: true,
    });
    const app = join(repository, 'app');
    expect(workspaceRepositoryCredentialFiles(home, repository, (path) => path === app)).toEqual(
      none,
    );
    // Past the file bound the scan keeps what it found and says so.
    for (let index = 0; index < MAX_WORKSPACE_CREDENTIAL_FILES; index++)
      writeFileSync(join(repository, `.env.${index}`), 'synthetic');
    const bounded = workspaceRepositoryCredentialFiles(home, repository);
    expect(bounded.complete).toBe(false);
    expect(bounded.files).toHaveLength(MAX_WORKSPACE_CREDENTIAL_FILES);
  } finally {
    rmSync(join(home, 'projects'), { recursive: true, force: true });
    rmSync(join(home, 'redhat'), { recursive: true, force: true });
  }
});

it('never walks a default ~/.claude account and degrades, not refuses, a shallow workspace', () => {
  // Vertex launches without CLAUDE_CONFIG_DIR write to ~/.claude, whose
  // per-project and per-session folders grow without bound on a real Mac.
  const home = canonical(homedir());
  const sessions = join(home, '.claude', 'projects');
  const shallow = join(home, 'shallow-workspace');
  for (let index = 0; index <= MAX_WORKSPACE_CREDENTIAL_DIRECTORIES; index++) {
    mkdirSync(join(sessions, `p${index}`), { recursive: true });
    mkdirSync(join(shallow, `d${index}`), { recursive: true });
  }
  writeFileSync(join(sessions, 'p0', '.env'), 'synthetic');
  try {
    const { filesystem } = sdkPolicy({}, '1', [], shallow);
    expect(filesystem.allowWrite).toContain(join(home, '.claude'));
    expect(filesystem.denyRead).not.toContain(join(sessions, 'p0', '.env'));
    // The read denial never depends on the scan.
    expect(filesystem.denyRead).toEqual(
      expect.arrayContaining(repositoryCredentialFilePatterns(home)),
    );
    expect(boundaryWarn).toHaveBeenCalledWith(
      'SDK workspace credential rename protection is partial',
      {
        stage: 'sdk_launch',
        code: 'sdk_workspace_credential_scan_partial',
        workspace: shallow,
        complete: false,
        unprotected: 0,
      },
    );
  } finally {
    rmSync(join(home, '.claude'), { recursive: true, force: true });
    rmSync(shallow, { recursive: true, force: true });
  }
});

it('denies relocated account and Codex stores on both routes, re-allowing only the own account', () => {
  const relocated = join(homedir(), 'relocated-operator-stores');
  const accounts = join(relocated, 'claude-accounts');
  const own = join(accounts, 'claude-own');
  const codexHome = join(relocated, 'codex-home');
  const codexPrivate = join(relocated, 'codex-private');
  for (const path of [own, join(accounts, 'claude-other'), codexHome, codexPrivate])
    mkdirSync(path, { recursive: true });
  vi.stubEnv('MITZO_CLAUDE_ACCOUNTS_DIR', accounts);
  vi.stubEnv('CODEX_HOME', codexHome);
  vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', codexPrivate);
  try {
    const { filesystem, projection } = sdkPolicy({ CLAUDE_CONFIG_DIR: own }, '1');
    for (const store of [accounts, codexHome, codexPrivate].map(canonical)) {
      expect(filesystem.denyRead).toContain(store);
      expect(projection.deniedRoots).toContain(store);
    }
    expect(filesystem.allowRead).toContain(canonical(own));
    expect(filesystem.allowRead).not.toContain(canonical(accounts));
    expect(filesystem.allowRead).not.toContain(canonical(join(accounts, 'claude-other')));
    const snapshot = privateCodexPathSnapshot();
    for (const path of [join(accounts, 'claude-other', 'x'), join(codexHome, 'auth.json')])
      expect(snapshot.isPrivate(path)).toBe(true);
    expect(snapshot.isPrivate(join(codexPrivate, 'x'))).toBe(true);
  } finally {
    rmSync(relocated, { recursive: true, force: true });
  }
});

it('re-allows a Vertex provider only its own credential file and default config', () => {
  const adc = join(homedir(), '.config', 'gcloud', 'application_default_credentials.json');
  const { filesystem } = sdkPolicy({ GOOGLE_APPLICATION_CREDENTIALS: adc }, '1');
  expect(filesystem.denyRead).toContain(canonical(join(homedir(), '.config', 'gcloud')));
  expect(filesystem.allowRead).toEqual(
    expect.arrayContaining([
      canonical(adc),
      canonical(join(homedir(), '.claude')),
      canonical(join(homedir(), '.claude.json')),
    ]),
  );
  expect(filesystem.allowRead).not.toContain(canonical(join(homedir(), '.config', 'gcloud')));
  expect(filesystem.allowRead).not.toContain(canonical(join(homedir(), '.ssh')));
});

it('Codex native profiles and TaskExecution roots deny every home store, including gh', () => {
  const snapshot = privateCodexPathSnapshot();
  const workspace = join(homedir(), 'work');
  mkdirSync(workspace, { recursive: true });
  try {
    for (const store of homeCredentialStoreRoots(homedir())) {
      expect(snapshot.isPrivate(store)).toBe(true);
      expect(snapshot.isPrivate(join(store, 'mitzo-canary'))).toBe(true);
    }
    expect(snapshot.isPrivate(join(workspace, 'file'))).toBe(false);
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'home-credential-stores',
      mode: 'agent',
      cwd: workspace,
      readableRoots: ['/'],
      writableRoots: [workspace],
      deniedRoots: snapshot.roots,
    });
    const filesystem = codexNativePermissionProfiles(policy).permissions['mitzo-native-agent']
      .filesystem as Record<string, unknown>;
    for (const store of homeCredentialStoreRoots(homedir()).map(canonical)) {
      expect(filesystem[store]).toBe('deny');
      expect(filesystem[`${store.replace(/[\\*?[\]{}]/g, '\\$&')}{,/**}`]).toBe('deny');
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('every native policy carries the full stable catalog within the shared root bound', () => {
  const home = homedir();
  const workspace = join(home, 'bounded-work');
  mkdirSync(workspace, { recursive: true });
  try {
    // Absent stores stay denied: the profile must not change when a store
    // appears mid-turn, and nothing is readable in the meantime.
    expect(existsSync(join(home, '.aws'))).toBe(false);
    const catalog = homeCredentialStoreRoots(home).map(canonical);
    // A long-lived process with many retained private roots still fits.
    const retained = Array.from({ length: 256 }, (_, index) =>
      canonical(join(home, 'retained', String(index))),
    );
    const policy = codexNativeExecutionPolicy({
      bindingRevision: 'bounded',
      mode: 'agent',
      cwd: workspace,
      readableRoots: ['/'],
      writableRoots: [workspace],
      deniedRoots: [...catalog, ...retained],
    });
    expect(policy.deniedRoots).toEqual(expect.arrayContaining(catalog));
    expect(policy.deniedRoots.length).toBeLessThanOrEqual(MAX_NATIVE_POLICY_ROOTS);
    // Beyond the bound, composition refuses explicitly instead of trimming.
    expect(() =>
      codexNativeExecutionPolicy({
        bindingRevision: 'oversized',
        mode: 'agent',
        cwd: workspace,
        readableRoots: ['/'],
        writableRoots: [workspace],
        deniedRoots: Array.from({ length: MAX_NATIVE_POLICY_ROOTS + 1 }, (_, index) =>
          canonical(join(home, 'oversized', String(index))),
        ),
      }),
    ).toThrow(/exceeds its root bound/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('the native grant fence refuses absent credential stores from the composed policy', () => {
  const absent = join(homedir(), '.aws');
  rmSync(absent, { recursive: true, force: true });
  const request = NativeApprovalRequestSchema.parse({
    method: 'item/commandExecution/requestApproval',
    id: 'absent-store',
    params: {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      startedAtMs: Date.now(),
      kind: 'command',
      environmentId: 'local',
      command: 'aws sts get-caller-identity',
      additionalPermissions: { network: null, fileSystem: { read: [absent], write: null } },
    },
  });
  expect(() => nativeGrantFence(request, privateCodexPathSnapshot().roots, [])).toThrow(
    /protected filesystem boundary/,
  );
});
