import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SeatStore } from '../seat-store.js';
import { messageReactionContext } from '../message-reactions-context.js';

let dir: string;
let seats: SeatStore;
let clock = 1_000;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reaction-context-'));
  seats = new SeatStore(join(dir, 'seats.db'), () => ++clock);
  seats.createSeat({ id: 'mitzo', title: 'Mitzo', telosItemId: null, seatClass: 'work' });
  seats.createSeat({ id: 'home', title: 'Home', telosItemId: null, seatClass: 'personal' });
  seats.createSeat({ id: 'ops', title: 'Ops', telosItemId: null, seatClass: 'work' });
});
afterEach(() => {
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});
const worker = (seatId: string, chatId: string) =>
  seats.registerWorker({ seatId, chatId, role: 'test', requestId: randomUUID() });

it('labels an unseated chat work and a work-seat chat work with its seat', () => {
  expect(messageReactionContext(seats, 'loose')).toEqual({ label: 'work', seatId: null });
  worker('mitzo', 'w1');
  expect(messageReactionContext(seats, 'w1')).toEqual({ label: 'work', seatId: 'mitzo' });
});

it('keeps a chat personal after it leaves a personal seat', () => {
  worker('home', 'p1');
  expect(messageReactionContext(seats, 'p1')).toEqual({ label: 'personal', seatId: 'home' });
  seats.removeWorker({ seatId: 'home', chatId: 'p1', requestId: randomUUID() });
  expect(messageReactionContext(seats, 'p1')).toEqual({ label: 'personal', seatId: 'home' });
});

it('names the current seat, not a former term on another seat', () => {
  seats.startTerm({
    seatId: 'mitzo',
    chatId: 'c1',
    reason: 'first',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
  seats.startTerm({
    seatId: 'mitzo',
    chatId: 'c2',
    reason: 'rotation',
    expectedTerm: 1,
    requestId: randomUUID(),
  });
  worker('ops', 'c1');
  expect(seats.memberships('c1')[0]).toEqual({ seat: 'mitzo', role: 'former_term' });
  expect(messageReactionContext(seats, 'c1').seatId).toBe('ops');
});

it('refuses to guess when a joined seat cannot be read', () => {
  const broken = {
    joinedSeats: () => ['gone'],
    memberships: () => [],
    seat: () => {
      throw new Error('seat_not_found');
    },
  };
  expect(() => messageReactionContext(broken, 'c1')).toThrow('seat_not_found');
});
