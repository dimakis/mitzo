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

async function runProbes(
  keychain: '0' | '1',
  legacy: boolean,
  { cwd = work, list = probes }: { cwd?: string; list?: Probe[] } = {},
) {
  vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', keychain);
  const authority = join(work, 'selected-authority');
  mkdirSync(authority, { recursive: true });
  const boundary = credentialSdkBoundary('darwin', keychain === '0' ? [authority] : [])!;
  expect(boundary).toBeDefined();
  const stores = HOME_CREDENTIAL_STORES.map(([entry]) => canonical(join(home, entry)));
  const legacyDenied = (path: string) => boundary.deniedRoots.includes(path);
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) => {
    const child = actualSpawn(command, args, options as never);
    if (legacy) {
      // Reproduce the pre-catalog policy on the launch descriptor: drop only
      // the catalog entries the previous boundary did not already deny.
      const transfer = child.stdio[3] as Writable;
      const end = transfer.end.bind(transfer) as (chunk: string) => Writable;
      transfer.end = ((chunk: string) => {
        const payload = JSON.parse(chunk);
        const filesystem = payload.config.filesystem;
        const patterns = repositoryCredentialFilePatterns(canonical(home));
        const keep = (path: string) =>
          (!stores.includes(path) || legacyDenied(path)) && !patterns.includes(path);
        filesystem.denyRead = filesystem.denyRead.filter(keep);
        filesystem.denyWrite = filesystem.denyWrite.filter(keep);
        filesystem.allowRead = filesystem.allowRead.filter(
          (path: string) => !withinHomeCredentialStore(path, stores),
        );
        return end(JSON.stringify(payload));
      }) as never;
    }
    return child;
  }) as never);
  const run = createProtectedSdkCommandRunner(boundary);
  const { stdout } = await run(
    process.execPath,
    ['-e', probeScript, JSON.stringify(list.map(({ expect: _, ...probe }) => probe))],
    {
      cwd,
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude-mitzo-accounts', 'claude-own'),
      },
      timeout: 20000,
    },
  );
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
