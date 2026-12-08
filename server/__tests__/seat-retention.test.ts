import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SEAT_LEDGER_ROW_CAPS,
  SEAT_RETENTION,
  resolveSeatCharter,
  seatLedgerHealth,
} from '@mitzo/protocol';
import { SeatError, SeatStore } from '../seat-store.js';
import { createSeatRetention, gitIsAncestor, seatHistoryFilename } from '../seat-retention.js';
import type { SeatSnapshotSink } from '../seat-snapshot.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';

const DAY = 24 * 60 * 60_000;
const MERGED = 'a'.repeat(40);
const RELEASE = 'b'.repeat(40);
let dir: string;
let store: SeatStore;
let clock: number;
const tick = () => (clock += 1);

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SeatError);
    return (error as SeatError).toJSON();
  }
  throw new Error('expected a refusal');
};
const write = (
  ledger: 'merge_queue' | 'workers' | 'decisions' | 'incidents',
  entries: Array<{ key: string; op?: 'upsert' | 'close'; data?: Record<string, unknown> }>,
  chatId = 'term-1',
  requestId = randomUUID(),
) =>
  store.append({
    seatId: 'cos',
    ledger,
    chatId,
    expectedRevision: store.ledgerRevisions('cos')[ledger],
    requestId,
    source: 'test',
    entries,
  });
/** Merge queue rows as PR Watch writes them (only it may set mergedSha). */
const feed = (entries: Array<{ key: string; data: Record<string, unknown> }>) =>
  store.append({
    seatId: 'cos',
    ledger: 'merge_queue',
    chatId: 'pr-watch',
    system: 'pr-watch',
    expectedRevision: store.ledgerRevisions('cos').merge_queue,
    requestId: randomUUID(),
    source: 'PR Watch',
    entries,
  });
const mq = (number: number, extra: Record<string, unknown> = {}, repo = 'dimakis/mitzo') => ({
  key: `${repo}#${number}`,
  data: { pr: { repo, number }, ...extra },
});
const decision = (text: string, extra: Record<string, unknown> = {}) => ({
  decision: text,
  by: 'Dimitri',
  at: new Date(clock).toISOString(),
  source: { chatId: 'c' },
  ...extra,
});
const keys = (ledger: 'merge_queue' | 'workers' | 'decisions' | 'incidents') =>
  store.ledger('cos', ledger).entries.map((row) => row.key);

/** Hand the seat to a new term, recording a handover snapshot receipt like a rotation does. */
function rotate(chatId: string, snapshot = true) {
  const current = store.seat('cos').currentTerm!;
  store.startTerm({
    seatId: 'cos',
    chatId,
    reason: 'rotation',
    expectedTerm: current.term,
    requestId: randomUUID(),
    ...(snapshot
      ? {
          snapshot: {
            artifactId: 'f'.repeat(32),
            revision: current.term,
            sha256: 'c'.repeat(64),
            itemId: '9023449ff7a06d01',
            savedAt: clock,
          },
        }
      : {}),
  });
}

