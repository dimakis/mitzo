import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { expectMotionSettled } from '../support/motion-settled';

const output = build({
  entryPoints: [resolve('tests/fixtures/message-text-selection.tsx')],
  bundle: true,
  external: ['/*.png', '/*.svg'],
  format: 'esm',
  write: false,
  outfile: '/tmp/mitzo-message-selection.js',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  alias: { '@mitzo/protocol': resolve('packages/protocol/src/index.ts') },
});

for (const theme of ['dark', 'light']) {
  test(`message selection stays native with reachable actions (${theme})`, async ({
    page,
  }, info) => {
    const files = (await output).outputFiles!;
    await page.route('**/*', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/')
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html data-theme="${theme}" data-accent="${theme === 'dark' ? 'mint' : 'teal'}" data-font="${theme === 'dark' ? 'system' : 'georgia'}"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>`,
        });
      const file = files.find((file) => path.endsWith(file.path.endsWith('.css') ? '.css' : '.js'));
      return file
        ? route.fulfill({
            contentType: file.path.endsWith('.css') ? 'text/css' : 'text/javascript',
            body: file.text,
          })
        : route.abort();
    });
    await page.setViewportSize({
      width: info.project.name.startsWith('mobile') ? 320 : 1280,
      height: 844,
    });
    await page.emulateMedia({ reducedMotion: theme === 'light' ? 'reduce' : 'no-preference' });
    await page.goto('/');
    if (theme === 'light') {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '20px';
      });
    }
    const footers = page.locator('.msg-bubble-footer');
    await expect(footers).toHaveCount(2);
    const sizes = () =>
      footers.evaluateAll((nodes) =>
        nodes.map((node) => {
          const rect = node.getBoundingClientRect();
          return { width: rect.width, height: rect.height };
        }),
      );
    const beforeActions = await sizes();
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-enable-message-actions')));
    await expect(page.getByRole('button', { name: 'Message actions', exact: true })).toHaveCount(2);
    expect(await sizes()).toEqual(beforeActions);
    for (const role of ['user', 'assistant']) {
      const message = page.getByLabel(`Message from ${role === 'user' ? 'you' : 'Mitzo'}`, {
        exact: true,
      });
      const text = message.locator(
        role === 'user' ? '.msg-bubble-content' : '.msg-bubble-markdown p',
      );
      const footerFits = await message.locator('.msg-bubble-footer').evaluate((footer) => {
        const bubble = footer.closest('.msg-bubble')!.getBoundingClientRect();
        return Array.from(footer.querySelectorAll('time,button')).every((control) => {
          const rect = control.getBoundingClientRect();
          return rect.left >= bubble.left && rect.right <= bubble.right;
        });
      });
      expect(footerFits).toBe(true);
      await text.dispatchEvent('pointerdown', {
        pointerType: 'touch',
        button: 0,
        clientX: 20,
        clientY: 20,
      });
      await page.waitForTimeout(600);
      await expect(page.getByRole('menu')).toHaveCount(0);
      const selection = await text.evaluate((el) => {
        const range = document.createRange();
        range.setStart(el.firstChild!, 0);
        range.setEnd(el.firstChild!, 6);
        const selected = window.getSelection()!;
        selected.removeAllRanges();
        selected.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        el.dispatchEvent(event);
        return { text: selected.toString(), prevented: event.defaultPrevented };
      });
      expect(selection.text).toHaveLength(6);
      expect(selection.prevented).toBe(false);
      await text.dispatchEvent('pointerup', { pointerType: 'touch', clientX: 120, clientY: 20 });
      await expect(page.getByLabel('Replies', { exact: true })).toHaveText('0');
      await expect(page.getByRole('menu')).toHaveCount(0);
      await page.evaluate(() => window.getSelection()!.removeAllRanges());
      const actions = message.getByRole('button', { name: 'Message actions', exact: true });
      await expectMotionSettled(actions);
      const box = await actions.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      await actions.click();
      await expect(page.getByRole('menuitem', { name: 'Reply', exact: true })).toBeFocused();
      await page.screenshot({ path: info.outputPath(`message-actions-${role}-${theme}.png`) });
      await page.keyboard.press('Escape');
      await expect(actions).toBeFocused();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}
