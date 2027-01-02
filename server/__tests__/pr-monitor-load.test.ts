import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EventStore,
  GITHUB_READ_BACKGROUND_BURST,
} from '../../packages/protocol/src/event-store.js';
import { createPrMonitorDelivery } from '../pr-monitor-delivery.js';
import { createPrMonitorObservationRuntime } from '../pr-monitor-runtime.js';
import { SessionPromptService } from '../session-prompt-service.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';

/** PR Watch under a realistic shared load, through the actual observer, GitHub
 * reader, admission and quota owner, against a fake GitHub with ETag semantics
 * (an unchanged representation answers 304 and is not charged). Time is
 * virtual: each read takes 450 ms, as measured against GitHub. */
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const READ_MS = 450;
const TICK_MS = 5_000;
const LIMIT = 5_000;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  // An admission wait passes virtual time instead of real time.
  vi.stubGlobal('setTimeout', (fn: () => void, ms = 0) => {
    vi.setSystemTime(Date.now() + ms);
    queueMicrotask(fn);
    return 0;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  vi.useRealTimers();
});
const sha = (n: number, push = 0) => (n * 1000 + push).toString(16).padStart(40, '0');
const centaurFollowUp = (head: string) =>
  `<!-- centaur:sha:${head} -->\n## Centaur Review\n\nFound **1** issue(s).\n\n### Convergence\n**Recommendation:** \`merge\` — ok\n\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 1\n- Repeated/deferred findings: 0\n`;

type Pull = { id: string; chat: string; number: number; push: number; verdictAt: number | null };

