import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Mitzo serves HTTPS on PORT and plain HTTP on PORT + 1 when the checkout
 * has certs/cert.pem and certs/key.pem (localServerUsesTls). The parity
 * server and its network fence speak plain HTTP on one port only.
 */
export const checkoutServesTls = () =>
  existsSync(join(repoRoot, 'certs', 'cert.pem')) && existsSync(join(repoRoot, 'certs', 'key.pem'));

/** A child killed by a signal keeps exitCode null; alive only when both are null. */
const running = (process: ChildProcess) => process.exitCode === null && process.signalCode === null;

/** The pinned native Claude Code executable bundled with the Agent SDK. */
export const claudeExecutable = join(
  dirname(require.resolve('@anthropic-ai/claude-agent-sdk')),
  '..',
  `claude-agent-sdk-${process.platform}-${process.arch}`,
  'claude',
);
export const claudeExecutableAvailable = existsSync(claudeExecutable);

export const PARITY_PASSPHRASE = 'parity-passphrase-offline-only';
export const PARITY_ACCOUNT_ID = 'parity-offline';
/** Ports a running Mitzo service may hold. The harness never binds them. */
const RESERVED_PORTS = new Set([3100, 3101, 3190, 3191]);

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((done, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const value = (probe.address() as { port: number }).port;
        probe.close(() => done(value));
      });
    });
    // The server may also bind PORT + 1 for its plain listener.
    if (!RESERVED_PORTS.has(port) && !RESERVED_PORTS.has(port + 1)) return port;
  }
}

/**
 * One Mitzo server process under test: its own port, data, home and temporary
 * directories, all under one temporary root it deletes on dispose. The server
 * keeps its data across `kill` + `start`, which is how restart scenarios work.
 */
