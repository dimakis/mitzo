import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { expectTapTargetHeight } from '../support/motion-settled';
const bundle = build({
  entryPoints: [resolve('tests/fixtures/symposium-seat-approvals-surface.tsx')],
  bundle: true,
  write: false,
  outfile: '/tmp/mitzo-seat-approvals.js',
  jsx: 'automatic',
  minify: true,
  external: ['/*.svg', '/*.png'],
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  alias: {
    '@mitzo/client': resolve('packages/client/src/index.ts'),
    '@mitzo/client/hooks': resolve('packages/client/src/hooks/index.ts'),
    '@mitzo/protocol': resolve('packages/protocol/src/index.ts'),
  },
});
for (const theme of ['dark', 'light'])
  test(`seat approvals in a shared conversation (${theme})`, async ({ page, isMobile }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const files = (await bundle).outputFiles!;
    await page.routeWebSocket('**/*', (socket) => socket.close());
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'mitzo-ui.test' || route.request().method() !== 'GET')
        return route.abort();
      const file = files.find(
        (file) => url.pathname === (file.path.endsWith('.css') ? '/fixture.css' : '/fixture.js'),
      );
      if (file)
        return route.fulfill({
          body: file.text,
          contentType: file.path.endsWith('.css') ? 'text/css' : 'text/javascript',
        });
      if (url.pathname !== '/') return route.abort();
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html data-theme="${theme}" data-accent="${theme === 'dark' ? 'mint' : 'teal'}" data-font="${theme === 'dark' ? 'system' : 'georgia'}"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><style>main{padding:var(--space-3);max-width:100%}textarea{width:100%}</style><div id="root"></div><script src="/fixture.js"></script></html>`,
      });
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const width of isMobile ? [320, 390] : [1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/');
      const banner = page.getByRole('region', { name: 'Approval required for Reviewer' });
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('Reviewer');
      const rail = page.getByRole('region', { name: 'Conversation status' });
      await expect(rail).toContainText('Reader needs approval in its own chat');
      await expect(rail.getByRole('button', { name: "Open Reader's chat" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      if (isMobile)
        for (const control of [
          banner.getByRole('button', { name: 'Allow Once' }),
          banner.getByRole('button', { name: 'Deny' }),
        ])
          await expectTapTargetHeight(control);
      await page.screenshot({
        path: info.outputPath(`approval-seat-${width}-${theme}.png`),
        fullPage: true,
      });
      await banner.getByRole('button', { name: 'Allow Once' }).click();
      await expect(banner).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: 'Draft' })).toHaveValue('Preserve this draft');
      await page.screenshot({
        path: info.outputPath(`approval-seat-answered-${width}-${theme}.png`),
        fullPage: true,
      });
    }
    expect(errors).toEqual([]);
  });
