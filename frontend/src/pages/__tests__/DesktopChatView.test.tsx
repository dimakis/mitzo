import { useImperativeHandle } from 'react';
import { createChatDraft, saveChatDraft } from '../../lib/chat-drafts';
// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { createTestStore } from '../../test-utils/createTestStore';
import { MitzoStoreProvider } from '@mitzo/client/hooks';
import { INITIAL_MESSAGES_STATE, messagesReducer } from '@mitzo/client';
vi.mock('../../hooks/useSessionLaunchDefaults', async () => ({
  useSessionLaunchDefaults: (await import('../../test-utils/no-session-launch-defaults'))
    .noSessionLaunchDefaults,
}));

function openAgentSettings() {
  const trigger = screen.getByRole('button', { name: /^Workspace controls,/ });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
}
async function confirmAccount(accountId: string) {
  openAgentSettings();
  openAgentSettings();
  fireEvent.change(await screen.findByRole('combobox', { name: 'Account' }), {
    target: { value: accountId },
  });
}

// Route wiring tests exercise the existing controls directly. The real sheet
// navigation, retained editors and summary layout are covered by QuickChatSettings
// unit tests and the all-intercept local-first/multi-runtime browser suites.
vi.mock('../../lib/quick-settings-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/quick-settings-context')>()),
  useQuickSettings: () => null,
}));

vi.mock('../../components/RepositoryChatPicker', () => ({
  RepositoryChatPicker: ({
    onChange,
  }: {
    onChange: (value: { blocked: boolean; repositoryWorkspaceId?: string }) => void;
  }) => (
    <>
      <button onClick={() => onChange({ blocked: true })}>Block repository launch</button>
      <button
        onClick={() =>
          onChange({
            blocked: false,
            repositoryWorkspaceId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
          })
        }
      >
        Ready repository launch
      </button>
    </>
  ),
}));

const voiceMocks = vi.hoisted(() => ({
  speak: vi.fn(),
  stopSpeaking: vi.fn(),
}));

vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: {
    on: vi.fn(() => vi.fn()),
    onConnectionChange: vi.fn(() => vi.fn()),
    connected: false,
  },
}));

// Mock all heavy sub-components to isolate DesktopChatView wiring
vi.mock('../../components/DesktopShell', () => ({
  DesktopShell: ({ left, center, right, statusBar }: Record<string, React.ReactNode>) => (
    <div>
      <div data-testid="left">{left}</div>
      <div data-testid="center">{center}</div>
      <div data-testid="right">{right}</div>
      {statusBar && <div data-testid="status">{statusBar}</div>}
    </div>
  ),
}));

vi.mock('../../components/SessionPanel', () => ({
  SessionPanel: () => <div data-testid="session-panel">SessionPanel</div>,
}));

vi.mock('../../components/CommandCenter', () => ({
  CommandCenter: () => <div data-testid="command-center">CommandCenter</div>,
}));

vi.mock('../../components/ChatArea', () => ({
  ChatArea: ({
    messages,
    currentByMessage,
    earlierMessages,
    replyOriginals,
  }: {
    messages: unknown[];
    currentByMessage?: Record<string, unknown>;
    earlierMessages?: { onLoad(): void };
    replyOriginals?: unknown[];
  }) => (
    <div data-testid="chat-area">
      <span>Messages: {messages.length}</span>
      <span data-testid="active-seats">
        Active seats: {Object.keys(currentByMessage ?? {}).length}
      </span>
      <span data-testid="reply-originals">{replyOriginals?.length ?? 0}</span>
      {earlierMessages && (
        <button type="button" onClick={earlierMessages.onLoad}>
          Show earlier messages
        </button>
      )}
    </div>
  ),
}));

vi.mock('../../components/VoiceSettings', () => ({
  VoiceSettings: () => <div data-testid="voice-settings">Voice</div>,
}));

vi.mock('../../components/WebSearchConsent', () => ({
  WebSearchConsent: ({ connectionId }: { connectionId: string | null }) => (
    <span data-testid="web-search-connection">{connectionId ?? 'none'}</span>
  ),
}));

vi.mock('../../components/ChatInput', () => ({
  ChatInput: ({
    externalContextBlocks,
    sendDisabledReason,
    onSend,
    onStop,
    running,
    composerGeneration,
    collaboration,
    settings,
    sendLabel,
    draftControl,
  }: {
    externalContextBlocks?: string[];
    sendDisabledReason?: string;
    onStop: () => void;
    running: boolean;
    composerGeneration?: number;
    collaboration?: React.ReactNode;
    settings?: React.ReactNode;
    sendLabel?: string;
    draftControl?: { current: import('../../components/ChatInput').ChatInputDraftControl | null };
    onSend: (
      text: string,
      images?: never[],
      context?: string[],
      receipt?: (status: 'accepted' | 'failed' | 'uncertain') => void,
      assigned?: (id: string) => void,
    ) => boolean;
  }) => {
    useImperativeHandle(draftControl, () => ({
      storageKey: undefined,
      clear: () => {},
      flush: () => true,
    }));
    return (
      <div data-testid="chat-input">
        <span>{sendDisabledReason}</span>
        {settings}
        {collaboration}
        <span data-testid="send-label">{sendLabel}</span>
        <span data-testid="composer-running">{String(running)}</span>
        <span data-testid="composer-generation">{composerGeneration}</span>
        <button onClick={onStop}>Test Stop</button>
        <button
          disabled={!!sendDisabledReason}
          onClick={() =>
            onSend(
              'hello',
              undefined,
              undefined,
              () => {},
              () => {},
            )
          }
        >
          Test send
        </button>
        external: {externalContextBlocks ? externalContextBlocks.length : 'none'}
      </div>
    );
  },
}));

