import { expect, it, vi } from 'vitest';
import { MitzoApiClient } from '../api-client.js';

it('reads the bundled build status and rejects a failed or malformed reply', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'behind', server: '7b1b01f2a1c3' })),
    );
  const api = new MitzoApiClient(fetch);
  const signal = new AbortController().signal;
  expect(await api.getClientBuildStatus('6c34e38e', signal)).toEqual({
    status: 'behind',
    server: '7b1b01f2a1c3',
  });
  expect(fetch).toHaveBeenCalledWith('/api/version/client?sha=6c34e38e', {
    credentials: 'include',
    signal,
  });
  fetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
  await expect(api.getClientBuildStatus('6c34e38e')).rejects.toThrow('API 401');
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'older', server: 'x' })));
  await expect(api.getClientBuildStatus('6c34e38e')).rejects.toThrow('build status');
});
