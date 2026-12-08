import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import {
  ctrlSequence,
  isReviewableTerminalCommand,
  terminalKeySequence,
  type TerminalInfo,
  type TerminalKey,
} from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { CommandHistory } from '../lib/terminal-history';
import { terminalInputFailureMessage } from '../lib/terminal-input-errors';
import { useHomePreferences } from '../hooks/useHomePreferences';
import { AccountModelPicker, type AccountSelection } from '../components/AccountModelPicker';
import {
  TerminalConsole,
  type TerminalConsoleHandle,
  type TerminalStatus,
} from '../components/TerminalConsole';
import { useMotionPresence } from '../hooks/useMotionPresence';
import { MotionPresence } from '../components/MotionPresence';
import { UiIcon, type UiIconName } from '../components/UiIcon';
import { TerminalOutputSheet } from '../components/TerminalOutputSheet';
import type { WorkspaceSummary } from '../types/workspace';
type Message = { role: 'user' | 'assistant'; content: string };
type KeyBarEntry = { name: string; label?: string; icon?: UiIconName } & (
  { key: TerminalKey } | { data: string }
);
/** Order matters on a narrow phone: the first keys stay visible without scrolling the bar. */
const KEY_BAR: KeyBarEntry[] = [
  { name: 'Escape', label: 'Esc', key: 'escape' },
  { name: 'Tab', label: 'Tab', key: 'tab' },
  { name: 'Up arrow', icon: 'up', key: 'up' },
  { name: 'Down arrow', icon: 'down', key: 'down' },
  { name: 'Left arrow', icon: 'left', key: 'left' },
  { name: 'Right arrow', icon: 'right', key: 'right' },
  { name: 'Enter', label: 'Enter', key: 'enter' },
  { name: 'Control C', label: '^C', data: '\u0003' },
  { name: 'Control D', label: '^D', data: '\u0004' },
  { name: 'Control R', label: '^R', data: '\u0012' },
  { name: 'Home', label: 'Home', key: 'home' },
  { name: 'End', label: 'End', key: 'end' },
  { name: 'Page up', label: 'PgUp', key: 'pageUp' },
  { name: 'Page down', label: 'PgDn', key: 'pageDown' },
];
const histories = new Map<string, CommandHistory>();
export function TerminalView() {
  const [params, setParams] = useSearchParams();
  const sessionId = params.get('sessionId') || undefined;
  const back = params.get('returnTo');
  const returnTo =
    back && /^\/chat(?:[/?]|$)/.test(back) && !back.startsWith('//')
      ? back
      : sessionId && !back
        ? `/chat/${encodeURIComponent(sessionId)}`
        : '/more';
  const home = useHomePreferences();
  const assistant = { name: home.preferences?.names.terminal || 'Minion' },
    console = useRef<TerminalConsoleHandle>(null),
    commandInput = useRef<HTMLTextAreaElement>(null);
  const [terminal, setTerminal] = useState<TerminalInfo | null>(null),
    [status, setStatus] = useState<TerminalStatus>('connecting'),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0);
  const draftRevision = useRef(0);
  function setDraft(value: string) {
    draftRevision.current++;
    setCommand(value);
  }
  const [controls, setControls] = useState(false),
    [adviserOpen, setAdviserOpen] = useState(false),
    [adviserVisited, setAdviserVisited] = useState(false),
    [optionsOpen, setOptionsOpen] = useState(false),
    [destinationOpen, setDestinationOpen] = useState(false);
  const controlsPresence = useMotionPresence(controls, 'disclosure', false);
  const adviserPresence = useMotionPresence(adviserOpen && controls, 'disclosure', false);
  const [destinations, setDestinations] = useState<{ sessionId: string; label: string }[]>([]),
    [search, setSearch] = useState('');
  const [command, setCommand] = useState(''),
    [writing, setWriting] = useState(false),
    [historyOpen, setHistoryOpen] = useState(false),
    [outputOpen, setOutputOpen] = useState(false),
    [ctrl, setCtrl] = useState(false);
  const ctrlRef = useRef(ctrl);
  ctrlRef.current = ctrl;
  const [seed, setSeed] = useState<AccountSelection>(),
    [contextReady, setContextReady] = useState(false),
    [selection, setSelection] = useState<AccountSelection | null>(null),
    [summary, setSummary] = useState<WorkspaceSummary | null>(null);
  const previousSelection = useRef<AccountSelection | null>(null);
  const [question, updateQuestion] = useState(''),
    [review, updateReview] = useState<string | null>(null),
    [messages, setMessages] = useState<Message[]>([]),
    [reply, setReply] = useState<{ text: string; commands: string[] } | null>(null),
    [asking, setAsking] = useState(false),
    [adviceError, setAdviceError] = useState('');
  const adviceRequest = useRef<AbortController | null>(null);
  const questionRevision = useRef(0),
    reviewedOutputRevision = useRef(0);
  function setQuestion(value: string) {
    questionRevision.current++;
    updateQuestion(value);
  }
  function setReview(value: string | null) {
    reviewedOutputRevision.current++;
    updateReview(value);
  }
  const [history, setHistory] = useState(new CommandHistory());
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setTerminal(null);
    setStatus('connecting');
    setError('');
    setReply(null);
    setReview(null);
    setMessages([]);
    setDraft('');
    setHistoryOpen(false);
    adviceRequest.current?.abort();
    void apiFetch('/api/terminals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sessionId ? { sessionId } : {}),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const fallback = 'Terminal unavailable. Retry or choose another environment.';
          let failure: { error?: unknown };
          try {
            failure = await response.json();
          } catch {
            throw Error(fallback);
          }
          throw Error(
            typeof failure?.error === 'string' && failure.error.length <= 500
              ? failure.error
              : fallback,
          );
        }
        const info: TerminalInfo = await response.json();
        if (disposed) return;
        if (!info.id || !['host', 'sandbox'].includes(info.kind))
          throw Error('Invalid terminal response');
        setTerminal(info);
        if (info.state === 'ended') setStatus('ended');
        if (!histories.has(info.id)) {
          if (histories.size >= 20) histories.delete(histories.keys().next().value!);
          histories.set(info.id, new CommandHistory());
        }
        setHistory(histories.get(info.id)!);
      })
      .catch((cause) => {
        if (!disposed) {
          setStatus('unavailable');
          setError(cause instanceof Error ? cause.message : 'Terminal unavailable');
        }
      });
    return () => {
      disposed = true;
      controller.abort();
      adviceRequest.current?.abort();
    };
  }, [sessionId, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    void apiFetch(
      `/api/terminals/context${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
      { signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok) throw Error('Context unavailable');
        const data = await response.json();
        if (!disposed) {
          setSeed(data.selection);
          if (data.summary) setSummary(data.summary);
          setContextReady(true);
        }
      })
      .catch(() => {
        if (!disposed) setContextReady(true);
      });
    return () => {
      disposed = true;
      controller.abort();
    };
    // The original conversation supplies a starting preference; destination changes never replace the adviser account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    let width = window.innerWidth,
      fullHeight = window.visualViewport?.height ?? window.innerHeight;
    const update = () => {
      const height = window.visualViewport?.height ?? window.innerHeight;
      if (window.innerWidth !== width) {
        width = window.innerWidth;
        fullHeight = height;
      }
      fullHeight = Math.max(fullHeight, height);
      root.style.setProperty('--terminal-viewport-height', `${height}px`);
      const active = document.activeElement as HTMLElement | null;
      const editing = !!active?.closest('.terminal-page input,.terminal-page textarea');
      const keyboard = editing && height < fullHeight - 140;
      root.dataset.terminalKeyboard = String(keyboard);
      if (keyboard) {
        if (!active?.closest('.terminal-adviser-panel')) {
          setControls(false);
          setAdviserOpen(false);
        } else requestAnimationFrame(() => active?.scrollIntoView({ block: 'nearest' }));
      }
    };
    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    document.addEventListener('focusin', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      document.removeEventListener('focusin', update);
      root.style.removeProperty('--terminal-viewport-height');
      delete root.dataset.terminalKeyboard;
    };
  }, []);
  const chooseAccount = useCallback((next: AccountSelection | null) => {
    const previous = previousSelection.current;
    if (
      next &&
      previous &&
      (next.accountId !== previous.accountId || next.model !== previous.model)
    ) {
      setMessages([]);
      setReply(null);
      adviceRequest.current?.abort();
    }
    if (next) previousSelection.current = next;
    setSelection(next);
  }, []);
  useLayoutEffect(() => {
    const input = commandInput.current;
    if (input) {
      input.style.height = 'auto';
      input.style.height = `${Math.max(44, Math.min(104, input.scrollHeight + 2))}px`;
    }
  }, [command]);
  async function run() {
    if (!isReviewableTerminalCommand(command) || !terminal || writing || status !== 'connected')
      return;
    const value = command;
    const revision = draftRevision.current;
    setWriting(true);
    setError('');
    try {
      await console.current!.send(`${value}\r`);
      history.add(value);
      if (draftRevision.current === revision) {
        setDraft('');
        console.current?.focus();
      }
    } catch (cause) {
      setError(terminalInputFailureMessage(cause));
    } finally {
      setWriting(false);
    }
  }
  /** Raw key-bar bytes go straight to the PTY; they are never added to command history. */
  function sendRaw(data: string): Promise<boolean> {
    if (status !== 'connected' || !console.current) return Promise.resolve(false);
    setError('');
    return console.current.send(data).then(
      () => true,
      (cause) => {
        setError(terminalInputFailureMessage(cause));
        return false;
      },
    );
  }
  /** Hands a drafted command to the shell for completion; the draft stays until acknowledged. */
  async function completeDraft() {
    if (!isReviewableTerminalCommand(command)) {
      setError('Remove invisible control characters before running this command.');
      return;
    }
    const revision = draftRevision.current;
    if ((await sendRaw(`${command}\t`)) && draftRevision.current === revision) setDraft('');
  }
  function pressKey(entry: KeyBarEntry) {
    const withCtrl = ctrlRef.current;
    setCtrl(false);
    if ('data' in entry) return void sendRaw(entry.data);
    // A drafted command goes to the shell's line editor first, so Tab completes it
    // and Enter runs it exactly as typed.
    if (!withCtrl && command && (entry.key === 'tab' || entry.key === 'enter'))
      return void (entry.key === 'enter' ? run() : completeDraft());
    void sendRaw(
      terminalKeySequence(entry.key, {
        applicationCursor: console.current?.applicationCursor() ?? false,
        ctrl: withCtrl,
      }),
    );
  }
  useEffect(() => {
    const input = commandInput.current;
    if (!input) return;
    // With Ctrl armed, the next typed character becomes its control byte instead of draft
    // text. A character without a Ctrl form is typed normally, as in the terminal itself.
    const intercept = (event: InputEvent) => {
      if (!ctrlRef.current || event.inputType !== 'insertText' || !event.data) return;
      setCtrl(false);
      const control = ctrlSequence(event.data);
      if (control === null) return;
      event.preventDefault();
      void sendRaw(control);
    };
    input.addEventListener('beforeinput', intercept);
    return () => input.removeEventListener('beforeinput', intercept);
  });
  function recall(direction: 'previous' | 'next') {
    setDraft(direction === 'previous' ? history.previous(command) : history.next());
    commandInput.current?.focus();
  }
  function stage(value: string) {
    if (!isReviewableTerminalCommand(value)) {
      setError('Remove invisible control characters before running this command.');
      return;
    }
    setError('');
    setDraft(value);
    setHistoryOpen(false);
    commandInput.current?.focus();
  }
  async function ask() {
    if (!selection?.accountId || !terminal || !question.trim() || asking) return;
    const controller = new AbortController();
    const submittedQuestionRevision = questionRevision.current;
    const submittedOutputRevision = reviewedOutputRevision.current;
    adviceRequest.current = controller;
    setAsking(true);
    setAdviceError('');
    const next: Message[] = [...messages.slice(-10), { role: 'user', content: question.trim() }];
    try {
      const response = await apiFetch(`/api/terminals/${encodeURIComponent(terminal.id)}/advice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...selection,
          messages: next,
          ...(review !== null ? { output: review } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok)
        throw Error('Adviser unavailable. Check the selected account, model and thinking mode.');
      const result = await response.json();
      if (controller.signal.aborted) return;
      setReply(result);
      const retained = next.map((message, index) =>
        index === next.length - 1 && review
          ? { ...message, content: `${message.content}\n\nReviewed terminal output:\n${review}` }
          : message,
      );
      setMessages([...retained, { role: 'assistant', content: result.text.slice(0, 8192) }]);
      if (questionRevision.current === submittedQuestionRevision) setQuestion('');
      if (reviewedOutputRevision.current === submittedOutputRevision) setReview(null);
    } catch {
      if (!controller.signal.aborted)
        setAdviceError('Adviser unavailable. Check the selected account, model and thinking mode.');
    } finally {
      if (adviceRequest.current === controller) setAsking(false);
    }
  }
  async function openDestinations() {
    setDestinationOpen((value) => !value);
    setSearch('');
    try {
      const response = await apiFetch('/api/terminals/destinations');
      if (!response.ok) throw Error();
      setDestinations(await response.json());
    } catch {
      setError('Chat sandbox list unavailable');
    }
  }
  function chooseDestination(id?: string) {
    const next = new URLSearchParams(params);
    if (id) next.set('sessionId', id);
    else next.delete('sessionId');
    next.set('returnTo', returnTo);
    setParams(next);
    setDestinationOpen(false);
  }
  async function end() {
    if (!terminal) return;
    try {
      const response = await apiFetch(`/api/terminals/${encodeURIComponent(terminal.id)}/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) throw Error();
      setStatus('ended');
      setOptionsOpen(false);
    } catch {
      setError('Terminal could not be ended');
    }
  }
  return (
    <main className="workspace-page terminal-page">
      <header className="terminal-heading">
        <Link
          to={returnTo}
          aria-label={returnTo.startsWith('/chat') ? 'Back to chat' : 'Back to More'}
        >
          <UiIcon name="back" />
        </Link>
        <div className="terminal-heading-title">
          <h1>Terminal</h1>
          <small>{terminal?.label ?? (sessionId ? 'Chat environment' : 'Your Mac')}</small>
        </div>
        <button
          type="button"
          aria-label="Copy or send output"
          aria-haspopup="dialog"
          disabled={!terminal || terminal.state !== 'running'}
          onClick={() => setOutputOpen(true)}
        >
          <UiIcon name="copy" />
        </button>
        <button
          type="button"
          className="terminal-adviser-toggle"
          title={`${assistant.name} · ${summary?.profile ?? 'Adviser'} · ${summary?.model ?? 'Choose account and model'} · ${summary?.thinking ?? ''}`}
          aria-label={`${adviserOpen ? 'Hide' : 'Show'} ${assistant.name}`}
          aria-expanded={adviserOpen}
          onClick={() => {
            setControls(!adviserOpen);
            setAdviserVisited(true);
            setAdviserOpen((value) => !value);
          }}
        >
          <UiIcon name="agents" />
        </button>
        <button
          type="button"
          aria-label={controls ? 'Collapse controls' : 'Show controls'}
          aria-expanded={controls}
          onClick={() => {
            if (controls) setAdviserOpen(false);
            setControls((value) => !value);
          }}
        >
          <UiIcon name={controls ? 'up' : 'down'} />
        </button>
        <button
          type="button"
          aria-label="Terminal options"
          aria-expanded={optionsOpen}
          onClick={() => setOptionsOpen((value) => !value)}
        >
          <UiIcon name="more" />
        </button>
        <MotionPresence open={optionsOpen} className="terminal-options" kind="popover">
          <button
            type="button"
            disabled={!terminal || status === 'ended'}
            onClick={() => void end()}
          >
            End terminal session
          </button>
          <button
            type="button"
            disabled={status !== 'connected'}
            onClick={() => {
              void console.current
                ?.scroll(null)
                .catch(() => setError('Terminal history unavailable'));
              setOptionsOpen(false);
            }}
          >
            Return to live output
          </button>
          <button
            type="button"
            disabled={status !== 'connected'}
            onClick={() => {
              void console.current
                ?.scroll(-20)
                .catch(() => setError('Terminal history unavailable'));
              setOptionsOpen(false);
            }}
          >
            Scroll output up
          </button>
          <button
            type="button"
            disabled={status !== 'connected'}
            onClick={() => {
              void console.current
                ?.scroll(20)
                .catch(() => setError('Terminal history unavailable'));
              setOptionsOpen(false);
            }}
          >
            Scroll output down
          </button>
          <p className="workspace-muted">Closing this page keeps your shell running.</p>
        </MotionPresence>
      </header>
      <section
        ref={controlsPresence.ref}
        className="terminal-controls"
        aria-label="Terminal controls"
        hidden={!controlsPresence.present}
        inert={!controls}
        aria-hidden={!controls || undefined}
      >
        {adviserVisited && (
          <div
            ref={adviserPresence.ref}
            className="terminal-adviser-panel"
            hidden={!adviserPresence.present}
            inert={!adviserOpen || !controls}
            aria-hidden={!adviserOpen || !controls || undefined}
          >
            <div className="terminal-adviser-pickers">
              {contextReady ? (
                <AccountModelPicker
                  scope="adviser"
                  sessionId={null}
                  preferredModel={seed?.model ?? ''}
                  initialSelection={seed}
                  requireExplicitSelection={!seed}
                  disabled={asking}
                  onChange={chooseAccount}
                  onSummaryChange={setSummary}
                />
              ) : (
                <span>Loading adviser preferences…</span>
              )}
            </div>
            <p className="workspace-muted terminal-adviser-boundary">
              Advice uses the selected account and reviewed text on Local Mac. You run commands.
              Choose a connected adviser account.
            </p>
            {reply && (
              <div className="terminal-adviser-response">
                <ReactMarkdown>{reply.text}</ReactMarkdown>
                {reply.commands.map((value, index) => (
                  <button
                    key={index}
                    type="button"
                    className="terminal-suggestion"
                    aria-label={`Use ${value}`}
                    onClick={() => stage(value)}
                  >
                    <code>{value}</code>
                    <span>Use command ↘</span>
                  </button>
                ))}
              </div>
            )}
            {review !== null && (
              <label className="terminal-reviewed">
                Reviewed output
                <textarea
                  aria-label="Reviewed output"
                  value={review}
                  maxLength={16384}
                  onChange={(event) => setReview(event.target.value)}
                />
                <small>Remove secrets before sending.</small>
                <button type="button" onClick={() => setReview(null)}>
                  Remove output
                </button>
              </label>
            )}
            <form
              className="terminal-adviser-input"
              onSubmit={(event) => {
                event.preventDefault();
                void ask();
              }}
            >
              <input
                aria-label={`Ask ${assistant.name}`}
                placeholder={`Ask ${assistant.name}…`}
                maxLength={8192}
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
              />
              <button
                className="workspace-primary"
                aria-label="Ask adviser"
                disabled={!selection || asking || !question.trim()}
              >
                {asking ? 'Thinking…' : 'Ask'}
              </button>
            </form>
            {adviceError && <p role="alert">{adviceError}</p>}
          </div>
        )}
        <div className="terminal-destination-row">
          <button
            type="button"
            aria-label="Choose terminal destination"
            aria-expanded={destinationOpen}
            onClick={() => void openDestinations()}
          >
            <UiIcon name={terminal?.kind === 'sandbox' ? 'files' : 'panel'} />
            <span>
              <strong>{terminal?.label ?? (sessionId ? 'Chat environment' : 'Your Mac')}</strong>
              <small>
                {terminal?.cwd ?? (status === 'unavailable' ? 'Unavailable' : 'Connecting…')}
              </small>
            </span>
            <UiIcon name="down" />
          </button>
          <button
            type="button"
            aria-label="Share output"
            disabled={!terminal}
            onClick={() => {
              setReview(console.current?.reviewOutput() ?? '');
              setAdviserVisited(true);
              setAdviserOpen(true);
            }}
          >
            <UiIcon name="send" />
          </button>
        </div>
        {destinationOpen && (
          <div className="terminal-destination-picker">
            <button type="button" onClick={() => chooseDestination()}>
              Your Mac
            </button>
            <label>
              Choose a chat’s sandbox
              <input
                aria-label="Find chat sandbox"
                placeholder="Search by chat name…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <div>
              {destinations
                .filter((item) => item.label.toLowerCase().includes(search.toLowerCase()))
                .map((item) => (
                  <button
                    key={item.sessionId}
                    type="button"
                    onClick={() => chooseDestination(item.sessionId)}
                  >
                    {item.label}
                  </button>
                ))}
              {!destinations.length && (
                <p className="workspace-muted">No chat sandboxes available.</p>
              )}
            </div>
          </div>
        )}
      </section>
      <div className="terminal-output">
        {terminal?.state === 'running' ? (
          <TerminalConsole
            key={`${terminal.id}:${attempt}`}
            ref={console}
            terminalId={terminal.id}
            onStatus={setStatus}
            onError={setError}
            ctrlLatched={ctrl}
            onCtrlConsumed={() => setCtrl(false)}
            onLongPress={() => setOutputOpen(true)}
          />
        ) : (
          <p className="workspace-muted">
            {status === 'ended'
              ? 'The saved shell has ended.'
              : status === 'unavailable'
                ? 'Unable to open terminal'
                : 'Opening terminal…'}
          </p>
        )}
      </div>
      <div className="terminal-command-area">
        {historyOpen && (
          <section className="terminal-history" aria-label="Command history">
            <h2>History</h2>
            {[...history.entries].reverse().map((value, index) => (
              <button key={index} type="button" onClick={() => stage(value)}>
                <code>{value}</code>
              </button>
            ))}
            {!history.entries.length && (
              <p className="workspace-muted">Commands you run here appear here.</p>
            )}
          </section>
        )}
        <form
          className="terminal-command-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <textarea
            rows={1}
            ref={commandInput}
            aria-label="Command"
            value={command}
            maxLength={8192}
            placeholder="Type a command…"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => {
              setDraft(event.target.value);
              if (event.target.value.trim() && !isReviewableTerminalCommand(event.target.value))
                setError('Remove invisible control characters before running this command.');
              else setError('');
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void run();
              }
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                const edge =
                  event.key === 'ArrowUp'
                    ? event.currentTarget.selectionStart === 0
                    : event.currentTarget.selectionEnd === command.length;
                if (!command.includes('\n') || edge) {
                  event.preventDefault();
                  recall(event.key === 'ArrowUp' ? 'previous' : 'next');
                }
              }
            }}
          />
          <button
            className="workspace-primary"
            aria-label="Run command"
            disabled={!isReviewableTerminalCommand(command) || writing || status !== 'connected'}
          >
            Run
          </button>
        </form>
        <div
          className="terminal-keybar"
          role="toolbar"
          aria-label="Terminal keys"
          // Keep focus (and the phone keyboard) on the field being typed into.
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
        >
          <button
            type="button"
            aria-label="Control"
            aria-pressed={ctrl}
            disabled={status !== 'connected'}
            onClick={() => setCtrl((value) => !value)}
          >
            Ctrl
          </button>
          {KEY_BAR.map((entry) => (
            <button
              key={entry.name}
              type="button"
              aria-label={entry.name}
              disabled={status !== 'connected'}
              onClick={() => pressKey(entry)}
            >
              {entry.icon ? <UiIcon name={entry.icon} size={16} /> : entry.label}
            </button>
          ))}
          <button
            type="button"
            aria-label="Command history"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((value) => !value)}
          >
            <UiIcon name="clock" size={16} />
          </button>
        </div>
        <div
          className={`terminal-status${status === 'connected' ? ' terminal-status-quiet' : ''}`}
          role="status"
        >
          {status === 'connected'
            ? 'Connected'
            : status === 'ended'
              ? 'Session ended'
              : status === 'reconnecting'
                ? 'Reconnecting…'
                : status === 'unavailable'
                  ? 'Unavailable'
                  : 'Connecting…'}
          {!adviserOpen ? ' · Adviser collapsed' : ''}
          {(status === 'unavailable' || status === 'ended') && (
            <button type="button" onClick={() => setAttempt((value) => value + 1)}>
              {status === 'ended' ? 'Start new shell' : 'Retry'}
            </button>
          )}
        </div>
        {error && (
          <p className="terminal-error" role="alert">
            {error}
          </p>
        )}
      </div>
      {terminal && (
        <TerminalOutputSheet
          open={outputOpen}
          terminalId={terminal.id}
          source={terminal.label}
          submittedCommands={history.entries}
          visibleScreen={() => console.current?.reviewOutput() ?? ''}
          adviserName={assistant.name}
          onClose={() => setOutputOpen(false)}
          onAskAdviser={(text) => {
            setReview(text);
            setControls(true);
            setAdviserVisited(true);
            setAdviserOpen(true);
          }}
        />
      )}
    </main>
  );
}
