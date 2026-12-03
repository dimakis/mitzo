import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PR_DISCOVERY_FIRST_DELAY_MS,
  PR_DISCOVERY_LOOKUPS_PER_SCAN,
  PR_DISCOVERY_MAX_AGE_MS,
  PR_DISCOVERY_RETRY_MS,
  PR_DISCOVERY_SCAN_MS,
  createPrBranchDiscovery,
  githubRepositoryFromRemote,
  pushedBranchesFromRefs,
  readPushedBranches,
  type PrBranchDiscoveryPorts,
  type PushedBranch,
} from '../pr-monitor-branch-discovery.js';

const sha = (c: string) => c.repeat(40);
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function fixture() {
  let now = 10 * 86_400_000;
  const branches = new Map<string, PushedBranch[]>();
  const watched = new Map<
    string,
    { subscriptionId: string; lifecycle: string; headSha: string | null }[]
  >();
  const ports = {
    liveChats: vi.fn<PrBranchDiscoveryPorts['liveChats']>(() => [
      { conversationId: 'chat', cwd: '/work/chat' },
    ]),
    eligible: vi.fn((_id: string) => true),
    pushedBranches: vi.fn(async (cwd: string) => branches.get(cwd) ?? []),
    watched: vi.fn((id: string, repository: string) => watched.get(`${id}|${repository}`) ?? []),
    refreshSoon: vi.fn((_c: string, _s: string) => true),
    discover: vi.fn<PrBranchDiscoveryPorts['discover']>(async () => ({
      found: false,
      registered: [],
    })),
  };
  const discovery = createPrBranchDiscovery({ ...ports, now: () => now });
  const push = (head: string, cwd = '/work/chat', branch = 'feat/x') =>
    branches.set(cwd, [
      { directory: cwd, repository: 'owner/repo', branch, headSha: head, committedAt: now },
    ]);
  return {
    ports,
    discovery,
    push,
    watch: (headSha: string | null, lifecycle = 'watching') =>
      watched.set('chat|owner/repo', [{ subscriptionId: 'sub', lifecycle, headSha }]),
    /** Advance the clock and run one scan. */
    tick: async (ms: number) => {
      now += ms;
      await discovery.tick();
    },
  };
}

it('registers the open PR of a natively pushed branch after a short delay, without polling GitHub per scan', async () => {
  const f = fixture();
  f.push(sha('a'));
  await f.tick(0);
  // A fresh push: wait for `gh pr create` before the first lookup.
  expect(f.ports.discover).not.toHaveBeenCalled();
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(1);
  expect(f.ports.discover).toHaveBeenCalledWith({
    conversationId: 'chat',
    repository: 'owner/repo',
    branch: 'feat/x',
  });
  // No PR yet: retries back off instead of looking up on every scan.
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(1);
  f.ports.discover.mockResolvedValueOnce({ found: true, registered: [{ pr: 7, started: true }] });
  await f.tick(PR_DISCOVERY_RETRY_MS[0]);
  expect(f.ports.discover).toHaveBeenCalledTimes(2);
  // Found: the branch is resolved until its next push.
  for (let i = 0; i < 5; i++) await f.tick(PR_DISCOVERY_RETRY_MS.at(-1)!);
  expect(f.ports.discover).toHaveBeenCalledTimes(2);
  expect(PR_DISCOVERY_FIRST_DELAY_MS).toBeLessThan(PR_DISCOVERY_SCAN_MS);
});

it('brings a watched PR forward on push and never looks up a head it already watches', async () => {
  const f = fixture();
  f.watch(sha('a'));
  f.push(sha('a'));
  await f.tick(0);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).not.toHaveBeenCalled();
  expect(f.ports.refreshSoon).not.toHaveBeenCalled();
  // A new push to the watched branch: observe now (no GitHub lookup needed).
  f.push(sha('b'));
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.refreshSoon).toHaveBeenCalledWith('chat', 'sub');
  // The Watch observes the new head; nothing else happens.
  f.watch(sha('b'));
  await f.tick(PR_DISCOVERY_SCAN_MS);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).not.toHaveBeenCalled();
  expect(f.ports.refreshSoon).toHaveBeenCalledTimes(1);
});

it('skips stale heads, shared directories and ineligible chats, and bounds lookups per scan', async () => {
  const f = fixture();
  f.ports.liveChats.mockReturnValue([
    ...Array.from({ length: 5 }, (_, i) => ({ conversationId: `c${i}`, cwd: `/w/${i}` })),
    { conversationId: 'shared-1', cwd: '/w/shared' },
    { conversationId: 'shared-2', cwd: '/w/shared' },
    { conversationId: 'symposium', cwd: '/w/sym' },
  ]);
  f.ports.eligible.mockImplementation((id) => id !== 'symposium');
  for (const cwd of ['/w/0', '/w/1', '/w/2', '/w/3', '/w/4', '/w/shared', '/w/sym'])
    f.push(sha('c'), cwd);
  await f.tick(0);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(PR_DISCOVERY_LOOKUPS_PER_SCAN);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(5);
  const looked = f.ports.discover.mock.calls.map(([i]) => i.conversationId);
  expect(looked).not.toContain('symposium');
  expect(looked.some((id) => id.startsWith('shared'))).toBe(false);
  expect(f.ports.pushedBranches).not.toHaveBeenCalledWith('/w/shared');

  const stale = fixture();
  stale.push(sha('d'));
  await stale.tick(PR_DISCOVERY_MAX_AGE_MS + PR_DISCOVERY_SCAN_MS);
  await stale.tick(PR_DISCOVERY_SCAN_MS);
  expect(stale.ports.discover).not.toHaveBeenCalled();
});

