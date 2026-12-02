// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DiskFloorNotice } from '../DiskFloorNotice';
import { DiskFloorProvider } from '../DiskFloorProvider';

const api = vi.hoisted(() => ({
  floor: { status: 200, body: {} as unknown },
  calls: [] as string[],
}));
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: (url: string) => {
    api.calls.push(url);
    if (url !== '/api/disk/floor') return Promise.reject(new Error(`unexpected ${url}`));
    return Promise.resolve({
      ok: api.floor.status >= 200 && api.floor.status < 300,
      status: api.floor.status,
      json: async () => api.floor.body,
    });
  },
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));

const GiB = 1024 ** 3;
const below = { freeBytes: 19.1 * GiB, totalBytes: 926 * GiB, floorBytes: 20 * GiB };

async function show(router = true) {
  const notice = (
    <DiskFloorProvider>
      <DiskFloorNotice />
    </DiskFloorProvider>
  );
  render(router ? <MemoryRouter>{notice}</MemoryRouter> : notice);
  await act(async () => {});
  await act(async () => {});
}

beforeEach(() => {
  api.calls = [];
});
afterEach(() => cleanup());

it('makes no request of its own: one app-level provider serves every composer', async () => {
  api.floor = { status: 200, body: { floor: { ...below, belowFloor: true } } };
  render(
    <MemoryRouter>
      <DiskFloorNotice />
    </MemoryRouter>,
  );
  await act(async () => {});
  expect(api.calls).toEqual([]);
  expect(screen.queryByRole('alert')).toBeNull();
});

describe('DiskFloorNotice', () => {
  it('names the refusal with free space, the floor and a link to what can be reclaimed', async () => {
    api.floor = { status: 200, body: { floor: { ...below, belowFloor: true } } };
    await show();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Not enough disk: 19.1 GB free, need 20 GB');
    expect(alert.textContent).toContain('refuses new chats, workspaces and sub-agents');
    expect(screen.getByRole('link', { name: 'See what can be reclaimed' })).toHaveProperty(
      'pathname',
      '/disk',
    );
    expect(api.calls).toEqual(['/api/disk/floor']);
  });

  it('still links to the Disk page when the composer renders outside a router', async () => {
    api.floor = { status: 200, body: { floor: { ...below, belowFloor: true } } };
    await show(false);
    expect(
      screen.getByRole('link', { name: 'See what can be reclaimed' }).getAttribute('href'),
    ).toBe('/disk');
  });

  it.each([
    ['above the floor', { status: 200, body: { floor: { ...below, belowFloor: false } } }],
    ['an unreadable volume', { status: 200, body: { floor: null } }],
    ['a failed read', { status: 503, body: { error: 'unavailable' } }],
    ['a malformed reading', { status: 200, body: { floor: { freeBytes: 'lots' } } }],
  ])('shows nothing for %s', async (_case, reply) => {
    api.floor = reply;
    await show();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Not enough disk/)).toBeNull();
  });
});