export async function createParityServer(options: { modelUrl: string }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-parity-')));
  const dirs = {
    home: join(root, 'home'),
    cliHome: join(root, 'cli-home'),
    workspace: join(root, 'workspace'),
    tmp: join(root, 'tmp'),
    cwd: join(root, 'cwd'),
    private: join(root, 'private'),
  };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(join(dirs.cliHome, 'config'), { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', dirs.workspace]);
  const profilesFile = join(dirs.private, 'profiles.json');
  const fakeCredential = join(dirs.private, 'parity-credential-ref.json');
  await writeFile(fakeCredential, '{}', { mode: 0o600 });
  await writeFile(
    profilesFile,
    JSON.stringify([
      {
        id: PARITY_ACCOUNT_ID,
        label: 'Parity offline stub',
        provider: 'anthropic-vertex',
        projectId: 'parity-offline',
        region: 'parity-offline',
        credentialRef: fakeCredential,
        models: [{ id: 'claude-parity-offline', label: 'Parity offline' }],
      },
    ]),
    { mode: 0o600 },
  );
  const port = await freePort();
  const tsx = pathToFileURL(require.resolve('tsx')).href;
  let child: ChildProcess | undefined;
  let generation = 0;
  const logPath = (n: number) => join(root, `server-${n}.log`);

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    TZ: 'UTC',
    NODE_ENV: 'test',
    NODE_OPTIONS: '--max-old-space-size=1024',
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    PORT: String(port),
    MITZO_BIND_HOST: '127.0.0.1',
    AUTH_PASSPHRASE: PARITY_PASSPHRASE,
    AUTH_SECRET: 'parity-secret-that-is-definitely-long-enough-for-hs256',
    COOKIE_MAX_AGE_HOURS: '1',
    REPO_PATH: dirs.workspace,
    TELOS_DB_PATH: join(dirs.private, 'telos.db'),
    LOG_FILE_PATH: join(root, 'server-structured.log'),
    MITZO_INTERNAL_TOKEN_PATH: join(dirs.private, 'internal-token'),
    MITZO_CLAUDE_ACCOUNTS_DIR: join(dirs.private, 'claude-accounts'),
    // Not under `private`: the Telos database's directory is a protected root.
    MITZO_ORDINARY_TASK_ROOT: join(root, 'ordinary-tasks'),
    MITZO_CODEX_PRIVATE_DIR: join(root, 'codex-private'),
    MITZO_ACCOUNT_PROFILES_FILE: profilesFile,
    MITZO_MODEL_LIMITS_CATALOG_FILE: join(
      repoRoot,
      'server/__tests__/fixtures/empty-model-limits.json',
    ),
    MITZO_DISK_FLOOR_GB: '0',
    // Host services default to loopback ports. Point them at the discard
    // port; server-entry.mjs also refuses every port but its own and the stub's.
    CONTEXGIN_URL: 'http://127.0.0.1:9',
    YAPPER_PROXY_TARGET: 'http://127.0.0.1:9',
    WORKTREE_ENABLED: 'false',
    PARITY_REPO_ROOT: repoRoot,
    PARITY_CLAUDE_EXECUTABLE: claudeExecutable,
    PARITY_MODEL_URL: options.modelUrl,
    PARITY_CLI_HOME: dirs.cliHome,
    PARITY_CLI_PID_FILE: join(root, 'cli-pids'),
    PARITY_CLI_LOG: join(root, 'cli.log'),
  };

  async function waitForHealth(deadlineMs: number) {
    const deadline = Date.now() + deadlineMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (child && !running(child))
        throw new Error(
          `Parity server exited (${child.exitCode ?? child.signalCode}) during start:\n${await readFile(logPath(generation), 'utf8')}`,
        );
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (response.status < 500) return;
      } catch (error) {
        lastError = error;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(
      `Parity server did not answer within ${deadlineMs} ms (${String(lastError)}):\n${await readFile(logPath(generation), 'utf8').catch(() => '')}`,
    );
  }

  /**
   * The only processes the harness ever signals: the server's own process
   * group, which the harness created by starting the server detached, and
   * only while the server is known to be running. Claude Code processes are
   * spawned inside that group (no detached spawn), so a crash takes them too.
   * Anything that leaves the group (setsid, double fork) is reported by
   * `survivors()`, never signalled.
   */
  function killTree(signal: NodeJS.Signals) {
    if (!child?.pid || !running(child)) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }

  return {
    root,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    dirs,
    get generation() {
      return generation;
    },
    /** The current (or last) server process id, which is also its group id. */
    get pid() {
      return child?.pid;
    },
    async start(deadlineMs = 60_000) {
      if (child && running(child)) throw new Error('Parity server already running');
      generation++;
      const log = createWriteStream(logPath(generation));
      child = spawn(
        process.execPath,
        ['--import', tsx, join(repoRoot, 'tests/parity/support/server-entry.mjs')],
        { cwd: dirs.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      child.stdout!.pipe(log);
      child.stderr!.pipe(log);
      await waitForHealth(deadlineMs);
    },
    /** An abrupt crash: the server and every process in its group, no shutdown. */
    async kill() {
      if (!child || !running(child)) return;
      const exited = new Promise((done) => child!.once('exit', done));
      killTree('SIGKILL');
      await exited;
    },
    /** The server's own graceful shutdown path. */
    async stop() {
      if (!child || !running(child)) return;
      const exited = new Promise((done) => child!.once('exit', done));
      killTree('SIGTERM');
      const timer = setTimeout(() => killTree('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    },
    log: () => readFile(logPath(generation), 'utf8').catch(() => ''),
    /**
     * Where Claude Code saved this session's conversation, under the server's
     * own temporary home (`.claude/projects/<cwd>/<session id>.jsonl`), or
     * null while it has not written it yet. Claude Code resumes a session from
     * this file after a restart. A file vanishing mid-walk (Claude Code creates
     * and removes files under .claude) only means "not yet"; any other error
     * is thrown so it is reported as itself, not as a save timeout.
     */
    async agentHistoryPath(sessionId: string): Promise<string | null> {
      let entries: string[];
      try {
        entries = await readdir(dirs.home, { recursive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      const found = entries.find((entry) => basename(entry) === `${sessionId}.jsonl`);
      return found ? join(dirs.home, found) : null;
    },
    async dispose() {
      await this.kill();
      // Opt-in evidence for debugging and CI artifacts: the server's own logs.
      const keep = process.env.PARITY_LOG_DIR;
      if (keep) {
        await mkdir(keep, { recursive: true });
        for (let n = 1; n <= generation; n++)
          await copyFile(logPath(n), join(keep, `${basename(root)}-server-${n}.log`)).catch(
            () => undefined,
          );
        for (const name of ['server-structured.log', 'cli.log'])
          await copyFile(join(root, name), join(keep, `${basename(root)}-${name}`)).catch(
            () => undefined,
          );
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type ParityServer = Awaited<ReturnType<typeof createParityServer>>;
