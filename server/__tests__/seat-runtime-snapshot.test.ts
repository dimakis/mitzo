import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionActivity } from '@mitzo/protocol';
import {
  createSeatRuntimeScope,
  seatRuntimeSnapshot,
  type SeatRuntimeSource,
} from '../seat-runtime-snapshot.js';
import { createSeatViewsFixture } from './fixtures/seat-views-fixture.js';

const activity = (sessionId: string, state: SessionActivity['state']) =>
  ({ sessionId, state, lastEventAt: 5, title: `title ${sessionId}` }) as SessionActivity;

function source(activities: SessionActivity[]) {
  const runtime = {
    activities: vi.fn(() => activities),
    activity: vi.fn(() => undefined),
    session: vi.fn((chatId: string) => ({ title: chatId, telosItemId: null, lastActivityAt: 1 })),
    context: vi.fn(() => null),
  } satisfies SeatRuntimeSource;
  return runtime;
}

describe('seat runtime snapshot', () => {
  it('builds the overview lazily and once, indexed by chat, and reads each session once', () => {
    const runtime = source([activity('a', 'working'), activity('b', 'idle')]);
    const snapshot = seatRuntimeSnapshot(runtime);
    expect(snapshot.overviewBuilds).toBe(0);
    expect(runtime.activities).not.toHaveBeenCalled();
    expect(snapshot.state('a')).toMatchObject({ state: 'busy', lastActivityAt: 5 });
    expect(snapshot.state('b').state).toBe('idle');
    expect(snapshot.state('gone')).toMatchObject({ state: 'offline', lastActivityAt: 1 });
    expect(snapshot.state('a').state).toBe('busy');
    expect(runtime.activities).toHaveBeenCalledTimes(1);
    expect(runtime.activity).not.toHaveBeenCalled();
    expect(snapshot.overviewBuilds).toBe(1);
    expect(runtime.session).toHaveBeenCalledTimes(3);
  });

  it('shares one snapshot across nested runs and ends it with the run', () => {
    const runtime = source([activity('a', 'idle')]);
    const scope = createSeatRuntimeScope(runtime);
    const seen = scope.run('outer', (outer) => {
      outer.state('a');
      return scope.run('inner', (inner) => {
        inner.state('a');
        return [outer, inner, scope.current()];
      });
    });
    expect(new Set(seen).size).toBe(1);
    expect(runtime.activities).toHaveBeenCalledTimes(1);
    // After the run, a lone read is a new snapshot.
    expect(scope.current()).not.toBe(seen[0]);
    expect(scope.fresh()).not.toBe(scope.fresh());
  });

  it('refuses an asynchronous read and clears the scope when a read throws', () => {
    const scope = createSeatRuntimeScope(source([]));
    expect(() => scope.run('async', async () => 1)).toThrow(/must be synchronous/);
    let inside: unknown;
    expect(() =>
      scope.run('fails', (snapshot) => {
        inside = snapshot;
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(scope.current()).not.toBe(inside);
  });
});

describe('seat views at deployment scale (one overview per read or sweep)', () => {
  let fixtures: ReturnType<typeof createSeatViewsFixture>[] = [];
  const fixture = (options: Parameters<typeof createSeatViewsFixture>[0] = {}) => {
    const created = createSeatViewsFixture(options);
    fixtures.push(created);
    return created;
  };
  afterEach(() => {
    for (const created of fixtures) created.close();
    fixtures = [];
  });
  const builds = async (seats: ReturnType<typeof fixture>, run: () => unknown) => {
    const before = seats.overviewBuilds();
    await run();
    return seats.overviewBuilds() - before;
  };

  it('computes the overview once per seat list, Needs you, Workers ledger and sweep', async () => {
    const seats = fixture();
    expect(await builds(seats, () => request(seats.app).get('/api/seats').expect(200))).toBe(1);
    expect(
      await builds(seats, () =>
        request(seats.app).get('/api/seats/mitzo/needs-you?scope=all').expect(200),
      ),
    ).toBe(1);
    expect(
      await builds(seats, () =>
        request(seats.app).get('/api/seats/mitzo/ledgers/workers').expect(200),
      ),
    ).toBe(1);
    expect(await builds(seats, () => seats.retirement.sweep())).toBe(1);
  });

  it('serves the same seat list, Needs you items and Workers runtime as before the snapshot', async () => {
    // Small enough for the legacy wiring to stay quick; the benchmark covers scale.
    const small = { sessions: 150, active: 40, workers: 12, orphanOwners: 4 };
    const before = fixture({ ...small, legacy: true });
    const after = fixture(small);
    // Time-dependent fields differ between the two fixtures; a derived item's
    // dismiss fingerprint includes its createdAt, so it varies with them.
    const stable = (view: ReturnType<typeof before.needsYou>) =>
      view.items.map(
        ({ ageMs: _age, createdAt: _created, fingerprint: _fingerprint, ...item }) => item,
      );
    // The legacy wiring is the cost this fix removes: one overview per state
    // read, so at least one per worker (orphaned-PR ownership reads only the
    // workers that claim a PR, not every member).
    let legacy: ReturnType<typeof stable> = [];
    expect(
      await builds(before, () => (legacy = stable(before.needsYou('mitzo', 'all')))),
    ).toBeGreaterThanOrEqual(small.workers);
    const items = stable(after.needsYou('mitzo', 'all'));
    expect(items).toEqual(legacy);
    expect(items.filter((item) => item.kind === 'orphaned_prs')).toHaveLength(small.orphanOwners);
    const list = async (seats: typeof before) =>
      (await request(seats.app).get('/api/seats').expect(200)).body.seats.map(
        (summary: { seat: { id: string }; counts: unknown; workerChatIds: string[] }) => ({
          id: summary.seat.id,
          counts: summary.counts,
          workers: summary.workerChatIds.length,
        }),
      );
    expect(await list(after)).toEqual(await list(before));
    const workers = async (seats: typeof before) => {
      const view = (await request(seats.app).get('/api/seats/mitzo/ledgers/workers').expect(200))
        .body;
      return Object.values(view.runtime as Record<string, { lastActivityAt: unknown }>).map(
        ({ lastActivityAt: _at, ...runtime }) => runtime,
      );
    };
    expect(await workers(after)).toEqual(await workers(before));
  });
});
