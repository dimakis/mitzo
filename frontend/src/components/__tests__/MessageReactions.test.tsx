// @vitest-environment jsdom
import { useContext, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageActionsContext } from '../../lib/message-actions-context';
import { MessageActions } from '../MessageActions';
import type { MessageReaction, ReactionChange } from '../../lib/message-reactions';

const apiFetch = vi.fn();
vi.mock('../../lib/api-fetch', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
const { useMessageReactions, useMessageViews } = await import('../../lib/message-reactions');

const message = { messageId: 'a1', role: 'assistant' as const, text: 'Answer', timestamp: 1 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => apiFetch.mockReset());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
const levels = () => within(screen.getByRole('group', { name: 'React to this message' }));

it('keeps initial focus on Reply and the reactions outside the menu', () => {
  render(<Harness onReact={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Message actions' }));
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Reply' }));
  const menu = screen.getByRole('menu', { name: 'Message actions' });
  expect(within(menu).queryByRole('button', { name: 'Very good' })).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  expect(document.activeElement?.getAttribute('role')).toBe('menuitem');
});

it('offers exactly four levels; tapping the active one removes it', () => {
  const onReact = vi.fn();
  render(<Harness onReact={onReact} />);
  fireEvent.click(screen.getByRole('button', { name: 'Message actions' }));
  expect(
    levels()
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label')),
  ).toEqual(['Very good', 'Good', "Don't like it", 'Very bad']);
  fireEvent.click(levels().getByRole('button', { name: 'Very good' }));
  expect(onReact).toHaveBeenLastCalledWith({ level: 2 });
  fireEvent.click(levels().getByRole('button', { name: 'Good' }));
  expect(onReact).toHaveBeenLastCalledWith({ level: 1 });
  expect(screen.queryByLabelText('Why (optional, one line)')).toBeNull();
  fireEvent.click(levels().getByRole('button', { name: 'Good' }));
  expect(onReact).toHaveBeenLastCalledWith(null);
  expect(screen.getByRole('button', { name: 'Message actions' })).toBeDefined();
});

it('adds tags and a one-line why, now or later, and keeps the ⋯ affordance', () => {
  const onReact = vi.fn();
  render(<Harness onReact={onReact} />);
  fireEvent.click(screen.getByRole('button', { name: 'Message actions' }));
  fireEvent.click(levels().getByRole('button', { name: 'Very bad' }));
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
  const trigger = screen.getByRole('button', { name: 'Message actions, reacted Very bad' });
  expect(trigger.querySelector('svg')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(screen.getByRole('button', { name: 'Wrong', pressed: true })).toBeDefined();
  expect((screen.getByLabelText('Why (optional, one line)') as HTMLInputElement).value).toBe(
    'ignored the brief',
  );
});

it('reverts only the latest refused change and keeps the server’s final state', async () => {
  let failFirst!: (r: Response) => void;
  apiFetch
    .mockResolvedValueOnce(json({ reactions: {} }))
    .mockReturnValueOnce(new Promise<Response>((resolve) => (failFirst = resolve)))
    .mockResolvedValueOnce(json({ current: { level: 2, tags: [], why: null } }))
    .mockResolvedValueOnce(json({}, 503));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { result } = renderHook(() => useMessageReactions('c1'));
  await act(async () => {});
  let first!: Promise<void>, second!: Promise<void>;
  act(() => {
    first = result.current.react('a1', { level: 1 });
    second = result.current.react('a1', { level: 2 });
  });
  expect(result.current.reactions.a1.level).toBe(2);
  await act(async () => {
    failFirst(json({}, 503));
    await first;
    await second;
  });
  // The earlier 👍 failed after ❤️ was queued; ❤️ is what the server holds.
  expect(result.current.reactions.a1.level).toBe(2);
  expect(result.current.failed).toBeNull();
  expect(apiFetch.mock.calls.map((c) => c[1]?.method ?? 'GET')).toEqual(['GET', 'PUT', 'PUT']);
  await act(() => result.current.react('a1', null));
  expect(result.current.reactions.a1.level).toBe(2);
  expect(result.current.failed).toBe('a1');
  expect(warn).toHaveBeenCalledWith(
    '[mitzo] Reaction not saved',
    expect.objectContaining({ code: 'reaction_save_failed', messageId: 'a1' }),
  );
});

it('keeps a change made while the chat’s reactions are loading', async () => {
  let load!: (r: Response) => void;
  apiFetch
    .mockReturnValueOnce(new Promise<Response>((resolve) => (load = resolve)))
    .mockResolvedValueOnce(json({ current: { level: -1, tags: [], why: null } }));
  const { result } = renderHook(() => useMessageReactions('c1'));
  let saving!: Promise<void>;
  act(() => {
    saving = result.current.react('a1', { level: -1 });
  });
  await act(async () => {
    load(
      json({
        reactions: { a1: { level: 2, tags: [], why: null }, a2: { level: 1, tags: [], why: null } },
      }),
    );
  });
  expect(result.current.reactions.a1.level).toBe(-1);
  expect(result.current.reactions.a2.level).toBe(1);
  await act(() => saving);
  expect(result.current.loadState).toBe('ready');
});

it('keeps a save or clear that settled before the load returned', async () => {
  let load!: (r: Response) => void;
  apiFetch
    .mockReturnValueOnce(new Promise<Response>((resolve) => (load = resolve)))
    .mockResolvedValueOnce(json({ current: { level: 1, tags: [], why: null } }))
    .mockResolvedValueOnce(json({ current: null }));
  const { result } = renderHook(() => useMessageReactions('c1'));
  await act(() => result.current.react('a1', { level: 1 }));
  await act(() => result.current.react('a2', null));
  await act(async () => {
    load(
      json({
        reactions: {
          a1: { level: -2, tags: [], why: null },
          a2: { level: 2, tags: [], why: null },
          a3: { level: 2, tags: [], why: null },
        },
      }),
    );
  });
  expect(result.current.reactions).toEqual({
    a1: { level: 1, tags: [], why: null },
    a3: { level: 2, tags: [], why: null },
  });
});

it('lets the load decide a message whose only change was refused', async () => {
  let load!: (r: Response) => void;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  apiFetch
    .mockReturnValueOnce(new Promise<Response>((resolve) => (load = resolve)))
    .mockResolvedValueOnce(json({}, 503));
  const { result } = renderHook(() => useMessageReactions('c1'));
  await act(() => result.current.react('a1', { level: 1 }));
  await act(async () => {
    load(json({ reactions: { a1: { level: -1, tags: [], why: null } } }));
  });
  expect(result.current.reactions.a1.level).toBe(-1);
});

it('saves over remote HTTP, where randomUUID does not exist', async () => {
  const original = crypto.randomUUID;
  Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
  try {
    apiFetch
      .mockResolvedValueOnce(json({ reactions: {} }))
      .mockResolvedValueOnce(json({ current: { level: 2, tags: [], why: null } }));
    const { result } = renderHook(() => useMessageReactions('c1'));
    await act(async () => {});
    await act(() => result.current.react('a1', { level: 2 }));
    expect(result.current.failed).toBeNull();
    expect(JSON.parse(apiFetch.mock.calls[1][1].body).requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  } finally {
    Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
  }
});

it('reaches and activates a reaction from the keyboard', async () => {
  const user = userEvent.setup();
  const onReact = vi.fn();
  render(<Harness onReact={onReact} />);
  await user.click(screen.getByRole('button', { name: 'Message actions' }));
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Reply' }));
  await user.tab({ shift: true });
  expect(screen.getByRole('menu', { name: 'Message actions' })).toBeDefined();
  expect(document.activeElement).toBe(levels().getByRole('button', { name: 'Very bad' }));
  await user.keyboard('{Enter}');
  expect(onReact).toHaveBeenLastCalledWith({ level: -2 });
  // Tabbing back past the reactions and the items leaves the panel and closes it.
  for (let i = 0; i < 20 && screen.queryByRole('menu'); i += 1) await user.tab();
  expect(screen.queryByRole('menu')).toBeNull();
});

function stubObserver() {
  const observed: Element[] = [];
  let notify: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe(element: Element) {
        observed.push(element);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  return { observed, notify: (entries: Parameters<typeof notify>[0]) => notify(entries) };
}

it('observes messages registered before the observer exists and batches first views', async () => {
  vi.useFakeTimers();
  apiFetch.mockResolvedValue(json({ recorded: 2 }));
  const io = stubObserver();
  const { result, rerender } = renderHook(({ id }) => useMessageViews(id), {
    initialProps: { id: undefined as string | undefined },
  });
  const [one, two] = [document.createElement('div'), document.createElement('div')];
  const observe = result.current;
  observe(one, 'a1');
  observe(two, 'a2');
  rerender({ id: 'c1' });
  expect(result.current).toBe(observe);
  expect(io.observed).toEqual([one, two]);
  io.notify([
    { target: one, isIntersecting: true },
    { target: two, isIntersecting: true },
  ]);
  io.notify([{ target: one, isIntersecting: true }]);
  expect(apiFetch).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTime(3000));
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(apiFetch.mock.calls[0][0]).toBe('/api/message-reactions/c1/views');
  expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ messageIds: ['a1', 'a2'] });
});

it('sends every pending view when the page is hidden', async () => {
  apiFetch.mockResolvedValue(json({ recorded: 100 }));
  const io = stubObserver();
  const { result } = renderHook(() => useMessageViews('c1'));
  const elements = Array.from({ length: 150 }, (_, i) => {
    const element = document.createElement('div');
    result.current(element, `m${i}`);
    return element;
  });
  io.notify(elements.map((target) => ({ target, isIntersecting: true })));
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(apiFetch.mock.calls.map(([, init]) => JSON.parse(init.body).messageIds.length)).toEqual([
    100, 50,
  ]);
});
