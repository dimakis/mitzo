import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionRetirement } from '@mitzo/protocol';
import { ChatRetirementIncomplete, createChatRetirement } from '../chat-retirement.js';
import {
  createSeatClosedWorkerRetirement,
  SEAT_WORKER_EFFECT_MAX_ATTEMPTS,
} from '../seat-closed-workers.js';
import { SeatStore } from '../seat-store.js';

function retirementFixture() {
  const sessions = new Map<string, { retired: SessionRetirement | null; watches: string[] }>([
    ['worker', { retired: null, watches: [] }],
  ]);
  const prompts = {
    retireSession: vi.fn((_id: string) => ['timer-1']),
    reopenSession: vi.fn((_id: string) => ({ resumed: ['timer-1'], held: ['timer-2'] })),
  };
  // watch-a and watch-b are watching; watch-old was paused by the user before.
  const lifecycle = new Map([
    ['watch-a', 'watching'],
    ['watch-b', 'watching'],
    ['watch-old', 'paused'],
  ]);
  const watches = {
    running: vi.fn((_id: string) =>
      [...lifecycle].filter(([, state]) => state === 'watching').map(([id]) => id),
    ),
    stop: vi.fn((_id: string) => {
      for (const id of lifecycle.keys()) lifecycle.set(id, 'paused');
    }),
    stillStopped: (_id: string, ids: string[]) =>
      ids.filter((id) => lifecycle.get(id) === 'paused').length,
  };
  const changed = vi.fn();
  let busy = false;
  let queue: typeof prompts | null = prompts;
  const retirement = createChatRetirement({
    events: {
      getSession: (id) => sessions.get(id) ?? null,
      setSessionRetirement: (id, retired) => {
        const meta = sessions.get(id);
        if (!meta) return false;
        meta.retired = retired;
        if (!retired) meta.watches = [];
        return true;
      },
      retiredWatches: (id) => sessions.get(id)?.watches ?? [],
      setRetiredWatches: (id, ids) => {
        sessions.get(id)!.watches = ids;
      },
    },
    prompts: () => queue,
    watches,
    isBusy: () => busy,
    changed,
    now: () => 5000,
  });
  const stopQueue = () => {
    queue = null;
  };
  const startQueue = () => {
    queue = prompts;
  };
  const setBusy = (value: boolean) => {
    busy = value;
  };
  return {
    sessions,
    prompts,
    watches,
    lifecycle,
    changed,
    retirement,
    stopQueue,
    startQueue,
    setBusy,
  };
}

