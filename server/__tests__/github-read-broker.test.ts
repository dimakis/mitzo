import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EventStore } from '../../packages/protocol/src/event-store.js';
import { GitHubReadAdmission } from '../github-read-admission.js';
import {
  GitHubQuotaWaitError,
  GitHubReadBroker,
  type GitHubConditionalTransport,
} from '../github-read-broker.js';
import {
  startGitHubReadAgentChannel,
  type GitHubReadAgentChannel,
} from '../github-read-agent-channel.js';
import { githubReadShimAdmissible } from '../github-read-agent-launch.js';
import { isTrustedGitHubEndpoint } from '../trusted-native-operation.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** A fake GitHub REST API that charges like the real one: 200s spend one unit
 * of the account limit, 304s answered to a matching If-None-Match spend none. */
function fakeGitHub(start = 5000) {
  const state = { remaining: start, charged: 0, notModified: 0, calls: [] as string[] };
  const resetAt = Math.floor(Date.now() / 1000) + 3600;
  const versions = new Map<string, number>();
  const transport: GitHubConditionalTransport = async (endpoint, etag) => {
    state.calls.push(endpoint);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const version = versions.get(endpoint) ?? 1;
    const current = `"${endpoint.replace(/[^a-z0-9]/gi, '')}-${version}"`;
    const headers = (remaining: number) => ({
      'x-ratelimit-resource': 'core',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-reset': String(resetAt),
      etag: current,
    });
    if (etag === current || etag === `W/${current}`) {
      state.notModified++;
      return { status: 304, headers: headers(state.remaining), body: '' };
    }
    if (state.remaining === 0)
      return {
        status: 403,
        headers: headers(0),
        body: JSON.stringify({ message: 'API rate limit exceeded' }),
      };
    state.remaining--;
    state.charged++;
    const body =
      endpoint === '/user'
        ? JSON.stringify({ id: 42, login: 'owner' })
        : JSON.stringify({ endpoint, version });
    return { status: 200, headers: headers(state.remaining), body };
  };
  return {
    state,
    transport,
    bump: (endpoint: string) => versions.set(endpoint, (versions.get(endpoint) ?? 1) + 1),
  };
}

function fixture(options: ConstructorParameters<typeof GitHubReadBroker>[4] = {}, start = 5000) {
  const store = new EventStore(':memory:');
  cleanup.push(() => store.close());
  const github = fakeGitHub(start);
  const admission = new GitHubReadAdmission(store.githubReadQuota);
  const broker = new GitHubReadBroker(
    admission,
    store.githubReadQuota,
    github.transport,
    'trusted-native-github-agents',
    options,
  );
  return { store, quota: store.githubReadQuota, github, admission, broker };
}

const signal = () => new AbortController().signal;

it('shares one budget across concurrent chats: identical reads coalesce and later polls revalidate uncharged', async () => {
  let now = Date.now();
  const { quota, github, broker } = fixture({ now: () => now });
  // Twelve chats poll the same PR at once.
  const first = await Promise.all(
    Array.from({ length: 12 }, () => broker.read('/repos/o/r/pulls/7', { signal: signal() })),
  );
  expect(new Set(first.map((r) => r.body)).size).toBe(1);
  expect(first.filter((r) => r.source === 'network')).toHaveLength(1);
  expect(first.filter((r) => r.source === 'coalesced')).toHaveLength(11);
  // One identity attestation and one endpoint read reached GitHub.
  expect(github.state.charged).toBe(2);
  // Within the freshness window every chat is answered from memory.
  await Promise.all(
    Array.from({ length: 12 }, () => broker.read('/repos/o/r/pulls/7', { signal: signal() })),
  );
  expect(github.state.calls).toHaveLength(2);
  // A later poll cycle revalidates: /user and the PR both answer 304.
  now += 11_000;
  const later = await broker.read('/repos/o/r/pulls/7', { signal: signal() });
  expect(later).toMatchObject({ source: 'revalidated', body: first[0].body });
  expect(github.state).toMatchObject({ charged: 2, notModified: 2 });
  // The shared owner charged exactly what GitHub charged.
  expect(quota.inspect('github:42')).toMatchObject({ charged: 2, remaining: 4998 });
  // A changed PR is fetched again and charged once.
  github.bump('/repos/o/r/pulls/7');
  now += 11_000;
  expect((await broker.read('/repos/o/r/pulls/7', { signal: signal() })).source).toBe('network');
  expect(quota.inspect('github:42')).toMatchObject({ charged: 3, remaining: 4997 });
  expect(broker.stats).toMatchObject({ coalesced: 11, cacheHits: 12, revalidated: 1 });
});

