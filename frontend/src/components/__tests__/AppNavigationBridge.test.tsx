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
