// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RetirementResult } from '../../lib/retire-session';

const setRetired = vi.hoisted(() => vi.fn());
vi.mock('../../lib/retire-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/retire-session')>()),
  setSessionRetired: setRetired,
}));
vi.mock('../HomePinButton', () => ({ HomePinButton: () => null }));
import { SessionActions } from '../SessionActions';

afterEach(() => {
  cleanup();
  setRetired.mockReset();
});

const clean: RetirementResult = {
  failures: [],
  whileRunning: false,
  stoppedWatches: 0,
  heldTimers: 0,
};
const session = { id: 'w1', summary: 'Worker', lastModified: 1 };
const props = { onOpen: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() };

it('closes the menu after a clean retirement', async () => {
  setRetired.mockResolvedValue(clean);
  const onClose = vi.fn();
  render(<SessionActions {...props} session={session} onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retire conversation' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(setRetired).toHaveBeenCalledWith('w1', true);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows a partial retirement as an alert with Retry retirement, which repeats the steps', async () => {
  setRetired.mockResolvedValueOnce({
    ...clean,
    failures: [{ stage: 'timers', code: 'prompt_queue_unavailable' }],
  });
  const onClose = vi.fn();
  const { rerender } = render(<SessionActions {...props} session={session} onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retire conversation' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('not every step finished');
  expect(alert.textContent).toContain(
    'pausing its timers and queued prompts (prompt_queue_unavailable)',
  );
  expect(onClose).not.toHaveBeenCalled();
  // The list refreshes: the chat is now marked retired (the menu offers
  // Reopen), and Retry still retires again rather than reopening.
  rerender(
    <SessionActions
      {...props}
      session={{ ...session, retired: { at: 1, by: 'operator' } }}
      onClose={onClose}
    />,
  );
  setRetired.mockResolvedValueOnce(clean);
  fireEvent.click(screen.getByRole('button', { name: 'Retry retirement' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(setRetired.mock.calls).toEqual([
    ['w1', true],
    ['w1', true],
  ]);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('reports a Reopen that left steps undone, and Watches that stay stopped', async () => {
  const retired = { ...session, retired: { at: 1, by: 'seat' as const } };
  setRetired.mockResolvedValueOnce({
    ...clean,
    failures: [{ stage: 'timers', code: 'prompt_queue_unavailable' }],
  });
  render(<SessionActions {...props} session={retired} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reopen conversation' }));
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Reopened, but not every step finished',
  );
  expect(screen.queryByRole('button', { name: 'Retry retirement' })).toBeNull();
  setRetired.mockResolvedValueOnce({ ...clean, stoppedWatches: 2 });
  fireEvent.click(screen.getByRole('button', { name: 'Reopen conversation' }));
  expect((await screen.findByRole('status')).textContent).toContain(
    '2 PR Watches stopped by retirement stay stopped',
  );
});

it('says when the chat was retired mid-turn', async () => {
  setRetired.mockResolvedValue({ ...clean, whileRunning: true });
  render(<SessionActions {...props} session={session} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retire conversation' }));
  expect((await screen.findByRole('status')).textContent).toContain(
    'finishing the turn it was running',
  );
});