it('GitHubRead identity attestation and agent reads draw on the same principal budget', async () => {
  const { quota, github, broker } = fixture();
  await broker.attest(signal(), undefined, 'trusted-native-github');
  await broker.read('/repos/o/r', { signal: signal() });
  // The agent read's /user attestation revalidated the GitHubRead one: uncharged.
  expect(github.state).toMatchObject({ charged: 2, notModified: 1 });
  expect(quota.inspect('github:42').charged).toBe(2);
});

it('answers /user from the conditional attestation without a second identity dispatch', async () => {
  const { github, quota, broker } = fixture();
  const first = await broker.read('/user', { signal: signal() });
  expect(first).toMatchObject({ status: 200 });
  expect(JSON.parse(first.body)).toEqual({ id: 42, login: 'owner' });
  expect(github.state.calls).toEqual(['/user']);
  await broker.read('/user', { signal: signal() });
  expect(github.state).toMatchObject({ charged: 1, notModified: 1 });
  expect(quota.inspect('github:42').charged).toBe(1);
});

it('keeps the cache byte bound exact when a revalidated entry was evicted in flight', async () => {
  let now = Date.now();
  const { broker } = fixture({ now: () => now, maxEntries: 1 });
  const cache = (
    broker as unknown as { entries: { bytes: number; entries: Map<string, { body: string }> } }
  ).entries;
  const bytes = () => cache.bytes;
  await broker.read('/repos/o/r/pulls/1', { signal: signal() });
  const size = bytes();
  now += 11_000;
  // Pull 1 revalidates while pull 2 is stored and evicts it.
  const [revalidated] = await Promise.all([
    broker.read('/repos/o/r/pulls/1', { signal: signal() }),
    broker.read('/repos/o/r/pulls/2', { signal: signal() }),
  ]);
  expect(revalidated.source).toBe('revalidated');
  expect(bytes()).toBe(size);
  const { entries } = cache;
  expect(entries.size).toBe(1);
  expect(bytes()).toBe([...entries.values()].reduce((n, e) => n + Buffer.byteLength(e.body), 0));
});

it('reports the minute window opening from charged reads only', () => {
  const { quota } = fixture();
  const now = Date.now();
  quota.observe('github:42', { limit: 5000, remaining: 4000, resetAt: now + 3600000 }, now);
  const reserve = (at: number, connectionId: string) => {
    const id = quota.requestId(at);
    quota.reserve({
      requestId: id,
      principalId: 'github:42',
      connectionId,
      background: false,
      cost: 1,
      now: at,
      probe: true,
    });
    quota.start(id, at);
    return id;
  };
  // An early 304 revalidation, then 60 charged reads 20 s later.
  const early = reserve(now - 40000, 'early');
  quota.settleNotModified(early);
  quota.finish(early);
  for (let i = 0; i < 60; i++) quota.finish(reserve(now - 20000, `c${i}`));
  const refused = (() => {
    try {
      reserve(now, 'next');
    } catch (error) {
      return error as Error & { retryAt?: number };
    }
  })();
  expect(refused?.message).toBe('quota_delayed');
  expect(refused?.retryAt).toBe(now - 20000 + 60001);
});

it('settles a confirmed 304 uncharged exactly once and never refunds uncertain outcomes', () => {
  const { quota } = fixture();
  const now = Date.now();
  quota.observe('github:42', { limit: 5000, remaining: 4000, resetAt: now + 3600000 }, now);
  let connection = 0;
  const reserve = () => {
    const id = quota.requestId(now);
    quota.reserve({
      requestId: id,
      principalId: 'github:42',
      connectionId: `c${connection++}`,
      background: false,
      cost: 1,
      now,
      probe: true,
    });
    return id;
  };
  const unstarted = reserve();
  expect(() => quota.settleNotModified(unstarted)).toThrow('reservation_consumed');
  const notModified = reserve();
  quota.start(notModified, now);
  expect(quota.inspect('github:42')).toMatchObject({ charged: 2, remaining: 3998 });
  quota.settleNotModified(notModified);
  expect(quota.inspect('github:42')).toMatchObject({ charged: 1, remaining: 3999 });
  expect(() => quota.settleNotModified(notModified)).toThrow('reservation_consumed');
  quota.finish(notModified);
  const finished = reserve();
  quota.start(finished, now);
  quota.finish(finished);
  expect(() => quota.settleNotModified(finished)).toThrow('reservation_consumed');
  expect(quota.inspect('github:42')).toMatchObject({ charged: 2, remaining: 3998 });
});