vi.mock('../../components/StatusBar', () => ({
  StatusBar: ({ connected }: { connected: boolean }) => (
    <div data-testid="status-bar">connected: {String(connected)}</div>
  ),
}));

vi.mock('../../hooks/useVoice', () => ({
  useVoice: () => ({
    available: false,
    recording: false,
    transcribing: false,
    micBlocked: false,
    ttsAvailable: true,
    ttsEnabled: true,
    speaking: false,
    voices: [],
    selectedVoice: '',
    speak: voiceMocks.speak,
    stopSpeaking: voiceMocks.stopSpeaking,
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    cancelRecording: vi.fn(),
    setVoice: vi.fn(),
    partialTranscript: '',
  }),
}));

import { DesktopChatView } from '../DesktopChatView';

function createMockStore() {
  const store = createTestStore();
  store.setState({
    getTransportConnectionId: () => null,
    sessions: { list: [], active: null, loading: false },
    messages: INITIAL_MESSAGES_STATE,
    connection: { status: 'connected', clientId: null },
    permissions: { pending: null },
    tasks: {
      tree: [],
      loopStatus: {
        state: 'idle',
        goalId: null,
        activeTaskId: null,
        progress: null,
        specMode: false,
        awaitingApproval: false,
        spawnEnabled: false,
      },
    },
    workload: { items: [], profiles: [] },
    inbox: { items: [], count: 0 },
    calendar: { events: [], sprints: [] },
    todos: { items: [], profiles: [] },
    config: { contextBlocks: {}, skills: [], mode: 'agent', modelId: 'claude-sonnet-4-6' },
    tokens: {
      agentContext: 0,
      contextCeiling: 200_000,
      sessionTotal: 0,
      numTurns: 0,
      turnIndex: 0,
      numCompactions: 0,
    },
    progress: { blocks: {}, toolIndex: {} },
    sendError: null,
    sendStatus: null,
    historyLoading: false,
    historyError: null,
    modeChangeReady: true,
    dispatchMessages: vi.fn(),
    getConnectionId: () => null,
    switchSession: vi.fn().mockResolvedValue(undefined),
    newSession: vi.fn(),
    sendMessage: vi.fn(),
    interruptMessage: vi.fn(),
    stopGeneration: vi.fn(),
    respondToPermission: vi.fn(),
    expirePermission: vi.fn(),
    setMode: vi.fn(),
    setModel: vi.fn(),
    loadSessions: vi.fn().mockResolvedValue(undefined),
    refreshSessions: vi.fn().mockResolvedValue(undefined),
    fetchSessionMeta: vi.fn().mockResolvedValue(undefined),
    loadTasks: vi.fn().mockResolvedValue(undefined),
    loadLoopStatus: vi.fn().mockResolvedValue(undefined),
    createTask: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(undefined),
    deleteTask: vi.fn().mockResolvedValue(undefined),
    startLoop: vi.fn().mockResolvedValue(undefined),
    pauseLoop: vi.fn().mockResolvedValue(undefined),
    resumeLoop: vi.fn().mockResolvedValue(undefined),
    stopLoop: vi.fn().mockResolvedValue(undefined),
    setSpawnEnabled: vi.fn().mockResolvedValue(undefined),
    approveTask: vi.fn().mockResolvedValue(undefined),
    rejectTask: vi.fn().mockResolvedValue(undefined),
    approveSpec: vi.fn().mockResolvedValue(undefined),
    rejectSpec: vi.fn().mockResolvedValue(undefined),
    refreshTasks: vi.fn(),
    loadInbox: vi.fn().mockResolvedValue(undefined),
    loadTodos: vi.fn().mockResolvedValue(undefined),
    pendingSession: null,
    setPendingSession: vi.fn(),
    clearPendingSession: vi.fn(),
    invalidateAuthentication: vi.fn(),
    restoreAuthentication: vi.fn(),
    forceReconnect: vi.fn(),
    sendSuspend: vi.fn(),
    closeSession: vi.fn().mockResolvedValue(undefined),
  });
  store.setState({
    dispatchMessages: (action) =>
      store.setState((state) => ({ messages: messagesReducer(state.messages, action) })),
  });
  return store;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve([
          { id: 'test', label: 'Test account', models: [{ id: 'luna', label: 'Luna' }] },
        ]),
    }),
  );
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.clearAllMocks();
});

