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
    reopenSession: vi.fn((_id: string) => ['timer-1']),
  };
  const stopWatches = vi.fn();
  const changed = vi.fn();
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
    prompts: () => prompts,
    stopWatches,
    changed,
    now: () => 5000,
  });
  return { sessions, prompts, stopWatches, changed, retirement };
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
    expect(f.retirement.reopen('worker')).toEqual({
      status: 'reopened',
      resumedTimers: ['timer-1'],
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
    const retire = vi.fn();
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
});
