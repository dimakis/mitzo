import { queuedButton } from '../../test-utils/queued-draft-controls';
import { createChatDraft } from '../../lib/chat-drafts';
// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { INITIAL_MESSAGES_STATE, messagesReducer, parseServerMessage } from '@mitzo/client';
import { ChatInput } from '../ChatInput';

const { trayMessageRefs } = vi.hoisted(() => ({ trayMessageRefs: [] as unknown[] }));

// Mock child components that fetch data
vi.mock('../SlashPicker', () => ({
  SlashPicker: () => null,
}));
vi.mock('../SessionResourcesDialog', () => ({
  SessionResourcesDialog: ({
    selectedContextBlocks,
    messages,
  }: {
    selectedContextBlocks: string[];
    messages: unknown[];
  }) => {
    trayMessageRefs.push(messages);
    return <div data-testid="session-tray">{selectedContextBlocks.join(',')}</div>;
  },
}));
vi.mock('../MicButton', () => ({
  MicButton: () => null,
}));
vi.mock('../../lib/resizeImage', () => ({
  resizeImage: vi.fn(async () => ({
    data: 'resized',
    mediaType: 'image/png',
    preview: 'data:image/png;base64,resized',
  })),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('ChatInput with externalContextBlocks', () => {
  const baseProps = {
    onSend: vi.fn(
      (
        _text: string,
        _images?: unknown[],
        _context?: string[],
        receipt?: (status: 'accepted') => void,
      ) => {
        receipt?.('accepted');
        return true;
      },
    ),
    onStop: vi.fn(),
    running: false,
  };

  it('preserves a draft and blocks button and keyboard sends until account selection is ready', () => {
    const onSend = vi.fn(
      (
        _text: string,
        _images?: unknown[],
        _context?: string[],
        receipt?: (status: 'accepted') => void,
      ) => {
        receipt?.('accepted');
        return true;
      },
    );
    const { rerender } = render(
      <ChatInput {...baseProps} onSend={onSend} sendDisabledReason="Select an account to send" />,
    );
    const textarea = screen.getByPlaceholderText('Message Mitzo...');
    fireEvent.change(textarea, { target: { value: 'keep this draft' } });
    expect(
      (screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect((textarea as HTMLTextAreaElement).value).toBe('keep this draft');
    rerender(<ChatInput {...baseProps} onSend={onSend} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith(
      'keep this draft',
      undefined,
      undefined,
      expect.any(Function),
      expect.any(Function),
      {
        storageKey: 'mitzo-draft-new',
        revisionToken: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
      },
    );
  });
  it('hides the session tray when externalContextBlocks are managed by a parent', () => {
    const { container } = render(
      <ChatInput {...baseProps} externalContextBlocks={['boot-context']} />,
    );
    expect(container.querySelector('[data-testid="session-tray"]')).toBeNull();
  });

  it('keeps image attachment and removal available when context blocks are managed by a parent', async () => {
    const { container } = render(
      <ChatInput {...baseProps} externalContextBlocks={['boot-context']} />,
    );

    fireEvent.click(screen.getByTestId('composer-plus'));
    expect(screen.getByTitle('Attach images or PDF')).toBeTruthy();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['image'], 'image.png')] } });

    expect(await screen.findByAltText('Attachment 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove attachment 1' }));
    expect(screen.queryByAltText('Attachment 1')).toBeNull();
  });

  it('shows a pasted image preview directly in the composer when the session tray is collapsed', async () => {
    render(<ChatInput {...baseProps} />);
    const image = new File(['image'], 'pasted.png', { type: 'image/png' });
    const items = [
      {
        kind: 'file',
        type: 'image/png',
        getAsFile: () => image,
      },
    ] as unknown as DataTransferItemList;

    fireEvent.paste(screen.getByLabelText('Message Mitzo'), { clipboardData: { items } });

    expect(await screen.findByAltText('Attachment 1')).toBeTruthy();
    expect(screen.getByTestId('session-tray')).toBeTruthy();
  });

  it('shows the session tray while keeping image attachment in the input strip', () => {
    const { container } = render(<ChatInput {...baseProps} />);
    fireEvent.click(screen.getByTestId('composer-plus'));
    expect(container.querySelector('[data-testid="session-tray"]')).toBeTruthy();
    expect(container.querySelector('.chat-input-btn--context')).toBeNull();
    expect(screen.getByRole('button', { name: 'Attach images or PDF' })).toBeTruthy();
  });

  it('keeps the default empty messages reference stable across renders', () => {
    trayMessageRefs.length = 0;
    const { rerender } = render(<ChatInput {...baseProps} />);
    rerender(<ChatInput {...baseProps} />);

    expect(new Set(trayMessageRefs).size).toBe(1);
  });

  it('does not show inline context pills when external blocks provided', () => {
    const { container } = render(
      <ChatInput {...baseProps} externalContextBlocks={['boot-context']} />,
    );
    // External blocks are managed by parent, not shown as pills in ChatInput
    expect(container.querySelector('.chat-input-context-pills')).toBeNull();
  });

  it('passes external context blocks to onSend', () => {
    const onSend = vi.fn(
      (
        _text: string,
        _images?: unknown[],
        _context?: string[],
        receipt?: (status: 'accepted') => void,
      ) => {
        receipt?.('accepted');
        return true;
      },
    );
    render(
      <ChatInput
        {...baseProps}
        onSend={onSend}
        externalContextBlocks={['boot-context', 'constitution']}
      />,
    );

    const textarea = screen.getByPlaceholderText('Message Mitzo...');
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledWith(
      'hello',
      undefined,
      ['boot-context', 'constitution'],
      expect.any(Function),
      expect.any(Function),
      {
        storageKey: 'mitzo-draft-new',
        revisionToken: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
      },
    );
  });

  it('does NOT clear external context blocks on send', async () => {
    const onSend = vi.fn(
      (
        _text: string,
        _images?: unknown[],
        _context?: string[],
        receipt?: (status: 'accepted') => void,
      ) => {
        receipt?.('accepted');
        return true;
      },
    );
    const blocks = ['boot-context'];
    const { rerender } = render(
      <ChatInput {...baseProps} onSend={onSend} externalContextBlocks={blocks} />,
    );

    const textarea = screen.getByPlaceholderText('Message Mitzo...');
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    // Re-render with same blocks (parent controls them, they persist)
    rerender(<ChatInput {...baseProps} onSend={onSend} externalContextBlocks={blocks} />);

    // A distinct user send happens after the same-frame duplicate-send guard resets.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    // Send again
    fireEvent.change(screen.getByPlaceholderText('Message Mitzo...'), {
      target: { value: 'second message' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('Message Mitzo...'), { key: 'Enter' });

    // Both sends should include the external blocks
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenNthCalledWith(
      2,
      'second message',
      undefined,
      ['boot-context'],
      expect.any(Function),
      expect.any(Function),
      {
        storageKey: 'mitzo-draft-new',
        revisionToken: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
      },
    );
  });
});

it('retains a queued image/context and active composer through rejected Stop until confirmed idle', async () => {
  const onSend = vi.fn(
    (
      _text: string,
      _images?: unknown[],
      _context?: string[],
      receipt?: (status: 'accepted') => void,
    ) => {
      receipt?.('accepted');
      return true;
    },
  );
  const callbacks = { onSessionAssigned: vi.fn(), onSessionExpired: vi.fn() };
  function Harness() {
    const [messages, setMessages] = useState({ ...INITIAL_MESSAGES_STATE, running: true });
    function receive(msg: { type: string; [key: string]: unknown }) {
      const result = parseServerMessage(msg, { currentSessionId: 'child' }, callbacks, 'v2');
      setMessages((state) => result.messagesActions.reduce(messagesReducer, state));
    }
    return (
      <>
        <ChatInput
          running={messages.running}
          sessionId="child"
          externalContextBlocks={['exact context']}
          onSend={onSend}
          onStop={() =>
            receive({
              type: 'session_control_rejected',
              sessionId: 'child',
              control: 'stop',
              error: 'Use contributor controls',
            })
          }
        />
        <button
          onClick={() =>
            receive({ type: 'session_state_changed', sessionId: 'child', state: 'idle' })
          }
        >
          Confirm idle
        </button>
        <div>{messages.messages.at(-1)?.blocks[0]?.content}</div>
      </>
    );
  }
  const { container } = render(<Harness />);
  fireEvent.change(screen.getByLabelText('Message Mitzo'), {
    target: { value: 'Queued exact draft' },
  });
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(['image'], 'queued.png')] },
  });
  await screen.findByAltText('Attachment 1');
  fireEvent.click(screen.getByRole('button', { name: 'Queue message' }));
  fireEvent.change(screen.getByLabelText('Message Mitzo'), {
    target: { value: 'Next untouched draft' },
  });
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(['other'], 'next.png')] },
  });
  await screen.findByAltText('Attachment 1');
  fireEvent.click(screen.getByRole('button', { name: 'Stop generation' }));
  expect(screen.getByText('**Error:** Use contributor controls')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Stop generation' })).toBeTruthy();
  expect(screen.getByLabelText('Message Mitzo')).toHaveProperty('value', 'Next untouched draft');
  expect(screen.getByAltText('Attachment 1')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('mitzo-queue-child')!)).toMatchObject([
    { text: 'Queued exact draft', contextBlocks: ['exact context'] },
  ]);
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm idle' }));
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(queuedButton('Resume queue'));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend).toHaveBeenCalledExactlyOnceWith(
    'Queued exact draft',
    [{ data: 'resized', mediaType: 'image/png', preview: 'data:image/png;base64,resized' }],
    ['exact context'],
    expect.any(Function),
    expect.any(Function),
    undefined,
    undefined,
    expect.any(String),
  );
  expect(screen.getByLabelText('Message Mitzo')).toHaveProperty('value', 'Next untouched draft');
  expect(screen.getByAltText('Attachment 1')).toBeTruthy();
});
it('preserves attached context and draft while Local refuses button and keyboard dispatch', () => {
  const onSend = vi.fn();
  render(
    <ChatInput
      boundedFirstCommand
      onSend={onSend}
      onStop={vi.fn()}
      running={false}
      savedChatDraft={{
        ...createChatDraft(),
        text: 'Inspect',
        contextBlocks: ['Original reference'],
      }}
    />,
  );
  const input = screen.getByRole('textbox');
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  expect(onSend).not.toHaveBeenCalled();
  expect((input as HTMLTextAreaElement).value).toBe('Inspect');
  expect(screen.getByText('Original reference')).toBeTruthy();
  expect(
    screen.getByText('Remove attached context before sending the Local command.'),
  ).toBeTruthy();
});

it('retains unsupported attached context with a conversation explanation for guarded routes', () => {
  const onSend = vi.fn();
  render(
    <ChatInput
      guardedConversation
      onSend={onSend}
      onStop={vi.fn()}
      running={false}
      savedChatDraft={{
        ...createChatDraft(),
        text: 'Continue',
        contextBlocks: ['Retained reference'],
      }}
    />,
  );
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(onSend).not.toHaveBeenCalled();
  expect(screen.getByText('Retained reference')).toBeTruthy();
  expect(
    screen.getByText('Remove attached context before sending this conversation command.'),
  ).toBeTruthy();
});
