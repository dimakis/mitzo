import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

// Permanent seats (CoS seat mockup v002, location A; Mitzo, Work CoS, Personal
// CoS): the Today cards with every pending request across chats, the seats
// pinned first in Chats and the desktop session panel, and the seat chat's row,
// Ledgers (page on phone, right panel on desktop), Seat info and the chat ⋯
// menu binding. No backend, provider or model is involved.
test.use({ baseURL: 'https://mitzo-ui.test' });

const mime: Record<string, string> = {
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
// `GET /api/seats` summaries (docs/features/cos-seat.md).
const seat = {
  seat: {
    id: 'mitzo',
    title: 'Mitzo',
    scope: 'Project owner: all Mitzo work and the merge queue',
    seatClass: 'work',
    readableLabels: ['work', 'personal'],
    rotation: { mode: 'auto', contextPercent: 75 },
    symposiumProfileId: null,
    order: 0,
    archivedAt: null,
    revision: 0,
    telosItemId: '9023449ff7a06d01',
    createdAt: Date.now() - 3 * 86_400_000,
    currentTerm: {
      term: 3,
      chatId: 'seat-term-3',
      startedAt: Date.now() - 86_400_000,
      endedAt: null,
      reason: 'manual',
      ledgerRevisions: null,
      snapshot: null,
    },
  },
  ledgerRevisions: { merge_queue: 41, workers: 7, decisions: 12, incidents: 9 },
  counts: { needsYou: 3, mergeQueue: 3, openIncidents: 1, workers: 2 },
  bindingRequests: [],
};
const vacant = (id: string, title: string, scope: string, seatClass: string, needsYou: number) => ({
  seat: {
    id,
    title,
    scope,
    seatClass,
    readableLabels: seatClass === 'personal' ? ['personal'] : ['work', 'personal'],
    rotation: { mode: 'auto', contextPercent: 75 },
    symposiumProfileId: null,
    order: 0,
    archivedAt: null,
    revision: 0,
    telosItemId: null,
    createdAt: Date.now() - 3 * 86_400_000,
    currentTerm: null,
  },
  ledgerRevisions: { merge_queue: 0, workers: 0, decisions: 0, incidents: 0 },
  counts: { needsYou, mergeQueue: 0, openIncidents: 0, workers: 0 },
  bindingRequests: [],
});
const allSeats = [
  seat,
  vacant(
    'work-cos',
    'Work CoS',
    'Work: Telos, sessions, pull requests and the work calendar',
    'work',
    3,
  ),
  vacant('personal-cos', 'Personal CoS', 'Personal life. Never reads work data', 'personal', 0),
];
const writtenAt = Date.now() - 20 * 60_000;
const row = (key: string, data: object) => ({
  key,
  revision: 41,
  updatedBy: 'seat-term-3',
  updatedAt: writtenAt,
  source: 'PR Watch',
  label: 'work',
  data,
});
const storedLedgers: Record<string, object> = {
  merge_queue: {
    ledger: 'merge_queue',
    seat: 'mitzo',
    revision: 41,
    updatedBy: 'seat-term-3',
    updatedAt: writtenAt,
    entries: [
      row('dimakis/mitzo#1442', {
        pr: { repo: 'dimakis/mitzo', number: 1442 },
        title: 'Symposium transcript origin',
        order: 1,
        head: '891dcd1f',
        ci: 'green',
        centaurOnHead: 'pending',
        gate: 'waiting',
      }),
      row('dimakis/mitzo#1472', {
        pr: { repo: 'dimakis/mitzo', number: 1472 },
        title: 'Resize dividers under file viewer',
        order: 2,
        head: '5e0b77a2',
        ci: 'green',
        centaurOnHead: 'merge',
        gate: 'blocked',
        note: 'after #1442 and a rebase',
      }),
    ],
  },
  workers: {
    ledger: 'workers',
    seat: 'mitzo',
    revision: 7,
    updatedBy: 'operator',
    updatedAt: writtenAt,
    entries: [
      row('worker-symposium', {
        chatId: 'worker-symposium',
        role: 'Worker',
        owns: ['#1442'],
        state: 'busy',
        lastReport: 'CI green, awaiting Centaur',
      }),
      row('worker-telos', {
        chatId: 'worker-telos',
        role: 'Worker',
        owns: ['adoption slice'],
        state: 'idle',
      }),
    ],
  },
  decisions: {
    ledger: 'decisions',
    seat: 'mitzo',
    revision: 12,
    updatedBy: 'seat-term-3',
    updatedAt: writtenAt,
    entries: [
      row('d-1442-first', {
        decision: '#1442 merges before #1472',
        by: 'Dimitri',
        at: new Date(writtenAt).toISOString(),
        source: { chatId: 'seat-term-3' },
      }),
    ],
  },
  incidents: {
    ledger: 'incidents',
    seat: 'mitzo',
    revision: 9,
    updatedBy: 'seat-term-3',
    updatedAt: writtenAt,
    entries: [
      row('contexgin-500', {
        incident: 'ContexGin /compile returns 500',
        cause: 'unknown',
        status: 'open',
      }),
    ],
  },
};
const seatDetail = {
  ...seat,
  snapshotItem: {
    id: '9023449ff7a06d01',
    summary: 'CoS seat: Mitzo — term history',
    status: 'active',
  },
  terms: [
    {
      // Telos was down at this handover: the snapshot waits on the host.
      term: 2,
      chatId: '16a7bade',
      startedAt: Date.now() - 3 * 86_400_000,
      endedAt: Date.now() - 86_400_000,
      reason: 'Automatic: 75% context',
      ledgerRevisions: { merge_queue: 40, workers: 7, decisions: 1, incidents: 2 },
      snapshot: null,
      snapshotPending: {
        since: Date.now() - 86_400_000,
        attempts: 4,
        lastAttemptAt: Date.now() - 600_000,
        code: 'telos_item_unavailable',
      },
    },
    {
      term: 3,
      chatId: 'seat-term-3',
      startedAt: Date.now() - 86_400_000,
      endedAt: null,
      reason: 'Bound by the operator in Mitzo',
      ledgerRevisions: null,
      snapshot: null,
    },
  ],
  predecessors: [
    { chatId: '380edb39', name: 'Marge', note: 'Manual pre-seat term · no receipt', recordedAt: 1 },
    {
      chatId: '4db5a298',
      name: 'Ronald',
      note: 'Lost to a stuck turn · no receipt',
      recordedAt: 2,
    },
    { chatId: '16a7bade', name: 'Frank', note: 'Manual pre-seat term · no receipt', recordedAt: 3 },
  ],
  readableLabels: ['work', 'personal'],
};
const sessions = [
  ['seat-term-3', 'Frank'],
  ['worker-symposium', 'Deploy 2 worker: Symposium PRs with a deliberately long chat title'],
  ['worker-telos', 'Deploy 2 worker: Telos first-owner'],
  ['investigator', 'Investigator: multi-agent sessions'],
].map(([id, summary], index) => ({
  id,
  summary,
  lastModified: Date.now() - index * 600_000,
  totalTokens: 0,
  isActive: false,
  isAttached: false,
  ...(id === 'seat-term-3'
    ? {
        contextUsage: {
          used: 38_000,
          limits: { contextWindow: 100_000, source: 'provider', stale: false },
        },
      }
    : {}),
}));
function requests() {
  const now = Date.now();
  const approval = (
    id: string,
    sessionId: string,
    title: string,
    input: object,
    expires: number,
  ) => ({
    id: `permission:${id}`,
    kind: 'approval',
    title,
    body: sessions.find((s) => s.id === sessionId)!.summary,
    sessionId,
    permId: id,
    createdAt: now - 4 * 60_000,
    expiresAt: now + expires,
    readAt: null,
    archivedAt: null,
    resolvedAt: null,
    resolution: null,
    request: {
      permId: id,
      sessionId,
      toolName: 'Bash',
      toolInput: JSON.stringify(input),
      sessionGrantDescription: 'Keep workspace shell checks allowed until this session ends.',
    },
  });
  return [
    approval(
      'p1',
      'worker-symposium',
      'Allow Bash?',
      { command: 'gh pr checks 1442 --watch' },
      90_000,
    ),
    approval(
      'p2',
      'worker-telos',
      'Allow Bash?',
      { command: 'npm run test:ui -- --grep "first owner adoption"' },
      9 * 60_000,
    ),
    {
      ...approval('p3', 'investigator', 'A session has a question', {}, 40 * 60_000),
      kind: 'question',
      request: {
        permId: 'p3',
        sessionId: 'investigator',
        toolName: 'AskUserQuestion',
        toolInput: '{}',
        questions: [
          {
            id: 'q1',
            header: 'Deploy',
            question: 'Ship Deploy 2 without the adoption slice?',
            multiSelect: false,
            options: [
              { label: 'Ship now', description: 'Adoption follows in Deploy 3' },
              { label: 'Wait', description: 'Hold Deploy 2' },
            ],
          },
        ],
      },
    },
  ];
}

/** The seat store's Needs you projection of the same Inbox requests. */
function seatView(items: ReturnType<typeof requests>) {
  const now = Date.now();
  return {
    ledger: 'needs_you',
    seat: 'mitzo',
    scope: 'all',
    generatedAt: now,
    count: items.length,
    items: items.map((item) => {
      const question = item.request.questions?.[0]?.question;
      const command = question ? '' : JSON.parse(item.request.toolInput).command;
      const chat = sessions.find((session) => session.id === item.sessionId)!;
      return {
        id: item.id,
        kind: question ? 'question' : 'approval',
        title: question ?? `Approve Bash: ${command}`,
        detail: question ? '' : command,
        relation: 'worker',
        chat: { id: chat.id, title: chat.summary, href: `/chat/${chat.id}` },
        createdAt: item.createdAt,
        ageMs: now - item.createdAt,
        expiresAt: item.expiresAt,
        expiresInMs: item.expiresAt - now,
        respond: question
          ? null
          : {
              method: 'POST',
              path: `/api/notifications/${encodeURIComponent(item.id)}/respond`,
              sessionId: item.sessionId,
              decisions: ['once', 'deny'],
            },
        inboxHref: null,
      };
    }),
  };
}

/** Merge queue and Workers as PR Watch and the runtime fill them (slice 5). */
const fedRow = (number: number, title: string, owner: string, data: object) =>
  ({
    key: `dimakis/mitzo#${number}`,
    revision: 3,
    updatedBy: 'pr-watch',
    updatedAt: writtenAt,
    source: 'PR Watch: ready',
    label: 'work',
    data: {
      pr: { repo: 'dimakis/mitzo', number },
      title,
      ownerChatId: owner,
      openedAt: writtenAt - 26 * 3_600_000,
      ...data,
    },
  }) as const;
const fedLedgers: Record<string, object> = {
  merge_queue: {
    ledger: 'merge_queue',
    seat: 'mitzo',
    revision: 52,
    updatedBy: 'pr-watch',
    updatedAt: writtenAt,
    entries: [
      fedRow(1528, 'Automatic term rotation with handover receipts', 'worker-telos', {
        head: '7d41c09be2f35a6f8f0d1e4b9c2a7e5d3f1b0c8a',
        ci: 'green',
        centaurOnHead: 'merge',
        gate: 'ready',
        threads: 0,
        mergeable: 'yes',
        gateReady: true,
        readySince: writtenAt - 40 * 60_000,
      }),
      fedRow(1531, 'PR Watch feeds the Merge queue and Workers ledgers', 'worker-symposium', {
        head: '3c9e1f7a5b2d4c6e8f0a1b3c5d7e9f1a2b4c6d8e',
        ci: 'green',
        centaurOnHead: 'none',
        gate: 'waiting',
        threads: 0,
        mergeable: 'yes',
        gateReady: false,
      }),
      fedRow(1533, 'User-managed seats', 'worker-symposium', {
        head: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        ci: 'red',
        centaurOnHead: 'fix',
        gate: 'blocked',
        threads: 2,
        mergeable: 'no',
        gateReady: false,
      }),
    ],
  },
  workers: {
    ...(storedLedgers.workers as object),
    runtime: {
      'worker-symposium': {
        chatId: 'worker-symposium',
        title: 'Deploy 2 worker: Symposium PRs with a deliberately long chat title',
        state: 'busy',
        lastActivityAt: writtenAt - 2 * 60_000,
        telosItemId: '5d4d4bbe2be9e585',
        prs: ['dimakis/mitzo#1531', 'dimakis/mitzo#1533'],
      },
      'worker-telos': {
        chatId: 'worker-telos',
        title: 'Deploy 2 worker: Telos first-owner',
        state: 'offline',
        lastActivityAt: writtenAt - 3 * 3_600_000,
        telosItemId: '146e3ebad3de9797',
        prs: ['dimakis/mitzo#1528'],
      },
    },
  },
};

interface Scenario {
  seat: { status: number; body?: unknown };
  needs: 'ok' | 'fail';
  /** Replaces the stored ledgers this scenario serves. */
  ledgers?: Record<string, object>;
  /** The term chat's check-in timer status (default active). */
  checkIn?: 'active' | 'blocked';
}
const posts: Array<{ path: string; body: unknown }> = [];
async function serve(page: Page, scenario: Scenario) {
  const responses: unknown[] = [];
  posts.length = 0;
  let answered = false;
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'mitzo-ui.test') return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const path = url.pathname;
      if (path === '/api/auth/check') return route.fulfill({ json: { authenticated: true } });
      if (path === '/api/sessions') return route.fulfill({ json: sessions });
      if (path === '/api/config') return route.fulfill({ json: { quickActions: [] } });
      if (path === '/api/skills') return route.fulfill({ json: [] });
      if (path === '/api/version') return route.fulfill({ json: { updateAvailable: false } });
      if (path === '/api/sessions/seat-term-3/messages') return route.fulfill({ json: [] });
      if (path === '/api/sessions/seat-term-3/meta')
        return route.fulfill({ json: { sessionType: 'chat' } });
      const pending = () => requests().filter((item) => !(answered && item.id === 'permission:p1'));
      if (path === '/api/seats')
        return scenario.seat.body === undefined
          ? route.fulfill({ status: scenario.seat.status, body: 'Not found' })
          : route.fulfill({ status: scenario.seat.status, json: scenario.seat.body });
      if (path === '/api/seats/mitzo/needs-you' || path === '/api/seats/mitzo/ledgers/needs_you')
        return scenario.needs === 'fail'
          ? route.fulfill({ status: 503, json: { code: 'seat_store_unavailable' } })
          : route.fulfill({ json: seatView(pending()) });
      if (path === '/api/seats/mitzo' && route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        posts.push({ path, body });
        const changes = { ...body };
        delete changes.expectedRevision;
        return route.fulfill({
          json: { ...seatDetail.seat, ...changes, revision: (seatDetail.seat.revision ?? 0) + 1 },
        });
      }
      if (path === '/api/seats/mitzo') return route.fulfill({ json: seatDetail });
      if (path === '/api/seats/mitzo/rotation')
        return route.fulfill({ json: { status: null, available: true, workers: [] } });
      if (path === '/api/seats/mitzo/telos-items')
        return route.fulfill({
          json: {
            items: [
              seatDetail.snapshotItem,
              {
                id: 'f00dfeedf00dfeed',
                summary:
                  'Mitzo PR train: merge order, landing turns and deploy notes with a deliberately long title',
                status: 'active',
              },
            ].filter((item) =>
              item.summary.toLowerCase().includes((url.searchParams.get('q') ?? '').toLowerCase()),
            ),
          },
        });
      const ledger = path.match(/^\/api\/seats\/mitzo\/ledgers\/(\w+)$/)?.[1];
      const ledgers = { ...storedLedgers, ...scenario.ledgers };
      if (ledger && ledgers[ledger]) return route.fulfill({ json: ledgers[ledger] });
      if (route.request().method() === 'POST' && path.startsWith('/api/seats/')) {
        posts.push({ path, body: route.request().postDataJSON() });
        return route.fulfill({ status: 201, json: { term: { term: 1 } } });
      }
      if (path === '/api/session-timers')
        return route.fulfill({
          json: [
            {
              id: 't1',
              sessionId: 'seat-term-3',
              prompt: 'Check in on the merge queue',
              intervalMinutes: 30,
              maxRuns: null,
              revision: 1,
              createdBy: 'user',
              sourceSessionId: null,
              createdAt: 1,
              updatedAt: 1,
              lastRunAt: null,
              runCount: 0,
              ...(scenario.checkIn === 'blocked'
                ? {
                    status: 'blocked',
                    nextRunAt: null,
                    lastError:
                      'Timer authorization expired or was revoked. Sign in and resume the timer.',
                  }
                : { status: 'active', nextRunAt: Date.now() + 25 * 60_000, lastError: null }),
            },
          ],
        });
      if (path.endsWith('/respond')) {
        responses.push(route.request().postDataJSON());
        answered = true;
        return route.fulfill({ json: { ok: true } });
      }
      if (path === '/api/notifications') {
        if (scenario.needs === 'fail' && url.searchParams.get('filter') === 'needs')
          return route.fulfill({ status: 503, json: { error: 'Notifications unavailable' } });
        const items = pending();
        return route.fulfill({
          json: {
            items,
            needsYou: items.length,
            total: items.length,
            preferences: {},
            delivery: { configured: false, registeredDevices: 0 },
          },
        });
      }
      // No saved briefing today (the server's real "none" reply).
      if (path === '/api/briefings/latest') return route.fulfill({ json: null });
      return route.fulfill({ json: {} });
    }
    const root = resolve('frontend/dist');
    const file =
      url.pathname.startsWith('/assets/') || extname(url.pathname)
        ? url.pathname.slice(1)
        : 'index.html';
    const path = resolve(root, file);
    if (!path.startsWith(root + '/')) return route.abort();
    try {
      return route.fulfill({
        body: await readFile(path),
        contentType: mime[extname(path)] ?? 'application/octet-stream',
      });
    } catch {
      return route.fulfill({ status: 404, body: 'Missing offline asset' });
    }
  });
  return responses;
}

