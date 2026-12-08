// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SeatDetail, SeatLedgerStorage } from '@mitzo/protocol';
import { LedgerStorageSection } from '../SeatDialogs';
import { seatSummaryFixture } from '../../test-utils/cos-seat-fixtures';

const api = vi.hoisted(() => ({
  routes: {} as Record<string, { status: number; body: unknown }[]>,
  calls: [] as { url: string; method: string; body: unknown }[],
}));
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    api.calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const queue = api.routes[`${method} ${url}`];
    const route = queue && (queue.length > 1 ? queue.shift()! : queue[0]);
    if (!route) throw new Error(`unexpected ${method} ${url}`);
    return { ok: route.status < 300, status: route.status, json: async () => route.body };
  },
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));

const PROMOTE = 'POST /api/seats/mitzo/decisions/promote';
const decisions = {
  ledger: 'decisions',
  seat: 'mitzo',
  revision: 3,
  updatedBy: 'term-1',
  updatedAt: 1,
  entries: [
    {
      key: 'd-old',
      revision: 1,
      updatedBy: 'term-1',
      updatedAt: 1,
      source: 's',
      label: 'work',
      data: {
        decision: 'All CI green before merge',
        by: 'Dimitri',
        at: '2026-11-20T10:00:00Z',
        source: { chatId: 'c' },
      },
    },
    {
      key: 'd-new',
      revision: 3,
      updatedBy: 'term-1',
      updatedAt: 3,
      source: 's',
      label: 'work',
      data: {
        decision: 'Recent',
        by: 'Dimitri',
        at: '2026-12-06T10:00:00Z',
        source: { chatId: 'c' },
      },
    },
  ],
};
const storage = (overrides: Partial<SeatLedgerStorage> = {}): SeatLedgerStorage => ({
  seat: 'mitzo',
  ledgers: [
    {
      ledger: 'merge_queue',
      revision: 12,
      openRows: 41,
      cap: 40,
      retainedWrites: 12,
      retainedBytes: 4096,
      checkpoint: null,
    },
    {
      ledger: 'incidents',
      revision: 9,
      openRows: 2,
      cap: 20,
      retainedWrites: 3,
      retainedBytes: 300,
      checkpoint: {
        ledger: 'incidents',
        throughRevision: 6,
        throughTerm: 1,
        compactedAt: 5,
        writes: 6,
        bytes: 900,
        archive: { itemId: 'item', artifactId: 'a', revision: 1, sha256: 'b' },
      },
    },
  ],
  decisionsToReview: ['d-old'],
  lastCompaction: { at: Date.now(), status: 'blocked', code: 'no_telos_item' },
  ...overrides,
});
const detail = (value: SeatLedgerStorage | undefined): SeatDetail => ({
  ...seatSummaryFixture,
  terms: [],
  predecessors: [],
  readableLabels: ['work'],
  ...(value ? { storage: value } : {}),
});
async function settle() {
  await act(async () => {});
  await act(async () => {});
}
function show(value: SeatLedgerStorage | undefined) {
  return render(
    <MemoryRouter>
      <LedgerStorageSection detail={detail(value)} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  api.routes = { 'GET /api/seats/mitzo/ledgers/decisions': [{ status: 200, body: decisions }] };
  api.calls = [];
});
afterEach(cleanup);

describe('Ledger storage in Seat info', () => {
  it('shows rows against caps, retained and compacted writes, and why compaction is blocked', async () => {
    show(storage());
    await settle();
    const list = screen.getByRole('list', { name: 'Ledger storage' });
    expect(list.textContent).toContain('Merge queue');
    expect(list.textContent).toContain('41/40 open rows (over cap)');
    expect(list.textContent).toContain('12 writes kept (4.0 KB)');
    expect(list.textContent).toContain('2/20 open rows · 3 writes kept (300 B)');
    expect(list.textContent).toContain('6 compacted through revision 6');
    expect(screen.getByText(/Compaction blocked/).textContent).toContain(
      'created when compaction first needs it',
    );
  });

  it('lists only decisions due for review and promotes one, reusing the request id on retry', async () => {
    api.routes[PROMOTE] = [
      { status: 503, body: { status: 'failed', code: 'seat_store_unavailable' } },
      { status: 200, body: { receipt: { status: 'appended' } } },
    ];
    show(storage());
    await settle();
    const review = screen.getByRole('list', { name: 'Decisions to review' });
    expect(review.textContent).toContain('All CI green before merge');
    expect(review.textContent).not.toContain('Recent');
    const button = screen.getByRole('button', { name: 'Promote decision d-old to the charter' });
    fireEvent.click(button);
    await settle();
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(button);
    await settle();
    expect(screen.getByRole('status').textContent).toContain('Promoted to the charter');
    const bodies = api.calls.filter((call) => `${call.method} ${call.url}` === PROMOTE);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.body).toMatchObject({ key: 'd-old' });
    // The retry of an unconfirmed promotion is the same request.
    expect((bodies[1]!.body as { requestId: string }).requestId).toBe(
      (bodies[0]!.body as { requestId: string }).requestId,
    );
  });

  it('reports a finished compaction and renders nothing without storage', async () => {
    show(
      storage({
        decisionsToReview: [],
        lastCompaction: { at: Date.now(), status: 'compacted', writes: 7 },
      }),
    );
    await settle();
    expect(screen.getByText(/7 writes archived to Telos/)).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Decisions to review' })).toBeNull();
    cleanup();
    const { container } = show(undefined);
    await settle();
    expect(container.textContent).toBe('');
  });
});
