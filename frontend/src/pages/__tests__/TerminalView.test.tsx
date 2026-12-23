// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { forwardRef, useImperativeHandle, useEffect } from 'react';
const mocks = vi.hoisted(() => ({
  send: vi.fn(async () => {}),
  focus: vi.fn(),
  scroll: vi.fn(async () => {}),
  review: vi.fn(() => 'private terminal output'),
  applicationCursor: vi.fn(() => true),
  names: { briefing: 'Minion', terminal: 'Minion' },
  consoleProps: {} as { ctrlLatched?: boolean; onCtrlConsumed?: () => void },
}));
vi.mock('../../components/TerminalConsole', () => ({
  TerminalConsole: forwardRef(function Mock(
    {
      onStatus,
      ...props
    }: {
      onStatus: (state: string) => void;
      ctrlLatched?: boolean;
      onCtrlConsumed?: () => void;
    },
    ref,
  ) {
    mocks.consoleProps = props;
    useImperativeHandle(ref, () => ({
      send: mocks.send,
      scroll: mocks.scroll,
      reviewOutput: mocks.review,
      focus: mocks.focus,
      applicationCursor: mocks.applicationCursor,
    }));
    useEffect(() => onStatus('connected'), [onStatus]);
    return <div>Shell output</div>;
  }),
}));
vi.mock('../../components/AccountModelPicker', () => ({
  AccountModelPicker: function MockPicker({ onChange }: { onChange: (value: unknown) => void }) {
    useEffect(() => onChange(null), [onChange]);
    return (
      <button
        onClick={() => onChange({ accountId: 'work', model: 'luna', reasoningEffort: 'low' })}
      >
        Use Work Luna Low
      </button>
    );
  },
}));
vi.mock('../../hooks/useHomePreferences', () => ({
  useHomePreferences: () => ({ preferences: { names: mocks.names } }),
}));
vi.mock('../../lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api-fetch')>()),
  apiFetch: vi.fn(),
}));
import { apiFetch } from '../../lib/api-fetch';
import { chatStorage } from '../../lib/large-chat-storage';
import { getChatDraft } from '../../lib/chat-drafts';
import { TerminalInputRejected } from '../../lib/terminal-input-errors';
import { TerminalView } from '../TerminalView';
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.names = { briefing: 'Minion', terminal: 'Minion' };
  localStorage.clear();
});
function setup(path = '/terminal?sessionId=chat-a', state = 'running') {
  vi.mocked(apiFetch).mockImplementation(
    async (url) =>
      new Response(
        JSON.stringify(
          String(url).endsWith('/advice')
            ? { text: 'Try checking', commands: ['ls -la'] }
            : String(url).includes('/context')
              ? {}
              : {
                  id: 'owned',
                  label: 'This sandbox',
                  kind: 'sandbox',
                  cwd: '/workspace',
                  state,
                },
        ),
      ),
  );
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TerminalView />
    </MemoryRouter>,
  );
}
it('shows the opening failure and leaves neither destination nor output stuck connecting', async () => {
  vi.mocked(apiFetch).mockImplementation(async (url) =>
    String(url) === '/api/terminals'
      ? new Response(
          JSON.stringify({
            error: 'The terminal limit has been reached. End an unused terminal, then retry.',
          }),
          { status: 409 },
        )
      : new Response('{}'),
  );
  render(
    <MemoryRouter initialEntries={['/terminal?sessionId=chat-a']}>
      <TerminalView />
    </MemoryRouter>,
  );
  await screen.findByText(
    'The terminal limit has been reached. End an unused terminal, then retry.',
  );
  expect(screen.queryByText('Connecting…')).toBeNull();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});