function renderWithRouter(sessionId?: string) {
  const path = sessionId ? `/chat/${sessionId}` : '/chat';
  const store = createMockStore();
  return render(
    <MemoryRouter initialEntries={[path]}>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
}

describe('DesktopChatView', () => {
  it('submits an existing conversation prompt while the event stream reconnects without adding a notice', async () => {
    vi.mocked(fetch).mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            String(url).endsWith('/meta')
              ? {
                  sessionType: 'chat',
                  accountBinding: {
                    accountId: 'work',
                    accountLabel: 'Work',
                    model: 'luna-fixture',
                  },
                  modelSelection: {
                    model: 'luna-fixture',
                    models: [{ id: 'luna-fixture', label: 'Luna' }],
                  },
                }
              : String(url).endsWith('/symposium/status')
                ? { sessionId: 'existing-chat', config: null, seats: [] }
                : [],
          ),
        ),
    );
    const store = createMockStore();
    store.setState({
      sessions: { ...store.getState().sessions, active: 'existing-chat' },
      connection: { status: 'disconnected', clientId: null },
    });
    render(
      <MemoryRouter initialEntries={['/chat/existing-chat']}>
        <Routes>
          <Route
            path="/chat/:sessionId"
            element={
              <MitzoStoreProvider value={store}>
                <DesktopChatView />
              </MitzoStoreProvider>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Test send' }));
    expect(store.getState().sendMessage).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({ onDelivery: expect.any(Function) }),
    );
    expect(store.getState().messages.messages).toHaveLength(0);
  });
  it('passes genuine draft resets to the composer independently of session assignment', () => {
    const store = createMockStore();
    store.setState({ chatDraftRevision: 3 });
    render(
      <MemoryRouter>
        <MitzoStoreProvider value={store}>
          <DesktopChatView />
        </MitzoStoreProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('composer-generation').textContent).toBe('3');
    act(() => store.setState({ chatDraftRevision: 4 }));
    expect(screen.getByTestId('composer-generation').textContent).toBe('4');
  });

  it('updates web-search consent when the connection ID changes without a status change', () => {
    const store = createMockStore();
    store.setState({
      connection: { ...store.getState().connection, clientId: 'connection-one' },
    });
    render(
      <MemoryRouter>
        <MitzoStoreProvider value={store}>
          <DesktopChatView />
        </MitzoStoreProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('web-search-connection').textContent).toBe('connection-one');

    act(() =>
      store.setState({
        connection: { ...store.getState().connection, clientId: 'connection-two' },
      }),
    );
    expect(screen.getByTestId('web-search-connection').textContent).toBe('connection-two');
  });

  it('passes concurrent seat streams to the shared ChatArea', () => {
    const store = createMockStore();
    store.setState((state) => ({
      messages: {
        ...state.messages,
        currentByMessage: {
          reviewer: { messageId: 'reviewer', blocks: new Map(), blockOrder: [] },
          architect: { messageId: 'architect', blocks: new Map(), blockOrder: [] },
        },
      },
    }));
    render(
      <MemoryRouter>
        <MitzoStoreProvider value={store}>
          <DesktopChatView />
        </MitzoStoreProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('active-seats').textContent).toContain('Active seats: 2');
  });
  it('offers older history and reply originals for a partially loaded chat', () => {
    const store = createMockStore();
    const loadOlderMessages = vi.fn(async () => {});
    store.setState((state) => ({
      sessions: { ...state.sessions, active: 'paged' },
      historyWindow: { sessionId: 'paged', olderBefore: 10 },
      historyReplyOriginals: [{ messageId: 'origin', role: 'user', blocks: [] }],
      loadOlderMessages,
    }));
    render(
      <MemoryRouter>
        <MitzoStoreProvider value={store}>
          <DesktopChatView />
        </MitzoStoreProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('reply-originals').textContent).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);
    // Complete history offers nothing further.
    act(() => store.setState({ historyWindow: { sessionId: 'paged', olderBefore: null } }));
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('renders three-panel layout', () => {
    renderWithRouter();
    expect(screen.getByTestId('session-panel')).toBeTruthy();
    expect(screen.getByTestId('chat-area')).toBeTruthy();
    expect(screen.getByTestId('command-center')).toBeTruthy();
  });

  it('renders session panel in left slot', () => {
    renderWithRouter();
    const left = screen.getByTestId('left');
    expect(left.querySelector('[data-testid="session-panel"]')).toBeTruthy();
  });

  it('renders chat area and input in center slot', () => {
    renderWithRouter();
    const center = screen.getByTestId('center');
    expect(center.querySelector('[data-testid="chat-area"]')).toBeTruthy();
    expect(center.querySelector('[data-testid="chat-input"]')).toBeTruthy();
  });

  it('renders command center in right slot', () => {
    renderWithRouter();
    const right = screen.getByTestId('right');
    expect(right.querySelector('[data-testid="command-center"]')).toBeTruthy();
  });

  it('renders status bar', () => {
    renderWithRouter();
    expect(screen.getByTestId('status-bar')).toBeTruthy();
  });

  it('lets ChatInput manage its own context selection', () => {
    renderWithRouter();
    expect(screen.getByTestId('chat-input').textContent).toContain('external: none');
  });

  it('renders model selector and mode pills in center header', async () => {
    renderWithRouter();
    const center = screen.getByTestId('center');
    expect(await screen.findByLabelText('Model')).toBeTruthy();
    expect(center.querySelector('.mode-pills')).toBeTruthy();
  });

  it('keeps the voice picker without exposing an automatic response-speech toggle', () => {
    renderWithRouter();
    expect(screen.getByTestId('voice-settings')).toBeTruthy();
    expect(screen.queryByTitle(/text-to-speech/)).toBeNull();
  });

  it('does not speak when an assistant response completes', async () => {
    const store = createMockStore();
    render(
      <MemoryRouter>
        <MitzoStoreProvider value={store}>
          <DesktopChatView />
        </MitzoStoreProvider>
      </MemoryRouter>,
    );

    act(() => {
      const dispatch = store.getState().dispatchMessages;
      dispatch({ type: 'MESSAGE_START', messageId: 'assistant-response' });
      dispatch({
        type: 'BLOCK_START',
        messageId: 'assistant-response',
        blockId: 'text',
        blockType: 'text',
      });
      dispatch({
        type: 'BLOCK_DELTA',
        messageId: 'assistant-response',
        blockId: 'text',
        blockType: 'text',
        delta: 'Do not auto-play me',
      });
      dispatch({ type: 'MESSAGE_END', messageId: 'assistant-response' });
    });

    expect(await screen.findByText('Messages: 1')).toBeTruthy();
    expect(voiceMocks.speak).not.toHaveBeenCalled();
  });
});

