// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiFetch } from '../../lib/api-fetch';
import { ToolLibraryStatus } from '../ToolLibraryStatus';

vi.mock('../../lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api-fetch')>()),
  apiFetch: vi.fn(),
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const json = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: async () => body }) as Response;
const missing = {
  live: true,
  retrying: false,
  unavailable: [{ server: 'jira', stage: 'connect', reason: 'timeout' }],
};

it('names the missing tool server and recovers it with one Retry', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    String(path).endsWith('/retry')
      ? json({ live: true, retrying: false, unavailable: [] })
      : json(missing),
  );
  render(<ToolLibraryStatus sessionId="degraded-chat" />);
  expect(
    await screen.findByText(
      'Tool server “jira” didn’t respond in time, so its tools are unavailable in this chat. Other tools still work.',
    ),
  ).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Retry tools' }));
  await waitFor(() => expect(screen.queryByText(/jira/)).toBeNull());
  expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
    '/api/sessions/degraded-chat/tool-library/retry',
    expect.objectContaining({ method: 'POST' }),
  );
});

it('keeps the missing tool visible and explains a failed retry', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    String(path).endsWith('/retry')
      ? json(
          {
            code: 'tool_library_retry_failed',
            error:
              'The missing tools could not be loaded. The chat keeps its other tools; retry later.',
            status: missing,
          },
          503,
        )
      : json(missing),
  );
  render(<ToolLibraryStatus sessionId="degraded-chat" />);
  await userEvent.click(await screen.findByRole('button', { name: 'Retry tools' }));
  expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
  expect(screen.getByText(/“jira”/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry tools' })).toBeTruthy();
});

it('shows nothing for a chat whose tools all started or that is not running', async () => {
  vi.mocked(apiFetch).mockResolvedValue(json({ live: false, retrying: false, unavailable: [] }));
  const { container } = render(<ToolLibraryStatus sessionId="healthy-chat" />);
  await waitFor(() => expect(vi.mocked(apiFetch)).toHaveBeenCalled());
  expect(container.textContent).toBe('');
});