it('keeps 304 revalidations out of the per-minute read window', async () => {
  let now = Date.now();
  const { github, broker } = fixture({ now: () => now, freshMs: 0 });
  // Two charged reads, then two 304 revalidations (identity + endpoint) per later
  // read. Were 304s counted, the window would hold 2 + 2 * 29 = 60 requests before
  // read 31 and refuse it; 32 reads cross that boundary with one read of margin.
  for (let i = 0; i < 32; i++) await broker.read('/repos/o/r/pulls/1', { signal: signal() });
  now += 1;
  expect(github.state.charged).toBe(2);
  expect(github.state.notModified).toBe(62);
});

it('turns budget exhaustion into a bounded, named wait instead of an opaque 403', async () => {
  // GitHub reports 1,000 left: the 20% reserve floor (1,000) is reached.
  const { broker, github } = fixture({}, 1002);
  await broker.read('/repos/o/r', { signal: signal() });
  expect(github.state.remaining).toBe(1000);
  const onWait = vi.fn();
  const refused = await broker
    .read('/repos/o/r/pulls/2', { signal: signal(), onWait })
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(GitHubQuotaWaitError);
  const wait = refused as GitHubQuotaWaitError;
  expect(wait.reason).toMatch(/20% reserve \(1000\/5000 left\) until the hourly reset/);
  expect(wait.retryAt).toBeGreaterThan(Date.now() + 3_000_000);
  expect(wait.message).toMatch(/^GitHub REST quota wait: .*next admission at .*60s wait bound/);
  // The refusal was immediate and sent nothing to GitHub.
  expect(onWait).not.toHaveBeenCalled();
  expect(github.state.calls).toHaveLength(2);
});

it("names GitHub's own exhausted-limit 403", async () => {
  const store = new EventStore(':memory:');
  cleanup.push(() => store.close());
  const github = fakeGitHub();
  const reset = Math.floor(Date.now() / 1000) + 900;
  // Other clients (Centaur, direct gh) exhausted the account behind our back.
  const broker = new GitHubReadBroker(
    new GitHubReadAdmission(store.githubReadQuota),
    store.githubReadQuota,
    async (endpoint, etag, s) =>
      endpoint === '/user'
        ? github.transport(endpoint, etag, s)
        : {
            status: 403,
            headers: {
              'x-ratelimit-resource': 'core',
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(reset),
            },
            body: JSON.stringify({ message: 'API rate limit exceeded' }),
          },
    'agents',
  );
  const refused = await broker
    .read('/repos/o/r/issues', { signal: signal() })
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(GitHubQuotaWaitError);
  expect(refused).toMatchObject({
    retryAt: reset * 1000,
    reason: 'GitHub reports the account REST limit is exhausted',
  });
});