it('opens from chat into its own destination, keeps adviser collapsed and returns without ending', async () => {
  const view = setup();
  await screen.findByText('Shell output');
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/terminals',
    expect.objectContaining({ body: JSON.stringify({ sessionId: 'chat-a' }) }),
  );
  expect(screen.getByRole('link', { name: 'Back to chat' }).getAttribute('href')).toBe(
    '/chat/chat-a',
  );
  expect(screen.queryByText('Use Work Luna Low')).toBeNull();
  view.unmount();
  expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).endsWith('/end'))).toBe(false);
});
it('starts directly on the host from More and runs only after deliberate submit', async () => {
  setup('/terminal');
  await screen.findByText('Shell output');
  expect(apiFetch).toHaveBeenCalledWith('/api/terminals', expect.objectContaining({ body: '{}' }));
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'pwd' } });
  expect(mocks.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Run command' }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith('pwd\r'));
});
it('returns a new host terminal to the same saved unsent chat draft', async () => {
  setup('/terminal?returnTo=%2Fchat%3Fdraft%3Dsaved-draft');
  await screen.findByText('Shell output');
  expect(screen.getByRole('link', { name: 'Back to chat' }).getAttribute('href')).toBe(
    '/chat?draft=saved-draft',
  );
  expect(apiFetch).toHaveBeenCalledWith('/api/terminals', expect.objectContaining({ body: '{}' }));
});
it('preserves edits made while the previous command acknowledgment is delayed', async () => {
  setup('/terminal');
  await screen.findByText('Shell output');
  let acknowledge!: () => void;
  mocks.send.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        acknowledge = resolve;
      }),
  );
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'pwd' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run command' }));
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'ls -la' } });
  await act(async () => acknowledge());
  expect((screen.getByLabelText('Command') as HTMLTextAreaElement).value).toBe('ls -la');
  expect(mocks.focus).not.toHaveBeenCalled();
});
it('preserves a staged suggestion while a previous Run is awaiting acknowledgment', async () => {
  setup('/terminal');
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.click(screen.getByText('Use Work Luna Low'));
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'help' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  await screen.findByText('Try checking');
  let acknowledge!: () => void;
  mocks.send.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        acknowledge = resolve;
      }),
  );
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'pwd' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run command' }));
  fireEvent.click(screen.getByRole('button', { name: 'Use ls -la' }));
  await act(async () => acknowledge());
  expect((screen.getByLabelText('Command') as HTMLTextAreaElement).value).toBe('ls -la');
  expect(mocks.focus).not.toHaveBeenCalled();
});
it('reviews output before sharing and stages an adviser suggestion without running it', async () => {
  setup();
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.click(screen.getByText('Use Work Luna Low'));
  expect(mocks.review).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Share output' }));
  expect(mocks.review).toHaveBeenCalled();
  expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/advice'), expect.anything());
  fireEvent.change(screen.getByLabelText('Reviewed output'), { target: { value: 'redacted' } });
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'help' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  await screen.findByText('Try checking');
  const call = vi.mocked(apiFetch).mock.calls.find(([url]) => String(url).endsWith('/advice'))!;
  expect(JSON.parse(call[1]!.body as string).output).toBe('redacted');
  fireEvent.click(screen.getByRole('button', { name: 'Use ls -la' }));
  expect((screen.getByLabelText('Command') as HTMLInputElement).value).toBe('ls -la');
  expect(mocks.send).not.toHaveBeenCalled();
});
it('preserves a newer question and reviewed output while the previous adviser reply is delayed', async () => {
  setup('/terminal');
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.click(screen.getByText('Use Work Luna Low'));
  fireEvent.click(screen.getByRole('button', { name: 'Share output' }));
  fireEvent.change(screen.getByLabelText('Reviewed output'), {
    target: { value: 'Submitted output' },
  });
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'First question' } });
  let respond!: (response: Response) => void;
  vi.mocked(apiFetch).mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'Next question' } });
  fireEvent.change(screen.getByLabelText('Reviewed output'), {
    target: { value: 'New output awaiting review' },
  });
  await act(async () =>
    respond(new Response(JSON.stringify({ text: 'First answer', commands: [] }))),
  );
  expect((screen.getByLabelText('Ask Minion') as HTMLInputElement).value).toBe('Next question');
  expect((screen.getByLabelText('Reviewed output') as HTMLTextAreaElement).value).toBe(
    'New output awaiting review',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  await screen.findByText('Try checking');
  const requests = vi
    .mocked(apiFetch)
    .mock.calls.filter(([url]) => String(url).endsWith('/advice'));
  const body = JSON.parse(requests[1][1]!.body as string);
  expect(body.messages[0].content).toBe(
    'First question\n\nReviewed terminal output:\nSubmitted output',
  );
  expect(body.messages[2].content).toBe('Next question');
  expect(body.output).toBe('New output awaiting review');
});

