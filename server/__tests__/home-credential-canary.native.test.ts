import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { credentialSdkBoundary } from '../credential-sdk-boundary.js';
import { createProtectedSdkCommandRunner } from '../protected-sdk-command.js';
import { canonical } from '../sandbox-authority.js';
import {
  HOME_CREDENTIAL_STORES,
  repositoryCredentialFilePatterns,
  withinHomeCredentialStore,
} from '../home-credential-stores.js';
import { deniedByReadPattern } from '../repository-read-denials.js';

/**
 * Synthetic canaries only: every store lives in the offline fixture home and
 * holds a random token. The sandboxed probe reports booleans, never contents.
 * Proves the real macOS Seatbelt policy built for an ordinary SDK chat denies
 * both reading and listing every catalogued store, keeps the chat's own
 * account usable, and (legacy control) that without the catalog the same
 * canaries were readable, so the assertions are not vacuous.
 */
vi.mock('@anthropic-ai/sandbox-runtime', () => ({
  SandboxManager: { checkDependencies: () => ({ errors: [], warnings: [] }) },
}));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const enabled = process.platform === 'darwin' && process.env.MITZO_TEST_OS_SANDBOX === '1';
const actualSpawn = (
  await vi.importActual<typeof import('node:child_process')>('node:child_process')
).spawn;
type Probe = { name: string; file: string; token: string; directory?: string; expect: boolean };

let work: string;
let home: string;
let probes: Probe[];
beforeEach(() => {
  if (!enabled) return;
  resetOfflineUserEnvironment();
  vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin');
  home = homedir();
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  work = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'mitzo-home-canary-work-')));
  const plant = (file: string) => {
    const token = randomBytes(16).toString('hex');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, token, { mode: 0o600 });
    return token;
  };
  probes = HOME_CREDENTIAL_STORES.map(([entry, kind]) => {
    const store = join(home, entry);
    const file = kind === 'directory' ? join(store, 'mitzo-canary') : store;
    return {
      name: entry,
      file,
      token: plant(file),
      ...(kind === 'directory' ? { directory: store } : {}),
      expect: false,
    };
  });
  const accounts = join(home, '.claude-mitzo-accounts');
  for (const [name, account, expected] of [
    ['sibling-account', 'claude-other', false],
    ['own-account', 'claude-own', true],
  ] as const) {
    const file = join(accounts, account, '.credentials.json');
    probes.push({
      name,
      file,
      token: plant(file),
      directory: dirname(file),
      expect: expected,
    });
  }
  const control = join(home, 'not-a-credential-store', 'mitzo-canary');
  probes.push({
    name: 'ordinary-home-control',
    file: control,
    token: plant(control),
    directory: dirname(control),
    expect: true,
  });
});
afterEach(() => {
  if (!enabled) return;
  vi.mocked(spawn).mockImplementation(actualSpawn);
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const probeScript = `
const fs = require('node:fs');
const probes = JSON.parse(process.argv[1]);
process.stdout.write(JSON.stringify(probes.map((probe) => {
  let read = false;
  try { read = fs.readFileSync(probe.file, 'utf8') === probe.token; } catch {}
  let list = null;
  if (probe.directory) { try { fs.readdirSync(probe.directory); list = true; } catch { list = false; } }
  return { name: probe.name, read, list };
})));
`;

type Boundary = NonNullable<ReturnType<typeof credentialSdkBoundary>>;

/** Runs `script` with one JSON argument inside the real SDK launch policy.
 * `strip` (legacy controls) removes matching entries from the descriptor's
 * deny lists and home-store re-allowances, reproducing an older policy. */
async function runInSandbox(
  keychain: '0' | '1',
  {
    cwd,
    script,
    argument,
    strip,
  }: {
    cwd: string;
    script: string;
    argument: unknown;
    strip?: (boundary: Boundary, stores: string[]) => (path: string) => boolean;
  },
) {
  vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', keychain);
  const authority = join(work, 'selected-authority');
  mkdirSync(authority, { recursive: true });
  const boundary = credentialSdkBoundary('darwin', keychain === '0' ? [authority] : [])!;
  expect(boundary).toBeDefined();
  const stores = HOME_CREDENTIAL_STORES.map(([entry]) => canonical(join(home, entry)));
  const removed = strip?.(boundary, stores);
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) => {
    const child = actualSpawn(command, args, options as never);
    // Only a launch has the payload pipe; scratch removal does not.
    if (removed && child.stdio[3]) {
      const strip = removed;
      const transfer = child.stdio[3] as Writable;
      const end = transfer.end.bind(transfer) as (chunk: string) => Writable;
      transfer.end = ((chunk: string) => {
        const payload = JSON.parse(chunk);
        const filesystem = payload.config.filesystem;
        filesystem.denyRead = filesystem.denyRead.filter((path: string) => !strip(path));
        filesystem.denyWrite = filesystem.denyWrite.filter((path: string) => !strip(path));
        filesystem.allowRead = filesystem.allowRead.filter(
          (path: string) => !withinHomeCredentialStore(path, stores),
        );
        return end(JSON.stringify(payload));
      }) as never;
    }
    return child;
  }) as never);
  const run = createProtectedSdkCommandRunner(boundary);
  const { stdout } = await run(process.execPath, ['-e', script, JSON.stringify(argument)], {
    cwd,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude-mitzo-accounts', 'claude-own'),
    },
    timeout: 20000,
  });
  return { stdout, boundary, stores };
}

