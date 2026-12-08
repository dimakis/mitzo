import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SeatError, SeatStore } from '../seat-store.js';
import { needsYouView } from '../seat-needs-you.js';
import { handoverSeat } from '../seat-snapshot.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';

let dir: string;
let store: SeatStore;
let clock = 1_000;
const uuid = () => crypto.randomUUID();
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SeatError);
    return (error as SeatError).toJSON();
  }
  throw new Error('expected a refusal');
};
const term = (seatId: string, chatId: string, expectedTerm = 0) =>
  store.startTerm({ seatId, chatId, reason: 'bound', expectedTerm, requestId: uuid() });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-permanent-'));
  store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('default seats', () => {
  it('seeds Mitzo, Work CoS and Personal CoS once, in order, with scope and class', () => {
    store.seedDefaultSeats();
    const seats = store.seedDefaultSeats();
    expect(seats.map((seat) => [seat.id, seat.title, seat.seatClass, seat.order])).toEqual([
      ['mitzo', 'Mitzo', 'work', 0],
      ['work-cos', 'Work CoS', 'work', 1],
      ['personal-cos', 'Personal CoS', 'personal', 2],
    ]);
    expect(seats.map((seat) => seat.readableLabels)).toEqual([
      ['work', 'personal'],
      ['work', 'personal'],
      ['personal'],
    ]);
    expect(seats[0].scope).toMatch(/merge queue/);
    expect(seats.every((seat) => seat.telosItemId === null && seat.currentTerm === null)).toBe(
      true,
    );
  });

  it("folds slice 1's empty chief-of-staff seat into Mitzo with its snapshot item", () => {
    store.createSeat({ id: 'chief-of-staff', title: 'Chief of Staff', telosItemId: 'abc12345' });
    const seats = store.seedDefaultSeats();
    expect(seats.map((seat) => seat.id)).toEqual(['mitzo', 'work-cos', 'personal-cos']);
    expect(store.seat('mitzo').telosItemId).toBe('abc12345');
  });

  it('keeps a chief-of-staff seat that already has history', () => {
    store.createSeat({ id: 'chief-of-staff', title: 'Chief of Staff', telosItemId: 'abc12345' });
    term('chief-of-staff', 'old-term');
    const seats = store.seedDefaultSeats();
    expect(seats.map((seat) => seat.id)).toEqual([
      'mitzo',
      'work-cos',
      'personal-cos',
      'chief-of-staff',
    ]);
    expect(store.seat('mitzo').telosItemId).toBeNull();
  });

  it('upgrades a slice 1 database in place', () => {
    store.close();
    const path = join(dir, 'legacy.db');
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE seats (id TEXT PRIMARY KEY, title TEXT NOT NULL, telos_item_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE seat_ledger_rows (seat_id TEXT NOT NULL, ledger TEXT NOT NULL, key TEXT NOT NULL,
        revision INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
        source TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (seat_id, ledger, key));
      INSERT INTO seats VALUES ('custom', 'Custom', 'abc12345', 1);
    `);
    legacy.close();
    store = new SeatStore(path, () => ++clock);
    expect(store.seat('custom')).toMatchObject({
      seatClass: 'work',
      archivedAt: null,
      telosItemId: 'abc12345',
    });
  });
});

describe('label policy', () => {
  beforeEach(() => {
    store.seedDefaultSeats();
    term('mitzo', 'mitzo-term');
    term('personal-cos', 'personal-term');
  });

  it("labels entries with the seat's class by default and accepts personal data on a work seat", () => {
    store.append({
      seatId: 'mitzo',
      ledger: 'incidents',
      chatId: 'mitzo-term',
      expectedRevision: 0,
      requestId: uuid(),
      source: 'check-in',
      entries: [
        { key: 'disk', data: { incident: 'Disk full', status: 'open' } },
        { key: 'kids', label: 'personal', data: { incident: 'School run', status: 'open' } },
      ],
    });
    expect(
      store.ledger('mitzo', 'incidents').entries.map((entry) => [entry.key, entry.label]),
    ).toEqual([
      ['disk', 'work'],
      ['kids', 'personal'],
    ]);
  });

  it('refuses work data on a personal seat and confidential data everywhere', () => {
    const write = (seatId: string, chatId: string, label: 'work' | 'confidential') =>
      refusal(() =>
        store.append({
          seatId,
          ledger: 'incidents',
          chatId,
          expectedRevision: 0,
          requestId: uuid(),
          source: 's',
          entries: [{ key: 'x', label, data: { incident: 'x', status: 'open' } }],
        }),
      );
    expect(write('personal-cos', 'personal-term', 'work')).toMatchObject({
      code: 'ledger_label_forbidden',
      label: 'work',
      seatClass: 'personal',
    });
    expect(write('mitzo', 'mitzo-term', 'confidential')).toMatchObject({
      code: 'ledger_label_forbidden',
      label: 'confidential',
    });
    expect(store.ledgerRevisions('personal-cos').incidents).toBe(0);
  });

  it('keeps chats that have seen work data out of the personal seat', () => {
    store.registerWorker({
      seatId: 'mitzo',
      chatId: 'mitzo-worker',
      role: 'PR worker',
      requestId: uuid(),
    });
    expect(
      refusal(() =>
        store.registerWorker({
          seatId: 'personal-cos',
          chatId: 'mitzo-worker',
          role: 'x',
          requestId: uuid(),
        }),
      ),
    ).toMatchObject({ code: 'seat_label_conflict', conflictingSeat: 'mitzo' });
    expect(refusal(() => term('personal-cos', 'mitzo-term', 1))).toMatchObject({
      code: 'seat_label_conflict',
    });
    // The reverse too: a personal chat can't carry work ledgers back into personal ones.
    expect(
      refusal(() =>
        store.registerWorker({
          seatId: 'work-cos',
          chatId: 'personal-term',
          role: 'calendar',
          requestId: uuid(),
        }),
      ),
    ).toMatchObject({ code: 'seat_label_conflict', conflictingSeat: 'personal-cos' });
  });

  it('remembers removed workers, and holds a term’s own worker writes to the same rule', () => {
    store.registerWorker({ seatId: 'mitzo', chatId: 'w-gone', role: 'x', requestId: uuid() });
    store.removeWorker({ seatId: 'mitzo', chatId: 'w-gone', requestId: uuid() });
    expect(store.memberships('w-gone')).toEqual([]);
    expect(store.joinedSeats('w-gone')).toEqual(['mitzo']);
    expect(
      refusal(() =>
        store.registerWorker({
          seatId: 'personal-cos',
          chatId: 'w-gone',
          role: 'x',
          requestId: uuid(),
        }),
      ),
    ).toMatchObject({ code: 'seat_label_conflict' });
    expect(
      refusal(() =>
        store.append({
          seatId: 'personal-cos',
          ledger: 'workers',
          chatId: 'personal-term',
          expectedRevision: 0,
          requestId: uuid(),
          source: 'term adds a worker',
          entries: [{ key: 'w-gone', data: { chatId: 'w-gone', role: 'x', state: 'idle' } }],
        }),
      ),
    ).toMatchObject({ code: 'seat_label_conflict', chatId: 'w-gone' });
    expect(store.ledgerRevisions('personal-cos').workers).toBe(0);
  });

  it('rebuilds join history from an existing database', () => {
    store.registerWorker({ seatId: 'mitzo', chatId: 'w-old', role: 'x', requestId: uuid() });
    store.removeWorker({ seatId: 'mitzo', chatId: 'w-old', requestId: uuid() });
    const path = join(dir, 'seats.db');
    store.close();
    const raw = new Database(path);
    raw.exec('DELETE FROM seat_chat_history');
    raw.close();
    store = new SeatStore(path, () => ++clock);
    expect(store.joinedSeats('w-old')).toEqual(['mitzo']);
    expect(store.joinedSeats('mitzo-term')).toEqual(['mitzo']);
  });

  it('lets one chat hold only one current term', () => {
    expect(refusal(() => term('work-cos', 'mitzo-term'))).toMatchObject({
      code: 'seat_term_held_elsewhere',
      heldSeat: 'mitzo',
    });
    expect(refusal(() => term('mitzo', 'mitzo-term', 1))).toMatchObject({
      code: 'seat_already_member',
    });
  });

  it("limits the personal seat's Needs you to its own chats", () => {
    const inbox = {
      reconcile: () => {},
      store: {
        inboxFeed: () => ({
          items: [
            {
              id: 'permission:w',
              kind: 'approval' as const,
              title: 'Work approval',
              body: '',
              sessionId: 'work-chat',
              createdAt: 1,
              readAt: null,
              resolvedAt: null,
              resolution: null,
            },
            {
              id: 'permission:p',
              kind: 'approval' as const,
              title: 'Personal approval',
              body: '',
              sessionId: 'personal-term',
              createdAt: 1,
              readAt: null,
              resolvedAt: null,
              resolution: null,
            },
          ],
          total: 2,
        }),
      },
    };
    const view = (seatId: string) =>
      needsYouView({ seatId, seats: store, inbox, sessionTitle: () => undefined, scope: 'all' });
    expect(view('personal-cos')).toMatchObject({ scope: 'seat', count: 1 });
    expect(view('personal-cos').items[0].title).toBe('Personal approval');
    expect(view('mitzo')).toMatchObject({ scope: 'all', count: 2 });
  });
});

describe('binding and workers', () => {
  beforeEach(() => {
    store.seedDefaultSeats();
  });

  it('records an agent request without changing membership, replays it and refuses reuse', () => {
    const id = uuid();
    const input = {
      id,
      seatId: 'mitzo',
      chatId: 'fcc83bb0',
      role: 'term' as const,
      reason: 'PR-train orchestrator',
      predecessors: [{ chatId: '380edb39', name: 'Marge' }],
    };
    const first = store.requestBinding(input);
    expect(first).toMatchObject({
      replayed: false,
      request: { status: 'pending', seat: 'mitzo', chatId: 'fcc83bb0', role: 'term' },
    });
    expect(store.memberships('fcc83bb0')).toEqual([]);
    expect(store.requestBinding(input).replayed).toBe(true);
    expect(refusal(() => store.requestBinding({ ...input, reason: 'other' }))).toMatchObject({
      code: 'binding_request_conflict',
    });
    expect(store.chatMembership('fcc83bb0').requests).toHaveLength(1);
    expect(store.bindingRequests({ seatId: 'mitzo', pending: true })).toHaveLength(1);
    expect(store.decideBinding(id, 'declined')).toMatchObject({ status: 'declined' });
    expect(refusal(() => store.decideBinding(id, 'approved'))).toMatchObject({
      code: 'binding_not_pending',
      status: 'declined',
    });
  });

  it('registers and removes workers as the operator, with replayable request ids', () => {
    term('mitzo', 'mitzo-term');
    const requestId = uuid();
    const input = { seatId: 'mitzo', chatId: 'w1', role: 'Symposium PRs', requestId };
    expect(store.registerWorker(input)).toMatchObject({
      status: 'appended',
      updatedBy: 'operator',
      revision: 1,
    });
    expect(store.registerWorker(input)).toMatchObject({ status: 'replayed', revision: 1 });
    expect(store.ledger('mitzo', 'workers').entries[0]).toMatchObject({
      key: 'w1',
      updatedBy: 'operator',
      data: { chatId: 'w1', role: 'Symposium PRs', state: 'idle', reportsTo: 'mitzo-term' },
    });
    expect(store.chatMembership('w1').memberships).toEqual([{ seat: 'mitzo', role: 'worker' }]);
    expect(refusal(() => store.registerWorker({ ...input, requestId: uuid() }))).toMatchObject({
      code: 'seat_already_member',
    });
    store.removeWorker({ seatId: 'mitzo', chatId: 'w1', requestId: uuid() });
    expect(store.ledger('mitzo', 'workers').entries).toEqual([]);
    // The operator manages workers only.
    expect(
      refusal(() =>
        store.append({
          seatId: 'mitzo',
          ledger: 'decisions',
          chatId: 'operator',
          operator: true,
          expectedRevision: 0,
          requestId: uuid(),
          source: 's',
          entries: [],
        }),
      ),
    ).toMatchObject({ code: 'ledger_writer_unauthorized' });
  });

  it('reports term numbers for current and former terms, and records predecessors once', () => {
    term('mitzo', 'term-1');
    term('mitzo', 'term-2', 1);
    expect(store.chatMembership('term-1').memberships).toEqual([
      { seat: 'mitzo', role: 'former_term', term: 1 },
    ]);
    expect(store.chatMembership('term-2').memberships).toEqual([
      { seat: 'mitzo', role: 'term', term: 2 },
    ]);
    store.addPredecessors('mitzo', [
      { chatId: '380edb39', name: 'Marge' },
      { chatId: '4db5a298', name: 'Ronald', note: 'Lost to a stuck turn' },
    ]);
    store.addPredecessors('mitzo', [{ chatId: '380edb39', name: 'Marge again' }]);
    expect(store.predecessors('mitzo')).toMatchObject([
      { chatId: '380edb39', name: 'Marge', note: expect.stringMatching(/no receipt/) },
      { chatId: '4db5a298', name: 'Ronald', note: 'Lost to a stuck turn' },
    ]);
  });

  it('hands over a permanent seat with no item set, refusing a chat that can’t hold it first', () => {
    term('mitzo', 'term-1');
    const items = fakeSeatTelosItems();
    const sink = () => ({ id: 'a'.repeat(32), revision: 1, sha256: 'b'.repeat(64) });
    const handover = () =>
      handoverSeat({
        seats: store,
        seatId: 'mitzo',
        sink,
        items,
        newChatId: 'term-2',
        expectedTerm: 1,
        reason: 'rotate',
        requestId: uuid(),
      });
    // A chat that can't hold the seat is refused before any snapshot or item.
    let saved = 0;
    const counting = () => {
      saved += 1;
      return sink();
    };
    term('personal-cos', 'personal-holder');
    expect(
      refusal(() =>
        handoverSeat({
          seats: store,
          seatId: 'mitzo',
          sink: counting,
          items,
          newChatId: 'personal-holder',
          expectedTerm: 1,
          reason: 'rotate',
          requestId: uuid(),
        }),
      ),
    ).toMatchObject({ code: 'seat_label_conflict' });
    expect(saved).toBe(0);
    expect(items.calls).toHaveLength(0);
    expect(store.seat('mitzo').currentTerm?.chatId).toBe('term-1');
    expect(store.seat('mitzo').telosItemId).toBeNull();
    const provisioned = handover();
    const itemId = store.seat('mitzo').telosItemId;
    expect(itemId).toBeTruthy();
    expect(provisioned).toMatchObject({ term: { term: 2 }, snapshot: { itemId } });
  });
});
