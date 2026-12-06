// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CosSeatPinnedRow } from '../CosSeatPinnedRow';
import {
  personalSeatFixture,
  seatSummaryFixture,
  seatSummariesFixture,
  workSeatFixture,
} from '../../test-utils/cos-seat-fixtures';

const dialogs = vi.hoisted(() => ({ openSeatInfo: vi.fn() }));
vi.mock('../../lib/seat-dialogs', () => ({ openSeatInfo: dialogs.openSeatInfo }));

const api = vi.hoisted(() => ({ seats: { status: 200, body: {} as unknown } }));
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: async () => ({
    ok: api.seats.status === 200,
    status: api.seats.status,
    json: async () => api.seats.body,
  }),
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));
vi.mock('../NotificationProvider', () => ({
  useNotifications: () => ({ feed: { needsYou: 2 } }),
}));

async function show(activeChatId?: string) {
  const onOpen = vi.fn();
  const view = render(<CosSeatPinnedRow activeChatId={activeChatId} onOpen={onOpen} />);
  await act(async () => {});
  return { onOpen, view };
}
const seats = (summary = seatSummaryFixture) => ({ status: 200, body: { seats: [summary] } });
beforeEach(() => {
  api.seats = seats();
});
afterEach(cleanup);

describe('CosSeatPinnedRow', () => {
  it('opens the current term chat with the seat’s needs-you count', async () => {
    const { onOpen } = await show();
    const row = screen.getByRole('button', { name: 'Mitzo, Seat · Term 3, 1 needs you' });
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledWith('chat/16a7bade');
    expect(row.getAttribute('aria-current')).toBeNull();
  });

  it('marks the row current while the seat chat is open', async () => {
    await show('chat/16a7bade');
    expect(screen.getByRole('button').getAttribute('aria-current')).toBe('true');
  });

  it('pins all three seats in order; a seat without a term opens Seat info, not a chat', async () => {
    api.seats = {
      status: 200,
      body: { seats: [seatSummaryFixture, workSeatFixture, personalSeatFixture] },
    };
    const { onOpen } = await show();
    expect(screen.getAllByRole('button').map((row) => row.getAttribute('aria-label'))).toEqual([
      'Mitzo, Seat · Term 3, 1 needs you',
      'Work CoS, Seat · no term, 1 needs you',
      'Personal CoS, Seat · no term, 0 need you',
    ]);
    expect(screen.getByText('Seat · no term · 1 needs you').getAttribute('data-alert')).toBe(
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: /^Work CoS/ }));
    expect(onOpen).not.toHaveBeenCalled();
    expect(dialogs.openSeatInfo).toHaveBeenCalledWith('work-cos');
  });

  for (const count of [0, 1, 3, 8])
    it(`pins ${count} seat${count === 1 ? '' : 's'}, one row each in the store’s order`, async () => {
      const summaries = seatSummariesFixture(count);
      api.seats = { status: 200, body: { seats: summaries } };
      const { view } = await show();
      const rows = screen.queryAllByRole('button');
      expect(rows.map((row) => row.getAttribute('aria-label')?.split(',')[0])).toEqual(
        summaries.map((summary) => summary.seat.title),
      );
      // No seats: no pinned row at all (Today offers Add a seat).
      if (!count) expect(view.container.textContent).toBe('');
    });

  it('stays visible but not openable when the store is unavailable, using Inbox’s count', async () => {
    api.seats = { status: 404, body: undefined };
    const { onOpen } = await show();
    expect(screen.queryByRole('button')).toBeNull();
    expect(
      screen.getByRole('group', { name: 'Seats, Seats unavailable, 2 need you' }),
    ).toBeTruthy();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('is hidden when the store reports that no seat exists', async () => {
    api.seats = { status: 200, body: { seats: [] } };
    const { view } = await show();
    expect(view.container.textContent).toBe('');
  });
});
