// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Today } from '../Today';
const data = vi.hoisted(() => ({
  sessions: [
    { id: 'session-1', summary: 'Resume investigation', lastModified: 1, totalTokens: 42000 },
  ],
  preferences: {
    revision: 1,
    showDailyQuote: true,
    names: { briefing: 'Jeeves', terminal: 'Minion' },
    pins: [{ kind: 'telos', id: 'goal-1', title: '# Canonical recovery\n\nLong body' }],
  },
  sessionsError: null as string | null,
  retrySessions: vi.fn(),
  quoteRequests: 0,
  fetchPreferences: (): Promise<unknown> => Promise.resolve(null),
  query: '',
  setQuery: vi.fn(),
  briefing: null as { path: string; generatedAt: string } | null,
  fetchBriefing: (_url: string): Promise<unknown> => Promise.resolve(null),
}));
vi.mock('../../hooks/useSessionList', () => ({
  useSessionList: () => ({
    sessions: data.sessions,
    loading: false,
    error: data.sessionsError,
    retry: data.retrySessions,
  }),
}));
vi.mock('../../hooks/useSessionSearch', () => ({
  useSessionSearch: () => ({
    query: data.query,
    setQuery: data.setQuery,
    results: [],
    searching: false,
    active: !!data.query,
    error: null,
    retry: vi.fn(),
  }),
}));
vi.mock('../../hooks/useAttentionFeed', () => ({
  useAttentionFeed: () => ({ items: [], loading: false }),
}));
vi.mock('../../lib/event-bus-singleton', () => ({ eventBus: { on: () => () => {} } }));
// The seat card owns its reads and has its own suite (CosSeatCard.test.tsx).
vi.mock('../../components/CosSeatCard', () => ({
  CosSeatCard: () => <section aria-label="Chief of Staff seat" />,
}));
vi.mock('../../lib/api-fetch', () => ({
  invalidateTodoReads: vi.fn(),
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: async (url: string) => ({
    ok: true,
    json: async () =>
      url.includes('/preferences')
        ? data.fetchPreferences()
        : url.includes('/quote')
          ? (++data.quoteRequests, null)
          : data.fetchBriefing(url),
  }),
}));
function show() {
  render(
    <MemoryRouter>
      <Today />
    </MemoryRouter>,
  );
}
beforeEach(() => {
  localStorage.clear();
  data.briefing = null;
  data.preferences.showDailyQuote = true;
  data.quoteRequests = 0;
  data.fetchPreferences = async () => data.preferences;
  data.sessionsError = null;
  data.query = '';
  data.setQuery.mockReset();
  data.retrySessions.mockReset();
  data.fetchBriefing = async () => data.briefing;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 8, 9));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
