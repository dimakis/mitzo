// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiFetch } from '../../lib/api-fetch';
import { ToolLibraryStatus } from '../ToolLibraryStatus';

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
const missing = {
  live: true,
  retrying: false,
  unavailable: [{ server: 'jira', stage: 'connect', reason: 'timeout' }],
};

it('names the missing tool server from chat metadata and recovers it with one Retry', async () => {
  vi.mocked(apiFetch).mockResolvedValue(json({ live: true, retrying: false, unavailable: [] }));
  render(<ToolLibraryStatus sessionId="degraded-chat" initial={missing} />);
  expect(
    screen.getByText(
      'Tool server “jira” didn’t respond in time, so its tools are unavailable in this chat. Other tools still work.',
    ),
  ).toBeTruthy();
  // The metadata read already carried the status; no extra request is made.
  expect(apiFetch).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Retry tools' }));
  await waitFor(() => expect(screen.queryByText(/jira/)).toBeNull());
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/sessions/degraded-chat/tool-library/retry',
    expect.objectContaining({ method: 'POST' }),
  );
});

it('keeps the missing tool visible and explains a failed retry', async () => {
  vi.mocked(apiFetch).mockResolvedValue(
    json(
      {
        code: 'tool_library_retry_failed',
        error:
          'The missing tools could not be loaded. The chat keeps its other tools; retry later.',
        status: missing,
      },
      503,
    ),
  );
  render(<ToolLibraryStatus sessionId="degraded-chat" initial={missing} />);
  await userEvent.click(screen.getByRole('button', { name: 'Retry tools' }));
  expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
  expect(screen.getByText(/“jira”/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry tools' })).toBeTruthy();
});

it('reads status only after a live change and shows nothing for a healthy chat', async () => {
  vi.mocked(apiFetch).mockResolvedValue(json(missing));
  const { container } = render(<ToolLibraryStatus sessionId="healthy-chat" />);
  expect(container.textContent).toBe('');
  expect(apiFetch).not.toHaveBeenCalled();
  act(() => bus.listeners.get('tool_library_status')!());
  expect(await screen.findByText(/“jira”/)).toBeTruthy();
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/sessions/healthy-chat/tool-library',
    expect.anything(),
  );
});
