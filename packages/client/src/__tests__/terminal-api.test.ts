import { expect, it, vi } from 'vitest';
import { MitzoApiClient } from '../api-client.js';

it('reads exact terminal text and rejects a failed or malformed capture', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ text: '❯ ls\nREADME.md', truncated: true })),
    );
  const api = new MitzoApiClient(fetch);
  const signal = new AbortController().signal;
  expect(await api.getTerminalText('term/a b', signal)).toEqual({
    text: '❯ ls\nREADME.md',
    truncated: true,
  });
  expect(fetch).toHaveBeenCalledWith('/api/terminals/term%2Fa%20b/text', {
    credentials: 'include',
    signal,
  });
  fetch.mockResolvedValueOnce(
    new Response('{"error":"Terminal output unavailable"}', { status: 409 }),
  );
  await expect(api.getTerminalText('term-a')).rejects.toThrow('API 409');
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ text: 42 })));
  await expect(api.getTerminalText('term-a')).rejects.toThrow('Invalid terminal output');
});

it('lists recent chat choices from paged or legacy responses, keeping untitled chats', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sessions: [{ id: 'a', summary: 'Deploy' }, { id: 'b', summary: null }, { summary: 'x' }],
          hasMore: true,
        }),
      ),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 'c', summary: 'Legacy' }])))
    .mockResolvedValueOnce(new Response(JSON.stringify({ unexpected: true })));
  const api = new MitzoApiClient(fetch);
  expect(await api.listSessionChoices()).toEqual([
    { id: 'a', summary: 'Deploy' },
    { id: 'b', summary: '' },
  ]);
  expect(await api.listSessionChoices()).toEqual([{ id: 'c', summary: 'Legacy' }]);
  await expect(api.listSessionChoices()).rejects.toThrow('Invalid sessions response');
});