describe('Today', () => {
  it('prioritizes compact session entry, labelled search and genuine Today pins', async () => {
    show();
    await act(async () => {});
    expect(screen.getByRole('heading', { name: 'Today', level: 1 })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'New session' }).getAttribute('href')).toBe('/chat');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search sessions and messages' }), {
      target: { value: 'recovery' },
    });
    expect(data.setQuery).toHaveBeenCalledWith('recovery');
    expect(screen.getByRole('link', { name: /Canonical recovery/ }).getAttribute('href')).toBe(
      '/todos/goal-1',
    );
    expect(screen.queryByText(/Long body/)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Your focus' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add pin' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Manage pins' })).toBeTruthy();
    // The seat card sits above Pinned to Today (mockup v002, location A).
    const seat = screen.getByRole('region', { name: 'Chief of Staff seat' });
    expect(
      seat.compareDocumentPosition(screen.getByRole('button', { name: 'Add pin' })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it('treats a malformed briefing reply as no briefing instead of an invalid date', async () => {
    data.fetchBriefing = async () => ({});
    show();
    await act(async () => {});
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    expect(screen.getByText('No saved briefing for today yet.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Read briefing' })).toBeNull();
  });
  it('opens the saved dated reader and named minion without regenerating', async () => {
    data.briefing = {
      path: '/workspace/briefings/morning.md',
      generatedAt: '2026-09-08T08:30:00.000Z',
    };
    show();
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Read briefing' }).getAttribute('href')).toBe(
      '/briefings/2026-09-08',
    );
    expect(screen.getByRole('link', { name: 'Ask Jeeves' }).getAttribute('href')).toBe(
      '/briefings/2026-09-08?ask=1',
    );
    expect(screen.queryByText('Prepare another')).toBeNull();
  });
  it('refreshes when the scheduled briefing arrives', async () => {
    show();
    await act(async () => {});
    expect(screen.getByText('No saved briefing for today yet.')).toBeTruthy();
    data.briefing = {
      path: '/workspace/briefings/morning.md',
      generatedAt: '2026-09-08T08:30:00.000Z',
    };
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByRole('link', { name: 'Read briefing' })).toBeTruthy();
  });
  it('keeps a newer briefing when an earlier refresh resolves later', async () => {
    let resolveFirst!: (value: unknown) => void;
    let requests = 0;
    data.fetchBriefing = () =>
      ++requests === 1
        ? new Promise((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve({ path: '/workspace/new.md', generatedAt: '2026-09-08T08:30:00.000Z' });
    show();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByRole('link', { name: 'Read briefing' })).toBeTruthy();
    await act(async () => {
      resolveFirst(null);
    });
    expect(screen.getByRole('link', { name: 'Read briefing' })).toBeTruthy();
  });
  it('clears yesterday while the new day refreshes', async () => {
    vi.setSystemTime(new Date(2026, 8, 8, 23, 59));
    data.briefing = { path: '/workspace/old.md', generatedAt: '2026-09-08T08:30:00.000Z' };
    show();
    await act(async () => {});
    data.fetchBriefing = (url) =>
      url.includes('2026-09-09') ? new Promise(() => {}) : Promise.resolve(data.briefing);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.queryByRole('link', { name: 'Read briefing' })).toBeNull();
  });
  it('resumes the same session and keeps the display preference in Appearance', async () => {
    show();
    await act(async () => {});
    expect(screen.queryByText(/42k tokens/)).toBeNull();
    expect(screen.queryByLabelText('Show session tokens on Today')).toBeNull();
    expect(screen.getByText('Context unavailable')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Resume investigation/ }).getAttribute('href')).toBe(
      '/chat/session-1',
    );
  });
  it('shows retry on a session failure', async () => {
    data.sessionsError = 'Couldn’t load chats.';
    show();
    await act(async () => {});
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t load chats');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(data.retrySessions).toHaveBeenCalledOnce();
  });
  it('keeps recent chats visible alongside a refresh failure', async () => {
    data.sessionsError = 'Couldn’t refresh chats. Showing the last loaded list.';
    show();
    await act(async () => {});
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t refresh chats');
    expect(screen.getByRole('link', { name: /Resume investigation/ }).getAttribute('href')).toBe(
      '/chat/session-1',
    );
  });
});

describe('Today quote preference', () => {
  it('never requests a quote while preferences are pending or saved off, then requests once when enabled', async () => {
    let resolvePreferences!: (value: unknown) => void;
    data.fetchPreferences = () =>
      new Promise((resolve) => {
        resolvePreferences = resolve;
      });
    show();
    await act(async () => {});
    expect(data.quoteRequests).toBe(0);
    data.preferences.showDailyQuote = false;
    data.fetchPreferences = async () => data.preferences;
    await act(async () => resolvePreferences(data.preferences));
    expect(data.quoteRequests).toBe(0);
    data.preferences = { ...data.preferences, revision: 2, showDailyQuote: true };
    await act(async () => {
      window.dispatchEvent(new Event('mitzo-home-preferences-changed'));
    });
    expect(data.quoteRequests).toBe(1);
    data.preferences = { ...data.preferences, revision: 3, showDailyQuote: false };
    await act(async () => {
      window.dispatchEvent(new Event('mitzo-home-preferences-changed'));
    });
    expect(data.quoteRequests).toBe(1);
  });
  it('does not request a quote when loading preferences fails', async () => {
    data.fetchPreferences = async () => {
      throw new Error('Offline');
    };
    show();
    await act(async () => {});
    expect(data.quoteRequests).toBe(0);
  });
});
