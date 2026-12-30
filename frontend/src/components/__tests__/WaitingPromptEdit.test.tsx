// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FinishedMessage } from '@mitzo/protocol';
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

/** The server's queue, and how it answers a save. */
let held: Array<{ id: string; editable?: boolean }>;
let answer: () => Response | Promise<Response>;
const saves = () =>
  vi
    .mocked(apiFetch)
    .mock.calls.filter(([url]) => String(url).endsWith('/edit'))
    .map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))]);
const refuse = (code: string) => () => new Response(JSON.stringify({ code }), { status: 409 });
beforeEach(() => {
  Element.prototype.scrollTo = vi.fn();
  held = [{ id: 'next', editable: true }];
  answer = () => new Response(JSON.stringify({ ok: true }));
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith('/edit')) return answer();
    if (path.endsWith('/codex-queue')) return new Response(JSON.stringify({ queued: held }));
    return new Response('[]');
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(apiFetch).mockReset();
  localStorage.clear();
});

const user = (messageId: string, content: string, rest: Partial<FinishedMessage> = {}) =>
  ({
    messageId,
    role: 'user',
    blocks: [{ blockId: messageId, blockType: 'text', content }],
    ...rest,
  }) as FinishedMessage;
const first = user('first', 'First request', { startedSeq: 1, commandState: 'running' });
const waiting = (content = 'Run the checks', rest: Partial<FinishedMessage> = {}) =>
  user('next', content, {
    startedSeq: 4,
    commandState: 'queued',
    commandStateSeq: 5,
    queuedBehindTurn: true,
    ...rest,
  });

