// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describePrMonitor } from '@mitzo/protocol';
import { PrWatchCard, PrWatchRow } from '../PrWatch';
import { startWatch, stopWatch } from '../../lib/pr-watch-store';
import { prProjectionFixture } from '../../test-utils/pr-watch-fixture';

vi.mock('../../lib/pr-watch-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/pr-watch-store')>()),
  startWatch: vi.fn(async () => undefined),
  stopWatch: vi.fn(async () => undefined),
}));
afterEach(() => {
  cleanup();
  vi.mocked(startWatch).mockClear();
  vi.mocked(stopWatch).mockClear();
});

const watchGroup = () =>
  within(screen.getByRole('group', { name: /Controls for dimakis\/mitzo#1432/ })).getByRole(
    'group',
    { name: 'Watch' },
  );
const renderCard = (projection: ReturnType<typeof prProjectionFixture>) =>
  render(
    <MemoryRouter>
      <PrWatchCard projection={projection} />
    </MemoryRouter>,
  );

it('shows an expired Watch as Expired with a primary Renew watch that renews, not stops', () => {
  // The incident: wakes blocked by a lapsed login while the control read "On".
  const p = prProjectionFixture();
  p.watchOwnerExpiresAt = Date.now() - 1000;
  renderCard(p);
  const group = watchGroup();
  expect(within(group).getByText('Expired')).toBeTruthy();
  expect(within(group).queryByText('On')).toBeNull();
  expect(within(group).queryByRole('switch')).toBeNull();
  fireEvent.click(within(group).getByRole('button', { name: 'Renew watch' }));
  expect(startWatch).toHaveBeenCalledWith(p);
  expect(stopWatch).not.toHaveBeenCalled();
  // Stopping stays possible, but only through its own explicit label.
  fireEvent.click(within(group).getByRole('button', { name: 'Stop watching' }));
  expect(stopWatch).toHaveBeenCalledWith(p);
});

it('labels the active Watch control with its action, so a tap never reads as "turn on"', () => {
  const p = prProjectionFixture();
  renderCard(p);
  const group = watchGroup();
  expect(within(group).getByText('On')).toBeTruthy();
  expect(within(group).queryByRole('button', { name: 'On' })).toBeNull();
  expect(within(group).queryByRole('button', { name: 'Renew watch' })).toBeNull();
  fireEvent.click(within(group).getByRole('button', { name: 'Stop watching' }));
  expect(stopWatch).toHaveBeenCalledWith(p);
  expect(startWatch).not.toHaveBeenCalled();
});

it('offers one-tap Renew on an expired row only, beside its Stop', () => {
  const lapsed = prProjectionFixture();
  lapsed.watchOwnerExpiresAt = Date.now() - 1000;
  const onRenew = vi.fn();
  const onStop = vi.fn();
  render(
    <MemoryRouter>
      <PrWatchRow
        status={describePrMonitor(lapsed, Date.now())}
        onRenew={onRenew}
        onStop={onStop}
      />
      <PrWatchRow
        status={describePrMonitor(prProjectionFixture({ pr: 7 }), Date.now())}
        onRenew={onRenew}
        onStop={onStop}
      />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Renew watch for dimakis/mitzo#1432' }));
  expect(onRenew).toHaveBeenCalledTimes(1);
  expect(onStop).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Renew watch for dimakis/mitzo#7' })).toBeNull();
});

it('offers Watch this PR when not watching', () => {
  const p = prProjectionFixture({ watch: 'off' });
  renderCard(p);
  const group = watchGroup();
  expect(within(group).getByText('Off')).toBeTruthy();
  fireEvent.click(within(group).getByRole('button', { name: 'Watch this PR' }));
  expect(startWatch).toHaveBeenCalledWith(p);
  expect(within(group).queryByRole('button', { name: 'Stop watching' })).toBeNull();
});
