// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const report = vi.hoisted(() => vi.fn());
vi.mock('../client-diagnostics', async (importOriginal) => ({
  routeSegment: (await importOriginal<typeof import('../client-diagnostics')>()).routeSegment,
  reportBootMilestones: report,
}));

import {
  interruptBootMilestones,
  markBootMilestone,
  noteBootRoute,
  resetBootMilestonesForTest,
  startBootMilestones,
} from '../boot-milestones';

let now = 0;
beforeEach(() => {
  vi.useFakeTimers();
  report.mockClear();
  resetBootMilestonesForTest();
  window.history.replaceState(null, '', '/');
  now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => {
  resetBootMilestonesForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const at = (ms: number, name: Parameters<typeof markBootMilestone>[0]) => {
  now = ms;
  markBootMilestone(name);
};

describe('boot milestones', () => {
  it('reports one cold boot once every milestone is reached, keeping the first time of each', () => {
    startBootMilestones();
    noteBootRoute('/');
    at(600, 'auth');
    at(1200, 'chats');
    at(1300, 'usable');
    at(1900, 'chats');
    expect(report).not.toHaveBeenCalled();
    at(2500, 'seats');
    at(4800, 'needs_you');
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith({
      milestones: {
        js_start: 100,
        auth: 600,
        chats: 1200,
        seats: 2500,
        needs_you: 4800,
        usable: 1300,
      },
      complete: true,
      startRoute: '',
    });
    at(9000, 'auth');
    vi.advanceTimersByTime(120_000);
    expect(report).toHaveBeenCalledOnce();
  });

  it('reports what it has 15 s after usable, when the seat band never loads', () => {
    startBootMilestones();
    at(700, 'auth');
    at(1400, 'usable');
    vi.advanceTimersByTime(14_999);
    expect(report).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(report).toHaveBeenCalledWith({
      milestones: {
        js_start: 100,
        auth: 700,
        chats: null,
        seats: null,
        needs_you: null,
        usable: 1400,
      },
      complete: true,
      startRoute: '',
    });
  });

  it('reports an incomplete boot at its 60 s deadline, and ignores marks before start', () => {
    at(50, 'auth');
    now = 100;
    startBootMilestones();
    at(800, 'chats');
    vi.advanceTimersByTime(60_000);
    expect(report).toHaveBeenCalledWith({
      milestones: {
        js_start: 100,
        auth: null,
        chats: 800,
        seats: null,
        needs_you: null,
        usable: null,
      },
      complete: false,
      startRoute: '',
    });
  });

  it('does not count Today as usable after the app opened on another screen', () => {
    window.history.replaceState(null, '', '/chat/abc');
    startBootMilestones();
    noteBootRoute('/chat/abc');
    at(600, 'auth');
    // The user navigates to Today within the deadline.
    noteBootRoute('/');
    at(9000, 'chats');
    at(9100, 'usable');
    vi.advanceTimersByTime(15_000);
    expect(report).not.toHaveBeenCalled();
    vi.advanceTimersByTime(45_000);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        complete: false,
        startRoute: 'chat',
        milestones: expect.objectContaining({ chats: 9000, usable: null }),
      }),
    );
  });

  it('does not count a launch that waited on a manual sign-in as usable', () => {
    startBootMilestones();
    interruptBootMilestones();
    at(20_000, 'auth');
    at(21_000, 'usable');
    vi.advanceTimersByTime(60_000);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        complete: false,
        milestones: expect.objectContaining({ auth: 20_000, usable: null }),
      }),
    );
  });
});
