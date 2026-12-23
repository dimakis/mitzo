// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DiskView } from '../DiskView';
import { parseDiskStatus } from '../../lib/disk-status';

const api = vi.hoisted(() => ({ body: {} as unknown, status: 200 }));
vi.mock('../../lib/api-fetch', () => ({
  AUTH_LOST_EVENT: 'mitzo:auth-lost',
  AUTH_RESTORED_EVENT: 'mitzo:auth-restored',
  apiFetch: (url: string) =>
    url === '/api/disk'
      ? Promise.resolve({
          ok: api.status === 200,
          status: api.status,
          json: async () => api.body,
        })
      : Promise.reject(new Error(`unexpected ${url}`)),
}));
vi.mock('../../lib/event-bus-singleton', () => ({
  eventBus: { on: () => () => {}, onConnectionChange: () => () => {} },
}));

const GiB = 1024 ** 3;
const status = {
  floor: { freeBytes: 19.1 * GiB, totalBytes: 926 * GiB, floorBytes: 20 * GiB, belowFloor: true },
  usage: {
    buckets: [
      { bucket: 'repository-tasks', available: true, bytes: 51 * GiB },
      { bucket: 'ordinary-tasks', available: true, bytes: 132 * GiB },
      { bucket: 'releases', available: false, code: 'ENOENT', stage: 'lstat' },
    ],
    bucketsMeasuredAt: '2026-12-02T16:00:00.000Z',
  },
  retention: {
    mode: 'report',
    finishedAt: '2026-12-02T16:10:00.000Z',
    freedBytes: 0,
    kept: { 'owner-live:session-running': 3, 'recently-active': 2 },
    decisions: [
      {
        directory: '/repo/.claude/worktrees/a',
        bucket: 'mgmt-worktrees',
        action: 'keep',
        reason: 'owner-live',
      },
      {
        directory: '/repo/.claude/worktrees/idle-one',
        bucket: 'mgmt-worktrees',
        action: 'retire',
        reason: 'closed-and-idle',
        outcome: 'reported',
      },
      {
        directory: '/tasks/old-task',
        bucket: 'ordinary-tasks',
        action: 'drop-caches',
        reason: 'idle',
        outcome: 'reported',
      },
    ],
  },
  retentionPreview: null,
};

afterEach(() => cleanup());

describe('parseDiskStatus', () => {
  it('orders buckets by size, lists only reclaimable decisions and keeps keep counts', () => {
    const view = parseDiskStatus(status);
    expect(view.floor).toMatchObject({ belowFloor: true, totalBytes: 926 * GiB });
    expect(view.buckets.map((bucket) => bucket.name)).toEqual([
      'ordinary-tasks',
      'repository-tasks',
    ]);
    expect(view.unmeasuredBuckets).toEqual(['releases']);
    expect(view.retention?.reclaim.map((item) => item.action)).toEqual(['retire', 'drop-caches']);
    expect(view.retention?.kept[0]).toEqual({ reason: 'owner-live:session-running', count: 3 });
  });

  it('falls back to the dry run and tolerates missing or malformed parts', () => {
    const view = parseDiskStatus({
      floor: { freeBytes: 'x' },
      usage: null,
      retention: null,
      retentionPreview: { ...status.retention, dryRunFor: 'apply' },
    });
    expect(view.floor).toBeNull();
    expect(view.buckets).toEqual([]);
    expect(view.retention?.preview).toBe(true);
    expect(parseDiskStatus(null).retention).toBeNull();
  });
});

describe('DiskView', () => {
  it('shows the named state, what can be reclaimed and what is using space', async () => {
    api.status = 200;
    api.body = status;
    render(
      <MemoryRouter>
        <DiskView />
      </MemoryRouter>,
    );
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByRole('alert').textContent).toContain(
      'Not enough disk: 19.1 GB free, need 20 GB',
    );
    expect(screen.getByText('Retire')).toBeTruthy();
    expect(screen.getByText('worktrees/idle-one').getAttribute('title')).toBe(
      '/repo/.claude/worktrees/idle-one',
    );
    expect(screen.getByText(/report mode/)).toBeTruthy();
    expect(screen.getByText(/3 owner-live:session-running/)).toBeTruthy();
    expect(screen.getByText('ordinary-tasks')).toBeTruthy();
    expect(screen.getByText('132 GB')).toBeTruthy();
    expect(screen.getByText(/Not measured: releases/)).toBeTruthy();
  });

  it('reports an unreadable status with a retry instead of an empty page', async () => {
    api.status = 503;
    api.body = { error: 'Disk status unavailable' };
    render(
      <MemoryRouter>
        <DiskView />
      </MemoryRouter>,
    );
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByRole('alert').textContent).toContain('Disk status unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('says retention is turned off instead of promising a sweep', async () => {
    api.status = 200;
    api.body = { ...status, retention: null, retentionPreview: null, retentionMode: 'off' };
    render(
      <MemoryRouter>
        <DiskView />
      </MemoryRouter>,
    );
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByText(/Disk retention is turned off/)).toBeTruthy();
    expect(screen.queryByText(/runs 10 minutes after start/)).toBeNull();
  });
});
