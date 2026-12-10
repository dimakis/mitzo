import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SeatError, SeatStore } from '../seat-store.js';
import { seatRouter } from '../seat-routes.js';
import type { SeatSnapshotSink } from '../seat-snapshot.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';

let dir: string;
let seats: SeatStore;
let telosItems: ReturnType<typeof fakeSeatTelosItems>;
let sinkFails: boolean;
let authorized: boolean;
let app: express.Express;
const sink: SeatSnapshotSink = () => {
  if (sinkFails) throw new Error('Telos item not found');
  return { id: 'b'.repeat(32), revision: 1, sha256: 'c'.repeat(64) };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-routes-'));
  seats = new SeatStore(join(dir, 'seats.db'));
  telosItems = fakeSeatTelosItems({
    '9023449ff7a06d01': { profile: 'work', summary: 'CoS seat feature' },
    a1b2c3d4e5f60718: { profile: 'personal', summary: 'Household admin' },
  });
  sinkFails = false;
  authorized = true;
  app = express();
  app.use(express.json());
  app.use(
    '/api/seats',
    seatRouter({
      seats,
      sink,
      needsYou: (seat, scope) => ({
        ledger: 'needs_you',
        seat,
        scope,
        generatedAt: 1,
        count: 2,
        items: [],
      }),
      operatorAuth: (_req, res, next) => (authorized ? next() : void res.status(403).json({})),
      items: telosItems,
    }),
  );
});
afterEach(() => {
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

it('creates a seat, starts terms with a snapshot at handover, and serves summaries and ledgers', async () => {
  await request(app)
    .post('/api/seats')
    .send({
      id: 'cos',
      title: 'Chief of Staff',
      seatClass: 'work',
      telosItemId: '9023449ff7a06d01',
    })
    .expect(201);
  const first = await request(app)
    .post('/api/seats/cos/terms')
    .send({
      chatId: 'term-1',
      reason: 'first term',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    })
    .expect(201);
  expect(first.body).toMatchObject({ term: { term: 1, chatId: 'term-1' }, snapshot: null });
  seats.append({
    seatId: 'cos',
    ledger: 'incidents',
    chatId: 'term-1',
    expectedRevision: 0,
    requestId: crypto.randomUUID(),
    source: 's',
    entries: [
      { key: 'disk', data: { incident: 'Disk full', status: 'open' } },
      { key: 'old', data: { incident: 'Old', status: 'resolved' } },
    ],
  });
  const summary = await request(app).get('/api/seats/cos').expect(200);
  expect(summary.headers['cache-control']).toBe('no-store');
  expect(summary.body).toMatchObject({
    seat: { id: 'cos', currentTerm: { term: 1 } },
    ledgerRevisions: { incidents: 1 },
    counts: { needsYou: 2, mergeQueue: 0, openIncidents: 1, workers: 0 },
    terms: [{ term: 1 }],
  });
  const list = await request(app).get('/api/seats').expect(200);
  expect(list.body.seats).toHaveLength(1);
  const incidents = await request(app)
    .get('/api/seats/cos/ledgers/incidents?historyAfterRevision=0')
    .expect(200);
  expect(incidents.body).toMatchObject({
    ledger: 'incidents',
    revision: 1,
    history: { writes: [{ revision: 1 }] },
  });
  await request(app).get('/api/seats/cos/needs-you?scope=seat').expect(200, {
    ledger: 'needs_you',
    seat: 'cos',
    scope: 'seat',
    generatedAt: 1,
    count: 2,
    items: [],
  });
  const rotation = {
    chatId: 'term-2',
    reason: '75% context',
    expectedTerm: 1,
    requestId: crypto.randomUUID(),
  };
  const second = await request(app).post('/api/seats/cos/terms').send(rotation).expect(201);
  expect(second.body).toMatchObject({
    replayed: false,
    term: { term: 2, chatId: 'term-2' },
    snapshot: { artifactId: 'b'.repeat(32), itemId: '9023449ff7a06d01' },
  });
  // A retry after a lost response replays the original result.
  const retry = await request(app).post('/api/seats/cos/terms').send(rotation).expect(200);
  expect(retry.body).toEqual({ ...second.body, replayed: true });
});

it('approves worker requests by registering the row and settles every card it approved', async () => {
  const settled: string[] = [];
  app = express();
  app.use(express.json());
  app.use(
    '/api/seats',
    seatRouter({
      seats,
      sink,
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
      bindingDecided: (request) => settled.push(`${request.id}:${request.status}`),
    }),
  );
  seats.seedDefaultSeats();
  const ask = (chatId: string, reason: string) => {
    const id = crypto.randomUUID();
    seats.requestBinding({ id, seatId: 'mitzo', chatId, role: 'worker', workerRole: 'w', reason });
    return id;
  };
  // A chat that asked twice: approving one registers it, which approves both.
  const first = ask('dev-1', 'PR #1600');
  const second = ask('dev-1', 'PR #1600, again');
  const approved = await request(app)
    .post(`/api/seats/bindings/${first}/decision`)
    .send({ decision: 'approve' })
    .expect(200);
  const workersRevision = seats.ledgerRevisions('mitzo').workers;
  expect(approved.body).toMatchObject({
    id: first,
    status: 'approved',
    result: { workersRevision },
  });
  expect(seats.bindingRequest(second)).toMatchObject({ status: 'approved' });
  expect(settled.sort()).toEqual([`${first}:approved`, `${second}:approved`].sort());
  expect(seats.memberships('dev-1')).toEqual([{ seat: 'mitzo', role: 'worker' }]);

  // The operator's direct registration settles the chat's pending request too.
  settled.length = 0;
  const pending = ask('dev-2', 'PR #1601');
  const registerId = crypto.randomUUID();
  const registered = await request(app)
    .post('/api/seats/mitzo/workers')
    .send({ chatId: 'dev-2', role: 'feature', requestId: registerId })
    .expect(201);
  expect(registered.body.approvedBindings).toEqual([pending]);
  expect(settled).toEqual([`${pending}:approved`]);
  // An exact retry re-derives the approval, so an interrupted settle completes.
  settled.length = 0;
  const retried = await request(app)
    .post('/api/seats/mitzo/workers')
    .send({ chatId: 'dev-2', role: 'feature', requestId: registerId })
    .expect(200);
  expect(retried.body).toMatchObject({ status: 'replayed', approvedBindings: [pending] });
  expect(settled).toEqual([`${pending}:approved`]);
});

it('binds terms, workers and predecessors and decides agent binding requests', async () => {
  const settled: string[] = [];
  const changed: string[] = [];
  app = express();
  app.use(express.json());
  app.use(
    '/api/seats',
    seatRouter({
      seats,
      sink,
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
      bindingDecided: (request) => settled.push(`${request.id}:${request.status}`),
    }),
  );
  seats.seedDefaultSeats();
  const list = await request(app).get('/api/seats').expect(200);
  expect(list.body.seats.map((entry: { seat: { id: string } }) => entry.seat.id)).toEqual([
    'mitzo',
    'work-cos',
    'personal-cos',
  ]);

  // An agent asks; the operator approves; predecessors are recorded.
  const id = crypto.randomUUID();
  seats.requestBinding({
    id,
    seatId: 'mitzo',
    chatId: 'fcc83bb0',
    role: 'term',
    reason: 'PR-train orchestrator',
    predecessors: [{ chatId: '380edb39', name: 'Marge' }],
  });
  const pending = await request(app).get('/api/seats/mitzo').expect(200);
  expect(pending.body).toMatchObject({
    bindingRequests: [{ id, status: 'pending' }],
    readableLabels: ['work', 'personal'],
    terms: [],
  });
  const approved = await request(app)
    .post(`/api/seats/bindings/${id}/decision`)
    .send({ decision: 'approve' })
    .expect(200);
  expect(approved.body).toMatchObject({ status: 'approved', result: { term: 1 } });
  expect(settled).toEqual([`${id}:approved`]);
  await request(app)
    .post(`/api/seats/bindings/${id}/decision`)
    .send({ decision: 'decline' })
    .expect(409);
  const detail = await request(app).get('/api/seats/mitzo').expect(200);
  expect(detail.body).toMatchObject({
    seat: { currentTerm: { term: 1, chatId: 'fcc83bb0' } },
    predecessors: [{ chatId: '380edb39', name: 'Marge' }],
    bindingRequests: [],
  });
  const membership = await request(app).get('/api/seats/chat/fcc83bb0').expect(200);
  expect(membership.body).toMatchObject({
    memberships: [{ seat: 'mitzo', role: 'term', term: 1 }],
  });

  // Rotation never waits on a hand-linked item: the seat provisions its own.
  expect(seats.seat('mitzo').telosItemId).toBeNull();
  const rotate = {
    chatId: 'term-2',
    reason: 'manual rotation',
    expectedTerm: 1,
    requestId: crypto.randomUUID(),
  };
  const rotated = await request(app).post('/api/seats/mitzo/terms').send(rotate).expect(201);
  const provisioned = seats.seat('mitzo').telosItemId!;
  expect(provisioned).toMatch(/^[a-f0-9]{16}$/);
  expect(rotated.body).toMatchObject({
    term: { term: 2 },
    snapshot: { itemId: provisioned },
    snapshotPending: null,
  });
  const linked = await request(app).get('/api/seats/mitzo').expect(200);
  expect(linked.body.snapshotItem).toEqual({
    id: provisioned,
    summary: 'CoS seat: Mitzo — term history',
    status: 'active',
  });
  // Change…: an existing item of the seat's class only.
  await request(app)
    .patch('/api/seats/mitzo')
    .send({ telosItemId: 'deadbeefdeadbeef' })
    .expect(400);
  const mismatch = await request(app)
    .patch('/api/seats/mitzo')
    .send({ telosItemId: 'a1b2c3d4e5f60718' })
    .expect(400);
  expect(mismatch.body).toMatchObject({ code: 'telos_item_label_mismatch' });
  await request(app)
    .patch('/api/seats/mitzo')
    .send({ telosItemId: '9023449ff7a06d01' })
    .expect(200);
  const found = await request(app).get('/api/seats/mitzo/telos-items?q=seat').expect(200);
  expect(found.body.items.map((item: { id: string }) => item.id).sort()).toEqual(
    [provisioned, '9023449ff7a06d01'].sort(),
  );
  expect(
    (await request(app).get('/api/seats/mitzo/telos-items?q=household').expect(200)).body,
  ).toEqual({ items: [] });

  // Workers: register, replay, refuse the label conflict, remove.
  const worker = { chatId: 'w1', role: 'Symposium PRs', requestId: crypto.randomUUID() };
  await request(app).post('/api/seats/mitzo/workers').send(worker).expect(201);
  await request(app).post('/api/seats/mitzo/workers').send(worker).expect(200);
  const conflict = await request(app)
    .post('/api/seats/personal-cos/workers')
    .send({ ...worker, requestId: crypto.randomUUID() })
    .expect(409);
  expect(conflict.body).toMatchObject({ code: 'seat_label_conflict' });
  // The seat list carries chat roles for the seat row: workers and ended terms.
  const mitzo = async () =>
    (await request(app).get('/api/seats').expect(200)).body.seats.find(
      (entry: { seat: { id: string } }) => entry.seat.id === 'mitzo',
    );
  expect(await mitzo()).toMatchObject({
    workerChatIds: ['w1'],
    formerTerms: [{ chatId: 'fcc83bb0', term: 1 }],
    seat: { currentTerm: { term: 2, chatId: 'term-2' } },
  });
  await request(app)
    .post('/api/seats/mitzo/workers/remove')
    .send({ chatId: 'w1', requestId: crypto.randomUUID() })
    .expect(200);
  expect((await mitzo()).workerChatIds).toEqual([]);
  await request(app)
    .post('/api/seats/mitzo/predecessors')
    .send({ predecessors: [{ chatId: '4db5a298', name: 'Ronald' }] })
    .expect(200);
  expect(seats.predecessors('mitzo')).toHaveLength(2);

  // A declined worker request changes nothing.
  const declined = crypto.randomUUID();
  seats.requestBinding({
    id: declined,
    seatId: 'work-cos',
    chatId: 'w9',
    role: 'worker',
    reason: 'x',
  });
  await request(app)
    .post(`/api/seats/bindings/${declined}/decision`)
    .send({ decision: 'decline' })
    .expect(200);
  expect(seats.memberships('w9')).toEqual([]);
  await request(app)
    .post(`/api/seats/bindings/${crypto.randomUUID()}/decision`)
    .send({ decision: 'approve' })
    .expect(404);
  expect(changed.length).toBeGreaterThan(4);
});

it('edits the seat charters (null restores the default) without touching the snapshot item', async () => {
  seats.seedDefaultSeats();
  await request(app)
    .patch('/api/seats/mitzo')
    .send({ charter: 'x'.repeat(8001) })
    .expect(400);
  const edited = await request(app)
    .patch('/api/seats/mitzo')
    .send({ charter: '  Only merge on Tuesdays.  ', workerCharter: 'Report daily.' })
    .expect(200);
  expect(edited.body).toMatchObject({
    charter: 'Only merge on Tuesdays.',
    workerCharter: 'Report daily.',
    telosItemId: null,
  });
  // A charter edit is an ordinary seat edit: it bumps the revision.
  expect(edited.body.revision).toBe(seats.seat('mitzo').revision);
  await request(app)
    .patch('/api/seats/mitzo')
    .send({ charter: 'stale', expectedRevision: edited.body.revision - 1 })
    .expect(409);
  const reset = await request(app)
    .patch('/api/seats/mitzo')
    .send({ charter: null, telosItemId: '9023449ff7a06d01' })
    .expect(200);
  expect(reset.body).toMatchObject({
    charter: null,
    workerCharter: 'Report daily.',
    telosItemId: '9023449ff7a06d01',
  });
  // An unknown snapshot item refuses the whole edit.
  await request(app)
    .patch('/api/seats/mitzo')
    .send({ charter: 'changed', telosItemId: 'deadbeefdeadbeef' })
    .expect(400);
  expect(seats.seat('mitzo').charter).toBeNull();
});

it('serves stored ledgers through the reader view, so Workers carry live runtime state', async () => {
  const viewed = express();
  viewed.use(express.json());
  viewed.use(
    '/api/seats',
    seatRouter({
      seats,
      sink,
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
      ledgerView: (seatId, ledger) => ({
        ...seats.ledger(seatId, ledger),
        runtime: {
          w1: {
            chatId: 'w1',
            title: 'Worker',
            state: 'idle',
            lastActivityAt: 5,
            context: null,
            telosItemId: null,
            prs: [],
          },
        },
      }),
    }),
  );
  seats.seedDefaultSeats();
  const body = (await request(viewed).get('/api/seats/mitzo/ledgers/workers').expect(200)).body;
  expect(body).toMatchObject({ ledger: 'workers', runtime: { w1: { state: 'idle' } } });
});

it('lets go of an item of the old class when a seat changes class', async () => {
  seats.createSeat({
    id: 'side',
    title: 'Side',
    seatClass: 'work',
    telosItemId: '9023449ff7a06d01',
  });
  // Telos unreadable: nothing changes, and the operator is told why.
  telosItems.down = true;
  const unavailable = await request(app)
    .patch('/api/seats/side')
    .send({ seatClass: 'personal', readableLabels: ['personal'] })
    .expect(503);
  expect(unavailable.body).toMatchObject({ code: 'telos_item_unavailable' });
  expect(seats.seat('side')).toMatchObject({ seatClass: 'work', telosItemId: '9023449ff7a06d01' });
  telosItems.down = false;
  // A work item can't hold a personal seat's history: it is let go.
  const personal = await request(app)
    .patch('/api/seats/side')
    .send({ seatClass: 'personal', readableLabels: ['personal'] })
    .expect(200);
  expect(personal.body).toMatchObject({ seatClass: 'personal', telosItemId: null });
  // A matching item is kept through an edit that doesn't change the class.
  await request(app).patch('/api/seats/side').send({ telosItemId: 'a1b2c3d4e5f60718' }).expect(200);
  await request(app).patch('/api/seats/side').send({ title: 'Side gig' }).expect(200);
  expect(seats.seat('side').telosItemId).toBe('a1b2c3d4e5f60718');
  // And back to work: the personal item is let go too.
  const work = await request(app)
    .patch('/api/seats/side')
    .send({ seatClass: 'work', readableLabels: ['work'] })
    .expect(200);
  expect(work.body).toMatchObject({ seatClass: 'work', telosItemId: null });
});

it('refuses a seat whose Telos snapshot item does not exist', async () => {
  const refused = await request(app)
    .post('/api/seats')
    .send({
      id: 'cos',
      title: 'Chief of Staff',
      seatClass: 'work',
      telosItemId: 'deadbeefdeadbeef',
    })
    .expect(400);
  expect(refused.body).toMatchObject({ code: 'telos_item_not_found' });
  expect(seats.seats()).toEqual([]);
});

it('hands over when Telos fails, reports the pending snapshot, and keeps structured failures', async () => {
  seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  sinkFails = true;
  // A manual snapshot reports the failure; nothing else depends on it.
  const manual = await request(app)
    .post('/api/seats/cos/snapshot')
    .send({ reason: 'manual', requestId: crypto.randomUUID() })
    .expect(502);
  expect(manual.body).toMatchObject({
    status: 'failed',
    code: 'seat_snapshot_failed',
    stage: 'save',
  });
  // A handover proceeds; the snapshot waits on the ended term, visibly.
  const handedOver = await request(app)
    .post('/api/seats/cos/terms')
    .send({ chatId: 'term-2', reason: 'stuck', expectedTerm: 1, requestId: crypto.randomUUID() })
    .expect(201);
  expect(handedOver.body).toMatchObject({
    term: { term: 2, chatId: 'term-2' },
    snapshot: null,
    snapshotPending: { code: 'seat_snapshot_failed', attempts: 1 },
  });
  expect(seats.seat('cos').currentTerm?.chatId).toBe('term-2');
  const detail = await request(app).get('/api/seats/cos').expect(200);
  expect(detail.body.terms[0]).toMatchObject({
    term: 1,
    snapshot: null,
    snapshotPending: { code: 'seat_snapshot_failed' },
  });
  sinkFails = false;
  const stale = await request(app)
    .post('/api/seats/cos/terms')
    .send({ chatId: 'term-3', reason: 'stuck', expectedTerm: 1, requestId: crypto.randomUUID() })
    .expect(409);
  expect(stale.body).toMatchObject({ code: 'seat_term_conflict', currentTerm: 2 });
  // Telos unreadable: Seat info still opens, showing the id without a title.
  telosItems.down = true;
  expect((await request(app).get('/api/seats/cos').expect(200)).body.snapshotItem).toEqual({
    id: '9023449ff7a06d01',
    summary: null,
  });
  const search = await request(app).get('/api/seats/cos/telos-items?q=x').expect(503);
  expect(search.body).toMatchObject({ code: 'telos_item_unavailable' });
  telosItems.down = false;
  await request(app).get('/api/seats/missing').expect(404);
  await request(app).get('/api/seats/cos/ledgers/health').expect(404);
  await request(app)
    .post('/api/seats')
    .send({ id: 'cos', title: 'x', seatClass: 'work', telosItemId: '9023449ff7a06d01' })
    .expect(409);
  authorized = false;
  await request(app).get('/api/seats').expect(403);
});

it('serves rotation state in the seat list, receipts, and Start it now under the operator login', async () => {
  const login = { id: 'operator-login', expiresAt: Date.now() + 3_600_000 };
  const status = {
    seat: 'cos',
    term: 1,
    termChatId: 'term-1',
    context: 0.4,
    stuckSince: 1000,
    rotatesAt: 301_000,
    waiting: null,
    rotation: null,
    settleAvailable: false as const,
  };
  const rotation = {
    status: vi.fn(() => status),
    startNow: vi.fn((seatId: string) => ({ id: 'rotation-1', seat: seatId, state: 'planned' })),
    tick: vi.fn(async () => undefined),
  };
  const rotating = express();
  rotating.use(express.json());
  rotating.use(
    '/api/seats',
    seatRouter({
      seats,
      sink,
      needsYou: (seat, scope) => ({
        ledger: 'needs_you',
        seat,
        scope,
        generatedAt: 1,
        count: 0,
        items: [],
      }),
      operatorAuth: (_req, res, next) => {
        res.locals.authSession = login;
        next();
      },
      items: telosItems,
      rotation: () => rotation as never,
    }),
  );
  await request(rotating)
    .post('/api/seats')
    .send({ id: 'cos', title: 'PR train', seatClass: 'work', telosItemId: '9023449ff7a06d01' })
    .expect(201);
  // Creating the seat is the operator's consent to automatic rotation.
  expect(seats.rotationAuthority('cos')).toEqual(login);
  await request(rotating)
    .post('/api/seats/cos/terms')
    .send({
      chatId: 'term-1',
      reason: 'bound',
      expectedTerm: 0,
      requestId: '6a3f1c52-5a0e-4d0e-9e5b-3d7d1d2f4a10',
    })
    .expect(201);
  // An operator bind makes the former term's check-ins follow right away.
  expect(rotation.tick).toHaveBeenCalledTimes(1);

  // The banner's state rides on the one seat-list read chats already make.
  const list = await request(rotating).get('/api/seats').expect(200);
  expect(
    list.body.seats.find((s: { seat: { id: string } }) => s.seat.id === 'cos').rotation,
  ).toEqual(status);
  expect(seats.chatRole('term-1')).toEqual({
    seat: 'cos',
    title: 'PR train',
    role: 'term',
    term: 1,
    currentTerm: 1,
    currentChatId: 'term-1',
  });
  const read = await request(rotating).get('/api/seats/cos/rotation').expect(200);
  expect(read.body).toEqual({
    status,
    available: true,
    receipts: [],
    checkIns: { delivered: 0, skipped: 0 },
  });
  expect(read.headers['cache-control']).toBe('no-store');
  await request(rotating).post('/api/seats/cos/rotate').send({}).expect(202);
  expect(rotation.startNow).toHaveBeenCalledWith('cos', login);
  await request(rotating).post('/api/seats/missing/rotate').send({}).expect(202);
  rotation.startNow.mockImplementationOnce(() => {
    throw new SeatError('seat_term_missing', 'No chat holds this seat yet', { seat: 'x' });
  });
  const refused = await request(rotating).post('/api/seats/x/rotate').send({}).expect(409);
  expect(refused.body).toMatchObject({ status: 'refused', code: 'seat_term_missing' });
});

it('reports rotation unavailable until the prompt queue starts', async () => {
  await request(app).post('/api/seats/cos/rotate').send({}).expect(503);
  const list = await request(app).get('/api/seats').expect(200);
  for (const summary of list.body.seats) expect(summary.rotation).toBeNull();
});

it('serves ledger storage in Seat info and promotes a decision to the charter for the operator', async () => {
  seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  seats.append({
    seatId: 'cos',
    ledger: 'decisions',
    chatId: 'term-1',
    expectedRevision: 0,
    requestId: crypto.randomUUID(),
    source: 's',
    entries: [
      {
        key: 'd-rule',
        data: {
          decision: 'Deploys are run by Dimitri',
          by: 'Dimitri',
          at: '2026-12-01T10:00:00Z',
          source: { chatId: 'c' },
        },
      },
    ],
  });
  const detail = await request(app).get('/api/seats/cos').expect(200);
  expect(detail.body.storage).toMatchObject({
    seat: 'cos',
    ledgers: expect.arrayContaining([
      expect.objectContaining({ ledger: 'decisions', openRows: 1, cap: 25, retainedWrites: 1 }),
    ]),
    lastCompaction: null,
  });
  const requestId = crypto.randomUUID();
  const promoted = await request(app)
    .post('/api/seats/cos/decisions/promote')
    .send({ key: 'd-rule', requestId })
    .expect(200);
  expect(promoted.body.receipt).toMatchObject({ status: 'appended', updatedBy: 'operator' });
  expect(promoted.body.seat.charter).toContain('- Deploys are run by Dimitri');
  expect(seats.ledger('cos', 'decisions').entries).toEqual([]);
  const missing = await request(app)
    .post('/api/seats/cos/decisions/promote')
    .send({ key: 'd-none', requestId: crypto.randomUUID() })
    .expect(404);
  expect(missing.body).toMatchObject({ code: 'decision_not_found' });
  await request(app).post('/api/seats/cos/decisions/promote').send({ key: 'x' }).expect(400);
  authorized = false;
  await request(app)
    .post('/api/seats/cos/decisions/promote')
    .send({ key: 'd-rule', requestId })
    .expect(403);
});