it('uses the account catalog on desktop and sends the explicit subscription choice', async () => {
  vi.mocked(fetch).mockResolvedValue({
    ok: true,
    json: async () => [
      { id: 'personal', label: 'My subscription', models: [{ id: 'luna', label: 'Luna' }] },
    ],
  } as Response);
  const store = createMockStore();
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  openAgentSettings();
  await screen.findByLabelText('Account');
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('luna');
  fireEvent.click(screen.getByRole('button', { name: /^Workspace/ }));
  await confirmAccount('personal');
  fireEvent.click(screen.getByText('Test send'));
  expect(store.getState().sendMessage).toHaveBeenCalledWith(
    'hello',
    expect.objectContaining({
      accountId: 'personal',
      model: 'luna',
      onDelivery: expect.any(Function),
      onSessionAssigned: expect.any(Function),
    }),
  );
});

it('explains why sending is disabled while desktop accounts load', () => {
  vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
  const store = createMockStore();
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  expect(screen.getByText('Select an account before sending.')).toBeTruthy();
  expect((screen.getByText('Test send') as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the active mode selected until the store receives server confirmation', async () => {
  const store = createMockStore();
  store.setState((s) => ({ sessions: { ...s.sessions, active: 'active-session' } }));
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: /^Workspace/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Auto' }));
  expect(store.getState().setMode).toHaveBeenCalledWith('auto');
  expect(screen.getByRole('button', { name: 'Agent' }).className).toContain('mode-pill--active');
  expect(screen.getByRole('button', { name: 'Auto' }).className).not.toContain('mode-pill--active');
});

it('disables mode controls while a new chat starts', () => {
  const store = createMockStore();
  store.setState({ modeChangeReady: false });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: /^Workspace/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
  expect(store.getState().setMode).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: 'Auto' }) as HTMLButtonElement).disabled).toBe(true);
});

it('shows reconnecting in collapsed workspace settings when disconnected', () => {
  const store = createMockStore();
  store.setState((s) => ({ connection: { ...s.connection, status: 'disconnected' } }));
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  const toggle = screen.getByRole('button', { name: /^Workspace/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.getElementById(toggle.getAttribute('aria-describedby')!)?.textContent).toBe(
    'Reconnecting',
  );
});

it('offers explicit collaboration for an ordinary desktop conversation without automatic work reads', async () => {
  const requests: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url) => {
    requests.push(String(url));
    return new Response(
      JSON.stringify(
        String(url).endsWith('/meta')
          ? {
              sessionType: 'chat',
              accountBinding: { accountId: 'test', accountLabel: 'Test account', model: 'luna' },
              modelSelection: { model: 'luna', models: [{ id: 'luna', label: 'Luna' }] },
            }
          : String(url).endsWith('/symposium/status')
            ? { sessionId: 'active-session', config: null, seats: [] }
            : [{ id: 'test', label: 'Test account', models: [{ id: 'luna', label: 'Luna' }] }],
      ),
    );
  });
  const store = createMockStore();
  store.setState((state) => ({ sessions: { ...state.sessions, active: 'active-session' } }));
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  expect(screen.queryByRole('button', { name: 'Add agent' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Workspace controls/ }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Symposium collaboration' })).toBeTruthy(),
  );
  expect(screen.queryByRole('button', { name: 'Add agent' })).toBeNull();
  expect(requests.some((url) => /\/(outputs|contributors)(?:\?|$)/.test(url))).toBe(false);
});

