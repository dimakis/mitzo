import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionRetirement } from '@mitzo/protocol';
import { createChatRetirement } from '../chat-retirement.js';
import { createSeatClosedWorkerRetirement } from '../seat-closed-workers.js';
import { SeatStore } from '../seat-store.js';

function retirementFixture() {
  const sessions = new Map<string, { retired: SessionRetirement | null }>([
    ['worker', { retired: null }],
  ]);
  const prompts = {
    retireSession: vi.fn((_id: string) => ['timer-1']),
    reopenSession: vi.fn((_id: string) => ({ resumed: ['timer-1'], held: ['timer-2'] })),
  };
  const stopWatches = vi.fn();
  const changed = vi.fn();
  let queue: typeof prompts | null = prompts;
  const retirement = createChatRetirement({
    events: {
      getSession: (id) => sessions.get(id) ?? null,
      setSessionRetirement: (id, retired) => {
        const meta = sessions.get(id);
        if (!meta) return false;
        meta.retired = retired;
        return true;
      },
    },
    prompts: () => queue,
    stopWatches,
    stoppedWatches: () => 2,
    changed,
    now: () => 5000,
  });
  const stopQueue = () => {
    queue = null;
  };
  return { sessions, prompts, stopWatches, changed, retirement, stopQueue };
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
    f.stopWatches.mockImplementation(() => order.push('watches'));
    expect(f.retirement.retire('worker', 'seat')).toEqual({
      status: 'retired',
      retired: { at: 5000, by: 'seat' },
      pausedTimers: ['timer-1'],
      failures: [],
    });
    expect(order).toEqual(['timers:seat', 'watches']);
    expect(f.retirement.isRetired('worker')).toBe(true);
    // Repeating finishes nothing new and keeps the first retirement.
    expect(f.retirement.retire('worker', 'operator')).toMatchObject({
      status: 'already_retired',
      retired: { at: 5000, by: 'seat' },
    });
    // Reopen reports a timer held on an uncertain check, and the Watches left
    // stopped that the operator may need to restart.
    expect(f.retirement.reopen('worker')).toEqual({
      status: 'reopened',
      resumedTimers: ['timer-1'],
      heldTimers: ['timer-2'],
      stoppedWatches: 2,
      failures: [],
    });
    // Reopen never restarts Watches: another chat may own those PRs now.
    expect(f.stopWatches).toHaveBeenCalledTimes(2);
    expect(f.retirement.reopen('worker')).toEqual({ status: 'not_retired' });
    expect(f.retirement.retire('missing', 'operator')).toEqual({ status: 'unavailable' });
  });

  it('keeps the fence and reports a failed later step instead of hiding it', () => {
    const f = retirementFixture();
    f.stopWatches.mockImplementation(() => {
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
});

describe('seat closing a worker row', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  const seatFixture = () => {
    const dir = mkdtempSync(join(tmpdir(), 'seat-close-'));
    dirs.push(dir);
    const seats = new SeatStore(join(dir, 'seats.db'));
    seats.createSeat({ id: 'mitzo', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
    seats.startTerm({
      seatId: 'mitzo',
      chatId: 'term',
      reason: 'first',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    });
    const write = (entries: Parameters<SeatStore['append']>[0]['entries']) =>
      seats.append({
        seatId: 'mitzo',
        ledger: 'workers',
        chatId: 'term',
        expectedRevision: seats.ledgerRevisions('mitzo').workers,
        requestId: crypto.randomUUID(),
        source: 'roster',
        entries,
      });
    const row = (chatId: string) => ({
      key: chatId,
      data: { chatId, role: 'w', state: 'busy' },
    });
    const retire = vi.fn((_chatId: string): 'retired' | 'gone' => 'retired');
    const closed = createSeatClosedWorkerRetirement({ seats, retire });
    return { seats, write, row, retire, closed };
  };

  it('retires a chat whose row the term closed, once, never on history', () => {
    const f = seatFixture();
    f.write([f.row('w1'), f.row('w2'), f.row('w3')]);
    f.write([{ key: 'w3', op: 'close' }]);
    // The first pass after start only sets the cursor.
    expect(f.closed.reconcile()).toEqual([]);
    f.write([
      { key: 'w1', op: 'close' },
      { key: 'w2', op: 'close' },
    ]);
    // w2 was re-added before the pass: still a worker, left alone.
    f.write([f.row('w2')]);
    expect(f.closed.reconcile()).toEqual(['w1']);
    expect(f.retire.mock.calls).toEqual([['w1']]);
    expect(f.closed.reconcile()).toEqual([]);
    f.seats.close();
  });

  it('retries a failed retirement and reads a seat created after start from its start', () => {
    const f = seatFixture();
    expect(f.closed.reconcile()).toEqual([]);
    f.write([f.row('w4')]);
    f.write([{ key: 'w4', op: 'close' }]);
    f.retire.mockImplementationOnce(() => {
      throw Error('conversation_unavailable');
    });
    expect(f.closed.reconcile()).toEqual([]);
    // Retried on the next pass, though no new write arrived.
    expect(f.closed.reconcile()).toEqual(['w4']);
    // A seat created after the first pass: its closes are not skipped.
    f.seats.createSeat({ id: 'later', title: 'Later', telosItemId: '9023449ff7a06d02' });
    f.seats.startTerm({
      seatId: 'later',
      chatId: 'term2',
      reason: 'first',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    });
    const write = (entries: Parameters<SeatStore['append']>[0]['entries']) =>
      f.seats.append({
        seatId: 'later',
        ledger: 'workers',
        chatId: 'term2',
        expectedRevision: f.seats.ledgerRevisions('later').workers,
        requestId: crypto.randomUUID(),
        source: 'roster',
        entries,
      });
    write([f.row('w5')]);
    write([{ key: 'w5', op: 'close' }]);
    expect(f.closed.reconcile()).toEqual(['w5']);
    f.seats.close();
  });

  it('drops a closed chat that no longer exists instead of retrying it every sync', () => {
    const f = seatFixture();
    expect(f.closed.reconcile()).toEqual([]);
    f.write([f.row('w6')]);
    f.write([{ key: 'w6', op: 'close' }]);
    f.retire.mockReturnValueOnce('gone');
    expect(f.closed.reconcile()).toEqual([]);
    expect(f.closed.reconcile()).toEqual([]);
    expect(f.retire).toHaveBeenCalledTimes(1);
    f.seats.close();
  });

  it('never replays the history of a seat whose first read failed', () => {
    const f = seatFixture();
    f.write([f.row('w7')]);
    f.write([{ key: 'w7', op: 'close' }]);
    // The seat's first read fails (storage busy), so no cursor is set.
    vi.spyOn(f.seats, 'ledgerRevisions').mockImplementationOnce(() => {
      throw Error('SQLITE_BUSY');
    });
    expect(f.closed.reconcile()).toEqual([]);
    // Readable again: it starts from its current revision, not from 0.
    expect(f.closed.reconcile()).toEqual([]);
    expect(f.retire).not.toHaveBeenCalled();
    f.seats.close();
  });
});
