import { disabledLocalCapabilities } from '../support/disabled-local-capabilities';
import { readChatStorage } from '../support/persisted-chat-storage';
import { expectMotionSettled, expectTapTargetHeight } from '../support/motion-settled';
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
const mutations: { path: string; body: Record<string, unknown> }[] = [];
test('an opening failure shows its recovery action without a stale connecting label', async ({
  page,
}) => {
  await page.route('**/api/terminals', (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: 'This chat’s workspace is unavailable. Resume the original chat, then retry.',
        code: 'terminal_workspace_unavailable',
        diagnosticId: 'offline-diagnostic',
      },
    }),
  );
  await page.goto('/terminal?sessionId=chat-a');
  await expect(page.getByRole('alert')).toHaveText(
    'This chat’s workspace is unavailable. Resume the original chat, then retry.',
  );
  await page.getByRole('button', { name: 'Show controls' }).click();
  await expect(page.getByRole('button', { name: 'Choose terminal destination' })).toContainText(
    'Unavailable',
  );
  await expect(page.getByText('Connecting…', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Run command' })).toBeDisabled();
});
test.beforeEach(async ({ page }) => {
  mutations.length = 0;
  let preferences = { revision: 0, names: { briefing: 'Minion', terminal: 'Minion' }, pins: [] };
  let planConnected = false;
  let planDisconnected = false;
  let planRevocationPending = false;
  let planAttemptPending = false;
  await page.addInitScript(() => {
    localStorage.setItem('mitzo-theme', 'dark');
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).endsWith('/events') && String(input).includes('/api/terminals/')) {
        return new Response(
          new ReadableStream({
            start(controller) {
              const long = (window as unknown as { terminalLongOutput?: boolean })
                .terminalLongOutput;
              const saved = localStorage.getItem('offline-terminal-history');
              let position = saved === null ? 80 : Number(saved),
                seq = 1;
              const draw = (history: boolean) =>
                '\x1b[?1049h\x1b[H\x1b[2J' +
                Array.from(
                  { length: 20 },
                  (_, i) => `Retained row ${String(position + i + 1).padStart(3, '0')}`,
                ).join('\r\n') +
                (history ? '\r\nHistory view' : '\r\nReady prompt');
              window.addEventListener('offline-terminal-scroll', (event) => {
                if (!long || init?.signal?.aborted) return;
                const lines = (event as CustomEvent<{ lines: number | null }>).detail.lines;
                position = lines === null ? 80 : Math.max(0, Math.min(80, position + lines));
                if (lines === null) localStorage.removeItem('offline-terminal-history');
                else localStorage.setItem('offline-terminal-history', String(position));
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: ' +
                      JSON.stringify({ type: 'output', data: draw(lines !== null), seq: ++seq }) +
                      '\n\n',
                  ),
                );
              });
              controller.enqueue(
                new TextEncoder().encode(
                  'data: ' +
                    JSON.stringify({
                      type: 'snapshot',
                      data: long
                        ? draw(saved !== null)
                        : // tmux puts its client in application cursor/keypad mode, as here.
                          '\x1b[?1h\x1b=~/tools/mitzo\r\n❯ pwd\r\n/Users/operator/tools/mitzo\r\n❯ git status --short\r\n M frontend/src/pages/TerminalView.tsx\r\n❯ ',
                      seq: 1,
                    }) +
                    '\n\n',
                ),
              );
              init?.signal?.addEventListener('abort', () => {
                try {
                  controller.close();
                } catch {
                  // Navigation can close the intercepted stream before abort cleanup.
                }
              });
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return original(input, init);
    };
  });
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await page.route('**/*', async (route) => {
    const request = route.request(),
      url = new URL(request.url());
    if (url.hostname !== 'mitzo-ui.test') return route.abort();
    if (await disabledLocalCapabilities(route, url)) return;
    if (url.pathname.startsWith('/api/')) {
      if (request.method() !== 'GET')
        mutations.push({ path: url.pathname, body: request.postDataJSON() ?? {} });
      if (url.pathname === '/api/home/preferences') {
        if (request.method() === 'PUT') {
          const patch = request.postDataJSON();
          if (patch.revision !== preferences.revision)
            return route.fulfill({ status: 409, json: { error: 'Conflict' } });
          preferences = { ...preferences, names: patch.names, revision: preferences.revision + 1 };
        }
        return route.fulfill({ json: preferences });
      }
      const body = request.method() === 'POST' ? request.postDataJSON() : undefined;
      if (url.pathname.endsWith('/scroll')) {
        await page.evaluate(
          (lines) =>
            window.dispatchEvent(new CustomEvent('offline-terminal-scroll', { detail: { lines } })),
          body.lines,
        );
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/api/terminals/subscriptions')
        return route.fulfill({
          json: {
            enabled: true,
            pendingAttempt: planAttemptPending ? { id: 'attempt-offline', state: 'pending' } : null,
            accounts:
              planConnected || planDisconnected
                ? [
                    {
                      id: 'plan-offline',
                      label: 'Personal ChatGPT',
                      email: 'user@example.test',
                      state: planConnected ? 'connected' : 'disconnected',
                      revocationPending: planRevocationPending,
                    },
                  ]
                : [],
          },
        });
      if (url.pathname === '/api/terminals/subscriptions/start') {
        if (planAttemptPending)
          return route.fulfill({ status: 409, json: { error: 'Sign-in already pending' } });
        planAttemptPending = true;
        return route.fulfill({ status: 202, json: { id: 'attempt-offline', state: 'pending' } });
      }
      if (url.pathname === '/api/terminals/subscriptions/attempts/attempt-offline/cancel') {
        planAttemptPending = false;
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/api/terminals/subscriptions/plan-offline/disconnect') {
        planConnected = false;
        planDisconnected = true;
        planRevocationPending = true;
        return route.fulfill({ json: { revoked: false } });
      }
      if (url.pathname === '/api/terminals/subscriptions/attempts/attempt-offline') {
        planAttemptPending = false;
        planConnected = true;
        return route.fulfill({ json: { id: 'attempt-offline', state: 'connected' } });
      }
      if (url.pathname === '/api/terminals/term-offline/text')
        return route.fulfill({
          json: {
            text: [
              '~/tools/mitzo',
              '❯ pwd',
              '/Users/operator/tools/mitzo',
              '❯ git status --short',
              ' M frontend/src/pages/TerminalView.tsx',
              '❯',
            ].join('\n'),
            truncated: false,
          },
        });
      if (url.pathname === '/api/sessions')
        return route.fulfill({
          json: {
            sessions: [{ id: 'chat-a', summary: 'Explore terminal routing' }],
            hasMore: false,
          },
        });
      const data =
        url.pathname === '/api/auth/check'
          ? { authenticated: true }
          : url.pathname === '/api/terminals'
            ? {
                id: 'term-offline',
                kind: body?.sessionId ? 'sandbox' : 'host',
                label: body?.sessionId ? 'This sandbox' : 'Your Mac',
                cwd: body?.sessionId ? '/workspace/mitzo' : '/Users/operator',
                state: 'running',
                createdAt: 1,
              }
            : url.pathname === '/api/terminals/context'
              ? {
                  selection: { accountId: 'work', model: 'luna-test', reasoningEffort: 'low' },
                  summary: { profile: 'Work OpenAI', model: 'Luna', thinking: 'Thinking: low' },
                }
              : url.pathname === '/api/terminals/accounts'
                ? [
                    ...(planConnected
                      ? [
                          {
                            id: 'plan-offline',
                            label: 'Personal ChatGPT',
                            models: [
                              {
                                id: 'luna-plan-test',
                                label: 'Plan Luna',
                                reasoningEfforts: ['low', 'high'],
                                defaultReasoningEffort: 'low',
                              },
                            ],
                          },
                        ]
                      : []),
                    {
                      id: 'work',
                      label: 'Work OpenAI',
                      models: [
                        {
                          id: 'luna-test',
                          label: 'Luna',
                          reasoningEfforts: ['low', 'high'],
                          defaultReasoningEffort: 'low',
                        },
                        {
                          id: 'luna-fast-test',
                          label: 'Luna Fast',
                          reasoningEfforts: ['low', 'high'],
                        },
                      ],
                    },
                  ]
                : url.pathname === '/api/terminals/destinations'
                  ? [{ sessionId: 'chat-a', label: 'Explore terminal routing' }]
                  : url.pathname.endsWith('/advice')
                    ? { text: 'Check the working directory.\n```sh\npwd\n```', commands: ['pwd'] }
                    : url.pathname === '/api/notifications'
                      ? { items: [], needsYou: 0, unread: 0, total: 0, hasMore: false }
                      : url.pathname === '/api/service-health'
                        ? { services: [] }
                        : url.pathname === '/api/config'
                          ? { quickActions: [] }
                          : {};
      return route.fulfill({ json: data });
    }
    const root = resolve('frontend/dist'),
      file =
        url.pathname.startsWith('/assets/') || extname(url.pathname)
          ? url.pathname.slice(1)
          : 'index.html',
      path = resolve(root, file);
    if (!path.startsWith(root + '/')) return route.abort();
    try {
      await route.fulfill({
        body: await readFile(path),
        contentType:
          (
            {
              '.js': 'application/javascript',
              '.css': 'text/css',
              '.html': 'text/html',
              '.svg': 'image/svg+xml',
              '.png': 'image/png',
            } as Record<string, string>
          )[extname(path)] ?? 'application/octet-stream',
      });
    } catch {
      await route.fulfill({ status: 404, body: 'Missing offline asset' });
    }
  });
});

test('recovers an owned pending adviser sign-in after navigation and reload without another browser launch', async ({
  page,
  isMobile,
}, testInfo) => {
  await page.setViewportSize({ width: isMobile ? 320 : 1280, height: 900 });
  let pollReads = 0;
  await page.route('**/api/terminals/subscriptions/attempts/attempt-offline', async (route) => {
    pollReads++;
    await route.fulfill({ json: { id: 'attempt-offline', state: 'pending' } });
  });
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  const dialog = page.getByRole('dialog', { name: 'Adviser accounts' });
  await dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel sign-in' })).toBeVisible();
  for (const remount of ['navigate', 'reload']) {
    if (remount === 'navigate') {
      await page.goto('/more');
      await page.goto('/terminal');
    } else await page.reload();
    await page.getByRole('button', { name: 'Show Minion' }).click();
    await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
    await expect(dialog.getByRole('button', { name: 'Cancel sign-in' })).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }),
    ).toBeDisabled();
    await expect(dialog.getByRole('status')).toContainText(
      'Finish sign-in in the browser on your Mac.',
    );
    if (remount === 'reload')
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.documentElement.dataset.accent = 'teal';
        document.documentElement.dataset.font = 'georgia';
      });
    await dialog.getByRole('button', { name: 'Refresh adviser accounts' }).click();
    await expect(
      dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }),
    ).toBeDisabled();
    const cancel = dialog.getByRole('button', { name: 'Cancel sign-in' });
    await cancel.scrollIntoViewIfNeeded();
    await expectTapTargetHeight(cancel);
    await page.screenshot({
      path: testInfo.outputPath(`adviser-pending-${remount}.png`),
      animations: 'disabled',
    });
  }
  await expect.poll(() => pollReads).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: 'Cancel sign-in' }).click();
  await expect(dialog.getByRole('status')).toContainText('Sign-in cancelled.');
  await expect(
    dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }),
  ).toBeEnabled();
  expect(mutations.filter((item) => item.path.endsWith('/subscriptions/start'))).toHaveLength(1);
  expect(
    mutations.filter((item) => item.path.endsWith('/attempts/attempt-offline/cancel')),
  ).toHaveLength(1);
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('preserves the next pending sign-in recovered during an older completion refresh', async ({
  page,
}, testInfo) => {
  let current: string | null = 'attempt-a';
  let nextPolls = 0;
  await page.route('**/api/terminals/subscriptions**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET')
      mutations.push({ path, body: route.request().postDataJSON() ?? {} });
    if (path.endsWith('/attempts/attempt-a')) {
      current = 'attempt-b';
      return route.fulfill({ json: { id: 'attempt-a', state: 'connected' } });
    }
    if (path.endsWith('/attempts/attempt-b')) {
      nextPolls++;
      return route.fulfill({ json: { id: 'attempt-b', state: 'pending' } });
    }
    if (path.endsWith('/attempts/attempt-b/cancel')) {
      current = null;
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/terminals/subscriptions')
      return route.fulfill({
        json: {
          enabled: true,
          accounts: [],
          pendingAttempt: current ? { id: current, state: 'pending' } : null,
        },
      });
    return route.fulfill({ status: 409, json: { error: 'Unexpected sign-in mutation' } });
  });
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  const dialog = page.getByRole('dialog', { name: 'Adviser accounts' });
  await expect.poll(() => nextPolls, { timeout: 10000 }).toBeGreaterThan(0);
  await expect(dialog.getByRole('status')).toHaveText('Finish sign-in in the browser on your Mac.');
  await expect(
    dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }),
  ).toBeDisabled();
  const cancel = dialog.getByRole('button', { name: 'Cancel sign-in' });
  await expect(cancel).toBeEnabled();
  await cancel.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath('adviser-next-attempt-pending.png'),
    animations: 'disabled',
  });
  await cancel.click();
  await expect(dialog.getByRole('status')).toHaveText('Sign-in cancelled.');
  await expect(
    dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }),
  ).toBeEnabled();
  expect(mutations.filter((item) => item.path.startsWith('/api/terminals/subscriptions'))).toEqual([
    { path: '/api/terminals/subscriptions/attempts/attempt-b/cancel', body: {} },
  ]);
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
});

