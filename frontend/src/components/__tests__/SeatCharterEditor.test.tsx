// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  DEFAULT_SEAT_CHARTERS,
  DEFAULT_WORKER_CHARTER,
  type SeatDetail,
  type SeatRecord,
} from '@mitzo/protocol';
import { SeatCharterDialog } from '../SeatCharterEditor';
import { seatSummaryFixture } from '../../test-utils/cos-seat-fixtures';
import { charterChanges, charterPreview, normalizeCharter } from '../../lib/seat-charter';

const api = vi.hoisted(() => ({
  routes: {} as Record<string, { status: number; body: unknown }>,
  calls: [] as { url: string; method: string; body: unknown }[],
}));
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    api.calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = api.routes[`${method} ${url}`];
    if (!route) throw new Error(`unexpected ${method} ${url}`);
    return { ok: route.status < 300, status: route.status, json: async () => route.body };
  },
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));
const dialogs = vi.hoisted(() => ({ openSeatInfo: vi.fn() }));
vi.mock('../../lib/seat-dialogs', () => dialogs);

const SEAT_URL = '/api/seats/mitzo';
function route(method: string, url: string, body: unknown, status = 200) {
  api.routes[`${method} ${url}`] = { status, body };
}
const patches = () => api.calls.filter((call) => call.method === 'PATCH').map((call) => call.body);
async function settle() {
  await act(async () => {});
  await act(async () => {});
}
function seat(patch: Partial<SeatRecord> = {}): SeatRecord {
  return { ...seatSummaryFixture.seat, revision: 4, ...patch };
}
function detail(record: SeatRecord): SeatDetail {
  return {
    ...seatSummaryFixture,
    seat: record,
    terms: [],
    predecessors: [],
    readableLabels: ['work', 'personal'],
  };
}
const field = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const save = () => screen.getByRole('button', { name: 'Save charters' }) as HTMLButtonElement;
async function open(record: SeatRecord) {
  route('GET', SEAT_URL, detail(record));
  render(<SeatCharterDialog seatId="mitzo" onClose={() => {}} />);
  await settle();
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  api.routes = {};
  api.calls = [];
  dialogs.openSeatInfo.mockReset();
});
afterEach(cleanup);