it('shows the profile, model and thinking in the collapsed top chat settings summary', async () => {
  localStorage.removeItem('mitzo-workspace-controls-expanded');
  const catalog = [
    {
      id: 'work',
      label: 'Work Vertex',
      models: [
        {
          id: 'luna',
          label: 'Luna',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
        },
      ],
    },
  ];
  vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => catalog } as Response);
  renderWithRouter();
  const toggle = screen.getByRole('button', { name: /^Workspace controls,/ });
  await waitFor(() =>
    expect(toggle.getAttribute('aria-label')).toContain('Work Vertex, Luna, Thinking: high'),
  );
  expect(
    toggle.closest('.workspace-controls')?.querySelector('.workspace-controls-context'),
  ).toBeTruthy();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('groups web search settings under the existing header disclosure', async () => {
  localStorage.removeItem('mitzo-workspace-controls-expanded');
  renderWithRouter();
  const settings = screen.getByTestId('web-search-connection');
  expect(settings.closest('[hidden]')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Workspace controls/ }));
  expect(settings.closest('[hidden]')).toBeNull();
});

it('replaces ordinary workspace actions and Ready with per-agent guidance for Symposium', async () => {
  localStorage.setItem('mitzo-workspace-controls-expanded', '1');
  vi.mocked(fetch).mockImplementation(
    async (url) =>
      ({
        ok: true,
        json: async () =>
          String(url).endsWith('/meta')
            ? { sessionType: 'symposium' }
            : String(url).endsWith('/status')
              ? { sessionId: 'native-chat', config: null, seats: [] }
              : [],
      }) as Response,
  );
  const store = createMockStore();
  store.setState({ sessions: { ...store.getState().sessions, active: 'native-chat' } });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: 'Agents' });
  expect(screen.queryByText('Accounts and models per agent')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Auto' })).toBeNull();
  expect(screen.queryByTitle('Close session')).toBeNull();
  expect(screen.queryByTestId('voice-settings')).toBeNull();
  expect(screen.queryByTestId('web-search-connection')).toBeNull();
  expect(screen.queryByText('Ready')).toBeNull();
  expect(screen.getByText('Agent chat')).toBeTruthy();
  expect(screen.queryByText(/Each agent has its own account/)).toBeNull();
  expect(store.getState().closeSession).not.toHaveBeenCalled();
});

it('keeps the ordinary Close action unavailable until existing session metadata is known', () => {
  localStorage.setItem('mitzo-workspace-controls-expanded', '1');
  vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
  const store = createMockStore();
  store.setState({ sessions: { ...store.getState().sessions, active: 'unknown-chat' } });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  expect(screen.queryByTitle('Close session')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  expect(screen.getByText('Loading conversation settings')).toBeTruthy();
});

it('retains the ordinary Close action after ordinary session metadata loads', async () => {
  localStorage.setItem('mitzo-workspace-controls-expanded', '1');
  vi.mocked(fetch).mockImplementation(
    async (url) =>
      ({
        ok: true,
        json: async () =>
          String(url).endsWith('/meta')
            ? {
                sessionType: 'chat',
                accountBinding: {
                  accountId: 'ordinary',
                  accountLabel: 'Ordinary account',
                  model: 'luna',
                },
              }
            : String(url).endsWith('/status')
              ? { sessionId: 'ordinary-chat', config: null, seats: [] }
              : [],
      }) as Response,
  );
  const store = createMockStore();
  store.setState({ sessions: { ...store.getState().sessions, active: 'ordinary-chat' } });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  const close = await screen.findByTitle('Close session');
  fireEvent.click(close);
  expect(store.getState().closeSession).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: /^Workspace controls/ }));
  expect(screen.getByRole('button', { name: 'Ask' })).toBeTruthy();
});

it('does not reuse ordinary controls while switching to an unclassified session', async () => {
  localStorage.setItem('mitzo-workspace-controls-expanded', '1');
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (String(url).includes('/next-chat/meta')) return new Promise<Response>(() => {});
    return {
      ok: true,
      json: async () =>
        String(url).endsWith('/meta')
          ? {
              sessionType: 'chat',
              accountBinding: {
                accountId: 'ordinary',
                accountLabel: 'Ordinary account',
                model: 'luna',
              },
            }
          : String(url).endsWith('/status')
            ? {
                sessionId: String(url).includes('/next-chat/') ? 'next-chat' : 'ordinary-chat',
                config: null,
                seats: [],
              }
            : [],
    } as Response;
  });
  const store = createMockStore();
  store.setState({ sessions: { ...store.getState().sessions, active: 'ordinary-chat' } });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  await screen.findByTitle('Close session');
  act(() => store.setState({ sessions: { ...store.getState().sessions, active: 'next-chat' } }));
  expect(screen.queryByTitle('Close session')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  expect(screen.getByText('Loading conversation settings')).toBeTruthy();
});

