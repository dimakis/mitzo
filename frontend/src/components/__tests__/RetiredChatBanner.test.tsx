// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const reopen = vi.hoisted(() => vi.fn());
vi.mock('../../lib/retire-session', () => ({ setSessionRetired: reopen }));
import { RetiredChatBanner } from '../RetiredChatBanner';

afterEach(() => {
  cleanup();
  reopen.mockReset();
});

it('explains a retired chat, notes a finishing turn, and reopens it', async () => {
  reopen.mockResolvedValue(undefined);
  render(<RetiredChatBanner sessionId="w1" retired={{ at: 1, by: 'seat' }} running />);
  expect(screen.getByRole('status').textContent).toContain('Retired by the seat');
  expect(screen.getByRole('status').textContent).toContain('finishing its current turn');
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  await waitFor(() => expect(reopen).toHaveBeenCalledWith('w1', false));
});

it('keeps the banner and shows why when Reopen fails', async () => {
  reopen.mockRejectedValue(new Error('Session not found'));
  render(<RetiredChatBanner sessionId="w1" retired={{ at: 1, by: 'operator' }} running={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Session not found');
});
