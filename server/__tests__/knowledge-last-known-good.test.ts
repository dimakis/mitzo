import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KnowledgeRefreshPendingError,
  knowledgeFreshnessNotice,
  lastKnownGoodKnowledgeStore,
  withPublicationFreshness,
} from '../knowledge-last-known-good.js';
import type { KnowledgeBundleSelection } from '../knowledge-publication-bridge.js';
import { KnowledgeAdapterError, localKnowledgeStore } from '../knowledge-store-config.js';
import { knowledgeFailureReason } from '../knowledge-store-config.js';

// Pass-through spy: observes when the retained bundle is re-verified.
const reverified = vi.hoisted(() => ({ at: [] as number[] }));
vi.mock('../knowledge-adapter-cache.js', async (original) => {
  const actual = await original<typeof import('../knowledge-adapter-cache.js')>();
  return {
    ...actual,
    reverifiedKnowledgeBundle: (...args: Parameters<typeof actual.reverifiedKnowledgeBundle>) => {
      reverified.at.push(performance.now());
      return actual.reverifiedKnowledgeBundle(...args);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  reverified.at.length = 0;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function bundle(root: string, name: string, commit: string, text: string) {
  const directory = join(root, 'publications', name);
  mkdirSync(join(directory, 'mgmt'), { recursive: true });
  writeFileSync(join(directory, 'mgmt/AGENTS.md'), text);
  chmodSync(join(directory, 'mgmt/AGENTS.md'), 0o600);
  const baseline = JSON.stringify({
    startingCommit: commit,
    payloadSha256: 'f'.repeat(64),
    files: { 'AGENTS.md': { sha256: sha(text), mode: '0600' } },
  });
  writeFileSync(join(directory, 'baseline.json'), baseline);
  writeFileSync(
    join(directory, 'publication.json'),
    JSON.stringify({
      sourceCommit: commit,
      builderCommit: BUILDER,
      baselineSha256: sha(baseline),
      payloadSha256: 'f'.repeat(64),
    }),
  );
  return { seed: join(directory, 'mgmt'), sourceCommit: commit, baselineSha256: sha(baseline) };
}

const BUILDER = 'c'.repeat(40);
const enrollment = {
  builderCommit: BUILDER,
  sourceUrl: 'https://github.com/dimakis/mgmt.git',
  portablePolicy: false,
};

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-knowledge-lkg-')));
  roots.push(root);
  let clock = 1_000_000;
  const outcomes: Array<KnowledgeBundleSelection | Error> = [];
  const store = {
    id: 'mgmt',
    reconcile: async () => {
      const next = outcomes.shift();
      if (!next || next instanceof Error) throw next ?? Error('no outcome');
      return next;
    },
    prewarm: async () => {
      const next = outcomes.shift();
      if (!next || next instanceof Error) throw next ?? Error('no outcome');
      return next;
    },
  };
  const warnings: string[] = [];
  const wrap = (current = enrollment) =>
    lastKnownGoodKnowledgeStore(store, {
      recordPath: join(root, 'private/knowledge/mgmt-last-verified.json'),
      bundleRoot: join(root, 'publications'),
      enrollment: current,
      classify: knowledgeFailureReason,
      now: () => clock,
      log: { warn: (message) => warnings.push(message) },
    });
  return {
    root,
    outcomes,
    wrap,
    warnings,
    advance: (ms: number) => (clock += ms),
    signal: new AbortController().signal,
  };
}

it('serves the newest verified bundle and records it privately', async () => {
  const f = fixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  f.outcomes.push(a);
  const selected = await f.wrap().reconcile(f.signal);
  expect(selected).toEqual({
    ...a,
    freshness: { status: 'current', sourceCommit: a.sourceCommit, verifiedAt: 1_000_000 },
  });
  const record = join(f.root, 'private/knowledge/mgmt-last-verified.json');
  expect(statSync(record).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(record, 'utf8')).sourceCommit).toBe(a.sourceCommit);
  expect(knowledgeFreshnessNotice(selected.freshness)).toBe('');
});

it('keeps the last verified bundle with a visible staleness notice when publication fails', async () => {
  const f = fixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const store = f.wrap();
  f.outcomes.push(a);
  await store.reconcile(f.signal);
  f.advance(3 * 3_600_000);
  f.outcomes.push(new KnowledgeAdapterError('builder_unavailable'));
  const stale = await store.reconcile(f.signal);
  expect(stale).toEqual({
    ...a,
    freshness: {
      status: 'stale',
      sourceCommit: a.sourceCommit,
      verifiedAt: 1_000_000,
      failingSince: 1_000_000 + 3 * 3_600_000,
      reason: 'builder_unavailable',
    },
  });
  // The failure start is kept across retries so the age stays truthful.
  f.advance(30 * 60_000);
  f.outcomes.push(Error('private /path token=secret'));
  const again = await store.reconcile(f.signal);
  expect(again.freshness).toMatchObject({
    failingSince: 1_000_000 + 3 * 3_600_000,
    reason: 'publication_unverified',
  });
  const notice = knowledgeFreshnessNotice(again.freshness, 1_000_000 + 3.5 * 3_600_000);
  expect(notice).toContain('STALE');
  expect(notice).toContain('verified 4 h ago');
  expect(notice).toContain('failed for 30 min');
  expect(notice).toContain('reason: publication_unverified');
  expect(notice).not.toMatch(/secret|\/path/);
  expect(store.freshness()).toEqual(again.freshness);
  // Recovery clears the failure.
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  f.outcomes.push(b);
  expect((await store.reconcile(f.signal)).freshness).toMatchObject({ status: 'current' });
});

it('survives a restart by re-verifying the recorded bundle', async () => {
  const f = fixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  f.outcomes.push(a);
  await f.wrap().reconcile(f.signal);
  f.outcomes.push(new KnowledgeAdapterError('conversion_failed'));
  const restarted = await f.wrap().reconcile(f.signal);
  expect(restarted.seed).toBe(a.seed);
  expect(restarted.freshness).toMatchObject({ status: 'stale', reason: 'conversion_failed' });
});

it.each(['never-verified', 'tampered', 'extra-file', 'outside-root', 'deleted'])(
  'refuses visibly with the original cause when no verified bundle is available (%s)',
  async (kind) => {
    const f = fixture();
    const original = new KnowledgeAdapterError('builder_unavailable');
    if (kind !== 'never-verified') {
      const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
      f.outcomes.push(a);
      await f.wrap().reconcile(f.signal);
      if (kind === 'tampered') writeFileSync(join(a.seed, 'AGENTS.md'), 'unaccepted');
      if (kind === 'extra-file') writeFileSync(join(a.seed, 'extra.md'), 'unaccepted');
      if (kind === 'deleted') rmSync(join(a.seed, '..'), { recursive: true });
      if (kind === 'outside-root') {
        const record = join(f.root, 'private/knowledge/mgmt-last-verified.json');
        const outside = bundle(join(f.root, 'elsewhere'), 'x', 'a'.repeat(40), 'accepted A');
        writeFileSync(
          record,
          JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), seed: outside.seed }),
        );
      }
    }
    f.outcomes.push(original);
    await expect(f.wrap().reconcile(f.signal)).rejects.toBe(original);
    if (['tampered', 'extra-file', 'deleted'].includes(kind))
      expect(f.warnings).toContain('Retained knowledge bundle failed re-verification');
  },
);