describe('chat retirement', () => {
  it('marks first, then pauses timers and stops Watches; Reopen resumes timers only', () => {
    const f = retirementFixture();
    const order: string[] = [];
    f.prompts.retireSession.mockImplementation(() => {
      // The fence (session metadata) already holds when timers pause.
      order.push(`timers:${f.sessions.get('worker')!.retired?.by}`);
      return ['timer-1'];
    });
    f.watches.stop.mockImplementation(() => {
      order.push('watches');
      for (const id of f.lifecycle.keys()) f.lifecycle.set(id, 'paused');
    });
    expect(f.retirement.retire('worker', 'seat')).toEqual({
      status: 'retired',
      retired: { at: 5000, by: 'seat' },
      pausedTimers: ['timer-1'],
      whileRunning: false,
      failures: [],
    });
    expect(order).toEqual(['timers:seat', 'watches']);
    expect(f.retirement.isRetired('worker')).toBe(true);
    // Repeating finishes nothing new and keeps the first retirement.
    expect(f.retirement.retire('worker', 'operator')).toMatchObject({
      status: 'already_retired',
      retired: { at: 5000, by: 'seat' },
    });
    // The operator restarts one of the Watches retirement stopped.
    f.lifecycle.set('watch-b', 'watching');
    // Reopen reports a held timer, and only the Watches retirement stopped
    // that are still stopped: watch-old was paused before, so not counted.
    expect(f.retirement.reopen('worker')).toEqual({
      status: 'reopened',
      resumedTimers: ['timer-1'],
      heldTimers: ['timer-2'],
      stoppedWatches: 1,
      failures: [],
    });
    // Reopen never restarts Watches: another chat may own those PRs now.
    expect(f.watches.stop).toHaveBeenCalledTimes(2);
    expect(f.retirement.reopen('worker')).toEqual({ status: 'not_retired' });
    expect(f.retirement.retire('missing', 'operator')).toEqual({ status: 'unavailable' });
  });

  it('keeps the fence and reports a failed later step instead of hiding it', () => {
    const f = retirementFixture();
    f.watches.stop.mockImplementation(() => {
      throw Error('authority_unavailable');
    });
    expect(f.retirement.retire('worker', 'operator')).toMatchObject({
      status: 'retired',
      failures: [{ stage: 'watches', code: 'authority_unavailable' }],
    });
    expect(f.retirement.isRetired('worker')).toBe(true);
  });

  it('reports a stopped prompt queue instead of apparent success', () => {
    const f = retirementFixture();
    f.stopQueue();
    expect(f.retirement.retire('worker', 'operator')).toMatchObject({
      status: 'retired',
      pausedTimers: [],
      failures: [{ stage: 'timers', code: 'prompt_queue_unavailable' }],
    });
  });

  it('says when the chat was retired mid-turn (that turn is not interrupted)', () => {
    const f = retirementFixture();
    f.setBusy(true);
    expect(f.retirement.retire('worker', 'seat')).toMatchObject({
      status: 'retired',
      whileRunning: true,
    });
  });

  it('seat retirement throws on a failed step so it is retried, and the retry finishes it', () => {
    const f = retirementFixture();
    f.stopQueue();
    expect(() => f.retirement.retireForSeat('worker')).toThrow(ChatRetirementIncomplete);
    expect(() => f.retirement.retireForSeat('worker')).toThrow(
      'retire_incomplete:timers=prompt_queue_unavailable',
    );
    f.startQueue();
    expect(f.retirement.retireForSeat('worker')).toBe('retired');
    expect(f.prompts.retireSession).toHaveBeenCalledTimes(1);
    expect(f.retirement.retireForSeat('missing')).toBe('gone');
  });

  it('the seat reopens only a chat it retired, never one the operator retired', () => {
    const f = retirementFixture();
    expect(f.retirement.reopenForSeat('worker')).toEqual({ status: 'not_seat_retired' });
    f.retirement.retire('worker', 'operator');
    expect(f.retirement.reopenForSeat('worker')).toEqual({ status: 'not_seat_retired' });
    expect(f.retirement.isRetired('worker')).toBe(true);
    f.retirement.reopen('worker');
    f.retirement.retire('worker', 'seat');
    expect(f.retirement.reopenForSeat('worker')).toEqual({ status: 'reopened', failures: [] });
    expect(f.retirement.isRetired('worker')).toBe(false);
    expect(f.retirement.reopenForSeat('missing')).toEqual({ status: 'gone' });
  });
});

