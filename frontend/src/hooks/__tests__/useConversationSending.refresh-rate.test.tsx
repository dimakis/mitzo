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
// Captured polls get IDs far above jsdom's real timer IDs, and clearing them
// never reaches a real timer (such as waitFor's short pass-through interval).
const FAKE_TIMER_BASE = 1_000_000;
let polls: Map<number, { callback: () => void; timeout?: number }>;
beforeEach(() => {
  polls = new Map();
  let next = FAKE_TIMER_BASE;
  const setInterval = window.setInterval.bind(window);
  const clearInterval = window.clearInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation((callback, timeout) => {
    if (timeout && timeout < 100)
      return setInterval(callback, timeout) as unknown as NodeJS.Timeout;
    const id = ++next;
    polls.set(id, { callback: callback as () => void, timeout });
    return id as unknown as NodeJS.Timeout;
  });
  vi.spyOn(window, 'clearInterval').mockImplementation((id) => {
    const numeric = Number(id);
    if (numeric > FAKE_TIMER_BASE) polls.delete(numeric);
    else clearInterval(id as unknown as number);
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
  const sendPolls = () => [...polls.values()].filter((poll) => poll.timeout === 2000);
  await waitFor(() => expect(sendPolls()).toHaveLength(1));
  return { h, refresh, observe, observeSend, sendPolls };
}

async function tick(sendPolls: () => { callback: () => void }[], count: number) {
  for (let i = 0; i < count; i++)
    await act(async () => {
      for (const poll of sendPolls()) poll.callback();
    });
}

it('polls a retained request with background observation, never a visible refresh', async () => {
  const { refresh, observe, observeSend, sendPolls } = await retainedRequest();
  refresh.mockClear();
  observe.mockClear();
  observeSend.mockClear();
  // Five 2 s ticks: ten seconds of an uncertain request awaiting settlement.
  await tick(sendPolls, 5);
  await waitFor(() => expect(observeSend).toHaveBeenCalledTimes(5));
  expect(refresh).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledTimes(5);
});

it('renews with a fresh read, not a joined observation, once the request is terminal', async () => {
  const { refresh, observe, observeSend, sendPolls } = await retainedRequest();
  refresh.mockClear();
  observe.mockClear();
  // Terminal, then not yet confirmed: the journal is retained for the next tick.
  observeSend
    .mockResolvedValueOnce({ message: null, terminal: true })
    .mockResolvedValueOnce({ message: null, terminal: false });
  await tick(sendPolls, 1);
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(observe).not.toHaveBeenCalled();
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
