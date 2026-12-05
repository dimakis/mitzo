import { execFile } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from './logger.js';

const log = createLogger('pr-monitor');
const run = promisify(execFile);

/** A branch this chat's checkout has pushed: the remote-tracking ref is what
 * GitHub holds, whichever route pushed it (native git, TaskExecution, the
 * managed publisher, or an earlier session). */
export type PushedBranch = {
  directory: string;
  repository: string;
  branch: string;
  /** Remote-tracking SHA (the pushed head). */
  headSha: string;
  /** Committer time of that head, ms since epoch. */
  committedAt: number;
};
type Watched = { subscriptionId: string; lifecycle: string; headSha: string | null };
export type PrBranchDiscoveryPorts = {
  /** Live chats with their working directory. */
  liveChats(): { conversationId: string; cwd: string | undefined }[];
  /** Chats that may hold a PR Watch (visible, ordinary). */
  eligible(conversationId: string): boolean;
  /** Pushed branches of the chat's checkouts (workspace + attached repositories). */
  pushedBranches(cwd: string): Promise<PushedBranch[]>;
  watched(conversationId: string, repository: string): Watched[];
  refreshSoon(conversationId: string, subscriptionId: string): boolean;
  discover(input: {
    conversationId: string;
    repository: string;
    branch: string;
  }): Promise<{ found: boolean; registered: { pr: number; started: boolean }[] }>;
  now?(): number;
};

/** Local scan cadence: reads git refs only, never GitHub. */
export const PR_DISCOVERY_SCAN_MS = 30_000;
/** First lookup waits for a just-pushed head's `gh pr create`; retries follow,
 * then a slow reconcile catches PRs opened elsewhere (web, another chat). */
export const PR_DISCOVERY_FIRST_DELAY_MS = 20_000;
export const PR_DISCOVERY_RETRY_MS = [60_000, 180_000, 600_000, 1_800_000] as const;
/** Pushed heads older than this are history, not work in progress. */
export const PR_DISCOVERY_MAX_AGE_MS = 3 * 86_400_000;
/** GitHub lookups admitted per scan, shared by every chat. */
export const PR_DISCOVERY_LOOKUPS_PER_SCAN = 3;
/** Minimum spacing of push-driven refreshes of one subscription. */
const NUDGE_SPACING_MS = 60_000;
/** Transient refusals (turn in flight, connection change) retry soon without
 * consuming an attempt. */
const TRANSIENT = new Set(['conversation_busy', 'connection_busy', 'quota_delayed']);
const NOT_WATCHABLE = new Set(['connection_unavailable', 'connection_ambiguous']);

type Entry = {
  sha: string;
  resolved: boolean;
  attempts: number;
  nextLookupAt: number;
  committedAt: number;
};

/** Route-agnostic PR Watch registration. Chats push and open PRs natively, so
 * the managed publisher's hook alone never sees them. This scanner notices a
 * pushed head from the checkout's remote-tracking refs (no network), brings
 * an existing Watch's next observation forward, and otherwise looks up open PRs
 * for the branch through the shared GitHub quota owner and registers them. */