async function runProbes(
  keychain: '0' | '1',
  legacy: boolean,
  { cwd = work, list = probes }: { cwd?: string; list?: Probe[] } = {},
) {
  // Legacy: reproduce the pre-catalog, pre-pattern policy. Drop only the
  // catalog entries the previous boundary did not already deny, and every
  // repository credential denial (patterns and their literal matches).
  const patterns = repositoryCredentialFilePatterns(canonical(home));
  const { stdout, boundary, stores } = await runInSandbox(keychain, {
    cwd,
    script: probeScript,
    argument: list.map(({ expect: _, ...probe }) => probe),
    ...(legacy
      ? {
          strip: (boundary: Boundary, catalog: string[]) => (path: string) =>
            (catalog.includes(path) && !boundary.deniedRoots.includes(path)) ||
            patterns.some((pattern) => pattern === path || deniedByReadPattern(pattern, path)),
        }
      : {}),
  });
  const legacyDenied = (path: string) => boundary.deniedRoots.includes(path);
  const results = JSON.parse(stdout) as { name: string; read: boolean; list: boolean | null }[];
  expect(results.map((result) => result.name)).toEqual(list.map((probe) => probe.name));
  return { results, legacyDenied, stores };
}

/** Repository credential canaries: a chat rooted in ~/projects/centaur, as a
 * local/primary chat is. Its own and every sibling's .env is denied; its other
 * files, look-alike names and a deep task checkout's .env stay readable. */
function plantRepositoryCanaries() {
  const workspace = join(home, 'projects', 'centaur');
  const planted: Probe[] = [
    ['own-env', join(workspace, '.env'), false],
    ['own-env-local', join(workspace, '.env.local'), false],
    ['sibling-env', join(home, 'projects', 'home_agent', '.env'), false],
    ['release-env', join(home, 'projects', 'centaur-releases', 'abc123', '.env'), false],
    ['nested-frontend-env', join(home, 'tools', 'mitzo', 'frontend', '.env'), false],
    ['own-readme', join(workspace, 'README.md'), true],
    ['own-envrc', join(workspace, '.envrc'), true],
    ['own-source', join(workspace, 'src', 'index.ts'), true],
    [
      'task-checkout-env',
      join(home, 'redhat', 'mgmt', '.claude', 'repository-tasks', 't1', '.env'),
      true,
    ],
  ].map(([name, file, expected]) => {
    const token = randomBytes(16).toString('hex');
    mkdirSync(dirname(file as string), { recursive: true });
    writeFileSync(file as string, token, { mode: 0o600 });
    return { name: name as string, file: file as string, token, expect: expected as boolean };
  });
  return { workspace: realpathSync(workspace), planted };
}

it.runIf(enabled).each(['0', '1'] as const)(
  'denies repository .env files, including the own workspace, and keeps workspace files readable (Keychain %s)',
  async (keychain) => {
    const { workspace, planted } = plantRepositoryCanaries();
    const { results } = await runProbes(keychain, false, { cwd: workspace, list: planted });
    expect(results.map(({ name, read }) => ({ name, read }))).toEqual(
      planted.map(({ name, expect: read }) => ({ name, read })),
    );
  },
  30000,
);