it('preserves the adviser selection when its panel and all controls are collapsed', async () => {
  setup();
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.click(screen.getByText('Use Work Luna Low'));
  fireEvent.click(screen.getByRole('button', { name: 'Hide Minion' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show controls' }));
  fireEvent.click(screen.getByRole('button', { name: 'Collapse controls' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show controls' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'help' } });
  expect((screen.getByRole('button', { name: 'Ask adviser' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
});

it('shows every line of a staged adviser command before executing it', async () => {
  setup();
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.click(screen.getByText('Use Work Luna Low'));
  vi.mocked(apiFetch).mockResolvedValue(
    new Response(JSON.stringify({ text: 'Two commands', commands: ['printf first\npwd'] })),
  );
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'help' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  await screen.findByText('Two commands');
  fireEvent.click(screen.getByRole('button', { name: /Use printf/ }));
  const draft = screen.getByLabelText('Command') as HTMLTextAreaElement;
  expect(draft.tagName).toBe('TEXTAREA');
  expect(draft.value).toBe('printf first\npwd');
  expect(mocks.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Run command' }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith('printf first\npwd\r'));
});

it('retains deliberately reviewed output in subsequent adviser turns', async () => {
  setup();
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  fireEvent.click(screen.getByText('Use Work Luna Low'));
  fireEvent.click(screen.getByRole('button', { name: 'Share output' }));
  fireEvent.change(screen.getByLabelText('Reviewed output'), { target: { value: 'redacted' } });
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'help' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  await screen.findByText('Try checking');
  fireEvent.change(screen.getByLabelText('Ask Minion'), { target: { value: 'why?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask adviser' }));
  await waitFor(() =>
    expect(
      vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).endsWith('/advice')),
    ).toHaveLength(2),
  );
  const requests = vi
    .mocked(apiFetch)
    .mock.calls.filter(([path]) => String(path).endsWith('/advice'));
  const body = JSON.parse(requests[1][1]!.body as string);
  expect(body.messages[0]).toEqual({
    role: 'user',
    content: 'help\n\nReviewed terminal output:\nredacted',
  });
  expect(body.output).toBeUndefined();
});

it('offers an explicit new shell after the saved session is confirmed ended', async () => {
  setup('/terminal', 'ended');
  vi.mocked(apiFetch).mockResolvedValue(
    new Response(
      JSON.stringify({
        id: 'ended',
        kind: 'host',
        label: 'Your Mac',
        cwd: '/workspace',
        state: 'ended',
      }),
    ),
  );
  await screen.findByText('The saved shell has ended.');
  expect(screen.queryByText('Shell output')).toBeNull();
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/terminals')).toHaveLength(
    1,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Start new shell' }));
  await waitFor(() =>
    expect(
      vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/terminals'),
    ).toHaveLength(2),
  );
});

it('uses the workspace terminal name independently of the briefing and legacy browser name', async () => {
  mocks.names = { briefing: 'Jeeves', terminal: 'Orbit' };
  localStorage.setItem('mitzo-assistant-name', 'Old browser name');
  setup('/terminal');
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Show Orbit' }));
  expect(screen.getByLabelText('Ask Orbit')).toBeTruthy();
  expect(screen.queryByLabelText('Ask Jeeves')).toBeNull();
  expect(screen.queryByLabelText('Ask Old browser name')).toBeNull();
});

it('starts with compact controls while keeping adviser and destination reachable', async () => {
  setup('/terminal');
  await screen.findByText('Shell output');
  expect(screen.getByRole('button', { name: 'Show controls' }).getAttribute('aria-expanded')).toBe(
    'false',
  );
  expect(screen.queryByRole('button', { name: 'Choose terminal destination' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show Minion' }));
  expect(screen.getByText('Use Work Luna Low').closest('[hidden]')).toBeNull();
  expect(
    screen.getByRole('button', { name: 'Choose terminal destination' }).closest('[hidden]'),
  ).toBeNull();
});

/** Keys enable once the console reports a connection. */
async function connectedKeys() {
  setup('/terminal');
  await screen.findByText('Shell output');
  const keys = screen.getByRole('toolbar', { name: 'Terminal keys' });
  await waitFor(() =>
    expect(within(keys).getByRole('button', { name: 'Control' })).toHaveProperty('disabled', false),
  );
  return keys;
}

it('sends key bar keys as raw terminal bytes in the program’s cursor mode, never as history', async () => {
  const keys = await connectedKeys();
  for (const name of ['Up arrow', 'Down arrow', 'Left arrow', 'Right arrow'])
    fireEvent.click(within(keys).getByRole('button', { name }));
  mocks.applicationCursor.mockReturnValueOnce(false);
  fireEvent.click(within(keys).getByRole('button', { name: 'Up arrow' }));
  for (const name of ['Escape', 'Control C', 'Control D', 'Control R', 'Page up', 'Home'])
    fireEvent.click(within(keys).getByRole('button', { name }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(11));
  expect((mocks.send.mock.calls as unknown as [string][]).map(([data]) => data)).toEqual([
    '\x1bOA',
    '\x1bOB',
    '\x1bOD',
    '\x1bOC',
    '\x1b[A',
    '\x1b',
    '\x03',
    '\x04',
    '\x12',
    '\x1b[5~',
    '\x1bOH',
  ]);
  expect(screen.getByLabelText('Command')).toHaveProperty('value', '');
  // Pressing a key keeps focus (and the phone keyboard) on the command field.
  const pointer = new Event('pointerdown', { bubbles: true, cancelable: true });
  within(keys).getByRole('button', { name: 'Tab' }).dispatchEvent(pointer);
  expect(pointer.defaultPrevented).toBe(true);
});

it('hands a drafted command to the shell for Tab completion and runs it with Enter', async () => {
  const keys = await connectedKeys();
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'git sta' } });
  fireEvent.click(within(keys).getByRole('button', { name: 'Tab' }));
  await waitFor(() => expect(mocks.send).toHaveBeenLastCalledWith('git sta\t'));
  expect(screen.getByLabelText('Command')).toHaveProperty('value', '');
  fireEvent.click(within(keys).getByRole('button', { name: 'Enter' }));
  await waitFor(() => expect(mocks.send).toHaveBeenLastCalledWith('\r'));
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'ls' } });
  fireEvent.click(within(keys).getByRole('button', { name: 'Enter' }));
  await waitFor(() => expect(mocks.send).toHaveBeenLastCalledWith('ls\r'));
});

it('latches Ctrl for exactly one key, typed character or terminal input', async () => {
  const keys = await connectedKeys();
  const ctrl = within(keys).getByRole('button', { name: 'Control' });
  fireEvent.click(ctrl);
  expect(ctrl.getAttribute('aria-pressed')).toBe('true');
  expect(mocks.consoleProps.ctrlLatched).toBe(true);
  fireEvent.click(within(keys).getByRole('button', { name: 'Left arrow' }));
  await waitFor(() => expect(mocks.send).toHaveBeenLastCalledWith('\x1b[1;5D'));
  expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(ctrl);
  const typed = new InputEvent('beforeinput', {
    data: 'l',
    inputType: 'insertText',
    cancelable: true,
  });
  screen.getByLabelText('Command').dispatchEvent(typed);
  expect(typed.defaultPrevented).toBe(true);
  await waitFor(() => expect(mocks.send).toHaveBeenLastCalledWith('\x0c'));
  expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(ctrl);
  act(() => mocks.consoleProps.onCtrlConsumed?.());
  expect(ctrl.getAttribute('aria-pressed')).toBe('false');
});

it('copies captured output, falls back to the visible screen and hands output to a chat draft', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  let captureFails = false;
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith('/text'))
      return captureFails
        ? new Response('{}', { status: 409 })
        : new Response(
            JSON.stringify({
              text: '❯ ls\nold\n❯ npm test\nok 4 tests\n❯',
              truncated: false,
            }),
          );
    if (path.startsWith('/api/sessions'))
      return new Response(
        JSON.stringify({ sessions: [{ id: 'chat-b', summary: 'Deploy follow-up' }] }),
      );
    return new Response(
      JSON.stringify(
        path.includes('/context')
          ? {}
          : { id: 'owned', label: 'Your Mac', kind: 'host', cwd: '/home', state: 'running' },
      ),
    );
  });
  chatStorage.setItem('mitzo-draft-chat-b', 'Earlier note');
  let location = '';
  function Location() {
    const value = useLocation();
    location = `${value.pathname}${value.search}`;
    return null;
  }
  render(
    <MemoryRouter initialEntries={['/terminal']}>
      <TerminalView />
      <Location />
    </MemoryRouter>,
  );
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Copy or send output' }));
  const dialog = await screen.findByRole('dialog', { name: 'Terminal output' });
  await within(dialog).findByText('ok 4 tests');
  expect(
    within(dialog).getByRole('button', { name: 'Last output' }).getAttribute('aria-pressed'),
  ).toBe('true');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('ok 4 tests'));
  expect(within(dialog).getByRole('status').textContent).toBe('Copied 1 line.');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Since last command' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('❯ npm test\nok 4 tests'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send to chat' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Deploy follow-up' }));
  // The output goes into that chat's own draft, never the URL or browser history.
  await waitFor(() => expect(location).toBe('/chat/chat-b'));
  expect(chatStorage.getItem('mitzo-draft-chat-b')).toBe(
    'Earlier note\n\nTerminal output (since last command) from Your Mac:\n\n```text\n❯ npm test\nok 4 tests\n```',
  );
  expect(mocks.send).not.toHaveBeenCalled();
  cleanup();
  captureFails = true;
  render(
    <MemoryRouter initialEntries={['/terminal']}>
      <TerminalView />
    </MemoryRouter>,
  );
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Copy or send output' }));
  const fallback = await screen.findByRole('dialog', { name: 'Terminal output' });
  expect((await within(fallback).findByRole('alert')).textContent).toContain(
    'only the visible screen',
  );
  expect(within(fallback).getByLabelText('Terminal output text').textContent).toBe(
    'private terminal output',
  );
});

it('searches all chats on the server and starts a new chat from a saved draft, not the URL', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith('/text'))
      return new Response(JSON.stringify({ text: '$ make\nbuilt\n$', truncated: false }));
    if (path.startsWith('/api/sessions/search'))
      return new Response(
        JSON.stringify({
          results: [{ sessionId: 'chat-old', summary: 'Old deploy notes', snippet: '' }],
        }),
      );
    if (path.startsWith('/api/sessions'))
      return new Response(JSON.stringify({ sessions: [{ id: 'chat-new', summary: null }] }));
    return new Response(
      JSON.stringify(
        path.includes('/context')
          ? {}
          : { id: 'owned', label: 'Your Mac', kind: 'host', cwd: '/home', state: 'running' },
      ),
    );
  });
  let location = '';
  function Location() {
    const value = useLocation();
    location = `${value.pathname}${value.search}`;
    return null;
  }
  render(
    <MemoryRouter initialEntries={['/terminal']}>
      <TerminalView />
      <Location />
    </MemoryRouter>,
  );
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Copy or send output' }));
  const dialog = await screen.findByRole('dialog', { name: 'Terminal output' });
  await within(dialog).findByText('built');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Send to chat' }));
  // An untitled recent chat stays selectable.
  expect(await within(dialog).findByRole('button', { name: 'Untitled chat' })).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText('Find a chat'), { target: { value: 'deploy' } });
  expect(await within(dialog).findByRole('button', { name: 'Old deploy notes' })).toBeTruthy();
  expect(apiFetch).toHaveBeenCalledWith('/api/sessions/search?q=deploy', expect.anything());
  fireEvent.click(within(dialog).getByRole('button', { name: 'New chat' }));
  await waitFor(() => expect(location).toMatch(/^\/chat\?draft=/));
  expect(location).not.toContain('prompt');
  const draftId = new URLSearchParams(location.split('?')[1]).get('draft')!;
  expect(getChatDraft(draftId)?.text).toBe(
    'Terminal output (last output) from Your Mac:\n\n```text\nbuilt\n```',
  );
});

