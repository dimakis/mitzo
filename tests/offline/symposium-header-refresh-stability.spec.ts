import { expect, test, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { chatStorageBootstrap } from '../support/chat-storage-bootstrap';
import {
  sharedConversationView,
  sharedReply,
} from '../fixtures/symposium-shared-conversation-data';

// Regression (2 Dec 2026): the "Symposium · 2 agents" header control gained and
// lost a second "Refreshing…" line on every poll, so the whole screen jumped.
// Refresh and stale status must never change the header geometry. Runs on the
// mobile-webkit, mobile-chromium and desktop-chromium offline projects.
const bundle = build({
  entryPoints: [resolve('tests/fixtures/symposium-ordinary-surface.tsx')],
  plugins: [chatStorageBootstrap()],
  bundle: true,
  write: false,
  outfile: '/tmp/mitzo-header-refresh-stability.js',
  jsx: 'automatic',
  minify: true,
  external: [
    '/mitzo-wordmark.png',
    '/openshell-mark.svg',
    '/github-mark.svg',
    '/openai-mark.svg',
    '/claude-mark.svg',
  ],
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  alias: {
    '@mitzo/client': resolve('packages/client/src/index.ts'),
    '@mitzo/client/hooks': resolve('packages/client/src/hooks/index.ts'),
    '@mitzo/protocol': resolve('packages/protocol/src/index.ts'),
  },
});

type Box = { x: number; y: number; width: number; height: number };
async function geometry(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string): Box => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    };
    return {
      heading: box('.workspace-controls-heading'),
      trigger: box('.conversation-participants-trigger'),
      identity: box('.conversation-shared-identity'),
      // The composer may add its own status below; only the header's effect
      // on where the transcript starts is in scope here.
      transcriptTop: box('.chat-messages').y,
    };
  });
}

test('Symposium header keeps its geometry through polling, stale and refreshing states', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const files = (await bundle).outputFiles!;
  const view = sharedConversationView();
  view.messages = [];
  view.participantSessionIds = ['architect'];
  view.policies = view.policies
    .slice(0, 1)
    .map((policy) => ({ ...policy, readsFutureDiscussion: false, repliesByDefault: false }));
  let mode: 'ok' | 'fail' | 'held' = 'ok';
  let release!: () => void;
  let held = new Promise<void>((resolve) => (release = resolve));
  let conversationReads = 0;
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/fixture/join') {
      view.participantSessionIds = ['architect', 'reviewer'];
      view.joinedParticipants = [{ sessionId: 'reviewer', name: 'Reviewer' }];
      view.membershipRevision++;
      view.policies = sharedConversationView()
        .policies.slice(0, 2)
        .map((policy) => ({
          ...policy,
          membershipRevision: view.membershipRevision,
          readsFutureDiscussion: false,
          repliesByDefault: false,
        }));
      view.messages = [sharedReply];
      return route.fulfill({ json: {} });
    }
    if (path.includes('/source-setup'))
      return route.fulfill({
        json: {
          state: 'selected',
          sourceConversationId: 'architect',
          collaboration: {
            version: 1,
            collaborationId: view.collaborationId,
            revision: view.membershipRevision,
            participantSessionIds: view.participantSessionIds,
          },
        },
      });
    if (path.endsWith('/conversation')) {
      conversationReads++;
      if (mode === 'fail')
        return route.fulfill({ status: 503, json: { error: 'Membership unavailable' } });
      if (mode === 'held') await held;
      return route.fulfill({ json: view });
    }
    if (path.endsWith('/progress'))
      return route.fulfill({
        json: {
          collaborationId: view.collaborationId,
          membershipRevision: view.membershipRevision,
          replies: [],
          refusals: [],
        },
      });
    if (path.endsWith('/symposium/status'))
      return route.fulfill({ json: { sessionId: 'architect', config: null, seats: [] } });
    if (path.startsWith('/api/') || path.includes('/recipients/') || path.endsWith('/context'))
      return route.fulfill({ json: [] });
    const file = files.find((file) => path.endsWith(file.path.endsWith('.css') ? '.css' : '.js'));
    if (file)
      return route.fulfill({
        body: file.text,
        contentType: file.path.endsWith('.css') ? 'text/css' : 'text/javascript',
      });
    if (path !== '/') return route.abort();
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html data-theme="dark" data-accent="mint" data-font="system"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><style>html,body,#root{margin:0;height:100%;overflow:hidden}</style><div id="root"></div><script src="/fixture.js"></script></html>`,
    });
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Join reviewer externally' }).click();
  const heading = page.locator('.workspace-controls-heading');
  await expect(heading.getByText('Symposium · 2 agents', { exact: true })).toBeVisible();
  await expect(page.getByText(sharedReply.text)).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Choose who replies' })).toBeVisible();
  await expect(heading.getByLabel('Agent membership is refreshing')).toHaveCount(0);
  // Let joining settle (fonts, composer controls) before taking the baseline.
  let previous = '';
  await expect
    .poll(
      async () => {
        const current = JSON.stringify(await geometry(page));
        const settled = current === previous;
        previous = current;
        return settled;
      },
      { intervals: [300] },
    )
    .toBe(true);
  const baseline = await geometry(page);

  // 1. Idle live polling (1.5 s progress observation) never changes the header.
  const readsBefore = conversationReads;
  const samples: Awaited<ReturnType<typeof geometry>>[] = [];
  for (let i = 0; i < 16; i++) {
    samples.push(await geometry(page));
    await page.waitForTimeout(200);
  }
  expect(conversationReads).toBeGreaterThan(readsBefore);
  for (const sample of samples) expect(sample).toEqual(baseline);
  await expect(heading.getByLabel('Agent membership is refreshing')).toHaveCount(0);
  await heading.screenshot({ path: info.outputPath('header-current.png') });

  // 2. A failing background read shows stale status in the reserved slot.
  mode = 'fail';
  const stale = heading.getByLabel('Agent membership could not be refreshed', { exact: true });
  await expect(stale).toBeVisible();
  expect(await geometry(page)).toEqual(baseline);
  await heading.screenshot({ path: info.outputPath('header-stale.png') });

  // 3. A slow user-initiated refresh shows refreshing status in the same slot.
  mode = 'held';
  await heading.getByRole('button', { name: /Agents,/ }).click();
  const agents = page.getByRole('dialog', { name: 'Agents', exact: true });
  await agents.getByRole('button', { name: 'Refresh agent status' }).first().click();
  await page.keyboard.press('Escape');
  const refreshing = heading.getByLabel('Agent membership is refreshing', { exact: true });
  await expect(refreshing).toBeVisible();
  expect(await geometry(page)).toEqual(baseline);
  await heading.screenshot({ path: info.outputPath('header-refreshing.png') });

  // 4. Completion returns to current without moving anything.
  mode = 'ok';
  release();
  held = new Promise<void>((resolve) => (release = resolve));
  await expect(refreshing).toHaveCount(0);
  await expect(stale).toHaveCount(0);
  expect(await geometry(page)).toEqual(baseline);
  await expect(heading.getByText('Symposium · 2 agents', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