test('recovers a saved adviser connection without another browser sign-in', async ({
  page,
}, testInfo) => {
  let restored = false;
  const writes: string[] = [];
  await page.route('**/api/terminals/subscriptions**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      writes.push(path);
      expect(request.postDataJSON()).toEqual({});
      expect(path).toBe('/api/terminals/subscriptions/plan-offline/retry');
      restored = true;
      return route.fulfill({
        json: {
          id: 'plan-offline',
          label: 'Personal ChatGPT',
          email: 'user@example.test',
          state: 'connected',
        },
      });
    }
    return route.fulfill({
      json: {
        enabled: true,
        pendingAttempt: null,
        accounts: [
          {
            id: 'plan-offline',
            label: 'Personal ChatGPT',
            email: 'user@example.test',
            state: restored ? 'connected' : 'reauth_required',
          },
        ],
      },
    });
  });
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  const dialog = page.getByRole('dialog', { name: 'Adviser accounts' });
  const retry = dialog.getByRole('button', { name: 'Retry connection to Personal ChatGPT' });
  await expect(retry).toBeVisible();
  await expectTapTargetHeight(retry);
  await page.screenshot({ path: testInfo.outputPath('adviser-retry-dark.png') });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.accent = 'teal';
    document.documentElement.dataset.font = 'georgia';
  });
  await retry.focus();
  await page.screenshot({ path: testInfo.outputPath('adviser-retry-light.png') });
  await retry.press('Enter');
  await expect(dialog.getByRole('status')).toContainText('ChatGPT adviser connected');
  await expect(retry).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Refresh adviser accounts' })).toBeFocused();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(writes).toEqual(['/api/terminals/subscriptions/plan-offline/retry']);
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
});

