import { expect, it, vi } from 'vitest';
import { NeedsYouDismissalApiClient } from '../needs-you-dismissal-api.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

it('dismisses and restores through the hide-only routes, reporting refusals and lost replies', async () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json({ ok: true }));
  const api = new NeedsYouDismissalApiClient(fetch);
  const item = { itemId: 'permission:p1', fingerprint: 'row:00ff', title: 'Run tests?' };
  expect(await api.dismiss({ ...item, title: 'q'.repeat(2000) })).toEqual({ ok: true });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).title).toHaveLength(240);
  fetch.mockClear();
  expect(await api.dismiss(item)).toEqual({ ok: true });
  expect(fetch.mock.calls[0]![0]).toBe('/api/notifications/needs-you/dismiss');
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual(item);
  expect(await api.restore('permission:p1')).toEqual({ ok: true });
  expect(fetch.mock.calls[1]![0]).toBe('/api/notifications/needs-you/restore');
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ itemId: 'permission:p1' });
  // No call ever reaches a respond route.
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/respond'))).toBe(false);

  fetch.mockResolvedValueOnce(json({ code: 'not_found' }, 404));
  expect(await api.dismiss(item)).toEqual({ ok: false, status: 404 });
  fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  expect(await api.restore('permission:p1')).toEqual({ ok: false, status: 0 });
});

it('lists validated dismissed items and fails on a refused list', async () => {
  const items = [{ itemId: 'orphaned-prs:cos:w1', title: 'Worker offline', dismissedAt: 5 }];
  const api = new NeedsYouDismissalApiClient(vi.fn(async () => json({ items })));
  expect(await api.list()).toEqual(items);
  const refused = new NeedsYouDismissalApiClient(vi.fn(async () => json({}, 401)));
  await expect(refused.list()).rejects.toThrow('http_401');
});
