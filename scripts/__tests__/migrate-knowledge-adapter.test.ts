import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  childEnv,
  migrateKnowledgeAdapter,
  type MigrationPin,
} from '../migrate-knowledge-adapter.mjs';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=test',
      '-c',
      'commit.gpgsign=false',
    ].concat(args),
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}
function hasCommit(repo: string, commit: string) {
  try {
    git(repo, 'cat-file', '-e', `${commit}^{commit}`);
    return true;
  } catch {
    return false;
  }
}
/** Content and mode digest of a whole tree: proves the live state is untouched. */
function treeDigest(root: string) {
  const hash = createHash('sha256');
  const walk = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stat = statSync(path);
      hash.update(`${relative(root, path)}\0${stat.mode}\0`);
      if (stat.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(root);
  return hash.digest('hex');
}

// Stands in for the release interpreter: it records how the candidate check ran
// and writes into whatever state root its configuration names, exactly as the
// MGMT adapter does, so a non-isolated check would change the live digest.
const fakeAdapter = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
fs.mkdirSync(path.join(config.root, 'publications'), { recursive: true });
fs.writeFileSync(path.join(config.root, 'state.json'), 'candidate');
fs.writeFileSync(path.join(config.root, 'publications', 'candidate.txt'), 'candidate');
fs.appendFileSync(process.env.FAKE_ADAPTER_LOG, JSON.stringify({ cwd: process.cwd(), args, config }) + '\\n');
const current = (process.env.FAKE_ADAPTER_STATUS || 'current') === 'current';
console.log(JSON.stringify(current
  ? { status: 'current', publishedCommit: 'c'.repeat(40), receipt: { builderCommit: config.builderCommit } }
  : { status: 'blocked', lastError: 'publication failed: stage=builder exit_status=2' }));
process.exit(current ? 0 : 1);
`;

function fixture(options: { stateInPrivateRoot?: string } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'mitzo-adapter-migration-'));
  directories.push(top);
  // Mitzo source: the enrolled builder commit is not the branch tip.
  const mitzo = join(top, 'mitzo-src');
  mkdirSync(mitzo);
  git(mitzo, 'init', '-q', '-b', 'main');
  git(mitzo, 'commit', '-q', '--allow-empty', '-m', 'builder');
  const builderCommit = git(mitzo, 'rev-parse', 'HEAD');
  git(mitzo, 'commit', '-q', '--allow-empty', '-m', 'later');
  // The enrolled builder lives in a release directory, as on the host.
  const oldBuilder = join(top, 'mitzo-releases', 'knowledge-builder-old');
  git(top, 'clone', '-q', '--bare', mitzo, oldBuilder);
  // MGMT source: the enrolled release is an older accepted commit and the
  // repository pin a newer one, both on main.
  const mgmt = join(top, 'mgmt-src');
  mkdirSync(mgmt);
  git(mgmt, 'init', '-q', '-b', 'main');
  writeFileSync(join(mgmt, '.gitignore'), '.venv/\n');
  git(mgmt, 'add', '.gitignore');
  git(mgmt, 'commit', '-q', '-m', 'enrolled adapter');
  const oldReleaseCommit = git(mgmt, 'rev-parse', 'HEAD');
  git(mgmt, 'commit', '-q', '--allow-empty', '-m', 'adapter');
  const mgmtCommit = git(mgmt, 'rev-parse', 'HEAD');
  const privateRoot = join(top, 'private', 'knowledge');
  // Live adapter state and publications, private as Mitzo requires.
  const liveRoot = options.stateInPrivateRoot
    ? join(privateRoot, options.stateInPrivateRoot)
    : join(top, 'live-state');
  mkdirSync(join(liveRoot, 'publications'), { recursive: true, mode: 0o700 });
  writeFileSync(join(liveRoot, 'state.json'), '{"status":"current"}');
  writeFileSync(join(liveRoot, 'publications', 'bundle.txt'), 'verified bundle');
  const configDir = join(top, 'config');
  mkdirSync(configDir);
  const adapterPath = join(configDir, 'adapter.json');
  const adapterText = `${JSON.stringify(
    {
      sourceUrl: 'https://github.com/dimakis/mgmt.git',
      root: liveRoot,
      mitzoRepo: oldBuilder,
      builderCommit,
    },
    null,
    2,
  )}\n`;
  writeFileSync(adapterPath, adapterText, { mode: 0o600 });
  const storePath = join(configDir, 'knowledge-store.json');
  const storeText = `${JSON.stringify(
    {
      defaultStore: 'shared',
      stores: [
        {
          id: 'shared',
          publisherUrl: 'http://127.0.0.1:8643',
          publisherConfig: join(configDir, 'publisher.json'),
          adapter: {
            kind: 'mgmt-v1',
            release: join(top, 'old-adapter-release'),
            releaseCommit: oldReleaseCommit,
            python: join(top, 'old-adapter-release', '.venv', 'bin', 'python'),
            config: adapterPath,
          },
        },
      ],
    },
    null,
    2,
  )}\n`;
  writeFileSync(storePath, storeText, { mode: 0o600 });
  const log = join(top, 'adapter-calls.jsonl');
  writeFileSync(log, '');
  const pin: MigrationPin = {
    mgmtCommit,
    mgmtSourceUrl: mgmt,
    // Unreachable unless a test supplies a source: the old builder is preferred.
    builderSourceUrl: join(top, 'no-such-remote.git'),
  };
  const sync = async (release: string) => {
    mkdirSync(join(release, '.venv', 'bin'), { recursive: true });
    writeFileSync(join(release, '.venv', 'bin', 'python'), fakeAdapter, { mode: 0o755 });
  };
  const env = { ...process.env, FAKE_ADAPTER_LOG: log } as Record<string, string>;
  const liveDigest = treeDigest(liveRoot);
  const calls = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            cwd: string;
            args: string[];
            config: { root: string; mitzoRepo: string; builderSourceUrl?: string };
          },
      );
  const leftovers = () =>
    existsSync(privateRoot) ? readdirSync(privateRoot).filter((name) => name.startsWith('.')) : [];
  const backups = () => readdirSync(configDir).filter((name) => name.includes('.bak-'));
  return {
    top,
    mitzo,
    oldBuilder,
    mgmt,
    builderCommit,
    mgmtCommit,
    oldReleaseCommit,
    configDir,
    liveRoot,
    liveDigest,
    adapterPath,
    adapterText,
    storePath,
    storeText,
    privateRoot,
    pin,
    sync,
    env,
    calls,
    leftovers,
    backups,
    run: (overrides: Partial<Parameters<typeof migrateKnowledgeAdapter>[0]> = {}) =>
      migrateKnowledgeAdapter({
        storeConfigPath: storePath,
        pin,
        privateRoot,
        env,
        sync,
        ...overrides,
      }),
  };
}

function expectLiveUntouched(f: ReturnType<typeof fixture>) {
  expect(readFileSync(f.adapterPath, 'utf8')).toBe(f.adapterText);
  expect(readFileSync(f.storePath, 'utf8')).toBe(f.storeText);
  expect(treeDigest(f.liveRoot)).toBe(f.liveDigest);
  expect(f.leftovers()).toEqual([]);
}

it('skips hosts without knowledge enrollment', async () => {
  const f = fixture();
  await expect(f.run({ storeConfigPath: undefined })).resolves.toEqual({
    status: 'pass',
    state: 'unenrolled',
  });
  expectLiveUntouched(f);
});

it('moves the builder, enables its source and repins the release after an isolated check', async () => {
  const f = fixture();
  await expect(f.run()).resolves.toEqual({ status: 'pass', state: 'migrated' });

  const root = realpathSync(f.privateRoot);
  const builder = join(root, `knowledge-builder-${f.builderCommit.slice(0, 12)}.git`);
  const release = join(root, `mgmt-adapter-${f.mgmtCommit.slice(0, 12)}`);
  expect(hasCommit(builder, f.builderCommit)).toBe(true);
  expect(statSync(builder).mode & 0o077).toBe(0);
  expect(git(release, 'rev-parse', 'HEAD')).toBe(f.mgmtCommit);

  const adapter = JSON.parse(readFileSync(f.adapterPath, 'utf8'));
  expect(adapter).toEqual({
    ...JSON.parse(f.adapterText),
    mitzoRepo: builder,
    builderSourceUrl: f.pin.builderSourceUrl,
  });
  expect(statSync(f.adapterPath).mode & 0o777).toBe(0o600);
  const store = JSON.parse(readFileSync(f.storePath, 'utf8'));
  expect(store.stores[0].adapter).toEqual({
    ...JSON.parse(f.storeText).stores[0].adapter,
    release,
    releaseCommit: f.mgmtCommit,
    python: join(release, '.venv', 'bin', 'python'),
  });
  // Backups keep the exact previous bytes; the old builder stays in place.
  const backups = f.backups();
  expect(backups).toHaveLength(2);
  const backupText = (name: string) =>
    readFileSync(
      join(
        f.top,
        'config',
        backups.find((b) => b.startsWith(name))!,
      ),
      'utf8',
    );
  expect(backupText('adapter.json')).toBe(f.adapterText);
  expect(backupText('knowledge-store.json')).toBe(f.storeText);
  expect(hasCommit(f.oldBuilder, f.builderCommit)).toBe(true);

  // The candidate ran from the new release against its own temporary state only.
  const [call] = f.calls();
  expect(f.calls()).toHaveLength(1);
  expect(realpathSync(call.cwd)).toBe(release);
  expect(call.args).toEqual([
    '-m',
    'mgmt_lib.knowledge_publication',
    '--config',
    expect.any(String),
    '--once',
  ]);
  expect(call.config.root.startsWith(`${root}/.verify-`)).toBe(true);
  expect(call.config.mitzoRepo).toBe(builder);
  expect(call.config.builderSourceUrl).toBe(f.pin.builderSourceUrl);
  expect(treeDigest(f.liveRoot)).toBe(f.liveDigest);
  expect(f.leftovers()).toEqual([]);
});

it('is a no-op once migrated', async () => {
  const f = fixture();
  await f.run();
  const adapter = readFileSync(f.adapterPath, 'utf8');
  const store = readFileSync(f.storePath, 'utf8');
  await expect(f.run()).resolves.toEqual({ status: 'pass', state: 'current' });
  expect(readFileSync(f.adapterPath, 'utf8')).toBe(adapter);
  expect(readFileSync(f.storePath, 'utf8')).toBe(store);
  expect(f.backups()).toHaveLength(2);
  expect(f.calls()).toHaveLength(1);
});

it('keeps the live configuration and state when the candidate is not current', async () => {
  const f = fixture();
  await expect(f.run({ env: { ...f.env, FAKE_ADAPTER_STATUS: 'blocked' } })).resolves.toEqual({
    status: 'fail',
    state: 'verify',
    reason: 'candidate_not_current',
    adapterStage: 'builder',
  });
  expect(f.calls()).toHaveLength(1);
  expect(f.backups()).toEqual([]);
  expectLiveUntouched(f);
});

it('restores a deleted builder from its source', async () => {
  const f = fixture();
  rmSync(f.oldBuilder, { recursive: true, force: true });
  await expect(f.run({ pin: { ...f.pin, builderSourceUrl: f.mitzo } })).resolves.toEqual({
    status: 'pass',
    state: 'migrated',
  });
  const adapter = JSON.parse(readFileSync(f.adapterPath, 'utf8'));
  expect(hasCommit(adapter.mitzoRepo, f.builderCommit)).toBe(true);
  expect(adapter.builderSourceUrl).toBe(f.mitzo);
});

it('reports an unavailable builder without changing configuration', async () => {
  const f = fixture();
  rmSync(f.oldBuilder, { recursive: true, force: true });
  await expect(f.run()).resolves.toEqual({
    status: 'fail',
    state: 'builder',
    reason: 'builder_unavailable',
  });
  expect(f.calls()).toEqual([]);
  expectLiveUntouched(f);
});

it('refuses an adapter release that is not on accepted main', async () => {
  const f = fixture();
  git(f.mgmt, 'switch', '-q', '-c', 'side');
  git(f.mgmt, 'commit', '-q', '--allow-empty', '-m', 'unaccepted');
  const side = git(f.mgmt, 'rev-parse', 'HEAD');
  await expect(f.run({ pin: { ...f.pin, mgmtCommit: side } })).resolves.toEqual({
    status: 'fail',
    state: 'release',
    reason: 'release_not_accepted',
  });
  expect(f.calls()).toEqual([]);
  expectLiveUntouched(f);
  expect(readdirSync(f.privateRoot).filter((name) => name.startsWith('mgmt-adapter-'))).toEqual([]);
});

it('restores adapter.json when the store write fails', async () => {
  const f = fixture();
  const writes: string[] = [];
  const result = await f.run({
    writeConfig: async (path, text) => {
      writes.push(path);
      if (path === f.storePath) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      const { atomicWrite } = await import('../migrate-knowledge-adapter.mjs');
      await atomicWrite(path, text);
    },
  });
  expect(result).toEqual({ status: 'fail', state: 'swap', reason: 'store_write_failed' });
  expect(writes).toEqual([f.adapterPath, f.storePath, f.adapterPath]);
  expectLiveUntouched(f);
});

it('stops the deploy when a started swap cannot be restored', async () => {
  const f = fixture();
  let adapterWrites = 0;
  const { atomicWrite } = await import('../migrate-knowledge-adapter.mjs');
  const result = await f.run({
    writeConfig: async (path, text) => {
      if (path === f.storePath) throw new Error('disk full');
      if (++adapterWrites > 1) throw new Error('disk full');
      await atomicWrite(path, text);
    },
  });
  expect(result).toEqual({ status: 'fatal', state: 'swap', reason: 'restore_failed' });
});

it('refuses when the live configuration changes during the check', async () => {
  const f = fixture();
  const changed = f.adapterText.replace('"root"', '"root" ');
  const result = await f.run({
    sync: async (release) => {
      await f.sync(release);
      writeFileSync(f.adapterPath, changed);
    },
  });
  expect(result).toEqual({
    status: 'fail',
    state: 'swap',
    reason: 'config_changed_during_migration',
  });
  expect(readFileSync(f.adapterPath, 'utf8')).toBe(changed);
  expect(f.backups()).toEqual([]);
});

it("keeps an operator's newer release pin and still moves the builder", async () => {
  const f = fixture();
  // The operator repinned to a newer accepted commit than this repository's pin.
  git(f.mgmt, 'commit', '-q', '--allow-empty', '-m', 'newer adapter');
  const newer = git(f.mgmt, 'rev-parse', 'HEAD');
  const operatorRelease = join(f.top, 'operator-release');
  git(f.top, 'clone', '-q', '--no-checkout', f.mgmt, operatorRelease);
  git(operatorRelease, 'checkout', '-q', '--detach', newer);
  await f.sync(operatorRelease);
  const store = JSON.parse(f.storeText);
  Object.assign(store.stores[0].adapter, {
    release: operatorRelease,
    releaseCommit: newer,
    python: join(operatorRelease, '.venv', 'bin', 'python'),
  });
  const storeText = `${JSON.stringify(store, null, 2)}\n`;
  writeFileSync(f.storePath, storeText);

  await expect(f.run()).resolves.toEqual({
    status: 'pass',
    state: 'migrated',
    preserved: ['release'],
  });
  expect(readFileSync(f.storePath, 'utf8')).toBe(storeText);
  const adapter = JSON.parse(readFileSync(f.adapterPath, 'utf8'));
  expect(adapter.builderSourceUrl).toBe(f.pin.builderSourceUrl);
  // The candidate was checked with the release that stays enrolled.
  expect(realpathSync(f.calls()[0].cwd)).toBe(realpathSync(operatorRelease));
  await expect(f.run()).resolves.toEqual({
    status: 'pass',
    state: 'current',
    preserved: ['release'],
  });
  expect(f.calls()).toHaveLength(1);
});

it("keeps an operator's own builder configuration", async () => {
  const f = fixture();
  await f.run();
  const adapter = JSON.parse(readFileSync(f.adapterPath, 'utf8'));
  const operator = { ...adapter, mitzoRepo: f.oldBuilder, builderSourceUrl: f.mitzo };
  const operatorText = `${JSON.stringify(operator, null, 2)}\n`;
  writeFileSync(f.adapterPath, operatorText);
  await expect(f.run()).resolves.toEqual({
    status: 'pass',
    state: 'current',
    preserved: ['builder'],
  });
  expect(readFileSync(f.adapterPath, 'utf8')).toBe(operatorText);
  expect(f.calls()).toHaveLength(1);
});

it('accepts live state beside the managed directories and refuses it inside them', async () => {
  const sibling = fixture({ stateInPrivateRoot: 'mgmt-state' });
  await expect(sibling.run()).resolves.toEqual({ status: 'pass', state: 'migrated' });
  expect(treeDigest(sibling.liveRoot)).toBe(sibling.liveDigest);

  const nested = fixture({ stateInPrivateRoot: 'placeholder' });
  const builder = join(
    realpathSync(nested.privateRoot),
    `knowledge-builder-${nested.builderCommit.slice(0, 12)}.git`,
    'state',
  );
  mkdirSync(builder, { recursive: true, mode: 0o700 });
  const adapter = JSON.parse(nested.adapterText);
  const nestedText = `${JSON.stringify({ ...adapter, root: builder }, null, 2)}\n`;
  writeFileSync(nested.adapterPath, nestedText);
  await expect(nested.run()).resolves.toEqual({
    status: 'fail',
    state: 'enrollment',
    reason: 'private_root_overlaps_state',
  });
  expect(readFileSync(nested.adapterPath, 'utf8')).toBe(nestedText);
});

it('never lets Git prompt or inherit repository redirection', () => {
  expect(
    childEnv({ PATH: '/bin', GIT_DIR: '/elsewhere', GIT_TERMINAL_PROMPT: '1', PYTHONPATH: 'x' }),
  ).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0' });
});
