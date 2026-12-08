import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';
import {
  TEST_CONTROL_VARIABLES,
  isInheritedServiceVariable,
  isolatedEnvironment,
} from '../../../scripts/lib/test-environment.mjs';

const root = resolve(__dirname, '../../..');

function within(parent: string, child: string): boolean {
  const path = relative(parent, resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

it('removes service and credential variables and keeps toolchain and test switches', () => {
  const isolated = isolatedEnvironment(
    {
      PATH: '/usr/bin',
      TMPDIR: '/tmp/fake',
      LANG: 'C.UTF-8',
      CI: 'true',
      NODE_OPTIONS: '--max-old-space-size=1024',
      MITZO_TEST_OS_SANDBOX: '1',
      MITZO_CI_PREPARED_CONSUMERS: '1',
      REPO_PATH: '/fake/live/mgmt',
      HOME: '/fake/live/home',
      TELOS_DB_PATH: '/fake/live/telos.db',
      MITZO_TELOS_DATA_DIR: '/fake/live/telos',
      MITZO_KEYCHAIN_HELPER: '/fake/helper',
      LOKI_HOST: 'http://fake-loki',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://fake-otel',
      OPENAI_API_KEY: 'fake',
      ANTHROPIC_VERTEX_PROJECT_ID: 'fake',
      CLAUDE_CODE_USE_VERTEX: '1',
      GH_TOKEN: 'fake',
      GITHUB_TOKEN: 'fake',
      NTFY_AUTH_TOKEN: 'fake',
      CODEX_HOME: '/fake/live/codex',
      XDG_CONFIG_HOME: '/fake/live/config',
      SSH_AUTH_SOCK: '/fake/agent.sock',
      LOG_FILE_PATH: '/fake/live/server.log',
    },
    { repoPath: '/run/repo', home: '/run/home' },
  );
  expect(isolated).toEqual({
    PATH: '/usr/bin',
    TMPDIR: '/tmp/fake',
    LANG: 'C.UTF-8',
    CI: 'true',
    NODE_OPTIONS: '--max-old-space-size=1024',
    MITZO_TEST_OS_SANDBOX: '1',
    MITZO_CI_PREPARED_CONSUMERS: '1',
    REPO_PATH: '/run/repo',
    HOME: '/run/home',
  });
});

it('starts development commands with the same isolation', () => {
  const run = spawnSync(
    process.execPath,
    [
      'scripts/run-isolated.mjs',
      process.execPath,
      '-e',
      'process.stdout.write(JSON.stringify(process.env))',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        REPO_PATH: '/fake/live/mgmt',
        HOME: '/fake/live/home',
        TELOS_DB_PATH: '/fake/live/telos.db',
        LOKI_HOST: 'http://fake-loki',
        OPENAI_API_KEY: 'fake',
        MITZO_KEYCHAIN_HELPER: '/fake/helper',
      },
    },
  );
  expect(run.status, run.stderr).toBe(0);
  const environment = JSON.parse(run.stdout) as Record<string, string>;
  expect(environment.PATH).toBe(process.env.PATH);
  for (const name of ['TELOS_DB_PATH', 'LOKI_HOST', 'OPENAI_API_KEY', 'MITZO_KEYCHAIN_HELPER'])
    expect(environment[name], name).toBeUndefined();
  for (const name of ['HOME', 'REPO_PATH'] as const) {
    expect(environment[name]).toMatch(/mitzo-dev-/);
    expect(environment[name]).not.toMatch(/^\/fake\//);
  }
  // The per-run directory does not outlive the command.
  expect(existsSync(resolve(environment.HOME, '..'))).toBe(false);

  // A signalled command is reported as signalled, not as a successful exit.
  const signalled = spawnSync(
    process.execPath,
    [
      'scripts/run-isolated.mjs',
      process.execPath,
      '-e',
      'process.stdout.write(process.env.HOME); process.kill(process.pid, "SIGTERM")',
    ],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: tmpdir() } },
  );
  expect(signalled.signal, signalled.stderr).toBe('SIGTERM');
  expect(existsSync(resolve(signalled.stdout, '..'))).toBe(false);
});