it('waits, visibly and within the bound, for the shared minute window', async () => {
  const { quota, broker } = fixture();
  await broker.read('/repos/o/r', { signal: signal() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const now = Date.now();
  // Other chats filled the 60-read window 30 seconds ago.
  for (let i = 0; i < 58; i++) {
    const id = quota.requestId(now - 30000);
    quota.reserve({
      requestId: id,
      principalId: 'github:42',
      connectionId: 'other',
      background: false,
      cost: 1,
      now: now - 30000,
      probe: true,
    });
    quota.start(id, now - 30000);
    quota.finish(id);
  }
  const notices: { retryAt: number; reason: string }[] = [];
  const read = broker.read('/repos/o/r/pulls/3', {
    signal: signal(),
    onWait: (notice) => notices.push(notice),
  });
  await vi.advanceTimersByTimeAsync(31_000);
  await expect(read).resolves.toMatchObject({ source: 'network' });
  expect(notices[0].reason).toMatch(/per-minute GitHub read window/);
  expect(notices[0].retryAt - now).toBeGreaterThan(25_000);
  expect(notices[0].retryAt - now).toBeLessThanOrEqual(60_000);
});

const jq = ['/usr/bin/jq', '/opt/homebrew/bin/jq', '/usr/local/bin/jq'].find((path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

async function channelFixture(start = 5000) {
  const base = await mkdtemp(join(tmpdir(), 'mgh-'));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const realGh = join(base, 'real-gh');
  await writeFile(realGh, '#!/bin/sh\necho "real gh: $*"\n', { mode: 0o755 });
  const f = fixture({}, start);
  const channel: GitHubReadAgentChannel = await startGitHubReadAgentChannel({
    broker: f.broker,
    isEndpoint: isTrustedGitHubEndpoint,
    gh: realGh,
    base,
  });
  cleanup.push(() => channel.close());
  const gh = (
    args: string[],
    env: Record<string, string> = channel.environment(process.env.PATH),
  ) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(join(channel.binDirectory, 'gh'), args, { env }, (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
      ),
    );
  return { ...f, channel, gh, base };
}

it('routes concurrent chat gh api reads through the shared broker and passes writes to the real gh', async () => {
  const { gh, github, quota } = await channelFixture();
  const chats = await Promise.all(
    Array.from({ length: 6 }, () => gh(['api', 'repos/o/r/pulls/9'])),
  );
  for (const chat of chats) {
    expect(chat.code).toBe(0);
    expect(JSON.parse(chat.stdout)).toEqual({ endpoint: '/repos/o/r/pulls/9', version: 1 });
  }
  expect(github.state.charged).toBe(2);
  expect(quota.inspect('github:42').charged).toBe(2);
  if (jq) {
    const filtered = await gh(['api', '/repos/o/r/pulls/9', '--jq', '.endpoint']);
    expect(filtered.stdout).toBe('/repos/o/r/pulls/9\n');
  }
  // Writes, GraphQL commands and unsupported read shapes run the real gh.
  expect((await gh(['pr', 'create', '--fill'])).stdout).toBe('real gh: pr create --fill\n');
  expect((await gh(['api', '-X', 'POST', 'repos/o/r/issues'])).stdout).toBe(
    'real gh: api -X POST repos/o/r/issues\n',
  );
  expect((await gh(['api', 'graphql', '-f', 'query=x'])).stdout).toMatch(/^real gh: api graphql/);
  expect(github.state.calls).toHaveLength(2);
  // The recommended auth check is answered by the conditional attestation:
  // no notice, no fallback, no extra charge.
  const user = await gh(['api', 'user']);
  expect(user).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(user.stdout)).toEqual({ id: 42, login: 'owner' });
  expect(github.state).toMatchObject({ charged: 2, notModified: 1 });
});

it('names the quota wait in the chat and falls back visibly when the broker is unreachable', async () => {
  const { gh, channel } = await channelFixture(1002);
  await gh(['api', 'repos/o/r']);
  const exhausted = await gh(['api', 'repos/o/r/pulls/1']);
  expect(exhausted.code).toBe(1);
  expect(exhausted.stderr).toMatch(
    /^mitzo-gh: GitHub REST quota wait: the shared REST budget reached its 20% reserve .*Next admission at \d\d:\d\d:\d\dZ \(about \d+ min\), beyond the 60s wait bound.*PR Watch/,
  );
  const forged = await gh(['api', 'repos/o/r'], {
    ...channel.environment(process.env.PATH),
    MITZO_GITHUB_READ_CAPABILITY: 'forged',
  });
  expect(forged.stdout).toBe('real gh: api repos/o/r\n');
  expect(forged.stderr).toMatch(/broker unavailable \(capability_rejected\); running gh directly/);
});

it('admits the shim only where the chat can read and cannot write it', () => {
  const bin = '/Users/me/Library/Caches/mitzo-github-read/run-1-x/bin';
  const policy = { readableRoots: ['/'], deniedRoots: ['/Users/me/.ssh'], workspaceRoots: ['/w'] };
  expect(githubReadShimAdmissible(bin, policy)).toBe(true);
  expect(githubReadShimAdmissible(bin, { ...policy, workspaceRoots: ['/Users/me'] })).toBe(false);
  expect(githubReadShimAdmissible(bin, { ...policy, deniedRoots: ['/Users/me/Library'] })).toBe(
    false,
  );
  expect(githubReadShimAdmissible(bin, { ...policy, readableRoots: ['/w'] })).toBe(false);
  expect(
    githubReadShimAdmissible(bin, { ...policy, temporaryRoots: ['/Users/me/Library/Caches'] }),
  ).toBe(false);
});
