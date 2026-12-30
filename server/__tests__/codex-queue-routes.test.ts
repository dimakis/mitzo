import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createCodexQueueRouter } from '../codex-queue-routes.js';
const binding = {
  accountId: 'a',
  accountLabel: 'a',
  provider: 'openai-codex',
  model: 'm',
  profileRevision: 'r',
};
function setup(
  result: 'cancelled' | 'not_queued' | 'not_found' = 'cancelled',
  retryResult:
    | 'queued'
    | 'not_found'
    | 'unavailable'
    | 'too_early'
    | 'not_retryable'
    | 'confirmation_required' = 'queued',
  reattachResult: 'ready' | 'reattaching' | 'unavailable' = 'reattaching',
  edit?: Parameters<typeof createCodexQueueRouter>[0]['edit'],
) {
  const cancel = vi.fn(() => result);
  const retry = vi.fn(async () => retryResult);
  const reattach = vi.fn(async () => reattachResult);
  const app = express();
  app.use(express.json());
  const auth = { id: 'verified-queue-login', expiresAt: Date.now() + 10000 };
  app.use((req, res, next) => {
    if (req.headers['x-test-verified']) res.locals.authSession = auth;
    next();
  });
  app.use(
    '/api/sessions',
    createCodexQueueRouter({
      binding: (id) => (id === 'known' ? binding : undefined),
      overview: () => ({
        queued: [{ id: 'waiting', preview: 'duplicate' }],
        cancelledIds: ['cancelled'],
        hasMore: false,
      }),
      cancel,
      retry,
      reattach,
      edit,
    }),
  );
  return { app, cancel, retry, reattach, auth };
}
it('threads middleware-verified authorization into reattachment, ignoring caller-supplied authorization', async () => {
  const { app, reattach, auth } = setup();
  await request(app)
    .post('/api/sessions/known/codex-queue/reattach')
    .set('X-Test-Verified', '1')
    .send({ authorization: { id: 'forged' } })
    .expect(202);
  expect(reattach).toHaveBeenCalledWith('known', binding, auth);
});
it('lists only waiting summaries and cancelled tombstone IDs', async () => {
  const { app } = setup();
  const res = await request(app).get('/api/sessions/known/codex-queue').expect(200);
  expect(res.body).toEqual({
    queued: [{ id: 'waiting', preview: 'duplicate' }],
    cancelledIds: ['cancelled'],
    hasMore: false,
  });
});
it.each([
  ['cancelled', 200],
  ['not_queued', 409],
  ['not_found', 404],
] as const)('returns %s cancellation outcome', async (result, status) => {
  const { app, cancel } = setup(result);
  const res = await request(app)
    .post('/api/sessions/known/codex-queue/waiting/cancel')
    .expect(status);
  expect(res.body.code).toBe(result === 'not_queued' ? 'command_not_queued' : undefined);
  expect(cancel).toHaveBeenCalledWith('known', binding, 'waiting');
});
it('does not cancel an unknown conversation', async () => {
  const { app, cancel } = setup();
  await request(app).post('/api/sessions/other/codex-queue/waiting/cancel').expect(404);
  expect(cancel).not.toHaveBeenCalled();
});
it('does not expose binding or storage errors to the client', async () => {
  const { app, cancel } = setup();
  cancel.mockImplementation(() => {
    throw new Error('private binding detail');
  });
  const res = await request(app).post('/api/sessions/known/codex-queue/waiting/cancel').expect(409);
  expect(JSON.stringify(res.body)).not.toContain('private binding detail');
  expect(res.body.code).toBeUndefined();
});
it.each([
  ['queued', 200],
  ['not_found', 409],
  ['unavailable', 409],
  ['too_early', 429],
  ['not_retryable', 409],
  ['confirmation_required', 409],
] as const)('returns %s retry outcome', async (result, status) => {
  const { app, retry } = setup('cancelled', result);
  await request(app).post('/api/sessions/known/codex-queue/retry').expect(status);
  expect(retry).toHaveBeenCalledWith('known', binding, false);
});
it('passes explicit ambiguous-retry confirmation to the runtime', async () => {
  const { app, retry } = setup();
  await request(app)
    .post('/api/sessions/known/codex-queue/retry')
    .send({ confirmAmbiguous: true })
    .expect(200);
  expect(retry).toHaveBeenCalledWith('known', binding, true);
});
it('passes only the displayed retry source and middleware authorization to its owner', async () => {
  const { app, retry, auth } = setup();
  await request(app)
    .post('/api/sessions/known/codex-queue/retry')
    .set('X-Test-Verified', '1')
    .send({
      sourceCommandId: 'original-failed-turn',
      confirmAmbiguous: true,
      authorization: { id: 'forged' },
    })
    .expect(200);
  expect(retry).toHaveBeenCalledWith('known', binding, true, {
    sourceCommandId: 'original-failed-turn',
    authorization: auth,
  });
  retry.mockClear();
  await request(app)
    .post('/api/sessions/known/codex-queue/retry')
    .send({ sourceCommandId: 'invalid source' })
    .expect(400);
  expect(retry).not.toHaveBeenCalled();
});

