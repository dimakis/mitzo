// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { apiFetch } from '../../lib/api-fetch';
import { StartupContextStatus } from '../StartupContextStatus';
import { startupContextStatusMessage } from '../../lib/startup-context-status';

vi.mock('../../lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api-fetch')>()),
  apiFetch: vi.fn(),
}));
const bus = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: {
    on: (event: string, listener: () => void) => {
      bus.listeners.set(event, listener);
      return () => bus.listeners.delete(event);
    },
    onConnectionChange: () => () => {},
  },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  bus.listeners.clear();
});

const json = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: async () => body }) as Response;
const now = Date.UTC(2026, 11, 6, 12);

it('explains a stale knowledge revision with its commit and age', () => {
  expect(
    startupContextStatusMessage(
      {
        live: true,
        knowledge: {
          state: 'stale',
          reason: 'refresh_in_progress',
          sourceCommit: '4332f811f2aaa53592253661635ea5a4c03a8066',
          verifiedAt: now - 7 * 60_000,
        },
      },
      now,
    ),
  ).toBe(
    'Shared knowledge is being refreshed, so this reply uses the last verified version (4332f81, verified 7 min ago).',
  );
  expect(
    startupContextStatusMessage(
      {
        live: true,
        knowledge: { state: 'omitted', reason: 'timeout' },
        project: { state: 'omitted', reason: 'timeout' },
      },
      now,
    ),
  ).toBe(
    'Shared knowledge wasn’t ready in time, so this reply started without it. Project instructions took too long to load, so this reply started without them.',
  );
  expect(startupContextStatusMessage({ live: true }, now)).toBeNull();
});

it('shows the reduced context from chat metadata and clears it after a healthy start', async () => {
  render(
    <StartupContextStatus
      sessionId="slow-chat"
      initial={{ live: true, knowledge: { state: 'omitted', reason: 'refresh_in_progress' } }}
    />,
  );
  expect(screen.getByRole('status').textContent).toContain(
    'Shared knowledge wasn’t ready in time, so this reply started without it.',
  );
  // The metadata read already carried the status; no extra request is made.
  expect(apiFetch).not.toHaveBeenCalled();
  vi.mocked(apiFetch).mockResolvedValue(json({ live: true }));
  act(() => bus.listeners.get('startup_context_status')?.());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/sessions/slow-chat/startup-context',
    expect.objectContaining({ credentials: 'include' }),
  );
});

it('ignores malformed status and renders nothing for an ended chat', () => {
  render(<StartupContextStatus sessionId="ended" initial={{ live: false }} />);
  expect(screen.queryByRole('status')).toBeNull();
  cleanup();
  render(
    <StartupContextStatus
      sessionId="odd"
      initial={{ live: true, knowledge: { state: 'stale', reason: 'Bad Reason!' } }}
    />,
  );
  expect(screen.queryByRole('status')).toBeNull();
});
