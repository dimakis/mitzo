// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PrWatchCoverageCards } from '../PrWatchCoverageCards';
import { apiFetch } from '../../lib/api-fetch';

vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn() }));
const fetchMock = vi.mocked(apiFetch);
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

const card = (state: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  id: '0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b',
  repository: 'dimakis/mitzo-core',
  conversationId: 'chat',
  conversationTitle: 'Core slice',
  headSha: 'a'.repeat(40),
  connectionId: 'conn',
  connectionRevision: 2,
  connectionLabel: 'GitHub read-only',
  state,
  failure: null,
  requestedAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
  decidedAt: state === 'pending' ? null : Date.now(),
  ...extra,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

it('asks once to watch an uncovered repository and approves it with the manage intent', async () => {
  let current = [card('pending')];
  fetchMock.mockImplementation(async (path, init) => {
    if (init?.method === 'POST') {
      current = [card('approved')];
      return json({ request: current[0] });
    }
    return json({ requests: current });
  });
  render(
    <MemoryRouter>
      <PrWatchCoverageCards />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('heading', { name: 'Watch dimakis/mitzo-core?' })).toBeTruthy();
  expect(screen.getByText(/read-only GitHub connection “GitHub read-only”/)).toBeTruthy();
  expect(screen.getByText(/From Core slice/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Watch repository' }));
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: 'Watch dimakis/mitzo-core?' })).toBeNull(),
  );
  const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(post[0]).toBe('/api/pr-monitor/coverage/0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b/approve');
  expect(post[1]?.headers).toMatchObject({ 'X-Mitzo-Access-Intent': 'manage-grants' });
});

it('shows a refused decision on the card instead of dropping it', async () => {
  fetchMock.mockImplementation(async (_path, init) =>
    init?.method === 'POST'
      ? json(
          { code: 'coverage_extend_failed', error: 'The connection is changing. Try again.' },
          409,
        )
      : json({ requests: [card('pending')] }),
  );
  render(
    <MemoryRouter>
      <PrWatchCoverageCards sessionId="chat" />
    </MemoryRouter>,
  );
  fireEvent.click(
    await screen.findByRole('button', { name: 'Decline watching dimakis/mitzo-core' }),
  );
  expect((await screen.findByRole('alert')).textContent).toBe(
    'The connection is changing. Try again.',
  );
  // Still pending and actionable.
  expect(screen.getByRole('button', { name: 'Watch repository' })).toBeTruthy();
});

it.each([
  ['declined', /Declined/],
  ['expired', /Expired without a decision/],
  ['failed', /Could not be applied/],
])('keeps a %s outcome visible with the Connections remedy', async (state, text) => {
  fetchMock.mockResolvedValue(json({ requests: [card(state)] }));
  render(
    <MemoryRouter>
      <PrWatchCoverageCards />
    </MemoryRouter>,
  );
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'dimakis/mitzo-core is not watched' })).toBeTruthy();
  expect(screen.getByRole('link', { name: /Add it in Connections/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Watch repository' })).toBeNull();
});

it('renders nothing without cards and reports a load failure', async () => {
  fetchMock.mockResolvedValueOnce(json({ requests: [card('approved')] }));
  const { container } = render(
    <MemoryRouter>
      <PrWatchCoverageCards />
    </MemoryRouter>,
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(container.textContent).toBe('');
  cleanup();
  fetchMock.mockResolvedValueOnce(json({}, 500));
  render(
    <MemoryRouter>
      <PrWatchCoverageCards />
    </MemoryRouter>,
  );
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be loaded/);
});
