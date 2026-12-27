import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { installOfflineEventSource } from '../support/offline-event-source';

// The compiled app, because the failure lives between a real document, its
// router and the browser's own IndexedDB locks.
const text = (messageId: string, role: 'user' | 'assistant', content: string) => ({
  messageId,
  role,
  blocks: [{ blockId: `${messageId}-text`, blockType: 'text', content }],
});
const transcripts: Record<string, unknown[]> = {
  seat: [text('seat-reply', 'assistant', 'Ask the [disk worker](/chat/worker) about this.')],
  // A user message: settling it reads the saved launch records.
  worker: [
    text('worker-prompt', 'user', 'Check the disk.'),
    text('worker-reply', 'assistant', 'The disk is fine.'),
  ],
};

async function serveApp(page: Page) {
  const documents: string[] = [];
  const reads: { read: string; code: string }[] = [];
  await installOfflineEventSource(page, { connectionId: 'chat-links' });
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== 'mitzo-ui.test') return route.abort();
    const path = url.pathname;
    if (path === '/api/telemetry/client/events') {
      const event = request.postDataJSON();
      if (event.kind === 'read_failed') reads.push(event);
      return route.fulfill({ status: 204, body: '' });
    }
    if (path.startsWith('/api/')) {
      const messages = /^\/api\/sessions\/([a-z]+)\/messages$/.exec(path)?.[1];
      const fixtures: Record<string, unknown> = {
        '/api/auth/check': { authenticated: true },
        '/api/config': { quickActions: [], models: [], mcpServers: [] },
        '/api/accounts': [],
        '/api/sessions': [],
        '/api/home/briefing-chats': [],
        '/api/notifications': { items: [], needsYou: 0, unread: 0, total: 0, hasMore: false },
        '/api/service-health': { services: [], checkedAt: 1 },
      };
      if (messages)
        return route.fulfill({
          json: { messages: transcripts[messages], current: null, cursor: 5 },
        });
      const chat = /^\/api\/sessions\/([a-z]+)\/symposium\/status$/.exec(path)?.[1];
      if (chat) return route.fulfill({ json: { sessionId: chat, config: null, seats: [] } });
      if (path.endsWith('/meta')) return route.fulfill({ json: { sessionType: 'chat' } });
      return route.fulfill({ json: fixtures[path] ?? {} });
    }
    if (request.isNavigationRequest()) documents.push(path);
    const root = resolve('frontend/dist');
    const file = resolve(root, extname(path) ? path.slice(1) : 'index.html');
    if (!file.startsWith(root + '/')) return route.abort();
    const mime: Record<string, string> = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.woff2': 'font/woff2',
    };
    try {
      return route.fulfill({
        body: await readFile(file),
        contentType: mime[extname(file)] ?? 'application/octet-stream',
      });
    } catch {
      return route.fulfill({ status: 404, body: 'Missing offline asset' });
    }
  });
  return { documents, reads };
}

test('a chat link in a message opens that chat without reloading the app', async ({ page }) => {
  const { documents } = await serveApp(page);
  await page.goto('/chat/seat');
  await page.getByRole('link', { name: 'disk worker' }).click();
  await expect(page.getByText('The disk is fine.', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/chat\/worker$/);
  expect(documents).toEqual(['/chat/seat']);
  await page.goBack();
  await expect(page.getByRole('link', { name: 'disk worker' })).toBeVisible();
  expect(documents).toEqual(['/chat/seat']);
});

test('chats open while another page holds chat storage, and recover once it is released', async ({
  page,
  context,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit', 'One browser: it waits a real 15 s bound');
  // Startup waits its full 15 s storage bound before opening without it.
  test.setTimeout(90_000);
  const holder = await context.newPage();
  await holder.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Left page</title>' }),
  );
  await holder.goto('/left-page');
  // A left page whose readwrite transaction never finishes.
  await holder.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('mitzo-chat-payloads', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('payloads');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const state = window as unknown as { released: boolean };
    state.released = false;
    const store = db.transaction('payloads', 'readwrite').objectStore('payloads');
    const hold = () => {
      if (!state.released) store.get('held').onsuccess = hold;
    };
    hold();
  });

  const { reads } = await serveApp(page);
  await page.goto('/chat/worker');
  await expect(page.getByText('The disk is fine.', { exact: true })).toBeVisible({
    timeout: 40_000,
  });
  await expect(page.getByText('Could not restore this conversation. Please retry.')).toHaveCount(0);
  expect(reads).toContainEqual(
    expect.objectContaining({ read: 'chat_storage', code: 'chat_storage_read_timeout' }),
  );

  const composer = page.locator('.chat-input textarea').first();
  await composer.fill('Typed while storage was down');
  await holder.evaluate(() => {
    (window as unknown as { released: boolean }).released = true;
  });
  // No reload: the open page saves the draft by itself.
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            new Promise<string>((resolve, reject) => {
              const request = indexedDB.open('mitzo-chat-payloads', 1);
              request.onerror = () => reject(request.error);
              request.onsuccess = () => {
                const db = request.result;
                const all = db.transaction('payloads').objectStore('payloads').getAll();
                all.onsuccess = () => {
                  db.close();
                  resolve(JSON.stringify(all.result));
                };
                all.onerror = () => reject(all.error);
              };
            }),
        ),
      { timeout: 40_000 },
    )
    .toContain('Typed while storage was down');
  await expect(composer).toHaveValue('Typed while storage was down');
});