beforeEach(() => {
  clock = 1_800_000_000_000;
  dir = mkdtempSync(join(tmpdir(), 'seat-retention-'));
  store = new SeatStore(join(dir, 'seats.db'), tick);
  store.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  store.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first term',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function retention(
  overrides: Partial<Parameters<typeof createSeatRetention>[0]> = {},
): ReturnType<typeof createSeatRetention> {
  return createSeatRetention({
    seats: store,
    deployedCommit: RELEASE,
    deployRepo: 'dimakis/mitzo',
    isAncestor: async (sha) => sha === MERGED,
    now: () => clock,
    ...overrides,
  });
}

describe('row lifecycle', () => {
  it('closes a merged row of the deployed repo when its merge commit is in the running release', async () => {
    feed([
      mq(1, { gate: 'merged', mergedSha: MERGED }),
      mq(2, { gate: 'merged', mergedSha: 'd'.repeat(40) }),
    ]);
    const result = await retention().sweep();
    expect(result).toEqual({ closed: 1, failed: [] });
    expect(keys('merge_queue')).toEqual(['dimakis/mitzo#2']);
    const last = store.history('cos', 'merge_queue').writes.at(-1)!;
    expect(last).toMatchObject({ updatedBy: 'lifecycle' });
    expect(last.source).toContain(`shipped in release ${RELEASE.slice(0, 12)}`);
    // Not yet deployed: kept until 14 days, then closed with an explicit reason.
    clock += SEAT_RETENTION.mergedUnconfirmedMs;
    await retention().sweep();
    expect(keys('merge_queue')).toEqual([]);
    expect(store.history('cos', 'merge_queue').writes.at(-1)!.source).toContain(
      'deploy not confirmed',
    );
  });

  it('fails safe without a release commit or when Git cannot tell: nothing closes as shipped', async () => {
    feed([mq(1, { gate: 'merged', mergedSha: MERGED })]);
    await retention({ deployedCommit: undefined }).sweep();
    await retention({ isAncestor: async () => undefined }).sweep();
    expect(keys('merge_queue')).toEqual(['dimakis/mitzo#1']);
    // A host without a release (standalone checkout) still closes it after 14
    // days, saying the deploy was never confirmed, so rows can't pile up.
    clock += SEAT_RETENTION.mergedUnconfirmedMs;
    await retention({ deployedCommit: undefined }).sweep();
    expect(keys('merge_queue')).toEqual([]);
    expect(store.history('cos', 'merge_queue').writes.at(-1)!.source).toContain(
      'deploy not confirmed after 14 days (release unknown)',
    );
  });

  it('tells Git’s answers apart: a merge missing from the release clone is not shipped', async () => {
    const exits = new Map<string, number | undefined>();
    const git = async (args: string[]) => exits.get(args.join(' ')) ?? 0;
    const ask = gitIsAncestor('/repo', git);
    const commit = `${RELEASE}^{commit}`;
    expect(await ask(MERGED, RELEASE)).toBe(true);
    exits.set(`merge-base --is-ancestor ${MERGED} ${RELEASE}`, 1);
    expect(await ask(MERGED, RELEASE)).toBe(false);
    exits.set(`merge-base --is-ancestor ${MERGED} ${RELEASE}`, 128);
    expect(await ask(MERGED, RELEASE)).toBeUndefined();
    // Merged after the release was built: absent from its clone, so not contained.
    exits.set(`cat-file -e ${MERGED}^{commit}`, 128);
    expect(await ask(MERGED, RELEASE)).toBe(false);
    // Without the release commit itself, nothing can be judged.
    exits.set(`cat-file -e ${commit}`, 128);
    expect(await ask(MERGED, RELEASE)).toBeUndefined();
    expect(await ask('not-a-sha', RELEASE)).toBeUndefined();
  });

  it('reports which ledgers it closed, so a closed Workers row re-syncs the Merge queue', async () => {
    write('workers', [{ key: 'w-gone', data: { chatId: 'w-gone', role: 'b', state: 'idle' } }]);
    write('incidents', [{ key: 'i', data: { incident: 'x', status: 'resolved' } }]);
    clock += SEAT_RETENTION.resolvedIncidentMs;
    const changed: Array<[string, string[]]> = [];
    await retention({
      chatGone: (id) => id === 'w-gone',
      changed: (seat, ledgers) => changed.push([seat, [...ledgers].sort()]),
    }).sweep();
    expect(changed).toEqual([['cos', ['incidents', 'workers']]]);
  });

  it('closes other repos and hand rows a day after merge, and dropped rows a day after drop', async () => {
    feed([mq(3, { gate: 'merged', mergedSha: MERGED }, 'dimakis/centaur')]);
    write('merge_queue', [
      mq(4, { gate: 'merged' }),
      mq(5, { gate: 'dropped' }),
      mq(6, { gate: 'waiting' }),
    ]);
    await retention().sweep();
    expect(keys('merge_queue')).toHaveLength(4);
    clock += DAY;
    await retention().sweep();
    expect(keys('merge_queue')).toEqual(['dimakis/mitzo#6']);
  });

  it('closes resolved incidents after 7 days, never open or mitigated ones', async () => {
    write('incidents', [
      { key: 'i-resolved', data: { incident: 'disk', status: 'resolved' } },
      { key: 'i-open', data: { incident: 'ci', status: 'open' } },
      { key: 'i-mitigated', data: { incident: 'net', status: 'mitigated' } },
    ]);
    clock += SEAT_RETENTION.resolvedIncidentMs - 10;
    await retention().sweep();
    expect(keys('incidents')).toHaveLength(3);
    clock += 10;
    await retention().sweep();
    expect(keys('incidents')).toEqual(['i-mitigated', 'i-open']);
  });

  it('closes workers rows of deleted or archived chats', async () => {
    write('workers', [
      { key: 'w-live', data: { chatId: 'w-live', role: 'a', state: 'idle' } },
      { key: 'w-gone', data: { chatId: 'w-gone', role: 'b', state: 'idle' } },
    ]);
    await retention({ chatGone: (id) => id === 'w-gone' }).sweep();
    expect(keys('workers')).toEqual(['w-live']);
  });

  it('closes a superseded decision in the same revision, and legacy ones at the sweep', async () => {
    write('decisions', [{ key: 'd1', data: decision('Merge #1 first') }]);
    const receipt = write('decisions', [
      { key: 'd2', data: decision('Merge #2 first', { supersedes: 'd1' }) },
    ]);
    expect(receipt).toMatchObject({ status: 'appended', entries: 2 });
    expect(keys('decisions')).toEqual(['d2']);
    expect(store.history('cos', 'decisions').writes.at(-1)!.entries).toEqual([
      expect.objectContaining({ key: 'd2', op: 'upsert' }),
      { key: 'd1', op: 'close' },
    ]);
    // A self-reference or an unknown target closes nothing.
    write('decisions', [{ key: 'd3', data: decision('x', { supersedes: 'd3' }) }]);
    write('decisions', [{ key: 'd4', data: decision('y', { supersedes: 'nope' }) }]);
    expect(keys('decisions')).toEqual(['d2', 'd3', 'd4']);
  });

  it('only closes: the lifecycle author cannot write data, and nothing else can write as it', () => {
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'incidents',
          chatId: 'lifecycle',
          system: 'lifecycle',
          expectedRevision: 0,
          requestId: randomUUID(),
          source: 's',
          entries: [{ key: 'i', data: { incident: 'x', status: 'open' } }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'incidents',
          chatId: 'lifecycle',
          expectedRevision: 0,
          requestId: randomUUID(),
          source: 's',
          entries: [{ key: 'i', op: 'close' }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
  });
});

describe('no write amplification', () => {
  it('skips a write that changes nothing and stores only the entries that change', () => {
    write('incidents', [{ key: 'i1', data: { incident: 'disk', status: 'open' } }]);
    const revision = store.ledgerRevisions('cos').incidents;
    const requestId = randomUUID();
    const same = write(
      'incidents',
      [{ key: 'i1', data: { incident: 'disk', status: 'open' } }],
      'term-1',
      requestId,
    );
    expect(same).toMatchObject({ status: 'unchanged', revision, entries: 0 });
    // Retrying the unchanged write is still unchanged (nothing was recorded).
    expect(
      write(
        'incidents',
        [{ key: 'i1', data: { incident: 'disk', status: 'open' } }],
        'term-1',
        requestId,
      ),
    ).toMatchObject({ status: 'unchanged' });
    expect(write('incidents', [{ key: 'missing', op: 'close' }])).toMatchObject({
      status: 'unchanged',
    });
    const mixed = write('incidents', [
      { key: 'i1', data: { incident: 'disk', status: 'open' } },
      { key: 'i2', data: { incident: 'ci', status: 'open' } },
    ]);
    expect(mixed).toMatchObject({ status: 'appended', revision: revision + 1, entries: 1 });
    expect(
      store
        .history('cos', 'incidents')
        .writes.at(-1)!
        .entries.map((e) => e.key),
    ).toEqual(['i2']);
    // A stale expectedRevision is still a conflict, even for identical data.
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'incidents',
          chatId: 'term-1',
          expectedRevision: revision,
          requestId: randomUUID(),
          source: 's',
          entries: [{ key: 'i1', data: { incident: 'disk', status: 'open' } }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_revision_conflict' });
  });
});

describe('row caps', () => {
  it('refuses a term write that grows a ledger past its cap; updates, closes and PR Watch pass', () => {
    const cap = SEAT_LEDGER_ROW_CAPS.incidents;
    write(
      'incidents',
      Array.from({ length: cap }, (_, i) => ({
        key: `i${i}`,
        data: { incident: `x${i}`, status: 'open' },
      })),
    );
    expect(
      refusal(() =>
        write('incidents', [{ key: 'extra', data: { incident: 'y', status: 'open' } }]),
      ),
    ).toMatchObject({ code: 'ledger_row_cap', cap, openRows: cap, afterWrite: cap + 1 });
    // At the cap: updating, or replacing one row with another, is allowed.
    expect(
      write('incidents', [{ key: 'i0', data: { incident: 'x0', status: 'resolved' } }]),
    ).toMatchObject({
      status: 'appended',
    });
    expect(
      write('incidents', [
        { key: 'i1', op: 'close' },
        { key: 'extra', data: { incident: 'y', status: 'open' } },
      ]),
    ).toMatchObject({ status: 'appended' });
    // PR Watch evidence is never refused.
    write(
      'merge_queue',
      Array.from({ length: SEAT_LEDGER_ROW_CAPS.merge_queue }, (_, i) => mq(100 + i)),
    );
    store.registerWorker({ seatId: 'cos', chatId: 'w', role: 'r', requestId: randomUUID() });
    const receipt = store.append({
      seatId: 'cos',
      ledger: 'merge_queue',
      chatId: 'pr-watch',
      system: 'pr-watch',
      expectedRevision: store.ledgerRevisions('cos').merge_queue,
      requestId: randomUUID(),
      source: 'PR Watch',
      entries: [mq(999, { ownerChatId: 'w' })],
    });
    expect(receipt.status).toBe('appended');
    expect(store.storage('cos').ledgers.find((l) => l.ledger === 'merge_queue')).toMatchObject({
      openRows: SEAT_LEDGER_ROW_CAPS.merge_queue + 1,
      cap: SEAT_LEDGER_ROW_CAPS.merge_queue,
    });
  });
});

describe('write-log compaction', () => {
  /** Old writes in term 1, a handover, more terms; returns the sink's calls. */
  function seedHistory() {
    for (let i = 0; i < 5; i += 1)
      write('incidents', [{ key: `i${i}`, data: { incident: `x${i}`, status: 'open' } }]);
    write('decisions', [{ key: 'd1', data: decision('keep') }]);
    rotate('term-2');
    write('incidents', [{ key: 'i-term2', data: { incident: 't2', status: 'open' } }], 'term-2');
    rotate('term-3');
    write('incidents', [{ key: 'i-term3', data: { incident: 't3', status: 'open' } }], 'term-3');
    clock += SEAT_RETENTION.writeRetentionMs + DAY;
  }
  function sink(
    calls: Array<Parameters<SeatSnapshotSink>[0]>,
    override?: (bytes: Buffer) => unknown,
  ) {
    const saved = new Map<string, { id: string; revision: number; sha256: string }>();
    return ((input) => {
      calls.push(input);
      if (override) return override(input.bytes) as ReturnType<SeatSnapshotSink>;
      // Like the artifact store: the same request returns the same receipt.
      const prior = saved.get(input.requestId);
      if (prior) return prior;
      const receipt = {
        id: 'a1'.repeat(16),
        revision: saved.size + 1,
        sha256: createHash('sha256').update(input.bytes).digest('hex'),
      };
      saved.set(input.requestId, receipt);
      return receipt;
    }) as SeatSnapshotSink;
  }

  it('keeps the current and previous term, and older writes until 14 days have passed', () => {
    for (let i = 0; i < 3; i += 1)
      write('incidents', [{ key: `i${i}`, data: { incident: 'x', status: 'open' } }]);
    rotate('term-2');
    expect(store.compactionPlan('cos')).toEqual({ status: 'nothing_due' });
    rotate('term-3');
    // Term 1 is now older than the previous term, but younger than 14 days.
    expect(store.compactionPlan('cos')).toEqual({ status: 'nothing_due' });
    clock += SEAT_RETENTION.writeRetentionMs;
    expect(store.compactionPlan('cos')).toMatchObject({ status: 'due', throughTerm: 1 });
  });

  it('archives to the seat Telos item, then replaces old writes with a checkpoint', () => {
    seedHistory();
    const before = store.ledgerRevisions('cos');
    const calls: Array<Parameters<SeatSnapshotSink>[0]> = [];
    const result = retention({ sink: sink(calls) }).compact('cos');
    expect(result).toEqual({ status: 'compacted', writes: 6 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      itemId: '9023449ff7a06d01',
      filename: seatHistoryFilename('cos'),
    });
    const archived = calls[0]!.bytes
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(archived.map((w) => [w.ledger, w.revision, w.term])).toEqual([
      ['decisions', 1, 1],
      ['incidents', 1, 1],
      ['incidents', 2, 1],
      ['incidents', 3, 1],
      ['incidents', 4, 1],
      ['incidents', 5, 1],
    ]);
    expect(archived[1]).toHaveProperty('requestId');
    // Revisions never move backwards; current rows are unchanged.
    expect(store.ledgerRevisions('cos')).toEqual(before);
    expect(keys('incidents')).toEqual(['i-term2', 'i-term3', 'i0', 'i1', 'i2', 'i3', 'i4']);
    expect(store.ledger('cos', 'decisions')).toMatchObject({ revision: 1, updatedBy: 'term-1' });
    const storage = store.storage('cos');
    expect(storage.ledgers.find((l) => l.ledger === 'incidents')).toMatchObject({
      retainedWrites: 2,
      checkpoint: { throughRevision: 5, throughTerm: 1, writes: 5 },
    });
    expect(storage.lastCompaction).toMatchObject({ status: 'compacted', writes: 6 });
    // A second run has nothing left to do.
    expect(retention({ sink: sink(calls) }).compact('cos')).toEqual({ status: 'nothing_due' });
  });

  it('answers history reads past the horizon with the checkpoint, never silence', () => {
    seedHistory();
    retention({ sink: sink([]) }).compact('cos');
    const history = store.history('cos', 'incidents', 0);
    expect(history.writes.map((w) => w.revision)).toEqual([6, 7]);
    expect(history.compacted).toMatchObject({
      status: 'compacted',
      throughRevision: 5,
      throughTerm: 1,
      archive: { itemId: '9023449ff7a06d01', revision: 1 },
    });
    expect(history.compacted!.message).toContain('compacted');
    expect(store.history('cos', 'incidents', 5).compacted).toBeUndefined();
  });

  it('keeps idempotency across compaction: retained replays still replay, older ones say compacted', () => {
    for (let i = 0; i < 3; i += 1)
      write('incidents', [{ key: `i${i}`, data: { incident: 'x', status: 'open' } }]);
    const old = { key: 'i9', data: { incident: 'old', status: 'open' } };
    rotate('term-2');
    rotate('term-3');
    const retainedId = randomUUID();
    const retainedRevision = store.ledgerRevisions('cos').incidents;
    const retained = write(
      'incidents',
      [{ key: 'r', data: { incident: 'kept', status: 'open' } }],
      'term-3',
      retainedId,
    );
    clock += SEAT_RETENTION.writeRetentionMs + DAY;
    retention({ sink: sink([]) }).compact('cos');
    // The retained write's exact retry still replays.
    expect(
      store.append({
        seatId: 'cos',
        ledger: 'incidents',
        chatId: 'term-3',
        expectedRevision: retainedRevision,
        requestId: retainedId,
        source: 'test',
        entries: [{ key: 'r', data: { incident: 'kept', status: 'open' } }],
      }),
    ).toMatchObject({ status: 'replayed', revision: retained.revision });
    // A write that read before the checkpoint is told so, with the archive.
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'incidents',
          chatId: 'term-3',
          expectedRevision: 1,
          requestId: randomUUID(),
          source: 'test',
          entries: [old],
        }),
      ),
    ).toMatchObject({
      code: 'ledger_revision_compacted',
      checkpoint: { throughRevision: 3, throughTerm: 1 },
    });
    // Writing on from the current revision continues the same sequence.
    expect(write('incidents', [old], 'term-3')).toMatchObject({ revision: retained.revision + 1 });
  });

  it('fails closed: no deletion when the archive fails or its receipt does not match', () => {
    seedHistory();
    const writes = () => store.storage('cos').ledgers.reduce((n, l) => n + l.retainedWrites, 0);
    const total = writes();
    expect(
      retention({
        sink: sink([], () => {
          throw new Error('Telos down');
        }),
      }).compact('cos'),
    ).toEqual({ status: 'failed', code: 'archive_failed' });
    expect(writes()).toBe(total);
    expect(
      retention({
        sink: sink([], () => ({ id: 'x', revision: 1, sha256: '0'.repeat(64) })),
      }).compact('cos'),
    ).toEqual({ status: 'failed', code: 'archive_unconfirmed' });
    expect(
      retention({ sink: sink([], () => ({ id: '', revision: 1, sha256: '' })) }).compact('cos'),
    ).toEqual({ status: 'failed', code: 'archive_unconfirmed' });
    expect(writes()).toBe(total);
    expect(store.storage('cos').lastCompaction).toMatchObject({
      status: 'failed',
      code: 'archive_unconfirmed',
    });
    // An exact retry of the plan uses the same archive request.
    const calls: Array<Parameters<SeatSnapshotSink>[0]> = [];
    const fake = sink(calls);
    expect(retention({ sink: fake }).compact('cos').status).toBe('compacted');
    expect(writes()).toBeLessThan(total);
    const plan = calls[0]!.requestId;
    expect(plan).toMatch(/^seat-history-[a-f0-9]{32}$/);
  });

  it('refuses to apply a plan whose writes changed, deleting nothing', () => {
    seedHistory();
    const plan = store.compactionPlan('cos');
    if (plan.status !== 'due') throw new Error('expected a due plan');
    store.applyCompaction(plan, { itemId: plan.itemId, artifactId: 'x', revision: 1, sha256: 'y' });
    expect(
      refusal(() =>
        store.applyCompaction(plan, {
          itemId: plan.itemId,
          artifactId: 'x',
          revision: 2,
          sha256: 'y',
        }),
      ),
    ).toMatchObject({ code: 'seat_compaction_conflict' });
  });

  it('is blocked, and says why, without a Telos item, a handover snapshot or an archive writer', () => {
    seedHistory();
    store.updateSeat('cos', { telosItemId: null });
    expect(retention({ sink: sink([]) }).compact('cos')).toEqual({
      status: 'blocked',
      code: 'no_telos_item',
    });
    expect(store.storage('cos').lastCompaction).toMatchObject({
      status: 'blocked',
      code: 'no_telos_item',
    });
    store.updateSeat('cos', { telosItemId: '9023449ff7a06d01' });
    expect(retention({ sink: undefined }).compact('cos')).toEqual({
      status: 'blocked',
      code: 'archive_unavailable',
    });
  });

  it('never compacts past a term without a handover snapshot in Telos', () => {
    for (let i = 0; i < 3; i += 1)
      write('incidents', [{ key: `i${i}`, data: { incident: 'x', status: 'open' } }]);
    rotate('term-2', false);
    rotate('term-3', false);
    clock += SEAT_RETENTION.writeRetentionMs + DAY;
    expect(retention({ sink: sink([]) }).compact('cos')).toEqual({
      status: 'blocked',
      code: 'no_snapshot',
    });
    expect(store.storage('cos').ledgers.find((l) => l.ledger === 'incidents')!.retainedWrites).toBe(
      3,
    );
  });

  it('provisions the seat’s own item instead of blocking, and archives there', () => {
    seedHistory();
    store.updateSeat('cos', { telosItemId: null });
    const items = fakeSeatTelosItems();
    const calls: Array<Parameters<SeatSnapshotSink>[0]> = [];
    expect(retention({ sink: sink(calls), items }).compact('cos')).toMatchObject({
      status: 'compacted',
    });
    const itemId = store.seat('cos').telosItemId!;
    expect(items.calls).toMatchObject([{ sessionId: 'seat:cos', profile: 'work' }]);
    expect(calls).toMatchObject([{ itemId, filename: seatHistoryFilename('cos') }]);
  });

  it('stays fail closed while Telos is down: no item, no archive, every write kept', () => {
    seedHistory();
    store.updateSeat('cos', { telosItemId: null });
    const items = fakeSeatTelosItems();
    items.down = true;
    const calls: Array<Parameters<SeatSnapshotSink>[0]> = [];
    const writes = () => store.storage('cos').ledgers.reduce((n, l) => n + l.retainedWrites, 0);
    const before = writes();
    expect(retention({ sink: sink(calls), items }).compact('cos')).toEqual({
      status: 'failed',
      code: 'telos_item_unavailable',
    });
    expect(calls).toEqual([]);
    expect(writes()).toBe(before);
    expect(store.storage('cos').lastCompaction).toMatchObject({
      status: 'failed',
      code: 'telos_item_unavailable',
    });
  });

  it('saves a pending handover snapshot first, and only then compacts that term', () => {
    for (let i = 0; i < 3; i += 1)
      write('incidents', [{ key: `i${i}`, data: { incident: 'x', status: 'open' } }]);
    // Term 1 ended during a Telos outage: its snapshot waits on the host.
    const current = store.seat('cos').currentTerm!;
    store.startTerm({
      seatId: 'cos',
      chatId: 'term-2',
      reason: 'rotation',
      expectedTerm: current.term,
      requestId: randomUUID(),
      pendingSnapshot: {
        markdown: '# Chief of Staff: ledger snapshot',
        requestId: 'handover-1',
        sessionId: 'term-1',
        code: 'telos_item_unavailable',
      },
    });
    rotate('term-3');
    clock += SEAT_RETENTION.writeRetentionMs + DAY;
    const items = fakeSeatTelosItems();
    const calls: Array<Parameters<SeatSnapshotSink>[0]> = [];
    const saving = sink(calls);
    let telosDown = true;
    const outage: SeatSnapshotSink = (input) => {
      if (telosDown) throw new Error('Telos database unavailable');
      return saving(input);
    };
    const down = retention({ sink: outage, items });
    expect(down.compactAll()).toEqual([{ seat: 'cos', status: 'blocked', code: 'no_snapshot' }]);
    expect(calls).toEqual([]);
    expect(store.terms('cos')[0].snapshotPending).toMatchObject({
      attempts: 2,
      code: 'seat_snapshot_failed',
    });

    telosDown = false;
    const changed: string[] = [];
    const up = retention({ sink: outage, items, changed: (seatId) => changed.push(seatId) });
    expect(up.compactAll()).toMatchObject([{ seat: 'cos', status: 'compacted' }]);
    expect(store.terms('cos')[0]).toMatchObject({
      snapshot: { itemId: '9023449ff7a06d01' },
      snapshotPending: null,
    });
    expect(calls.map((call) => call.filename)).toEqual([
      'cos-seat-cos-ledgers.md',
      seatHistoryFilename('cos'),
    ]);
    expect(calls[0]).toMatchObject({
      requestId: 'handover-1:9023449ff7a06d01',
      sessionId: 'term-1',
    });
    expect(changed).toContain('cos');
  });

  it('splits a large backlog into archive batches under the Telos limit, in UTF-8 bytes', () => {
    // Non-ASCII text: characters undercount the bytes the artifact store measures.
    for (let i = 0; i < 4; i += 1)
      write('incidents', [
        { key: `u${i}`, data: { incident: 'Δίσκος γεμάτος ✓'.repeat(8), status: 'open' } },
      ]);
    rotate('term-2');
    rotate('term-3');
    clock += SEAT_RETENTION.writeRetentionMs + DAY;
    const plan = store.compactionPlan('cos', 900);
    if (plan.status !== 'due') throw new Error('expected a due plan');
    expect(Buffer.byteLength(plan.jsonl, 'utf8')).toBeLessThanOrEqual(900);
    expect(plan.ledgers.reduce((n, l) => n + l.count, 0)).toBeLessThan(4);
  });

  it('still deletes a never-used seat after compaction runs recorded its outcome', () => {
    store.createSeat({ id: 'spare', title: 'Spare' });
    retention({ sink: sink([]) }).compactAll();
    expect(store.storage('spare').lastCompaction).toMatchObject({ status: 'nothing_due' });
    store.deleteSeat('spare');
    expect(store.seats().map((seat) => seat.id)).not.toContain('spare');
  });

  it('keeps compacting other seats when one seat fails, logging it with the seat id', () => {
    store.createSeat({ id: 'other', title: 'Other' });
    const original = store.recordCompaction.bind(store);
    store.recordCompaction = (seatId, ...rest) => {
      if (seatId === 'cos') throw new Error('disk full');
      return original(seatId, ...rest);
    };
    const results = retention({ sink: sink([]) }).compactAll();
    expect(results.map((r) => [r.seat, r.status])).toEqual(
      expect.arrayContaining([
        ['cos', 'nothing_due'],
        ['other', 'nothing_due'],
      ]),
    );
    expect(store.storage('other').lastCompaction).toMatchObject({ status: 'nothing_due' });
    const plan = vi.spyOn(store, 'compactionPlan').mockImplementation((id) => {
      if (id === 'cos') throw new Error('corrupt');
      return { status: 'nothing_due' };
    });
    expect(
      retention({ sink: sink([]) })
        .compactAll()
        .map((r) => [r.seat, r.status]),
    ).toEqual(
      expect.arrayContaining([
        ['cos', 'failed'],
        ['other', 'nothing_due'],
      ]),
    );
    plan.mockRestore();
  });

  it('gives the health output counts only: no row keys or archive identifiers', () => {
    seedHistory();
    retention({ sink: sink([]) }).compact('cos');
    write('decisions', [{ key: 'd-secret-key', data: decision('x') }], 'term-3');
    clock += SEAT_RETENTION.decisionReviewMs;
    const health = seatLedgerHealth(store.storage('cos'));
    const text = JSON.stringify(health);
    expect(text).not.toContain('d-secret-key');
    expect(text).not.toContain('a1a1a1');
    expect(text).not.toContain('9023449ff7a06d01');
    expect(health).toMatchObject({
      seat: 'cos',
      decisionsToReview: 2,
      lastCompaction: { status: 'compacted' },
    });
    expect(health.ledgers.find((l) => l.ledger === 'incidents')).toMatchObject({
      compactedWrites: 5,
      retainedWrites: 2,
    });
  });
});