/** The tile labels wrap rather than clip ("Merge queue" at phone width). */
async function countLabelsFit(page: Page) {
  const clipped = await page
    .locator('.cos-seat-count small')
    .evaluateAll((labels) =>
      labels
        .filter((label) => label.scrollWidth > label.clientWidth + 1)
        .map((label) => label.textContent),
    );
  expect(clipped).toEqual([]);
}

async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

test('Today lays out eight seats; Manage seats reorders, archives and adds one', async ({
  page,
  isMobile,
}, testInfo) => {
  // User-managed seats (slice 6): any number, any titles, in the operator's order.
  const many = [
    seat,
    ...Array.from({ length: 7 }, (_, index) =>
      vacant(
        `seat-${index + 2}`,
        index === 2 ? 'Health and training Chief of Staff' : `Seat ${index + 2}`,
        'A user-defined seat',
        index % 2 ? 'personal' : 'work',
        index % 3,
      ),
    ),
  ];
  await serve(page, { seat: { status: 200, body: { seats: many } }, needs: 'ok' });
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route(
    (url) => url.pathname === '/api/seats' || url.pathname.startsWith('/api/seats/seat-'),
    async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (method === 'GET' && url.pathname === '/api/seats')
        return route.fulfill({ json: { seats: many } });
      writes.push({ method, path: url.pathname, body: route.request().postDataJSON() });
      if (url.pathname === '/api/seats')
        return route.fulfill({
          status: 201,
          json: { ...vacant('garden', 'Garden', '', 'personal', 0).seat, order: 8 },
        });
      return route.fulfill({ json: many[3].seat });
    },
  );
  await page.route('**/api/seats/order', async (route) => {
    writes.push({ method: 'POST', path: '/api/seats/order', body: route.request().postDataJSON() });
    return route.fulfill({ json: { seats: many.map((entry) => entry.seat) } });
  });
  await page.route('**/api/symposium/profiles', (route) => route.fulfill({ json: [] }));
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  const cards = page.locator('.cos-seat-grid > .cos-seat-card');
  await expect(cards).toHaveCount(8);
  // Card geometry for any number of seats is covered by the Today layout tests (PR #1537).
  await expect(
    page.getByRole('heading', { name: 'Health and training Chief of Staff' }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('cos-seat-today-eight.png'), fullPage: true });

  await page.getByRole('button', { name: 'Manage seats' }).click();
  const manager = page.getByRole('dialog', { name: 'Manage seats' });
  await expect(
    manager.getByRole('list', { name: 'Seats in order' }).getByRole('listitem'),
  ).toHaveCount(8);
  const moveDown = manager.getByRole('button', { name: 'Move Seat 2 down' });
  expect((await moveDown.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-manage.png'), fullPage: true });
  await moveDown.click();
  await expect(manager.getByRole('status')).toHaveText('Seat 2 moved.');
  const order = many.map((entry) => entry.seat.id);
  [order[1], order[2]] = [order[2], order[1]];
  expect(writes.at(-1)).toEqual({ method: 'POST', path: '/api/seats/order', body: { order } });

  await manager.getByRole('button', { name: 'Archive Seat 5' }).click();
  await expect(manager.getByRole('status')).toContainText('Seat 5 is archived');
  expect(writes.at(-1)).toMatchObject({ method: 'POST', path: '/api/seats/seat-5/archive' });

  await manager.getByRole('button', { name: 'Add a seat' }).click();
  const editor = page.getByRole('dialog', { name: 'Add a seat' });
  await editor.getByLabel('Title').fill('Garden');
  await editor.getByRole('radio', { name: /Personal/ }).check();
  await expect(
    editor.getByText('Personal only. A personal seat can’t read work data.'),
  ).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-add.png'), fullPage: true });
  await editor.getByRole('button', { name: 'Add seat' }).click();
  await expect(page.getByRole('dialog', { name: 'Manage seats' })).toBeVisible();
  expect(writes.at(-1)).toEqual({
    method: 'POST',
    path: '/api/seats',
    body: {
      repositories: [],
      title: 'Garden',
      scope: '',
      seatClass: 'personal',
      readableLabels: ['personal'],
      rotation: { mode: 'auto', contextPercent: 65 },
      // A new seat starts on the worker default (auto, 65%, 10 compactions).
      workerRotation: { mode: 'auto', contextPercent: 65, compactions: 10 },
      reviewerAutoStart: null,
      symposiumProfileId: null,
    },
  });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.screenshot({ path: testInfo.outputPath('cos-seat-manage-light.png'), fullPage: true });
});

test('Today shows the three seats and gathers every waiting request with a one-tap jump', async ({
  page,
  isMobile,
}, testInfo) => {
  const responses = await serve(page, {
    seat: { status: 200, body: { seats: allSeats } },
    needs: 'ok',
  });
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Mitzo', exact: true });
  await expect(card.getByText('Ready', { exact: true })).toBeVisible();
  await expect(card.getByText(/^Term 3 · Frank · context 38% · check-in /)).toBeVisible();
  for (const name of ['Work CoS', 'Personal CoS']) {
    const other = page.getByRole('region', { name, exact: true });
    await expect(other.getByText('No term', { exact: true })).toBeVisible();
    await expect(other.getByRole('button', { name: 'Choose a chat' })).toBeVisible();
  }
  // The cards and Needs you sit above Pinned to Today; no new tab or rail item exists.
  const needs = page.getByRole('region', { name: 'Needs you' });
  const needsBox = (await needs.boundingBox())!;
  const pinned = (await page.getByRole('heading', { name: 'Pinned to Today' }).boundingBox())!;
  expect(needsBox.y + needsBox.height).toBeLessThanOrEqual(pinned.y);
  await expect(page.getByRole('link', { name: 'Mitzo', exact: true })).toHaveCount(0);

  await expect(card.getByRole('link', { name: 'Open Merge queue: 3' })).toHaveAttribute(
    'href',
    '/chat/seat-term-3?ledgers=merge_queue',
  );
  const openSeat = card.getByRole('link', { name: 'Open Mitzo', exact: true });
  await expect(openSeat).toHaveAttribute('href', '/chat/seat-term-3');
  // The primary label must be legible: page link color must not match its fill.
  await expect(openSeat).toHaveText('Open seat');
  const { color, background } = await openSeat.evaluate((element) => {
    const style = getComputedStyle(element);
    return { color: style.color, background: style.backgroundColor };
  });
  expect(color).not.toBe(background);
  await countLabelsFit(page);
  await expect(page.getByText(/Invalid Date/)).toHaveCount(0);
  const rows = needs.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  // Soonest deadline first, urgent when under two minutes.
  await expect(rows.first()).toHaveAttribute('data-urgent', 'true');
  await expect(rows.first()).toContainText('gh pr checks 1442 --watch');
  await expect(rows.first()).toContainText('Deploy 2 worker: Symposium PRs');
  await expect(rows.first()).toContainText('Expires in 1m');
  await expect(rows.nth(2)).toContainText('Ship Deploy 2 without the adoption slice?');
  const jump = rows.first().getByRole('link', { name: /^Open chat: Deploy 2 worker: Symposium/ });
  await expect(jump).toHaveAttribute('href', '/chat/worker-symposium');
  for (const target of [
    jump,
    card.getByRole('link', { name: 'Open Needs you: 3' }),
    page
      .getByRole('region', { name: 'Work CoS' })
      .getByRole('button', { name: 'Show Needs you: 3' }),
    card.getByRole('button', { name: 'Mitzo seat info' }),
  ]) {
    const box = (await target.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(43.5);
  }
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-today.png'), fullPage: true });

  await rows
    .first()
    .getByRole('button', { name: /gh pr checks/ })
    .click();
  const detail = needs.getByRole('region', { name: 'Notification details' });
  await expect(detail.getByRole('button', { name: 'Allow once' })).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath('cos-seat-needs-you-review.png'),
    fullPage: true,
  });
  await detail.getByRole('button', { name: 'Allow once' }).click();
  await expect(needs.getByRole('status').filter({ hasText: 'Allowed once' })).toBeVisible();
  expect(responses).toEqual([{ sessionId: 'worker-symposium', decision: 'once' }]);
  // Only the seat view's decisions are offered: no session-wide grant from Today.
  await expect(needs.getByRole('button', { name: 'Allow for session' })).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.screenshot({ path: testInfo.outputPath('cos-seat-today-light.png'), fullPage: true });
});

