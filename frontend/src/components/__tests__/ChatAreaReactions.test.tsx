// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FinishedMessage, StreamingBlock } from '../../types/chat';

const apiFetch = vi.fn();
vi.mock('../../lib/api-fetch', async (original) => ({
  ...(await original<typeof import('../../lib/api-fetch')>()),
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock('../MessageBubble', () => ({
  UserBubble: ({ text }: { text?: string }) => <div>{text}</div>,
  TextBubble: ({ content }: { content: string }) => <div>{content}</div>,
}));
const { ChatArea } = await import('../ChatArea');

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const assistant: FinishedMessage = {
  messageId: 'a1',
  role: 'assistant',
  blocks: [{ blockId: 'b1', blockType: 'text', content: 'Agent answer' }],
};
const user: FinishedMessage = {
  messageId: 'u1',
  role: 'user',
  blocks: [{ blockId: 'b2', blockType: 'text', content: 'My request' }],
};
const props = {
  current: null,
  running: false,
  permission: null,
  onPermissionRespond: vi.fn(),
  onReply: vi.fn(),
};
const menuFor = (text: string) => {
  fireEvent.contextMenu(screen.getByText(text), { clientX: 10, clientY: 10 });
  return screen.queryByRole('group', { name: 'React to this message' });
};

const reactionCalls = () =>
  apiFetch.mock.calls.filter(([url]) => String(url).includes('message-reactions'));
beforeEach(() => {
  apiFetch.mockReset();
  Element.prototype.scrollTo = () => {};
});
afterEach(() => cleanup());

it('offers reactions only on completed agent messages of an ordinary chat', async () => {
  apiFetch.mockImplementation(() => json({ reactions: {} }));
  render(<ChatArea {...props} sessionId="c1" messages={[user, assistant]} />);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/message-reactions/c1', expect.anything()),
  );
  expect(menuFor('Agent answer')).not.toBeNull();
  expect(screen.getByRole('menuitem', { name: 'Reply' })).toBeDefined();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(menuFor('My request')).toBeNull();
});

it('gives streaming, symposium and multi-source messages no reactions or views', () => {
  apiFetch.mockImplementation(() => json({ reactions: {} }));
  const stream = {
    messageId: 's1',
    blocks: new Map<string, StreamingBlock>([
      ['t', { blockId: 't', blockType: 'text', content: 'Still typing', done: false }],
    ]),
    blockOrder: ['t'],
  };
  const { unmount } = render(<ChatArea {...props} sessionId="c1" messages={[]} current={stream} />);
  expect(menuFor('Still typing')).toBeNull();
  unmount();
  apiFetch.mockClear();
  render(
    <ChatArea {...props} sessionId="c1" messageSessionId={() => 'other'} messages={[assistant]} />,
  );
  expect(menuFor('Agent answer')).toBeNull();
  expect(reactionCalls()).toEqual([]);
});

it('shows a refused save and an unreadable chat to the operator', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  apiFetch.mockImplementation((_url: string, init?: RequestInit) =>
    init?.method === 'PUT' ? json({}, 503) : json({ reactions: {} }),
  );
  const { unmount } = render(<ChatArea {...props} sessionId="c1" messages={[assistant]} />);
  await waitFor(() => expect(reactionCalls()).toHaveLength(1));
  const picker = menuFor('Agent answer')!;
  fireEvent.click(within(picker).getByRole('button', { name: 'Very good' }));
  expect(await screen.findByText('Reaction not saved. Try again.')).toBeDefined();
  expect(
    within(picker).getByRole('button', { name: 'Very good' }).getAttribute('aria-pressed'),
  ).toBe('false');
  unmount();
  apiFetch.mockImplementation(() => json({}, 503));
  render(<ChatArea {...props} sessionId="c2" messages={[assistant]} />);
  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith('[mitzo] Reactions not loaded', expect.anything()),
  );
  fireEvent.contextMenu(screen.getByText('Agent answer'), { clientX: 10, clientY: 10 });
  expect(screen.getByText('Reactions unavailable.')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Very good' })).toBeNull();
  apiFetch.mockImplementation(() => json({ reactions: { a1: { level: 1, tags: [], why: null } } }));
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Good', pressed: true })).toBeDefined();
});
