// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { act, screen, cleanup } from '@testing-library/react';
import type { Root } from 'react-dom/client';
import { bootApp } from '../boot';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function container() {
  const element = document.createElement('div');
  document.body.append(element);
  return element;
}

const loadApp = async () => ({
  renderApp: (root: Root) => root.render(<main>Mitzo app</main>),
});

it('paints a visible shell before chat storage finishes hydrating', async () => {
  let hydrated!: () => void;
  const hydrate = () => new Promise<void>((resolve) => (hydrated = resolve));
  let boot!: Promise<void>;
  await act(async () => {
    boot = bootApp({ container: container(), hydrate, loadApp });
  });
  expect(screen.getByRole('status').textContent).toBe('Opening Mitzo…');
  expect(screen.queryByText('Mitzo app')).toBeNull();
  await act(async () => {
    hydrated();
    await boot;
  });
  expect(screen.getByText('Mitzo app')).toBeTruthy();
});

it('still opens the app when storage is unavailable, and reports why', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await act(() =>
    bootApp({
      container: container(),
      hydrate: () => Promise.reject(new DOMException('blocked', 'TimeoutError')),
      loadApp,
    }),
  );
  expect(screen.getByText('Mitzo app')).toBeTruthy();
  expect(warn).toHaveBeenCalledWith(
    '[mitzo] Chat storage startup unavailable',
    expect.objectContaining({ code: 'chat_storage_unavailable', exceptionType: 'TimeoutError' }),
  );
  warn.mockRestore();
});

it('reports uncaught errors from the start and announces the build once the app renders', async () => {
  const diagnostics = { install: vi.fn(), boot: vi.fn(), error: vi.fn() };
  let hydrated!: () => void;
  let boot!: Promise<void>;
  await act(async () => {
    boot = bootApp({
      container: container(),
      hydrate: () => new Promise<void>((resolve) => (hydrated = resolve)),
      loadApp,
      diagnostics,
    });
  });
  expect(diagnostics.install).toHaveBeenCalledOnce();
  expect(diagnostics.boot).not.toHaveBeenCalled();
  await act(async () => {
    hydrated();
    await boot;
  });
  expect(diagnostics.boot).toHaveBeenCalledOnce();
  expect(diagnostics.error).not.toHaveBeenCalled();
});

it('shows a recoverable failure instead of a black screen when the app cannot load', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const diagnostics = { install: vi.fn(), boot: vi.fn(), error: vi.fn() };
  const cause = new Error('chunk failed');
  await act(() =>
    bootApp({
      container: container(),
      hydrate: async () => {},
      loadApp: () => Promise.reject(cause),
      diagnostics,
    }),
  );
  expect(diagnostics.error).toHaveBeenCalledWith('boot', cause);
  expect(diagnostics.boot).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('Mitzo could not start');
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(error).toHaveBeenCalledWith(
    '[mitzo] App startup failed',
    expect.objectContaining({ code: 'app_bundle_load_failed' }),
  );
  error.mockRestore();
});
