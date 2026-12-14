import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SeatClass } from '@mitzo/protocol';
import { SeatError, SeatStore, seatIdFromTitle } from '../seat-store.js';
import { seatRouter } from '../seat-routes.js';
import { needsYouView } from '../seat-needs-you.js';
import { bindingNoticeResolution, sweepBoundBindingRequests } from '../seat-binding-sweep.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';

/** Slice 6: seats are user-managed; nothing assumes the three defaults. */
const telosItems = fakeSeatTelosItems({
  '9023449ff7a06d01': { profile: 'work' },
  b1c2d3e4f5a60718: { profile: 'personal' },
});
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
const write = (seatId: string, chatId: string, label?: 'work' | 'personal', revision = 0) =>
  store.append({
    seatId,
    ledger: 'incidents',
    chatId,
    expectedRevision: revision,
    requestId: uuid(),
    source: 'test',
    entries: [{ key: `i-${label ?? 'default'}`, label, data: { incident: 'x', status: 'open' } }],
  });

function app(seats: SeatStore, changed: string[] = [], settled: string[] = []) {
  const server = express();
  server.use(express.json());
  server.use(
    '/api/seats',
    seatRouter({
      seats,
      sink: () => ({ id: 'b'.repeat(32), revision: 1, sha256: 'c'.repeat(64) }),
      needsYou: (seat, scope) => ({
        ledger: 'needs_you',
        seat,
        scope,
        generatedAt: 1,
        count: 0,
        items: [],
      }),
      operatorAuth: (_req, _res, next) => next(),
      items: telosItems,
      changed: (seat) => changed.push(seat),
      bindingDecided: (entry) => settled.push(`${entry.id}:${entry.status}`),
    }),
  );
  return server;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-managed-'));
  store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('creating seats', () => {
  it('derives a unique id from the title and appends the seat last with class defaults', () => {
    store.seedDefaultSeats();
    expect(seatIdFromTitle('  Health & Training CoS! ')).toBe('health-training-cos');
    expect(seatIdFromTitle('🙂')).toBe('seat');
    // Route words can't become ids: /api/seats/chat/... would shadow the seat.
    expect(['Chat', 'Order', 'Bindings'].map(seatIdFromTitle)).toEqual([
      'chat-seat',
      'order-seat',
      'bindings-seat',
    ]);
    expect(
      refusal(() => store.createSeat({ id: 'chat', title: 'Chat', seatClass: 'work' })),
    ).toMatchObject({ code: 'seat_invalid' });
    const first = store.createSeat({ title: 'Health CoS', seatClass: 'personal' });
    const second = store.createSeat({ title: 'Health CoS', seatClass: 'personal' });
    expect([first.id, second.id]).toEqual(['health-cos', 'health-cos-2']);
    expect(first).toMatchObject({
      order: 3,
      seatClass: 'personal',
      readableLabels: ['personal'],
      rotation: { mode: 'auto', contextPercent: 65 },
      symposiumProfileId: null,
      archivedAt: null,
      revision: 0,
      currentTerm: null,
    });
    expect(store.seats().map((seat) => seat.id)).toEqual([
      'mitzo',
      'work-cos',
      'personal-cos',
      'health-cos',
      'health-cos-2',
    ]);
  });

  it('keeps the label policy inside the class ceiling', () => {
    expect(
      refusal(() =>
        store.createSeat({ title: 'P', seatClass: 'personal', readableLabels: ['work'] }),
      ),
    ).toMatchObject({ code: 'seat_invalid' });
    expect(
      refusal(() =>
        store.createSeat({
          title: 'P',
          seatClass: 'personal',
          readableLabels: ['personal', 'work'],
        }),
      ),
    ).toMatchObject({ code: 'seat_invalid' });
    expect(
      refusal(() =>
        store.createSeat({ title: 'W', seatClass: 'work', readableLabels: ['personal'] }),
      ),
    ).toMatchObject({ code: 'seat_invalid' });
    expect(
      refusal(() =>
        store.createSeat({
          title: 'W',
          seatClass: 'work',
          readableLabels: ['work', 'confidential'],
        }),
      ),
    ).toMatchObject({ code: 'seat_invalid' });
    expect(
      store.createSeat({ title: 'Work only', seatClass: 'work', readableLabels: ['work'] })
        .readableLabels,
    ).toEqual(['work']);
  });

  it('narrows writes with the label policy', () => {
    store.createSeat({ id: 'w', title: 'W', seatClass: 'work', readableLabels: ['work'] });
    term('w', 'w-term');
    expect(refusal(() => write('w', 'w-term', 'personal'))).toMatchObject({
      code: 'ledger_label_forbidden',
      label: 'personal',
    });
    expect(write('w', 'w-term', 'work').status).toBe('appended');
  });
});

describe('editing seats', () => {
  it('renames and edits with a revision check', () => {
    store.seedDefaultSeats();
    const seat = store.updateSeat('work-cos', {
      expectedRevision: 0,
      title: 'Red Hat CoS',
      scope: 'Red Hat work',
      rotation: { mode: 'manual', contextPercent: 60 },
      symposiumProfileId: 'chief-of-staff',
      readableLabels: ['work'],
    });
    expect(seat).toMatchObject({
      id: 'work-cos',
      title: 'Red Hat CoS',
      scope: 'Red Hat work',
      rotation: { mode: 'manual', contextPercent: 60 },
      symposiumProfileId: 'chief-of-staff',
      readableLabels: ['work'],
      revision: 1,
    });
    expect(
      refusal(() => store.updateSeat('work-cos', { expectedRevision: 0, title: 'Stale' })),
    ).toMatchObject({ code: 'seat_revision_conflict', revision: 1 });
    expect(store.updateSeat('work-cos', { symposiumProfileId: null }).symposiumProfileId).toBe(
      null,
    );
  });

  it('changes the class only while the seat has no history', () => {
    const fresh = store.createSeat({ title: 'Fresh', seatClass: 'work' });
    expect(store.updateSeat(fresh.id, { seatClass: 'personal' })).toMatchObject({
      seatClass: 'personal',
      readableLabels: ['personal'],
    });
    const used = store.createSeat({ title: 'Used', seatClass: 'work' });
    term(used.id, 'used-term');
    write(used.id, 'used-term');
    expect(refusal(() => store.updateSeat(used.id, { seatClass: 'personal' }))).toMatchObject({
      code: 'seat_class_locked',
      seatClass: 'work',
    });
    // A binding request alone is history too: the chat asked to join a work seat.
    const asked = store.createSeat({ title: 'Asked', seatClass: 'work' });
    store.requestBinding({
      id: uuid(),
      seatId: asked.id,
      chatId: 'asker',
      role: 'term',
      reason: 'r',
    });
    expect(refusal(() => store.updateSeat(asked.id, { seatClass: 'personal' }))).toMatchObject({
      code: 'seat_class_locked',
    });
  });
});

describe('archiving and deleting', () => {
  beforeEach(() => {
    store.seedDefaultSeats();
  });

  it('archives: the term ends, requests are declined, history is read-only', () => {
    term('work-cos', 'work-term');
    write('work-cos', 'work-term');
    store.registerWorker({ seatId: 'work-cos', chatId: 'w1', role: 'x', requestId: uuid() });
    const pending = store.requestBinding({
      id: uuid(),
      seatId: 'work-cos',
      chatId: 'hopeful',
      role: 'worker',
      reason: 'r',
    });
    const { seat, declined } = store.archiveSeat('work-cos');
    expect(seat.archivedAt).not.toBeNull();
    expect(seat.currentTerm).toBeNull();
    expect(declined.map((entry) => [entry.id, entry.status])).toEqual([
      [pending.request.id, 'declined'],
    ]);
    expect(store.terms('work-cos')[0]).toMatchObject({
      endedAt: expect.any(Number),
      ledgerRevisions: { incidents: 1, workers: 1, merge_queue: 0, decisions: 0 },
    });
    expect(store.seats().map((entry) => entry.id)).toEqual(['mitzo', 'personal-cos']);
    expect(store.seats({ includeArchived: true }).map((entry) => entry.id)).toEqual([
      'mitzo',
      'personal-cos',
      'work-cos',
    ]);
    // Read-only history: former term and worker still read; nobody writes or joins.
    expect(store.assertCanRead('work-cos', 'work-term')).toBe('former_term');
    expect(store.assertCanRead('work-cos', 'w1')).toBe('worker');
    expect(store.ledger('work-cos', 'incidents').entries).toHaveLength(1);
    expect(refusal(() => write('work-cos', 'work-term', undefined, 1))).toMatchObject({
      code: 'seat_archived',
    });
    expect(refusal(() => term('work-cos', 'next', 1))).toMatchObject({ code: 'seat_archived' });
    expect(
      refusal(() =>
        store.registerWorker({ seatId: 'work-cos', chatId: 'w2', role: 'x', requestId: uuid() }),
      ),
    ).toMatchObject({ code: 'seat_archived' });
    expect(store.archiveSeat('work-cos').declined).toEqual([]);
    // The chat that held the archived seat can hold another one now.
    expect(term('mitzo', 'work-term').term).toBe(1);

    const restored = store.unarchiveSeat('work-cos');
    expect(restored).toMatchObject({ archivedAt: null, currentTerm: null });
    expect(store.seats().map((entry) => entry.id)).toEqual(['mitzo', 'personal-cos', 'work-cos']);
    expect(store.ledger('work-cos', 'incidents').entries).toHaveLength(1);
  });

  it('continues term numbering after archive and restore, and its first new term replaced nothing', () => {
    term('work-cos', 'first');
    term('work-cos', 'second', 1);
    store.archiveSeat('work-cos');
    store.unarchiveSeat('work-cos');
    const requestId = uuid();
    const next = store.startTerm({
      seatId: 'work-cos',
      chatId: 'third',
      reason: 'after restore',
      expectedTerm: 0,
      requestId,
    });
    expect(next).toMatchObject({ term: 3, chatId: 'third' });
    expect(store.seat('work-cos').currentTerm?.term).toBe(3);
    // An exact retry replays; the archived Term 2 was not replaced by this term.
    expect(store.termRequest('work-cos', requestId, 'third')).toMatchObject({
      term: { term: 3 },
      previous: null,
    });
    expect(term('work-cos', 'fourth', 3).term).toBe(4);
    expect(store.terms('work-cos').map((entry) => entry.term)).toEqual([1, 2, 3, 4]);
  });

  it('clears the snapshot item on request and keeps it otherwise', () => {
    store.updateSeat('mitzo', { telosItemId: '9023449ff7a06d01' });
    store.updateSeat('mitzo', { title: 'Mitzo' });
    expect(store.seat('mitzo').telosItemId).toBe('9023449ff7a06d01');
    store.updateSeat('mitzo', { telosItemId: null });
    expect(store.seat('mitzo').telosItemId).toBeNull();
  });

  it('refuses to delete a seat with terms or any other history, and deletes an unused one', () => {
    term('mitzo', 'mitzo-term');
    expect(refusal(() => store.deleteSeat('mitzo'))).toMatchObject({
      code: 'seat_in_use',
      message: expect.stringMatching(/1 term\. Archive it instead/),
      history: { terms: 1 },
    });
    store.addPredecessors('work-cos', [{ chatId: 'old', name: 'Marge' }]);
    expect(refusal(() => store.deleteSeat('work-cos'))).toMatchObject({
      code: 'seat_in_use',
      message: expect.stringMatching(/Archive it instead/),
      history: { terms: 0, predecessors: 1 },
    });
    store.deleteSeat('personal-cos');
    expect(refusal(() => store.seat('personal-cos'))).toMatchObject({ code: 'seat_not_found' });
    expect(store.seats().map((seat) => seat.id)).toEqual(['mitzo', 'work-cos']);
  });

  it('never recreates a deleted or edited default', () => {
    store.deleteSeat('personal-cos');
    store.updateSeat('mitzo', { title: 'Mitzo PO', scope: 'Edited' });
    store.seedDefaultSeats();
    store.close();
    store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
    store.seedDefaultSeats();
    expect(store.seats().map((seat) => [seat.id, seat.title])).toEqual([
      ['mitzo', 'Mitzo PO'],
      ['work-cos', 'Work CoS'],
    ]);
    expect(store.seat('mitzo').scope).toBe('Edited');
  });

  it('allows zero seats', () => {
    for (const seat of store.seats()) store.deleteSeat(seat.id);
    store.close();
    store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
    expect(store.seedDefaultSeats()).toEqual([]);
  });
});

describe('ordering', () => {
  it('reorders the active seats and refuses a stale or partial list', () => {
    store.seedDefaultSeats();
    const extra = store.createSeat({ title: 'Extra', seatClass: 'work' });
    store.archiveSeat('work-cos');
    expect(store.reorderSeats(['personal-cos', extra.id, 'mitzo']).map((seat) => seat.id)).toEqual([
      'personal-cos',
      'extra',
      'mitzo',
    ]);
    expect(store.seats({ includeArchived: true }).map((seat) => seat.id)).toEqual([
      'personal-cos',
      'extra',
      'mitzo',
      'work-cos',
    ]);
    for (const order of [
      ['mitzo', 'extra'],
      ['mitzo', 'extra', 'personal-cos', 'work-cos'],
      ['mitzo', 'mitzo', 'extra'],
    ])
      expect(refusal(() => store.reorderSeats(order))).toMatchObject({
        code: 'seat_order_conflict',
        seats: ['personal-cos', 'extra', 'mitzo'],
      });
  });
});

describe('migration from slice 3', () => {
  it('keeps existing seats, terms and ledgers, and makes the defaults ordinary seats', () => {
    const path = join(dir, 'slice3.db');
    store.close();
    // A slice 3 store: the defaults exist (permanent=1) with a term and ledger writes.
    store = new SeatStore(path, () => ++clock);
    const raw = new Database(path);
    raw.exec(`
      INSERT INTO seats (id, title, telos_item_id, created_at, scope, seat_class, permanent, sort)
      VALUES ('mitzo', 'Mitzo', '9023449ff7a06d01', 1, 'merge queue', 'work', 1, 0),
             ('work-cos', 'Work CoS', '', 1, 'work', 'work', 1, 1),
             ('personal-cos', 'Personal CoS', '', 1, 'personal', 'personal', 1, 2),
             ('chief-of-staff', 'Chief of Staff', '', 1, '', 'work', 0, 1000);
    `);
    raw.close();
    term('mitzo', 'frank');
    write('mitzo', 'frank');
    term('chief-of-staff', 'marge');
    store.close();

    store = new SeatStore(path, () => ++clock);
    const seats = store.seedDefaultSeats();
    expect(seats.map((seat) => [seat.id, seat.order])).toEqual([
      ['mitzo', 0],
      ['work-cos', 1],
      ['personal-cos', 2],
      ['chief-of-staff', 1003],
    ]);
    expect(store.seat('mitzo')).toMatchObject({
      telosItemId: '9023449ff7a06d01',
      currentTerm: { term: 1, chatId: 'frank' },
      readableLabels: ['work', 'personal'],
      rotation: { mode: 'auto', contextPercent: 65 },
    });
    expect(store.ledger('mitzo', 'incidents').entries).toHaveLength(1);
    // Defaults are ordinary: rename, archive or delete like any other seat.
    store.updateSeat('mitzo', { title: 'Mitzo project' });
    expect(refusal(() => store.deleteSeat('mitzo'))).toMatchObject({ code: 'seat_in_use' });
    store.archiveSeat('chief-of-staff');
    store.deleteSeat('personal-cos');
    store.close();
    store = new SeatStore(path, () => ++clock);
    expect(store.seedDefaultSeats().map((seat) => [seat.id, seat.title])).toEqual([
      ['mitzo', 'Mitzo project'],
      ['work-cos', 'Work CoS'],
    ]);
  });
});

describe('any number of seats', () => {
  const classes: SeatClass[] = ['work', 'personal'];
  for (const count of [0, 1, 3, 8])
    it(`serves ${count} seat${count === 1 ? '' : 's'} with terms, ledgers, membership and privacy`, async () => {
      const ids = Array.from({ length: count }, (_, index) =>
        store.createSeat({ title: `Seat ${index + 1}`, seatClass: classes[index % 2] }),
      ).map((seat) => seat.id);
      ids.forEach((id, index) => {
        term(id, `chat-${index}`);
        write(id, `chat-${index}`);
      });
      const server = app(store);
      const list = await request(server).get('/api/seats').expect(200);
      expect(list.body.seats.map((entry: { seat: { id: string } }) => entry.seat.id)).toEqual(ids);
      ids.forEach((id, index) => {
        // Each term chat resolves to its own seat without naming it.
        expect(store.resolveMembership(`chat-${index}`)).toEqual({ seat: id, role: 'term' });
        expect(store.ledger(id, 'incidents').entries).toHaveLength(1);
        const seat = store.seat(id);
        if (seat.seatClass === 'personal') {
          // Personal seats never hold work data and never take a work chat.
          expect(refusal(() => write(id, `chat-${index}`, 'work', 1))).toMatchObject({
            code: 'ledger_label_forbidden',
          });
          if (index > 0)
            expect(refusal(() => term(id, `chat-${index - 1}`, 1))).toMatchObject({
              code: 'seat_label_conflict',
            });
          const view = needsYouView({
            seatId: id,
            seats: store,
            inbox: {
              reconcile: () => {},
              store: { inboxFeed: () => ({ items: [], total: 0 }) },
            },
            sessionTitle: () => undefined,
            scope: 'all',
          });
          expect(view.scope).toBe('seat');
        }
      });
      // A chat in several seats must name one; with one seat it needn't.
      if (count >= 3) {
        store.registerWorker({ seatId: ids[2], chatId: 'chat-0', role: 'x', requestId: uuid() });
        expect(refusal(() => store.resolveMembership('chat-0'))).toMatchObject({
          code: 'seat_ambiguous',
          seats: [ids[0], ids[2]],
        });
        expect(store.resolveMembership('chat-0', ids[2]).role).toBe('worker');
      }
      // Reordering is a full permutation of whatever exists.
      const reversed = [...ids].reverse();
      await request(server).post('/api/seats/order').send({ order: reversed }).expect(200);
      expect(store.seats().map((seat) => seat.id)).toEqual(reversed);
    });
});

describe('seat routes', () => {
  it('creates, edits, archives, restores, deletes and reorders through the API', async () => {
    store.seedDefaultSeats();
    const changed: string[] = [];
    const settled: string[] = [];
    const server = app(store, changed, settled);
    const created = await request(server)
      .post('/api/seats')
      .send({
        title: 'Health CoS',
        scope: 'Training and diet',
        seatClass: 'personal',
        rotation: { mode: 'manual', contextPercent: 70 },
        symposiumProfileId: 'health-coach',
      })
      .expect(201);
    expect(created.body).toMatchObject({ id: 'health-cos', readableLabels: ['personal'] });
    await request(server)
      .post('/api/seats')
      .send({ title: 'X', seatClass: 'personal', telosItemId: 'missing00' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('telos_item_not_found'));
    await request(server)
      .post('/api/seats')
      .send({ title: '', seatClass: 'work' })
      .expect(400)
      .expect((res) => expect(res.body).toMatchObject({ code: 'seat_invalid' }));
    await request(server)
      .post('/api/seats')
      .send({ title: 'Leaky', seatClass: 'personal', readableLabels: ['personal', 'work'] })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('seat_invalid'));

    // A personal seat's history never goes to a work item.
    await request(server)
      .patch('/api/seats/health-cos')
      .send({ expectedRevision: 0, title: 'Health', telosItemId: '9023449ff7a06d01' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('telos_item_label_mismatch'));
    const edited = await request(server)
      .patch('/api/seats/health-cos')
      .send({ expectedRevision: 0, title: 'Health', telosItemId: 'b1c2d3e4f5a60718' })
      .expect(200);
    expect(edited.body).toMatchObject({ title: 'Health', revision: 1 });
    await request(server)
      .patch('/api/seats/health-cos')
      .send({ expectedRevision: 0, title: 'Stale' })
      .expect(409)
      .expect((res) => expect(res.body.code).toBe('seat_revision_conflict'));
    // The slice 3 Seat info form still sends only the snapshot item.
    await request(server)
      .patch('/api/seats/mitzo')
      .send({ telosItemId: '9023449ff7a06d01' })
      .expect(200);

    term('mitzo', 'm-term');
    const id = uuid();
    store.requestBinding({ id, seatId: 'mitzo', chatId: 'asker', role: 'worker', reason: 'r' });
    await request(server)
      .delete('/api/seats/mitzo')
      .expect(409)
      .expect((res) => expect(res.body).toMatchObject({ code: 'seat_in_use' }));
    const archived = await request(server).post('/api/seats/mitzo/archive').expect(200);
    expect(archived.body.archivedAt).toEqual(expect.any(Number));
    expect(settled).toEqual([`${id}:declined`]);
    const active = await request(server).get('/api/seats').expect(200);
    expect(active.body.seats.map((entry: { seat: { id: string } }) => entry.seat.id)).toEqual([
      'work-cos',
      'personal-cos',
      'health-cos',
    ]);
    const all = await request(server).get('/api/seats?include=archived').expect(200);
    expect(all.body.seats.map((entry: { seat: { id: string } }) => entry.seat.id)).toEqual([
      'work-cos',
      'personal-cos',
      'health-cos',
      'mitzo',
    ]);
    const detail = await request(server).get('/api/seats/mitzo').expect(200);
    expect(detail.body.history).toMatchObject({ terms: 1, bindingRequests: 1 });
    await request(server).post('/api/seats/mitzo/unarchive').expect(200);
    await request(server).delete('/api/seats/health-cos').expect(200);
    await request(server).get('/api/seats/health-cos').expect(404);
    await request(server)
      .post('/api/seats/order')
      .send({ order: ['mitzo', 'work-cos'] })
      .expect(409)
      .expect((res) => expect(res.body.code).toBe('seat_order_conflict'));
    await request(server)
      .post('/api/seats/order')
      .send({ order: ['mitzo', 'personal-cos', 'work-cos'] })
      .expect(200);
    expect(store.seats().map((seat) => seat.id)).toEqual(['mitzo', 'personal-cos', 'work-cos']);
    expect(changed).toEqual(expect.arrayContaining(['health-cos', 'mitzo', '*']));
  });
});

/**
 * Seat incident seat-binding-cards-already-member: a chat bound another way
 * (a seat proposal, the operator's registration) must not leave an approval
 * card that can never resolve.
 */
describe('binding requests from chats that already hold the binding', () => {
  beforeEach(() => {
    store.seedDefaultSeats();
  });
  const ask = (chatId: string, role: 'term' | 'worker', id = uuid()) =>
    store.requestBinding({ id, seatId: 'mitzo', chatId, role, reason: 'r' });

  it('returns an already-bound receipt and raises no approval for a member', () => {
    term('mitzo', 'the-term');
    store.registerWorker({ seatId: 'mitzo', chatId: 'w1', role: 'x', requestId: uuid() });
    const id = uuid();
    const worker = ask('w1', 'worker', id);
    expect(worker).toMatchObject({
      replayed: false,
      request: { id, status: 'already_bound', decidedAt: expect.any(Number) },
    });
    // The exact retry replays the same receipt.
    expect(ask('w1', 'worker', id)).toMatchObject({
      replayed: true,
      request: { status: 'already_bound' },
    });
    // The term already belongs to the seat as well, in either role.
    expect(ask('the-term', 'term').request.status).toBe('already_bound');
    expect(ask('the-term', 'worker').request.status).toBe('already_bound');
    expect(store.bindingRequests({ seatId: 'mitzo', pending: true })).toEqual([]);
  });

  it('keeps the operator approval for a chat that is not yet bound', () => {
    term('mitzo', 'the-term');
    store.registerWorker({ seatId: 'mitzo', chatId: 'w1', role: 'x', requestId: uuid() });
    // A worker asking to become the term is a real change for the operator.
    expect(ask('w1', 'term').request.status).toBe('pending');
    expect(ask('stranger', 'worker').request.status).toBe('pending');
    expect(sweepBoundBindingRequests({ seats: store, settled: () => {} })).toEqual([]);
    expect(store.bindingRequests({ seatId: 'mitzo', pending: true })).toHaveLength(2);
  });

  it('resolves a pending card once the binding takes effect another way, and settles its notice', () => {
    const worker = ask('proposed', 'worker').request;
    const asTerm = ask('next-term', 'term').request;
    const waiting = ask('stranger', 'worker').request;
    // Bound without the card: a seat proposal registers the worker; a handover starts the term.
    store.registerWorker({ seatId: 'mitzo', chatId: 'proposed', role: 'x', requestId: uuid() });
    term('mitzo', 'next-term');
    const settled: string[] = [];
    const swept = sweepBoundBindingRequests({
      seats: store,
      settled: (request) => settled.push(`${request.id}:${bindingNoticeResolution(request)}`),
    });
    expect(swept.map((request) => [request.id, request.status]).sort()).toEqual(
      [
        [worker.id, 'already_bound'],
        [asTerm.id, 'already_bound'],
      ].sort(),
    );
    expect(settled.sort()).toEqual([`${worker.id}:allowed`, `${asTerm.id}:allowed`].sort());
    expect(store.bindingRequests({ seatId: 'mitzo', pending: true }).map((r) => r.id)).toEqual([
      waiting.id,
    ]);
    // A later sweep (or the next startup) finds nothing left to settle.
    expect(sweepBoundBindingRequests({ seats: store, settled: () => {} })).toEqual([]);
  });

  it('cleans up stale cards from before the fix on the first sweep', () => {
    // As stored by earlier releases: the chat joined, its pending card stayed.
    const stale = ask('a75c99b6', 'worker').request;
    store.registerWorker({ seatId: 'mitzo', chatId: 'a75c99b6', role: 'x', requestId: uuid() });
    store.close();
    store = new SeatStore(join(dir, 'seats.db'), () => ++clock);
    expect(store.bindingRequest(stale.id).status).toBe('pending');
    expect(sweepBoundBindingRequests({ seats: store, settled: () => {} })).toEqual([
      expect.objectContaining({ id: stale.id, status: 'already_bound' }),
    ]);
  });

  it('records a term request’s predecessors when it resolves as already bound, on every path', async () => {
    const marge = [{ chatId: '380edb39', name: 'Marge' }];
    const ronald = [{ chatId: '4db5a298', name: 'Ronald' }];
    const homer = [{ chatId: 'c0ffee00', name: 'Homer' }];
    // On receipt: the chat already holds the term.
    term('mitzo', 'holder');
    const now = store.requestBinding({
      id: uuid(),
      seatId: 'mitzo',
      chatId: 'holder',
      role: 'term',
      reason: 'r',
      predecessors: marge,
    });
    expect(now.request.status).toBe('already_bound');
    // By the sweep: the request waited while a handover made the chat the term.
    store.requestBinding({
      id: uuid(),
      seatId: 'mitzo',
      chatId: 'next',
      role: 'term',
      reason: 'r',
      predecessors: ronald,
    });
    term('mitzo', 'next', 1);
    sweepBoundBindingRequests({ seats: store, settled: () => {} });
    // By the operator approving a stale card.
    const stale = store.requestBinding({
      id: uuid(),
      seatId: 'mitzo',
      chatId: 'later',
      role: 'term',
      reason: 'r',
      predecessors: homer,
    }).request;
    term('mitzo', 'later', 2);
    await request(app(store))
      .post(`/api/seats/bindings/${stale.id}/decision`)
      .send({ decision: 'approve' })
      .expect(200);
    expect(store.bindingRequest(stale.id).status).toBe('already_bound');
    expect(store.predecessors('mitzo').map((entry) => entry.name)).toEqual([
      'Marge',
      'Ronald',
      'Homer',
    ]);
  });

  it('retries a failed notice on the next sweep instead of leaving its card open', () => {
    const first = ask('one', 'worker').request;
    store.registerWorker({ seatId: 'mitzo', chatId: 'one', role: 'x', requestId: uuid() });
    expect(
      sweepBoundBindingRequests({
        seats: store,
        settled: () => {
          throw new Error('inbox unavailable');
        },
        log: { warn: () => {} },
      }),
    ).toEqual([]);
    // The card is still open, so the request stays pending for the next sweep.
    expect(store.bindingRequest(first.id).status).toBe('pending');
    const settled: string[] = [];
    expect(
      sweepBoundBindingRequests({ seats: store, settled: (request) => settled.push(request.id) }),
    ).toEqual([expect.objectContaining({ id: first.id, status: 'already_bound' })]);
    expect(settled).toEqual([first.id]);
  });

  it('keeps settling the other cards when one notice fails, and reports the failure', () => {
    const first = ask('one', 'worker').request;
    const second = ask('two', 'worker').request;
    for (const chatId of ['one', 'two'])
      store.registerWorker({ seatId: 'mitzo', chatId, role: 'x', requestId: uuid() });
    const failures: unknown[] = [];
    const settled: string[] = [];
    const swept = sweepBoundBindingRequests({
      seats: store,
      settled: (request) => {
        if (request.id === first.id) throw new Error('inbox unavailable');
        settled.push(request.id);
      },
      log: { warn: (_message, fields) => failures.push(fields) },
    });
    expect(swept.map((request) => request.id)).toEqual([second.id]);
    expect(settled).toEqual([second.id]);
    expect(failures).toEqual([
      expect.objectContaining({
        stage: 'seat_binding_sweep',
        code: 'seat_binding_notice_failed',
        requestId: first.id,
        retry: 'next_sweep',
      }),
    ]);
  });

  it('resolves a stale card the operator approves instead of failing it', async () => {
    const changed: string[] = [];
    const settled: string[] = [];
    const server = app(store, changed, settled);
    const stale = ask('late', 'worker').request;
    store.registerWorker({ seatId: 'mitzo', chatId: 'late', role: 'x', requestId: uuid() });
    const decided = await request(server)
      .post(`/api/seats/bindings/${stale.id}/decision`)
      .send({ decision: 'approve' })
      .expect(200);
    expect(decided.body).toMatchObject({ id: stale.id, status: 'already_bound' });
    expect(settled).toEqual([`${stale.id}:already_bound`]);
    expect(bindingNoticeResolution(decided.body)).toBe('allowed');
    expect(bindingNoticeResolution({ status: 'declined' })).toBe('denied');
  });
});