describe('promote a decision to the charter', () => {
  it('appends it to the charter and closes the row in one step; an exact retry replays', () => {
    write('decisions', [{ key: 'd-merge-rule', data: decision('All CI green before merge') }]);
    const requestId = randomUUID();
    const before = resolveSeatCharter(store.seat('cos')).text;
    const result = store.promoteDecision({ seatId: 'cos', key: 'd-merge-rule', requestId });
    expect(result.receipt).toMatchObject({ status: 'appended', updatedBy: 'operator' });
    expect(result.seat.charter).toContain(before);
    expect(result.seat.charter).toContain(
      'Standing decisions (promoted from the decisions ledger):',
    );
    expect(result.seat.charter).toContain('- All CI green before merge (Dimitri,');
    expect(keys('decisions')).toEqual([]);
    expect(
      store.promoteDecision({ seatId: 'cos', key: 'd-merge-rule', requestId }).receipt.status,
    ).toBe('replayed');
    // A second promotion adds under the same heading.
    write('decisions', [{ key: 'd2', data: decision('Deploys only by Dimitri') }]);
    const charter = store.promoteDecision({ seatId: 'cos', key: 'd2', requestId: randomUUID() })
      .seat.charter!;
    expect(charter.match(/Standing decisions/g)).toHaveLength(1);
    expect(
      refusal(() => store.promoteDecision({ seatId: 'cos', key: 'nope', requestId: randomUUID() })),
    ).toMatchObject({ code: 'decision_not_found' });
  });

  it('refuses a promotion that would overflow the charter, changing nothing', () => {
    store.updateSeat('cos', { charter: 'x'.repeat(7990) });
    write('decisions', [
      { key: 'd', data: decision('A rule long enough to overflow the charter') },
    ]);
    expect(
      refusal(() => store.promoteDecision({ seatId: 'cos', key: 'd', requestId: randomUUID() })),
    ).toMatchObject({ code: 'seat_charter_full' });
    expect(keys('decisions')).toEqual(['d']);
    expect(store.seat('cos').charter).toBe('x'.repeat(7990));
  });

  it('flags decisions older than 7 days for review in storage', () => {
    write('decisions', [{ key: 'old', data: decision('old') }]);
    clock += SEAT_RETENTION.decisionReviewMs;
    write('decisions', [{ key: 'new', data: decision('new') }]);
    expect(store.storage('cos').decisionsToReview).toEqual(['old']);
  });
});
