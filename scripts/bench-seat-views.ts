/**
 * Seat views benchmark: the seat list, Needs you, the Workers ledger and the
 * worker-retirement sweep, before (`legacy`: every chat state read recomputes
 * the session overview) and after the per-pass runtime snapshot.
 *
 *   npx tsx scripts/bench-seat-views.ts [iterations]
 *
 * Uses server/__tests__/fixtures/seat-views-fixture.ts (a real EventStore and
 * SessionOverviewEmitter at the scale of 16 Dec 2026). Requests go through the
 * real seat router on a loopback listener; timings are in milliseconds.
 */
import { performance } from 'node:perf_hooks';
import request from 'supertest';
import { createSeatViewsFixture } from '../server/__tests__/fixtures/seat-views-fixture.js';

const iterations = Number(process.argv[2] ?? 40);

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
};

async function measure(legacy: boolean) {
  const fixture = createSeatViewsFixture({ legacy });
  const operations: Record<string, () => Promise<unknown> | unknown> = {
    'GET /api/seats': () => request(fixture.app).get('/api/seats').expect(200),
    'GET /api/seats/mitzo/needs-you?scope=all': () =>
      request(fixture.app).get('/api/seats/mitzo/needs-you?scope=all').expect(200),
    'GET /api/seats/mitzo/ledgers/workers': () =>
      request(fixture.app).get('/api/seats/mitzo/ledgers/workers').expect(200),
    'retirement sweep': () => fixture.retirement.sweep(),
  };
  const rows = [];
  try {
    for (const [name, run] of Object.entries(operations)) {
      for (let i = 0; i < 3; i++) await run();
      const times: number[] = [];
      const builds: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const before = fixture.overviewBuilds();
        const started = performance.now();
        await run();
        times.push(performance.now() - started);
        builds.push(fixture.overviewBuilds() - before);
      }
      rows.push({
        mode: legacy ? 'before' : 'after',
        operation: name,
        p50: Math.round(quantile(times, 0.5) * 10) / 10,
        p95: Math.round(quantile(times, 0.95) * 10) / 10,
        overviewsPerCall: quantile(builds, 0.5),
      });
    }
    // Cost of one overview at this size, for scale.
    const times: number[] = [];
    for (let i = 0; i < iterations; i++) {
      const started = performance.now();
      fixture.views.scope.fresh().state(fixture.mitzoWorkers[0]);
      times.push(performance.now() - started);
    }
    rows.push({
      mode: legacy ? 'before' : 'after',
      operation: 'one session overview',
      p50: Math.round(quantile(times, 0.5) * 10) / 10,
      p95: Math.round(quantile(times, 0.95) * 10) / 10,
      overviewsPerCall: 1,
    });
  } finally {
    fixture.close();
  }
  return rows;
}

const rows = [...(await measure(true)), ...(await measure(false))];
console.log(`iterations per operation: ${iterations}`);
console.log('| operation | mode | p50 ms | p95 ms | overviews per call |');
console.log('|---|---|---:|---:|---:|');
for (const row of rows)
  console.log(
    `| ${row.operation} | ${row.mode} | ${row.p50} | ${row.p95} | ${row.overviewsPerCall} |`,
  );