test('connects a subscription adviser through compact account management without terminal input', async ({
  page,
}, testInfo) => {
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await expect(page.getByRole('dialog', { name: 'Adviser accounts' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  const dialog = page.getByRole('dialog', { name: 'Adviser accounts' });
  await expect(dialog).toBeVisible();
  await expectMotionSettled(dialog);
  const buttons = await dialog
    .getByRole('button')
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  for (const height of buttons) expect(height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath('adviser-accounts-dark.png') });
  await dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }).click();
  await expect(dialog.getByRole('status')).toContainText('connected');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByLabel('Account', { exact: true }).selectOption('plan-offline');
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('luna-plan-test');
  await page.getByLabel('Thinking', { exact: true }).selectOption('high');
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
  expect(mutations.find((item) => item.path.endsWith('/subscriptions/start'))?.body).toEqual({
    label: 'Personal ChatGPT',
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.accent = 'teal';
    document.documentElement.dataset.font = 'georgia';
  });
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  await expect(dialog.getByRole('button', { name: 'Disconnect Personal ChatGPT' })).toBeVisible();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('adviser-accounts-light.png') });
});

test('retains remote sign-out recovery instructions after account refresh and navigation', async ({
  page,
}, testInfo) => {
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  const dialog = page.getByRole('dialog', { name: 'Adviser accounts' });
  await dialog.getByRole('button', { name: 'Continue with ChatGPT on your Mac' }).click();
  await expect(dialog.getByRole('status')).toContainText('connected');
  await dialog.getByRole('button', { name: 'Disconnect Personal ChatGPT' }).click();
  const recovery = dialog.getByText(
    'Remote sign-out was not confirmed; disconnect Mitzo in ChatGPT Settings.',
  );
  await expect(recovery).toBeVisible();
  await dialog.getByRole('button', { name: 'Refresh adviser accounts' }).click();
  await expect(recovery).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('adviser-revocation-dark.png') });
  await page.goto('/more');
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await page.getByRole('button', { name: 'Manage adviser accounts' }).click();
  await expect(recovery).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.accent = 'teal';
    document.documentElement.dataset.font = 'georgia';
  });
  await expect(
    dialog.getByRole('button', { name: 'Sign in again to Personal ChatGPT' }),
  ).toBeVisible();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('adviser-revocation-light.png') });
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
});