// Seats become user-managed (CoS slice 6): Today must hold any count, including
// a long user-chosen title, at phone, tablet and desktop widths.
const extraSeats = [
  vacant('household', 'Household', 'Home admin', 'personal', 1),
  vacant('research', 'Research', 'Reading and papers', 'work', 0),
  vacant(
    'long-title',
    'A deliberately long user-chosen seat title that cannot fit',
    'Overflow check',
    'work',
    12,
  ),
  vacant('music', 'Music', 'Sets and gear', 'personal', 0),
  vacant('health', 'Health', 'Training', 'personal', 2),
];
const seatCounts: Array<[number, object[]]> = [
  [0, []],
  [1, [seat]],
  [3, allSeats],
  [8, [...allSeats, ...extraSeats]],
];
const layoutWidths = [320, 390, 768, 1024, 1340, 1920];

/**
 * Words split across lines (a mid-word break) anywhere in the Today page. A
 * line break after a hyphen or slash is an ordinary break opportunity (a
 * command's `--watch` may wrap after its dashes), so those split words here.
 */
async function midWordBreaks(page: Page) {
  return page.locator('.today-page').evaluate((root) => {
    const broken: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      for (const match of text.matchAll(/[^\s‐-—/-]+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index!);
        range.setEnd(node, match.index! + match[0].length);
        const tops = new Set(
          [...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top / 4)),
        );
        if (tops.size > 1) broken.push(match[0]);
      }
    }
    return broken;
  });
}

