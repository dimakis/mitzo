import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MessageReactionsStore } from '../message-reactions-store.js';
import { messageReactionsRouter } from '../message-reactions-routes.js';

let directory: string;
let store: MessageReactionsStore;
let app: express.Express;
let operator = true;
const labels: Record<string, { label: 'work' | 'personal'; seatId: string | null }> = {
  c1: { label: 'work', seatId: 'mitzo' },
  c2: { label: 'personal', seatId: 'home' },
};
const auth: RequestHandler = (_req, res, next) =>
  operator ? next() : void res.status(403).json({ error: 'operator required' });
const rid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeEach(() => {
  operator = true;
  directory = mkdtempSync(join(tmpdir(), 'mitzo-reaction-routes-'));
  store = new MessageReactionsStore(join(directory, 'r.db'));
  app = express();
  app.use(express.json());
  app.use(
    '/api/message-reactions',
    messageReactionsRouter({
      store,
      operatorAuth: auth,
      context: (id) => {
        if (!labels[id]) throw new Error('seat store unavailable');
        return labels[id];
      },
      isAssistantMessage: (conversationId, messageId) =>
        ['c1', 'c2', 'c9'].includes(conversationId) && messageId.startsWith('a'),
    }),
  );
});
afterEach(() => {
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

it('refuses every reaction route without operator authentication', async () => {
  operator = false;
  const calls = [
    request(app)
      .put('/api/message-reactions/c1/a1')
      .send({ requestId: rid(1), level: 2 }),
    request(app).get('/api/message-reactions/c1'),
    request(app)
      .post('/api/message-reactions/c1/views')
      .send({ messageIds: ['a1'] }),
    request(app).get('/api/message-reactions?label=work&from=0&to=10'),
  ];
  for (const call of calls) expect((await call).status).toBe(403);
  expect(
    store.window({ label: 'work', from: 0, to: Date.now() + 1, labelOf: () => 'work' }).reactions,
  ).toEqual([]);
});

it('sets, changes and removes a reaction on an assistant message', async () => {
  let res = await request(app)
    .put('/api/message-reactions/c1/a1')
    .send({ requestId: rid(1), level: 2 });
  expect(res.status).toBe(200);
  expect(res.body.event).toMatchObject({ action: 'set', level: 2, label: 'work', seatId: 'mitzo' });
  res = await request(app)
    .put('/api/message-reactions/c1/a1')
    .send({ requestId: rid(2), level: -1, tags: ['wrong'], why: 'missed it' });
  expect(res.body.current).toEqual({
    level: -1,
    tags: ['wrong'],
    why: 'missed it',
    at: expect.any(Number),
  });
  res = await request(app)
    .put('/api/message-reactions/c1/a1')
    .send({ requestId: rid(3), level: null });
  expect(res.body.current).toBeNull();
  res = await request(app).get('/api/message-reactions/c1');
  expect(res.body).toEqual({ reactions: {} });
});

it('refuses user or unknown messages, invalid input and changed retries', async () => {
  expect(
    (
      await request(app)
        .put('/api/message-reactions/c1/u1')
        .send({ requestId: rid(1), level: 1 })
    ).status,
  ).toBe(404);
  expect(
    (
      await request(app)
        .put('/api/message-reactions/c1/a1')
        .send({ requestId: rid(1), level: 5 })
    ).status,
  ).toBe(400);
  expect(
    (await request(app).put('/api/message-reactions/c1/a1').send({ requestId: 'x', level: 1 }))
      .status,
  ).toBe(400);
  await request(app)
    .put('/api/message-reactions/c1/a1')
    .send({ requestId: rid(2), level: 1 });
  const conflict = await request(app)
    .put('/api/message-reactions/c1/a1')
    .send({ requestId: rid(2), level: 2 });
  expect(conflict.status).toBe(409);
  expect(conflict.body.code).toBe('request_conflict');
});

it('fails closed when the chat label cannot be resolved', async () => {
  const res = await request(app)
    .put('/api/message-reactions/c9/a1')
    .send({ requestId: rid(1), level: 1 });
  expect(res.status).toBe(503);
  expect(res.body.code).toBe('label_unavailable');
});

it('records batched views and serves a single-label window', async () => {
  await request(app)
    .post('/api/message-reactions/c1/views')
    .send({ messageIds: ['a1', 'a2', 'u1'] })
    .expect(200, { recorded: 2 });
  await request(app)
    .post('/api/message-reactions/c2/views')
    .send({ messageIds: ['a7'] })
    .expect(200, { recorded: 1 });
  await request(app)
    .put('/api/message-reactions/c2/a7')
    .send({ requestId: rid(4), level: -2 });
  const work = await request(app).get(
    `/api/message-reactions?label=work&from=${Date.now() - 60_000}&to=${Date.now() + 1000}`,
  );
  expect(work.status).toBe(200);
  expect(work.body.views.map((v: { messageId: string }) => v.messageId)).toEqual(['a1', 'a2']);
  expect(work.body.reactions).toEqual([]);
  expect((await request(app).get('/api/message-reactions?from=0&to=10')).status).toBe(400);
  expect(
    (
      await request(app)
        .post('/api/message-reactions/c1/views')
        .send({ messageIds: Array(101).fill('a1') })
    ).status,
  ).toBe(400);
});
