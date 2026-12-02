import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { chatStorageBootstrap } from '../support/chat-storage-bootstrap';
import {
  sharedConversationView,
  sharedReply,
} from '../fixtures/symposium-shared-conversation-data';
import { expectMotionSettled } from '../support/motion-settled';

// Production ordinary composition; only auth/HTTP/external membership boundaries
// are deterministic fixtures. Actual application admission is slice 3's matrix.
const bundle = build({
  entryPoints: [resolve('tests/fixtures/symposium-ordinary-surface.tsx')],
  plugins: [chatStorageBootstrap()],
  bundle: true,
  write: false,
  outfile: '/tmp/mitzo-ordinary-surface.js',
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

for (const theme of ['dark', 'light'])
  test(`ordinary shared surface keeps one history and composer (${theme})`, async ({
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
    let sends = 0;
    let membershipUnavailable = false;
    let finishMembershipRefresh!: () => void;
    const membershipRefresh = new Promise<void>((resolve) => {
      finishMembershipRefresh = resolve;
    });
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
        if (membershipUnavailable) {
          await membershipRefresh;
          return route.fulfill({ status: 503, json: { error: 'Membership unavailable' } });
        }
        return route.fulfill({ json: view });
      }
      if (path.endsWith('/context'))
        return route.fulfill({
          json: {
            sessionId: decodeURIComponent(path.split('/').at(-2)!),
            contextUsage: {
              used: 5000,
              measuredAt: 1794821400000,
              limits: {
                model: 'offline-fixture',
                source: 'runtime',
                contextWindow: 200000,
                stale: false,
              },
            },
          },
        });
      if (path.endsWith('/progress'))
        return route.fulfill({
          json: {
            collaborationId: view.collaborationId,
            membershipRevision: view.membershipRevision,
            replies: [],
            refusals: [],
          },
        });
      if (path.includes('/recipients/'))
        return route.fulfill({
          json: {
            collaborationId: view.collaborationId,
            sessionId: path.split('/').at(-1),
            membershipRevision: view.membershipRevision,
            policySequence: view.policySequence,
            ready: true,
            reason: null,
          },
        });
      if (path.endsWith('/symposium/status')) {
        // Retain a qualification gap on resize, without replacing the input.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return route.fulfill({ json: { sessionId: 'architect', config: null, seats: [] } });
      }
      if (path.endsWith('/messages')) {
        sends++;
        return route.fulfill({ status: 503, json: { error: 'Original request needs checking' } });
      }
      if (path.startsWith('/api/')) return route.fulfill({ json: [] });
      const file = files.find((file) => path.endsWith(file.path.endsWith('.css') ? '.css' : '.js'));
      if (file)
        return route.fulfill({
          body: file.text,
          contentType: file.path.endsWith('.css') ? 'text/css' : 'text/javascript',
        });
      if (path !== '/') return route.abort();
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html data-theme="${theme}" data-accent="${theme === 'dark' ? 'mint' : 'teal'}" data-font="${theme === 'light' ? 'georgia' : 'system'}"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><style>html,body,#root{margin:0;height:100%;overflow:hidden}</style><div id="root"></div><script src="/fixture.js"></script></html>`,
      });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const input = page.getByRole('textbox', { name: 'Message Mitzo' });
    const wheel = page.getByRole('button', { name: 'Token usage', exact: true });
    const mic = page.getByRole('button', { name: 'Record voice message' });
    for (const control of [wheel, mic]) {
      await expect(control).toBeVisible();
      await control.evaluate((node) => {
        (node as HTMLElement).dataset.retained = 'original';
      });
    }
    await expect(input).toHaveValue('Ordinary unsent draft');
    await input.fill('Draft retained through joining and resizing');
    await input.evaluate((node) => {
      (node as HTMLElement).dataset.retained = 'original';
    });
    await page.getByRole('button', { name: 'Join reviewer externally' }).click();
    await expect(page.getByRole('button', { name: 'Choose who replies' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Choose who replies' })).toHaveText('@');
    const recipients = page.getByRole('group', { name: 'Reply recipients' });
    await expect(page.getByRole('button', { name: 'Choose who replies' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(recipients.getByRole('button', { name: 'Reviewer', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Choose who replies' }).click();
    await expect(
      recipients.getByRole('button', { name: 'Architect', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(recipients.getByRole('button', { name: 'Reviewer', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Choose who replies' }).click();
    await input.fill('Draft retained through joining and resizing');
    await expect(wheel).toHaveAttribute('title', 'Context usage for each agent');
    await wheel.click();
    const contexts = page.getByRole('dialog', { name: 'Context by agent' });
    await expect(contexts.getByText('Architect', { exact: true })).toBeVisible();
    await expect(contexts.getByText('Reviewer', { exact: true })).toBeVisible();
    await expect(contexts.getByRole('meter')).toHaveCount(2);
    await page.keyboard.press('Escape');
    // The approved per-agent wheel replaces the ordinary single-agent usage
    // owner at joining. Its own DOM identity must survive later layout changes.
    await wheel.evaluate((node) => {
      (node as HTMLElement).dataset.retained = 'shared';
    });
    await expect(input).toHaveAttribute('data-retained', 'original');
    await expect(page.locator('.chat-messages')).toHaveCount(1);
    await expect(page.getByText('Ordinary history before joining')).toHaveCount(1);
    await expect(page.getByText(sharedReply.text)).toHaveCount(1);
    for (const width of [320, 1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(input).toHaveAttribute('data-retained', 'original');
      await expect(input).toHaveValue('Draft retained through joining and resizing');
      await expect(wheel).toBeVisible();
      await expect(wheel).toHaveAttribute('data-retained', 'shared');
      await expect(mic).toBeVisible();
      await expect(mic).toHaveAttribute('data-retained', 'original');
      await expect(page.locator('.chat-messages')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Choose who replies' })).toBeVisible();
      await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
      const heading = page.locator('.workspace-controls-heading');
      await heading.screenshot({
        path: info.outputPath(`ordinary-header-large-${width}-${theme}.png`),
      });
      const identity = heading.getByText('Symposium · 2 agents', { exact: true });
      await expect(identity).toBeVisible();
      // Enlarged text wraps the label; it must never clip the agent count.
      expect(await identity.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
        true,
      );
      const agents = heading.getByRole('button', { name: /Agents,/ });
      await agents.click();
      await expect(page.getByRole('dialog', { name: 'Agents', exact: true })).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(agents).toBeFocused();
      for (const action of await heading.getByRole('button').all()) {
        await expectMotionSettled(action);
        const bounds = (await action.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
        expect(bounds.width).toBeGreaterThanOrEqual(44);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
      }
      await expect(input).toBeInViewport();
      await expect(input).toHaveAttribute('data-retained', 'original');
      await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
    }
    await page.getByRole('button', { name: 'Load long history' }).click();
    const transcript = page.locator('.chat-messages');
    const readingPosition = await transcript.evaluate((node) => {
      const range = node.scrollHeight - node.clientHeight;
      if (range < 400) throw Error('Long-history fixture must have a real scrolling transcript');
      node.scrollTop = Math.min(160, range / 3);
      node.dispatchEvent(new Event('scroll'));
      return node.scrollTop;
    });
    await input.fill('');
    await input.pressSequentially('Draft retained through joining and resizing', { delay: 10 });
    expect(await transcript.evaluate((node) => node.scrollTop)).toBeCloseTo(readingPosition, 0);
    await expect(input).toHaveAttribute('data-retained', 'original');
    await page.getByRole('button', { name: 'Toggle source running' }).click();
    await expect(input).toHaveAttribute('data-retained', 'original');
    await expect(wheel).toHaveAttribute('data-retained', 'shared');
    await expect(mic).toHaveAttribute('data-retained', 'original');
    await expect(page.getByRole('button', { name: 'Choose who replies' })).toBeVisible();
    await page.getByRole('button', { name: 'Choose who replies' }).click();
    await expect(page.getByRole('group', { name: 'Who replies to this prompt' })).toHaveCount(0);
    await expect(input).toHaveValue('Draft retained through joining and resizing @');
    await recipients.getByRole('button', { name: 'Architect', exact: true }).click();
    await expect(
      recipients.getByRole('button', { name: 'Architect', exact: true }),
    ).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`ordinary-${theme}.png`), fullPage: true });
    expect(sends).toBe(0);
    expect(errors).toEqual([]);

    // Reopening retains canonical membership while the projection loads or fails.
    // Check rendered visibility, not just DOM presence: phone CSS used to hide
    // the qualification while leaving the retained count looking current.
    membershipUnavailable = true;
    await page.reload();
    for (const state of [
      'Agent membership is refreshing',
      'Agent membership could not be refreshed',
    ]) {
      const heading = page.locator('.workspace-controls-heading');
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
        const identity = heading.getByText('Symposium · 2 agents', { exact: true });
        await expect(identity).toBeVisible();
        expect(await identity.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
          true,
        );
        await expect(heading.getByLabel(state, { exact: true })).toBeVisible();
        for (const action of await heading.getByRole('button').all()) {
          await expectMotionSettled(action);
          const bounds = (await action.boundingBox())!;
          expect(bounds.x).toBeGreaterThanOrEqual(0);
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
          expect(bounds.width).toBeGreaterThanOrEqual(44);
          expect(bounds.height).toBeGreaterThanOrEqual(44);
        }
        await heading.screenshot({
          path: info.outputPath(`membership-${state}-${width}-${theme}.png`),
        });
      }
      finishMembershipRefresh();
    }
  });
