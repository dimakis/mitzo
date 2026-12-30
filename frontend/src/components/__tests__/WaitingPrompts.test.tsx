// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FinishedMessage } from '@mitzo/protocol';
import { messagesReducer, INITIAL_MESSAGES_STATE } from '@mitzo/client';
import type { MessagesAction } from '@mitzo/client';
import { apiFetch } from '../../lib/api-fetch';
import { useWaitingPrompts } from '../../hooks/useWaitingPrompts';
import { ChatArea } from '../ChatArea';
import { ChatInput } from '../ChatInput';

vi.mock('../../lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  apiFetch: vi.fn(),
}));
const store = vi.hoisted(() => ({ state: { queueRevision: 0 } as Record<string, unknown> }));
vi.mock('@mitzo/client/hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMitzoStore: (select: (state: Record<string, unknown>) => unknown) => select(store.state),
}));
vi.mock('../SlashPicker', () => ({ SlashPicker: () => null }));
vi.mock('../MicButton', () => ({ MicButton: () => null }));
vi.mock('../SessionResourcesDialog', () => ({ SessionResourcesDialog: () => null }));

/** The server's own queue; tests change it as turns start or prompts cancel. */
let held: string[];
let cancelStatus: number;
let cancelBody: object;
beforeEach(() => {
  Element.prototype.scrollTo = vi.fn();
  held = ['next'];
  cancelStatus = 200;
  cancelBody = {};
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith('/cancel')) {
      if (cancelStatus === 200) held = held.filter((id) => !path.includes(`/${id}/`));
      return new Response(JSON.stringify(cancelBody), { status: cancelStatus });
    }
    if (path.endsWith('/codex-queue'))
      return new Response(
        JSON.stringify({ queued: held.map((id) => ({ id, preview: id })), cancelledIds: [] }),
      );
    return new Response('[]');
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(apiFetch).mockReset();
  localStorage.clear();
});

const text = (messageId: string, content: string) => [
  { blockId: messageId, blockType: 'text' as const, content },
];
const user = (messageId: string, content: string, rest: Partial<FinishedMessage> = {}) =>
  ({ messageId, role: 'user', blocks: text(messageId, content), ...rest }) as FinishedMessage;
const first = user('first', 'First request', {
  startedSeq: 1,
  commandState: 'running',
  commandStateSeq: 2,
});
const waiting = user('next', 'Then run the checks', {
  startedSeq: 4,
  commandState: 'queued',
  commandStateSeq: 5,
  queuedBehindTurn: true,
});

function Chat({ messages, running = true }: { messages: FinishedMessage[]; running?: boolean }) {
  const prompts = useWaitingPrompts('chat', messages);
  return (
    <>
      <div data-testid="transcript">
        <ChatArea
          messages={prompts.transcript}
          current={null}
          running={running}
          permission={null}
          onPermissionRespond={vi.fn()}
        />
      </div>
      <ChatInput
        sessionId="chat"
        guardedConversation
        messages={messages}
        waitingPrompts={prompts}
        running={running}
        onSend={() => true}
        onStop={vi.fn()}
      />
    </>
  );
}
const transcript = () => screen.getByTestId('transcript');
const upNext = () => screen.getByRole('region', { name: 'Up next' });
const settle = () => act(async () => {});

it('lists a prompt sent during a turn in Up next, not the transcript, until its turn starts', async () => {
  const apply = (state: typeof INITIAL_MESSAGES_STATE, ...actions: MessagesAction[]) =>
    actions.reduce(messagesReducer, state);
  let state = apply(
    INITIAL_MESSAGES_STATE,
    { type: 'USER_MESSAGE_RECEIVED', messageId: 'first', text: 'First request', startedSeq: 1 },
    { type: 'COMMAND_STATE', messageId: 'first', commandState: 'running', seq: 2 },
    { type: 'SESSION_STATE_CHANGED', state: 'running' },
    {
      type: 'USER_SEND',
      queueHandoff: true,
      clientMsgId: 'next',
      text: 'Then run the checks',
    },
  );
  const view = render(<Chat messages={state.messages} />);
  // From the very first render, before any server receipt. There is nothing to
  // cancel on the server until it accepts the prompt.
  expect(upNext()).toHaveTextContent('Then run the checks');
  expect(upNext()).toHaveTextContent('Sending…');
  expect(screen.getByRole('button', { name: 'Cancel queued prompt 1' })).toBeDisabled();
  expect(transcript()).not.toHaveTextContent('Then run the checks');
  state = apply(state, {
    type: 'COMMAND_STATE',
    messageId: 'next',
    commandState: 'queued',
    behindTurn: true,
    seq: 5,
  });
  view.rerender(<Chat messages={state.messages} />);
  await settle();
  expect(screen.getByRole('button', { name: 'Cancel queued prompt 1' })).toBeEnabled();
  expect(upNext()).toHaveTextContent('Then run the checks');
  expect(transcript()).not.toHaveTextContent('Then run the checks');
  expect(transcript()).not.toHaveTextContent('Queued');
  held = [];
  state = apply(state, {
    type: 'COMMAND_STATE',
    messageId: 'next',
    commandState: 'running',
    seq: 9,
  });
  view.rerender(<Chat messages={state.messages} />);
  await settle();
  expect(transcript()).toHaveTextContent('Then run the checks');
  expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
});