it('never substitutes a retained bundle for a cancelled reconciliation', async () => {
  const f = fixture();
  f.outcomes.push(bundle(f.root, 'a', 'a'.repeat(40), 'accepted A'));
  const store = f.wrap();
  await store.reconcile(f.signal);
  const controller = new AbortController();
  controller.abort();
  f.outcomes.push(new DOMException('aborted', 'AbortError'));
  await expect(store.reconcile(controller.signal)).rejects.toThrow();
});

it('reports prewarm failures as stale freshness for operators', async () => {
  const f = fixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const store = f.wrap();
  f.outcomes.push(a);
  await store.reconcile(f.signal);
  f.advance(60_000);
  f.outcomes.push(new KnowledgeAdapterError('builder_unavailable'));
  await expect(store.prewarm!(f.signal)).rejects.toThrow();
  expect(store.freshness()).toMatchObject({ status: 'stale', reason: 'builder_unavailable' });
  // A prewarm success observes an existing snapshot without the freshness
  // barrier: it must not make a failing publication look current or reset ages.
  f.advance(10 * 60_000);
  f.outcomes.push(a);
  await store.prewarm!(f.signal);
  expect(store.freshness()).toMatchObject({
    status: 'stale',
    verifiedAt: 1_000_000,
    failingSince: 1_000_000 + 60_000,
  });
  f.outcomes.push(new KnowledgeAdapterError('conversion_failed'));
  expect((await store.reconcile(f.signal)).freshness).toMatchObject({
    verifiedAt: 1_000_000,
    failingSince: 1_000_000 + 60_000,
  });
});

