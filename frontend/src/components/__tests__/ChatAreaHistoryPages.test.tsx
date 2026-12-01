// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { ChatArea } from '../ChatArea';
import type { FinishedMessage } from '../../types/chat';

vi.mock('../MessageBubble', () => ({
  UserBubble: ({ text }: { text?: string }) => <div data-testid="user-bubble">{text}</div>,
  TextBubble: ({ content }: { content: string }) => <div data-testid="text-bubble">{content}</div>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = {
  current: null,
  running: false,
  permission: null,
  onPermissionRespond: vi.fn(),
};
const row = (id: string, startedSeq: number, extra: Partial<FinishedMessage> = {}) =>
  ({
    messageId: id,
    role: 'assistant',
    startedSeq,
    blocks: [{ blockId: `${id}-b`, blockType: 'text', content: `text ${id}` }],
    ...extra,
  }) as FinishedMessage;

it('offers earlier messages, loads them when reached and keeps a failure visible with retry', () => {
  let reach: (() => void) | undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private fire: () => void;
      constructor(callback: IntersectionObserverCallback) {
        this.fire = () =>
          callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never);
      }
      observe() {
        reach = this.fire;
      }
      disconnect() {
        if (reach === this.fire) reach = undefined;
      }
    },
  );
  const onLoad = vi.fn();
  const { rerender } = render(
    <ChatArea
      {...base}
      messages={[row('a', 5)]}
      earlierMessages={{ loading: false, error: null, onLoad }}
    />,
  );
  act(() => reach?.());
  expect(onLoad).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
  expect(onLoad).toHaveBeenCalledTimes(2);

  rerender(
    <ChatArea
      {...base}
      messages={[row('a', 5)]}
      earlierMessages={{ loading: true, error: null, onLoad }}
    />,
  );
  expect(
    (screen.getByRole('button', { name: 'Loading earlier messages…' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  rerender(
    <ChatArea
      {...base}
      messages={[row('a', 5)]}
      earlierMessages={{ loading: false, error: 'Could not load earlier messages.', onLoad }}
    />,
  );
  expect(screen.getByRole('alert').textContent).toBe('Could not load earlier messages.');
  // A failure is never retried automatically, only on request.
  act(() => reach?.());
  expect(onLoad).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: /Retry earlier messages/ }));
  expect(onLoad).toHaveBeenCalledTimes(3);
});

it('keeps the reader on the same content when an older page is prepended', () => {
  const scrollRef = createRef<HTMLDivElement>();
  let height = 1000;
  const { rerender } = render(
    <ChatArea {...base} scrollRef={scrollRef} messages={[row('c', 10), row('d', 20)]} />,
  );
  const el = scrollRef.current!;
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
  // The reader scrolls to the top, away from the live bottom.
  el.scrollTop = 0;
  fireEvent.scroll(el);
  height = 1600;
  rerender(
    <ChatArea
      {...base}
      scrollRef={scrollRef}
      messages={[row('a', 2), row('b', 6), row('c', 10), row('d', 20)]}
    />,
  );
  expect(el.scrollTop).toBe(600);
});

it('resolves a reply quote from an original outside the loaded page', () => {
  render(
    <ChatArea
      {...base}
      messages={[row('reply', 20, { replyToMessageId: 'question' })]}
      replyOriginals={[
        {
          messageId: 'question',
          role: 'user',
          startedSeq: 2,
          blocks: [{ blockId: 'q', blockType: 'text', content: 'Original question' }],
        } as FinishedMessage,
      ]}
    />,
  );
  expect(screen.queryByText('Original message unavailable')).toBeNull();
  expect(screen.getByText(/Original question/)).toBeTruthy();
});

it('holds a compaction marker for an unloaded message until its page loads', () => {
  const compaction = {
    id: 'compaction-1',
    phase: 'completed',
    afterMessageId: 'old',
    turnIndex: 3,
  } as never;
  const { rerender } = render(
    <ChatArea
      {...base}
      messages={[row('new', 20)]}
      compactions={[compaction]}
      earlierMessages={{ loading: false, error: null, onLoad: vi.fn() }}
    />,
  );
  expect(document.querySelector('[data-compaction-id="compaction-1"]')).toBeNull();
  rerender(
    <ChatArea {...base} messages={[row('old', 2), row('new', 20)]} compactions={[compaction]} />,
  );
  expect(document.querySelector('[data-compaction-id="compaction-1"]')).not.toBeNull();
  expect(screen.queryByText('Transcript position unavailable')).toBeNull();
});
