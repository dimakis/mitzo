// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SeatDetail } from '@mitzo/protocol';
import { SeatLedgers } from '../SeatLedgers';
import { SeatChatRow } from '../SeatChatRow';
import { SeatBindDialog, SeatDialogHost, SeatInfoDialog } from '../SeatDialogs';
import { closeSeatDialog } from '../../lib/seat-dialogs';
import {
  personalSeatFixture,
  seatSummaryFixture,
  workSeatFixture,
} from '../../test-utils/cos-seat-fixtures';
import type { Session } from '../../types/chat';
import { prProjectionFixture } from '../../test-utils/pr-watch-fixture';
import { resetPrWatchStore } from '../../lib/pr-watch-store';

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
const sessions = [
  {
    id: 'chat/16a7bade',
    summary: 'Frank',
    lastModified: 3,
    contextUsage: {
      used: 70_000,
      limits: { contextWindow: 100_000, source: 'provider', stale: false },
    },
  },
  { id: 'w1', summary: 'Symposium PRs', lastModified: 2 },
  { id: 'next', summary: 'Next orchestrator', lastModified: 1 },
] as Session[];
vi.mock('../../hooks/useSessionList', () => ({ useSessionList: () => ({ sessions }) }));
vi.mock('../../lib/browser-crypto', () => ({ createBrowserId: () => 'req-1' }));

const at = Date.parse('2026-12-02T14:52:00Z');
const seats = { seats: [seatSummaryFixture, workSeatFixture, personalSeatFixture] };
const mergeQueue = {
  ledger: 'merge_queue',
  seat: 'mitzo',
  revision: 41,
  updatedBy: 'chat/16a7bade',
  updatedAt: at,
  entries: [
    {
      key: 'dimakis/mitzo#1442',
      revision: 41,
      updatedBy: 'chat/16a7bade',
      updatedAt: at,
      source: 'PR Watch',
      label: 'work',
      data: {
        pr: { repo: 'dimakis/mitzo', number: 1442 },
        title: 'Symposium transcript origin',
        order: 1,
        head: '891dcd1fabc',
        ci: 'green',
        centaurOnHead: 'pending',
        gate: 'waiting',
      },
    },
  ],
};
const workers = {
  ledger: 'workers',
  seat: 'mitzo',
  revision: 7,
  updatedBy: 'operator',
  updatedAt: at,
  entries: [
    {
      key: 'w1',
      revision: 7,
      updatedBy: 'operator',
      updatedAt: at,
      source: 'Registered by the operator in Mitzo',
      label: 'work',
      data: { chatId: 'w1', role: 'PR worker', owns: ['#1442'], state: 'busy' },
    },
  ],
};
const needsYou = {
  ledger: 'needs_you',
  seat: 'mitzo',
  scope: 'all',
  generatedAt: at,
  count: 1,
  items: [
    {
      id: 'permission:p1',
      kind: 'approval',
      title: 'Approve Bash: npm test',
      detail: 'npm test',
      relation: 'worker',
      chat: { id: 'w1', title: 'Symposium PRs', href: '/chat/w1' },
      createdAt: at - 60_000,
      ageMs: 60_000,
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      inboxHref: null,
    },
  ],
};
const detail: SeatDetail = {
  ...seatSummaryFixture,
  terms: [
    {
      term: 2,
      chatId: 'old-term',
      startedAt: at - 86_400_000,
      endedAt: at - 3_600_000,
      reason: 'Bound by the operator in Mitzo',
      ledgerRevisions: { merge_queue: 40, workers: 7, decisions: 1, incidents: 2 },
      snapshot: {
        artifactId: 'abcdef0123456789abcdef0123456789',
        revision: 2,
        sha256: 'f'.repeat(64),
        itemId: '9023449ff7a06d01',
        savedAt: at - 3_600_000,
      },
    },
    { ...seatSummaryFixture.seat.currentTerm!, term: 3, startedAt: at - 3_600_000 },
  ],
  predecessors: [
    { chatId: '380edb39', name: 'Marge', note: 'Manual pre-seat term · no receipt', recordedAt: 1 },
    { chatId: '4db5a298', name: 'Ronald', note: 'Lost to a stuck turn', recordedAt: 2 },
  ],
  readableLabels: ['work', 'personal'],
};

