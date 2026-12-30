import { expect, it, vi } from 'vitest';
import { ServerQueueApiClient } from '../server-queue-api.js';

const setup = (body: unknown, status = 200) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  return { fetch, api: new ServerQueueApiClient(fetch) };
};

it('reads the prompts a conversation still holds', async () => {
  const { api, fetch } = setup({
    queued: [
      { id: 'next', preview: 'Next', editable: true },
      { id: 'skill', preview: 'Skill' },
    ],
    hasMore: false,
  });
  expect(await api.held('chat/1')).toEqual(
    new Map([
      ['next', { editable: true }],
      ['skill', { editable: false }],
    ]),
  );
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

it('saves an edit against the wording it replaces', async () => {
  const { api, fetch } = setup({ ok: true });
  const change = { from: 'Run the checks', text: 'Run the tests' };
  expect(await api.edit('chat', 'a/b', change)).toBe('edited');
  expect(fetch).toHaveBeenCalledWith('/api/sessions/chat/codex-queue/a%2Fb/edit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
    signal: undefined,
  });
});

it.each([
  ['command_not_queued', 'not_queued'],
  ['command_changed', 'changed'],
  ['command_not_editable', 'not_editable'],
  ['queue_control_refused', 'not_authorized', 403],
])('reports a %s refusal as %s', async (code, outcome, status = 409) => {
  const change = { from: 'a', text: 'b' };
  expect(await setup({ code }, status as number).api.edit('chat', 'next', change)).toBe(outcome);
});

it('never reports an unknown refusal as settled', async () => {
  const change = { from: 'a', text: 'b' };
  await expect(
    setup({ code: 'queued_edit_unconfirmed' }, 500).api.edit('chat', 'next', change),
  ).rejects.toThrow('Edit refused (500)');
  await expect(setup(null, 404).api.edit('chat', 'next', change)).rejects.toThrow(
    'Edit refused (404)',
  );
});
