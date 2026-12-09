// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PrWatchCoverageCards } from '../PrWatchCoverageCards';
import { apiFetch } from '../../lib/api-fetch';

vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn() }));
const reauthorizeMock = vi.hoisted(() => vi.fn());
vi.mock('../../lib/connections-api', () => ({ reauthorize: reauthorizeMock }));
const fetchMock = vi.mocked(apiFetch);
beforeEach(() => {
  reauthorizeMock.mockResolvedValue({ csrf: 'fresh-csrf', expiresAt: Date.now() + 60_000 });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  reauthorizeMock.mockReset();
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
  connectionIdentity: 'dimakis',
  state,
  failure: null,
  requestedAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
  decidedAt: state === 'pending' ? null : Date.now(),
  ...extra,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

it('names every effect, confirms identity, then approves with the manage intent and step-up', async () => {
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
  const consent = screen.getByText(/read-only GitHub connection “GitHub read-only”/).textContent;
  expect(consent).toContain('PR Watch can then read its pull requests');
  expect(consent).toContain('check the repository out');
  expect(consent).toContain('Publishing to it still needs its own approval');
  expect(screen.getByText(/From Core slice/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Watch repository' }));
  // Nothing is sent before identity is confirmed.
  const form = await screen.findByRole('form', {
    name: 'Confirm identity to add dimakis/mitzo-core',
  });
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'secret' } });
  fireEvent.submit(form);
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: 'Watch dimakis/mitzo-core?' })).toBeNull(),
  );
  expect(reauthorizeMock).toHaveBeenCalledWith('secret');
  const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(post[0]).toBe('/api/pr-monitor/coverage/0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b/approve');
  expect(post[1]?.headers).toMatchObject({ 'X-Mitzo-Access-Intent': 'manage-grants' });
  expect(post[1]?.body).toBe(JSON.stringify({ csrf: 'fresh-csrf' }));
});

it('reports a wrong passphrase on the card and sends no approval', async () => {
  reauthorizeMock.mockRejectedValueOnce(Error('Reauthorization failed'));
  fetchMock.mockResolvedValue(json({ requests: [card('pending')] }));
  render(
    <MemoryRouter>
      <PrWatchCoverageCards sessionId="chat" />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Watch repository' }));
  fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'wrong' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and add' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/Identity was not confirmed/);
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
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
