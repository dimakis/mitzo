// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { CollaborationApiClient } from '@mitzo/client';
import { createChatDraft, saveChatDraft } from '../../lib/chat-drafts';
import { useConversationPresentation } from '../useConversationPresentation';
import { sharedConversationView } from '../../../../tests/fixtures/symposium-shared-conversation-data';

// Background observation (live-progress and retained-send polls) must not
// toggle loading or error state at the start of each read: those drive the
// Symposium header status, and toggling them every tick shifted the layout.
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

async function mounted() {
  const view = sharedConversationView();
  const draft = { ...createChatDraft(), text: 'Retain the draft' };
  saveChatDraft(draft);
  let failing = false;
  const fetch = vi.fn(async (url: string): Promise<Response> => {
    if (url.endsWith('/conversation'))
      return failing ? json({ error: 'Membership unavailable' }, 503) : json(view);
    throw new Error(`Unexpected UI transport: ${url}`);
  });
  const api = new CollaborationApiClient(fetch);
  const proof = () => 'login';
  const props = {
    collaborationId: view.collaborationId,
    api,
    authScope: 'login',
    getVerifiedAuthScope: proof,
    draftId: draft.id,
  };
  const seen: { loading: boolean; error: string | null }[] = [];
  const hook = renderHook(() => {
    const presentation = useConversationPresentation(props);
    seen.push({ loading: presentation.loading, error: presentation.error });
    return presentation;
  });
  await waitFor(() => expect(hook.result.current.projection).not.toBeNull());
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return {
    hook,
    fetch,
    seen,
    fail(value: boolean) {
      failing = value;
    },
  };
}

it('never toggles loading across repeated background observations', async () => {
  const { hook, fetch, seen } = await mounted();
  seen.length = 0;
  fetch.mockClear();
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await hook.result.current.observeTranscript();
    });
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(seen.every((sample) => !sample.loading && sample.error === null)).toBe(true);
});

it('joins concurrent background observations into one read', async () => {
  const { hook, fetch } = await mounted();
  fetch.mockClear();
  await act(async () => {
    const [first, second] = [
      hook.result.current.observeTranscript(),
      hook.result.current.observeTranscript(),
    ];
    expect(second).toBe(first);
    await first;
  });
  expect(fetch).toHaveBeenCalledOnce();
  // A settled observation does not suppress the next tick's fresh read.
  await act(async () => {
    await hook.result.current.observeTranscript();
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps a failed observation error until a later observation succeeds', async () => {
  const { hook, seen, fail, fetch } = await mounted();
  fail(true);
  await act(async () => {
    await hook.result.current.observeTranscript();
  });
  expect(hook.result.current.error).toBeTruthy();
  // Hold the next read open, as a real network round trip does.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const transport = fetch.getMockImplementation()!;
  fetch.mockImplementationOnce(async (url: string) => {
    await gate;
    return transport(url);
  });
  seen.length = 0;
  let observing!: Promise<unknown>;
  act(() => {
    observing = hook.result.current.observeTranscript();
  });
  await act(async () => {
    await Promise.resolve();
  });
  // While the read is in flight the last known error stays visible.
  expect(hook.result.current.error).toBeTruthy();
  await act(async () => {
    release();
    await observing;
  });
  // Still failing: the error never flickers to null and back between ticks.
  expect(seen.every((sample) => sample.error && !sample.loading)).toBe(true);
  fail(false);
  await act(async () => {
    await hook.result.current.observeTranscript();
  });
  expect(hook.result.current.error).toBeNull();
});