it('reviews a Telos launch, sends the chosen account once, and follows its assigned session', async () => {
  vi.mocked(fetch).mockResolvedValue({
    ok: true,
    json: async () => [
      { id: 'work', label: 'Work Vertex', models: [{ id: 'opus', label: 'Opus' }] },
      { id: 'test', label: 'Personal ChatGPT', models: [{ id: 'luna', label: 'Luna' }] },
    ],
  } as Response);
  const store = createMockStore();
  const launch = {
    prompt: 'Review Telos task',
    context: 'Task context',
    telosTaskId: 'task-a',
    agentName: 'mitzo-telos',
  };
  store.setState({
    pendingSession: launch,
    clearPendingSession: () => store.setState({ pendingSession: null }),
  });
  function Location() {
    return <div data-testid="location">{useLocation().pathname}</div>;
  }
  render(
    <MemoryRouter initialEntries={['/chat']}>
      <MitzoStoreProvider value={store}>
        <Location />
        <Routes>
          <Route path="/chat/:sessionId?" element={<DesktopChatView />} />
        </Routes>
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: 'Send launch prompt' });
  expect(store.getState().sendMessage).not.toHaveBeenCalled();
  openAgentSettings();
  fireEvent.change(await screen.findByRole('combobox', { name: 'Account' }), {
    target: { value: 'test' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send launch prompt' }));
  expect(store.getState().sendMessage).toHaveBeenCalledExactlyOnceWith(
    'Review Telos task',
    expect.objectContaining({
      accountId: 'test',
      model: 'luna',
      telosTaskId: 'task-a',
      agentName: 'mitzo-telos',
    }),
  );
  expect(store.getState().messages.sessionContext).toBe('Task context');
  act(() => store.setState((s) => ({ sessions: { ...s.sessions, active: 'target-session' } })));
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toBe('/chat/target-session'),
  );
  expect(store.getState().sessions.active).toBe('target-session');
});

it('adopts a target assigned in the same render batch as clearing the previous chat', async () => {
  const store = createMockStore();
  store.setState({
    sessions: { ...store.getState().sessions, active: 'old-session' },
    newSession: () => {
      store.setState((s) => ({ sessions: { ...s.sessions, active: null } }));
      store.setState((s) => ({ sessions: { ...s.sessions, active: 'target-session' } }));
    },
  });
  function Location() {
    return <div data-testid="location">{useLocation().pathname}</div>;
  }
  render(
    <MemoryRouter initialEntries={['/chat']}>
      <MitzoStoreProvider value={store}>
        <Location />
        <Routes>
          <Route path="/chat/:sessionId?" element={<DesktopChatView />} />
        </Routes>
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toBe('/chat/target-session'),
  );
});

it('reviews a carried launch in its own desktop draft before confirming the account and sending', async () => {
  vi.mocked(fetch).mockImplementation(
    async (url) =>
      ({
        ok: true,
        json: async () =>
          String(url).includes('/symposium/status')
            ? { sessionId: 'unrelated', seats: [], config: null }
            : String(url).includes('/accounts')
              ? [
                  {
                    id: 'personal',
                    label: 'Personal ChatGPT',
                    models: [{ id: 'luna', label: 'Luna' }],
                  },
                ]
              : [],
      }) as Response,
  );
  const store = createTestStore();
  const sendMessage = vi.fn();
  store.setState({
    sessions: { ...store.getState().sessions, active: 'unrelated' },
    pendingSession: { prompt: 'Launch', context: 'Telos', telosTaskId: 'task' },
    sendMessage,
  });
  function Location() {
    return <div data-testid="location">{useLocation().pathname}</div>;
  }
  render(
    <MemoryRouter initialEntries={['/chat/unrelated']}>
      <MitzoStoreProvider value={store}>
        <Location />
        <Routes>
          <Route path="/chat/:sessionId?" element={<DesktopChatView />} />
        </Routes>
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Review launch in new chat' }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/chat'));
  expect(sendMessage).not.toHaveBeenCalled();
  await confirmAccount('personal');
  fireEvent.click(screen.getByRole('button', { name: 'Send launch prompt' }));
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
    'Launch',
    expect.objectContaining({ accountId: 'personal', model: 'luna', telosTaskId: 'task' }),
  );
});

