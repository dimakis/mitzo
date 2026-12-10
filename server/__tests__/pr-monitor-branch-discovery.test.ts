import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PR_DISCOVERY_FIRST_DELAY_MS,
  PR_DISCOVERY_LOCAL_RETRY_CAP_MS,
  PR_DISCOVERY_LOOKUPS_PER_SCAN,
  PR_DISCOVERY_MAX_AGE_MS,
  PR_DISCOVERY_NOT_WATCHABLE_RETRY_MS,
  PR_DISCOVERY_RETRY_MS,
  PR_DISCOVERY_SCAN_MS,
  PR_DISCOVERY_STALL_MS,
  createPrBranchDiscovery,
  githubRepositoryFromRemote,
  pushedBranchesFromRefs,
  readPushedBranches,
  repositoryTaskBranch,
  type PrBranchDiscoveryPorts,
  type PushedBranch,
} from '../pr-monitor-branch-discovery.js';

const logs = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => logs }));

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

it('names the repositories a chat recently pushed to, from the last scan only', async () => {
  const f = fixture();
  expect(f.discovery.pushedRepositories('chat')).toEqual([]);
  f.push(sha('a'));
  await f.tick(0);
  expect(f.discovery.pushedRepositories('chat')).toEqual(['owner/repo']);
  expect(f.discovery.pushedRepositories('other')).toEqual([]);
  // A head older than the discovery window is history, not current work.
  await f.tick(PR_DISCOVERY_MAX_AGE_MS + 1);
  expect(f.discovery.pushedRepositories('chat')).toEqual([]);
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
  // No single read-only connection for the repository: retried slowly (a
  // connection change takes effect without a new push), and a new push still
  // looks up at once.
  f.ports.discover.mockRejectedValueOnce(Error('connection_unavailable'));
  await f.tick(PR_DISCOVERY_RETRY_MS[0]);
  expect(f.ports.discover).toHaveBeenCalledTimes(3);
  await f.tick(PR_DISCOVERY_NOT_WATCHABLE_RETRY_MS - PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(3);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(4);
  f.push(sha('f'));
  await f.tick(PR_DISCOVERY_SCAN_MS);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(5);
  // An unreadable checkout is reported and does not stop other chats.
  f.ports.pushedBranches.mockRejectedValueOnce(Error('spawn git ENOENT'));
  await expect(f.tick(PR_DISCOVERY_SCAN_MS)).resolves.toBeUndefined();
});

it('reports a transient refusal that never clears once, instead of retrying silently forever', async () => {
  const f = fixture();
  f.push(sha('9'));
  f.ports.discover.mockRejectedValue(Error('connection_busy'));
  logs.warn.mockClear();
  await f.tick(0);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  const stalled = () =>
    logs.warn.mock.calls.filter(([, d]) => d?.code === 'pr_watch_lookup_stalled');
  // First refusal at this scan; one just short of the stall bound is quiet.
  expect(f.ports.discover).toHaveBeenCalledTimes(1);
  await f.tick(PR_DISCOVERY_STALL_MS - 1);
  expect(f.ports.discover).toHaveBeenCalledTimes(2);
  expect(stalled()).toHaveLength(0);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(stalled()).toHaveLength(1);
  expect(stalled()[0]![1]).toMatchObject({ cause: 'connection_busy', repository: 'owner/repo' });
  await f.tick(PR_DISCOVERY_STALL_MS);
  expect(stalled()).toHaveLength(1);
});

it('warns once per repository that no single read-only connection covers it', async () => {
  const f = fixture();
  logs.warn.mockClear();
  f.ports.liveChats.mockReturnValue([
    { conversationId: 'a', cwd: '/w/a' },
    { conversationId: 'b', cwd: '/w/b' },
  ]);
  f.push(sha('1'), '/w/a');
  f.push(sha('2'), '/w/b');
  f.ports.discover.mockRejectedValue(Error('connection_unavailable'));
  await f.tick(0);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  await f.tick(PR_DISCOVERY_NOT_WATCHABLE_RETRY_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(4);
  const warned = logs.warn.mock.calls.filter(([, d]) => d?.code === 'connection_unavailable');
  expect(warned).toHaveLength(1);
  expect(warned[0]![1]).toMatchObject({ repository: 'owner/repo', stage: 'discover' });
});

it('asks the operator once per pushed head of an uncovered repository and looks it up at once after approval', async () => {
  const f = fixture();
  const requestCoverage = vi.fn();
  const covered = vi.fn();
  let now = 10 * 86_400_000;
  const discovery = createPrBranchDiscovery({
    ...f.ports,
    requestCoverage,
    covered,
    now: () => now,
  });
  const tick = async (ms: number) => {
    now += ms;
    await discovery.tick();
  };
  let head = sha('a');
  f.ports.pushedBranches.mockImplementation(async (cwd) => [
    {
      directory: cwd,
      repository: 'dimakis/mitzo-core',
      branch: 'feat/x',
      headSha: head,
      committedAt: now,
    },
  ]);
  f.ports.discover.mockRejectedValue(Error('repository_not_in_connection_scope'));
  logs.warn.mockClear();
  await tick(0);
  await tick(PR_DISCOVERY_SCAN_MS);
  expect(requestCoverage).toHaveBeenCalledWith({
    conversationId: 'chat',
    repository: 'dimakis/mitzo-core',
    headSha: sha('a'),
  });
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      code: 'repository_not_in_connection_scope',
      repository: 'dimakis/mitzo-core',
      remedy: expect.stringContaining('Approve the PR Watch card'),
    }),
  );
  // Retried slowly without asking again for the same head.
  await tick(PR_DISCOVERY_NOT_WATCHABLE_RETRY_MS);
  expect(f.ports.discover).toHaveBeenCalledTimes(2);
  expect(requestCoverage).toHaveBeenCalledTimes(1);
  // A new push asks again (the coverage owner keeps a single card).
  head = sha('b');
  await tick(PR_DISCOVERY_SCAN_MS);
  await tick(PR_DISCOVERY_SCAN_MS);
  expect(requestCoverage).toHaveBeenCalledTimes(2);
  // Approved: the next tick (well inside two minutes) looks the branch up,
  // instead of waiting for the 30-minute not-watchable retry.
  f.ports.discover.mockReset();
  f.ports.discover.mockResolvedValue({ found: true, registered: [{ pr: 3, started: true }] });
  discovery.retryRepository('Dimakis/Mitzo-Core');
  await tick(1_000);
  expect(f.ports.discover).toHaveBeenCalledTimes(1);
  expect(covered).toHaveBeenCalledWith('dimakis/mitzo-core');
  // A failing card port is reported, not swallowed, and discovery continues.
  requestCoverage.mockImplementation(() => {
    throw Error('notice store closed');
  });
  f.ports.discover.mockRejectedValue(Error('repository_not_in_connection_scope'));
  head = sha('c');
  logs.error.mockClear();
  await tick(PR_DISCOVERY_SCAN_MS);
  await tick(PR_DISCOVERY_SCAN_MS);
  expect(logs.error).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ code: 'pr_watch_coverage_request_failed' }),
  );
  // A connection change in progress is transient: the same head asks again soon.
  requestCoverage.mockReset();
  requestCoverage.mockImplementationOnce(() => {
    throw Error('connection_busy');
  });
  head = sha('d');
  await tick(PR_DISCOVERY_SCAN_MS);
  await tick(PR_DISCOVERY_SCAN_MS);
  await tick(PR_DISCOVERY_SCAN_MS);
  expect(requestCoverage.mock.calls.map(([input]) => input.headSha)).toEqual([sha('d'), sha('d')]);
});