export function createPrBranchDiscovery(ports: PrBranchDiscoveryPorts) {
  const now = ports.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const nudged = new Map<string, number>();
  const unreadable = new Set<string>();
  let lastScan = -Infinity;
  let running: Promise<void> | undefined;
  let closed = false;

  const nudge = (conversationId: string, watched: Watched[], sha: string, at: number) => {
    for (const w of watched) {
      if (w.lifecycle !== 'watching' || w.headSha === sha) continue;
      if ((nudged.get(w.subscriptionId) ?? -Infinity) + NUDGE_SPACING_MS > at) continue;
      nudged.set(w.subscriptionId, at);
      try {
        ports.refreshSoon(conversationId, w.subscriptionId);
      } catch (error) {
        log.warn('PR Watch refresh after push could not be scheduled', {
          stage: 'discover',
          code: error instanceof Error ? error.message : 'refresh_failed',
          conversationId,
          subscriptionId: w.subscriptionId,
        });
      }
    }
  };

  async function scan() {
    const at = now();
    // Stamped first: a failing scan is retried at the scan cadence, not per tick.
    lastScan = at;
    const seen = new Set<string>();
    const chats = ports.liveChats().filter((c) => c.cwd && ports.eligible(c.conversationId));
    // A directory shared by several live chats has no single owner: skip it.
    const owners = new Map<string, number>();
    for (const c of chats) owners.set(c.cwd!, (owners.get(c.cwd!) ?? 0) + 1);
    let lookups = 0;
    for (const chat of chats) {
      if (closed) return;
      if (owners.get(chat.cwd!)! > 1) continue;
      let branches: PushedBranch[];
      try {
        branches = await ports.pushedBranches(chat.cwd!);
        unreadable.delete(chat.conversationId);
      } catch (error) {
        // Reported once until the checkout reads again; its retained discovery
        // state is kept so recovery does not look like a new push.
        for (const key of entries.keys())
          if (JSON.parse(key)[0] === chat.conversationId) seen.add(key);
        if (unreadable.has(chat.conversationId)) continue;
        unreadable.add(chat.conversationId);
        log.warn('Chat checkout could not be inspected for pushed branches', {
          stage: 'discover',
          code: 'checkout_unreadable',
          cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
          conversationId: chat.conversationId,
        });
        continue;
      }
      for (const b of branches) {
        const key = JSON.stringify([chat.conversationId, b.repository.toLowerCase(), b.branch]);
        seen.add(key);
        let entry = entries.get(key);
        const watched = ports.watched(chat.conversationId, b.repository);
        if (!entry || entry.sha !== b.headSha) {
          entry = {
            sha: b.headSha,
            resolved: false,
            attempts: 0,
            nextLookupAt: at + PR_DISCOVERY_FIRST_DELAY_MS,
            committedAt: b.committedAt,
          };
          entries.set(key, entry);
          // A push to a watched PR: observe it now instead of at the next interval.
          nudge(chat.conversationId, watched, b.headSha, at);
        }
        if (entry.resolved) continue;
        // Already watched (or finished) at this head: nothing to look up.
        if (watched.some((w) => w.headSha === b.headSha)) {
          entry.resolved = true;
          continue;
        }
        if (at - entry.committedAt > PR_DISCOVERY_MAX_AGE_MS) {
          entry.resolved = true;
          continue;
        }
        if (at < entry.nextLookupAt || lookups >= PR_DISCOVERY_LOOKUPS_PER_SCAN) continue;
        lookups++;
        try {
          const result = await ports.discover({
            conversationId: chat.conversationId,
            repository: b.repository,
            branch: b.branch,
          });
          if (result.registered.length)
            log.info('PR Watch registered for a pushed branch', {
              stage: 'discover',
              code: 'pr_watch_branch_registered',
              conversationId: chat.conversationId,
              repository: b.repository,
              prs: result.registered.map((r) => r.pr),
            });
          if (result.found) entry.resolved = true;
          else {
            entry.nextLookupAt =
              at +
              PR_DISCOVERY_RETRY_MS[Math.min(entry.attempts, PR_DISCOVERY_RETRY_MS.length - 1)];
            entry.attempts++;
          }
        } catch (error) {
          const code =
            error instanceof Error && /^[a-z_]+$/.test(error.message)
              ? error.message
              : 'discovery_failed';
          if (TRANSIENT.has(code)) {
            entry.nextLookupAt = at + PR_DISCOVERY_SCAN_MS;
            continue;
          }
          // No single read-only connection covers this repository: an expected
          // configuration state, reported once per pushed head, not retried.
          if (NOT_WATCHABLE.has(code)) {
            entry.resolved = true;
            log.info('Pushed branch is not watchable without one read-only GitHub connection', {
              stage: 'discover',
              code,
              conversationId: chat.conversationId,
              repository: b.repository,
            });
            continue;
          }
          entry.nextLookupAt =
            at + PR_DISCOVERY_RETRY_MS[Math.min(entry.attempts, PR_DISCOVERY_RETRY_MS.length - 1)];
          entry.attempts++;
          log.warn('PR Watch branch lookup did not complete', {
            stage: 'discover',
            code,
            conversationId: chat.conversationId,
            repository: b.repository,
            attempt: entry.attempts,
          });
        }
      }
    }
    for (const key of entries.keys()) if (!seen.has(key)) entries.delete(key);
  }

  return {
    /** Coalesced; scans at most every PR_DISCOVERY_SCAN_MS. Never throws. */
    tick(): Promise<void> {
      if (closed || running || now() - lastScan < PR_DISCOVERY_SCAN_MS)
        return running ?? Promise.resolve();
      running = scan()
        .catch((error: unknown) => {
          log.warn('PR Watch branch discovery scan failed', {
            stage: 'discover',
            code: 'discovery_scan_failed',
            cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
          });
        })
        .finally(() => {
          running = undefined;
        });
      return running;
    },
    async close() {
      closed = true;
      await running;
    },
  };
}

