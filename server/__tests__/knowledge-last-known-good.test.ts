import { createHash } from 'node:crypto';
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
import { afterEach, expect, it } from 'vitest';
import {
  knowledgeFreshnessNotice,
  lastKnownGoodKnowledgeStore,
  withPublicationFreshness,
} from '../knowledge-last-known-good.js';
import type { KnowledgeBundleSelection } from '../knowledge-publication-bridge.js';
import { KnowledgeAdapterError, localKnowledgeStore } from '../knowledge-store-config.js';
import { knowledgeFailureReason } from '../knowledge-store-config.js';

const roots: string[] = [];
afterEach(() => {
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
      now: () => 1_000_000,
    },
  );
  const recorded = () =>
    JSON.parse(readFileSync(join(f.root, 'private/knowledge/mgmt-last-verified.json'), 'utf8'))
      .sourceCommit as string;
  return { ...f, store, settle, recorded };
}

it('converges on the newest-started selection when an older one finishes last', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  const older = f.store.reconcile(f.signal);
  const newer = f.store.reconcile(f.signal);
  f.settle[1](b);
  expect((await newer).sourceCommit).toBe(b.sourceCommit);
  f.settle[0](a);
  // The superseded turn reads the host's newest selection, never an older commit
  // reported as current, so every route shares one revision.
  expect(await older).toMatchObject({
    sourceCommit: b.sourceCommit,
    seed: b.seed,
    freshness: { status: 'current', sourceCommit: b.sourceCommit },
  });
  expect(f.store.freshness()).toMatchObject({ status: 'current', sourceCommit: b.sourceCommit });
  expect(f.recorded()).toBe(b.sourceCommit);
  // A later failure falls back to the newest verified bundle, not the superseded one.
  const failing = f.store.reconcile(f.signal);
  f.settle[2](new KnowledgeAdapterError('conversion_failed'));
  expect(await failing).toMatchObject({
    sourceCommit: b.sourceCommit,
    freshness: { status: 'stale', reason: 'conversion_failed' },
  });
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
});

it('does not let a superseded success clear a newer publication failure', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const first = f.store.reconcile(f.signal);
  f.settle[0](a);
  await first;
  const older = f.store.reconcile(f.signal);
  const newer = f.store.reconcile(f.signal);
  f.settle[2](new KnowledgeAdapterError('builder_unavailable'));
  expect((await newer).freshness).toMatchObject({ status: 'stale' });
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  f.settle[1](b);
  // The superseded turn is served the host's retained bundle, visibly stale.
  expect(await older).toMatchObject({
    sourceCommit: a.sourceCommit,
    seed: a.seed,
    freshness: { status: 'stale', reason: 'builder_unavailable' },
  });
  expect(f.store.freshness()).toMatchObject({ status: 'stale', reason: 'builder_unavailable' });
});

it('keeps its own verified bundle when a newer reconciliation failed with nothing retained', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const older = f.store.reconcile(f.signal);
  const newer = f.store.reconcile(f.signal);
  const original = new KnowledgeAdapterError('builder_unavailable');
  f.settle[1](original);
  await expect(newer).rejects.toBe(original);
  f.settle[0](a);
  expect(await older).toMatchObject({
    sourceCommit: a.sourceCommit,
    seed: a.seed,
    freshness: { status: 'current', sourceCommit: a.sourceCommit },
  });
});

it('never serves a superseded turn a bundle that failed re-verification', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  const first = f.store.reconcile(f.signal);
  f.settle[0](a);
  await first;
  const older = f.store.reconcile(f.signal);
  const newer = f.store.reconcile(f.signal);
  writeFileSync(join(a.seed, 'AGENTS.md'), 'unaccepted');
  const original = new KnowledgeAdapterError('builder_unavailable');
  f.settle[2](original);
  // The newer turn refuses: its retained bundle was rejected.
  await expect(newer).rejects.toBe(original);
  f.settle[1](b);
  // The older turn keeps the bundle it verified, never the rejected one.
  expect(await older).toMatchObject({ sourceCommit: b.sourceCommit, seed: b.seed });
});

it('re-verifies the host selection before serving it to a superseded turn', async () => {
  const f = racingFixture();
  const a = bundle(f.root, 'a', 'a'.repeat(40), 'accepted A');
  const b = bundle(f.root, 'b', 'b'.repeat(40), 'accepted B');
  const older = f.store.reconcile(f.signal);
  const newer = f.store.reconcile(f.signal);
  f.settle[1](b);
  await newer;
  writeFileSync(join(b.seed, 'AGENTS.md'), 'unaccepted');
  f.settle[0](a);
  expect(await older).toMatchObject({ sourceCommit: a.sourceCommit, seed: a.seed });
});