it('never reuses a bundle recorded under another adapter enrollment', async () => {
  const f = fixture();
  f.outcomes.push(bundle(f.root, 'a', 'a'.repeat(40), 'accepted A'));
  await f.wrap().reconcile(f.signal);
  const original = new KnowledgeAdapterError('conversion_failed');
  for (const changed of [
    { ...enrollment, builderCommit: 'd'.repeat(40) },
    { ...enrollment, sourceUrl: 'https://example.invalid/other.git' },
    { ...enrollment, portablePolicy: true },
  ]) {
    f.outcomes.push(original);
    await expect(f.wrap(changed).reconcile(f.signal)).rejects.toBe(original);
  }
  // The same enrollment still recovers it.
  f.outcomes.push(original);
  expect((await f.wrap().reconcile(f.signal)).freshness?.status).toBe('stale');
});

it('takes freshness from the current publication, never from a cached view', () => {
  const stale = {
    status: 'stale' as const,
    sourceCommit: 'a'.repeat(40),
    verifiedAt: 1,
    failingSince: 2,
    reason: 'builder_unavailable',
  };
  const cached = { sourceCommit: 'a'.repeat(40), freshness: stale };
  expect(withPublicationFreshness(cached, { freshness: undefined })).toEqual({
    sourceCommit: 'a'.repeat(40),
  });
  expect(
    withPublicationFreshness(cached, {
      freshness: { status: 'current', sourceCommit: 'a'.repeat(40), verifiedAt: 3 },
    }),
  ).not.toHaveProperty('freshness');
  const uncached: { sourceCommit: string; freshness?: typeof stale } = { sourceCommit: 'b' };
  expect(withPublicationFreshness(uncached, { freshness: stale })).toEqual({
    sourceCommit: 'b',
    freshness: stale,
  });
});

it('enrolls Local Mac routes by default when a host store exists', () => {
  const store = { id: 'mgmt', reconcile: async () => ({}) as KnowledgeBundleSelection };
  expect(localKnowledgeStore({}, store)).toBe(store);
  expect(localKnowledgeStore({ MITZO_LOCAL_KNOWLEDGE_ENABLED: '0' }, store)).toBeUndefined();
  expect(localKnowledgeStore({})).toBeUndefined();
  expect(() => localKnowledgeStore({ MITZO_LOCAL_KNOWLEDGE_ENABLED: '1' })).toThrow(
    'requires an enrolled knowledge store',
  );
});

/** Rapid accepted changes: concurrent turns and prewarm race to the publisher. The
 * reconciliation that started last decides freshness and the retained record, so a
 * slow older selection can never regress the host to a superseded bundle. */