it.each([
  ['ready', 200],
  ['reattaching', 202],
  ['unavailable', 409],
] as const)('returns %s background reattachment outcome', async (result, status) => {
  const { app, reattach } = setup('cancelled', 'queued', result);
  await request(app).post('/api/sessions/known/codex-queue/reattach').expect(status);
  expect(reattach).toHaveBeenCalledWith('known', binding, undefined);
});
it('does not retry an unknown conversation', async () => {
  const { app, retry } = setup();
  await request(app).post('/api/sessions/other/codex-queue/retry').expect(404);
  expect(retry).not.toHaveBeenCalled();
});

it('requires exact recovery identity for authenticated capacity controls and hides unsafe diagnostics', async () => {
  const recoveryId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const capacityRetry = vi.fn(async () => 'queued' as const);
  const capacityStop = vi.fn(async () => 'stopped' as const);
  const app = express();
  app.use(express.json());
  app.use(
    '/api/sessions',
    createCodexQueueRouter({
      binding: (id) => (id === 'known' ? binding : undefined),
      overview: () => ({ queued: [], cancelledIds: [], hasMore: false }),
      cancel: () => 'not_found',
      retry: async () => 'not_found',
      reattach: async () => 'unavailable',
      capacityRetry,
      capacityStop,
    }),
  );
  await request(app)
    .post('/api/sessions/known/codex-queue/capacity-retry')
    .send({ recoveryId, sourceCommandId: 'source' })
    .expect(200);
  expect(capacityRetry).toHaveBeenCalledExactlyOnceWith(
    'known',
    binding,
    recoveryId,
    'source',
    undefined,
  );
  await request(app)
    .post('/api/sessions/unknown/codex-queue/capacity-stop')
    .send({ recoveryId, sourceCommandId: 'source' })
    .expect(404);
  expect(capacityStop).not.toHaveBeenCalled();
  await request(app)
    .post('/api/sessions/known/codex-queue/capacity-stop')
    .send({ recoveryId })
    .expect(400);
  expect(capacityStop).not.toHaveBeenCalled();
  capacityStop.mockRejectedValueOnce(new Error('private credential sk-secret'));
  const response = await request(app)
    .post('/api/sessions/known/codex-queue/capacity-stop')
    .send({ recoveryId, sourceCommandId: 'source' })
    .expect(409);
  expect(JSON.stringify(response.body)).not.toMatch(/credential|sk-secret/);
});

it.each([
  ['edited', 200, { ok: true, status: 'edited' }],
  ['not_found', 404, { error: expect.any(String) }],
  ['not_queued', 409, { code: 'command_not_queued', error: expect.any(String) }],
  ['changed', 409, { code: 'command_changed', error: expect.any(String) }],
  ['not_editable', 409, { code: 'command_not_editable', error: expect.any(String) }],
  ['not_authorized', 403, { code: 'queue_control_refused', error: expect.any(String) }],
] as const)('returns %s edit outcome', async (result, status, body) => {
  const edit = vi.fn(() => result);
  const { app, auth } = setup('cancelled', 'queued', 'reattaching', edit);
  const change = { from: 'Old wording', text: 'New wording' };
  const res = await request(app)
    .post('/api/sessions/known/codex-queue/waiting/edit')
    .set('X-Test-Verified', '1')
    .send(change)
    .expect(status);
  expect(res.body).toEqual(body);
  expect(edit).toHaveBeenCalledWith('known', binding, { commandId: 'waiting', ...change }, auth);
});
it('refuses an incomplete edit, and one for a queue without editing, before changing anything', async () => {
  const edit = vi.fn(() => 'edited' as const);
  const { app } = setup('cancelled', 'queued', 'reattaching', edit);
  const url = '/api/sessions/known/codex-queue/waiting/edit';
  for (const body of [{ text: 'New' }, { from: 'Old', text: '  ' }, { from: 'a', text: 'b', x: 1 }])
    await request(app).post(url).send(body).expect(400);
  await request(app)
    .post('/api/sessions/unknown/codex-queue/waiting/edit')
    .send({ from: 'a', text: 'b' })
    .expect(404);
  expect(edit).not.toHaveBeenCalled();
  const unsupported = await request(setup().app)
    .post(url)
    .send({ from: 'a', text: 'b' })
    .expect(409);
  expect(unsupported.body.code).toBe('command_not_editable');
});
it('reports a failed edit as unconfirmed, never as refused', async () => {
  const edit = vi.fn(() => {
    throw Error('PRIVATE_STORE_FAILURE');
  });
  const { app } = setup('cancelled', 'queued', 'reattaching', edit);
  const res = await request(app)
    .post('/api/sessions/known/codex-queue/waiting/edit')
    .send({ from: 'a', text: 'b' })
    .expect(500);
  expect(res.body).toMatchObject({ code: 'queued_edit_unconfirmed' });
  expect(JSON.stringify(res.body)).not.toContain('PRIVATE_STORE_FAILURE');
});