function Chat({ messages }: { messages: FinishedMessage[] }) {
  const prompts = useWaitingPrompts('chat', messages);
  return (
    <>
      <div data-testid="transcript">
        <ChatArea
          messages={prompts.transcript}
          current={null}
          running
          permission={null}
          onPermissionRespond={vi.fn()}
        />
      </div>
      <ChatInput
        sessionId="chat"
        guardedConversation
        messages={messages}
        waitingPrompts={prompts}
        running
        onSend={() => true}
        onStop={vi.fn()}
      />
    </>
  );
}
const transcript = () => screen.getByTestId('transcript');
const row = () => document.querySelector('[data-waiting-prompt="next"] .queued-draft-copy');
const editor = () => screen.getByRole('textbox', { name: 'Prompt' });
const save = () => screen.getByRole('button', { name: 'Save changes' });
async function openEditor(text?: string, messages = [first, waiting()]) {
  const view = render(<Chat messages={messages} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit queued prompt 1' }));
  if (text !== undefined) fireEvent.change(editor(), { target: { value: text } });
  return view;
}

it('saves a new wording for a waiting prompt and keeps it in Up next', async () => {
  const view = await openEditor();
  expect(editor()).toHaveValue('Run the checks');
  fireEvent.change(editor(), { target: { value: '  Run the tests  ' } });
  fireEvent.click(save());
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Prompt' })).toBeNull());
  expect(saves()).toEqual([
    ['/api/sessions/chat/codex-queue/next/edit', { from: 'Run the checks', text: 'Run the tests' }],
  ]);
  // At once, before the live event reaches this device.
  expect(row()).toHaveTextContent('Run the tests');
  expect(transcript()).not.toHaveTextContent('Run the');
  // A later edit from another device replaces it.
  view.rerender(<Chat messages={[first, waiting('Run the linter', { editedSeq: 9 })]} />);
  expect(row()).toHaveTextContent('Run the linter');
});

it('shows the saved wording in the transcript when the turn starts before the live event', async () => {
  const view = await openEditor('Run the tests');
  fireEvent.click(save());
  await waitFor(() => expect(row()).toHaveTextContent('Run the tests'));
  view.rerender(<Chat messages={[first, waiting(undefined, { commandState: 'running' })]} />);
  expect(transcript()).toHaveTextContent('Run the tests');
  expect(transcript()).not.toHaveTextContent('Run the checks');
});

it('says so when the turn started before the save, and keeps the typed text', async () => {
  answer = refuse('command_not_queued');
  const view = await openEditor('Run the tests');
  held = [];
  fireEvent.click(save());
  expect(await screen.findByText(/Not saved\. This prompt may have already started/)).toBeVisible();
  view.rerender(<Chat messages={[first, waiting(undefined, { commandState: 'running' })]} />);
  expect(transcript()).toHaveTextContent('Run the checks');
  expect(transcript()).not.toHaveTextContent('Run the tests');
  expect(editor()).toHaveValue('Run the tests');
  expect(save()).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
});

it('says the sign-in cannot edit this chat, and does not ask to save again', async () => {
  answer = refuse('queue_control_refused');
  await openEditor('Run the tests');
  fireEvent.click(save());
  const alert = await screen.findByText(/Not saved\. Use the sign-in that started this chat/);
  expect(alert).toBeVisible();
  expect(alert).not.toHaveTextContent(/save again/i);
  expect(editor()).toHaveValue('Run the tests');
  expect(row()).not.toHaveTextContent('Run the tests');
});

it('keeps the typed text when the turn starts while the editor is open', async () => {
  const view = await openEditor('Half a thou');
  held = [];
  view.rerender(<Chat messages={[first, waiting(undefined, { commandState: 'running' })]} />);
  expect(screen.getByText(/This prompt is no longer waiting/)).toBeVisible();
  expect(editor()).toHaveValue('Half a thou');
  expect(save()).toBeDisabled();
  expect(transcript()).toHaveTextContent('Run the checks');
  expect(saves()).toEqual([]);
});

it('replaces a version from another device only on a second save', async () => {
  answer = refuse('command_changed');
  const view = await openEditor('Mine');
  fireEvent.click(save());
  expect(await screen.findByText(/changed on another device/)).toBeVisible();
  view.rerender(<Chat messages={[first, waiting('Theirs', { editedSeq: 8 })]} />);
  expect(row()).toHaveTextContent('Theirs');
  expect(editor()).toHaveValue('Mine');
  answer = () => new Response('{}');
  fireEvent.click(save());
  await waitFor(() => expect(row()).toHaveTextContent('Mine'));
  expect(saves().map(([, change]) => change)).toEqual([
    { from: 'Run the checks', text: 'Mine' },
    { from: 'Theirs', text: 'Mine' },
  ]);
});

it('keeps the text and the original wording when the reply is lost, and saves again safely', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  answer = () => Promise.reject(Error('Offline'));
  await openEditor('Run the tests');
  fireEvent.click(save());
  expect(await screen.findByText(/Could not confirm the edit/)).toBeVisible();
  expect(editor()).toHaveValue('Run the tests');
  expect(warn).toHaveBeenCalledWith(
    'Waiting prompt edit could not be confirmed',
    expect.objectContaining({ code: 'waiting_prompt_edit_unconfirmed' }),
  );
  answer = () => new Response('{}');
  fireEvent.click(save());
  await waitFor(() => expect(row()).toHaveTextContent('Run the tests'));
  const changes = saves().map(([, change]) => change);
  expect(changes[1]).toEqual(changes[0]);
});

it.each([
  ['/review', /cannot become a \/ command/],
  ['   ', /Enter a message before saving/],
])('does not send %j', async (text, message) => {
  await openEditor(text);
  fireEvent.click(save());
  expect(screen.getByText(message)).toBeVisible();
  expect(saves()).toEqual([]);
});

it('closes without a request when nothing changed, on Cancel or on Escape', async () => {
  await openEditor();
  fireEvent.click(save());
  expect(screen.queryByRole('textbox', { name: 'Prompt' })).toBeNull();
  for (const close of [
    () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })),
    () => fireEvent.keyDown(editor(), { key: 'Escape' }),
  ]) {
    fireEvent.click(screen.getByRole('button', { name: 'Edit queued prompt 1' }));
    fireEvent.change(editor(), { target: { value: 'Discarded' } });
    close();
    expect(screen.queryByRole('textbox', { name: 'Prompt' })).toBeNull();
    expect(row()).toHaveFocus();
  }
  expect(row()).toHaveTextContent('Run the checks');
  expect(saves()).toEqual([]);
});

it('only shows a prompt the server will not change, such as a skill command', async () => {
  held = [{ id: 'next', editable: false }];
  render(<Chat messages={[first, waiting('/review the branch')]} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Show queued prompt 1 in full' }));
  expect(screen.queryByRole('textbox', { name: 'Prompt' })).toBeNull();
});