test('keeps the shared masthead and gives the terminal most of the mobile viewport', async ({
  page,
}, testInfo) => {
  await page.goto('/more');
  const mobile = testInfo.project.name.startsWith('mobile');
  const brand = page.locator(
    mobile ? '.mobile-workspace-masthead .mitzo-brand' : '.workspace-rail .mitzo-brand',
  );
  const before = await brand.boundingBox();
  await page.getByRole('link', { name: 'Terminal', exact: true }).last().click();
  await expect(page.getByRole('heading', { name: 'Terminal', exact: true })).toBeVisible();
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  expect(await brand.boundingBox()).toEqual(before);
  expect(
    await page
      .locator('.terminal-console')
      .evaluate((element) => element.getBoundingClientRect().height),
  ).toBeGreaterThan(200);
  expect(await page.locator('body').evaluate((element) => element.scrollWidth <= innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: testInfo.outputPath('terminal-collapsed.png') });
  const height = await page
    .locator('.terminal-console')
    .evaluate((element) => element.getBoundingClientRect().height);
  await expect(page.getByRole('button', { name: 'Show controls' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await page.getByRole('button', { name: 'Show controls' }).click();
  await expect
    .poll(() =>
      page
        .locator('.terminal-console')
        .evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBeLessThan(height - 35);
  await page.screenshot({ path: testInfo.outputPath('terminal-focus.png') });
});

test('reviews adviser output and stages commands before explicit execution', async ({
  page,
}, testInfo) => {
  await page.goto('/terminal?sessionId=chat-a&returnTo=%2Fchat%2Fchat-a');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  await expect(page.getByRole('link', { name: 'Back to chat' })).toHaveAttribute(
    'href',
    '/chat/chat-a',
  );
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await expect(page.getByLabel('Account', { exact: true })).toHaveValue('work');
  await page.getByLabel('Thinking', { exact: true }).selectOption('high');
  await page.getByRole('button', { name: 'Share output' }).click();
  await page.getByLabel('Reviewed output').fill('Reviewed safe output');
  await page.getByLabel('Ask Minion').fill('What should I check?');
  await page.getByRole('button', { name: 'Ask adviser' }).click();
  await page.getByRole('button', { name: 'Use pwd', exact: true }).click();
  await expect(page.getByLabel('Command', { exact: true })).toHaveValue('pwd');
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
  expect(mutations.find((item) => item.path.endsWith('/advice'))?.body).toMatchObject({
    accountId: 'work',
    model: 'luna-test',
    reasoningEffort: 'high',
    output: 'Reviewed safe output',
  });
  await page.getByRole('button', { name: 'Hide Minion' }).click();
  await page.getByRole('button', { name: 'Run command' }).click();
  await expect(page.getByLabel('Command', { exact: true })).toHaveValue('');
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toEqual([
    { path: '/api/terminals/term-offline/input', body: { data: 'pwd\r' } },
  ]);
  await page.getByLabel('Command', { exact: true }).press('ArrowUp');
  await expect(page.getByLabel('Command', { exact: true })).toHaveValue('pwd');
  await page.screenshot({ path: testInfo.outputPath('terminal-chat.png') });
});

test('keeps command and adviser input reachable when the phone keyboard reduces the viewport', async ({
  page,
}, testInfo) => {
  test.skip(!testInfo.project.name.startsWith('mobile'), 'Phone keyboard layout');
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  const original = page.viewportSize()!;
  await page.getByLabel('Command', { exact: true }).focus();
  await page.setViewportSize({ ...original, height: 420 });
  await expect
    .poll(async () => {
      const box = await page.getByLabel('Command', { exact: true }).boundingBox();
      return box!.y + box!.height;
    })
    .toBeLessThanOrEqual(420);
  await page.setViewportSize(original);
  await page.getByRole('button', { name: 'Show controls' }).click();
  await page.getByRole('button', { name: 'Show Minion' }).click();
  await page.getByLabel('Ask Minion').focus();
  await page.setViewportSize({ ...original, height: 420 });
  await expect
    .poll(async () => {
      const box = await page.getByLabel('Ask Minion').boundingBox();
      return box!.y + box!.height;
    })
    .toBeLessThanOrEqual(420);
  await page.screenshot({ path: testInfo.outputPath('terminal-keyboard.png') });
});

test('Settings saves one workspace terminal name and the terminal uses it after navigation', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mitzo-assistant-name', 'Old browser name'));
  await page.goto('/settings');
  await expect(page.getByLabel('Terminal minion name')).toHaveValue('Minion');
  await expect(page.getByLabel('Assistant name', { exact: true })).toHaveCount(0);
  await page.getByLabel('Briefing minion name').fill('Jeeves');
  await page.getByLabel('Terminal minion name').fill('Orbit');
  await page.getByRole('button', { name: 'Save names', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Names saved.');
  await page.goto('/terminal');
  await page.getByRole('button', { name: 'Show Orbit', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Ask Orbit', exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Show Old browser name', exact: true }),
  ).toHaveCount(0);
  expect(mutations.filter(({ path }) => path === '/api/home/preferences')).toEqual([
    {
      path: '/api/home/preferences',
      body: { revision: 0, names: { briefing: 'Jeeves', terminal: 'Orbit' } },
    },
  ]);
});

test('scrolls long tmux output with touch and wheel while keeping controls compact', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    (window as unknown as { terminalLongOutput: boolean }).terminalLongOutput = true;
  });
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  await expect(page.locator('.xterm-rows')).toContainText('Retained row 081');
  const output = page.getByLabel('Interactive terminal');
  await output.dispatchEvent('wheel', { ctrlKey: true, deltaY: 100, deltaMode: 0 });
  expect(
    mutations.filter((item) => item.path.endsWith('/scroll') || item.path.endsWith('/input')),
  ).toHaveLength(0);
  const bounds = await output.boundingBox();
  const body = await page.locator('.terminal-page').boundingBox();
  expect(bounds!.height).toBeGreaterThan(300);
  if (testInfo.project.name.startsWith('mobile'))
    expect(bounds!.height).toBeGreaterThan(body!.height * 0.65);
  await output.evaluate((element) => {
    const point = (y: number) => ({ identifier: 1, clientY: y, clientX: 100, target: element });
    const fire = (type: string, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [point(y)] });
      element.dispatchEvent(event);
    };
    fire('touchstart', 100);
    fire('touchmove', 180);
    fire('touchend', 180);
  });
  await expect(page.getByRole('button', { name: 'Live output', exact: true })).toBeVisible();
  expect(mutations.filter((item) => item.path.endsWith('/scroll')).at(-1)?.body.lines).toBeLessThan(
    0,
  );
  await expect(page.locator('.xterm-rows')).not.toContainText('Retained row 100');
  await page.getByRole('button', { name: 'Live output', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Live output', exact: true })).toHaveCount(0);
  await expect(page.locator('.xterm-rows')).toContainText('Retained row 100');
  expect(mutations.filter((item) => item.path.endsWith('/scroll')).at(-1)?.body).toEqual({
    lines: null,
  });
  await output.dispatchEvent('wheel', { deltaY: 160, deltaMode: 0 });
  await expect(page.getByRole('button', { name: 'Live output', exact: true })).toBeVisible();
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('terminal-compact-dark.png') });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.accent = 'teal';
    document.documentElement.dataset.font = 'georgia';
  });
  await page.setViewportSize({
    ...page.viewportSize()!,
    width: testInfo.project.name.startsWith('mobile') ? 320 : 1280,
  });
  expect(await page.locator('body').evaluate((element) => element.scrollWidth <= innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: testInfo.outputPath('terminal-compact-light.png') });
});

