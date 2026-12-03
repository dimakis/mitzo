import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SeatError, SeatStore } from '../seat-store.js';
import { seatRouter } from '../seat-routes.js';
import type { SeatSnapshotSink } from '../seat-snapshot.js';

let dir: string;
let seats: SeatStore;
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
      telosItemExists: (itemId) => itemId === '9023449ff7a06d01',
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
    .send({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' })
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

it('refuses a seat whose Telos snapshot item does not exist', async () => {
  const refused = await request(app)
    .post('/api/seats')
    .send({ id: 'cos', title: 'Chief of Staff', telosItemId: 'deadbeefdeadbeef' })
    .expect(400);
  expect(refused.body).toMatchObject({ code: 'telos_item_not_found' });
  expect(seats.seats()).toEqual([]);
});

it('reports failures with structured codes and keeps the current term on a failed snapshot', async () => {
  seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  sinkFails = true;
  const failed = await request(app)
    .post('/api/seats/cos/terms')
    .send({ chatId: 'term-2', reason: 'stuck', expectedTerm: 1, requestId: crypto.randomUUID() })
    .expect(502);
  expect(failed.body).toMatchObject({
    status: 'failed',
    code: 'seat_snapshot_failed',
    stage: 'save',
  });
  expect(seats.seat('cos').currentTerm?.chatId).toBe('term-1');
  await request(app)
    .post('/api/seats/cos/snapshot')
    .send({ reason: 'manual', requestId: crypto.randomUUID() })
    .expect(502);
  sinkFails = false;
  const stale = await request(app)
    .post('/api/seats/cos/terms')
    .send({ chatId: 'term-2', reason: 'stuck', expectedTerm: 0, requestId: crypto.randomUUID() })
    .expect(409);
  expect(stale.body).toMatchObject({ code: 'seat_term_conflict', currentTerm: 1 });
  await request(app).get('/api/seats/missing').expect(404);
  await request(app).get('/api/seats/cos/ledgers/health').expect(404);
  await request(app)
    .post('/api/seats')
    .send({ id: 'cos', title: 'x', telosItemId: '9023449ff7a06d01' })
    .expect(409);
  authorized = false;
  await request(app).get('/api/seats').expect(403);
});

it('serves rotation state, the chat banner contract and Start it now under the operator login', async () => {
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
      telosItemExists: () => true,
      rotation: () => rotation as never,
    }),
  );
  await request(rotating)
    .post('/api/seats')
    .send({ id: 'cos', title: 'PR train', telosItemId: '9023449ff7a06d01' })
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

  const banner = await request(rotating).get('/api/seats/by-chat/term-1').expect(200);
  expect(banner.body).toEqual({
    role: {
      seat: 'cos',
      title: 'PR train',
      role: 'term',
      term: 1,
      currentTerm: 1,
      currentChatId: 'term-1',
    },
    rotation: status,
  });
  expect((await request(rotating).get('/api/seats/by-chat/other').expect(200)).body).toEqual({
    role: null,
    rotation: null,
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
});
