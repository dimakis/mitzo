import express from 'express';
import request from 'supertest';
import { expect, it } from 'vitest';
import { capabilityFixture } from './fixtures/session-capabilities.js';
import { createSessionCapabilityRouter } from '../session-capability-router.js';
import type { SessionCapabilityGrants } from '../session-capability-grants.js';
function fixture(auth = true) {
  const { grants } = capabilityFixture();
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    if (auth) res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  app.use(
    '/api/sessions/:id/access-grants',
    createSessionCapabilityRouter({
      grants,
      hasSession: (id) => ['one', 'two', 'foreign'].includes(id),
    }),
  );
  return { app, grants };
}
it('requires interactive authentication and a browser intent header for mutations', async () => {
  expect((await request(fixture(false).app).get('/api/sessions/one/access-grants')).status).toBe(
    401,
  );
  const { app } = fixture();
  expect((await request(app).post('/api/sessions/one/access-grants').send({})).status).toBe(403);
  expect((await request(app).get('/api/sessions/foreign/access-grants')).status).toBe(409);
  expect((await request(app).get('/api/sessions/missing/access-grants')).status).toBe(404);
});
it('keeps durable Watch unavailable until its consent and connection adapters are installed', async () => {
  const { app } = fixture();
  const response = await request(app)
    .post('/api/sessions/one/access-grants/pr-watch/9c6bb0d4-081f-4f55-86f8-60c703452053')
    .set('X-Mitzo-Access-Intent', 'manage-grants')
    .send({
      requestId: 'watch',
      expectedRevision: 1,
      expectedAuthorityRevision: 0,
      durationMinutes: 30,
      reviewedScope: {
        connectionId: '9c6bb0d4-081f-4f55-86f8-60c703452053',
        connectionRevision: '1',
        githubPrincipalId: 'github:42',
        repositoryId: 'repo',
        prNodeId: 'pr',
      },
    });
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('pr_watch_unavailable');
});
it('creates and revokes one explicit grant for selected same-operator conversations', async () => {
  const { app, grants } = fixture();
  const initial = await request(app).get('/api/sessions/one/access-grants');
  const expectedContexts = Object.fromEntries(
    initial.body.sessions.map((s: { sessionId: string; revision: string }) => [
      s.sessionId,
      s.revision,
    ]),
  );
  const response = await request(app)
    .post('/api/sessions/one/access-grants')
    .set('X-Mitzo-Access-Intent', 'manage-grants')
    .send({
      sessionIds: ['one', 'two'],
      capability: { kind: 'public-web' },
      durationMinutes: 60,
      expectedContexts,
    });
  expect(response.status).toBe(201);
  expect(grants.list('operator', 'two')).toHaveLength(1);
  const inventory = await request(app).get('/api/sessions/one/access-grants');
  expect(inventory.body.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual([
    'one',
    'two',
  ]);
  expect(inventory.body.automaticReview.state).toBe('unavailable');
  expect(
    (
      await request(app)
        .delete('/api/sessions/one/access-grants/' + response.body.id)
        .set('X-Mitzo-Access-Intent', 'manage-grants')
    ).status,
  ).toBe(204);
  expect(grants.list('operator', 'two')).toEqual([]);
});
it('names why a Watch start or Renew was refused, and confirms one without a GitHub read', async () => {
  let refusal: Error | null = Error('revocation_pending');
  const authority = { kind: 'pr-watch', revision: 3, subscriptionId: 'sub' };
  const grants = {
    list: () => [],
    candidates: () => [],
    prWatchAvailable: true,
    startPrWatch: () => {
      if (refusal) throw refusal;
      return authority;
    },
  } as unknown as SessionCapabilityGrants;
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  app.use(
    '/api/sessions/:id/access-grants',
    createSessionCapabilityRouter({ grants, hasSession: () => true }),
  );
  const renew = () =>
    request(app)
      .post('/api/sessions/one/access-grants/pr-watch/9c6bb0d4-081f-4f55-86f8-60c703452053')
      .set('X-Mitzo-Access-Intent', 'manage-grants')
      .send({ requestId: 'renew', expectedRevision: 2, expectedAuthorityRevision: 2 });
  const refused = await renew();
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({
    code: 'watch_scope_changed',
    cause: 'revocation_pending',
    error: 'A Stop for this Watch is still finishing. Try again once it completes.',
  });
  refusal = Error('subscription_limit');
  expect((await renew()).body).toMatchObject({
    cause: 'subscription_limit',
    error: expect.stringContaining('No Watch is free: 100 can run in total and 20 in one chat.'),
  });
  // An unexpected failure never leaks its message.
  refusal = Error('SQLITE_BUSY: database is locked');
  expect((await renew()).body).toMatchObject({ cause: 'unclassified' });
  refusal = null;
  const confirmed = await renew();
  expect(confirmed.status).toBe(201);
  expect(confirmed.body).toEqual(authority);
});
