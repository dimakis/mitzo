import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

// Reuse the full inventory regression against the compiled app, with no server.
// Its own later API route supplies the injected, synthetic inventory.
test.beforeEach(async ({ page }) => {
  const types: Record<string, string> = {
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.html': 'text/html',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'mitzo-ui.test' || url.pathname.startsWith('/api/')) return route.abort();
    const file =
      url.pathname.startsWith('/assets/') || extname(url.pathname)
        ? url.pathname.slice(1)
        : 'index.html';
    try {
      await route.fulfill({
        body: await readFile(resolve('frontend/dist', file)),
        contentType: types[extname(file)] ?? 'application/octet-stream',
      });
    } catch {
      await route.fulfill({ status: 404, body: 'Missing offline asset' });
    }
  });
});
await import('../browser/connections-evidence.spec');

for (const [theme, accent, font, documentsEditing] of [
  ['dark', 'mint', 'georgia', true],
  ['light', 'teal', 'system', true],
  ['dark', 'lavender', 'system', false],
] as const) {
  test(`Google Docs policy: ${theme} ${accent} editing=${documentsEditing}`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(
      ({ theme, accent, font }) => {
        localStorage.setItem('mitzo-theme', theme);
        localStorage.setItem('mitzo-accent', accent);
        localStorage.setItem('mitzo-font', font);
      },
      { theme, accent, font },
    );
    await page.routeWebSocket('**/*', (socket) => socket.close());
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({
        json:
          path === '/api/connections/google-workspace'
            ? {
                health: 'ready',
                expiresAt: Date.now() + 3600000,
                slidesEditing: true,
                documentsEditing,
              }
            : path === '/api/connections'
              ? {
                  connections: [],
                  eligibleAccounts: [],
                  operatorManaged: [],
                  googleWorkspaceManaged: true,
                }
              : path === '/api/connections/templates'
                ? { templates: [] }
                : {},
      });
    });
    await page.goto('/connections?manage=google');
    await expect(
      page.getByRole('heading', { name: 'Google Workspace', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(
        documentsEditing ? 'Docs creation and editing are enabled.' : 'Docs access is read-only.',
        { exact: false },
      ),
    ).toBeVisible();
    await expect(
      page.getByText('Drive, Sheets and Calendar access is read-only.', { exact: false }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Check Google status' }).focus();
    await expect(page.getByRole('button', { name: 'Check Google status' })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('google-docs-policy.png'), fullPage: true });
  });
}

for (const theme of ['dark', 'light'] as const)
  test(`GitHub connection: add a repository with a confirmed effect (${theme})`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.addInitScript((theme) => localStorage.setItem('mitzo-theme', theme), theme);
    await page.routeWebSocket('**/*', (socket) => socket.close());
    const connection = {
      id: 'github-1',
      templateId: 'github-readonly',
      templateVersion: 1,
      label: 'GitHub read-only',
      status: 'active',
      revision: 4,
      endpoint: 'https://api.github.com',
      publicConfig: { allowedRepositories: ['dimakis/mitzo'], allowedBaseBranches: ['main'] },
      desiredAccountIds: ['personal'],
      identity: 'dimakis',
      verifiedAt: Date.now() - 60_000,
      errorCode: null,
    };
    const added: unknown[] = [];
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/connections/reauthorize')
        return route.fulfill({ json: { csrf: 'c'.repeat(32), expiresAt: Date.now() + 60_000 } });
      if (path === '/api/connections/github-1/github-repositories') {
        const body = request.postDataJSON() as { repository: string; csrf: string };
        added.push(body);
        connection.revision += 1;
        connection.publicConfig.allowedRepositories.push(body.repository.toLowerCase());
        return route.fulfill({ json: { connection } });
      }
      return route.fulfill({
        json:
          path === '/api/connections'
            ? { connections: [connection], eligibleAccounts: ['personal'], operatorManaged: [] }
            : path === '/api/connections/templates'
              ? { templates: [], capabilities: [] }
              : path === '/api/connections/github-1/capabilities'
                ? { grants: [] }
                : {},
      });
    });
    await page.goto('/connections?manage=service&connection=github-1');
    const scope = page.getByRole('region', { name: 'GitHub repositories' });
    await expect(scope.getByRole('listitem')).toHaveText(['dimakis/mitzo']);
    await scope.getByLabel('Repository to add').fill('dimakis/mitzo-core');
    await scope.getByRole('button', { name: 'Review addition' }).click();
    const confirmation = scope.getByRole('group', {
      name: 'Add dimakis/mitzo-core to GitHub read-only?',
    });
    await expect(confirmation).toContainText('check the repository out');
    await expect(confirmation).toContainText('Publishing to it still needs its own approval');
    // Phone and desktop: nothing overflows sideways and actions stay tappable.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    const box = await confirmation.getByRole('button', { name: 'Add repository' }).boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({
      path: testInfo.outputPath('github-repository-confirmation.png'),
      fullPage: true,
    });
    await confirmation.getByRole('button', { name: 'Add repository' }).click();
    // Without a recent confirmation the change waits for identity, then applies.
    await page.getByLabel('Passphrase').fill('offline-passphrase');
    await page.getByRole('button', { name: 'Reauthorize' }).click();
    await expect(scope.getByRole('listitem')).toHaveText(['dimakis/mitzo', 'dimakis/mitzo-core']);
    expect(added).toEqual([
      { revision: 4, repository: 'dimakis/mitzo-core', csrf: 'c'.repeat(32) },
    ]);
    await page.screenshot({
      path: testInfo.outputPath('github-repository-added.png'),
      fullPage: true,
    });
  });