for (const [count, seats] of seatCounts) {
  test(`Today lays out ${count} seat${count === 1 ? '' : 's'} at phone, tablet and desktop widths`, async ({
    page,
    isMobile,
  }, testInfo) => {
    await serve(page, { seat: { status: 200, body: { seats } }, needs: 'ok' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    // Mobile projects emulate a phone; desktop sweeps every width.
    for (const width of isMobile ? [320, 390] : layoutWidths) {
      await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
      await expect(page.getByRole('heading', { name: 'Morning briefing' })).toBeVisible();
      const cards = page.locator('.cos-seat-band .cos-seat-card');
      await expect(cards).toHaveCount(Math.max(count, 1));
      await expect(page.getByRole('region', { name: 'Needs you' })).toBeVisible();
      const at = `${width}px, ${count} seats`;

      expect(await midWordBreaks(page), at).toEqual([]);
      await noHorizontalOverflow(page);
      const pageOverflow = await page
        .locator('.today-page')
        .evaluate((main) => main.scrollWidth - main.clientWidth);
      expect(pageOverflow, at).toBeLessThanOrEqual(0);
      // From 390px labels fit on one line; at 320px a wide font may ellipsize
      // inside the tile (full name in its accessible name and tooltip).
      if (width >= 390) await countLabelsFit(page);

      const boxes = await cards.evaluateAll((elements) =>
        elements.map((card) => {
          const box = card.getBoundingClientRect();
          const title = card.querySelector('h2')!;
          return {
            top: Math.round(box.top),
            width: box.width,
            height: box.height,
            // Under two font-sizes tall: one line ("line-height: normal" has no number).
            oneLine:
              title.getBoundingClientRect().height <
              2 * parseFloat(getComputedStyle(title).fontSize),
            titleClipped: title.scrollWidth > title.clientWidth + 1,
            tooltip: title.getAttribute('title') ?? title.textContent,
            text: title.textContent,
            tiles: [...card.querySelectorAll('.cos-seat-count')].map(
              (tile) => tile.getBoundingClientRect().width,
            ),
            // Content past the card's content box (inside the swipe row this is not document overflow).
            spill: Math.max(
              card.scrollWidth - card.clientWidth,
              ...[...card.querySelectorAll('.cos-seat-count')].map(
                (tile) =>
                  tile.getBoundingClientRect().right -
                  (box.right -
                    parseFloat(getComputedStyle(card).paddingRight) -
                    parseFloat(getComputedStyle(card).borderRightWidth)),
              ),
            ),
          };
        }),
      );
      for (const box of boxes) {
        expect(box.oneLine, `${at}: ${box.text}`).toBe(true);
        // A clipped title keeps its full text in the tooltip.
        if (box.titleClipped) expect(box.tooltip, at).toBe(box.text);
        expect(box.width, at).toBeGreaterThanOrEqual(230);
        expect(box.spill, `${at}: ${box.text}`).toBeLessThanOrEqual(0.5);
        for (const tile of box.tiles) expect(tile, at).toBeGreaterThanOrEqual(64);
      }
      // Cards in one row share a height.
      for (const top of new Set(boxes.map((box) => box.top))) {
        const heights = boxes.filter((box) => box.top === top).map((box) => box.height);
        expect(Math.max(...heights) - Math.min(...heights), at).toBeLessThanOrEqual(1);
      }

      // The seat band spans the page; on a wide page Needs you sits beside the briefing.
      const layout = (await page.locator('.today-home-layout').boundingBox())!;
      const band = (await page.locator('.cos-seat-band').boundingBox())!;
      expect(Math.abs(band.width - layout.width), at).toBeLessThanOrEqual(1);
      const needs = (await page.locator('.cos-seat-needs').boundingBox())!;
      const brief = (await page.locator('.home-brief').boundingBox())!;
      expect(needs.y, at).toBeGreaterThanOrEqual(band.y + band.height);
      if (layout.width >= 896) {
        expect(brief.x, at).toBeGreaterThanOrEqual(needs.x + needs.width);
        expect(Math.abs(brief.y - needs.y), at).toBeLessThanOrEqual(1);
      } else {
        expect(brief.y, at).toBeGreaterThanOrEqual(needs.y + needs.height);
      }
      // CI retains test-results/offline/evidence on every run (browser-partition-* artifact).
      await page.screenshot({
        path: resolve(
          'test-results/offline/evidence/today-layout',
          testInfo.project.name,
          `today-${count}-seats-${width}.png`,
        ),
      });
    }
  });
}

test('Today seat card stays honest when the seat store and request feed are unavailable', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, { seat: { status: 404 }, needs: 'fail' });
  if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Seats', exact: true });
  await expect(card.getByText('Unavailable', { exact: true })).toBeVisible();
  await expect(card.getByText('Ready', { exact: true })).toHaveCount(0);
  await expect(card.getByText('This Mitzo doesn’t have the seat store yet.')).toBeVisible();
  await expect(page.getByText(/couldn’t load requests from your chats/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Mitzo' })).toHaveCount(0);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-unavailable.png'), fullPage: true });
});

