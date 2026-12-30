import { describe, expect, it, vi } from 'vitest';
import { MessageReactionsApiClient } from '../message-reactions-api.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('MessageReactionsApiClient', () => {
  it('loads, saves and clears one chat’s reactions through encoded routes', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ reactions: { m1: { level: 2, tags: [], why: null } } }))
      .mockResolvedValueOnce(
        json({ event: {}, current: { level: -1, tags: ['wrong'], why: 'off' } }),
      )
      .mockResolvedValueOnce(json({ event: {}, current: null }));
    const api = new MessageReactionsApiClient(fetch);
    expect(await api.load('c 1')).toEqual({ m1: { level: 2, tags: [], why: null } });
    expect(fetch.mock.calls[0][0]).toBe('/api/message-reactions/c%201');
    expect(await api.react('c1', 'm/1', { level: -1, tags: ['wrong'], why: 'off' }, 'r1')).toEqual({
      level: -1,
      tags: ['wrong'],
      why: 'off',
    });
    expect(fetch.mock.calls[1][0]).toBe('/api/message-reactions/c1/m%2F1');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      requestId: 'r1',
      level: -1,
      tags: ['wrong'],
      why: 'off',
    });
    expect(await api.react('c1', 'm1', null, 'r2')).toBeNull();
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ requestId: 'r2', level: null });
  });

  it('reports refusals instead of returning an empty or saved state', async () => {
    const api = new MessageReactionsApiClient(vi.fn().mockResolvedValue(json({}, 503)));
    await expect(api.load('c1')).rejects.toThrow('HTTP 503');
    await expect(api.react('c1', 'm1', { level: 1 }, 'r1')).rejects.toThrow('HTTP 503');
    await expect(api.recordViews('c1', ['m1'])).rejects.toThrow('HTTP 503');
  });

  it('sends views in batches of at most 100 ids', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ recorded: 1 }));
    await new MessageReactionsApiClient(fetch).recordViews(
      'c1',
      Array.from({ length: 150 }, (_, i) => `m${i}`),
    );
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body).messageIds.length)).toEqual([
      100, 50,
    ]);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', keepalive: true });
  });
});