it('looks up a local-only task branch by its exact head, retrying at most every 10 minutes', async () => {
  const f = fixture();
  const branch = 'mitzo/repo-f1d5e93b-e95d-8ba7-9d82-ede8a894ad49';
  f.ports.pushedBranches.mockResolvedValue([
    {
      directory: '/work/chat',
      repository: 'owner/repo',
      branch,
      headSha: sha('a'),
      committedAt: 10 * 86_400_000,
      ownTask: true,
      localOnly: true,
    },
  ]);
  await f.tick(0);
  await f.tick(PR_DISCOVERY_SCAN_MS);
  expect(f.ports.discover).toHaveBeenLastCalledWith({
    conversationId: 'chat',
    repository: 'owner/repo',
    branch,
    headSha: sha('a'),
  });
  // Not found yet: the retry schedule is capped at 10 minutes for local-only heads.
  for (const delay of PR_DISCOVERY_RETRY_MS) {
    const calls = f.ports.discover.mock.calls.length;
    await f.tick(Math.min(delay, PR_DISCOVERY_LOCAL_RETRY_CAP_MS));
    expect(f.ports.discover).toHaveBeenCalledTimes(calls + 1);
  }
  expect(PR_DISCOVERY_RETRY_MS.at(-1)!).toBeGreaterThan(PR_DISCOVERY_LOCAL_RETRY_CAP_MS);
});