test('the three seats are pinned as the first Chats rows and Mitzo opens its current term', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, { seat: { status: 200, body: { seats: allSeats } }, needs: 'ok' });
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/sessions');
  const row = page.getByRole('button', { name: /^Mitzo, Seat · Term 3, 3 need you$/ });
  await expect(row).toBeVisible();
  await expect(page.getByRole('button', { name: /^Work CoS, Seat · no term/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Personal CoS, Seat · no term/ })).toBeVisible();
  const box = (await row.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(43.5);
  const firstConversation = (await page
    .getByText('Deploy 2 worker: Telos first-owner', { exact: true })
    .first()
    .boundingBox())!;
  expect(box.y).toBeLessThan(firstConversation.y);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-chats-row.png') });
  await row.click();
  await expect(page).toHaveURL(/\/chat\/seat-term-3$/);
  if (!isMobile) {
    // The desktop chat view's session panel pins the same row, marked current.
    const panelRow = page.getByRole('button', { name: /^Mitzo, Seat · Term 3/ });
    await expect(panelRow).toHaveAttribute('aria-current', 'true');
    await page.screenshot({ path: testInfo.outputPath('cos-seat-desktop-panel.png') });
  }
});

test('the seat chat shows its row, Ledgers (page on phone, panel on desktop) and Seat info', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, { seat: { status: 200, body: { seats: allSeats } }, needs: 'ok' });
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/chat/seat-term-3');
  const seatRow = page.getByRole('group', { name: 'Mitzo seat' });
  await expect(seatRow.getByRole('button', { name: /Ledgers/ })).toBeVisible();
  // Phone: one line, the needs-you count is a badge on Ledgers and the check-in
  // joins the Seat info chip. Desktop keeps the three labelled chips.
  if (isMobile)
    await expect(seatRow.getByRole('button', { name: 'Ledgers, 3 need you' })).toBeVisible();
  else await expect(seatRow.getByText('3 need you')).toBeVisible();
  const term = seatRow.getByRole('button', {
    name: /^Mitzo seat info: term 3, 38% context, new term at 75%/,
  });
  await expect(term).toBeVisible();
  await expect(seatRow.getByRole('button', { name: /next check-in/ })).toContainText(
    isMobile ? /\d/ : 'Check-in',
  );
  if (isMobile) await expect(seatRow.getByRole('button')).toHaveCount(2);
  // Every seat-row control keeps a 44px touch target.
  for (const control of await seatRow.getByRole('button').all())
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  // The composer is unchanged and still present.
  await expect(page.getByRole('textbox').first()).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-chat-row.png') });

  await seatRow.getByRole('button', { name: /Ledgers/ }).click();
  await expect(page).toHaveURL(/\?ledgers=needs_you$/);
  const surface = isMobile
    ? page.getByRole('region', { name: 'Ledgers', exact: true })
    : page.getByRole('region', { name: 'Mitzo ledgers', exact: true });
  await expect(surface.getByText('Ship Deploy 2 without the adoption slice?')).toBeVisible();
  await expect(surface.getByText(/View of Inbox across every chat · live/)).toBeVisible();
  await surface.getByRole('button', { name: 'Merge queue, 3' }).click();
  await expect(surface.getByText('1. #1442 Symposium transcript origin')).toBeVisible();
  await expect(
    surface.getByText(/Revision 41 · last written by Frank · .* · every write is kept/),
  ).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath(
      isMobile ? 'cos-seat-ledgers-page.png' : 'cos-seat-ledgers-panel.png',
    ),
  });
  await surface.getByRole('button', { name: 'Agents' }).click();
  await expect(surface.getByLabel('Structured ledger record')).toContainText('"revision": 41');
  await page.screenshot({ path: testInfo.outputPath('cos-seat-ledgers-agents.png') });
  if (isMobile) {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: 'Ledgers', exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(/\/chat\/seat-term-3$/);
  }

  // Keyboard open, so focus return is checked the same way in WebKit and Chromium.
  await term.focus();
  await page.keyboard.press('Enter');
  const info = page.getByRole('dialog', { name: 'Mitzo seat' });
  await expect(info.getByText('Merges only through the exact-head gate')).toBeVisible();
  const terms = info.getByRole('list', { name: 'Terms' });
  await expect(terms.getByRole('listitem')).toHaveCount(5);
  await expect(terms.getByRole('listitem').nth(1)).toContainText(
    'snapshot waiting for Telos (retrying)',
  );
  await expect(terms.getByRole('listitem').nth(2)).toContainText('Before the seat · Marge');
  await expect(info.getByText(/every 30 min \(term chat timer\)/)).toBeVisible();
  await expect(info.getByRole('button', { name: /Remove worker/ })).toHaveCount(2);
  // The seat's Telos item is a link with a name picker; no raw id to type.
  const item = info.getByRole('link', { name: 'CoS seat: Mitzo — term history' });
  await expect(item).toHaveAttribute('href', '/todos/9023449ff7a06d01');
  await expect(info.getByPlaceholder(/Telos item id/)).toHaveCount(0);
  await expect(info.getByText(/The Term 2 handover snapshot isn’t in Telos yet/)).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-info.png'), fullPage: true });
  const change = info.getByRole('button', { name: 'Change…' });
  expect((await change.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await change.click();
  const picker = info.getByRole('group', { name: 'Choose a Telos item' });
  // Outside the key/value grid: the search field spans the picker's width.
  expect(await picker.evaluate((node) => node.closest('dl'))).toBeNull();
  const pickerBox = (await picker.boundingBox())!;
  const searchBox = (await picker.getByLabel(/Search Telos items/).boundingBox())!;
  expect(searchBox.width).toBeGreaterThan(pickerBox.width * 0.8);
  await picker.getByLabel(/Search Telos items/).fill('train');
  const option = picker.getByRole('button', { name: /Mitzo PR train/ });
  await expect(option).toBeVisible();
  await expect(picker.getByRole('button', { name: /CoS seat: Mitzo/ })).toHaveCount(0);
  expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await noHorizontalOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath('cos-seat-info-telos-picker.png'),
    fullPage: true,
  });
  await picker.getByRole('button', { name: 'Cancel' }).click();
  await expect(picker).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(info).toHaveCount(0);
  await expect(term).toBeFocused();
});