it('keeps a drafted command when Tab completion is not delivered, with the specific cause', async () => {
  const keys = await connectedKeys();
  mocks.send.mockRejectedValueOnce(new TerminalInputRejected('terminal_input_backlogged'));
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'git sta' } });
  fireEvent.click(within(keys).getByRole('button', { name: 'Tab' }));
  expect(
    await screen.findByText(
      'Input is arriving faster than the terminal accepts it. That input was not sent.',
    ),
  ).toBeTruthy();
  expect(screen.getByLabelText('Command')).toHaveProperty('value', 'git sta');
});

it('types a character with no Ctrl form normally and releases the latch', async () => {
  const keys = await connectedKeys();
  const ctrl = within(keys).getByRole('button', { name: 'Control' });
  fireEvent.click(ctrl);
  const typed = new InputEvent('beforeinput', {
    data: 'é',
    inputType: 'insertText',
    cancelable: true,
  });
  act(() => {
    screen.getByLabelText('Command').dispatchEvent(typed);
  });
  expect(typed.defaultPrevented).toBe(false);
  expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  expect(mocks.send).not.toHaveBeenCalled();
});

it('always offers return to live output after a terminal attachment without writing input', async () => {
  setup('/terminal');
  await screen.findByText('Shell output');
  fireEvent.click(screen.getByRole('button', { name: 'Terminal options' }));
  fireEvent.click(screen.getByRole('button', { name: 'Return to live output' }));
  await waitFor(() => expect(mocks.scroll).toHaveBeenCalledWith(null));
  expect(mocks.send).not.toHaveBeenCalled();
});
