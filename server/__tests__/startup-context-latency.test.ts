/** Start-up context latency benchmark (agreed bound: p95 ≤ 5 s, 6 Dec 2026).
 *
 * Real owners: the last-known-good store, full bundle re-verification over a
 * realistic published corpus (~800 Markdown files, ~4 MB), host knowledge
 * selection and the ContexGin project compile of this checkout. Simulated: the
 * publisher pass/conversion and the authority recheck, sampled from production
 * Loki/Jaeger observations (5–6 Dec 2026): passes of 0.6–3 s, a new accepted
 * revision converting for 20–30 s, and authority rechecks of 0.2–2.5 s, with
 * bursts of concurrent command starts.
 *
 * CI runs the same scenario at 1/10 time with a 1/10 corpus, scaled budgets and
 * a 2× scaled bound as a regression guard (an unbounded wait is ~5× over it).
 * `MITZO_STARTUP_CONTEXT_BENCHMARK=1` runs it in real time and prints a JSON
 * summary; `=compare` also runs an unbounded comparison (the previous wait). */
import './fixtures/offline-user-home.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { createClaudeStartupContext, STARTUP_CONTEXT_BUDGETS } from '../claude-startup-context.js';
import { lastKnownGoodKnowledgeStore } from '../knowledge-last-known-good.js';
import type { KnowledgeBundleSelection } from '../knowledge-publication-bridge.js';
import { knowledgeFailureReason } from '../knowledge-store-config.js';
import { installHostKnowledgeStore } from '../published-host-knowledge.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

const MODE = process.env.MITZO_STARTUP_CONTEXT_BENCHMARK;
const FULL = MODE === '1' || MODE === 'compare';
const SCALE = FULL ? 1 : 0.1;
// CI guards against an unbounded regression with slack for a loaded runner; the
// real-time run proves the agreed bound itself.
const BOUND_MS = FULL ? 5_000 : 5_000 * SCALE * 2;
const BUILDER = 'c'.repeat(40);
const enrollment = {
  builderCommit: BUILDER,
  sourceUrl: 'https://example.test/mgmt.git',
  portablePolicy: false,
};
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

/** A published bundle shaped like the MGMT seed: AGENTS.md plus memory notes. */
function corpus(root: string, name: string, commit: string, files = FULL ? 800 : 80) {
  const directory = join(root, 'publications', name);
  const seed = join(directory, 'mgmt');
  const records: Record<string, { sha256: string; mode: string }> = {};
  const write = (path: string, text: string) => {
    mkdirSync(join(seed, path, '..'), { recursive: true });
    writeFileSync(join(seed, path), text);
    chmodSync(join(seed, path), 0o600);
    records[path] = { sha256: sha(text), mode: '0600' };
  };
  write('AGENTS.md', '# MGMT agent instructions\n' + 'Operating guidance. '.repeat(600));
  for (let index = 0; index < files; index++)
    write(
      `memory/${['Observations', 'Decisions', 'Sessions', 'People'][index % 4]}/note-${index}.md`,
      `# Note ${index}\n` + 'Synthetic accepted knowledge line.\n'.repeat(140),
    );
  const baseline = JSON.stringify({
    startingCommit: commit,
    payloadSha256: 'f'.repeat(64),
    files: records,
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
  return { seed, sourceCommit: commit, baselineSha256: sha(baseline) };
}

/** Deterministic pseudo-random sequence so runs are comparable. */
function sequence(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};

async function scenario(budgets: typeof STARTUP_CONTEXT_BUDGETS | undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-startup-bench-')));
  roots.push(root);
  const random = sequence(42);
  const revisions = [
    corpus(root, 'r0', '0'.repeat(40)),
    corpus(root, 'r1', '1'.repeat(40)),
    corpus(root, 'r2', '2'.repeat(40)),
  ];
  let revision = 0;
  let passes = 0;
  // Publisher pass: usually 0.6–3 s; the 6th and 20th passes meet a new
  // accepted revision and convert it for 20–30 s, as after an MGMT merge.
  const publisher = {
    id: 'mgmt',
    reconcile: async (): Promise<KnowledgeBundleSelection> => {
      passes++;
      const converting = passes === 6 || passes === 20;
      const roll = random();
      const ms = converting
        ? 20_000 + roll * 10_000
        : roll < 0.75
          ? 600 + roll * 1_200
          : 1_500 + roll * 1_500;
      await sleep(ms * SCALE);
      if (converting) revision = Math.min(revision + 1, revisions.length - 1);
      return revisions[revision];
    },
  };
  const store = lastKnownGoodKnowledgeStore(publisher, {
    recordPath: join(root, 'private/knowledge/mgmt-last-verified.json'),
    bundleRoot: join(root, 'publications'),
    enrollment,
    classify: knowledgeFailureReason,
  });
  const restore = installHostKnowledgeStore(store);
  // Warm start: the host has verified a bundle before (restart keeps its record).
  await store.reconcile(new AbortController().signal);
  const authority = () => {
    const roll = random();
    const ms =
      roll < 0.8 ? 200 + roll * 600 : roll < 0.95 ? 800 + roll * 700 : 1_500 + roll * 1_000;
    return sleep(ms * SCALE);
  };
  const scaled = budgets && {
    knowledgeFreshnessMs: budgets.knowledgeFreshnessMs * SCALE,
    // Grace covers real file I/O, which is not scaled.
    knowledgeGraceMs: budgets.knowledgeGraceMs,
    projectMs: budgets.projectMs * SCALE,
  };
  const samples: number[] = [];
  const degraded = { stale: 0, omitted: 0, project: 0 };
  try {
    // 12 bursts of 3 concurrent command starts, spaced like a busy session.
    for (let burst = 0; burst < 12; burst++) {
      await Promise.all(
        Array.from({ length: 3 }, async () => {
          const context = createClaudeStartupContext({
            session: {},
            cwd: process.cwd(),
            preserveProfile: false,
            assertCurrent: authority,
            budgets: scaled ?? {
              knowledgeFreshnessMs: 10 * 60_000,
              knowledgeGraceMs: 0,
              projectMs: 10 * 60_000,
            },
          });
          const started = performance.now();
          await context.prepare(new AbortController().signal);
          samples.push(performance.now() - started);
          const state = context.degradation();
          if (state.knowledge?.state === 'stale') degraded.stale++;
          if (state.knowledge?.state === 'omitted') degraded.omitted++;
          if (state.project) degraded.project++;
        }),
      );
      await sleep(1_500 * SCALE * random());
    }
  } finally {
    restore();
  }
  return {
    samples: samples.length,
    p50Ms: Math.round(percentile(samples, 0.5)),
    p95Ms: Math.round(percentile(samples, 0.95)),
    maxMs: Math.round(Math.max(...samples)),
    degraded,
    publisherPasses: passes,
  };
}

it(
  'keeps p95 start-up context under the agreed bound through new-revision conversions',
  async () => {
    const bounded = await scenario(STARTUP_CONTEXT_BUDGETS);
    const unbounded = MODE === 'compare' ? await scenario(undefined) : undefined;
    if (FULL)
      process.stdout.write(
        JSON.stringify({ workload: 'startup-context', boundMs: BOUND_MS, bounded, unbounded }) +
          '\n',
      );
    expect(bounded.p95Ms).toBeLessThanOrEqual(BOUND_MS);
    // Conversions happened while commands waited, and they degraded visibly.
    expect(bounded.degraded.stale).toBeGreaterThan(0);
    expect(bounded.degraded.omitted).toBe(0);
  },
  FULL ? 600_000 : 60_000,
);
