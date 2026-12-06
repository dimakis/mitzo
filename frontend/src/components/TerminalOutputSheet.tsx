import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { HomeDialog } from './HomeDialog';
import { UiIcon } from './UiIcon';
import { apiFetch } from '../lib/api-fetch';
import { copyToClipboard } from '../lib/clipboard';
import { terminalOutputScopes } from '../lib/terminal-output-scopes';
import { readConversationDraftText } from '../hooks/useDraft';

type Scope = 'lastOutput' | 'sinceCommand' | 'all';
const SCOPE_LABELS: Record<Scope, string> = {
  lastOutput: 'Last output',
  sinceCommand: 'Since last command',
  all: 'All',
};
/** Output handed to a chat composer; the newest lines are kept. */
const CHAT_OUTPUT_MAX_CHARS = 24 * 1024;
type Capture = { text: string; truncated: boolean; screenOnly: boolean };
type ChatChoice = { id: string; summary: string };

export function chatPromptForTerminalOutput(
  text: string,
  scopeLabel: string,
  source: string,
): string {
  const trimmed = text.length > CHAT_OUTPUT_MAX_CHARS;
  let body = trimmed ? text.slice(-CHAT_OUTPUT_MAX_CHARS) : text;
  if (trimmed) body = body.slice(body.indexOf('\n') + 1);
  let fence = '```';
  while (body.includes(fence)) fence += '`';
  return [
    `Terminal output (${scopeLabel.toLowerCase()}) from ${source}${trimmed ? ', trimmed to the newest lines' : ''}:`,
    '',
    `${fence}text`,
    body,
    fence,
  ].join('\n');
}

