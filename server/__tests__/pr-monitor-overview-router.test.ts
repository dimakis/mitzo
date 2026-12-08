import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createPrMonitorOverviewRouter } from '../pr-monitor-overview-router.js';

function fixture(options: { auth?: boolean; overview?: () => unknown; monitor?: boolean } = {}) {
  const app = express();
  app.use((_req, res, next) => {
    if (options.auth !== false)
      res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  const overview = vi.fn(
    options.overview ??
      ((_auth: unknown, visible: (id: string) => boolean) => ({
        truncated: false,
        items: [
          { conversationId: 'visible', projection: { id: 'a' } },
          { conversationId: 'hidden', projection: { id: 'b' } },
        ].filter((item) => visible(item.conversationId)),
      })),
  );
  app.use(
    '/api/pr-monitor',
    createPrMonitorOverviewRouter({
      monitor: options.monitor === false ? undefined : ({ overview } as never),
      hasSession: (id) => id === 'visible',
      title: (id) => (id === 'visible' ? 'Visible chat' : undefined),
    }),
  );
  return { app, overview };
}

it('lists only visible chats, with titles, and grants no controls', async () => {
  const response = await request(fixture().app).get('/api/pr-monitor');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toMatchObject({
    truncated: false,
    items: [{ conversationId: 'visible', conversationTitle: 'Visible chat' }],
  });
  expect((await request(fixture().app).post('/api/pr-monitor').send({})).status).toBe(404);
});

it('reports missing authority, an absent monitor and read failures explicitly', async () => {
  expect((await request(fixture({ auth: false }).app).get('/api/pr-monitor')).status).not.toBe(200);
  expect((await request(fixture({ monitor: false }).app).get('/api/pr-monitor')).status).toBe(503);
  const failing = fixture({
    overview: () => {
      throw Error('authority_unavailable');
    },
  });
  const response = await request(failing.app).get('/api/pr-monitor');
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('pr_overview_unavailable');
});