describe('Seat charter editor', () => {
  it('shows each default, saves only changed charters from the starting revision', async () => {
    await open(seat());
    expect(screen.getByRole('heading', { name: 'Mitzo charter' })).toBeTruthy();
    expect(field().value).toBe(DEFAULT_SEAT_CHARTERS.mitzo);
    expect(screen.getByText(/Term charter · Built-in default for this seat/)).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(field(), { target: { value: '  Merge on Tuesdays only.  ' } });
    expect(screen.getByRole('button', { name: /Term charter.*unsaved/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Worker charter' }));
    expect(
      screen.getByRole('button', { name: 'Worker charter' }).getAttribute('aria-pressed'),
    ).toBe('true');
    expect(field().value).toBe(DEFAULT_WORKER_CHARTER);
    route('PATCH', SEAT_URL, seat({ revision: 5, charter: 'Merge on Tuesdays only.' }));
    fireEvent.click(save());
    await settle();
    expect(patches()).toEqual([{ charter: 'Merge on Tuesdays only.', expectedRevision: 4 }]);
    expect(screen.getByRole('status').textContent).toMatch(/Saved\. The term and workers follow/);
    expect(save().disabled).toBe(true);
    // The next save starts from the saved revision.
    fireEvent.change(field(), { target: { value: 'Report daily.' } });
    route('PATCH', SEAT_URL, seat({ revision: 6, workerCharter: 'Report daily.' }));
    fireEvent.click(save());
    await settle();
    expect(patches()[1]).toEqual({ workerCharter: 'Report daily.', expectedRevision: 5 });
  });

  it('restores the default as null and treats the default text as no change', async () => {
    await open(seat({ charter: 'Mine' }));
    expect(field().value).toBe('Mine');
    expect(screen.getByText(/Term charter · Edited/)).toBeTruthy();
    fireEvent.change(field(), { target: { value: DEFAULT_SEAT_CHARTERS.mitzo } });
    route('PATCH', SEAT_URL, seat({ revision: 5, charter: null }));
    fireEvent.click(save());
    await settle();
    expect(patches()).toEqual([{ charter: null, expectedRevision: 4 }]);
    expect(
      (screen.getByRole('button', { name: 'Restore the default' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('keeps the draft on a refused stale save and offers the latest copy or the draft', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    route('PATCH', SEAT_URL, { status: 'refused', code: 'seat_revision_conflict' }, 409);
    // Someone else changed the term charter meanwhile.
    route('GET', SEAT_URL, detail(seat({ revision: 5, charter: 'Theirs' })));
    fireEvent.click(save());
    await settle();
    expect(screen.getAllByRole('alert').map((node) => node.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/charters changed elsewhere/),
        'The seat changed while you were editing, so nothing was saved. Your draft is kept.',
      ]),
    );
    expect(field().value).toBe('Mine');
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Keep my draft' }));
    route('PATCH', SEAT_URL, seat({ revision: 6, charter: 'Mine' }));
    fireEvent.click(save());
    await settle();
    expect(patches()[1]).toEqual({ charter: 'Mine', expectedRevision: 5 });
  });

  it('absorbs a seat change that left the charters alone, and can take the latest copy', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    route('PATCH', SEAT_URL, { status: 'refused', code: 'seat_revision_conflict' }, 409);
    route('GET', SEAT_URL, detail(seat({ revision: 5, title: 'Mitzo' })));
    fireEvent.click(save());
    await settle();
    expect(screen.queryByRole('button', { name: 'Keep my draft' })).toBeNull();
    route('PATCH', SEAT_URL, seat({ revision: 6, charter: 'Mine' }));
    fireEvent.click(save());
    await settle();
    expect(patches()[1]).toEqual({ charter: 'Mine', expectedRevision: 5 });
  });

  it('adopts the other charter changed elsewhere instead of reverting it', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    route('PATCH', SEAT_URL, { status: 'refused', code: 'seat_revision_conflict' }, 409);
    // Someone else set the worker charter; this form only changed the term charter.
    route('GET', SEAT_URL, detail(seat({ revision: 5, workerCharter: 'Theirs' })));
    fireEvent.click(save());
    await settle();
    // No clash: the untouched worker charter takes the latest copy.
    expect(screen.queryByRole('button', { name: 'Keep my draft' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Worker charter' }));
    expect(field().value).toBe('Theirs');
    route('PATCH', SEAT_URL, seat({ revision: 6, charter: 'Mine', workerCharter: 'Theirs' }));
    fireEvent.click(save());
    await settle();
    expect(patches()[1]).toEqual({ charter: 'Mine', expectedRevision: 5 });
  });

  it('keeps an untouched charter at its latest copy when keeping the draft', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    route('PATCH', SEAT_URL, { status: 'refused', code: 'seat_revision_conflict' }, 409);
    // Both charters changed elsewhere; only the term charter clashes with this draft.
    route(
      'GET',
      SEAT_URL,
      detail(seat({ revision: 5, charter: 'Their term', workerCharter: 'Their workers' })),
    );
    fireEvent.click(save());
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Keep my draft' }));
    route(
      'PATCH',
      SEAT_URL,
      seat({ revision: 6, charter: 'Mine', workerCharter: 'Their workers' }),
    );
    fireEvent.click(save());
    await settle();
    expect(patches()[1]).toEqual({ charter: 'Mine', expectedRevision: 5 });
  });

  it('treats its own write arriving by refresh as no conflict', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    // An earlier unconfirmed save was applied: the refreshed copy already holds this draft.
    route('PATCH', SEAT_URL, { status: 'refused', code: 'seat_revision_conflict' }, 409);
    route('GET', SEAT_URL, detail(seat({ revision: 5, charter: 'Mine' })));
    fireEvent.click(save());
    await settle();
    expect(screen.queryByText(/charters changed elsewhere/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Keep my draft' })).toBeNull();
    expect(field().value).toBe('Mine');
    expect(save().disabled).toBe(true);
  });

  it('discards the draft for the latest copy on request', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    route('PATCH', SEAT_URL, { status: 'refused', code: 'seat_revision_conflict' }, 409);
    route('GET', SEAT_URL, detail(seat({ revision: 5, charter: 'Theirs' })));
    fireEvent.click(save());
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Use the latest' }));
    expect(field().value).toBe('Theirs');
    expect(save().disabled).toBe(true);
  });

  it('refuses text over the limit before sending and keeps archived seats read-only', async () => {
    await open(seat());
    fireEvent.change(field(), { target: { value: 'x'.repeat(8001) } });
    expect(save().disabled).toBe(true);
    expect(screen.getByText(/8001 \/ 8000 characters/).className).toBe('seat-error');
    cleanup();
    await open(seat({ archivedAt: 5 }));
    expect(field().readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save charters' })).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/archived, so its charter is read-only/);
  });

  it('shows an unreadable seat with Try again, and Done returns to Seat info', async () => {
    route('GET', SEAT_URL, { status: 'failed' }, 503);
    render(<SeatCharterDialog seatId="mitzo" onClose={() => {}} />);
    await settle();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    cleanup();
    await open(seat());
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(dialogs.openSeatInfo).toHaveBeenCalledWith('mitzo');
  });
});

describe('charter helpers', () => {
  const record = seat();
  it('normalizes empty or default text to null and sends only changes', () => {
    expect(normalizeCharter(record, 'term', '   ')).toBeNull();
    expect(normalizeCharter(record, 'worker', `${DEFAULT_WORKER_CHARTER}\n`)).toBeNull();
    expect(normalizeCharter(record, 'term', ' x ')).toBe('x');
    expect(
      charterChanges(record, { term: null, worker: 'w' }, { term: null, worker: ' w ' }),
    ).toEqual({});
    expect(
      charterChanges(record, { term: 'a', worker: null }, { term: null, worker: 'b' }),
    ).toEqual({ charter: null, workerCharter: 'b' });
  });
  it('previews the first non-empty line', () => {
    expect(charterPreview('\n\nFirst line\nSecond')).toBe('First line');
    expect(charterPreview('y'.repeat(200), 10)).toBe('yyyyyyyyy…');
  });
});
