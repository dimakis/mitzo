// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MitzoNotification, NeedsYouItem } from '@mitzo/protocol';
import { CosSeatsSection } from '../CosSeatCard';
import { DiskFloorProvider } from '../DiskFloorProvider';
import { interactiveRespondRequest } from '@mitzo/protocol';
import {
  approvalFixture,
  seatItemFixture,
  seatSummaryFixture,
  seatSummariesFixture,
  workSeatFixture,
  personalSeatFixture,
} from '../../test-utils/cos-seat-fixtures';
import type { Session } from '../../types/chat';

type Reply = { status: number; body?: unknown } | 'network';
const api = vi.hoisted(() => ({
  seats: [] as Reply[],
  seatNeeds: [] as Reply[],
  inbox: [] as Reply[],
  respond: [] as Reply[],
  resume: [] as Reply[],
  rotate: [] as Reply[],
  disk: [] as Reply[],
  dismiss: [] as Reply[],
  dismissed: [] as Reply[],
  calls: [] as { url: string; init?: RequestInit }[],
}));
function reply(queue: Reply[]) {
  const next = queue.length > 1 ? queue.shift()! : queue[0];
  if (!next || next === 'network') return Promise.reject(new TypeError('Failed to fetch'));
  return Promise.resolve({
    ok: next.status >= 200 && next.status < 300,
    status: next.status,
    json: async () => {
      if (next.body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return next.body;
    },
  });
}
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: (url: string, init?: RequestInit) => {
    api.calls.push({ url, init });
    if (url === '/api/seats') return reply(api.seats);
    if (/^\/api\/seats\/[^/]+\/needs-you\?scope=all$/.test(url)) return reply(api.seatNeeds);
    if (url.startsWith('/api/notifications?filter=needs')) return reply(api.inbox);
    if (url.endsWith('/respond')) return reply(api.respond);
    if (url === '/api/session-timers/resume-blocked') return reply(api.resume);
    if (/^\/api\/seats\/[^/]+\/workers\/[^/]+\/rotate$/.test(url)) return reply(api.rotate);
    if (url === '/api/session-timers') return reply([{ status: 200, body: [] }]);
    if (url === '/api/disk/floor') return reply(api.disk);
    if (url === '/api/notifications/needs-you/dismissed') return reply(api.dismissed);
    if (url.startsWith('/api/notifications/needs-you/')) return reply(api.dismiss);
    return Promise.reject(new Error(`unexpected ${url}`));
  },
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));

const now = Date.now();
const sessions = [
  { id: 's1', summary: 'Deploy 2 worker', lastModified: 1 },
  {
    id: 'chat/16a7bade',
    summary: 'Frank',
    lastModified: 1,
    contextUsage: {
      used: 38_000,
      limits: { contextWindow: 100_000, source: 'provider', stale: false },
    },
  },
] as Session[];
const inboxFeed = (items: MitzoNotification[], total = items.length) => ({
  status: 200,
  body: { items, total, needsYou: total },
});
const seatView = (items: NeedsYouItem[], count = items.length) => ({
  status: 200,
  body: {
    ledger: 'needs_you',
    seat: 'mitzo',
    scope: 'all',
    generatedAt: now,
    count,
    items,
  },
});

const GiB = 1024 ** 3;
const diskBelow = {
  freeBytes: 19.1 * GiB,
  totalBytes: 926 * GiB,
  floorBytes: 20 * GiB,
  belowFloor: true,
};