/** `owner/name` of a github.com remote URL (https, ssh or scp-like), else null. */
export function githubRepositoryFromRemote(url: string): string | null {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]{1,100})\/([\w.-]{1,100}?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match ? `${match[1]}/${match[2]}` : null;
}

const DEFAULT_BRANCHES = new Set(['main', 'master', 'HEAD']);
/** Parse `git for-each-ref` output (see readPushedBranches). Candidates: the
 * current branch's upstream, the same-named remote branch, and any remote
 * branch pointing at the current head (e.g. `git push origin HEAD:topic`). */
export function pushedBranchesFromRefs(
  directory: string,
  repository: string,
  output: string,
): PushedBranch[] {
  let head: { sha: string; branch: string; upstream: string } | undefined;
  const remote = new Map<string, { sha: string; committedAt: number }>();
  for (const line of output.split('\n')) {
    const [marker, ref, sha, date, upstream] = line.split('\t');
    if (!ref || !sha || !/^[a-f0-9]{40}$/.test(sha)) continue;
    if (ref.startsWith('refs/heads/') && marker === '*')
      head = { sha, branch: ref.slice(11), upstream: upstream ?? '' };
    else if (ref.startsWith('refs/remotes/origin/'))
      remote.set(ref.slice(20), { sha, committedAt: Number(date) * 1000 || 0 });
  }
  if (!head) return [];
  const names = new Set<string>();
  if (head.upstream.startsWith('refs/remotes/origin/')) names.add(head.upstream.slice(20));
  names.add(head.branch);
  for (const [name, r] of remote) if (r.sha === head.sha) names.add(name);
  return [...names]
    .filter((name) => !DEFAULT_BRANCHES.has(name) && remote.has(name))
    .map((name) => ({
      directory,
      repository,
      branch: name,
      headSha: remote.get(name)!.sha,
      committedAt: remote.get(name)!.committedAt,
    }));
}

const git = async (directory: string, args: string[]) =>
  (
    await run('git', ['-C', directory, ...args], {
      timeout: 5000,
      maxBuffer: 1048576,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    })
  ).stdout;

/** Whether this checkout pushed the remote-tracking ref's current value. A
 * `git fetch` or `gh pr checkout` of another chat's PR also moves the ref, and
 * must not make this chat its Watch owner; only `git push` records
 * "update by push" in the ref's reflog. Without a reflog, nothing is claimed. */
export async function pushedFromHere(directory: string, branch: string): Promise<boolean> {
  try {
    const subject = await git(directory, [
      'log',
      '-g',
      '-1',
      '--format=%gs',
      `refs/remotes/origin/${branch}`,
      '--',
    ]);
    return subject.trim().startsWith('update by push');
  } catch {
    // No reflog for this ref (for example core.logAllRefUpdates=false): an
    // expected absence that only means no push is attributed.
    return false;
  }
}

/** Git checkouts owned by a chat: its working directory and repositories
 * attached under `.repository-tasks/` (bounded). Read-only, no network. */
export async function readPushedBranches(cwd: string): Promise<PushedBranch[]> {
  const directories = [cwd];
  try {
    const attached = await readdir(join(cwd, '.repository-tasks'), { withFileTypes: true });
    for (const d of attached.filter((e) => e.isDirectory()).slice(0, 20))
      directories.push(join(cwd, '.repository-tasks', d.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const result: PushedBranch[] = [];
  for (const directory of directories) {
    // Only a checkout's own root: a plain folder would otherwise resolve to the
    // enclosing repository and attribute its branch twice. `.git` is a
    // directory in a clone and a file in a linked worktree.
    try {
      await access(join(directory, '.git'));
    } catch {
      continue;
    }
    let url: string;
    try {
      url = await git(directory, ['config', '--get', 'remote.origin.url']);
    } catch {
      // Not a git checkout, or no origin remote: nothing pushed to GitHub here.
      continue;
    }
    const repository = githubRepositoryFromRemote(url);
    if (!repository) continue;
    const refs = await git(directory, [
      'for-each-ref',
      '--format=%(HEAD)%09%(refname)%09%(objectname)%09%(committerdate:unix)%09%(upstream)',
      'refs/heads',
      'refs/remotes/origin',
    ]);
    for (const candidate of pushedBranchesFromRefs(directory, repository, refs))
      if (await pushedFromHere(directory, candidate.branch)) result.push(candidate);
  }
  return result;
}
