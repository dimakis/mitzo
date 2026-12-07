import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';

// A long transcript in a short phone column: every transcript item keeps its
// full height and the list scrolls. A squeezed incoming agent message let its
// body overdraw its own "Delivered to agent" footer (Deploy 5, iPhone).
const output = build({
  entryPoints: [resolve('tests/fixtures/transcript-squeeze.tsx')],
  bundle: true,
  external: ['/*.png', '/*.svg'],
  format: 'esm',
  write: false,
  outfile: '/tmp/mitzo-transcript-squeeze.js',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
});

test('a long agent message keeps its height in a short phone transcript', async ({
  page,
}, info) => {
  const files = (await output).outputFiles!;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/fixture.js')
      return route.fulfill({
        contentType: 'text/javascript',
        body: files.find((file) => file.path.endsWith('.js'))!.text,
      });
    if (path === '/fixture.css')
      return route.fulfill({
        contentType: 'text/css',
        body: files.find((file) => file.path.endsWith('.css'))!.text,
      });
    if (path !== '/') return route.fulfill({ status: 404, body: '' });
    // The phone chat page: a fixed-height column whose transcript scrolls
    // above the composer (ChatView's .chat-page in miniature).
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html data-theme="dark" data-accent="mint" data-font="system"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><style>.fixture-chat-column{position:fixed;inset:0;display:flex;flex-direction:column}.fixture-composer{flex-shrink:0;min-height:120px}</style><div id="root"></div><script type="module" src="/fixture.js"></script></html>`,
    });
  });
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto('/');
  const card = page.getByRole('article', { name: 'Agent message received' });
  await expect(card.getByRole('status')).toHaveText('Delivered to agent');
  await card.scrollIntoViewIfNeeded();

  const geometry = await card.evaluate((element) => {
    const body = element.querySelector('.msg-bubble-content')!;
    const footer = element.querySelector('.agent-message-footer')!;
    const list = element.closest('.chat-messages')!;
    return {
      cardShrink: getComputedStyle(element).flexShrink,
      cardHeight: element.getBoundingClientRect().height,
      cardContent: element.scrollHeight,
      bodyHeight: body.getBoundingClientRect().height,
      bodyContent: body.scrollHeight,
      bodyBottom: body.getBoundingClientRect().bottom,
      footerTop: footer.getBoundingClientRect().top,
      listScrolls: list.scrollHeight > list.clientHeight,
    };
  });
  // The transcript is longer than the column, so it scrolls rather than squeezes.
  expect(geometry.listScrolls).toBe(true);
  expect(geometry.cardShrink).toBe('0');
  expect(geometry.cardHeight).toBeGreaterThanOrEqual(geometry.cardContent - 1);
  expect(geometry.bodyHeight).toBeGreaterThanOrEqual(geometry.bodyContent - 1);
  // The body ends before its delivery footer begins.
  expect(geometry.bodyBottom).toBeLessThanOrEqual(geometry.footerTop + 1);
  expect(errors).toEqual([]);
  await page.screenshot({ path: info.outputPath('transcript-squeeze-agent-message.png') });
});
