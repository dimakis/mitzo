import { expect, test, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import {
  PR_FIXTURE_HEAD,
  prProjectionFixture,
  prWatchAuthorityFixture,
} from '../../frontend/src/test-utils/pr-watch-fixture';

/**
 * One journey per viewport covers the v006 flows that need a real browser:
 * header badge and accessible name, the Links & access section, the PR page's
 * independent controls, an uncertain change surviving reload, and a permission
 * failure that must not render as healthy. Variants live in unit tests.
 */
const bundle = build({
  entryPoints: [resolve('tests/fixtures/pr-watch.tsx')],
  bundle: true,
  write: false,
  format: 'esm',
  outfile: '/tmp/mitzo-pr-watch.js',
  jsx: 'automatic',
  minify: true,
  external: ['/*.png', '/*.svg'],
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  alias: {
    '@mitzo/protocol': resolve('packages/protocol/src/index.ts'),
    '@mitzo/client': resolve('packages/client/src/index.ts'),
  },
});

// Collected by CI's "Retain PR Watch visual evidence" step.
const SHOTS = 'test-results/offline/pr-watch-evidence';

async function serve(page: Page, theme: string) {
  const files = (await bundle).outputFiles!;
  const now = Date.now();
  const ready = prProjectionFixture({ now, pr: 1432 });
  // The evidence a real gate-ready dimakis/mitzo head publishes (recorded #1529:
  // 34 check runs, Centaur merge verdict and final LGTM, no threads).
  Object.assign(ready.snapshot!, {
    verdict: 'merge',
    centaurIssues: 0,
    mergeable: true,
    checks: { total: 34, passed: 34, failed: 0, pending: 0 },
    gate: 'success',
    threads: 0,
  });
  const failing = prProjectionFixture({
    now,
    pr: 1447,
    id: '6c1e8d2f-3a4b-4c5d-9e0f-1a2b3c4d5e6f',
    title: 'Share authenticated REST quota and retain replay-safe reservations',
    ci: 'failed',
  });
  failing.events = [
    {
      version: 1,
      id: 'evt-1',
      subscriptionId: failing.subscription.id,
      headSha: PR_FIXTURE_HEAD,
      generation: 2,
      evidenceDigest: 'f'.repeat(64),
      observedAt: now - 120_000,
      disposition: 'actionable',
      kind: 'ci_failure',
      sourceIds: ['job-1'],
      summary: 'unit (ubuntu) failed: quota reservation replay',
      references: [
        { kind: 'job', id: 'job-1', url: 'https://github.com/dimakis/mitzo/actions/runs/1/job/2' },
      ],
      truncated: false,
    },
  ];
  const coverageId = '0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b';
  const state = {
    projections: [ready, failing],
    readStatus: 200,
    abortWrites: false,
    posts: [] as { path: string; body: Record<string, unknown> }[],
    // A repository the chat created and pushed to, outside the connection scope.
    coverage: [
      {
        version: 1,
        id: coverageId,
        repository: 'dimakis/mitzo-core',
        conversationId: 'chat-1',
        conversationTitle: 'PR monitoring chat',
        headSha: PR_FIXTURE_HEAD,
        connectionId: 'connection-1',
        connectionRevision: 3,
        connectionLabel: 'GitHub read-only',
        connectionIdentity: 'dimakis',
        state: 'pending',
        failure: null,
        requestedAt: now - 60_000,
        expiresAt: now + 86_400_000,
        decidedAt: null as number | null,
      },
    ],
    coveragePosts: [] as string[],
  };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/fixture.js')
      return route.fulfill({
        contentType: 'text/javascript',
        body: files.find((f) => f.path.endsWith('.js'))!.text,
      });
    if (path === '/fixture.css')
      return route.fulfill({
        contentType: 'text/css',
        body: files.find((f) => f.path.endsWith('.css'))?.text ?? '',
      });
    if (path.startsWith('/api/')) {
      if (path === '/api/pr-monitor/coverage')
        return route.fulfill({ json: { observedAt: Date.now(), requests: state.coverage } });
      if (path.startsWith('/api/pr-monitor/coverage/') && request.method() === 'POST') {
        state.coveragePosts.push(path);
        const card = state.coverage.find((c) => path.includes(c.id))!;
        card.state = path.endsWith('/approve') ? 'approved' : 'declined';
        card.decidedAt = Date.now();
        return route.fulfill({ json: { request: card } });
      }
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        state.posts.push({ path, body });
        if (path.endsWith('/reauthorize'))
          return route.fulfill({ json: { csrf: 'offline-proof', expiresAt: Date.now() + 60_000 } });
        if (state.abortWrites) return route.abort('failed');
        const subscriptionId = path.split('/')[6];
        const p = state.projections.find((x) => x.subscription.id === subscriptionId)!;
        const revoke = path.endsWith('/revoke');
        const authority = prWatchAuthorityFixture(p, revoke);
        p.subscription.watch = {
          id: authority.id,
          revision: authority.revision,
          expiresAt: authority.expiresAt,
        };
        p.subscription.lifecycle = revoke ? 'paused' : 'watching';
        p.watchRevokedAt = revoke ? Date.now() : null;
        p.subscription.revision++;
        return route.fulfill({ status: revoke ? 200 : 201, json: authority });
      }
      if (path === '/api/sessions/chat-1/access-grants/pr-monitor')
        return state.readStatus === 200
          ? route.fulfill({
              json: {
                executionAvailable: true,
                executionDigest: 'd'.repeat(64),
                subscriptions: state.projections,
              },
            })
          : route.fulfill({
              status: state.readStatus,
              json: { error: 'Recent reauthorization required' },
            });
      if (path === '/api/pr-monitor')
        return route.fulfill({
          json: {
            observedAt: Date.now(),
            truncated: false,
            items: state.projections.map((projection) => ({
              conversationId: 'chat-1',
              conversationTitle: 'PR monitoring chat',
              projection,
            })),
          },
        });
      if (path === '/api/sessions/chat-1/access')
        return route.fulfill({
          json: { sessionId: 'chat-1', state: 'unknown', observedAt: Date.now() },
        });
      if (path === '/api/connections') return route.fulfill({ json: { connections: [] } });
      return route.fulfill({ status: 404, json: { error: 'not in fixture' } });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html data-theme="${theme}" data-accent="${theme === 'dark' ? 'mint' : 'teal'}" data-font="${theme === 'dark' ? 'system' : 'georgia'}"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>`,
    });
  });
  return state;
}

for (const theme of ['dark', 'light'])
  test(`PR Watch: Links & access, PR page controls and recovery (${theme})`, async ({
    page,
  }, info) => {
    // Phone coverage runs on mobile-webkit; a second mobile engine adds no distinct flow.
    test.skip(info.project.name === 'mobile-chromium', 'covered by mobile-webkit');
    const mobile = info.project.name.startsWith('mobile');
    const shot = (name: string) =>
      page.screenshot({
        path: `${SHOTS}/pr-watch-${info.project.name}-${theme}-${name}.png`,
        fullPage: true,
      });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const state = await serve(page, theme);
    await page.goto('/');

    // Session details (v008): evidence rows only, with refresh and a route to manage.
    await page.getByRole('link', { name: 'Session details' }).click();
    const details = page.getByRole('region', { name: 'Pull requests' });
    await expect(details).toContainText('Observed head');
    await expect(details).toContainText(PR_FIXTURE_HEAD.slice(0, 7));
    await expect(details).toContainText('Next refresh');
    await expect(details.getByRole('button', { name: 'Refresh PR status' })).toBeEnabled();
    await expect(details.getByRole('link', { name: /Manage in Links & access/ })).toBeVisible();
    await expect(details.getByRole('switch')).toHaveCount(0);
    await shot('session-details');
    await page.getByRole('link', { name: 'Back to chat' }).click();

    // Header badge: most urgent dot plus an accessible count of PRs needing you.
    const trigger = page.getByRole('button', {
      name: 'Links & access, 2 watched pull requests, 1 needs you',
    });
    await expect(trigger).toBeVisible();
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Links & access' });
    const section = dialog.getByRole('region', { name: 'Pull requests' });
    await expect(section.getByRole('link', { name: /dimakis\/mitzo#1447/ })).toContainText(
      'Failing',
    );
    await expect(section.getByRole('link', { name: /dimakis\/mitzo#1432/ })).toContainText(
      'Ready for your merge decision.',
    );
    // The chat pushed to a repository the read-only connection omits: one card.
    await expect(section.getByRole('heading', { name: 'Watch dimakis/mitzo-core?' })).toBeVisible();
    await expect(section).toContainText('read-only GitHub connection “GitHub read-only”');
    await shot('links-access');

    // Stop watching from the row uses the inline confirm and only the Watch revoke.
    await section.getByRole('button', { name: 'Stop watching dimakis/mitzo#1447' }).click();
    await expect(section).toContainText('The PR, its owner and the merge gate are unaffected.');
    await section.getByRole('button', { name: 'Stop watching', exact: true }).click();
    await expect(
      section
        .getByRole('status')
        .filter({ hasText: 'Stop watching dimakis/mitzo#1447: confirmed' }),
    ).toBeVisible();
    expect(state.posts.map((p) => p.path)).toEqual([
      `/api/sessions/chat-1/access-grants/pr-watch/${state.projections[1].subscription.id}/revoke`,
    ]);
    await dialog.getByRole('button', { name: /close/i }).first().click();

    // All pull requests: More on phone, the right-panel section on desktop.
    if (mobile) {
      await page.getByRole('link', { name: 'More' }).click();
      await page.getByRole('link', { name: 'Pull requests' }).click();
    } else {
      const panel = page.getByRole('complementary', { name: 'Command center' });
      await expect(panel.getByRole('link', { name: /dimakis\/mitzo#1432/ })).toBeVisible();
      await panel.getByRole('link', { name: 'All pull requests' }).click();
    }
    await expect(page.getByRole('heading', { name: 'Pull requests', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Needs you' })).toContainText('#1432');
    const approvals = page.getByRole('region', {
      name: 'Repositories waiting for Watch approval',
    });
    await expect(approvals).toContainText('From PR monitoring chat');
    await shot('all-pull-requests');
    // One approval, with the same identity step-up as Connections: the card
    // leaves once the server confirms it.
    await approvals.getByRole('button', { name: 'Watch repository' }).click();
    await approvals.getByLabel('Passphrase').fill('offline-passphrase');
    await shot('watch-approval-identity');
    await approvals.getByRole('button', { name: 'Confirm and add' }).click();
    await expect(approvals).toHaveCount(0);
    expect(state.posts.at(-1)?.path).toBe('/api/connections/reauthorize');
    expect(state.coveragePosts).toEqual([
      '/api/pr-monitor/coverage/0b6f2a1e-4c3d-4e5f-8a9b-1c2d3e4f5a6b/approve',
    ]);

    // PR page: exact head, refresh, CI/review/merge and three independent controls.
    await page.getByRole('link', { name: /dimakis\/mitzo#1432/ }).click();
    const card = page.getByRole('region', { name: /dimakis\/mitzo#1432/ });
    await expect(card.locator('code')).toHaveText(PR_FIXTURE_HEAD.slice(0, 7));
    await expect(card).toContainText('Current · last successful refresh 1 min ago');
    await expect(card).toContainText('All 34 checks passed');
    await expect(card).toContainText('Centaur: LGTM, no issues found');
    await expect(card).toContainText('Centaur final LGTM: success');
    await expect(card).toContainText('No review threads opened on this head (resolution not read)');
    await expect(card).toContainText('Gate-ready for this head');
    // Watch shows its state as text and names its action: a state-labelled
    // switch ("On") was read as "turn on" and stopped an expired Watch.
    const watchControl = card.getByRole('group', { name: 'Watch' });
    const watch = watchControl.getByRole('button', { name: 'Stop watching' });
    const autoFix = card.getByRole('switch', { name: 'Auto-fix flakes' });
    const merge = card.getByRole('switch', { name: 'Merge when ready' });
    await expect(watchControl).toContainText('On');
    await expect(card.getByRole('switch', { name: 'Watch' })).toHaveCount(0);
    await expect(autoFix).toBeDisabled();
    await expect(autoFix).toHaveAttribute('aria-checked', 'false');
    await expect(merge).toBeDisabled();
    await expect(merge).toHaveAccessibleDescription(/landing authorization/);
    await shot('pr-page');

    // v008: the card toggle stops in one tap. An unanswered stop is uncertain,
    // never success, and the other controls do not move.
    state.abortWrites = true;
    await watch.focus();
    await page.keyboard.press('Enter');
    await expect(card).toContainText('Stop watching dimakis/mitzo#1432: not confirmed');
    // An unconfirmed change never locks the control (Centaur CEN-67147556018E).
    await expect(watch).toBeEnabled();
    await expect(autoFix).toHaveAttribute('aria-checked', 'false');
    await expect(merge).toHaveAttribute('aria-checked', 'false');
    const firstRequest = state.posts.at(-1)!.body.requestId;

    // Reload: the operation is restored and retried with the same request ID.
    await page.reload();
    await page.getByRole('button', { name: /^Links & access/ }).click();
    const restored = page.getByRole('dialog', { name: 'Links & access' });
    await expect(restored).toContainText('Stop watching dimakis/mitzo#1432: not confirmed');
    state.abortWrites = false;
    await restored.getByRole('button', { name: 'Retry same request' }).click();
    await expect(restored).toContainText('Stop watching dimakis/mitzo#1432: confirmed');
    expect(state.posts.at(-1)!.body.requestId).toBe(firstRequest);
    await shot('recovered');

    // A permission failure keeps retained rows but is announced, not shown healthy.
    state.readStatus = 403;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const denied = restored
      .getByRole('alert')
      .filter({ hasText: 'PR status access is unavailable' });
    await expect(denied).toContainText('Earlier status is shown and may be stale.');
    await expect(restored.getByRole('link', { name: /dimakis\/mitzo#1432/ })).toBeVisible();
    await expect(page.locator('.session-access-trigger')).toHaveAttribute(
      'aria-label',
      /pull request status unavailable$/,
    );
    await shot('permission-failure');
    expect(errors).toEqual([]);
  });
