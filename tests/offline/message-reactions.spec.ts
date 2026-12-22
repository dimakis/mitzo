import { expect, test, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { chatStorageBootstrap } from '../support/chat-storage-bootstrap';
import { expectMotionSettled, expectTapTargetHeight } from '../support/motion-settled';

const bundle = build({
  entryPoints: [resolve('tests/fixtures/message-reactions.tsx')],
  plugins: [chatStorageBootstrap()],
  bundle: true,
  external: ['/*.png', '/*.svg'],
  format: 'esm',
  write: false,
  outfile: '/tmp/mitzo-message-reactions.js',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  alias: {
    '@mitzo/client/hooks': resolve('packages/client/src/hooks/index.ts'),
    '@mitzo/client': resolve('packages/client/src/index.ts'),
    '@mitzo/protocol': resolve('packages/protocol/src/index.ts'),
  },
});

/** Serves the fixture and an in-memory reactions API; returns what the UI sent. */
async function serve(page: Page, theme: string, loadStatus = 200) {
  const output = (await bundle).outputFiles!;
  const writes: unknown[] = [];
  const views: string[][] = [];
  const unexpected: string[] = [];
  let current: unknown = null;
  await page.route('**/*', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/message-reactions/reactions-fixture')
      return loadStatus === 200
        ? route.fulfill({ json: { reactions: {} } })
        : route.fulfill({ status: loadStatus, json: { code: 'label_unavailable' } });
    if (path === '/api/message-reactions/reactions-fixture/a1') {
      const body = request.postDataJSON() as { level: number | null };
      writes.push(body);
      current = body.level === null ? null : { tags: [], why: null, ...body };
      return route.fulfill({ json: { event: {}, current } });
    }
    if (path === '/api/message-reactions/reactions-fixture/views') {
      views.push((request.postDataJSON() as { messageIds: string[] }).messageIds);
      return route.fulfill({ json: { recorded: 1 } });
    }
    if (path.startsWith('/api/')) {
      unexpected.push(`${request.method()} ${path}`);
      return route.fulfill({ status: 404, json: {} });
    }
    const file = output.find((file) => path.endsWith(file.path.endsWith('.css') ? '.css' : '.js'));
    if (file)
      return route.fulfill({
        contentType: file.path.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: file.text,
      });
    if (path !== '/') return route.abort();
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html data-theme="${theme}" data-accent="${theme === 'dark' ? 'mint' : 'teal'}" data-font="${theme === 'dark' ? 'system' : 'georgia'}"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>`,
    });
  });
  return { writes, views, unexpected };
}

for (const theme of ['dark', 'light'])
  test(`operator reacts to an agent message from its menu (${theme})`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const api = await serve(page, theme);
    await page.setViewportSize({
      width: info.project.name.startsWith('mobile') ? 320 : 1280,
      height: 844,
    });
    await page.goto('/');
    const agent = page.getByLabel('Message from Mitzo', { exact: true });
    const actions = agent.getByRole('button', { name: /^Message actions/ });
    await actions.click();
    await expect(page.getByRole('menuitem', { name: 'Reply' })).toBeFocused();
    const levels = page.getByRole('group', { name: 'React to this message' });
    // Measure after the open motion; its scale leaves sub-pixel sizes mid-flight.
    await expectMotionSettled(page.locator('.message-actions-menu'));
    for (const label of ['Very good', 'Good', "Don't like it", 'Very bad'])
      await expectTapTargetHeight(levels.getByRole('button', { name: label, exact: true }));
    await page.screenshot({ path: info.outputPath(`message-reactions-menu-${theme}.png`) });

    await levels.getByRole('button', { name: 'Very bad', exact: true }).click();
    await page.getByRole('button', { name: 'Wrong', exact: true }).click();
    await page.getByLabel('Why (optional, one line)').fill('ignored the stacking order');
    await page.screenshot({ path: info.outputPath(`message-reactions-details-${theme}.png`) });
    await page.getByRole('button', { name: 'Save details' }).click();
    await expect.poll(() => api.writes.length).toBe(2);
    expect(api.writes).toEqual([
      expect.objectContaining({ level: -2 }),
      expect.objectContaining({ level: -2, tags: ['wrong'], why: 'ignored the stacking order' }),
    ]);

    await page.keyboard.press('Escape');
    await expect(
      agent.getByRole('button', { name: 'Message actions, reacted Very bad' }),
    ).toBeVisible();
    await page.screenshot({ path: info.outputPath(`message-reactions-badge-${theme}.png`) });

    // Unreacted user messages keep the plain menu; the first view is recorded once.
    await expect.poll(() => api.views, { timeout: 10_000 }).toEqual([['a1']]);
    expect(api.unexpected).toEqual([]);
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });

test('an unreadable chat shows reactions as unavailable, not empty', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await serve(page, 'light', 503);
  await page.setViewportSize({
    width: info.project.name.startsWith('mobile') ? 320 : 1280,
    height: 844,
  });
  await page.goto('/');
  await page
    .getByLabel('Message from Mitzo', { exact: true })
    .getByRole('button', { name: 'Message actions' })
    .click();
  await expect(page.getByText('Reactions unavailable.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Very good' })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Reply' })).toBeFocused();
  await page.screenshot({ path: info.outputPath('message-reactions-unavailable-light.png') });
  expect(errors).toEqual([]);
});
