// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { SessionAccess } from '../SessionAccess';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../../lib/api-fetch', () => ({
  apiFetch,
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
}));
vi.mock('../../lib/connections-access-api', () => ({ getConnectionsAccess: vi.fn() }));
vi.mock('../PrWatch', () => ({ PrWatchBadge: () => null, PrWatchSection: () => null }));
vi.mock('../../lib/pr-watch-store', () => ({ usePrWatchRefresh: () => undefined }));
vi.mock('../../lib/pr-watch-presentation', () => ({
  prBadgeLabel: () => '',
  useSessionPrStatuses: () => ({
    inventory: undefined,
    projections: [],
    watched: 0,
    needsYou: 0,
    urgency: null,
  }),
}));
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

let navigate: ReturnType<typeof useNavigate>;
function Harness() {
  navigate = useNavigate();
  const location = useLocation();
  return (
    <>
      <output aria-label="location">{location.pathname + location.search}</output>
      <SessionAccess sessionId="one" />
    </>
  );
}

it('opens Links & access when an already-mounted chat receives ?access=links, once', async () => {
  apiFetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
  render(
    <MemoryRouter initialEntries={['/chat/one']}>
      <Harness />
    </MemoryRouter>,
  );
  expect(screen.queryByRole('dialog', { name: 'Links & access' })).toBeNull();
  await act(async () => navigate('/chat/one?access=links'));
  expect(await screen.findByRole('dialog', { name: 'Links & access' })).toBeTruthy();
  // The request is consumed so a later mount or render cannot reopen it.
  expect(screen.getByLabelText('location').textContent).toBe('/chat/one');
});
