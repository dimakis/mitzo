import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ROTATION_AUTHOR, SeatError, SeatStore } from '../seat-store.js';

let dir: string;
let store: SeatStore;
let clock = 1_000;
const pr = (number: number, extra: Record<string, unknown> = {}) => ({
  key: `dimakis/mitzo#${number}`,
  data: { pr: { repo: 'dimakis/mitzo', number }, ...extra },
});
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SeatError);
    return (error as SeatError).toJSON();
  }
  throw new Error('expected a refusal');
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-store-'));
  store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
  store.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  store.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first term',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('SeatStore', () => {
  it('appends revisions with author, time, term and source, and reads the current view', () => {
    const first = store.append({
      seatId: 'cos',
      ledger: 'merge_queue',
      chatId: 'term-1',
      expectedRevision: 0,
      requestId: '11111111-1111-4111-8111-111111111111',
      source: 'PR Watch: CI green',
      entries: [pr(12, { ci: 'green' }), pr(13)],
    });
    expect(first).toMatchObject({
      status: 'appended',
      revision: 1,
      term: 1,
      updatedBy: 'term-1',
      entries: 2,
    });
    store.append({
      seatId: 'cos',
      ledger: 'merge_queue',
      chatId: 'term-1',
      expectedRevision: 1,
      requestId: '22222222-2222-4222-8222-222222222222',
      source: 'merged #13',
      entries: [{ key: 'dimakis/mitzo#13', op: 'close' }, pr(12, { ci: 'green', gate: 'ready' })],
    });
    const view = store.ledger('cos', 'merge_queue');
    expect(view.revision).toBe(2);
    expect(view.updatedBy).toBe('term-1');
    expect(view.entries).toHaveLength(1);
    expect(view.entries[0]).toMatchObject({
      key: 'dimakis/mitzo#12',
      revision: 2,
      source: 'merged #13',
      data: { ci: 'green', gate: 'ready', centaurOnHead: 'none' },
    });
    const history = store.history('cos', 'merge_queue');
    expect(history.writes.map((write) => [write.revision, write.term, write.source])).toEqual([
      [1, 1, 'PR Watch: CI green'],
      [2, 1, 'merged #13'],
    ]);
    expect(history.writes[1].entries[0]).toEqual({ key: 'dimakis/mitzo#13', op: 'close' });
    expect(store.ledgerRevisions('cos')).toEqual({
      merge_queue: 2,
      workers: 0,
      decisions: 0,
      incidents: 0,
    });
  });

  it('rejects a stale expected revision instead of overwriting', () => {
    const base = { seatId: 'cos', ledger: 'incidents' as const, chatId: 'term-1', source: 's' };
    store.append({
      ...base,
      expectedRevision: 0,
      requestId: '33333333-3333-4333-8333-333333333333',
      entries: [{ key: 'disk', data: { incident: 'Disk full', status: 'open' } }],
    });
    const conflict = refusal(() =>
      store.append({
        ...base,
        expectedRevision: 0,
        requestId: '44444444-4444-4444-8444-444444444444',
        entries: [{ key: 'disk', data: { incident: 'Disk full', status: 'resolved' } }],
      }),
    );
    expect(conflict).toMatchObject({
      status: 'refused',
      code: 'ledger_revision_conflict',
      expectedRevision: 0,
      currentRevision: 1,
    });
    expect(store.ledger('cos', 'incidents').entries[0].data.status).toBe('open');
  });

  it('replays an exact retry and refuses a reused requestId with different content', () => {
    const write = {
      seatId: 'cos',
      ledger: 'decisions' as const,
      chatId: 'term-1',
      expectedRevision: 0,
      requestId: '55555555-5555-4555-8555-555555555555',
      source: 'chat d1ca0a6b',
      entries: [
        {
          key: 'location',
          data: {
            decision: 'Seat card above Pinned to Today',
            by: 'Dimitri',
            at: '2026-11-30T10:00:00Z',
            source: { chatId: 'd1ca0a6b', messageId: 'm1' },
          },
        },
      ],
    };
    expect(store.append(write).status).toBe('appended');
    expect(store.append(write)).toMatchObject({ status: 'replayed', revision: 1 });
    expect(store.ledger('cos', 'decisions').revision).toBe(1);
    expect(refusal(() => store.append({ ...write, source: 'other' })).code).toBe(
      'ledger_request_conflict',
    );
  });

  it('validates entries against the ledger schema and refuses writes to Needs you', () => {
    const base = {
      seatId: 'cos',
      chatId: 'term-1',
      expectedRevision: 0,
      requestId: '66666666-6666-4666-8666-666666666666',
      source: 's',
    };
    expect(
      refusal(() =>
        store.append({
          ...base,
          ledger: 'workers',
          entries: [{ key: 'w', data: { chatId: 'w', role: 'x', state: 'asleep' } }],
        }),
      ),
    ).toMatchObject({ code: 'ledger_entry_invalid', path: 'state' });
    expect(
      refusal(() => store.append({ ...base, ledger: 'needs_you', entries: [{ key: 'x' }] })).code,
    ).toBe('ledger_derived');
  });

  it('lets a worker append only its own Workers report and refuses everyone else', () => {
    store.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'term-1',
      expectedRevision: 0,
      requestId: '77777777-7777-4777-8777-777777777777',
      source: 'roster',
      entries: [{ key: 'worker-a', data: { chatId: 'worker-a', role: 'slice 2', state: 'busy' } }],
    });
    const report = (chatId: string, key: string, ledger: 'workers' | 'incidents' = 'workers') =>
      store.append({
        seatId: 'cos',
        ledger,
        chatId,
        expectedRevision: store.ledgerRevisions('cos')[ledger],
        requestId: crypto.randomUUID(),
        source: 'report',
        entries: [
          ledger === 'workers'
            ? {
                key,
                data: { chatId: key, role: 'slice 2', state: 'idle', lastReport: 'PR opened' },
              }
            : { key, data: { incident: 'x', status: 'open' } },
        ],
      });
    expect(report('worker-a', 'worker-a').status).toBe('appended');
    expect(refusal(() => report('worker-a', 'worker-b'))).toMatchObject({
      code: 'ledger_writer_unauthorized',
      role: 'worker',
    });
    expect(refusal(() => report('worker-a', 'i', 'incidents')).code).toBe(
      'ledger_writer_unauthorized',
    );
    expect(refusal(() => report('stranger', 'stranger'))).toMatchObject({
      code: 'ledger_writer_unauthorized',
      role: null,
      chatId: 'stranger',
    });
    expect(refusal(() => store.assertCanRead('cos', 'stranger')).code).toBe(
      'ledger_reader_unauthorized',
    );
    expect(store.assertCanRead('cos', 'worker-a')).toBe('worker');
  });

  it('reports PRs the term newly assigns on a Workers row, after commit and once', () => {
    // mitzo-core#36: the term reassigned a PR on the Workers ledger and PR
    // Watch never heard of it.
    const assigned: unknown[] = [];
    store.onWorkerPrsAssigned((a) => assigned.push(a));
    const write = (
      chatId: string,
      data: Record<string, unknown>,
      requestId = crypto.randomUUID(),
    ) =>
      store.append({
        seatId: 'cos',
        ledger: 'workers',
        chatId,
        expectedRevision: store.ledgerRevisions('cos').workers,
        requestId,
        source: 'roster',
        entries: [{ key: data.chatId as string, data: { role: 'w', state: 'busy', ...data } }],
      });
    const requestId = crypto.randomUUID();
    write(
      'term-1',
      { chatId: 'worker-a', prs: ['dimakis/mitzo#5'], owns: ['slice', 'Dimakis/Mitzo-Core#36'] },
      requestId,
    );
    expect(assigned).toEqual([
      { seatId: 'cos', chatId: 'worker-a', prs: ['dimakis/mitzo#5', 'dimakis/mitzo-core#36'] },
    ]);
    // An exact replay notifies nothing again; unchanged PRs are not reassigned.
    assigned.length = 0;
    store.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: 'term-1',
      expectedRevision: 0,
      requestId,
      source: 'roster',
      entries: [
        {
          key: 'worker-a',
          data: {
            role: 'w',
            state: 'busy',
            chatId: 'worker-a',
            prs: ['dimakis/mitzo#5'],
            owns: ['slice', 'Dimakis/Mitzo-Core#36'],
          },
        },
      ],
    });
    write('term-1', {
      chatId: 'worker-a',
      prs: ['dimakis/mitzo#5'],
      owns: ['dimakis/mitzo-core#36'],
    });
    expect(assigned).toEqual([]);
    // A landing call assigns its PR.
    write('term-1', {
      chatId: 'worker-a',
      prs: ['dimakis/mitzo#5'],
      landing: { pr: 'dimakis/mitzo#9', calledAt: '2026-12-22T10:00:00Z' },
    });
    expect(assigned).toEqual([{ seatId: 'cos', chatId: 'worker-a', prs: ['dimakis/mitzo#9'] }]);
    // A worker listing a PR on its own row is not a reassignment.
    assigned.length = 0;
    write('worker-a', { chatId: 'worker-a', prs: ['dimakis/mitzo#5', 'dimakis/mitzo#11'] });
    expect(assigned).toEqual([]);
    // A host write (rotation, an idle worker's resume) is not a reassignment.
    store.append({
      seatId: 'cos',
      ledger: 'workers',
      chatId: ROTATION_AUTHOR,
      system: ROTATION_AUTHOR,
      expectedRevision: store.ledgerRevisions('cos').workers,
      requestId: crypto.randomUUID(),
      source: 'rotation',
      entries: [
        {
          key: 'worker-c',
          data: { chatId: 'worker-c', role: 'w', state: 'idle', prs: ['dimakis/mitzo#5'] },
        },
      ],
    });
    expect(assigned).toEqual([]);
    // A failing listener never fails the committed write.
    store.onWorkerPrsAssigned(() => {
      throw new Error('boom');
    });
    expect(write('term-1', { chatId: 'worker-b', prs: ['dimakis/mitzo#12'] }).status).toBe(
      'appended',
    );
    expect(assigned).toEqual([{ seatId: 'cos', chatId: 'worker-b', prs: ['dimakis/mitzo#12'] }]);
  });

  it('persists the seat, terms and ledgers across a restart', () => {
    store.append({
      seatId: 'cos',
      ledger: 'incidents',
      chatId: 'term-1',
      expectedRevision: 0,
      requestId: '88888888-8888-4888-8888-888888888888',
      source: 's',
      entries: [{ key: 'disk', data: { incident: 'Disk full', status: 'open' } }],
    });
    store.startTerm({
      seatId: 'cos',
      chatId: 'term-2',
      reason: '75% context',
      expectedTerm: 1,
      requestId: crypto.randomUUID(),
    });
    store.close();
    store = new SeatStore(join(dir, 'seats.db'));
    expect(store.seat('cos')).toMatchObject({
      title: 'Chief of Staff',
      currentTerm: { term: 2, chatId: 'term-2' },
    });
    expect(store.terms('cos')[0]).toMatchObject({
      term: 1,
      chatId: 'term-1',
      ledgerRevisions: { incidents: 1, merge_queue: 0 },
    });
    expect(store.terms('cos')[0].endedAt).not.toBeNull();
    expect(store.ledger('cos', 'incidents').entries[0]).toMatchObject({
      key: 'disk',
      updatedBy: 'term-1',
    });
    expect(store.memberships('term-1')).toEqual([{ seat: 'cos', role: 'former_term' }]);
    expect(
      refusal(() =>
        store.append({
          seatId: 'cos',
          ledger: 'incidents',
          chatId: 'term-1',
          expectedRevision: 1,
          requestId: '99999999-9999-4999-8999-999999999999',
          source: 's',
          entries: [{ key: 'disk', op: 'close' }],
        }),
      ).code,
    ).toBe('ledger_writer_unauthorized');
  });

  it('rejects a term start against a stale term or changed ledgers', () => {
    expect(
      refusal(() =>
        store.startTerm({
          seatId: 'cos',
          chatId: 'x',
          reason: 'r',
          expectedTerm: 0,
          requestId: crypto.randomUUID(),
        }),
      ),
    ).toMatchObject({ code: 'seat_term_conflict', currentTerm: 1 });
    expect(
      refusal(() =>
        store.startTerm({
          seatId: 'cos',
          chatId: 'x',
          reason: 'r',
          expectedTerm: 1,
          requestId: crypto.randomUUID(),
          expectedRevisions: { merge_queue: 3, workers: 0, decisions: 0, incidents: 0 },
        }),
      ).code,
    ).toBe('handover_ledgers_changed');
    expect(store.seat('cos').currentTerm?.chatId).toBe('term-1');
  });

  it('replays an exact term-start retry and refuses its requestId for another chat', () => {
    const requestId = 'abababab-abab-4bab-8bab-abababababab';
    const start = { seatId: 'cos', chatId: 'term-2', reason: 'rotate', expectedTerm: 1, requestId };
    const first = store.startTerm(start);
    expect(store.startTerm(start)).toEqual(first);
    expect(store.terms('cos')).toHaveLength(2);
    expect(store.termRequest('cos', requestId, 'term-2')).toMatchObject({
      term: { term: 2 },
      previous: { term: 1, chatId: 'term-1' },
    });
    expect(refusal(() => store.startTerm({ ...start, chatId: 'other' })).code).toBe(
      'seat_term_request_conflict',
    );
  });

  it('requires a workers row key to equal its chatId', () => {
    const write = (key: string, chatId: string) =>
      store.append({
        seatId: 'cos',
        ledger: 'workers',
        chatId: 'term-1',
        expectedRevision: 0,
        requestId: crypto.randomUUID(),
        source: 'roster',
        entries: [{ key, data: { chatId, role: 'r', state: 'idle' } }],
      });
    expect(refusal(() => write('a', 'b'))).toMatchObject({
      code: 'ledger_entry_invalid',
      path: 'chatId',
    });
    expect(store.memberships('a')).toEqual([]);
    expect(write('a', 'a').status).toBe('appended');
  });

  it('resolves membership and refuses non-members with a structured diagnostic', () => {
    expect(store.resolveMembership('term-1')).toEqual({ seat: 'cos', role: 'term' });
    expect(refusal(() => store.resolveMembership('nobody'))).toMatchObject({
      status: 'refused',
      code: 'seat_membership_missing',
      chatId: 'nobody',
    });
    expect(refusal(() => store.resolveMembership('term-1', 'missing')).code).toBe('seat_not_found');
  });
});
