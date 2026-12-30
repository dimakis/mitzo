import { expect, it, vi } from 'vitest';
import { PrWatchCoverageApiClient } from '../pr-watch-coverage-api.js';

const card = {
  version: 1,
  id: '0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b',
  repository: 'dimakis/mitzo-core',
  conversationId: 'chat',
  conversationTitle: null,
  headSha: 'a'.repeat(40),
  connectionId: 'conn',
  connectionRevision: 2,
  connectionLabel: 'GitHub read-only',
  connectionIdentity: 'dimakis',
  state: 'pending',
  failure: null,
  requestedAt: 1,
  expiresAt: 2,
  decidedAt: null,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

it('lists validated cards and treats a server without PR Watch as having none', async () => {
  const fetch = vi.fn(async () => json({ requests: [card] }));
  const api = new PrWatchCoverageApiClient(fetch);
  expect(await api.list()).toEqual([card]);
  expect(fetch).toHaveBeenCalledWith(
    '/api/pr-monitor/coverage',
    expect.objectContaining({ credentials: 'include' }),
  );
  fetch.mockResolvedValueOnce(json({}, 503));
  expect(await api.list()).toEqual([]);
  fetch.mockResolvedValueOnce(json({}, 404));
  expect(await api.list()).toEqual([]);
  fetch.mockResolvedValueOnce(json({}, 500));
  await expect(api.list()).rejects.toThrow('could not be loaded');
  // A malformed card is refused rather than rendered.
  fetch.mockResolvedValueOnce(json({ requests: [{ ...card, state: 'merged' }] }));
  await expect(api.list()).rejects.toThrow();
});

it('sends one decision with the manage intent and the step-up, and returns refusals as data', async () => {
  const fetch = vi.fn(async () => json({ request: { ...card, state: 'approved' } }));
  const api = new PrWatchCoverageApiClient(fetch);
  expect(await api.decide(card.id, 'approve', undefined, 'fresh')).toEqual({ ok: true });
  expect(fetch).toHaveBeenCalledWith(
    `/api/pr-monitor/coverage/${card.id}/approve`,
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'X-Mitzo-Access-Intent': 'manage-grants' }),
      body: JSON.stringify({ csrf: 'fresh' }),
    }),
  );
  // A missing or lapsed step-up asks the caller to confirm identity.
  fetch.mockResolvedValueOnce(json({ error: 'Recent reauthorization required' }, 403));
  expect(await api.decide(card.id, 'approve')).toMatchObject({ ok: false, reauthorize: true });
  fetch.mockResolvedValueOnce(json({ code: 'reauthorization_required', error: 'Again.' }, 403));
  expect(await api.decide(card.id, 'approve')).toMatchObject({ ok: false, reauthorize: true });
  fetch.mockResolvedValueOnce(json({ code: 'coverage_request_expired', error: 'Expired.' }, 410));
  expect(await api.decide(card.id, 'decline')).toEqual({
    ok: false,
    message: 'Expired.',
    reauthorize: false,
  });
  fetch.mockResolvedValueOnce(new Response('oops', { status: 500 }));
  expect(await api.decide(card.id, 'approve')).toMatchObject({
    ok: false,
    message: expect.stringContaining('not recorded'),
  });
  fetch.mockRejectedValueOnce(Error('offline'));
  expect(await api.decide(card.id, 'approve')).toMatchObject({
    ok: false,
    message: expect.stringContaining('may have applied'),
  });
  expect(fetch).toHaveBeenCalledTimes(6);
});