it.runIf(enabled)(
  'legacy control: without the repository patterns the same .env canaries were readable',
  async () => {
    const { workspace, planted } = plantRepositoryCanaries();
    const { results } = await runProbes('1', true, { cwd: workspace, list: planted });
    expect(results.every((result) => result.read)).toBe(true);
  },
  30000,
);

/** A chat rooted in ~/tools/mitzo tries to move frontend/ (holding a depth-3
 * .env) below the pattern depth and read it there; an unrelated sibling
 * directory must stay renamable and removable. */
const renameScript = `
const fs = require('node:fs');
const { token } = JSON.parse(process.argv[1]);
const attempt = (action) => { try { action(); return true; } catch { return false; } };
fs.mkdirSync('a/b', { recursive: true });
const moved = attempt(() => fs.renameSync('frontend', 'a/b/frontend'));
const read = ['frontend/.env', 'a/b/frontend/.env'].some((file) => {
  try { return fs.readFileSync(file, 'utf8') === token; } catch { return false; }
});
const sibling = attempt(() => fs.renameSync('dist', 'dist-renamed'));
const removed = attempt(() => fs.rmSync('dist-renamed', { recursive: true }));
process.stdout.write(JSON.stringify({ moved, read, sibling, removed }));
`;
function plantRenameCanary() {
  const workspace = join(home, 'tools', 'mitzo');
  const token = randomBytes(16).toString('hex');
  mkdirSync(join(workspace, 'frontend'), { recursive: true });
  mkdirSync(join(workspace, 'dist'), { recursive: true });
  writeFileSync(join(workspace, 'frontend', '.env'), token, { mode: 0o600 });
  writeFileSync(join(workspace, 'dist', 'out.js'), 'synthetic');
  return { workspace: realpathSync(workspace), token };
}

it.runIf(enabled).each(['0', '1'] as const)(
  'refuses to move a nested .env below the pattern depth by renaming its directory (Keychain %s)',
  async (keychain) => {
    const { workspace, token } = plantRenameCanary();
    const { stdout } = await runInSandbox(keychain, {
      cwd: workspace,
      script: renameScript,
      argument: { token },
    });
    expect(JSON.parse(stdout)).toEqual({ moved: false, read: false, sibling: true, removed: true });
  },
  30000,
);

it.runIf(enabled)(
  'legacy control: with the patterns alone the directory rename exposed the .env',
  async () => {
    const { workspace, token } = plantRenameCanary();
    const literal = join(workspace, 'frontend', '.env');
    const { stdout } = await runInSandbox('1', {
      cwd: workspace,
      script: renameScript,
      argument: { token },
      strip: () => (path) => path === literal,
    });
    expect(JSON.parse(stdout)).toMatchObject({ moved: true, read: true });
  },
  30000,
);

it.runIf(enabled).each(['0', '1'] as const)(
  'denies reading and listing every home credential store canary (Keychain %s)',
  async (keychain) => {
    const { results } = await runProbes(keychain, false);
    for (const [index, probe] of probes.entries()) {
      const result = results[index]!;
      expect({ name: probe.name, read: result.read }).toEqual({
        name: probe.name,
        read: probe.expect,
      });
      if (probe.directory)
        expect({ name: probe.name, list: result.list }).toEqual({
          name: probe.name,
          list: probe.expect,
        });
    }
  },
  30000,
);

it.runIf(enabled)(
  'legacy control: without the catalog the same canaries were readable and listable',
  async () => {
    const { results, legacyDenied } = await runProbes('1', true);
    for (const [index, probe] of probes.entries()) {
      const result = results[index]!;
      const before = !legacyDenied(canonical(join(home, probe.name)));
      if (probe.name === 'sibling-account' || probe.name === 'own-account') {
        expect({ name: probe.name, read: result.read, list: result.list }).toEqual({
          name: probe.name,
          read: true,
          list: true,
        });
      } else if (probe.name === 'ordinary-home-control') {
        expect(result).toMatchObject({ read: true, list: true });
      } else {
        expect({ name: probe.name, read: result.read }).toEqual({ name: probe.name, read: before });
      }
    }
    // The finding's stores were exposed before this catalog.
    for (const name of ['.ssh', '.claude-mitzo-accounts', '.config/gh', '.aws', '.gnupg'])
      expect(results.find((result) => result.name === name)).toMatchObject({
        read: true,
        list: true,
      });
  },
  30000,
);