test('Seat info opens the charter editor, which fits a phone and saves only the changed charter', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, { seat: { status: 200, body: { seats: allSeats } }, needs: 'ok' });
  if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/chat/seat-term-3');
  await page
    .getByRole('group', { name: 'Mitzo seat' })
    .getByRole('button', { name: /^Mitzo seat info: term 3/ })
    .click();
  const info = page.getByRole('dialog', { name: 'Mitzo seat' });
  const charter = info.getByRole('region', { name: 'Charter' });
  await expect(charter.getByText('Built-in default for this seat')).toBeVisible();
  await charter.getByRole('button', { name: 'Edit charter' }).click();

  const editor = page.getByRole('dialog', { name: 'Mitzo charter' });
  const field = editor.getByRole('textbox', { name: /Term charter/ });
  await expect(field).toHaveValue(/^You are the Mitzo seat/);
  const width = page.viewportSize()!.width;
  const box = (await field.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
  for (const control of await editor.getByRole('button').all())
    if (await control.isVisible())
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-charter-editor.png') });

  await expect(editor.getByRole('button', { name: 'Save charters' })).toBeDisabled();
  await field.fill('Run the merge train; Dimitri deploys.');
  await editor.getByRole('button', { name: 'Worker charter' }).click();
  await expect(editor.getByRole('textbox', { name: /Worker charter/ })).toHaveValue(
    /^You are a registered worker/,
  );
  await editor.getByRole('button', { name: 'Save charters' }).click();
  await expect(editor.getByRole('status')).toContainText('Saved.');
  expect(posts.filter((post) => post.path === '/api/seats/mitzo')).toEqual([
    {
      path: '/api/seats/mitzo',
      body: {
        charter: 'Run the merge train; Dimitri deploys.',
        expectedRevision: seatDetail.seat.revision ?? 0,
      },
    },
  ]);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-charter-saved.png') });
  await editor.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('dialog', { name: 'Mitzo seat' })).toBeVisible();
});

