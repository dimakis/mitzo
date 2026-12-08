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

const cardId = '0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b';
function coverageFixture(options: { operator?: boolean; loginCurrent?: boolean } = {}) {
  const app = express();
  app.use((_req, res, next) => {
    res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  const assertOperator = vi.fn(() => {
    if (options.operator === false) throw Error('authority_unavailable');
  });
  const card = { id: cardId, conversationId: 'visible', repository: 'dimakis/mitzo-core' };
  const coverage = {
    list: vi.fn(() => [card, { ...card, id: 'other', conversationId: 'hidden' }]),
    approve: vi.fn(async (input: { assertAuthorized(): void }) => {
      input.assertAuthorized();
      return { ...card, state: 'approved' };
    }),
    decline: vi.fn((input: { assertAuthorized(): void }) => {
      input.assertAuthorized();
      return { ...card, state: 'declined' };
    }),
  };
  app.use(
    '/api/pr-monitor',
    createPrMonitorOverviewRouter({
      monitor: { overview: vi.fn(), assertOperator } as never,
      coverage: coverage as never,
      hasSession: (id) => id === 'visible',
      title: () => 'Visible chat',
      isLoginCurrent: () => options.loginCurrent !== false,
    }),
  );
  const decide = (decision: string, id = cardId, intent = true) => {
    const call = request(app)
      .post(`/api/pr-monitor/coverage/${id}/${decision}`)
      .set('Content-Type', 'application/json');
    return (intent ? call.set('X-Mitzo-Access-Intent', 'manage-grants') : call).send({});
  };
  return { app, coverage, assertOperator, decide };
}

it('lists PR Watch approval cards for visible chats only', async () => {
  const f = coverageFixture();
  const response = await request(f.app).get('/api/pr-monitor/coverage');
  expect(response.status).toBe(200);
  expect(response.body.requests).toEqual([
    expect.objectContaining({ id: cardId, conversationTitle: 'Visible chat' }),
  ]);
  expect(f.assertOperator).toHaveBeenCalled();
});

it('approves or declines a card under current operator authority and the manage intent only', async () => {
  const f = coverageFixture();
  const approved = await f.decide('approve');
  expect(approved.status).toBe(200);
  expect(approved.body.request).toMatchObject({ state: 'approved' });
  expect(f.coverage.approve).toHaveBeenCalledWith(
    expect.objectContaining({ id: cardId, signal: expect.any(AbortSignal) }),
  );
  expect((await f.decide('decline')).body.request).toMatchObject({ state: 'declined' });
  // A cross-site form or other caller without the manage intent is refused.
  expect((await f.decide('approve', cardId, false)).status).toBe(403);
  // Unknown decisions and ids never reach the owner.
  expect((await f.decide('extend')).status).toBe(404);
  expect((await f.decide('approve', 'not-a-uuid')).status).toBe(404);
  expect(f.coverage.approve).toHaveBeenCalledTimes(1);
});

it('reports refusals visibly with a stable code', async () => {
  const { PrWatchCoverageError } = await import('../pr-watch-coverage.js');
  const f = coverageFixture();
  for (const [code, status] of [
    ['coverage_request_expired', 410],
    ['coverage_request_not_pending', 409],
    ['coverage_extend_failed', 409],
  ] as const) {
    f.coverage.approve.mockRejectedValueOnce(new PrWatchCoverageError(code));
    const response = await f.decide('approve');
    expect(response.status).toBe(status);
    expect(response.body).toMatchObject({ code, error: expect.any(String) });
  }
  const stale = coverageFixture({ loginCurrent: false });
  const refused = await stale.decide('approve');
  expect(refused.status).toBe(401);
  expect(refused.body.code).toBe('authority_unavailable');
  const notOperator = coverageFixture({ operator: false });
  expect((await request(notOperator.app).get('/api/pr-monitor/coverage')).status).toBe(409);
  expect((await notOperator.decide('decline')).status).toBe(401);
});