function racingFixture() {
  const clock = { value: 1_000_000 };
  const f = fixture();
  const settle: Array<(outcome: KnowledgeBundleSelection | Error) => void> = [];
  const pending = () =>
    new Promise<KnowledgeBundleSelection>((resolve, reject) =>
      settle.push((outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))),
    );
  const store = lastKnownGoodKnowledgeStore(
    { id: 'mgmt', reconcile: pending, prewarm: pending },
    {
      recordPath: join(f.root, 'private/knowledge/mgmt-last-verified.json'),
      bundleRoot: join(f.root, 'publications'),
      enrollment,
      classify: knowledgeFailureReason,
      now: () => clock.value,
      log: { warn: (message) => f.warnings.push(message), info: () => {} },
    },
  );
  const recorded = () =>
    JSON.parse(readFileSync(join(f.root, 'private/knowledge/mgmt-last-verified.json'), 'utf8'))
      .sourceCommit as string;
  return { ...f, store, settle, recorded, clock };
}

it('gives every command a refresh started after its admission, at most two passes per burst', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  const first = f.store.reconcile(f.signal);
  // Arrivals while that pass runs share one follow-up pass that starts after them.
  const second = f.store.reconcile(f.signal);
  const third = f.store.reconcile(f.signal);
  expect(f.settle).toHaveLength(1);
  // The publisher accepted B after the first pass was already reading A.
  f.settle[0](a);
  expect((await first).sourceCommit).toBe(a.sourceCommit);
  await vi.waitFor(() => expect(f.settle).toHaveLength(2));
  f.settle[1](b);
  expect((await second).sourceCommit).toBe(b.sourceCommit);
  expect((await third).sourceCommit).toBe(b.sourceCommit);
  expect(f.settle).toHaveLength(2);
  expect(f.store.freshness()).toMatchObject({ status: 'current', sourceCommit: b.sourceCommit });
  expect(f.recorded()).toBe(b.sourceCommit);
  // A later command starts its own refresh; its failure falls back to the newest bundle.
  const failing = f.store.reconcile(f.signal);
  expect(f.settle).toHaveLength(3);
  f.settle[2](new KnowledgeAdapterError('conversion_failed'));
  expect(await failing).toMatchObject({
    sourceCommit: b.sourceCommit,
    freshness: { status: 'stale', reason: 'conversion_failed' },
  });
});

it('does not keep a refresh that failed synchronously as the shared one', async () => {
  const f = fixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  let calls = 0;
  const store = lastKnownGoodKnowledgeStore(
    {
      id: 'mgmt',
      // Deliberately not async: a wrapped store may throw before returning a promise.
      reconcile: (() => {
        if (++calls === 1) throw new KnowledgeAdapterError('builder_unavailable');
        return Promise.resolve(a);
      }) as never,
    },
    {
      recordPath: join(f.root, 'private/knowledge/mgmt-last-verified.json'),
      bundleRoot: join(f.root, 'publications'),
      enrollment,
      classify: knowledgeFailureReason,
    },
  );
  await expect(store.reconcile(f.signal)).rejects.toThrow();
  expect((await store.reconcile(f.signal)).sourceCommit).toBe(a.sourceCommit);
  expect(calls).toBe(2);
});

it('does not let a superseded failure mark a newer verified selection stale', async () => {
  const f = racingFixture();
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  const older = f.store.prewarm!(f.signal);
  const newer = f.store.reconcile(f.signal);
  f.settle[1](b);
  await newer;
  f.settle[0](new KnowledgeAdapterError('builder_unavailable'));
  await expect(older).rejects.toThrow();
  expect(f.store.freshness()).toMatchObject({ status: 'current', sourceCommit: b.sourceCommit });
});

it('lets a fresh reconciliation outrank a newer prewarm failure that finished first', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  const first = f.store.reconcile(f.signal);
  f.settle[0](a);
  await first;
  const turn = f.store.reconcile(f.signal);
  const warm = f.store.prewarm!(f.signal);
  f.settle[2](new KnowledgeAdapterError('builder_unavailable'));
  await expect(warm).rejects.toThrow();
  expect(f.store.freshness()).toMatchObject({ status: 'stale' });
  // The turn passed the publisher's freshness barrier after the prewarm observation.
  f.settle[1](b);
  expect(await turn).toMatchObject({
    sourceCommit: b.sourceCommit,
    freshness: { status: 'current', sourceCommit: b.sourceCommit },
  });
  expect(f.store.freshness()).toMatchObject({ status: 'current', sourceCommit: b.sourceCommit });
  expect(f.recorded()).toBe(b.sourceCommit);
  // A later failure falls back to the bundle that reconciliation verified.
  const failing = f.store.reconcile(f.signal);
  f.settle[3](new KnowledgeAdapterError('conversion_failed'));
  expect(await failing).toMatchObject({
    sourceCommit: b.sourceCommit,
    freshness: { status: 'stale', reason: 'conversion_failed' },
  });
});

