// @vitest-environment jsdom
// Characterisation scenarios shared by the mobile and desktop chat pages. Each
// scenario runs unchanged against both layouts, so behaviour that drifts between
// ChatView and DesktopChatView fails here. Add new parity scenarios with
// `forEachLayout` rather than another per-page copy.
import { useEffect, useRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MitzoStoreProvider } from '@mitzo/client/hooks';
import { createTestStore } from '../../test-utils/createTestStore';
import { localInventoryFixture } from '../../test-utils/local-inventory-fixture';
import { createChatDraft, saveChatDraft, chatDraftStorageKey } from '../../lib/chat-drafts';
import { ChatView } from '../ChatView';
import { DesktopChatView } from '../DesktopChatView';

const harness = vi.hoisted(() => ({ fetch: vi.fn(), delivery: vi.fn() }));

vi.mock('../../lib/api-fetch', async () => ({
  ...(await vi.importActual<typeof import('../../lib/api-fetch')>('../../lib/api-fetch')),
  apiFetch: harness.fetch,
  getApiBaseUrl: () => '',
}));
vi.mock('../../lib/quick-settings-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/quick-settings-context')>()),
  useQuickSettings: () => null,
}));
vi.mock('../../lib/keyboard', () => ({ onKeyboardToggle: () => () => {} }));
vi.mock('../../hooks/useProgress', () => ({ useProgressByToolId: () => new Map() }));
vi.mock('../../hooks/useVoice', () => ({
  useVoice: () => ({ stopSpeaking: vi.fn(), available: false, voices: [] }),
}));
vi.mock('../../components/ChatAgentProfilePicker', () => ({ ChatAgentProfilePicker: () => null }));
// A loaded handoff picker reports its prepared checkout as ready.
vi.mock('../../components/RepositoryChatPicker', () => ({
  RepositoryChatPicker: ({
    initialPreparationId,
    onChange,
  }: {
    initialPreparationId?: string;
    onChange(value: { blocked: boolean; repositoryWorkspaceId?: string } | null): void;
  }) => {
    const change = useRef(onChange);
    change.current = onChange;
    useEffect(() => {
      if (initialPreparationId)
        change.current({ blocked: false, repositoryWorkspaceId: initialPreparationId });
    }, [initialPreparationId]);
    return null;
  },
}));
vi.mock('../../components/VoiceSettings', () => ({ VoiceSettings: () => null }));
vi.mock('../../components/WebSearchConsent', () => ({ WebSearchConsent: () => null }));
vi.mock('../../components/SessionPanel', () => ({ SessionPanel: () => null }));
vi.mock('../../components/CommandCenter', () => ({ CommandCenter: () => null }));
vi.mock('../../components/DesktopShell', () => ({
  DesktopShell: ({ center }: { center: React.ReactNode }) => <>{center}</>,
}));
vi.mock('../../components/SymposiumConversation', () => ({
  SymposiumConversation: ({ ordinaryComposer }: { ordinaryComposer: React.ReactNode }) => (
    <>{ordinaryComposer}</>
  ),
}));
// The composer exposes the page contract it receives: the send-disabled reason and
// the interrupt handler ChatInput calls (for example when recovering a correction).
vi.mock('../../components/ChatInput', () => ({
  ChatInput: ({
    sendDisabledReason,
    onInterrupt,
  }: {
    sendDisabledReason?: string;
    onInterrupt?: (
      text: string,
      images?: undefined,
      contextBlocks?: undefined,
      onDelivery?: (status: 'accepted' | 'failed' | 'uncertain') => void,
    ) => void;
  }) => (
    <>
      <span data-testid="send-disabled-reason">{sendDisabledReason ?? ''}</span>
      <button
        disabled={!onInterrupt}
        onClick={() => onInterrupt?.('Correct course', undefined, undefined, harness.delivery)}
      >
        Interrupt
      </button>
    </>
  ),
}));

const layouts = [
  ['mobile', ChatView],
  ['desktop', DesktopChatView],
] as const;

function forEachLayout(scenario: string, run: (View: typeof ChatView) => Promise<void>) {
  for (const [layout, View] of layouts) it(`${layout}: ${scenario}`, () => run(View));
}

function mount(View: typeof ChatView, entry: string) {
  const store = createTestStore();
  const interruptMessage = vi.fn();
  store.setState({
    interruptMessage,
    sendMessage: vi.fn(),
    connection: { status: 'connected', clientId: 'offline' },
  });
  render(
    <MitzoStoreProvider value={store}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/chat/:sessionId?" element={<View />} />
        </Routes>
      </MemoryRouter>
    </MitzoStoreProvider>,
  );
  return { store, interruptMessage };
}

const sendDisabledReason = () => screen.getByTestId('send-disabled-reason').textContent;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  harness.fetch.mockReset();
  harness.delivery.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

const preparationId = '8ca30b0d-3e65-4eeb-8244-f6277350818f';
const preparation = {
  id: preparationId,
  sourceConversationId: 'parent',
  repository: 'example/repo',
  baseBranch: 'main',
  baseOid: 'a'.repeat(40),
  featureBranch: 'mitzo/task',
  state: 'ready',
  accountId: 'prepared',
  model: 'luna',
  prompt: 'Review the saved repository task',
  setupUrl: `/chat?repositoryPreparation=${preparationId}`,
};

forEachLayout(
  'an interrupt during a repository handoff reports failed delivery without interrupting',
  async (View) => {
    harness.fetch.mockImplementation(async (url: string) =>
      Response.json(
        url.includes('/chat-preparation')
          ? { repositoryChat: preparation }
          : [{ id: 'prepared', label: 'Prepared', models: [{ id: 'luna', label: 'Luna' }] }],
      ),
    );
    const { interruptMessage } = mount(View, `/chat?repositoryPreparation=${preparationId}`);
    // Wait until the handoff's settings have loaded, so only the handoff rule applies.
    await waitFor(() => expect(sendDisabledReason()).toBe(''));
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt' }));
    // ChatInput clears its pending correction only when delivery settles.
    expect(harness.delivery).toHaveBeenCalledExactlyOnceWith('failed');
    expect(interruptMessage).not.toHaveBeenCalled();
  },
);

forEachLayout(
  'explains why a saved briefing with unsupported launch metadata cannot be sent',
  async (View) => {
    const draft = createChatDraft();
    const account = { accountId: 'personal', model: 'luna-fixture', reasoningEffort: 'low' };
    const source = {
      kind: 'briefing' as const,
      date: '2026-10-09',
      revision: 'a'.repeat(64),
      content: 'Original report',
    };
    draft.text = 'Discuss original report';
    draft.settings.selection = account;
    draft.settings.launch = {
      prompt: draft.text,
      context: 'Morning briefing',
      briefing: source,
      accountSelection: account,
      sourceSnapshots: [source],
    };
    saveChatDraft(draft);
    // Launch metadata that the briefing route does not support, retained in raw storage.
    const raw = JSON.parse(localStorage.getItem(chatDraftStorageKey(draft.id))!);
    raw.settings.launch.extraTools = [];
    localStorage.setItem(chatDraftStorageKey(draft.id), JSON.stringify(raw));
    const inventory = localInventoryFixture();
    harness.fetch.mockImplementation(async (url: string) =>
      Response.json(url.includes('/capabilities') ? inventory : []),
    );
    mount(View, `/chat?draft=${draft.id}`);
    await waitFor(() =>
      expect(sendDisabledReason()).toBe(
        'This saved briefing carries unsupported launch metadata. Its original draft was kept; open a new explicitly configured conversation.',
      ),
    );
  },
);
