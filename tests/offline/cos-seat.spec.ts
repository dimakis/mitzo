import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

// Chief of Staff seat entry points (mockup v002, location A): the Today card
// with every pending request across chats, and the seat pinned first in Chats
// and the desktop session panel. No backend, provider or model is involved.
test.use({ baseURL: 'https://mitzo-ui.test' });

const mime: Record<string, string> = {
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
// `GET /api/seats` summary (slice 1 contract, docs/features/cos-seat.md).
const seat = {
  seat: {
    id: 'chief-of-staff',
    title: 'Chief of Staff',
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
  counts: { needsYou: 3, mergeQueue: 3, openIncidents: 1, workers: 5 },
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
    seat: 'chief-of-staff',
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

interface Scenario {
  seat: { status: number; body?: unknown };
  needs: 'ok' | 'fail';
}
async function serve(page: Page, scenario: Scenario) {
  const responses: unknown[] = [];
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
      if (path === '/api/seats/chief-of-staff/needs-you')
        return scenario.needs === 'fail'
          ? route.fulfill({ status: 503, json: { code: 'seat_store_unavailable' } })
          : route.fulfill({ json: seatView(pending()) });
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

test('Today seat card gathers every waiting request with age, expiry and a one-tap jump', async ({
  page,
  isMobile,
}, testInfo) => {
  const responses = await serve(page, {
    seat: { status: 200, body: { seats: [seat] } },
    needs: 'ok',
  });
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Chief of Staff' });
  await expect(card.getByText('Ready', { exact: true })).toBeVisible();
  await expect(card.getByText('Term 3 · Frank · context 38%', { exact: true })).toBeVisible();
  // The card sits above Pinned to Today; no new tab or rail item exists.
  const cardBox = (await card.boundingBox())!;
  const pinned = (await page.getByRole('heading', { name: 'Pinned to Today' }).boundingBox())!;
  expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(pinned.y);
  await expect(page.getByRole('link', { name: 'Chief of Staff', exact: true })).toHaveCount(0);

  await expect(card.getByRole('link', { name: 'Open Merge queue: 3' })).toHaveAttribute(
    'href',
    '/chat/seat-term-3?ledgers=merge_queue',
  );
  const openSeat = card.getByRole('link', { name: 'Open seat', exact: true });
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
  const rows = card.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  // Soonest deadline first, urgent when under two minutes.
  await expect(rows.first()).toHaveAttribute('data-urgent', 'true');
  await expect(rows.first()).toContainText('gh pr checks 1442 --watch');
  await expect(rows.first()).toContainText('Deploy 2 worker: Symposium PRs');
  await expect(rows.first()).toContainText('Expires in 1m');
  await expect(rows.nth(2)).toContainText('Ship Deploy 2 without the adoption slice?');
  const jump = rows.first().getByRole('link', { name: /^Open chat: Deploy 2 worker: Symposium/ });
  await expect(jump).toHaveAttribute('href', '/chat/worker-symposium');
  for (const target of [jump, card.getByRole('button', { name: 'Show Needs you: 3' })]) {
    const box = (await target.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(43.5);
  }
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-today.png'), fullPage: true });

  await rows
    .first()
    .getByRole('button', { name: /gh pr checks/ })
    .click();
  const detail = card.getByRole('region', { name: 'Notification details' });
  await expect(detail.getByRole('button', { name: 'Allow once' })).toBeVisible();
  await noHorizontalOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath('cos-seat-needs-you-review.png'),
    fullPage: true,
  });
  await detail.getByRole('button', { name: 'Allow once' }).click();
  await expect(card.getByRole('status').filter({ hasText: 'Allowed once' })).toBeVisible();
  expect(responses).toEqual([
    { sessionId: 'worker-symposium', decision: 'once', requestId: expect.any(String) },
  ]);
  // Only the seat view's decisions are offered: no session-wide grant from Today.
  await expect(card.getByRole('button', { name: 'Allow for session' })).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.screenshot({ path: testInfo.outputPath('cos-seat-today-light.png'), fullPage: true });
});

test('Today seat card stays honest when the seat store and request feed are unavailable', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, { seat: { status: 404 }, needs: 'fail' });
  if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Chief of Staff' });
  await expect(card.getByText('Unavailable', { exact: true })).toBeVisible();
  await expect(card.getByText('Ready', { exact: true })).toHaveCount(0);
  await expect(card.getByRole('img', { name: 'Merge queue: unavailable' })).toBeVisible();
  await expect(card.getByRole('img', { name: 'Needs you: unavailable' })).toBeVisible();
  await expect(card.getByText(/couldn’t load requests from your chats/)).toBeVisible();
  await expect(card.getByRole('link', { name: 'Open seat' })).toHaveCount(0);
  // 320px: "Merge queue" wraps inside its tile instead of truncating.
  await countLabelsFit(page);
  await noHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('cos-seat-unavailable.png'), fullPage: true });
});

test('the seat is pinned as the first Chats row and opens its current term', async ({
  page,
  isMobile,
}, testInfo) => {
  await serve(page, { seat: { status: 200, body: { seats: [seat] } }, needs: 'ok' });
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/sessions');
  const row = page.getByRole('button', { name: /^Chief of Staff, Seat · Term 3, 3 need you$/ });
  await expect(row).toBeVisible();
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
    const panelRow = page.getByRole('button', { name: /^Chief of Staff, Seat · Term 3/ });
    await expect(panelRow).toHaveAttribute('aria-current', 'true');
    await page.screenshot({ path: testInfo.outputPath('cos-seat-desktop-panel.png') });
  }
});