it('lets a prewarm failure that started after the last reconciliation mark it stale', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const first = f.store.reconcile(f.signal);
  f.settle[0](a);
  await first;
  const warm = f.store.prewarm!(f.signal);
  f.settle[1](new KnowledgeAdapterError('builder_unavailable'));
  await expect(warm).rejects.toThrow();
  expect(f.store.freshness()).toMatchObject({
    status: 'stale',
    sourceCommit: a.sourceCommit,
    reason: 'builder_unavailable',
  });
});

it('does not let a superseded prewarm failure regress a newer failure age', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const first = f.store.reconcile(f.signal);
  f.settle[0](a);
  await first;
  const older = f.store.prewarm!(f.signal);
  const newer = f.store.reconcile(f.signal);
  f.settle[2](new KnowledgeAdapterError('builder_unavailable'));
  expect((await newer).freshness).toMatchObject({ status: 'stale' });
  f.settle[1](new KnowledgeAdapterError('conversion_failed'));
  await expect(older).rejects.toThrow();
  expect(f.store.freshness()).toMatchObject({ status: 'stale', reason: 'builder_unavailable' });
});

describe('bounded freshness wait', () => {
  it('keeps the last verified revision for this command while the refresh finishes for the next', async () => {
    const f = racingFixture();
    const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
    const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
    const first = f.store.reconcile(f.signal);
    f.settle[0](a);
    await first;
    // A new accepted revision is converting; this command waits only its budget.
    const slow = await f.store.reconcile(f.signal, { budgetMs: 5 });
    expect(slow).toMatchObject({
      sourceCommit: a.sourceCommit,
      freshness: { status: 'stale', reason: 'refresh_in_progress' },
    });
    expect(knowledgeFreshnessNotice(slow.freshness, 1_000_000)).toMatch(
      /STALE.*a later turn selects the newer one/,
    );
    // Waiting is not a failure: operator freshness and the record are unchanged.
    expect(f.store.freshness()).toMatchObject({ status: 'current', sourceCommit: a.sourceCommit });
    // A later command gets a pass that starts after it, queued behind the running one.
    const joining = f.store.reconcile(f.signal, { budgetMs: 1_000 });
    expect(f.settle).toHaveLength(2);
    f.settle[1](b);
    await vi.waitFor(() => expect(f.settle).toHaveLength(3));
    f.settle[2](b);
    expect((await joining).sourceCommit).toBe(b.sourceCommit);
    expect(f.recorded()).toBe(b.sourceCommit);
  });

  it('re-verifies the retained bundle during the wait, only when the refresh is slow', async () => {
    const f = racingFixture();
    const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
    const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
    const first = f.store.reconcile(f.signal);
    f.settle[0](a);
    await first;
    // Budget timers are controlled; file I/O still completes between event-loop
    // turns, which `until` yields without sleeping. Its limit is real time: on a
    // loaded runner any fixed number of turns can pass before the I/O does.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const until = async (done: () => boolean) => {
      const deadline = performance.now() + 4_000;
      while (!done() && performance.now() < deadline)
        await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };
    try {
      // A refresh that finishes early never touches the retained bundle and
      // leaves no timer or abort listener behind.
      const fastCommand = new AbortController();
      const fast = f.store.reconcile(fastCommand.signal, { budgetMs: 400 });
      f.settle[1](a);
      expect((await fast).freshness).toMatchObject({ status: 'current' });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(400);
      expect(reverified.at).toEqual([]);
      expect(getEventListeners(fastCommand.signal, 'abort')).toHaveLength(0);
      // A slow refresh: re-verification starts at half the budget, before it
      // elapses, and that same complete re-verification serves the command.
      const slowCommand = new AbortController();
      let settled = false;
      const slow = f.store.reconcile(slowCommand.signal, { budgetMs: 400 });
      void slow.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(199);
      expect(reverified.at).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => reverified.at.length === 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(await slow).toMatchObject({
        sourceCommit: a.sourceCommit,
        freshness: { status: 'stale', reason: 'refresh_in_progress' },
      });
      expect(reverified.at).toHaveLength(1);
      // No abort listener outlives the call on the command's signal.
      await until(() => getEventListeners(slowCommand.signal, 'abort').length === 0);
      f.settle[2](b);
      await until(() => {
        try {
          return f.recorded() === b.sourceCommit;
        } catch {
          return false;
        }
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not make every command wait again once the refresh is known to be slow', async () => {
    const f = racingFixture();
    const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
    const first = f.store.reconcile(f.signal);
    f.settle[0](a);
    await first;
    await f.store.reconcile(f.signal, { budgetMs: 5 });
    // The running refresh has now run longer than any command's budget.
    f.clock.value += 6 * 60_000;
    const started = performance.now();
    const late = await f.store.reconcile(f.signal, { budgetMs: 10_000 });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(late.freshness).toMatchObject({
      status: 'stale',
      reason: 'refresh_in_progress',
      failingSince: 1_000_000,
    });
    // One running pass and one queued follow-up; nothing else started.
    expect(f.settle).toHaveLength(2);
    // A refresh running this long is reported to operators, not only as info.
    expect(f.warnings).toContain('Knowledge refresh not completing; serving last verified bundle');
  });

  it('keeps a recorded failure reason and age while slow refreshes keep failing', async () => {
    const f = racingFixture();
    const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
    const first = f.store.reconcile(f.signal);
    f.settle[0](a);
    await first;
    const failing = f.store.reconcile(f.signal);
    f.settle[1](new KnowledgeAdapterError('builder_unavailable'));
    await failing;
    f.clock.value += 2 * 60 * 60_000;
    // The next refresh is slow too; the command must not claim it is merely in progress.
    const slow = await f.store.reconcile(f.signal, { budgetMs: 5 });
    expect(slow.freshness).toMatchObject({
      status: 'stale',
      reason: 'builder_unavailable',
      failingSince: 1_000_000,
    });
    expect(knowledgeFreshnessNotice(slow.freshness, f.clock.value)).toMatch(
      /Fresh publication has failed for 2 h \(reason: builder_unavailable\)/,
    );
    expect(f.warnings).toContain('Knowledge refresh not completing; serving last verified bundle');
  });

  it('reports a pending refresh when no verified bundle exists, without failing the refresh', async () => {
    const f = racingFixture();
    const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
    const error = await f.store.reconcile(f.signal, { budgetMs: 5 }).catch((cause) => cause);
    expect(error).toBeInstanceOf(KnowledgeRefreshPendingError);
    expect(knowledgeFailureReason(error)).toBe('refresh_in_progress');
    // The refresh continues detached and verifies the bundle for later commands.
    f.settle[0](b);
    await vi.waitFor(() => expect(f.recorded()).toBe(b.sourceCommit));
    expect(f.store.freshness()).toMatchObject({ status: 'current', sourceCommit: b.sourceCommit });
  });

  it('never cancels the shared refresh when one waiting command is stopped', async () => {
    const f = racingFixture();
    const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
    const controller = new AbortController();
    const stopped = f.store.reconcile(controller.signal);
    const waiting = f.store.reconcile(f.signal);
    controller.abort();
    await expect(stopped).rejects.toThrow();
    // The stopped command's refresh still completes and is recorded.
    f.settle[0](b);
    await vi.waitFor(() => expect(f.recorded()).toBe(b.sourceCommit));
    await vi.waitFor(() => expect(f.settle).toHaveLength(2));
    f.settle[1](b);
    expect((await waiting).sourceCommit).toBe(b.sourceCommit);
  });
});