it('retries a busy chat soon and reports other lookup failures with a stable code', async () => {
  const f = fixture();
  f.push(sha('e'));
  await f.tick(0);
  f.ports.discover.mockRejectedValueOnce(Error('conversation_busy'));
  await f.tick(PR_DISCOVERY_SCAN_MS);
  f.ports.discover.mockRejectedValueOnce(Error('pr_unavailable'));
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(2);
  // A failed lookup backs off like "not found".
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(2);
  // No single read-only connection for the repository: stop until the next push.
  f.ports.discover.mockRejectedValueOnce(Error('connection_unavailable'));
  await f.tick(PR_DISCOVERY_RETRY_MS[0]);
  expect(f.ports.discover).toHaveBeenCalledTimes(3);
  for (let i = 0; i < 3; i++) await f.tick(PR_DISCOVERY_RETRY_MS.at(-1)!);
  expect(f.ports.discover).toHaveBeenCalledTimes(3);
  f.push(sha('f'));
  await f.tick(PR_DISCOVERY_SCAN_MS);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(4);
  // An unreadable checkout is reported and does not stop other chats.
  f.ports.pushedBranches.mockRejectedValueOnce(Error('spawn git ENOENT'));
  await expect(f.tick(PR_DISCOVERY_SCAN_MS)).resolves.toBeUndefined();
});

it('parses GitHub remotes and picks the pushed branch of the current head', () => {
  expect(githubRepositoryFromRemote('https://github.com/dimakis/mitzo.git\n')).toBe(
    'dimakis/mitzo',
  );
  expect(githubRepositoryFromRemote('git@github.com:dimakis/mitzo.git')).toBe('dimakis/mitzo');
  expect(githubRepositoryFromRemote('ssh://git@github.com/dimakis/mitzo')).toBe('dimakis/mitzo');
  expect(githubRepositoryFromRemote('/Users/x/mirror.git')).toBeNull();
  expect(githubRepositoryFromRemote('https://gitlab.com/a/b.git')).toBeNull();
  const refs = [
    `*\trefs/heads/local-name\t${sha('a')}\t1700000000\trefs/remotes/origin/feat/upstream`,
    ` \trefs/heads/main\t${sha('m')}\t1700000000\t`,
    ` \trefs/remotes/origin/feat/upstream\t${sha('9')}\t1700000001\t`,
    ` \trefs/remotes/origin/pushed-as\t${sha('a')}\t1700000002\t`,
    ` \trefs/remotes/origin/main\t${sha('a')}\t1700000003\t`,
    ` \trefs/remotes/origin/unrelated\t${sha('f')}\t1700000004\t`,
  ].join('\n');
  expect(pushedBranchesFromRefs('/d', 'o/r', refs)).toEqual([
    {
      directory: '/d',
      repository: 'o/r',
      branch: 'feat/upstream',
      headSha: sha('9'),
      committedAt: 1700000001000,
    },
    {
      directory: '/d',
      repository: 'o/r',
      branch: 'pushed-as',
      headSha: sha('a'),
      committedAt: 1700000002000,
    },
  ]);
  // Detached HEAD: nothing to attribute.
  expect(pushedBranchesFromRefs('/d', 'o/r', refs.replace('*\t', ' \t'))).toEqual([]);
});

it('reads pushed branches from a real checkout and its attached repositories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pr-discovery-'));
  directories.push(root);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    })
      .toString()
      .trim();
  const repo = (cwd: string, remote: string, branch: string, how = 'update by push') => {
    mkdirSync(cwd, { recursive: true });
    git(cwd, 'init', '-q', '--template=', '-b', branch);
    git(cwd, 'remote', 'add', 'origin', remote);
    git(cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
    // What `git push origin HEAD` (or a fetch) records locally, without a network.
    git(cwd, 'update-ref', '-m', how, `refs/remotes/origin/${branch}`, 'HEAD');
    return git(cwd, 'rev-parse', 'HEAD');
  };
  // A reviewer chat that fetched/checked out another chat's PR branch.
  repo(
    join(root, '.repository-tasks', 'reviewing'),
    'https://github.com/dimakis/mitzo.git',
    'feat/someone-else',
    'fetch: storing head',
  );
  const main = repo(root, 'https://github.com/owner/workspace.git', 'task/one');
  const nested = repo(
    join(root, '.repository-tasks', 'mitzo'),
    'https://github.com/dimakis/mitzo.git',
    'feat/watch',
  );
  mkdirSync(join(root, '.repository-tasks', 'not-a-repo'));
  const found = await readPushedBranches(root);
  expect(found.map(({ committedAt: _c, ...b }) => b)).toEqual([
    { directory: root, repository: 'owner/workspace', branch: 'task/one', headSha: main },
    {
      directory: join(root, '.repository-tasks', 'mitzo'),
      repository: 'dimakis/mitzo',
      branch: 'feat/watch',
      headSha: nested,
    },
  ]);
  expect(found[0]!.committedAt).toBeGreaterThan(Date.now() - 600_000);
});
