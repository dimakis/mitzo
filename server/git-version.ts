import { execFile, execFileSync } from 'child_process';
import {
  APP_LOCKFILE,
  APP_SOURCE_PATHSPECS,
  appDependencies,
  LockfileError,
} from './app-build-inputs.js';
import { createLogger } from './logger.js';

const log = createLogger('git-version');

const GIT_TIMEOUT_MS = 5_000;
/** The lockfile is read whole, and is already over half of Node's 1 MiB default. */
const GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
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
    const options = {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_OUTPUT_BYTES,
    } as const;
    execFile('git', args, options, (error, stdout) => {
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
 * Only an ancestor of the release that is missing app changes is `behind`; one
 * that misses none is `current`. Anything Git can't place (unknown, newer or
 * diverged) is `unknown` and shows nothing.
 */
export type ClientBuildStatus = 'current' | 'behind' | 'unknown';
const COMMIT = /^[a-f0-9]{7,40}$/;
const MAX_STATUS_CACHE = 64;
const statusCache = new Map<string, Promise<ClientBuildStatus>>();

type RunGit = (args: string[]) => Promise<string>;

/** Whether anything that goes into the app changed between two commits. */
async function appChanged(client: string, server: string, run: RunGit): Promise<boolean> {
  const output = await run([
    'diff',
    '--name-status',
    '--no-renames',
    client,
    server,
    '--',
    `:(top)${APP_LOCKFILE}`,
    ...APP_SOURCE_PATHSPECS,
  ]);
  // One "status<tab>path" line per changed file.
  const changed = output
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  if (changed.some(([, path]) => path !== APP_LOCKFILE)) return true;
  if (!changed.length) return false;
  if (changed[0][0] !== 'M') throw new LockfileError('Lockfile is missing at one commit');
  // Only the lockfile: a server-only dependency change is not an app change.
  const [before, after] = await Promise.all(
    [client, server].map((commit) => run(['show', `${commit}:${APP_LOCKFILE}`])),
  );
  return appDependencies(before) !== appDependencies(after);
}

export function clientBuildStatus(
  client: string,
  server: string | null,
  run: RunGit = git,
): Promise<ClientBuildStatus> {
  if (!server || !COMMIT.test(client) || !COMMIT.test(server)) return Promise.resolve('unknown');
  if (server.startsWith(client) || client.startsWith(server)) return Promise.resolve('current');
  const key = `${client}:${server}`;
  const cached = statusCache.get(key);
  if (cached) return cached;
  // merge-base exit 0: an ancestor of the release. Exit 1 (not an ancestor) or
  // 128 (commit not in this checkout) are answers: the build can't be called
  // older, and the answer stays true for this release. So does a lockfile that
  // can't be compared: report it once. Any other failure, there or while
  // comparing, is not an answer: report it and retry on the next read instead
  // of hiding the notice for the server's lifetime.
  let stage = 'merge_base_is_ancestor';
  const compare = async (): Promise<ClientBuildStatus> => {
    await run(['merge-base', '--is-ancestor', client, server]);
    stage = 'app_changes';
    return (await appChanged(client, server, run)) ? 'behind' : 'current';
  };
  const status = compare().catch((error: unknown): ClientBuildStatus => {
    const code = (error as { code?: unknown } | null)?.code;
    if (stage === 'merge_base_is_ancestor' && (code === 1 || code === 128)) return 'unknown';
    if (error instanceof LockfileError) {
      log.warn('Client build status cannot be compared for this release', {
        code: 'client_build_status_lockfile_unusable',
        stage,
        reason: error.message,
        clientBuild: client,
        serverBuild: server,
      });
      return 'unknown';
    }
    statusCache.delete(key);
    log.warn('Client build status check failed; it will be retried', {
      code: 'client_build_status_git_failed',
      stage,
      clientBuild: client,
      serverBuild: server,
      exitCode: typeof code === 'number' ? code : undefined,
      errorCode: typeof code === 'string' ? code : undefined,
      errorName: error instanceof Error ? error.name : undefined,
      signal: (error as { signal?: unknown } | null)?.signal ?? undefined,
    });
    return 'unknown';
  });
  if (statusCache.size >= MAX_STATUS_CACHE) statusCache.clear();
  statusCache.set(key, status);
  return status;
}
