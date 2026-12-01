import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { GitHubQuotaWaitError, type GitHubReadBroker } from './github-read-broker.js';
import type { GitHubReadAgentLaunch } from './github-read-agent-launch.js';
import { githubReadShimLauncher, githubReadShimProgram } from './github-read-shim.js';
import { createLogger } from './logger.js';

const log = createLogger('github-read-agent-channel');
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_CONNECTIONS = 64;
const REQUEST_TIMEOUT_MS = 5000;

export interface GitHubReadAgentChannel extends GitHubReadAgentLaunch {
  close(): Promise<void>;
}

const sameCapability = (expected: Buffer, supplied: unknown) => {
  if (typeof supplied !== 'string') return false;
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

/** Remove channel directories of Mitzo processes that are no longer running. */
async function pruneStale(base: string) {
  for (const name of await readdir(base).catch(() => [] as string[])) {
    const pid = /^(?:run-(\d+)-|s-(\d+)$)/.exec(name)?.slice(1).find(Boolean);
    if (!pid || Number(pid) === process.pid) continue;
    try {
      process.kill(Number(pid), 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
    }
    // The shim directory is read-only by design; restore write before removal.
    await chmod(join(base, name, 'bin'), 0o700).catch(() => undefined);
    await rm(join(base, name), { recursive: true, force: true }).catch((cause: unknown) =>
      log.warn('Stale GitHub read channel cleanup failed', {
        stage: 'github_read_channel_prune',
        code: 'github_read_channel_prune_failed',
        err: cause,
      }),
    );
  }
}

/** Serve agent `gh api` reads over one owner-only Unix socket. The server-side
 * read uses the existing trusted reader and shared quota owner; the socket
 * accepts one JSON request per connection and answers with `wait` frames
 * followed by one final frame. */
export async function startGitHubReadAgentChannel(input: {
  broker: GitHubReadBroker;
  /** The trusted reader's endpoint-shape check. */
  isEndpoint: (endpoint: string) => boolean;
  gh: string;
  node?: string;
  jq?: readonly string[];
  base?: string;
}): Promise<GitHubReadAgentChannel> {
  // Outside temporary roots and every chat workspace: SDK and Codex chats can
  // read it, and neither can write it (verified per launch).
  await mkdir(input.base ?? join(homedir(), 'Library', 'Caches', 'mitzo-github-read'), {
    recursive: true,
    mode: 0o700,
  });
  const base = await realpath(
    input.base ?? join(homedir(), 'Library', 'Caches', 'mitzo-github-read'),
  );
  await pruneStale(base);
  // Unix socket paths are limited to 104 bytes on macOS; keep it at the base.
  const socketPath = join(base, `s-${process.pid}`);
  if (Buffer.byteLength(socketPath) > 103) throw Error('github_read_socket_path_too_long');
  const root = await realpath(await mkdtemp(join(base, `run-${process.pid}-`)));
  const binDirectory = join(root, 'bin');
  const capability = randomBytes(32).toString('base64url');
  const expected = Buffer.from(capability);
  const server: Server = createServer((socket) =>
    serve(socket, input.broker, expected, input.isEndpoint),
  );
  server.maxConnections = MAX_CONNECTIONS;
  const discard = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await chmod(binDirectory, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await rm(socketPath, { force: true });
  };
  try {
    await mkdir(binDirectory, { mode: 0o700 });
    const program = join(binDirectory, 'gh-shim.mjs');
    await writeFile(
      program,
      githubReadShimProgram({
        gh: input.gh,
        jq: input.jq ?? ['/usr/bin/jq', '/opt/homebrew/bin/jq'],
      }),
      { mode: 0o444, flag: 'wx' },
    );
    await writeFile(
      join(binDirectory, 'gh'),
      githubReadShimLauncher({ node: input.node ?? process.execPath, program, gh: input.gh }),
      { mode: 0o555, flag: 'wx' },
    );
    await chmod(binDirectory, 0o555);
    await chmod(root, 0o711);
    // A previous process with this PID left its socket behind.
    await rm(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    await discard().catch((cleanupError: unknown) =>
      log.warn('GitHub read channel cleanup failed after start failure', {
        stage: 'github_read_channel_start',
        code: 'github_read_channel_cleanup_failed',
        err: cleanupError,
      }),
    );
    throw error;
  }
  server.on('error', (error) =>
    log.error('GitHub read channel failed', {
      stage: 'github_read_channel',
      code: 'github_read_channel_failed',
      err: error,
    }),
  );
  return {
    root,
    binDirectory,
    socketPath,
    environment(path) {
      return {
        PATH: [binDirectory, ...(path ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':')]
          .filter((entry, index, all) => entry && all.indexOf(entry) === index)
          .join(':'),
        MITZO_GITHUB_READ_SOCKET: socketPath,
        MITZO_GITHUB_READ_CAPABILITY: capability,
      };
    },
    close: discard,
  };
}

function serve(
  socket: Socket,
  broker: GitHubReadBroker,
  capability: Buffer,
  isEndpoint: (endpoint: string) => boolean,
) {
  let buffer = '';
  let started = false;
  const controller = new AbortController();
  const send = (frame: Record<string, unknown>) => {
    if (!socket.destroyed) socket.write(JSON.stringify(frame) + '\n');
  };
  const finish = (frame: Record<string, unknown>) => {
    send(frame);
    socket.end();
  };
  socket.setEncoding('utf8');
  socket.setTimeout(REQUEST_TIMEOUT_MS, () => {
    if (!started) socket.destroy();
  });
  socket.on('error', () => controller.abort());
  socket.on('close', () => controller.abort());
  socket.on('data', (chunk: string) => {
    if (started) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) return socket.destroy();
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    started = true;
    socket.setTimeout(0);
    let request: { v?: unknown; capability?: unknown; endpoint?: unknown };
    try {
      request = JSON.parse(buffer.slice(0, end)) as typeof request;
    } catch {
      return finish({ type: 'error', code: 'invalid_request', message: 'Invalid read request' });
    }
    if (request.v !== 1 || !sameCapability(capability, request.capability))
      return finish({
        type: 'unavailable',
        code: 'capability_rejected',
      });
    const endpoint = request.endpoint;
    if (typeof endpoint !== 'string' || !isEndpoint(endpoint))
      return finish({ type: 'unsupported', reason: 'endpoint outside /user and /repos/...' });
    void broker
      .read(endpoint, {
        signal: controller.signal,
        onWait: (notice) => send({ type: 'wait', ...notice }),
      })
      .then(
        (result) => finish({ type: 'result', ...result }),
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof GitHubQuotaWaitError)
            return finish({
              type: 'quota',
              reason: error.reason,
              ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
              boundSeconds: Math.round(error.boundMs / 1000),
            });
          const message = error instanceof Error ? error.message : 'github_read_failed';
          if (/exceeds the source byte limit/.test(message))
            return finish({ type: 'unsupported', reason: 'response larger than the broker limit' });
          const code = /^[a-z_:0-9]{1,64}$/.test(message) ? message : 'github_read_failed';
          log.warn('Brokered agent GitHub read failed', {
            stage: 'github_read_agent',
            code,
          });
          // The chat still holds its own login; the shim reports this and
          // falls back to gh rather than failing the agent's read.
          finish({ type: 'unavailable', code });
        },
      );
  });
}