async function show() {
  render(
    <MemoryRouter>
      <DiskFloorProvider>
        <CosSeatsSection sessions={sessions} />
      </DiskFloorProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  await act(async () => {});
}

beforeEach(() => {
  api.seats = [{ status: 200, body: { seats: [seatSummaryFixture] } }];
  api.seatNeeds = [seatView([seatItemFixture(Date.now())])];
  api.inbox = [inboxFeed([approvalFixture(Date.now())])];
  api.respond = [{ status: 200, body: { ok: true } }];
  api.disk = [{ status: 200, body: { floor: { ...diskBelow, belowFloor: false } } }];
  api.calls = [];
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CosSeatCard seat state', () => {
  it('shows the term, holder, context and links into the seat and its ledgers', async () => {
    await show();
    const card = screen.getByRole('region', { name: 'Mitzo' });
    expect(within(card).getByText('Ready')).toBeTruthy();
    expect(within(card).getByText('Term 3 · Frank · context 38%')).toBeTruthy();
    expect(
      within(card).getByRole('link', { name: 'Open Merge queue: 3' }).getAttribute('href'),
    ).toBe('/chat/chat%2F16a7bade?ledgers=merge_queue');
    expect(within(card).getByRole('link', { name: 'Open Incidents: 1' }).getAttribute('href')).toBe(
      '/chat/chat%2F16a7bade?ledgers=incidents',
    );
    expect(within(card).getByRole('link', { name: 'Open Needs you: 1' }).getAttribute('href')).toBe(
      '/chat/chat%2F16a7bade?ledgers=needs_you',
    );
    // The primary action carries visible text and a seat-specific accessible name.
    const openSeat = within(card).getByRole('link', { name: 'Open Mitzo' });
    expect(openSeat.textContent).toBe('Open seat');
    expect(openSeat.className).toBe('cos-seat-primary');
    expect(openSeat.getAttribute('href')).toBe('/chat/chat%2F16a7bade');
    expect(within(card).getByRole('link', { name: 'Mitzo ledgers' }).getAttribute('href')).toBe(
      '/chat/chat%2F16a7bade?ledgers=needs_you',
    );
    expect(within(card).getByRole('button', { name: 'Mitzo seat info' })).toBeTruthy();
  });

  it('shows the default seats compactly, in the store’s order', async () => {
    api.seats = [
      {
        status: 200,
        body: { seats: [seatSummaryFixture, workSeatFixture, personalSeatFixture] },
      },
    ];
    await show();
    const titles = screen
      .getAllByRole('heading', { level: 2 })
      .map((heading) => heading.textContent);
    expect(titles).toEqual(['Seats', 'Mitzo', 'Work CoS', 'Personal CoS']);
    const work = screen.getByRole('region', { name: 'Work CoS' });
    expect(within(work).getByText('No term')).toBeTruthy();
    expect(within(work).getByText('No chat holds the seat yet.')).toBeTruthy();
    expect(within(work).getByRole('button', { name: 'Choose a chat' })).toBeTruthy();
    // A seat without a term focuses the shared Needs you list instead of a ledger page.
    fireEvent.click(within(work).getByRole('button', { name: 'Show Needs you: 1' }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Needs you' }));
  });

  for (const count of [1, 3, 8])
    it(`lays out ${count} seat${count === 1 ? '' : 's'} as one card each, in order`, async () => {
      // The first seat is personal here, so Needs you across chats comes from a work seat.
      const seats = seatSummariesFixture(count + 1).slice(1);
      api.seats = [{ status: 200, body: { seats } }];
      await show();
      const titles = screen
        .getAllByRole('heading', { level: 2 })
        .map((heading) => heading.textContent)
        .slice(1);
      expect(titles).toEqual(seats.map((summary) => summary.seat.title));
      expect(document.querySelector('.cos-seat-grid')?.getAttribute('data-count')).toBe(
        String(count),
      );
      for (const summary of seats)
        expect(
          screen.getByRole('button', { name: `${summary.seat.title} seat info` }),
        ).toBeTruthy();
      const firstWork = seats.find((summary) => summary.seat.seatClass === 'work');
      const needsCalls = api.calls.filter((call) => call.url.includes('/needs-you'));
      expect(needsCalls.map((call) => call.url)).toEqual(
        firstWork ? [`/api/seats/${firstWork.seat.id}/needs-you?scope=all`] : [],
      );
      expect(screen.getByRole('button', { name: 'Manage seats' })).toBeTruthy();
    });

  it('marks a seat with a pending chat request', async () => {
    const waiting = {
      ...workSeatFixture,
      bindingRequests: [
        {
          id: 'r1',
          seat: 'work-cos',
          chatId: 'c1',
          role: 'term' as const,
          workerRole: null,
          reason: 'Daily brief',
          predecessors: [],
          requestedAt: 1,
          status: 'pending' as const,
          decidedAt: null,
          result: null,
        },
      ],
    };
    api.seats = [{ status: 200, body: { seats: [waiting] } }];
    await show();
    const card = screen.getByRole('region', { name: 'Work CoS' });
    expect(within(card).getByText('Request waiting')).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Review request' })).toBeTruthy();
  });

  it('is honestly unavailable without the seat store, while requests still load from Inbox', async () => {
    api.seats = [{ status: 404 }];
    await show();
    const card = screen.getByRole('region', { name: 'Seats' });
    expect(within(card).getByText('Unavailable')).toBeTruthy();
    expect(within(card).queryByText('Ready')).toBeNull();
    expect(within(card).getByText('This Mitzo doesn’t have the seat store yet.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^Open (seat|Mitzo)/ })).toBeNull();
    expect(within(card).getAllByRole('alert')[0].textContent).toMatch(
      /Requests below still come from your chats/,
    );
    expect(api.calls.some((call) => call.url.includes('/needs-you'))).toBe(false);
    expect(screen.getByText('Allow Bash?')).toBeTruthy();
  });

  it('reports seats that have not been set up, or have no term, without a green state', async () => {
    api.seats = [{ status: 200, body: { seats: [] } }];
    await show();
    expect(screen.getByText('No seats')).toBeTruthy();
    expect(
      screen.getByText('Add a seat to give a lasting role its own chat, ledgers and terms.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add a seat' })).toBeTruthy();
    // Archived seats stay restorable when no active seat is left.
    expect(screen.getByRole('button', { name: 'Manage seats' })).toBeTruthy();
    cleanup();
    const vacant = {
      ...seatSummaryFixture,
      seat: { ...seatSummaryFixture.seat, currentTerm: null },
    };
    api.seats = [{ status: 200, body: { seats: [vacant] } }];
    await show();
    expect(screen.getByText('No term')).toBeTruthy();
    expect(screen.queryByText('Ready')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Mitzo' })).toBeNull();
    // Counts with nothing to open are shown as counts, never as inert buttons.
    expect(screen.getByRole('img', { name: 'Merge queue: 3' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Incidents: 1' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Merge queue|Incidents/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Merge queue|Incidents/ })).toBeNull();
  });

  it.each([
    ['a network failure', 'network' as const],
    ['a transient 503', { status: 503, body: { code: 'seat_store_unavailable' } }],
  ])('keeps the last seat with a stale warning after %s on refresh', async (_name, failure) => {
    api.seats = [{ status: 200, body: { seats: [seatSummaryFixture] } }, failure];
    await show();
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getByText('Term 3 · Frank · context 38%')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Merge queue: 3' })).toBeTruthy();
    expect(screen.getByText(/Couldn’t refresh the seats. Last updated/)).toBeTruthy();
  });
});

describe('CosSeatCard Needs you', () => {
  it('shows what is asked, the chat, age and expiry with a one-tap jump', async () => {
    await show();
    const list = screen.getByRole('region', { name: 'Needs you' });
    const row = within(list).getAllByRole('listitem')[0];
    expect(within(row).getByText('Approve Bash: npm test')).toBeTruthy();
    expect(within(row).getByText('Deploy 2 worker')).toBeTruthy();
    expect(row.textContent).toContain('Approval · 4m ago');
    expect(within(row).getByText('Expires in 6m')).toBeTruthy();
    expect(
      within(row).getByRole('link', { name: 'Open chat: Deploy 2 worker' }).getAttribute('href'),
    ).toBe('/chat/s1');
  });

  it('marks requests about to expire as urgent', async () => {
    api.seatNeeds = [seatView([seatItemFixture(now, { expiresAt: Date.now() + 60_000 })])];
    await show();
    expect(screen.getAllByRole('listitem')[0].getAttribute('data-urgent')).toBe('true');
  });

  it('reviews the full request and offers only the seat view’s decisions', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: /Approve Bash: npm test/ }));
    const detail = screen.getByRole('region', { name: 'Notification details' });
    expect(within(detail).queryByRole('button', { name: 'Allow for session' })).toBeNull();
    api.seatNeeds = [seatView([])];
    await act(async () => {
      fireEvent.click(within(detail).getByRole('button', { name: 'Allow once' }));
    });
    // The same request the real route test (server notification-routes) settles.
    const call = api.calls.find((c) => c.url.endsWith('/respond'))!;
    const expected = interactiveRespondRequest('permission:p1', 's1', 'once');
    expect(call.url).toBe(expected.path);
    expect(JSON.parse(String(call.init?.body))).toEqual(expected.body);
    expect(expected.body).toEqual({ sessionId: 's1', decision: 'once' });
    expect(screen.getByRole('status').textContent).toBe(
      'Allowed once: Approve Bash: npm test (Deploy 2 worker)',
    );
    expect(await screen.findByText('Nothing is waiting for you in any chat.')).toBeTruthy();
  });

  it('dismisses without answering, then restores from the seat view’s Dismissed list', async () => {
    const item = seatItemFixture(now, { fingerprint: 'row:00ff' });
    api.seatNeeds = [seatView([item])];
    api.dismiss = [{ status: 200, body: { ok: true } }];
    await show();
    fireEvent.click(screen.getByRole('button', { name: /Approve Bash: npm test/ }));
    // The seat view now lists it as dismissed (hidden but present).
    const hidden = seatView([]);
    api.seatNeeds = [{ ...hidden, body: { ...hidden.body, dismissed: [item] } }];
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    });
    const dismiss = api.calls.find((c) => c.url === '/api/notifications/needs-you/dismiss')!;
    expect(JSON.parse(String(dismiss.init?.body))).toEqual({
      itemId: 'permission:p1',
      fingerprint: 'row:00ff',
      title: 'Approve Bash: npm test',
    });
    expect(api.calls.some((c) => c.url.endsWith('/respond'))).toBe(false);
    expect(screen.getByRole('status').textContent).toMatch(/^Dismissed: Approve Bash: npm test/);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show dismissed' }));
    });
    const list = screen.getByRole('list', { name: 'Dismissed' });
    await act(async () => {
      fireEvent.click(within(list).getByRole('button', { name: 'Restore' }));
    });
    const restore = api.calls.find((c) => c.url === '/api/notifications/needs-you/restore')!;
    expect(JSON.parse(String(restore.init?.body))).toEqual({ itemId: 'permission:p1' });
    expect(screen.getByRole('status').textContent).toBe('Restored: Approve Bash: npm test.');
    // With a seat view, the Dismissed list never needs the Inbox-only read.
    expect(api.calls.some((c) => c.url === '/api/notifications/needs-you/dismissed')).toBe(false);
  });

  it('keeps an item that changed after it was opened, and says why', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.seatNeeds = [seatView([seatItemFixture(now, { fingerprint: 'row:00ff' })])];
    api.dismiss = [{ status: 409, body: { code: 'item_changed' } }];
    await show();
    fireEvent.click(screen.getByRole('button', { name: /Approve Bash: npm test/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    });
    expect(screen.getAllByText(/changed after you opened it/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Approve Bash: npm test/ })).toBeTruthy();
  });

  it('rereads the Inbox Dismissed list after a refused restore without a seat', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.seats = [{ status: 404 }];
    api.dismiss = [{ status: 404, body: { code: 'not_dismissed' } }];
    api.dismissed = [
      {
        status: 200,
        body: { items: [{ itemId: 'permission:p9', title: 'Old', dismissedAt: now }] },
      },
    ];
    await show();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show dismissed' }));
    });
    const reads = () => api.calls.filter((c) => c.url === '/api/notifications/needs-you/dismissed');
    expect(reads()).toHaveLength(1);
    const list = screen.getByRole('list', { name: 'Dismissed' });
    await act(async () => {
      fireEvent.click(within(list).getByRole('button', { name: 'Restore' }));
    });
    expect(reads()).toHaveLength(2);
    expect(within(list).getByRole('alert').textContent).toMatch(/changed or is gone/);
  });

  it('keeps a refused decision visible with a reason and a diagnostic', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.respond = [{ status: 409, body: { ok: false, code: 'approval_not_pending' } }];
    await show();
    fireEvent.click(screen.getByRole('button', { name: /Approve Bash/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    });
    expect(screen.getByRole('alert').textContent).toMatch(/no longer waiting/);
    expect(warn).toHaveBeenCalledWith(
      'Needs you decision failed',
      expect.objectContaining({
        stage: 'today_needs_you_respond',
        code: 'approval_not_pending',
        notificationId: 'permission:p1',
        sessionId: 's1',
      }),
    );
  });

  it('reports an unconfirmed answer without claiming an outcome and allows a plain repeat', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.respond = ['network', { status: 200, body: { ok: true } }];
    await show();
    fireEvent.click(screen.getByRole('button', { name: /Approve Bash/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    });
    expect(screen.getByRole('alert').textContent).toMatch(/couldn’t confirm/);
    expect(warn).toHaveBeenCalledWith(
      'Needs you decision failed',
      expect.objectContaining({ code: 'no_response', notificationId: 'permission:p1' }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    });
    // The route refuses an already-settled request, so repeating the same body is safe.
    const bodies = api.calls
      .filter((c) => c.url.endsWith('/respond'))
      .map((c) => JSON.parse(String(c.init?.body)));
    expect(bodies).toEqual([
      { sessionId: 's1', decision: 'once' },
      { sessionId: 's1', decision: 'once' },
    ]);
    expect(screen.getByRole('status').textContent).toMatch(/^Allowed once/);
  });

  it('resumes exactly the blocked timers in one tap and reports the outcome', async () => {
    const resumeItem = seatItemFixture(now, {
      id: 'session-timers:resume-blocked',
      kind: 'resume',
      title: 'Resume 1 timer in 1 chat',
      detail: 'Deploy 2 worker.',
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      resume: {
        method: 'POST',
        path: '/api/session-timers/resume-blocked',
        timers: [{ id: 't1', expectedRevision: 5, sessionId: 's1' }],
      },
    });
    api.seatNeeds = [seatView([resumeItem]), seatView([])];
    api.resume = [{ status: 200, body: { results: [{ id: 't1', outcome: 'resumed' }] } }];
    await show();
    const row = screen.getAllByRole('listitem')[0];
    expect(row.textContent).toContain('Timers ·');
    await act(async () => {
      fireEvent.click(
        within(row).getByRole('button', { name: 'Resume: Resume 1 timer in 1 chat' }),
      );
    });
    const call = api.calls.find((c) => c.url === '/api/session-timers/resume-blocked')!;
    const body = JSON.parse(String(call.init?.body));
    expect(body.timers).toEqual([{ id: 't1', expectedRevision: 5 }]);
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByRole('status').textContent).toBe('Resumed 1 of 1 timers.');
  });

  it('rotates a worker due under a manual policy in one tap, and shows a refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dueItem = seatItemFixture(now, {
      id: 'worker-rotation-due:mitzo:s1',
      kind: 'worker_rotation_due',
      title: 'Worker due to rotate',
      detail: 'context 68% (rule: 65%).',
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      rotate: { method: 'POST', path: '/api/seats/mitzo/workers/s1/rotate' },
    });
    api.seatNeeds = [seatView([dueItem])];
    api.rotate = [
      {
        status: 409,
        body: {
          status: 'refused',
          code: 'worker_rotation_conflict',
          message: 'No current operator login for this seat.',
        },
      },
      { status: 202, body: { id: 'r1', state: 'flushing' } },
    ];
    await show();
    const row = screen.getAllByRole('listitem')[0];
    expect(row.textContent).toContain('Workers ·');
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Rotate now: Deploy 2 worker' }));
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'Not started: No current operator login for this seat.',
    );
    expect(warn).toHaveBeenCalledWith(
      'Needs you worker rotation failed',
      // The server's stable code, not just the HTTP status.
      expect.objectContaining({
        stage: 'today_needs_you_rotate',
        code: 'worker_rotation_conflict',
        status: 409,
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Rotate now: Deploy 2 worker' }));
    });
    expect(screen.getByRole('status').textContent).toMatch(/^Rotation started for Deploy 2 worker/);
  });

  it('keeps an unconfirmed timer resume visible with a diagnostic', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.seatNeeds = [
      seatView([
        seatItemFixture(now, {
          id: 'session-timers:resume-blocked',
          kind: 'resume',
          title: 'Resume 1 timer in 1 chat',
          respond: null,
          resume: {
            method: 'POST',
            path: '/api/session-timers/resume-blocked',
            timers: [{ id: 't1', expectedRevision: 5, sessionId: 's1' }],
          },
        }),
      ]),
    ];
    api.resume = [
      'network',
      { status: 200, body: { results: [{ id: 't1', outcome: 'resumed' }] } },
    ];
    await show();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Resume: / }));
    });
    expect(screen.getByRole('alert').textContent).toMatch(/couldn’t confirm the timers resumed/);
    expect(warn).toHaveBeenCalledWith(
      'Needs you timer resume failed',
      expect.objectContaining({ stage: 'today_needs_you_resume', code: 'no_response' }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Resume: / }));
    });
    // The repeat carries the same request ID, so the server treats it idempotently.
    const ids = api.calls
      .filter((c) => c.url === '/api/session-timers/resume-blocked')
      .map((c) => JSON.parse(String(c.init?.body)).requestId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(screen.getByRole('status').textContent).toBe('Resumed 1 of 1 timers.');
  });

  it('sends requests without in-place authority to their chat', async () => {
    api.seatNeeds = [seatView([seatItemFixture(now, { kind: 'question', respond: null })])];
    await show();
    fireEvent.click(screen.getByRole('button', { name: /Approve Bash/ }));
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.getByText('This request is answered in its own chat.')).toBeTruthy();
  });

  it('distinguishes empty, failed and partial request lists', async () => {
    api.seatNeeds = [seatView([])];
    await show();
    expect(screen.getByText('Nothing is waiting for you in any chat.')).toBeTruthy();
    cleanup();
    api.seats = [{ status: 503, body: { code: 'seat_store_unavailable' } }];
    api.inbox = ['network'];
    await show();
    expect(screen.getByText(/couldn’t load requests from your chats/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Seats' })).toBeTruthy();
    cleanup();
    api.seats = [{ status: 200, body: { seats: [seatSummaryFixture] } }];
    const many = Array.from({ length: 7 }, (_, n) =>
      seatItemFixture(now, {
        id: `permission:p${n}`,
        expiresAt: Date.now() + (n + 1) * 120_000,
      }),
    );
    api.seatNeeds = [seatView(many, 130)];
    await show();
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(7);
    expect(screen.getByText(/Showing 7 of 130/)).toBeTruthy();
  });
});