function route(method: string, url: string, body: unknown, status = 200) {
  api.routes[`${method} ${url}`] = { status, body };
}
async function settle() {
  await act(async () => {});
  await act(async () => {});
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
  resetPrWatchStore();
  route('GET', '/api/pr-monitor', { observedAt: at, truncated: false, items: [] });
  route('GET', '/api/seats', seats);
  route('GET', '/api/seats/mitzo', detail);
  route('GET', '/api/seats/mitzo/ledgers/merge_queue', mergeQueue);
  route('GET', '/api/seats/mitzo/ledgers/workers', workers);
  route('GET', '/api/seats/mitzo/ledgers/needs_you', needsYou);
  route('GET', '/api/session-timers', [
    {
      id: 't1',
      sessionId: 'chat/16a7bade',
      prompt: 'Check in',
      intervalMinutes: 30,
      maxRuns: null,
      revision: 1,
      status: 'active',
      createdBy: 'user',
      sourceSessionId: null,
      createdAt: 1,
      updatedAt: 1,
      nextRunAt: at + 30 * 60_000,
      lastRunAt: null,
      runCount: 0,
      lastError: null,
    },
  ]);
});
afterEach(cleanup);

describe('SeatLedgers', () => {
  function Harness() {
    const [ledger, setLedger] = useStateLedger();
    return (
      <SeatLedgers
        summary={seatSummaryFixture}
        ledger={ledger.ledger}
        mode={ledger.mode}
        onLedger={(value) => setLedger({ ...ledger, ledger: value })}
        onMode={(value) => setLedger({ ...ledger, mode: value })}
      />
    );
  }
  it('switches ledgers and views, with provenance and the agents’ structured record', async () => {
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );
    await settle();
    const ledgers = screen.getByRole('group', { name: 'Ledgers' });
    expect(
      within(ledgers)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Needs you, 1', 'Merge queue, 3', 'Workers, 5', 'Decisions', 'Incidents, 1']);
    expect(
      screen.getByRole('button', { name: 'Merge queue, 3' }).getAttribute('aria-pressed'),
    ).toBe('true');
    expect(screen.getByText('1. #1442 Symposium transcript origin')).toBeTruthy();
    expect(screen.getByText('waiting')).toBeTruthy();
    expect(
      screen.getByText(/Revision 41 · last written by Frank · .* · every write is kept/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Workers, 5' }));
    await settle();
    expect(screen.getByRole('link', { name: /Symposium PRs/ }).getAttribute('href')).toBe(
      '/chat/w1',
    );
    expect(screen.getByText(/last written by you \(Mitzo\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Agents' }));
    const record = JSON.parse(screen.getByLabelText('Structured ledger record').textContent!);
    expect(record).toMatchObject({ ledger: 'workers', seat: 'mitzo', term: 3, revision: 7 });
    expect(record.entries[0].data.chatId).toBe('w1');

    fireEvent.click(screen.getByRole('button', { name: 'You' }));
    fireEvent.click(screen.getByRole('button', { name: 'Needs you, 1' }));
    await settle();
    expect(screen.getByText('Approve Bash: npm test')).toBeTruthy();
    expect(screen.getByText(/View of Inbox across every chat · live/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Inbox/ }).getAttribute('href')).toBe('/inbox');
  });

  it('shows live PR Watch status beside the matching merge-queue row', async () => {
    const projection = prProjectionFixture({ pr: 1442, ci: 'passed', conversationId: 'w1' });
    projection.snapshot = { ...projection.snapshot!, verdict: 'merge', mergeable: true };
    // A stopped duplicate Watch of the same PR in another chat never wins.
    const stopped = prProjectionFixture({
      pr: 1442,
      ci: 'failed',
      conversationId: 'next',
      id: '6c1e8d2f-3a4b-4c5d-9e0f-1a2b3c4d5e6f',
      watch: 'revoked',
    });
    route('GET', '/api/pr-monitor', {
      observedAt: Date.now(),
      truncated: false,
      items: [
        { conversationId: 'next', conversationTitle: 'Next orchestrator', projection: stopped },
        { conversationId: 'w1', conversationTitle: 'Symposium PRs', projection },
      ],
    });
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );
    await settle();
    await settle();
    const row = screen.getByRole('link', { name: /#1442 Symposium transcript origin/ });
    expect(row.textContent).toContain('PR Watch');
    expect(row.textContent).toContain('All checks passed');
    expect(row.textContent).toContain('Centaur: merge');
    expect(row.getAttribute('href')).toBe(
      `/pull-requests/w1/${encodeURIComponent(projection.subscription.id)}`,
    );
  });

  it('shows PR Watch-fed rows with gate facts, gate-ready, owner chat and age, and live worker state', async () => {
    const fedRow = (number: number, data: Record<string, unknown>) => ({
      key: `dimakis/mitzo#${number}`,
      revision: 3,
      updatedBy: 'pr-watch',
      updatedAt: at,
      source: 'PR Watch: ready',
      label: 'work',
      data: {
        pr: { repo: 'dimakis/mitzo', number },
        head: 'f2f694241e27d6fff3b0a5540efcbefc6a431ca7',
        ownerChatId: 'w1',
        openedAt: at - 2 * 3_600_000,
        ...data,
      },
    });
    route('GET', '/api/seats/mitzo/ledgers/merge_queue', {
      ...mergeQueue,
      revision: 3,
      updatedBy: 'pr-watch',
      entries: [
        fedRow(1531, {
          title: 'Seat feeds',
          ci: 'pending',
          centaurOnHead: 'none',
          gate: 'waiting',
          threads: 0,
          mergeable: 'unknown',
          gateReady: false,
        }),
        fedRow(1528, {
          title: 'Rotation',
          ci: 'green',
          centaurOnHead: 'merge',
          gate: 'ready',
          threads: 0,
          mergeable: 'yes',
          gateReady: true,
        }),
      ],
    });
    route('GET', '/api/seats/mitzo/ledgers/workers', {
      ...workers,
      entries: [
        {
          ...workers.entries[0],
          data: { ...workers.entries[0].data, task: 'Seat feeds', telosItemId: '5d4d4bbe2be9e585' },
        },
      ],
      runtime: {
        w1: {
          chatId: 'w1',
          title: 'Symposium PRs',
          state: 'idle',
          lastActivityAt: at,
          context: null,
          telosItemId: '5d4d4bbe2be9e585',
          prs: ['dimakis/mitzo#1528', 'dimakis/mitzo#1531'],
        },
      },
    });
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );
    await settle();
    const rows = screen.getAllByRole('listitem');
    // Gate-ready first, then the rest.
    expect(
      rows.map((row) => row.querySelector('.seat-ledger-row-text > span')?.textContent),
    ).toEqual(['#1528 Rotation', '#1531 Seat feeds']);
    expect(rows[0]!.textContent).toContain(
      'f2f69424 CI green · Centaur merge · 0 threads on head · mergeable · opened',
    );
    expect(within(rows[0]!).getByText('gate ready')).toBeTruthy();
    expect(within(rows[1]!).getByText('waiting')).toBeTruthy();
    expect(rows[1]!.textContent).toContain('CI running · no Centaur verdict');
    const owner = within(rows[0]!).getByRole('link', { name: 'Open owner chat: Symposium PRs' });
    expect(owner.getAttribute('href')).toBe('/chat/w1');
    expect(
      within(rows[0]!)
        .getByRole('link', { name: /#1528 Rotation/ })
        .getAttribute('href'),
    ).toBe('https://github.com/dimakis/mitzo/pull/1528');
    expect(screen.getByText(/last written by PR Watch/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Workers, 5' }));
    await settle();
    const worker = screen.getByRole('link', { name: /Symposium PRs/ });
    expect(worker.textContent).toContain(
      'Seat feeds · Telos 5d4d4bbe2be9e585 · #1528, #1531 · active',
    );
    expect(within(worker).getByText('idle')).toBeTruthy();
  });

  it('reports an unreadable ledger instead of an empty one', async () => {
    route('GET', '/api/seats/mitzo/ledgers/merge_queue', { error: 'boom' }, 503);
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );
    await settle();
    expect(screen.getByRole('alert').textContent).toMatch(/Merge queue couldn’t be read/);
    expect(screen.queryByText('Nothing in Merge queue yet.')).toBeNull();
  });
});

describe('SeatChatRow', () => {
  it('shows Ledgers, Term N with the 75% meter and the next check-in for the term chat', async () => {
    const onOpenLedgers = vi.fn();
    render(
      <SeatChatRow chatId="chat/16a7bade" summaries={seats.seats} onOpenLedgers={onOpenLedgers} />,
    );
    await settle();
    const row = screen.getByRole('group', { name: 'Mitzo seat' });
    fireEvent.click(within(row).getByRole('button', { name: /Ledgers/ }));
    expect(onOpenLedgers).toHaveBeenCalled();
    expect(within(row).getByText('1 needs you')).toBeTruthy();
    const term = within(row).getByRole('button', {
      name: 'Mitzo seat info: term 3, 70% context, new term at 75%',
    });
    expect(term.hasAttribute('data-warn')).toBe(true);
    const tick = term.querySelector('.seat-meter b') as HTMLElement;
    expect(tick.style.getPropertyValue('--seat-meter-tick')).toBe('75%');
    expect(within(row).getByRole('button', { name: /next check-in/ }).textContent).toMatch(
      /^Check-in /,
    );
  });

  it('keeps the phone strip to one Seat info chip and Ledgers with the needs-you count', async () => {
    const onOpenLedgers = vi.fn();
    render(
      <SeatChatRow
        chatId="chat/16a7bade"
        summaries={seats.seats}
        onOpenLedgers={onOpenLedgers}
        compact
      />,
    );
    await settle();
    const row = screen.getByRole('group', { name: 'Mitzo seat' });
    expect(row.hasAttribute('data-compact')).toBe(true);
    const buttons = within(row).getAllByRole('button');
    expect(buttons).toHaveLength(2);
    const info = within(row).getByRole('button', {
      name: /^Mitzo seat info: term 3, 70% context, new term at 75%, next check-in /,
    });
    expect(info.textContent).toMatch(/^Term 3.*70%/);
    expect(info.hasAttribute('data-warn')).toBe(true);
    const ledgers = within(row).getByRole('button', { name: 'Ledgers, 1 needs you' });
    // The count is a small badge, not a wrapping "1 needs you" pill.
    expect(ledgers.textContent).toBe('Ledgers1');
    fireEvent.click(ledgers);
    expect(onOpenLedgers).toHaveBeenCalled();
  });

  it('hides the phone strip while the keyboard is open but keeps a rotation banner', async () => {
    const stuck = {
      ...seatSummaryFixture,
      rotation: {
        seat: 'mitzo',
        term: 3,
        termChatId: 'chat/16a7bade',
        context: 0.7,
        stuckSince: at - 60_000,
        rotatesAt: at + 4 * 60_000,
        waiting: null,
        rotation: null,
        settleAvailable: false as const,
      },
    };
    const view = render(
      <SeatChatRow
        chatId="chat/16a7bade"
        summaries={[stuck]}
        onOpenLedgers={() => {}}
        compact
        keyboardOpen
      />,
    );
    await settle();
    expect(screen.queryByRole('group', { name: 'Mitzo seat' })).toBeNull();
    expect(view.container.querySelector('.seat-banner')).not.toBeNull();
    view.rerender(
      <SeatChatRow
        chatId="chat/16a7bade"
        summaries={[stuck]}
        onOpenLedgers={() => {}}
        compact
        keyboardOpen={false}
      />,
    );
    expect(screen.getByRole('group', { name: 'Mitzo seat' })).toBeTruthy();
  });

  it('shows a blocked check-in instead of "No check-in" (phone and desktop)', async () => {
    route('GET', '/api/session-timers', [
      {
        id: '75a151d9',
        sessionId: 'chat/16a7bade',
        prompt: 'PR-train check-in',
        intervalMinutes: 30,
        maxRuns: null,
        revision: 55,
        status: 'blocked',
        createdBy: 'agent',
        sourceSessionId: 'chat/16a7bade',
        createdAt: 1,
        updatedAt: 2,
        nextRunAt: null,
        lastRunAt: at - 60 * 60_000,
        runCount: 53,
        lastError: 'Timer authorization expired or was revoked. Sign in and resume the timer.',
      },
    ]);
    const view = render(
      <SeatChatRow chatId="chat/16a7bade" summaries={seats.seats} onOpenLedgers={() => {}} />,
    );
    await settle();
    const chip = screen.getByRole('button', { name: 'Mitzo seat info: check-in blocked' });
    expect(chip.textContent).toBe('Check-in blocked');
    expect(chip.hasAttribute('data-warn')).toBe(true);
    view.unmount();
    render(
      <SeatChatRow
        chatId="chat/16a7bade"
        summaries={seats.seats}
        onOpenLedgers={() => {}}
        compact
      />,
    );
    await settle();
    const info = screen.getByRole('button', { name: /check-in blocked$/ });
    expect(info.textContent).toMatch(/blocked$/);
  });

  it('renders nothing for an ordinary chat and makes no request for it', async () => {
    const view = render(
      <SeatChatRow chatId="plain" summaries={seats.seats} onOpenLedgers={() => {}} />,
    );
    await settle();
    expect(view.container.textContent).toBe('');
    expect(api.calls).toEqual([]);
  });

  it('shows former-term and worker chips from the seat list', async () => {
    const withMembers = {
      ...seatSummaryFixture,
      workerChatIds: ['w1'],
      formerTerms: [{ chatId: 'old-term', term: 2 }],
    };
    render(
      <MemoryRouter>
        <SeatChatRow chatId="old-term" summaries={[withMembers]} onOpenLedgers={() => {}} />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole('button', { name: /Mitzo · Term 2 ended · read-only history/ }),
    ).toBeTruthy();
    // A former term links the chat that holds the seat now.
    expect(screen.getByRole('link', { name: 'Open Term 3' }).getAttribute('href')).toBe(
      '/chat/chat%2F16a7bade',
    );
    cleanup();
    render(<SeatChatRow chatId="w1" summaries={[withMembers]} onOpenLedgers={() => {}} />);
    expect(screen.getByRole('button', { name: /Mitzo worker/ })).toBeTruthy();
    cleanup();
    // An ended term re-registered as a worker can write ledgers: show worker, as the server does.
    const both = { ...withMembers, workerChatIds: ['old-term'] };
    render(<SeatChatRow chatId="old-term" summaries={[both]} onOpenLedgers={() => {}} />);
    expect(screen.getByRole('button', { name: /Mitzo worker/ })).toBeTruthy();
    expect(screen.queryByText(/read-only history/)).toBeNull();
  });

  it('shows a stuck seat turn with its rotation time, Start it now and a disabled Settle', async () => {
    const stuckSince = Date.now() - 2 * 60_000;
    const stuck = {
      ...seatSummaryFixture,
      rotation: {
        seat: 'mitzo',
        term: 3,
        termChatId: 'chat/16a7bade',
        context: 0.7,
        stuckSince,
        rotatesAt: stuckSince + 5 * 60_000,
        waiting: null,
        rotation: null,
        settleAvailable: false as const,
      },
    };
    route('POST', '/api/seats/mitzo/rotate', { id: 'r1' }, 202);
    render(<SeatChatRow chatId="chat/16a7bade" summaries={[stuck]} onOpenLedgers={() => {}} />);
    await settle();
    const banner = screen.getByRole('alert', { name: 'Mitzo term rotation' });
    expect(banner.textContent).toMatch(/This seat turn is stuck/);
    expect(banner.textContent).toMatch(/Term 4 starts automatically at .* \(in 3 min\)/);
    const settleButton = within(banner).getByRole('button', { name: 'Settle and continue' });
    expect((settleButton as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(within(banner).getByRole('button', { name: 'Start it now' }));
    });
    expect(api.calls.at(-1)).toMatchObject({ method: 'POST', url: '/api/seats/mitzo/rotate' });
  });

  it('asks the operator about a pending binding request', async () => {
    const requesting = {
      ...seatSummaryFixture,
      bindingRequests: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          seat: 'mitzo',
          chatId: 'fcc83bb0',
          role: 'term' as const,
          workerRole: null,
          reason: 'PR-train orchestrator',
          predecessors: [{ chatId: '380edb39', name: 'Marge' }],
          requestedAt: 1,
          status: 'pending' as const,
          decidedAt: null,
          result: null,
        },
      ],
    };
    route('POST', '/api/seats/bindings/11111111-1111-4111-8111-111111111111/decision', {}, 409);
    api.routes['POST /api/seats/bindings/11111111-1111-4111-8111-111111111111/decision'].body = {
      code: 'seat_term_conflict',
    };
    render(<SeatChatRow chatId="fcc83bb0" summaries={[requesting]} onOpenLedgers={() => {}} />);
    await settle();
    const banner = screen.getByRole('region', { name: 'Mitzo seat request' });
    expect(banner.textContent).toMatch(/This chat asks to become the Mitzo term/);
    expect(banner.textContent).toMatch(/Term 4 starts here/);
    expect(banner.textContent).toMatch(/Records Marge as manual pre-seat terms/);
    await act(async () => {
      fireEvent.click(
        within(banner).getByRole('button', { name: 'Make this chat the Mitzo term' }),
      );
    });
    expect(api.calls.at(-1)).toMatchObject({ method: 'POST', body: { decision: 'approve' } });
    expect(within(banner).getByRole('alert').textContent).toMatch(
      /The seat changed while you were deciding/,
    );
  });
});

describe('Seat info', () => {
  it('names the requesting chat when a binding request is reviewed from Seat info', async () => {
    route('GET', '/api/seats/mitzo', {
      ...detail,
      bindingRequests: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          seat: 'mitzo',
          chatId: 'next',
          role: 'term',
          workerRole: null,
          reason: 'PR-train orchestrator',
          predecessors: [],
          requestedAt: 1,
          status: 'pending',
          decidedAt: null,
          result: null,
        },
      ],
    });
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const banner = screen.getByRole('region', {
      name: 'Mitzo seat request from Next orchestrator',
    });
    expect(banner.textContent).toMatch(/^Next orchestrator \(next\) asks to become the Mitzo term/);
    expect(banner.textContent).not.toMatch(/This chat/);
    expect(
      within(banner).getByRole('link', { name: 'Open Next orchestrator' }).getAttribute('href'),
    ).toBe('/chat/next');
    expect(
      within(banner).getByRole('button', { name: 'Make Next orchestrator the Mitzo term' }),
    ).toBeTruthy();
  });

  it('shows where each charter comes from and opens the charter editor', async () => {
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
        <SeatDialogHost />
      </MemoryRouter>,
    );
    await settle();
    // No repositories recorded on this fixture: Seat info says where to add them.
    expect(
      screen.getByText(/None recorded\. Edit seat to add the repositories it owns\./),
    ).toBeTruthy();
    const section = screen.getByRole('region', { name: 'Charter' });
    expect(within(section).getByText('Built-in default for this seat')).toBeTruthy();
    expect(within(section).getByText('Default')).toBeTruthy();
    expect(section.textContent).toContain('You are the Mitzo seat');
    fireEvent.click(within(section).getByRole('button', { name: 'Edit charter' }));
    await settle();
    expect(screen.getByRole('heading', { name: 'Mitzo charter' })).toBeTruthy();
    closeSeatDialog();
  });

  it('reports the reviewer auto-start state and flags an unqualified provider', async () => {
    // Off by default: every reviewer proposal is an approval card.
    const { unmount } = render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    expect(screen.getByText(/^Off\. Every reviewer proposal is an approval card\./)).toBeTruthy();
    unmount();

    // A stored policy names its own provider; a non-Codex one is called out
    // as unqualified instead of being described as Local Mac Codex.
    route('GET', '/api/seats/mitzo', {
      ...detail,
      seat: {
        ...detail.seat,
        reviewerAutoStart: {
          account: {
            accountId: 'claude-main',
            provider: 'anthropic-claude',
            profileRevision: 'routing-r9',
            model: 'sonnet-x',
          },
          maxConcurrent: 2,
          idleMinutes: 20,
          cardLapseMinutes: 45,
        },
      },
    });
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const row = screen.getByText(/^On: claude-main · sonnet-x/);
    expect(row.textContent).toContain('(anthropic-claude)');
    expect(row.textContent).toContain(
      'This provider is not qualified (Local Mac Codex only), so nothing starts until it is changed in Edit seat.',
    );
  });

  it('shows term history with receipts, predecessors, workers, check-ins and guardrails', async () => {
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    expect(within(dialog).getByText(/70% · new term at 75%/)).toBeTruthy();
    expect(within(dialog).getByText(/every 30 min \(term chat timer\)/)).toBeTruthy();
    expect(within(dialog).getByText('Merges only through the exact-head gate')).toBeTruthy();
    const terms = within(dialog).getByRole('list', { name: 'Terms' });
    const items = within(terms).getAllByRole('listitem');
    expect(items.map((item) => item.textContent?.split(' · ')[0])).toEqual([
      'Term 3',
      'Term 2',
      'Before the seat',
      'Before the seat',
    ]);
    expect(items[1].textContent).toMatch(/receipt: snapshot abcdef01 r2/);
    expect(items[2].textContent).toMatch(/Marge.*380edb39.*no receipt/);
    expect(
      within(dialog).getByRole('button', { name: 'Remove worker Symposium PRs' }),
    ).toBeTruthy();
  });

  it('shows each worker’s meter, compactions and lineage, and rotates it on request', async () => {
    route('GET', '/api/seats/mitzo/ledgers/workers', {
      ...workers,
      runtime: {
        w1: {
          chatId: 'w1',
          title: 'Symposium PRs',
          state: 'busy',
          lastActivityAt: at,
          context: {
            percent: 58,
            fraction: 0.58,
            compactions: 4,
            compactionsTruncated: false,
            lastCompactedAt: at,
            observedAt: at,
          },
          telosItemId: null,
          prs: [],
          predecessors: ['w0', 'w-1'],
        },
      },
    });
    route('GET', '/api/seats/mitzo/rotation', {
      status: null,
      available: true,
      workers: [
        {
          chatId: 'w1',
          context: 0.58,
          compactions: 0,
          compactionLimit: 1,
          trigger: null,
          reason: null,
          waiting: null,
          rotation: null,
        },
      ],
    });
    route('POST', '/api/seats/mitzo/workers/w1/rotate', { id: 'r1', state: 'flushing' }, 202);
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    expect(
      within(dialog).getByText(
        /Automatic at 65% context, or after 1 compaction on Claude and 10 on other models/,
      ),
    ).toBeTruthy();
    // The rule's own count and this Claude worker's limit, not the chat's 4 of the seat's 10.
    expect(within(dialog).getByText('58% context · 0 of 1 compaction')).toBeTruthy();
    expect(within(dialog).getByText(/and 1 earlier/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rotate worker Symposium PRs' }));
    await settle();
    expect(
      api.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/w1/rotate')),
    ).toHaveLength(1);
    expect(within(dialog).getByText(/Rotation started/)).toBeTruthy();
  });

  it('renders Seat info from an older server: no worker policy, no lineage, no context', async () => {
    route('GET', '/api/seats/mitzo/ledgers/workers', {
      ...workers,
      runtime: {
        w1: {
          chatId: 'w1',
          title: 'Symposium PRs',
          state: 'busy',
          lastActivityAt: at,
          telosItemId: null,
          prs: [],
        },
      },
    });
    const seat: Record<string, unknown> = { ...detail.seat };
    delete seat.workerRotation;
    route('GET', '/api/seats/mitzo', { ...detail, seat });
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    expect(
      within(dialog).getByText(
        /Automatic at 65% context, or after 1 compaction on Claude and 10 on other models/,
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText('Context unknown')).toBeTruthy();
    // No rotation read either: said once, never shown as a guessed limit.
    expect(within(dialog).getByText(/Rotation limits couldn’t be read/)).toBeTruthy();
    expect(within(dialog).queryByText(/^Continues/)).toBeNull();
    expect(within(dialog).getByRole('region', { name: 'Charter' })).toBeTruthy();
  });

  it('binds a chosen chat as the next term only after confirmation, with a stable request id', async () => {
    route('POST', '/api/seats/mitzo/terms', { term: { term: 4 } }, 201);
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    const select = within(dialog).getByLabelText('Chat');
    // The current holder is not offered.
    expect(within(select).queryByText(/Frank/)).toBeNull();
    fireEvent.change(select, { target: { value: 'next' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
    const confirm = within(dialog).getByRole('group', { name: 'Confirm term change' });
    expect(confirm.textContent).toMatch(/Next orchestrator becomes Term 4/);
    await act(async () => {
      fireEvent.click(within(confirm).getByRole('button', { name: 'Make it the Mitzo term' }));
    });
    expect(api.calls.at(-1)).toEqual({
      url: '/api/seats/mitzo/terms',
      method: 'POST',
      body: {
        chatId: 'next',
        reason: 'Bound by the operator in Mitzo',
        expectedTerm: 3,
        requestId: 'req-1',
      },
    });
    expect(within(dialog).getByRole('status').textContent).toBe('Term 4 started.');
  });

  it('links the seat’s Telos item and changes it by name, with no raw id field', async () => {
    route('GET', '/api/seats/mitzo', {
      ...detail,
      snapshotItem: { id: '9023449ff7a06d01', summary: 'CoS seat: Mitzo — term history' },
    });
    route('GET', '/api/seats/mitzo/telos-items?q=', {
      items: [{ id: '9023449ff7a06d01', summary: 'CoS seat: Mitzo — term history' }],
    });
    route('GET', '/api/seats/mitzo/telos-items?q=train', {
      items: [{ id: 'f00dfeedf00dfeed', summary: 'PR train history', status: 'active' }],
    });
    route('PATCH', '/api/seats/mitzo', { ...detail.seat, telosItemId: 'f00dfeedf00dfeed' });
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    const link = within(dialog).getByRole('link', { name: 'CoS seat: Mitzo — term history' });
    expect(link.getAttribute('href')).toBe('/todos/9023449ff7a06d01');
    expect(within(dialog).queryByPlaceholderText(/Telos item id/)).toBeNull();
    expect(within(dialog).queryByText(/9023449ff7a06d01/)).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Change…' }));
    const picker = within(dialog).getByRole('group', { name: 'Choose a Telos item' });
    // Valid markup: the picker is not key/value list content.
    expect(picker.closest('dl')).toBeNull();
    expect(link.closest('dl')).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    // The current item is listed but not choosable.
    const current = within(picker).getByRole('button', { name: /CoS seat: Mitzo/ });
    expect((current as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(picker).getByLabelText(/Search Telos items/), {
      target: { value: 'train' },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await act(async () => {
      fireEvent.click(within(picker).getByRole('button', { name: /PR train history/ }));
    });
    expect(api.calls.at(-1)).toEqual({
      url: '/api/seats/mitzo',
      method: 'PATCH',
      body: { telosItemId: 'f00dfeedf00dfeed' },
    });
    expect(within(dialog).getByRole('status').textContent).toBe(
      'Snapshots now go to PR train history.',
    );
  });

  it('says the item is created at the first handover, and binding never waits for it', async () => {
    route('GET', '/api/seats/mitzo', {
      ...detail,
      seat: { ...detail.seat, telosItemId: null },
      snapshotItem: null,
    });
    route(
      'POST',
      '/api/seats/mitzo/terms',
      {
        term: { term: 4 },
        snapshotPending: {
          since: at,
          attempts: 1,
          lastAttemptAt: at,
          code: 'telos_item_unavailable',
        },
      },
      201,
    );
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    expect(within(dialog).getByText(/Created automatically at the first handover/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Choose…' })).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Chat'), { target: { value: 'next' } });
    const next = within(dialog).getByRole('button', { name: 'Continue' });
    expect((next as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(next);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Make it the Mitzo term' }));
    });
    expect(within(dialog).getByRole('status').textContent).toMatch(
      /Term 4 started\. Its handover snapshot isn’t in Telos yet; Mitzo keeps it here and retries/,
    );
  });

  it('warns while a handover snapshot waits for Telos, in the banner and term history', async () => {
    route('GET', '/api/seats/mitzo', {
      ...detail,
      terms: [
        {
          ...detail.terms[0]!,
          snapshot: null,
          snapshotPending: {
            since: at,
            attempts: 3,
            lastAttemptAt: at,
            code: 'seat_snapshot_failed',
          },
        },
        detail.terms[1]!,
      ],
    });
    render(
      <MemoryRouter>
        <SeatInfoDialog seatId="mitzo" onClose={() => {}} />
      </MemoryRouter>,
    );
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Mitzo seat' });
    expect(within(dialog).getByRole('status').textContent).toMatch(
      /The Term 2 handover snapshot isn’t in Telos yet\. Telos didn’t save it\. Mitzo keeps it on this Mac and retries every 10 minutes \(attempt 3/,
    );
    const terms = within(dialog).getByRole('list', { name: 'Terms' });
    expect(terms.textContent).toMatch(/snapshot waiting for Telos \(retrying\)/);
  });
});

describe('Chat ⋯ menu: Seat', () => {
  it('makes this chat a seat term or worker after a confirmation step', async () => {
    route('POST', '/api/seats/work-cos/terms', { term: { term: 1 } }, 201);
    route(
      'POST',
      '/api/seats/personal-cos/workers',
      {
        code: 'seat_label_conflict',
        message: 'A chat that has seen work data cannot join a personal seat',
      },
      409,
    );
    render(<SeatBindDialog chatId="next" chatTitle="Next orchestrator" onClose={() => {}} />);
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Seat for Next orchestrator' });
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Make this chat the Work CoS term' }),
    );
    expect(within(dialog).getByText(/This chat becomes Term 1/)).toBeTruthy();
    // Work CoS has never written a ledger: the new term is told to seed them first.
    // It has no Telos item yet (one is created at its first handover), so none is named.
    expect(
      within(dialog).getByText(/The ledgers are empty, so before its first check-in it is asked/)
        .textContent,
    ).toMatch(/seed them from the predecessors shown here\.$/);
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Make this chat the Work CoS term' }),
      );
    });
    expect(api.calls.at(-1)).toMatchObject({
      url: '/api/seats/work-cos/terms',
      body: { chatId: 'next', expectedTerm: 0 },
    });
    expect(within(dialog).getByRole('status').textContent).toBe(
      'This chat is now Work CoS Term 1.',
    );
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Register as Personal CoS worker' }),
    );
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Register as Personal CoS worker' }),
      );
    });
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'A chat that has seen work data cannot join a personal seat.',
    );
    // The other direction names the work seat, not a personal one.
    route(
      'POST',
      '/api/seats/mitzo/workers',
      {
        code: 'seat_label_conflict',
        message: 'A chat that has been part of a personal seat cannot join a work seat',
      },
      409,
    );
    // The dialog header and the confirm step both offer Back; either returns to the list.
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Back' })[0]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register as Mitzo worker' }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Register as Mitzo worker' }));
    });
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'A chat that has been part of a personal seat cannot join a work seat.',
    );
  });
});

import { useState } from 'react';
import type { SeatLedgerName } from '@mitzo/protocol';
import type { SeatLedgerViewMode } from '../SeatLedgers';
function useStateLedger() {
  return useState<{ ledger: SeatLedgerName; mode: SeatLedgerViewMode }>({
    ledger: 'merge_queue',
    mode: 'you',
  });
}
