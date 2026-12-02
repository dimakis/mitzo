// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { CollaborationApiClient } from '@mitzo/client';
import { createChatDraft, saveChatDraft } from '../../lib/chat-drafts';
import { sharedConversationView } from '../../../../tests/fixtures/symposium-shared-conversation-data';
import { useConversationSending } from '../useConversationSending';

// Regression: a retained send request polls check() every 2 s. Each tick used
// the foreground refresh, which toggled the conversation's loading state and
// flashed "Refreshing…" in the Symposium header, shifting the layout.
let polls: { callback: () => void; timeout?: number }[];
beforeEach(() => {
  polls = [];
  const setInterval = window.setInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout && timeout < 100)
      return setInterval(callback, timeout) as unknown as NodeJS.Timeout;
    polls.push({ callback: callback as () => void, timeout });
    return polls.length as unknown as NodeJS.Timeout;
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

async function retainedRequest() {
  const view = sharedConversationView(),
    draft = createChatDraft();
  saveChatDraft({ ...draft, text: 'Keep draft' });
  const api = new CollaborationApiClient(vi.fn());
  vi.spyOn(api, 'recipientReadiness').mockImplementation(async (_group, sessionId) => ({
    collaborationId: view.collaborationId,
    sessionId,
    membershipRevision: view.membershipRevision,
    policySequence: view.policySequence,
    ready: true,
    reason: null,
  }));
  const observeSend = vi
    .spyOn(api, 'observeSend')
    .mockResolvedValue({ message: null, terminal: false });
  vi.spyOn(api, 'send').mockRejectedValue(Error('Acknowledgement lost'));
  const refresh = vi.fn(async () => view);
  const observe = vi.fn(async () => view);
  const options = {
    api,
    view,
    draftId: draft.id,
    authScope: 'login',
    getVerifiedAuthScope: () => 'login',
    responders: { kind: 'selected' as const, sessionIds: ['architect'] },
    refresh,
    observe,
  };
  const h = renderHook(() => useConversationSending(options));
  await waitFor(() => expect(h.result.current.disabledReason).toBeUndefined());
  await act(async () => {
    expect(await h.result.current.send('Uncertain prompt')).toBe(false);
  });
  await waitFor(() => expect(polls.some((poll) => poll.timeout === 2000)).toBe(true));
  return { h, refresh, observe, observeSend };
}

async function tick(count: number) {
  for (let i = 0; i < count; i++)
    await act(async () => {
      for (const poll of polls.filter((p) => p.timeout === 2000)) poll.callback();
    });
}

it('polls a retained request with background observation, never a visible refresh', async () => {
  const { refresh, observe, observeSend } = await retainedRequest();
  refresh.mockClear();
  observe.mockClear();
  observeSend.mockClear();
  // Five 2 s ticks: ten seconds of an uncertain request awaiting settlement.
  await tick(5);
  await waitFor(() => expect(observeSend).toHaveBeenCalledTimes(5));
  expect(refresh).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledTimes(5);
});

it('keeps the explicit original-request check as a visible refresh', async () => {
  const { h, refresh, observe } = await retainedRequest();
  refresh.mockClear();
  observe.mockClear();
  await act(async () => {
    await h.result.current.check(true);
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(observe).not.toHaveBeenCalled();
});
