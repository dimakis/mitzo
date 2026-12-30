import { expect, it, vi } from 'vitest';
import { ServerQueueApiClient } from '../server-queue-api.js';

const setup = (body: unknown, status = 200) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  return { fetch, api: new ServerQueueApiClient(fetch) };
};

it('reads the prompts a conversation still holds', async () => {
  const { api, fetch } = setup({ queued: [{ id: 'next', preview: 'Next' }], hasMore: false });
  expect(await api.held('chat/1')).toEqual(new Set(['next']));
  expect(fetch).toHaveBeenCalledWith('/api/sessions/chat%2F1/codex-queue', { signal: undefined });
});

it('does not settle absence from a partial list, and throws when the read is refused', async () => {
  expect(await setup({ queued: [{ id: 'next' }], hasMore: true }).api.held('chat')).toBeUndefined();
  await expect(setup({}, 503).api.held('chat')).rejects.toThrow('Queue read refused (503)');
});

it('cancels a held prompt', async () => {
  const { api, fetch } = setup({ ok: true });
  expect(await api.cancel('chat', 'a/b')).toBe('cancelled');
  expect(fetch).toHaveBeenCalledWith('/api/sessions/chat/codex-queue/a%2Fb/cancel', {
    method: 'POST',
    signal: undefined,
  });
});

it('tells a prompt that left the queue from every other refusal', async () => {
  expect(await setup({ code: 'command_not_queued' }, 409).api.cancel('chat', 'next')).toBe(
    'not_queued',
  );
  await expect(setup({ error: 'Other' }, 409).api.cancel('chat', 'next')).rejects.toThrow(
    'Cancel refused (409)',
  );
  await expect(setup(null, 404).api.cancel('chat', 'next')).rejects.toThrow('Cancel refused (404)');
});