export function TerminalOutputSheet({
  open,
  terminalId,
  source,
  submittedCommands,
  visibleScreen,
  adviserName,
  onClose,
  onAskAdviser,
}: {
  open: boolean;
  terminalId: string;
  source: string;
  submittedCommands: readonly string[];
  /** Visible rows from the emulator, used only when retained history is unavailable. */
  visibleScreen: () => string;
  adviserName: string;
  onClose: () => void;
  onAskAdviser: (text: string) => void;
}) {
  const navigate = useNavigate();
  const [capture, setCapture] = useState<Capture | null>(null);
  const [loading, setLoading] = useState(false);
  const [scope, setScope] = useState<Scope>('lastOutput');
  const [selected, setSelected] = useState('');
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [view, setView] = useState<'output' | 'chats'>('output');
  const [chats, setChats] = useState<ChatChoice[] | null>(null);
  const [chatError, setChatError] = useState('');
  const [search, setSearch] = useState('');
  const [attempt, setAttempt] = useState(0);
  const textRef = useRef<HTMLPreElement>(null);
  const screen = useRef(visibleScreen);
  screen.current = visibleScreen;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setNotice('');
    setFailure('');
    setSelected('');
    setView('output');
    void apiFetch(`/api/terminals/${encodeURIComponent(terminalId)}/text`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw Error('Terminal output unavailable');
        const body: unknown = await response.json();
        if (
          !body ||
          typeof body !== 'object' ||
          typeof (body as { text?: unknown }).text !== 'string'
        )
          throw Error('Invalid terminal output');
        const result = body as { text: string; truncated?: unknown };
        setCapture({ text: result.text, truncated: result.truncated === true, screenOnly: false });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // Keep the operator able to copy what is on screen; say plainly what is missing.
        setCapture({ text: screen.current(), truncated: false, screenOnly: true });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, terminalId, attempt]);

  const scopes = useMemo(
    () => terminalOutputScopes(capture?.text ?? '', submittedCommands),
    [capture, submittedCommands],
  );
  const available: Scope[] = (['lastOutput', 'sinceCommand', 'all'] as Scope[]).filter(
    (value) => value === 'all' || scopes[value] !== null,
  );
  const activeScope: Scope = available.includes(scope) ? scope : 'all';
  const scopeText = scopes[activeScope] ?? scopes.all;

  useEffect(() => {
    if (!open) return;
    const update = () => {
      const selection = document.getSelection();
      const node = textRef.current;
      setSelected(
        selection && node && !selection.isCollapsed && node.contains(selection.anchorNode)
          ? selection.toString()
          : '',
      );
    };
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, [open]);

  const outgoing = selected || scopeText;
  const outgoingLabel = selected ? 'Selection' : SCOPE_LABELS[activeScope];

  async function copy() {
    setFailure('');
    const copied = await copyToClipboard(outgoing);
    if (copied) {
      const lines = outgoing ? outgoing.split('\n').length : 0;
      setNotice(`Copied ${lines} ${lines === 1 ? 'line' : 'lines'}.`);
    } else {
      setNotice('');
      setFailure('Copy is unavailable here. Press and hold the text to select and copy it.');
    }
  }

  function openChats() {
    setView('chats');
    setSearch('');
    setChatError('');
    if (chats) return;
    void apiFetch('/api/sessions')
      .then(async (response) => {
        if (!response.ok) throw Error('Chats unavailable');
        const body: unknown = await response.json();
        const list = Array.isArray(body) ? body : (body as { sessions?: unknown })?.sessions;
        if (!Array.isArray(list)) throw Error('Invalid chats');
        setChats(
          list
            .filter(
              (item): item is ChatChoice =>
                !!item && typeof item.id === 'string' && typeof item.summary === 'string',
            )
            .map(({ id, summary }) => ({ id, summary })),
        );
      })
      .catch(() => setChatError('Couldn’t load chats. You can still start a new chat.'));
  }

  function sendTo(chat?: ChatChoice) {
    const block = chatPromptForTerminalOutput(outgoing, outgoingLabel, source);
    const existing = chat ? readConversationDraftText(chat.id).trimEnd() : '';
    const prompt = existing ? `${existing}\n\n${block}` : block;
    onClose();
    navigate(
      `${chat ? `/chat/${encodeURIComponent(chat.id)}` : '/chat'}?prompt=${encodeURIComponent(prompt)}`,
    );
  }

  const filtered = (chats ?? []).filter((chat) =>
    chat.summary.toLowerCase().includes(search.trim().toLowerCase()),
  );

  return (
    <HomeDialog
      open={open}
      title={view === 'chats' ? 'Send to chat' : 'Terminal output'}
      className="terminal-output-dialog"
      onClose={onClose}
      onBack={view === 'chats' ? () => setView('output') : undefined}
      backLabel="Back to terminal output"
    >
      {view === 'output' ? (
        <>
          <div className="terminal-output-scopes" role="group" aria-label="Output range">
            {(['lastOutput', 'sinceCommand', 'all'] as Scope[]).map((value) => (
              <button
                key={value}
                type="button"
                className="home-secondary"
                aria-pressed={activeScope === value}
                disabled={!available.includes(value) || loading}
                onClick={() => {
                  setScope(value);
                  setNotice('');
                  document.getSelection()?.removeAllRanges();
                }}
              >
                {SCOPE_LABELS[value]}
              </button>
            ))}
          </div>
          {loading ? (
            <p className="terminal-output-note" role="status">
              Loading terminal output…
            </p>
          ) : (
            <>
              {capture?.screenOnly && (
                <p className="terminal-output-note" role="alert">
                  Full history is unavailable, so this shows only the visible screen.{' '}
                  <button
                    type="button"
                    className="home-text-action"
                    onClick={() => setAttempt((value) => value + 1)}
                  >
                    Retry
                  </button>
                </p>
              )}
              {capture?.truncated && (
                <p className="terminal-output-note">Showing the newest retained output.</p>
              )}
              {available.length === 1 && capture && !capture.screenOnly && scopes.all && (
                <p className="terminal-output-note">
                  No command boundary found. Copy all, or select the part you need.
                </p>
              )}
              <pre
                ref={textRef}
                className="terminal-copy-text"
                tabIndex={0}
                aria-label="Terminal output text"
              >
                {scopeText || ' '}
              </pre>
            </>
          )}
          <div
            className="terminal-output-actions"
            // Pressing an action must not collapse the text selection it acts on.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
          >
            <button
              type="button"
              className="home-secondary"
              disabled={loading || !outgoing}
              onClick={() => void copy()}
            >
              <UiIcon name="copy" size={16} />
              {selected ? 'Copy selection' : 'Copy'}
            </button>
            <button
              type="button"
              className="home-secondary"
              disabled={loading || !outgoing}
              onClick={openChats}
            >
              <UiIcon name="send" size={16} />
              Send to chat
            </button>
            <button
              type="button"
              className="home-secondary"
              disabled={loading || !outgoing}
              onClick={() => {
                onAskAdviser(outgoing.slice(-16384));
                onClose();
              }}
            >
              <UiIcon name="agents" size={16} />
              Ask {adviserName}
            </button>
          </div>
          <p className="terminal-output-note">
            Press and hold the text to select part of it. Remove secrets before sharing.
          </p>
          {notice && (
            <p className="terminal-output-note" role="status">
              {notice}
            </p>
          )}
          {failure && (
            <p className="terminal-output-error" role="alert">
              {failure}
            </p>
          )}
        </>
      ) : (
        <div className="terminal-output-chats">
          <p className="terminal-output-note">
            {outgoingLabel} is added to the chat’s message box. Review it, then send.
          </p>
          <label className="home-search">
            Find a chat
            <input
              value={search}
              placeholder="Search by chat name…"
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <ul aria-label="Chats">
            <li>
              <button type="button" onClick={() => sendTo()}>
                <UiIcon name="plus" size={16} />
                New chat
              </button>
            </li>
            {filtered.map((chat) => (
              <li key={chat.id}>
                <button type="button" onClick={() => sendTo(chat)}>
                  <UiIcon name="chats" size={16} />
                  <span>{chat.summary || 'Untitled chat'}</span>
                </button>
              </li>
            ))}
          </ul>
          {chats === null && !chatError && (
            <p className="terminal-output-note" role="status">
              Loading chats…
            </p>
          )}
          {chats && !filtered.length && <p className="terminal-output-note">No matching chats.</p>}
          {chatError && (
            <p className="terminal-output-error" role="alert">
              {chatError}
            </p>
          )}
        </div>
      )}
    </HomeDialog>
  );
}
