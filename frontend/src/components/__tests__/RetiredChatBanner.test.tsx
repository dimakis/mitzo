// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const reopen = vi.hoisted(() => vi.fn());
vi.mock('../../lib/retire-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/retire-session')>()),
  setSessionRetired: reopen,
}));
import { RetiredChatBanner } from '../RetiredChatBanner';

afterEach(() => {
  cleanup();
  reopen.mockReset();
});

const clean = { failures: [], whileRunning: false, stoppedWatches: 0, heldTimers: 0 };

it('explains a retired chat and reopens it', async () => {
  reopen.mockResolvedValue(clean);
  render(<RetiredChatBanner sessionId="w1" retired={{ at: 1, by: 'seat' }} />);
  expect(screen.getByRole('status').textContent).toContain('Retired by the seat');
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  await waitFor(() => expect(reopen).toHaveBeenCalledWith('w1', false));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('reports a Reopen whose steps did not all finish', async () => {
  reopen.mockResolvedValue({
    ...clean,
    failures: [{ stage: 'timers', code: 'prompt_queue_unavailable' }],
  });
  render(<RetiredChatBanner sessionId="w1" retired={{ at: 1, by: 'seat' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Reopened, but not every step finished',
  );
});

it('keeps the banner and shows why when Reopen fails', async () => {
  reopen.mockRejectedValue(new Error('Session not found'));
  render(<RetiredChatBanner sessionId="w1" retired={{ at: 1, by: 'operator' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Session not found');
});
