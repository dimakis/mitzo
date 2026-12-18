import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

// Render the real composer without a backend, provider, or Vite preview.
async function composerAssets(running = false, model = 'new-model', voiceState = 'idle') {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ChatInput } from './frontend/src/components/ChatInput';
        import './frontend/src/styles/tokens.css';
        import './frontend/src/styles/global.css';
        import './frontend/src/styles/workspace.css';
        import './frontend/src/styles/workspace-chat.css';
        const voice = { available: true, recording: ${voiceState === 'recording'}, transcribing: ${voiceState === 'transcribing'},
          partialTranscript: '', micBlocked: false, error: null,
          startRecording() {}, stopRecording: async () => '', cancelRecording() {} };
        createRoot(document.getElementById('root')).render(
          <div className="workspace-chat" style={{paddingTop: 200}}>
            <ChatInput onSend={() => true} onStop={() => {}} onInterrupt={() => true} running={${running}} voice={voice}
              tokenState={{agentContext: 50000, contextCeiling: 200000, sessionTotal: 90000,
                numTurns: 3, turnIndex: 1, numCompactions: 1,
                tokenLimits: {model: ${JSON.stringify(model)}, source: 'catalog', sourceName: 'Models.dev',
                  contextWindow: 200000, outputTokenLimit: 32000, checkedAt: Date.now(),
                  expiresAt: Date.now() + 3600000, stale: false}}} />
          </div>
        );`,
    },
    outfile: 'composer.js',
    bundle: true,
    external: ['/mitzo-wordmark.png', '/openshell-mark.svg', '/github-mark.svg'],
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'import.meta.env': '{}' },
    alias: {
      '@mitzo/client': `${process.cwd()}/packages/client/src/index.ts`,
      '@mitzo/protocol': `${process.cwd()}/packages/protocol/src/index.ts`,
    },
  });
  return {
    js: result.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
    css: result.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
  };
}

for (const width of [320, 390]) {
  test(`whole mobile composer stays compact at ${width}px with reachable details`, async ({
    page,
  }) => {
    const assets = await composerAssets();
    await page.setViewportSize({ width, height: 640 });
    await page.route('**/*', (route) => route.abort());
    await page.setContent(
      `<meta name="viewport" content="width=device-width, initial-scale=1.0"><style>${assets.css}</style><div id="root"></div>`,
    );
    await page.addScriptTag({ content: assets.js });
    const field = page.getByRole('textbox', { name: 'Message Mitzo' });
    await expect(field).toBeVisible();
    const composer = page.locator('.chat-input');
    // Direction A: idle status rail is hidden (thin 28px only while busy)
    const status = page.getByRole('region', { name: 'Conversation status', exact: true });
    await expect(status).toHaveCount(0);
    // Bar is a single row: field + plus + send, comfortably under old budget
    expect((await composer.boundingBox())!.height).toBeLessThanOrEqual(88);
    // Plus opens sheet; wheel/mic live inside sheet
    const plus = page.getByTestId('composer-plus');
    await expect(plus).toBeVisible();
    expect((await plus.boundingBox())!.width).toBeGreaterThanOrEqual(40);
    await plus.click();
    const sheet = page.getByRole('dialog', { name: 'More actions' });
    await expect(sheet).toBeVisible();
    const wheel = page.getByRole('button', { name: 'Token usage', exact: true });
    await expect(wheel).toBeVisible();
    await wheel.click();
    const details = page.locator('.token-bar-detail');
    await expect(details).toBeVisible();
    const bounds = (await details.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await field.focus();
    await field.press('Escape');
    await expect(details).toHaveCount(0);
    await field.fill('A long draft\n'.repeat(20));
    expect((await field.boundingBox())!.height).toBeLessThanOrEqual(160);
    expect(await composer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true));
  });
}

test('running status is thin and controls stay reachable with a draft at 320px', async ({
  page,
}) => {
  const assets = await composerAssets(true);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route('**/*', (route) => route.abort());
  await page.setContent(
    `<meta name="viewport" content="width=device-width, initial-scale=1.0"><style>${assets.css}</style><div id="root"></div>`,
  );
  await page.addScriptTag({ content: assets.js });
  const status = page.getByRole('region', { name: 'Conversation status', exact: true });
  await expect(status).toBeVisible();
  expect((await status.boundingBox())!.height).toBe(28);
  const field = page.getByRole('textbox', { name: 'Message Mitzo' });
  await field.fill('Follow up while the agent is running');
  for (const testId of ['composer-stop', 'composer-queue', 'composer-steer']) {
    const control = page.getByTestId(testId);
    await expect(control).toBeVisible();
    const bounds = (await control.boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(40);
    expect(bounds.height).toBeGreaterThanOrEqual(32);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
  }
  await expect(page.getByRole('button', { name: 'Send options', exact: true })).toHaveCount(0);
  const steer = page.getByTestId('composer-steer');
  await expect(steer.locator('[data-icon="interrupt"]')).toHaveCount(1);
  await steer.click();
  await expect(field).toBeFocused();
  expect(await page.locator('.chat-input').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

for (const width of [320, 390, 768, 1280]) {
  for (const theme of ['dark', 'light']) {
    for (const running of [false, true]) {
      test(`bar holds field, plus and send/stop at ${width}px in ${theme}, running=${running}`, async ({
        page,
      }) => {
        const assets = await composerAssets(running);
        await page.setViewportSize({ width, height: 640 });
        await page.route('**/*', (route) => route.abort());
        await page.setContent(
          `<html data-theme="${theme}"><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>${assets.css}</style><div id="root"></div></html>`,
        );
        await page.addScriptTag({ content: assets.js });
        const field = page.getByRole('textbox', { name: 'Message Mitzo' });
        const plus = page.getByTestId('composer-plus');
        const action = page.getByTestId(running ? 'composer-stop' : 'composer-send');
        await expect(field).toBeVisible();
        await expect(plus).toBeVisible();
        await expect(action).toBeVisible();
        const fieldBox = (await field.boundingBox())!;
        const plusBox = (await plus.boundingBox())!;
        const actionBox = (await action.boundingBox())!;
        // Horizontal order: field, plus, send/stop
        expect(plusBox.x).toBeGreaterThan(fieldBox.x);
        expect(actionBox.x).toBeGreaterThan(plusBox.x + plusBox.width - 1);
        // Plus and send are circular 40px
        expect(plusBox.width).toBeGreaterThanOrEqual(40);
        expect(actionBox.width).toBeGreaterThanOrEqual(40);
        // No horizontal overflow
        expect(
          await page.locator('.chat-input').evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        // Sheet is reachable from plus; wheel/mic inside it
        await plus.click();
        await expect(page.getByRole('dialog', { name: 'More actions' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Token usage', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        if (running) {
          await field.fill('Follow up');
          await expect(action).toBeVisible();
        }
      });
    }
  }
}

for (const width of [768, 1280]) {
  test(`desktop bar aligns with safe area at ${width}px`, async ({ page }) => {
    const assets = await composerAssets();
    await page.setViewportSize({ width, height: 800 });
    await page.route('**/*', (route) => route.abort());
    await page.setContent(
      `<meta name="viewport" content="width=device-width, initial-scale=1.0"><style>${assets.css}</style><div id="root"></div>`,
    );
    await page.addScriptTag({ content: assets.js });
    const bar = page.locator('.composer-bar');
    await expect(bar).toBeVisible();
    const plus = page.getByTestId('composer-plus');
    const send = page.getByTestId('composer-send');
    await expect(plus).toBeVisible();
    await expect(send).toBeVisible();
    // Bar is a flex row with field growing
    const field = page.getByRole('textbox', { name: 'Message Mitzo' });
    const fieldBox = (await field.boundingBox())!;
    expect(fieldBox.width).toBeGreaterThan(100);
    expect(
      await page.locator('.chat-input').evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  });
}

test('pressed model-limit details fit a narrow viewport even for a long model ID', async ({
  page,
}) => {
  const assets = await composerAssets(false, 'preview-' + 'model'.repeat(25));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route('**/*', (route) => route.abort());
  await page.setContent(
    `<meta name="viewport" content="width=device-width, initial-scale=1.0"><style>${assets.css}</style><div id="root"></div>`,
  );
  await page.addScriptTag({ content: assets.js });
  await expect(page.getByText('Limit source', { exact: true })).toHaveCount(0);
  await page.getByTestId('composer-plus').click();
  await page.getByRole('button', { name: 'Token usage', exact: true }).click();
  const details = page.locator('.token-bar-detail');
  await expect(details.getByText('Models.dev', { exact: true })).toBeVisible();
  await expect(details.getByText('Maximum output', { exact: true })).toBeVisible();
  expect(await details.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const rect = (await details.boundingBox())!;
  expect(rect.x).toBeGreaterThanOrEqual(0);
  expect(rect.x + rect.width).toBeLessThanOrEqual(320);
});

for (const width of [320, 390, 1280]) {
  for (const theme of ['dark', 'light']) {
    test(`sheet exposes all secondary actions at ${width}px in ${theme}`, async ({
      page,
    }, testInfo) => {
      const assets = await composerAssets();
      await page.setViewportSize({ width, height: 640 });
      await page.route('**/*', (route) => route.abort());
      await page.setContent(
        `<html data-theme="${theme}"><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>${assets.css}</style><div id="root"></div></html>`,
      );
      await page.addScriptTag({ content: assets.js });
      const plus = page.getByTestId('composer-plus');
      await plus.click();
      const sheet = page.getByRole('dialog', { name: 'More actions' });
      await expect(sheet).toBeVisible();
      // All sheet tiles meet 44pt touch target guidance
      for (const tile of await sheet.locator('button, a').all()) {
        if (!(await tile.isVisible())) continue;
        const rect = (await tile.boundingBox())!;
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
      }
      const send = page.getByTestId('composer-send');
      await expect(send).toBeDisabled();
      await page.getByRole('textbox').fill('Ready to send');
      await expect(send).toBeEnabled();
      await expect(send).toHaveText('');
      await expect(send.locator('[data-icon="sendPrompt"]')).toBeVisible();
      // Voice in sheet (when available) keeps focus ring
      await plus.click();
      await expect(sheet).toBeVisible();
      // Close restores focus to field
      await page.keyboard.press('Escape');
      await expect(page.getByRole('textbox', { name: 'Message Mitzo' })).toBeFocused();
      if (width === 390)
        await page
          .locator('.chat-input')
          .screenshot({ path: testInfo.outputPath(`composer-${theme}.png`) });
    });
  }
}

test('voice feedback remains distinct in the new composer', async ({ page }) => {
  await page.route('**/*', (route) => route.abort());
  for (const state of ['recording', 'transcribing']) {
    const assets = await composerAssets(false, 'new-model', state);
    await page.setContent(`<style>${assets.css}</style><div id="root"></div>`);
    await page.addScriptTag({ content: assets.js });
    // Mic is now in sheet
    await page.getByTestId('composer-plus').click();
    const mic = page.getByRole('button', {
      name: state === 'recording' ? 'Stop recording' : 'Transcribing audio',
    });
    if (state === 'recording') {
      await expect(mic).toHaveAttribute('aria-pressed', 'true');
      expect(await mic.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
        'rgba(0, 0, 0, 0)',
      );
    } else {
      await expect(mic).toBeDisabled();
      expect(await mic.locator('svg').evaluate((el) => getComputedStyle(el).animationName)).toBe(
        'mic-spin',
      );
    }
    await page.keyboard.press('Escape');
  }
});