it('allows only test switches that production code never reads', () => {
  expect([...TEST_CONTROL_VARIABLES]).toEqual([...new Set(TEST_CONTROL_VARIABLES)].sort());
  for (const name of TEST_CONTROL_VARIABLES) {
    expect(name).toMatch(/^(MITZO|TELOS)_[A-Z0-9_]+$/);
    expect(name).not.toMatch(/(TOKEN|KEY|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL)/);
    expect(isInheritedServiceVariable(name)).toBe(false);
  }
  const search = spawnSync(
    'git',
    [
      'grep',
      '-n',
      '-w',
      ...TEST_CONTROL_VARIABLES.flatMap((name) => ['-e', name]),
      '--',
      'server',
      'packages',
      'frontend/src',
      ':(exclude,glob)**/__tests__/**',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  // git grep exits 1 when nothing matches; any other status is a failed search.
  expect(search.status, search.stderr).toBe(1);
  expect(search.stdout).toBe('');
});

// One child Vitest is the cheapest layer that proves the boundary: the parent
// process environment is what leaks, so an in-process test (already isolated
// by globalSetup) cannot observe it. All values are fakes in sentinel paths.
it('keeps an inherited agent-shell environment away from stores, logs and providers', async () => {
  const sentinel = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-hostile-parent-')));
  const live = {
    repo: join(sentinel, 'live-repo'),
    home: join(sentinel, 'live-home'),
    telos: join(sentinel, 'live-telos'),
    logs: join(sentinel, 'live-logs'),
  };
  for (const directory of Object.values(live)) mkdirSync(directory);
  const lokiRequests: string[] = [];
  const loki = createServer((request, response) => {
    lokiRequests.push(`${request.method} ${request.url}`);
    request.resume();
    response.writeHead(204).end();
  });
  await new Promise<void>((ready) => loki.listen(0, '127.0.0.1', ready));
  const hostile: Record<string, string> = {
    REPO_PATH: live.repo,
    HOME: live.home,
    TELOS_DB_PATH: join(live.telos, 'telos.db'),
    MITZO_TELOS_DATA_DIR: live.telos,
    LOG_FILE_PATH: join(live.logs, 'server.log'),
    LOKI_HOST: `http://127.0.0.1:${(loki.address() as AddressInfo).port}`,
    OPENAI_API_KEY: 'fake-inherited-openai-key',
    ANTHROPIC_API_KEY: 'fake-inherited-anthropic-key',
    GH_TOKEN: 'fake-inherited-github-token',
    MITZO_KEYCHAIN_NAMESPACE: 'fake-inherited-namespace',
  };
  const report = join(sentinel, 'report.json');
  try {
    await new Promise<void>((done, fail) => {
      const child = spawn(
        process.execPath,
        [
          join(root, 'node_modules/vitest/vitest.mjs'),
          'run',
          '--config',
          'tests/support/hostile-environment.vitest.config.ts',
          '--maxWorkers=1',
        ],
        {
          cwd: root,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH,
            ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
            ...hostile,
            ISOLATION_PROBE_REPORT: report,
            ISOLATION_PROBE_INHERITED: Object.keys(hostile).join(','),
          },
        },
      );
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => (output += chunk));
      child.on('error', fail);
      child.on('close', (code, signal) =>
        code === 0 ? done() : fail(new Error(`probe run ended ${signal ?? code}:\n${output}`)),
      );
    });
    const observed = JSON.parse(readFileSync(report, 'utf8')) as {
      repoPath: string;
      home: string;
      agentTasksPath: string;
      telosPath: string;
      environment: Record<string, string | undefined>;
    };
    for (const [name, value] of Object.entries(hostile))
      expect.soft(observed.environment[name], name).not.toBe(value);
    for (const path of [
      observed.repoPath,
      observed.home,
      observed.agentTasksPath,
      observed.telosPath,
    ])
      expect.soft(within(sentinel, path), path).toBe(false);
    for (const [name, directory] of Object.entries(live))
      expect.soft(readdirSync(directory), `${name} sentinel`).toEqual([]);
    expect.soft(lokiRequests).toEqual([]);
  } finally {
    await new Promise((closed) => loki.close(closed));
    rmSync(sentinel, { recursive: true, force: true });
  }
}, 90_000);
