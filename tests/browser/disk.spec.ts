import { expect, test, type Page } from '@playwright/test';

const GiB = 1024 ** 3;
const floor = {
  freeBytes: 19.1 * GiB,
  totalBytes: 926 * GiB,
  floorBytes: 20 * GiB,
  belowFloor: true,
  checkedAt: '2026-12-02T16:30:00.000Z',
};
const status = {
  floor,
  retentionMode: 'apply',
  usage: {
    buckets: [
      { bucket: 'ordinary-tasks', available: true, bytes: 132 * GiB },
      { bucket: 'mgmt-worktrees', available: true, bytes: 105 * GiB },
      { bucket: 'mgmt-repository-tasks', available: true, bytes: 51 * GiB },
      { bucket: 'releases', available: true, bytes: 3 * GiB },
    ],
    bucketsMeasuredAt: '2026-12-02T16:00:00.000Z',
  },
  retention: null,
  retentionPreview: {
    mode: 'report',
    dryRunFor: 'apply',
    finishedAt: '2026-12-02T16:10:00.000Z',
    freedBytes: 0,
    kept: { 'owner-live:session-running': 3, 'recently-active': 12 },
    decisions: [
      {
        directory:
          '/Users/me/redhat/mgmt/.claude/worktrees/a-very-long-idle-worktree-name-0123456789',
        bucket: 'mgmt-worktrees',
        action: 'retire',
        reason: 'closed-and-idle',
        outcome: 'reported',
      },
      {
        directory: '/Users/me/.mitzo/ordinary-tasks/old-task',
        bucket: 'ordinary-tasks',
        action: 'drop-caches',
        reason: 'idle',
        outcome: 'reported',
      },
    ],
  },
  releaseRetention: { entries: [] },
};

async function offlineApi(page: Page) {
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/disk') return route.fulfill({ json: status });
    if (path === '/api/disk/floor') return route.fulfill({ json: { floor } });
    if (path === '/api/notifications')
      return route.fulfill({ json: { items: [], needsYou: 0, unread: 0, total: 0 } });
    return route.fulfill({ json: {} });
  });
}

for (const colorScheme of ['light', 'dark'] as const)
  test(`Disk page names the floor state and what can be reclaimed (${colorScheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await offlineApi(page);
    await page.goto('/settings');
    await page.getByRole('link', { name: /^Disk/ }).click();
    await expect(page).toHaveURL(/\/disk$/);
    await expect(page.getByRole('heading', { name: 'Disk', exact: true })).toBeVisible();
    await expect(
      page.getByText(/Not enough disk: 19\.1 GB free, need 20 GB\. New chats/),
    ).toBeVisible();
    await expect(page.getByText('Retire', { exact: true })).toBeVisible();
    await expect(page.getByText('Drop caches', { exact: true })).toBeVisible();
    await expect(page.getByText(/Dry run before the first cleanup/)).toBeVisible();
    await expect(page.getByText(/3 owner-live:session-running/)).toBeVisible();
    await expect(page.getByText('ordinary-tasks', { exact: true })).toBeVisible();
    // Long workspace paths wrap; the page never scrolls sideways.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath(`disk-${colorScheme}.png`),
      fullPage: true,
    });
  });
