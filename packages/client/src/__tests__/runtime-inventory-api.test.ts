import { expect, it, vi } from 'vitest';
import { MitzoApiClient } from '../api-client.js';

it('reads the local inventory with workspace defaults and rejects a failed read', async () => {
  const inventory = { version: 1, accounts: [], targets: [], routes: [] };
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(inventory)));
  const api = new MitzoApiClient(fetch);
  const signal = new AbortController().signal;
  expect(await api.readLocalInventory(signal)).toEqual(inventory);
  expect(fetch).toHaveBeenCalledWith('/api/chat/runtime/capabilities?workspaceDefaults=1', {
    credentials: 'include',
    signal,
  });
  fetch.mockResolvedValueOnce(new Response('[]', { status: 503 }));
  await expect(api.readLocalInventory()).rejects.toThrow('API 503');
});
