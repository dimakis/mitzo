import { execFile, execFileSync } from 'child_process';
import { createLogger } from './logger.js';

const log = createLogger('git-version');

const GIT_TIMEOUT_MS = 5_000;
const REMOTE = 'origin';
const BRANCH = 'main';

export function getLocalCommit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      stdio: 'pipe',
      timeout: GIT_TIMEOUT_MS,
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { encoding: 'utf8', timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });
}

export async function getRemoteCommit(): Promise<string | null> {
  try {
    await git(['fetch', REMOTE, BRANCH, '--quiet']);
    return await git(['rev-parse', `${REMOTE}/${BRANCH}`]);
  } catch {
    return null;
  }
}

let pendingUpdateCheck: Promise<boolean> | undefined;

/** Network Git operations must never block HTTP, streaming or approval delivery. */
export function isUpdateAvailable(): Promise<boolean> {
  if (pendingUpdateCheck) return pendingUpdateCheck;
  pendingUpdateCheck = (async () => {
    try {
      const local = await git(['rev-parse', 'HEAD']);
      if (!local) return false;
      const remote = await getRemoteCommit();
      return !!remote && local !== remote;
    } catch {
      return false;
    }
  })().finally(() => {
    pendingUpdateCheck = undefined;
  });
  return pendingUpdateCheck;
}

/**
 * Where a client bundle's commit stands against the server's release commit.
 * The iOS app runs the web assets bundled into its TestFlight build, so a
 * server release never updates it; `behind` lets it say an update is needed.
 * Only an ancestor of the release is `behind`. Anything Git can't place
 * (unknown, newer or diverged) is `unknown` and shows nothing.
 */
export type ClientBuildStatus = 'current' | 'behind' | 'unknown';
const COMMIT = /^[a-f0-9]{7,40}$/;
const MAX_STATUS_CACHE = 64;
const statusCache = new Map<string, Promise<ClientBuildStatus>>();

export function clientBuildStatus(
  client: string,
  server: string | null,
  run: (args: string[]) => Promise<string> = git,
): Promise<ClientBuildStatus> {
  if (!server || !COMMIT.test(client) || !COMMIT.test(server)) return Promise.resolve('unknown');
  if (server.startsWith(client) || client.startsWith(server)) return Promise.resolve('current');
  const key = `${client}:${server}`;
  const cached = statusCache.get(key);
  if (cached) return cached;
  // Exit 0: an ancestor of the release. Exit 1 (not an ancestor) or 128
  // (commit not in this checkout) are answers: the build can't be called
  // older, and the answer stays true for this release. Anything else (a
  // timeout, spawn failure or signal) is not an answer: report it and retry
  // on the next read instead of hiding the notice for the server's lifetime.
  const status = run(['merge-base', '--is-ancestor', client, server]).then(
    (): ClientBuildStatus => 'behind',
    (error: unknown): ClientBuildStatus => {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 1 || code === 128) return 'unknown';
      statusCache.delete(key);
      log.warn('Client build status check failed; it will be retried', {
        code: 'client_build_status_git_failed',
        stage: 'merge_base_is_ancestor',
        clientBuild: client,
        serverBuild: server,
        exitCode: typeof code === 'number' ? code : undefined,
        errorCode: typeof code === 'string' ? code : undefined,
        signal: (error as { signal?: unknown } | null)?.signal ?? undefined,
      });
      return 'unknown';
    },
  );
  if (statusCache.size >= MAX_STATUS_CACHE) statusCache.clear();
  statusCache.set(key, status);
  return status;
}
