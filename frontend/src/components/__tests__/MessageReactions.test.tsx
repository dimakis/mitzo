// @vitest-environment jsdom
import { useContext, useState } from 'react';
import { MessageActionsContext } from '../../lib/message-actions-context';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MessageActions } from '../MessageActions';
import type { MessageReaction, ReactionChange } from '../../lib/message-reactions';

const apiFetch = vi.fn();
vi.mock('../../lib/api-fetch', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const { useMessageReactions, useMessageViews } = await import('../../lib/message-reactions');

const message = { messageId: 'a1', role: 'assistant' as const, text: 'Answer', timestamp: 1 };
beforeEach(() => apiFetch.mockReset());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Footer() {
  return <>{useContext(MessageActionsContext)}</>;
}
function Harness({ onReact }: { onReact: (change: ReactionChange) => void }) {
  const [current, setCurrent] = useState<MessageReaction | undefined>();
  return (
    <MessageActions
      message={message}
      onReply={() => {}}
      reaction={{
        current,
        onReact: (change) => {
          onReact(change);
          setCurrent(change ? { tags: [], why: null, ...change } : undefined);
        },
      }}
    >
      <p>Answer</p>
      <Footer />
    </MessageActions>
  );
}
const openMenu = () =>
  fireEvent.contextMenu(screen.getByText('Answer'), { clientX: 10, clientY: 10 });

it('offers exactly four levels; tapping the active one removes it', () => {
  const onReact = vi.fn();
  render(<Harness onReact={onReact} />);
  openMenu();
  const levels = screen.getAllByRole('menuitemradio');
  expect(levels.map((b) => b.getAttribute('aria-label'))).toEqual([
    'Very good',
    'Good',
    "Don't like it",
    'Very bad',
  ]);
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Very good' }));
  expect(onReact).toHaveBeenLastCalledWith({ level: 2 });
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Good' }));
  expect(onReact).toHaveBeenLastCalledWith({ level: 1 });
  expect(screen.queryByLabelText('Why (optional, one line)')).toBeNull();
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Good' }));
  expect(onReact).toHaveBeenLastCalledWith(null);
  expect(screen.getByRole('button', { name: 'Message actions' })).toBeDefined();
});

it('lets a negative reaction add optional tags and a one-line why', () => {
  const onReact = vi.fn();
  render(<Harness onReact={onReact} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Very bad' }));
  expect(onReact).toHaveBeenLastCalledWith({ level: -2 });
  fireEvent.click(screen.getByRole('button', { name: 'Wrong' }));
  fireEvent.change(screen.getByLabelText('Why (optional, one line)'), {
    target: { value: 'ignored the brief' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(onReact).toHaveBeenLastCalledWith({
    level: -2,
    tags: ['wrong'],
    why: 'ignored the brief',
  });
  expect(screen.getByRole('button', { name: 'Message actions, reacted Very bad' })).toBeDefined();
});

it('reverts an optimistic reaction the server refused', async () => {
  apiFetch
    .mockResolvedValueOnce(new Response(JSON.stringify({ reactions: {} }), { status: 200 }))
    .mockResolvedValueOnce(new Response('{}', { status: 503 }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { result } = renderHook(() => useMessageReactions('c1'));
  await act(async () => {});
  await act(() => result.current.react('a1', { level: 2 }));
  expect(result.current.reactions).toEqual({});
  expect(result.current.failed).toBe('a1');
  expect(warn).toHaveBeenCalledWith(
    '[mitzo] Reaction not saved',
    expect.objectContaining({ code: 'reaction_save_failed', messageId: 'a1' }),
  );
  const [url, init] = apiFetch.mock.calls[1];
  expect(url).toBe('/api/message-reactions/c1/a1');
  expect(JSON.parse(init.body)).toMatchObject({ level: 2, requestId: expect.any(String) });
});

it('records each first view once, batched into one request', async () => {
  vi.useFakeTimers();
  apiFetch.mockResolvedValue(new Response('{"recorded":2}', { status: 200 }));
  let notify: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { result } = renderHook(() => useMessageViews('c1'));
  const [one, two] = [document.createElement('div'), document.createElement('div')];
  result.current(one, 'a1');
  result.current(two, 'a2');
  notify([
    { target: one, isIntersecting: true },
    { target: two, isIntersecting: true },
  ]);
  notify([{ target: one, isIntersecting: true }]);
  expect(apiFetch).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTime(3000));
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(apiFetch.mock.calls[0][0]).toBe('/api/message-reactions/c1/views');
  expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ messageIds: ['a1', 'a2'] });
  vi.unstubAllGlobals();
});