test('PR Watch fills the Merge queue and the runtime fills Workers', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, {
    seat: { status: 200, body: { seats: allSeats } },
    needs: 'ok',
    ledgers: fedLedgers,
  });
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/chat/seat-term-3?ledgers=merge_queue');
  const surface = isMobile
    ? page.getByRole('region', { name: 'Ledgers', exact: true })
    : page.getByRole('region', { name: 'Mitzo ledgers', exact: true });
  const rows = surface.locator('.seat-merge-row');
  await expect(rows).toHaveCount(3);
  // Gate-ready first, with the gate facts, owner chat and age.
  await expect(rows.first()).toContainText('#1528 Automatic term rotation');
  await expect(rows.first()).toContainText(
    '7d41c09b CI green · Centaur merge · 0 threads on head · mergeable · opened 1d ago',
  );
  await expect(rows.first().getByText('gate ready')).toBeVisible();
  await expect(rows.first().getByRole('link', { name: /Open owner chat/ })).toHaveAttribute(
    'href',
    '/chat/worker-telos',
  );
  await expect(rows.nth(2)).toContainText('CI red · Centaur fix · 2 threads on head · conflict');
  await expect(surface.getByText(/last written by PR Watch/)).toBeVisible();
  // Owner links keep a 44px touch target.
  for (const link of await surface.getByRole('link', { name: /Open owner chat/ }).all())
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await noHorizontalOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath(
      isMobile ? 'cos-seat-merge-queue-fed.png' : 'cos-seat-merge-queue-fed-desktop.png',
    ),
  });

  await surface.getByRole('button', { name: /^Workers/ }).click();
  // Worker rows only (the chat behind the page also names these chats).
  const workerRows = surface.locator('.seat-ledger-rows .seat-ledger-row-main');
  const worker = workerRows.filter({ hasText: 'Telos 5d4d4bbe2be9e585' });
  await expect(worker).toContainText('Symposium PRs');
  await expect(worker).toContainText('Telos 5d4d4bbe2be9e585 · #1531, #1533');
  await expect(worker.getByText('busy', { exact: true })).toBeVisible();
  const away = workerRows.filter({ hasText: 'Telos 146e3ebad3de9797' });
  await expect(away).toContainText('Telos first-owner');
  await expect(away.getByText('offline', { exact: true })).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath(
      isMobile ? 'cos-seat-workers-fed.png' : 'cos-seat-workers-fed-desktop.png',
    ),
  });
});

