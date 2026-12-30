// @vitest-environment jsdom
import { it, expect, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AppNavigationBridge } from '../AppNavigationBridge';
import { requestAppNavigation, _resetForTest } from '../../lib/app-navigation';

afterEach(() => {
  cleanup();
  _resetForTest();
});

function renderApp() {
  render(
    <MemoryRouter initialEntries={['/']}>
      <AppNavigationBridge />
      <Routes>
        <Route path="/" element={<p>Home</p>} />
        <Route path="/chat/:id" element={<p>Chat opened</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

it('applies a notification tap requested before the router mounted', () => {
  requestAppNavigation('/chat/cold-start');
  renderApp();
  expect(screen.getByText('Chat opened')).toBeTruthy();
});

it('navigates the mounted router without reloading the document', () => {
  renderApp();
  expect(screen.getByText('Home')).toBeTruthy();
  act(() => requestAppNavigation('/chat/warm'));
  expect(screen.getByText('Chat opened')).toBeTruthy();
});

/** jsdom cannot load documents, so a tap the app leaves alone stays on this page. */
function tap(html: string, init: MouseEventInit = {}) {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.append(host);
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  const stop = (e: Event) => e.preventDefault();
  // Registered after the bridge: suppresses jsdom's own unimplemented navigation.
  let handled = false;
  const observe = (e: Event) => {
    handled = e.defaultPrevented;
    stop(e);
  };
  document.addEventListener('click', observe);
  act(() => void host.querySelector('a, span')!.dispatchEvent(event));
  document.removeEventListener('click', observe);
  host.remove();
  return handled;
}

it('opens a plain chat link from a message in the running app', () => {
  renderApp();
  expect(tap('<a href="/chat/worker"><span>disk worker</span></a>')).toBe(true);
  expect(screen.getByText('Chat opened')).toBeTruthy();
});

it.each([
  ['another site', '<a href="https://example.com/chat/worker">x</a>', {}],
  ['a new tab', '<a href="/chat/worker" target="_blank">x</a>', {}],
  ['a modified click', '<a href="/chat/worker">x</a>', { metaKey: true }],
  ['a server resource', '<a href="/api/files/report">x</a>', {}],
  ['a served file', '<a href="/report.pdf">x</a>', {}],
  ['a download', '<a href="/chat/worker" download>x</a>', {}],
  ['an anchor on this page', '<a href="#section">x</a>', {}],
])('leaves %s to the browser', (_name, html, init) => {
  renderApp();
  expect(tap(html, init)).toBe(false);
  expect(screen.getByText('Home')).toBeTruthy();
});

it('leaves the browser to confirm when a page has unsaved work', () => {
  renderApp();
  const guard = (event: Event) => event.preventDefault();
  window.addEventListener('beforeunload', guard);
  try {
    expect(tap('<a href="/chat/worker">x</a>')).toBe(false);
  } finally {
    window.removeEventListener('beforeunload', guard);
  }
  expect(screen.getByText('Home')).toBeTruthy();
});