it('still lists a waiting prompt in Up next after a reload, on another device or after a restart', async () => {
  render(<Chat messages={[first, waiting]} running={false} />);
  await settle();
  expect(upNext()).toHaveTextContent('Then run the checks');
  expect(transcript()).not.toHaveTextContent('Then run the checks');
});

it('cancels a waiting prompt and keeps it in the transcript as cancelled', async () => {
  render(<Chat messages={[first, waiting]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel queued prompt 1' }));
  await waitFor(() => expect(transcript()).toHaveTextContent('Cancelled'));
  expect(transcript()).toHaveTextContent('Then run the checks');
  expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
  const cancels = vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).endsWith('/cancel'));
  expect(cancels.map(([url]) => url)).toEqual(['/api/sessions/chat/codex-queue/next/cancel']);
});

it('says so when the turn started before the cancel, and shows the prompt in the transcript', async () => {
  cancelStatus = 409;
  cancelBody = { code: 'command_not_queued' };
  const view = render(<Chat messages={[first, waiting]} />);
  await settle();
  held = [];
  fireEvent.click(screen.getByRole('button', { name: 'Cancel queued prompt 1' }));
  expect(
    await screen.findByText('Not cancelled. This prompt may have already started.'),
  ).toBeVisible();
  view.rerender(
    <Chat messages={[first, { ...waiting, commandState: 'running', commandStateSeq: 9 }]} />,
  );
  expect(transcript()).toHaveTextContent('Then run the checks');
  expect(transcript()).not.toHaveTextContent('Cancelled');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText('Not cancelled. This prompt may have already started.')).toBeNull();
});

it.each([
  [409, { error: 'Cannot cancel this message. Check the conversation account.' }],
  [404, { error: 'Queued message not found' }],
])('does not blame a started turn for another %s refusal', async (status, body) => {
  cancelStatus = status;
  cancelBody = body;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<Chat messages={[first, waiting]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel queued prompt 1' }));
  expect(
    await screen.findByText('Could not confirm the cancellation. The prompt may still run.'),
  ).toBeVisible();
  expect(upNext()).toHaveTextContent('Then run the checks');
  expect(warn).toHaveBeenCalledWith(
    'Waiting prompt could not be cancelled',
    expect.objectContaining({ cause: `Cancel refused (${status})` }),
  );
});

it('keeps an idle Codex send in the transcript after a reload or on another device', async () => {
  render(<Chat messages={[{ ...waiting, queuedBehindTurn: undefined }]} running={false} />);
  await settle();
  expect(transcript()).toHaveTextContent('Then run the checks');
  expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
});

it('returns a prompt the server no longer holds to the transcript, only after a second look', async () => {
  vi.useFakeTimers();
  held = [];
  render(<Chat messages={[first, waiting]} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(upNext()).toHaveTextContent('Then run the checks');
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
  expect(transcript()).toHaveTextContent('Then run the checks');
});

it('keeps a waiting prompt in Up next when the server queue cannot be read', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(apiFetch).mockImplementation(async () => new Response('', { status: 503 }));
  render(<Chat messages={[first, waiting]} />);
  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      'Waiting prompts could not be checked',
      expect.objectContaining({ code: 'waiting_prompts_unverified' }),
    ),
  );
  expect(upNext()).toHaveTextContent('Then run the checks');
});