test('a chat ⋯ menu makes the chat a seat term after confirmation', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, 'The context menu is right-click on desktop; phone uses the same dialog.');
  await serve(page, { seat: { status: 200, body: { seats: allSeats } }, needs: 'ok' });
  await page.goto('/sessions');
  await page.getByText('Investigator: multi-agent sessions', { exact: true }).first().click({
    button: 'right',
  });
  await page
    .getByRole('button', { name: 'Seat…' })
    .or(page.getByRole('menuitem', { name: 'Seat…' }))
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'Seat for Investigator: multi-agent sessions' });
  await dialog.getByRole('button', { name: 'Make this chat the Work CoS term' }).click();
  await expect(dialog.getByText(/This chat becomes Term 1/)).toBeVisible();
  expect(posts).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-bind-confirm.png') });
  await dialog.getByRole('button', { name: 'Make this chat the Work CoS term' }).click();
  await expect(dialog.getByRole('status')).toHaveText('This chat is now Work CoS Term 1.');
  expect(posts).toEqual([
    {
      path: '/api/seats/work-cos/terms',
      body: expect.objectContaining({ chatId: 'investigator', expectedTerm: 0 }),
    },
  ]);
});

const blockedCheckIn: Scenario = {
  seat: { status: 200, body: { seats: allSeats } },
  needs: 'ok',
  checkIn: 'blocked',
};

test('phone seat strip stays one line with a blocked check-in at 390 and 320 px', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(!isMobile, 'The desktop seat row is unchanged and covered above.');
  await serve(page, blockedCheckIn);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/chat/seat-term-3');
    const seatRow = page.getByRole('group', { name: 'Mitzo seat' });
    const info = seatRow.getByRole('button', {
      name: 'Mitzo seat info: term 3, 38% context, new term at 75%, check-in blocked',
    });
    const ledgers = seatRow.getByRole('button', { name: 'Ledgers, 3 need you' });
    await expect(info).toBeVisible();
    await expect(info).toContainText('blocked');
    await expect(ledgers).toBeVisible();
    await expect(ledgers.locator('.seat-chip-count')).toHaveText('3');
    // One line: both chips share a row and the strip is one touch target tall.
    const [a, b] = [(await info.boundingBox())!, (await ledgers.boundingBox())!];
    expect(Math.abs(a.y - b.y)).toBeLessThan(1);
    for (const box of [a, b]) expect(box.height).toBeGreaterThanOrEqual(43.5);
    const row = (await seatRow.boundingBox())!;
    expect(row.height).toBeLessThan(a.height * 1.5);
    // Seat info takes the remaining width, so Ledgers ends the line.
    expect(Math.abs(b.x + b.width - (row.x + row.width))).toBeLessThan(1);
    // The strip keeps its own height in the chat column: whatever follows it
    // starts below it.
    const strip = await page.locator('.seat-chat-row-wrap').evaluate((element) => {
      let sibling = element.nextElementSibling;
      while (sibling && sibling.getBoundingClientRect().height === 0)
        sibling = sibling.nextElementSibling;
      const next = sibling?.getBoundingClientRect();
      return {
        shrink: getComputedStyle(element).flexShrink,
        overlap: next ? element.getBoundingClientRect().bottom - next.top : 0,
      };
    });
    expect(strip.shrink).toBe('0');
    expect(strip.overlap).toBeLessThanOrEqual(1);
    await noHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`seat-strip-phone-${width}.png`) });
  }
});

test('phone seat strip hides while the keyboard is open; Seat info explains a blocked check-in', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(!isMobile, 'The desktop seat row has no keyboard state.');
  await serve(page, blockedCheckIn);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/chat/seat-term-3');
  await expect(page.getByRole('group', { name: 'Mitzo seat' })).toBeVisible();

  // Keyboard open: the strip gives its line back to the conversation. With no
  // chat runtime in this fixture the composer is disabled and can't take
  // focus, so a stand-in text field holds it. The chat's keyboard signal
  // (lib/keyboard.ts) reads exactly this: a focused editable field and a
  // visual viewport shorter than the layout.
  await page.evaluate(() => {
    const field = document.createElement('textarea');
    field.setAttribute('aria-label', 'Keyboard stand-in');
    field.style.position = 'fixed';
    field.style.bottom = '0';
    document.body.append(field);
  });
  const input = page.getByRole('textbox', { name: 'Keyboard stand-in' });
  await input.focus();
  await expect(input).toBeFocused();
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport!, 'height', {
      value: innerHeight - 336,
      configurable: true,
    });
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  // The chat's own keyboard signal first, so a failure says which half broke.
  await expect(page.locator('.chat-page.keyboard-open')).toHaveCount(1);
  await expect(page.getByRole('group', { name: 'Mitzo seat' })).toHaveCount(0);
  await expect(input).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('seat-strip-keyboard-open.png') });
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport!, 'height');
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect(page.getByRole('group', { name: 'Mitzo seat' })).toBeVisible();

  // Full detail is one tap away: Seat info explains the blocked timer.
  await page
    .getByRole('group', { name: 'Mitzo seat' })
    .getByRole('button', { name: /^Mitzo seat info/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Mitzo seat' });
  await expect(
    dialog.getByText(
      /^Blocked: the every-30-min term chat timer isn’t running\. Timer authorization expired .* Resume it from Needs you\.$/,
    ),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('seat-strip-info-blocked.png'),
    fullPage: true,
  });
});
