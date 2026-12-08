import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { HomeDialog } from './HomeDialog';
import { UiIcon } from './UiIcon';
import { MitzoApiClient } from '@mitzo/client';
import { apiFetch } from '../lib/api-fetch';
import { copyToClipboard } from '../lib/clipboard';
import { terminalOutputScopes } from '../lib/terminal-output-scopes';
import { appendConversationDraftText } from '../hooks/useDraft';
import { useSessionSearch } from '../hooks/useSessionSearch';
import { newChatPathWithDraft } from '../lib/chat-drafts';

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
const api = new MitzoApiClient(apiFetch);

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
  const search = useSessionSearch();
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
    void api
      .getTerminalText(terminalId, controller.signal)
      .then((result) => setCapture({ ...result, screenOnly: false }))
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
    search.clear();
    setChatError('');
    if (chats) return;
    void api
      .listSessionChoices()
      .then(setChats)
      .catch(() => setChatError('Couldn’t load recent chats. Search, or start a new chat.'));
  }

  function sendTo(chat?: ChatChoice) {
    setChatError('');
    const block = chatPromptForTerminalOutput(outgoing, outgoingLabel, source);
    // The output travels through draft storage, never the URL, so it stays out of
    // browser history and request headers and is gone once the draft is edited or sent.
    let path: string;
    if (chat) {
      if (!appendConversationDraftText(chat.id, block)) {
        setChatError('Couldn’t add the output to that chat’s message box. Retry or copy it.');
        return;
      }
      path = `/chat/${encodeURIComponent(chat.id)}`;
    } else {
      try {
        path = newChatPathWithDraft(block);
      } catch {
        setChatError('Couldn’t save the new chat draft. Retry or copy the output.');
        return;
      }
    }
    onClose();
    navigate(path);
  }

  const searching = !!search.query.trim();
  const shown: ChatChoice[] = searching
    ? search.results.map((result) => ({
        id: result.sessionId,
        summary: result.summary ?? '',
      }))
    : (chats ?? []);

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
              value={search.query}
              placeholder="Search all chats…"
              onChange={(event) => search.setQuery(event.target.value)}
            />
          </label>
          <p className="terminal-output-note">{searching ? 'Search results' : 'Recent chats'}</p>
          <ul aria-label="Chats">
            <li>
              <button type="button" onClick={() => sendTo()}>
                <UiIcon name="plus" size={16} />
                New chat
              </button>
            </li>
            {shown.map((chat) => (
              <li key={chat.id}>
                <button type="button" onClick={() => sendTo(chat)}>
                  <UiIcon name="chats" size={16} />
                  <span>{chat.summary || 'Untitled chat'}</span>
                </button>
              </li>
            ))}
          </ul>
          {(searching ? search.searching : chats === null && !chatError) && (
            <p className="terminal-output-note" role="status">
              {searching ? 'Searching…' : 'Loading chats…'}
            </p>
          )}
          {searching && !search.searching && !search.error && !shown.length && (
            <p className="terminal-output-note">No matching chats.</p>
          )}
          {searching && search.error && (
            <p className="terminal-output-error" role="alert">
              {search.error}{' '}
              <button type="button" className="home-text-action" onClick={search.retry}>
                Retry
              </button>
            </p>
          )}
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