it('blocks an unprepared repository and forwards its receipt with the first prompt', async () => {
  const store = createMockStore();
  const sendMessage = vi.fn();
  store.setState({ sendMessage });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  if (screen.getByRole('button', { name: /^Workspace/ }).getAttribute('aria-expanded') === 'false')
    fireEvent.click(screen.getByRole('button', { name: /^Workspace/ }));
  await confirmAccount('test');
  fireEvent.click(await screen.findByRole('button', { name: 'Block repository launch' }));
  expect((screen.getByRole('button', { name: 'Test send' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Ready repository launch' }));
  fireEvent.click(screen.getByRole('button', { name: 'Test send' }));
  expect(sendMessage).toHaveBeenCalledWith(
    'hello',
    expect.objectContaining({ repositoryWorkspaceId: '8ca30b0d-3e65-4eeb-8244-f6277350818f' }),
  );
});

it('blocks a saved repository before the picker reports any selection', async () => {
  sessionStorage.setItem(
    'mitzo-repository-draft:test:luna',
    '8ca30b0d-3e65-4eeb-8244-f6277350818f',
  );
  const draft = { ...createChatDraft(), id: 'saved-repository', text: 'Repository draft' };
  draft.settings.repositoryWorkspaceId = '8ca30b0d-3e65-4eeb-8244-f6277350818f';
  saveChatDraft(draft);
  const store = createMockStore();
  const sendMessage = vi.fn();
  store.setState({ sendMessage });
  render(
    <MemoryRouter initialEntries={['/chat?draft=saved-repository']}>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  if (screen.getByRole('button', { name: /^Workspace/ }).getAttribute('aria-expanded') === 'false')
    fireEvent.click(screen.getByRole('button', { name: /^Workspace/ }));
  await confirmAccount('test');

  expect((screen.getByRole('button', { name: 'Test send' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Test send' }));
  expect(sendMessage).not.toHaveBeenCalled();
});

it.each([true, false])(
  'consumes a repository receipt only after its matching send is assigned: %s',
  async (queued) => {
    const key = 'mitzo-repository-draft:test:luna';
    const receipt = '8ca30b0d-3e65-4eeb-8244-f6277350818f';
    sessionStorage.setItem(key, receipt);
    const store = createMockStore();
    const sendMessage = vi.fn(
      (_text: string, _options?: { onSessionAssigned?: (id: string) => void }) => {},
    );
    store.setState({ sendMessage });
    render(
      <MemoryRouter>
        <MitzoStoreProvider value={store}>
          <DesktopChatView />
        </MitzoStoreProvider>
      </MemoryRouter>,
    );
    if (
      screen.getByRole('button', { name: /^Workspace/ }).getAttribute('aria-expanded') === 'false'
    )
      fireEvent.click(screen.getByRole('button', { name: /^Workspace/ }));
    await confirmAccount('test');
    fireEvent.click(await screen.findByRole('button', { name: 'Ready repository launch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Test send' }));
    expect(sessionStorage.getItem(key)).toBe(receipt);
    act(() =>
      store.setState({ sessions: { ...store.getState().sessions, active: 'assigned-chat' } }),
    );
    expect(sessionStorage.getItem(key)).toBe(receipt);
    if (queued) act(() => sendMessage.mock.calls[0][1]?.onSessionAssigned?.('assigned-chat'));
    await waitFor(() => expect(sessionStorage.getItem(key)).toBe(queued ? null : receipt));
  },
);

it('keeps desktop inline account and model changes locked when identity lookup fails and exposes retry', async () => {
  let attempts = 0;
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).includes('/home/briefing-chats')
      ? ++attempts === 1
        ? new Response('', { status: 503 })
        : new Response('[]')
      : new Response(
          JSON.stringify(
            String(url).includes('/accounts')
              ? [{ id: 'work', label: 'Work OpenAI', models: [{ id: 'luna', label: 'Luna' }] }]
              : {
                  accountBinding: { accountId: 'work', accountLabel: 'Work OpenAI', model: 'luna' },
                  modelSelection: { model: 'luna', models: [{ id: 'luna', label: 'Luna' }] },
                },
          ),
        ),
  );
  const store = createTestStore();
  store.setState({ sessions: { ...store.getState().sessions, active: 'restored' } });
  render(
    <MitzoStoreProvider value={store}>
      <MemoryRouter initialEntries={['/chat/restored']}>
        <Routes>
          <Route path="/chat/:sessionId" element={<DesktopChatView />} />
        </Routes>
      </MemoryRouter>
    </MitzoStoreProvider>,
  );
  const retry = await screen.findByRole('button', { name: 'Retry briefing lookup' });
  openAgentSettings();
  expect(((await screen.findByLabelText('Model')) as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getByText('Work OpenAI', { selector: '.chat-account-binding' })).toBeTruthy();
  fireEvent.click(retry);
  await waitFor(() =>
    expect((screen.getByLabelText('Model') as HTMLSelectElement).disabled).toBe(false),
  );
});

it('keeps Stop pending until server state confirms completion', () => {
  const store = createMockStore();
  const stop = vi.fn();
  store.setState({
    messages: { ...store.getState().messages, running: true },
    stopGeneration: stop,
  });
  render(
    <MemoryRouter>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Test Stop' }));
  expect(stop).toHaveBeenCalledTimes(1);
  expect(store.getState().messages.running).toBe(true);
  expect(screen.getByTestId('composer-running').textContent).toBe('true');
});

vi.mock('../../hooks/useExplicitLocalChat', async () => {
  const { disabledLocalChat } = await import('../../test-utils/disabled-local-chat');
  return { useExplicitLocalChat: disabledLocalChat };
});
it('keeps a Telos lead draft in the ordinary desktop setup with an explicit silent binding action', () => {
  const store = createTestStore();
  render(
    <MemoryRouter initialEntries={['/chat?telosRoleItem=item&telosRole=lead&telosRoleMode=assign']}>
      <MitzoStoreProvider value={store}>
        <DesktopChatView />
      </MitzoStoreProvider>
    </MemoryRouter>,
  );
  expect(
    (screen.getByRole('button', { name: 'Assign lead & open chat' }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

it.each(['projected', 'unavailable', 'legacy', 'none', 'private-legacy', 'wrong-route'])(
  'passes exact repository presentation through both agent entry paths: %s',
  async (scenario) => {
    const hookModule = await import('../../hooks/useExplicitLocalChat');
    const actualHook = await vi.importActual<typeof hookModule>('../../hooks/useExplicitLocalChat');
    const hook = vi
      .spyOn(hookModule, 'useExplicitLocalChat')
      .mockImplementation(actualHook.useExplicitLocalChat);
    const agentModule = await import('../../components/ConversationAgents');
    const symposiumModule = await import('../../components/SymposiumConversation');
    const agents = vi
      .spyOn(agentModule, 'ConversationAgents')
      .mockImplementation(({ repository }) => (
        <output data-testid="ordinary-repository">{repository ?? 'not supplied'}</output>
      ));
    const symposium = vi
      .spyOn(symposiumModule, 'SymposiumConversation')
      .mockImplementation(({ conversationLayout }) => (
        <output data-testid="symposium-repository">
          {conversationLayout?.repository ?? 'not supplied'}
        </output>
      ));
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const pendingMetadata: Array<() => void> = [];
    const response = async (url: unknown) => {
      if (scenario === 'wrong-route' && String(url).endsWith('/meta'))
        await new Promise<void>((resolve) => pendingMetadata.push(resolve));
      return Response.json(
        String(url).endsWith('/meta')
          ? {
              sessionId: scenario === 'wrong-route' ? 'other-chat' : 'repository-chat',
              sessionType: 'chat',
              ...(scenario === 'projected' ||
              scenario === 'unavailable' ||
              scenario === 'wrong-route'
                ? { repositoryWorkspaceId: workspaceId }
                : {}),
              ...(scenario === 'projected' || scenario === 'wrong-route'
                ? { repositoryContext: { workspaceId, repository: 'example/owned-repository' } }
                : {}),
            }
          : String(url).endsWith('/symposium/status')
            ? { sessionId: 'repository-chat', config: null, seats: [] }
            : [],
      );
    };
    vi.stubGlobal('fetch', vi.fn(response));
    const store = createMockStore();
    store.setState({
      sessions: {
        ...store.getState().sessions,
        active: scenario === 'wrong-route' ? 'other-chat' : 'repository-chat',
      },
      messages: {
        ...store.getState().messages,
        activeWorktrees: [
          ...(scenario === 'legacy'
            ? [{ repoName: 'known-legacy-repo', path: '/private/task/location' }]
            : []),
          ...(scenario === 'private-legacy'
            ? [{ repoName: '/private/task/location', path: '/private/task/location' }]
            : []),
        ],
      },
      switchSession: vi.fn().mockResolvedValue(undefined),
      fetchSessionMeta: vi.fn().mockResolvedValue(undefined),
    });
    try {
      render(
        <MemoryRouter initialEntries={['/chat/repository-chat']}>
          <Routes>
            <Route
              path="/chat/:sessionId"
              element={
                <MitzoStoreProvider value={store}>
                  <DesktopChatView />
                </MitzoStoreProvider>
              }
            />
          </Routes>
        </MemoryRouter>,
      );
      const expected =
        scenario === 'projected'
          ? 'example/owned-repository'
          : scenario === 'unavailable'
            ? 'Unavailable'
            : scenario === 'legacy'
              ? 'known-legacy-repo'
              : 'not supplied';
      if (scenario === 'wrong-route') {
        await waitFor(() => expect(pendingMetadata.length).toBeGreaterThan(0));
        await act(async () => pendingMetadata.splice(0).forEach((finish) => finish()));
        expect(screen.getByTestId('symposium-repository').textContent).toBe('not supplied');
        expect(screen.queryByTestId('ordinary-repository')).toBeNull();
        return;
      }
      await waitFor(() =>
        expect(screen.getByTestId('ordinary-repository').textContent).toBe(expected),
      );
      expect(screen.getByTestId('symposium-repository').textContent).toBe(expected);
      expect(screen.getByTestId('ordinary-repository').textContent).not.toContain('/private/');
    } finally {
      cleanup();
      hook.mockRestore();
      agents.mockRestore();
      symposium.mockRestore();
    }
  },
);