it("attributes only the worktree's own task branch without a remote-tracking ref", () => {
  const own = 'mitzo/repo-f1d5e93b-e95d-8ba7-9d82-ede8a894ad49';
  expect(
    repositoryTaskBranch('/m/.claude/repository-tasks/repo-f1d5e93b-e95d-8ba7-9d82-ede8a894ad49'),
  ).toBe(own);
  expect(repositoryTaskBranch('/m/.repository-tasks/mitzo')).toBeNull();
  expect(repositoryTaskBranch('/m/repo-not-a-workspace-id')).toBeNull();
  const refs = (headBranch: string, headSha: string) =>
    [
      `*\trefs/heads/${headBranch}\t${headSha}\t1700000000\t`,
      ` \trefs/remotes/origin/main\t${sha('m')}\t1690000000\t`,
    ].join('\n');
  // Pushed from a linked worktree or the managed publisher: no remote ref.
  expect(pushedBranchesFromRefs('/d', 'o/r', refs(own, sha('a')), own)).toEqual([
    {
      directory: '/d',
      repository: 'o/r',
      branch: own,
      headSha: sha('a'),
      committedAt: 1700000000000,
      ownTask: true,
      localOnly: true,
    },
  ]);
  // Still at the base commit: nothing to look up.
  expect(pushedBranchesFromRefs('/d', 'o/r', refs(own, sha('m')), own)).toEqual([]);
  // Another chat's task branch checked out here is never attributed.
  const other = 'mitzo/repo-00000000-0000-4000-8000-000000000000';
  expect(pushedBranchesFromRefs('/d', 'o/r', refs(other, sha('a')), own)).toEqual([]);
  // Not a task worktree: the remote-tracking rule applies unchanged.
  expect(pushedBranchesFromRefs('/d', 'o/r', refs(own, sha('a')))).toEqual([]);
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

it('finds the own branch of a linked repository-task worktree whose push left no remote-tracking ref', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pr-discovery-worktree-'));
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
  // The shared repository (like ~/redhat/mgmt) with a fetched origin/main.
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-q', '--template=', '-b', 'main');
  git(source, 'remote', 'add', 'origin', 'https://github.com/dimakis/mgmt.git');
  git(source, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(source, 'update-ref', '-m', 'fetch: fast-forward', 'refs/remotes/origin/main', 'HEAD');
  const id = 'f1d5e93b-e95d-8ba7-9d82-ede8a894ad49';
  const tasks = join(root, 'repository-tasks');
  // This chat's task worktree: committed and pushed by a route that recorded
  // no remote-tracking ref.
  const own = join(tasks, `repo-${id}`);
  git(source, 'worktree', 'add', '-q', '-b', `mitzo/repo-${id}`, own, 'main');
  expect(await readPushedBranches(own)).toEqual([]); // still the base commit
  git(own, 'commit', '-q', '--allow-empty', '-m', 'work');
  const head = git(own, 'rev-parse', 'HEAD');
  const found = await readPushedBranches(own);
  expect(found.map(({ committedAt: _c, ...b }) => b)).toEqual([
    {
      directory: own,
      repository: 'dimakis/mgmt',
      branch: `mitzo/repo-${id}`,
      headSha: head,
      ownTask: true,
      localOnly: true,
    },
  ]);
  // Another chat's task branch, fetched and checked out in a second worktree,
  // never makes that worktree's chat its owner.
  const otherId = '00000000-0000-4000-8000-000000000000';
  git(
    source,
    'update-ref',
    '-m',
    'fetch: storing head',
    `refs/remotes/origin/mitzo/repo-${otherId}`,
    head,
  );
  const reviewer = join(tasks, 'repo-11111111-1111-4111-8111-111111111111');
  git(
    source,
    'worktree',
    'add',
    '-q',
    '-b',
    `mitzo/repo-${otherId}`,
    reviewer,
    `origin/mitzo/repo-${otherId}`,
  );
  expect(await readPushedBranches(reviewer)).toEqual([]);
});
