// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describePrMonitor } from '@mitzo/protocol';
import { PrWatchCard, PrWatchRow, PrWatchSection } from '../PrWatch';
import { startWatch, stopWatch } from '../../lib/pr-watch-store';
import { prProjectionFixture } from '../../test-utils/pr-watch-fixture';

/** Snapshot override for the Links & access section test (null: real store). */
const snapshot = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../lib/pr-watch-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/pr-watch-store')>();
  return {
    ...actual,
    startWatch: vi.fn(async () => undefined),
    stopWatch: vi.fn(async () => undefined),
    usePrWatchSnapshot: () =>
      (snapshot.current as ReturnType<typeof actual.usePrWatchSnapshot> | null) ??
      actual.usePrWatchSnapshot(),
  };
});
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

it('disables an expired row’s Renew while a change for that PR is queued (no double renew)', () => {
  const lapsed = prProjectionFixture();
  lapsed.watchOwnerCurrent = false;
  const sid = lapsed.subscription.id;
  const inventory = {
    data: { executionAvailable: true, executionDigest: 'd'.repeat(64), subscriptions: [lapsed] },
    loading: false,
    error: null,
  };
  const queued = {
    requestId: 'renew-1',
    kind: 'watch',
    sessionId: 'chat-1',
    subscriptionId: sid,
    reference: 'dimakis/mitzo#1432',
    body: {},
    state: 'queued',
    message: '',
    updatedAt: Date.now(),
  };
  const renew = () => screen.getByRole('button', { name: 'Renew watch for dimakis/mitzo#1432' });
  snapshot.current = { inventories: { 'chat-1': inventory }, overview: {}, operations: [] };
  const { rerender } = render(
    <MemoryRouter>
      <PrWatchSection sessionId="chat-1" />
    </MemoryRouter>,
  );
  expect(renew()).toHaveProperty('disabled', false);
  fireEvent.click(renew());
  expect(startWatch).toHaveBeenCalledTimes(1);
  snapshot.current = { inventories: { 'chat-1': inventory }, overview: {}, operations: [queued] };
  rerender(
    <MemoryRouter>
      <PrWatchSection sessionId="chat-1" />
    </MemoryRouter>,
  );
  expect(renew()).toHaveProperty('disabled', true);
  snapshot.current = null;
});

/** A Watch the server stopped because its GitHub connection went unavailable. */
const connectionLost = (cause?: string) => {
  const p = prProjectionFixture();
  p.subscription.lifecycle = 'unavailable';
  p.diagnostic = {
    code: 'connection_unavailable',
    stage: 'read',
    nextRefreshAt: null,
    ...(cause ? { cause } : {}),
  };
  return p;
};

it('keeps Stop for a Watch whose connection changed, without a Renew that cannot work', () => {
  const p = connectionLost('connection_revision_changed');
  renderCard(p);
  const group = watchGroup();
  expect(within(group).getByText('Connection changed')).toBeTruthy();
  expect(within(group).queryByRole('button', { name: 'Renew watch' })).toBeNull();
  fireEvent.click(within(group).getByRole('button', { name: 'Stop watching' }));
  expect(stopWatch).toHaveBeenCalledWith(p);
});

it('keeps Renew and Stop for a Watch whose connection was unavailable without a known cause', () => {
  const p = connectionLost();
  renderCard(p);
  const group = watchGroup();
  expect(within(group).getByText('Connection unavailable')).toBeTruthy();
  fireEvent.click(within(group).getByRole('button', { name: 'Renew watch' }));
  expect(startWatch).toHaveBeenCalledWith(p);
  fireEvent.click(within(group).getByRole('button', { name: 'Stop watching' }));
  expect(stopWatch).toHaveBeenCalledWith(p);
});

it('offers Stop on the chat list row of a Watch that lost its connection', () => {
  const lost = connectionLost('connection_revision_changed');
  snapshot.current = {
    inventories: {
      'chat-1': {
        data: {
          executionAvailable: true,
          executionDigest: 'd'.repeat(64),
          subscriptions: [lost],
        },
        loading: false,
        error: null,
      },
    },
    overview: {},
    operations: [],
  };
  render(
    <MemoryRouter>
      <PrWatchSection sessionId="chat-1" />
    </MemoryRouter>,
  );
  expect(screen.queryByRole('button', { name: 'Renew watch for dimakis/mitzo#1432' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop watching dimakis/mitzo#1432' })).toBeTruthy();
  snapshot.current = null;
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