function world(options: {
  pulls: number;
  agentReadsPerMinute: number;
  /** GitHub reads already spent this hour. */
  used?: number;
}) {
  const root = mkdtempSync(join(tmpdir(), 'pr-load-'));
  const path = join(root, 'events.db');
  const store = new EventStore(path);
  // Crash durability is not under test; syncing every lease check dominates.
  (store as unknown as { db: Database.Database }).db.pragma('synchronous = OFF');
  const prompts = new SessionPromptStore(path);
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(() => store.close());
  cleanup.push(() => prompts.close());
  let used = options.used ?? 0;
  const stats = { reads: 0, charged: 0, agentRefused: 0, lowestRemaining: LIMIT - used };
  const pulls: Pull[] = [];
  const scopeOf = (p: Pull) => ({
    connectionId: CONNECTION,
    connectionRevision: '1',
    githubPrincipalId: 'github:42',
    repositoryId: 'repo-node',
    prNodeId: `pr-${p.number}`,
  });
  const quotaHeaders = () => ({
    'x-ratelimit-resource': 'core',
    'x-ratelimit-limit': String(LIMIT),
    'x-ratelimit-remaining': String(LIMIT - used),
    'x-ratelimit-reset': String((START + 60 * MINUTE) / 1000),
  });
  const charge = () => {
    used++;
    stats.lowestRemaining = Math.min(stats.lowestRemaining, LIMIT - used);
  };
  const body = (endpoint: string): unknown => {
    if (endpoint === '/user') return { id: 42, login: 'owner' };
    const number = Number(/(?:pulls|issues)\/(\d+)/.exec(endpoint)?.[1]);
    const head = /commits\/([a-f0-9]{40})/.exec(endpoint)?.[1];
    const p = pulls.find((x) => x.number === number || sha(x.number, x.push) === head);
    if (!p) return [];
    if (endpoint.endsWith(`/pulls/${p.number}`))
      return {
        node_id: `pr-${p.number}`,
        number: p.number,
        title: 'PR',
        state: 'open',
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: { sha: sha(p.number, p.push) },
        base: {
          sha: 'b'.repeat(40),
          repo: { node_id: 'repo-node', name: 'repo', owner: { login: 'owner' } },
        },
      };
    if (endpoint.includes('/check-runs'))
      return {
        total_count: 1,
        check_runs: [
          {
            id: p.number,
            name: 'ci',
            head_sha: sha(p.number, p.push),
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-03T09:00:00Z',
            completed_at: '2026-12-03T09:15:00Z',
            app: { id: 15368 },
            check_suite: { id: p.number },
          },
        ],
      };
    if (endpoint.includes('/issues/') && p.verdictAt !== null && Date.now() >= p.verdictAt)
      return [
        {
          id: 9000 + p.number,
          body: centaurFollowUp(sha(p.number, p.push)),
          updated_at: new Date(p.verdictAt).toISOString(),
          user: { login: 'owner' },
        },
      ];
    return [];
  };
  const transport = vi.fn(async (endpoint: string, ...rest: unknown[]) => {
    vi.setSystemTime(Date.now() + READ_MS);
    stats.reads++;
    const data = body(endpoint);
    const etag = `"${JSON.stringify(data).length}-${endpoint.length}-${JSON.stringify(data).slice(0, 0)}${hash(data)}"`;
    const known = rest.find((v): v is string => typeof v === 'string' && v.startsWith('"'));
    if (known === etag) return { status: 304, headers: { ...quotaHeaders(), etag }, data: null };
    charge();
    stats.charged++;
    return { status: 200, headers: { ...quotaHeaders(), etag }, data };
  });
  const runtime = createPrMonitorObservationRuntime({
    eventStore: store,
    consent: {
      hasPersistentRevocationAuthority: () => true,
      isInteractive: () => true,
      isLoginCurrent: () => true,
      assertConversation: () => undefined,
      connection: (s) => scopeOf(pulls.find((p) => p.id === s.id)!),
    },
    transport,
    eligibleAuthors: ['owner'],
    liveOwners: () => live,
  });
  /** Chats with a live session, and chats that are mid-turn. */
  const live = new Set<string>();
  const busy = new Set<string>();
  const delivered: { chat: string; text: string; at: number }[] = [];
  const service = new SessionPromptService(
    prompts,
    {
      authorized: () => true,
      inspect: async (id) => ({ busy: busy.has(id) }),
      deliver: async (d, _signal, current) => {
        current();
        delivered.push({ chat: d.recipientSessionId, text: sessionPromptText(d), at: Date.now() });
      },
      receipt: () => 'absent',
      close: () => undefined,
    },
    {
      // The harness awaits each observation pass itself (run), so a wake is
      // only dispatched after it: slower than production, never faster.
      reconcileDue: async () => undefined,
      stopConversation: () => undefined,
      close: async () => undefined,
      wakes: createPrMonitorDelivery({
        store: store.prMonitor,
        execution: (chat) => EXECUTION(chat),
        hasPersistentRevocationAuthority: () => true,
        isLoginCurrent: () => true,
        fence: () => undefined,
      }),
    },
  );
  cleanup.push(() => service.close());
  const watch = (number: number, verdictAt: number | null = null) => {
    const p: Pull = { id: randomUUID(), chat: `chat-${number}`, number, push: 0, verdictAt };
    pulls.push(p);
    store.upsertSession({ sessionId: p.chat });
    store.prMonitor.create(randomUUID(), {
      version: 1,
      id: p.id,
      revision: 1,
      operatorId: 'ordinary:user',
      conversationId: p.chat,
      github: {
        connectionId: CONNECTION,
        identityRevision: '1',
        repositoryId: 'repo-node',
        prNodeId: `pr-${number}`,
        owner: 'owner',
        name: 'repo',
        pr: number,
      },
      execution: EXECUTION(p.chat),
      head: null,
      watch: null,
      autoFix: null,
      merge: null,
      lifecycle: 'paused',
      lastAttemptAt: null,
      lastSuccessfulRefreshAt: null,
      nextRefreshAt: null,
      snapshotRevision: 0,
      eligibilityRevision: 0,
      eligibilityDigest: '0'.repeat(64),
    });
    runtime.consent.startStanding(
      { id: 'login', expiresAt: START + 24 * 60 * MINUTE },
      {
        requestId: randomUUID(),
        conversationId: p.chat,
        subscriptionId: p.id,
        expectedRevision: 1,
        expectedAuthorityRevision: 0,
        grantedBy: 'agent-publish',
      },
    );
    return p;
  };
  for (let n = 1; n <= options.pulls; n++) watch(n);
  let agentDebt = 0;
  const agents = (elapsed: number) => {
    agentDebt += (options.agentReadsPerMinute * elapsed) / MINUTE;
    for (; agentDebt >= 1; agentDebt--) {
      const now = Date.now();
      try {
        const r = store.githubReadQuota.reserve({
          requestId: store.githubReadQuota.requestId(now),
          principalId: 'github:42',
          connectionId: 'agents',
          background: false,
          cost: 1,
          now,
          probe: true,
        });
        store.githubReadQuota.start(r.id, now);
        charge();
        store.githubReadQuota.observe(
          'github:42',
          { limit: LIMIT, remaining: LIMIT - used, resetAt: START + 60 * MINUTE },
          now,
        );
        store.githubReadQuota.finish(r.id);
      } catch {
        stats.agentRefused++;
      }
    }
  };
  /** Use up what the background share allows by now, as a burst of routine
   * refreshes does. */
  const raw = new Database(path);
  cleanup.push(() => raw.close());
  const exhaustShare = () => {
    const q = store.githubReadQuota.inspect('github:42');
    const elapsed = (Date.now() - q.epochStart) / (q.resetAt - q.epochStart);
    const spent = GITHUB_READ_BACKGROUND_BURST + Math.ceil(q.allocation * elapsed);
    raw.prepare("UPDATE github_read_quota SET data=json_set(data,'$.spent',?)").run(spent);
  };
  const view = (p: Pull) => store.prMonitor.read('ordinary:user', p.chat, p.id);
  /** Advance virtual time the way the scheduler does: one passive pass at a
   * time, started at most every five seconds. */
  const run = async (until: number, onTick?: () => boolean | void) => {
    while (Date.now() < START + until) {
      const at = Date.now();
      await runtime.reconcileDue();
      await service.tick();
      vi.setSystemTime(Math.max(Date.now(), at + TICK_MS));
      agents(Date.now() - at);
      if (onTick?.()) return;
    }
  };
  return {
    store,
    stats,
    pulls,
    watch,
    view,
    run,
    live,
    busy,
    delivered,
    prompts,
    exhaustShare,
  };
}
const EXECUTION = (_chat: string) => ({
  binding: {
    version: 2 as const,
    account: { accountId: 'a', provider: 'openai-codex' as const, profileRevision: '1' },
    harness: { implementation: 'codex' as const },
    execution: { location: 'local' as const, targetId: 'mac', targetRevision: '1' },
  },
  selectionRevision: '1',
  profileRevision: '1',
  workspaceId: 'w',
});
const CONNECTION = '9c6bb0d4-081f-4f55-86f8-60c703452053';
const hash = (value: unknown) => {
  let h = 0;
  for (const c of JSON.stringify(value)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
};

it('wakes the owner of a merge verdict with one open finding posted before the first read', async () => {
  // mitzo-core#251: its Watch started while 80 others used up the quota, and
  // Centaur's report arrived before its first read, which then hid it.
  const w = world({ pulls: 80, agentReadsPerMinute: 20 });
  await w.run(1 * MINUTE);
  const posted = Date.now() + 20_000;
  const late = w.watch(251, posted);
  const old = w.watch(252, START - MINUTE);
  w.live.add(late.chat).add(old.chat);
  w.exhaustShare();
  vi.setSystemTime(posted + 1_000); // the first read has not happened yet
  expect(w.view(late).baselinePending).toBe(true);
  await w.run(12 * MINUTE, () => w.delivered.length > 0);
  expect(w.delivered).toHaveLength(1);
  expect(w.delivered[0]!.chat).toBe(late.chat);
  expect(w.delivered[0]!.text).toContain('lists follow-up or deferred findings');
  expect(w.delivered[0]!.at - posted).toBeLessThanOrEqual(3 * MINUTE);
  // A report that was already there when its Watch started stays silent.
  expect(w.view(old).baselinePending).toBe(false);
  expect(w.view(old).events.map((e) => e.disposition)).not.toContain('actionable');
});

it('reads every watched PR under load, then re-reads unchanged ones for free', async () => {
  const w = world({ pulls: 4, agentReadsPerMinute: 20 });
  await w.run(1 * MINUTE);
  const reads = () => w.pulls.map((p) => w.view(p).counters.observations);
  expect(Math.min(...reads())).toBeGreaterThanOrEqual(1);
  const before = { charged: w.stats.charged, observed: reads().reduce((a, b) => a + b, 0) };
  await w.run(4 * MINUTE);
  expect(reads().reduce((a, b) => a + b, 0) - before.observed).toBeGreaterThanOrEqual(4);
  expect(w.stats.charged - before.charged).toBe(0);
});

/** A wake recorded while its chat is mid-turn; then the background share runs
 * out, so the PR's evidence can no longer be refreshed at routine priority. */
async function heldWake() {
  const w = world({ pulls: 3, agentReadsPerMinute: 6 });
  const pull = w.pulls[0]!;
  w.live.add(pull.chat);
  w.busy.add(pull.chat);
  await w.run(MINUTE / 2);
  expect(w.view(pull).baselinePending).toBe(false);
  pull.verdictAt = Date.now();
  const wakes = () => w.prompts.deliveries().filter((d) => d.recipientSessionId === pull.chat);
  await w.run(8 * MINUTE, () => wakes().length > 0);
  expect(wakes()).toMatchObject([{ state: 'pending' }]);
  const starve = w.exhaustShare;
  // Nothing is due until the PR's next refresh: go there instead of ticking.
  vi.setSystemTime(w.view(pull).subscription.nextRefreshAt! - TICK_MS);
  starve();
  await w.run(20 * MINUTE, () => {
    starve();
    return !w.store.prMonitor.evidenceCurrent(w.view(pull), Date.now());
  });
  expect(w.pulls.map((p) => w.view(p).diagnostic?.cause)).toContain('background_share');
  expect(w.delivered).toEqual([]);
  w.busy.delete(pull.chat);
  return { w, pull, wakes, starve, idleAt: Date.now() };
}

it('delivers a recorded wake within 30 seconds while routine refreshes wait for quota', async () => {
  const { w, pull, starve, idleAt } = await heldWake();
  await w.run(25 * MINUTE, () => {
    starve();
    return w.delivered.length > 0;
  });
  expect(w.delivered).toMatchObject([{ chat: pull.chat }]);
  expect(w.delivered[0]!.at - idleAt).toBeLessThanOrEqual(30_000);
});

it('still cancels a recorded wake when the head changed while its refresh waited', async () => {
  const { w, pull, wakes, starve } = await heldWake();
  pull.verdictAt = null;
  pull.push++;
  await w.run(25 * MINUTE, () => {
    starve();
    return wakes()[0]!.state !== 'pending';
  });
  expect(wakes()[0]).toMatchObject({ state: 'cancelled', reason: 'stale_head' });
  expect(w.delivered).toEqual([]);
});

it('asks the quota owner once, not once per PR, after it refused', async () => {
  const w = world({ pulls: 30, agentReadsPerMinute: 0 });
  await w.run(1);
  w.exhaustShare();
  await w.run(25_000);
  // The PRs not asked about keep their state instead of each failing in turn.
  const delayed = w.pulls.filter((p) => w.view(p).refreshState === 'quota_delayed');
  expect(delayed).toHaveLength(1);
  expect(w.view(delayed[0]!).diagnostic).toMatchObject({
    code: 'quota_delayed',
    cause: 'background_share',
  });
});

it('never spends the reserve, not even for a waiting wake', async () => {
  const w = world({ pulls: 20, agentReadsPerMinute: 20, used: LIMIT * 0.8 - 30 });
  await w.run(1 * MINUTE);
  const pull = w.pulls[0]!;
  w.store.prMonitor.expediteWake('ordinary:user', pull.chat, pull.id, Date.now());
  await w.run(6 * MINUTE);
  expect(w.stats.lowestRemaining).toBe(LIMIT * 0.2);
  expect(w.stats.agentRefused).toBeGreaterThan(0);
  const causes = w.pulls.map((p) => w.view(p).diagnostic?.cause);
  expect(causes).toContain('reserve');
});