describe('CosSeatCard Needs you: not enough disk', () => {
  const diskTitle = 'Not enough disk: 19.1 GB free, need 20 GB';

  it('leads with the seat view’s disk item and links to what can be reclaimed', async () => {
    const disk: NeedsYouItem = {
      id: 'disk:below-floor',
      kind: 'disk',
      title: diskTitle,
      detail: 'Mitzo refuses new chats, workspaces and sub-agents until free space is back.',
      relation: 'unlinked',
      chat: null,
      createdAt: Date.now(),
      ageMs: 0,
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      inboxHref: null,
      disk: { freeBytes: diskBelow.freeBytes, floorBytes: diskBelow.floorBytes, href: '/disk' },
    };
    api.seatNeeds = [seatView([seatItemFixture(Date.now()), disk])];
    // The live reading also says below: still one row, from the seat view.
    api.disk = [{ status: 200, body: { floor: diskBelow } }];
    await show();
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]!.textContent).toContain(diskTitle);
    expect(screen.getAllByText(diskTitle)).toHaveLength(1);
    expect(
      within(rows[0]!).getByRole('link', { name: 'See what can be reclaimed: Mitzo' }),
    ).toHaveProperty('pathname', '/disk');
  });

  it('adds the disk row from the live reading when Needs you falls back to Inbox', async () => {
    api.seats = [{ status: 404 }];
    api.disk = [{ status: 200, body: { floor: diskBelow } }];
    await show();
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain(diskTitle);
    expect(rows[1]!.textContent).toContain('Allow Bash?');
    expect(api.calls.some((call) => call.url === '/api/disk/floor')).toBe(true);
  });

  it('says new work is refused only below the floor, not in the low-space warning', async () => {
    api.seats = [{ status: 404 }];
    const low = { ...diskBelow, freeBytes: 31 * GiB, belowFloor: false, warnBytes: 40 * GiB };
    const expand = async (floor: object, title: string) => {
      api.disk = [{ status: 200, body: { floor } }];
      await show();
      const row = screen.getAllByRole('listitem')[0]!;
      expect(row.textContent).toContain(title);
      fireEvent.click(within(row).getAllByRole('button')[0]!);
      const text = row.querySelector('.needs-you-elsewhere')!.textContent;
      cleanup();
      return text;
    };
    const warning = await expand(low, 'Disk space is low: 31 GB free');
    expect(warning).toContain('still start');
    expect(warning).not.toMatch(/refuse|below the floor/);
    expect(await expand(diskBelow, diskTitle)).toContain('Mitzo refuses new chats');
  });

  it('shows no disk row above the floor or when the reading fails', async () => {
    api.seats = [{ status: 404 }];
    for (const reply of [
      { status: 200, body: { floor: { ...diskBelow, belowFloor: false } } },
      { status: 503, body: { error: 'unavailable' } },
    ] as Reply[]) {
      api.disk = [reply];
      await show();
      expect(screen.queryByText(diskTitle)).toBeNull();
      const rows = screen.getAllByRole('listitem');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.textContent).toContain('Allow Bash?');
      cleanup();
    }
  });
});
