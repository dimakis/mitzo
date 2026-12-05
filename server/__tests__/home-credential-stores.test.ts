import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { sdkLaunchChild, sdkLaunchPayload } from './fixtures/sdk-launch-child.js';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonical } from '../sandbox-authority.js';
import { credentialSdkBoundary } from '../credential-sdk-boundary.js';
import { privateCodexPathSnapshot } from '../codex-private-path.js';
import {
  codexNativeExecutionPolicy,
  codexNativePermissionProfiles,
} from '../codex-native-execution-policy.js';
import { HOME_CREDENTIAL_STORES, homeCredentialStoreRoots } from '../home-credential-stores.js';
import { presentCredentialStoreDenials } from '../owned-local-codex-native-policy.js';
import { nativeGrantFence } from '../codex-native-grant-fence.js';
import { NativeApprovalRequestSchema } from '../codex-native-permission-protocol.js';
import { writeFileSync } from 'node:fs';

const mocked = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  spawn: mocked.spawn,
}));
vi.mock('@anthropic-ai/sandbox-runtime', () => ({
  SandboxManager: { checkDependencies: () => ({ errors: [], warnings: [] }) },
}));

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

function sdkPolicy(env: NodeJS.ProcessEnv, keychain: '0' | '1', writeRoots: string[] = []) {
  vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', keychain);
  const boundary = credentialSdkBoundary('darwin', writeRoots);
  expect(boundary).toBeDefined();
  boundary!.spawnClaudeCodeProcess({
    command: '/usr/bin/true',
    args: [],
    env,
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

it('native policy carries only present stores, keeps other private roots, and fits the root bound', () => {
  const home = homedir();
  const present = join(home, '.ssh');
  const presentFile = join(home, '.netrc');
  mkdirSync(present, { recursive: true });
  writeFileSync(presentFile, 'synthetic');
  const other = join(home, 'retained-private-root');
  try {
    const catalog = homeCredentialStoreRoots(home).map(canonical);
    const kept = presentCredentialStoreDenials([...catalog, canonical(other)]);
    expect(kept).toEqual(
      expect.arrayContaining([canonical(present), canonical(presentFile), canonical(other)]),
    );
    expect(kept).not.toContain(canonical(join(home, '.aws')));
    // Even with every store present, the catalog leaves most of the 256-root
    // native bound for retained private roots.
    expect(catalog.length).toBeLessThanOrEqual(96);
  } finally {
    rmSync(present, { recursive: true, force: true });
    rmSync(presentFile, { force: true });
  }
});

it('the native grant fence refuses absent stores the bounded policy omits', () => {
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
  expect(() => nativeGrantFence(request, [], [])).toThrow(/protected filesystem boundary/);
});