test('returns to live output after navigating away from retained history', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { terminalLongOutput: boolean }).terminalLongOutput = true;
  });
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  await page
    .getByLabel('Interactive terminal')
    .dispatchEvent('wheel', { deltaY: -160, deltaMode: 0 });
  await expect(page.getByRole('button', { name: 'Live output', exact: true })).toBeVisible();
  await expect(page.locator('.xterm-rows')).not.toContainText('Retained row 100');
  // Exercise a fresh attachment, including a new window's transient component state.
  await page.goto('/more');
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  await expect(page.locator('.xterm-rows')).not.toContainText('Retained row 100');
  await page.getByRole('button', { name: 'Terminal options' }).click();
  await page.getByRole('button', { name: 'Return to live output' }).click();
  await expect(page.locator('.xterm-rows')).toContainText('Retained row 100');
  expect(mutations.filter((item) => item.path.endsWith('/scroll')).at(-1)?.body).toEqual({
    lines: null,
  });
  expect(mutations.filter((item) => item.path.endsWith('/input'))).toHaveLength(0);
});

const inputs = () =>
  mutations.filter((item) => item.path.endsWith('/input')).map((item) => item.body.data);

test('key bar drives arrow-key menus with application cursor keys while the keyboard stays up', async ({
  page,
}, testInfo) => {
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  const keys = page.getByRole('toolbar', { name: 'Terminal keys' });
  const command = page.getByLabel('Command', { exact: true });
  await command.focus();
  if (testInfo.project.name.startsWith('mobile')) {
    // The visual viewport shrinks when the phone keyboard opens.
    const original = page.viewportSize()!;
    await page.setViewportSize({ ...original, height: 460 });
    await expect
      .poll(async () => {
        const box = await keys.boundingBox();
        return box!.y + box!.height;
      })
      .toBeLessThanOrEqual(460);
  }
  // The emulator saw DECCKM from the program, so cursor keys use SS3 like a hardware keyboard.
  for (const name of ['Down arrow', 'Down arrow', 'Up arrow', 'Enter'])
    await keys.getByRole('button', { name, exact: true }).click();
  await expect.poll(inputs).toEqual(['\x1bOB', '\x1bOB', '\x1bOA', '\r']);
  // Tapping keys never takes focus from the field that owns the phone keyboard.
  await expect(command).toBeFocused();
  await keys.getByRole('button', { name: 'Control', exact: true }).click();
  await expect(keys.getByRole('button', { name: 'Control', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.screenshot({ path: testInfo.outputPath('terminal-keybar-ctrl.png') });
  await command.pressSequentially('r');
  await expect.poll(inputs).toEqual(['\x1bOB', '\x1bOB', '\x1bOA', '\r', '\x12']);
  await expect(command).toHaveValue('');
  await expect(keys.getByRole('button', { name: 'Control', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  for (const name of ['Escape', 'Tab', 'Control C', 'Page down'])
    await keys.getByRole('button', { name, exact: true }).click();
  await expect.poll(() => inputs().slice(5)).toEqual(['\x1b', '\t', '\x03', '\x1b[6~']);
  for (const button of await keys.getByRole('button').all()) {
    await button.scrollIntoViewIfNeeded();
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }
  expect(await page.locator('body').evaluate((element) => element.scrollWidth <= innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: testInfo.outputPath('terminal-keybar-dark.png') });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.accent = 'teal';
    document.documentElement.dataset.font = 'georgia';
  });
  await page.screenshot({ path: testInfo.outputPath('terminal-keybar-light.png') });
});

test('copies terminal output ranges and sends the selected range to a chat draft', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { copied: string[] }).copied = copied;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
  });
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  await page.getByRole('button', { name: 'Copy or send output' }).click();
  const dialog = page.getByRole('dialog', { name: 'Terminal output' });
  const text = dialog.getByLabel('Terminal output text');
  await expect(text).toHaveText(' M frontend/src/pages/TerminalView.tsx');
  await expect(dialog.getByRole('button', { name: 'Last output' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Copied 1 line.');
  await dialog.getByRole('button', { name: 'All', exact: true }).click();
  await expect(text).toContainText('❯ pwd');
  // Native selection inside the sheet narrows what is copied.
  await text.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element.firstChild!);
    range.setStart(element.firstChild!, element.textContent!.indexOf('/Users'));
    range.setEnd(element.firstChild!, element.textContent!.indexOf('\n❯ git'));
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  await dialog.getByRole('button', { name: 'Copy selection' }).click();
  expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([
    ' M frontend/src/pages/TerminalView.tsx',
    '/Users/operator/tools/mitzo',
  ]);
  for (const button of await dialog.getByRole('button').all())
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('terminal-output-sheet.png') });
  await dialog.getByRole('button', { name: 'Since last command' }).click();
  await dialog.getByRole('button', { name: 'Send to chat' }).click();
  const chats = page.getByRole('dialog', { name: 'Send to chat' });
  await expect(chats.getByRole('button', { name: 'Explore terminal routing' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('terminal-send-to-chat.png') });
  await chats.getByRole('button', { name: 'Explore terminal routing' }).click();
  await page.waitForURL((url) => url.pathname === '/chat/chat-a');
  // The output goes to that chat's message-box draft, never into the URL or history.
  expect(new URL(page.url()).search).toBe('');
  // Browsers keep drafts in the durable chat store (IndexedDB), not plain Web Storage.
  await expect
    .poll(() => readChatStorage(page, (storage) => storage.getItem('mitzo-draft-chat-a')))
    .toBe(
      [
        'Terminal output (since last command) from Your Mac:',
        '',
        '```text',
        '❯ git status --short',
        ' M frontend/src/pages/TerminalView.tsx',
        '```',
      ].join('\n'),
    );
  expect(inputs()).toEqual([]);
});

test('long-pressing the terminal opens selectable output', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith('mobile'), 'Touch long press');
  await page.goto('/terminal');
  await expect(page.locator('.terminal-status')).toContainText('Connected');
  await page.getByLabel('Interactive terminal').evaluate(async (element) => {
    const touch = (type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', {
        value: type === 'touchend' ? [] : [{ identifier: 9, clientX: 40, clientY: 80 }],
      });
      element.dispatchEvent(event);
    };
    touch('touchstart');
    await new Promise((resolve) => setTimeout(resolve, 700));
    touch('touchend');
  });
  await expect(page.getByRole('dialog', { name: 'Terminal output' })).toBeVisible();
  expect(inputs()).toEqual([]);
});