describe('seat closing a worker row', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  const seatFixture = () => {
    const dir = mkdtempSync(join(tmpdir(), 'seat-close-'));
    dirs.push(dir);
    const path = join(dir, 'seats.db');
    let clock = 1_000_000;
    let seats = new SeatStore(path, () => clock);
    seats.createSeat({ id: 'mitzo', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
    seats.startTerm({
      seatId: 'mitzo',
      chatId: 'term',
      reason: 'first',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    });
    const write = (
      entries: Parameters<SeatStore['append']>[0]['entries'],
      chatId = 'term',
      seatId = 'mitzo',
    ) =>
      seats.append({
        seatId,
        ledger: 'workers',
        chatId,
        expectedRevision: seats.ledgerRevisions(seatId).workers,
        requestId: crypto.randomUUID(),
        source: 'roster',
        entries,
      });
    const row = (chatId: string) => ({
      key: chatId,
      data: { chatId, role: 'w', state: 'busy' },
    });
    /** The term adds a worker row and the worker reports it (consent). */
    const hire = (chatId: string, seatId = 'mitzo', term = 'term') => {
      write([row(chatId)], term, seatId);
      write([{ key: chatId, data: { chatId, role: 'w', state: 'idle' } }], chatId, seatId);
    };
    const retire = vi.fn((_chatId: string): 'retired' | 'gone' => 'retired');
    const reopen = vi.fn(
      (_chatId: string): 'reopened' | 'not_seat_retired' | 'gone' => 'not_seat_retired',
    );
    const launchers = new Map<string, string>();
    const reconciler = () =>
      createSeatClosedWorkerRetirement({
        seats,
        retire,
        reopen,
        launchedBy: (id) => launchers.get(id),
        now: () => clock,
      });
    const f = {
      path,
      write,
      row,
      hire,
      retire,
      reopen,
      launchers,
      closed: reconciler(),
      get seats() {
        return seats;
      },
      advance(ms: number) {
        clock += ms;
      },
      /** Restart: a new store and reconciler over the same database. */
      restart() {
        seats.close();
        seats = new SeatStore(path, () => clock);
        f.closed = reconciler();
      },
    };
    return f;
  };

  it('retires a chat that worked for the seat when the term closes its row, once', () => {
    const f = seatFixture();
    f.hire('w1');
    f.hire('w2');
    f.write([
      { key: 'w1', op: 'close' },
      { key: 'w2', op: 'close' },
    ]);
    // w2 was re-added before the pass: still a worker, left alone.
    f.write([f.row('w2')]);
    expect(f.closed.reconcile()).toEqual({ retired: ['w1'], reopened: [], retryAt: null });
    expect(f.retire.mock.calls).toEqual([['w1']]);
    // w2's re-add found it not retired by the seat: nothing to reopen.
    expect(f.closed.reconcile()).toEqual({ retired: [], reopened: [], retryAt: null });
    f.seats.close();
  });

  it('never retires a chat the term added and closed without its consent', () => {
    const f = seatFixture();
    // The operator's own chat, another seat's former term, a mistyped ID: the
    // term adds a row naming it, then closes it.
    f.write([f.row('operator-own-chat')]);
    f.write([{ key: 'operator-own-chat', op: 'close' }]);
    // The operator closing such a row retires nothing either.
    f.write([f.row('other-chat')]);
    f.seats.removeWorker({ seatId: 'mitzo', chatId: 'other-chat', requestId: crypto.randomUUID() });
    expect(f.closed.reconcile().retired).toEqual([]);
    expect(f.retire).not.toHaveBeenCalled();
    f.seats.close();
  });

  it('retires an operator-registered worker, and one a seat term launched', () => {
    const f = seatFixture();
    f.seats.registerWorker({
      seatId: 'mitzo',
      chatId: 'registered',
      role: 'w',
      requestId: crypto.randomUUID(),
    });
    // Launched by the term (creation provenance), never reported its row.
    f.launchers.set('launched', 'term');
    f.write([f.row('launched')]);
    // Launched by a chat outside the seat: no consent.
    f.launchers.set('foreign', 'someone-else');
    f.write([f.row('foreign')]);
    f.write([
      { key: 'registered', op: 'close' },
      { key: 'launched', op: 'close' },
      { key: 'foreign', op: 'close' },
    ]);
    expect(f.closed.reconcile().retired).toEqual(['registered', 'launched']);
    f.seats.close();
  });

  it('keeps a close written before a restart and retires it after', () => {
    const f = seatFixture();
    f.hire('w3');
    f.write([{ key: 'w3', op: 'close' }]);
    // Restarted before any pass (the coalesce window or first sync).
    f.restart();
    expect(f.closed.reconcile().retired).toEqual(['w3']);
    expect(f.closed.reconcile().retired).toEqual([]);
    f.seats.close();
  });

  it('retries a failed retirement with backoff, across a restart, then abandons it', () => {
    const f = seatFixture();
    f.hire('w4');
    f.write([{ key: 'w4', op: 'close' }]);
    f.retire.mockImplementationOnce(() => {
      throw new ChatRetirementIncomplete([{ stage: 'timers', code: 'prompt_queue_unavailable' }]);
    });
    const first = f.closed.reconcile();
    expect(first.retired).toEqual([]);
    expect(first.retryAt).toBe(1_000_000 + 30_000);
    f.restart();
    // Not before its backoff.
    expect(f.closed.reconcile().retired).toEqual([]);
    expect(f.retire).toHaveBeenCalledTimes(1);
    f.advance(30_000);
    expect(f.closed.reconcile()).toEqual({ retired: ['w4'], reopened: [], retryAt: null });
    // A retirement that keeps failing is abandoned (logged), not retried forever.
    f.hire('w5');
    f.write([{ key: 'w5', op: 'close' }]);
    f.retire.mockImplementation(() => {
      throw Error('conversation_unavailable');
    });
    for (let attempt = 0; attempt < SEAT_WORKER_EFFECT_MAX_ATTEMPTS; attempt += 1) {
      f.closed.reconcile();
      f.advance(10 * 60_000);
    }
    expect(f.retire).toHaveBeenCalledTimes(1 + 1 + SEAT_WORKER_EFFECT_MAX_ATTEMPTS);
    expect(f.closed.reconcile().retryAt).toBeNull();
    expect(f.retire).toHaveBeenCalledTimes(2 + SEAT_WORKER_EFFECT_MAX_ATTEMPTS);
    f.seats.close();
  });

  it('drops a closed chat that no longer exists instead of retrying it', () => {
    const f = seatFixture();
    f.hire('w6');
    f.write([{ key: 'w6', op: 'close' }]);
    f.retire.mockReturnValueOnce('gone');
    expect(f.closed.reconcile()).toEqual({ retired: [], reopened: [], retryAt: null });
    expect(f.closed.reconcile().retired).toEqual([]);
    expect(f.retire).toHaveBeenCalledTimes(1);
    f.seats.close();
  });

  it('reopens a seat-retired worker the term re-adds, not an unvouched chat', () => {
    const f = seatFixture();
    f.hire('w7');
    f.write([{ key: 'w7', op: 'close' }]);
    expect(f.closed.reconcile().retired).toEqual(['w7']);
    f.reopen.mockReturnValue('reopened');
    // Re-hired: it is reachable again.
    f.write([f.row('w7')]);
    expect(f.closed.reconcile().reopened).toEqual(['w7']);
    expect(f.reopen.mock.calls).toEqual([['w7']]);
    // A chat that never worked for the seat is not reopened by being added.
    f.write([f.row('stranger')]);
    expect(f.closed.reconcile().reopened).toEqual([]);
    expect(f.reopen).toHaveBeenCalledTimes(1);
    f.seats.close();
  });

  it('never replays closes from before effects were recorded, and backfills consent', () => {
    const f = seatFixture();
    f.hire('w8');
    f.seats.close();
    // A database from before this change: no effects or vouches recorded.
    const db = new Database(f.path);
    db.exec(
      "DELETE FROM seat_worker_effects; DELETE FROM seat_worker_vouches; DELETE FROM seat_meta WHERE key='worker_vouches_backfilled'",
    );
    db.close();
    f.restart();
    expect(f.closed.reconcile().retired).toEqual([]);
    // Consent was rebuilt from the history: a later close retires it.
    expect(f.seats.workerVouched('mitzo', 'w8')).toBe(true);
    f.write([{ key: 'w8', op: 'close' }]);
    expect(f.closed.reconcile().retired).toEqual(['w8']);
    f.seats.close();
  });
});
