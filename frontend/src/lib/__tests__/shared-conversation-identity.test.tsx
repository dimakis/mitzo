// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { SLOW_REFRESH_MS, sharedIdentityState } from '../shared-conversation-identity';
import { useSlowFlag } from '../../hooks/useSlowFlag';

const base = { stale: false, hasView: true, refreshing: false, slow: false, userInitiated: false };

describe('sharedIdentityState', () => {
  it('keeps routine fast refreshes invisible', () => {
    expect(sharedIdentityState(base)).toBe('current');
    expect(sharedIdentityState({ ...base, refreshing: true })).toBe('current');
  });
  it('reports loading for the first load, slow refreshes and user-initiated refreshes', () => {
    expect(sharedIdentityState({ ...base, hasView: false })).toBe('loading');
    expect(sharedIdentityState({ ...base, refreshing: true, slow: true })).toBe('loading');
    expect(sharedIdentityState({ ...base, refreshing: true, userInitiated: true })).toBe('loading');
    expect(sharedIdentityState({ ...base, userInitiated: true })).toBe('current');
  });
  it('reports stale over every other state', () => {
    expect(sharedIdentityState({ ...base, stale: true, hasView: false, refreshing: true })).toBe(
      'stale',
    );
  });
});

describe('useSlowFlag', () => {
  afterEach(() => vi.useRealTimers());

  it('surfaces only refreshes that outlast the threshold', () => {
    vi.useFakeTimers();
    const h = renderHook(({ active }) => useSlowFlag(active, SLOW_REFRESH_MS), {
      initialProps: { active: false },
    });
    const samples: boolean[] = [];
    // Ten seconds of 300 ms refreshes every 2 s: the old flashing pattern.
    for (let i = 0; i < 5; i++) {
      h.rerender({ active: true });
      samples.push(h.result.current);
      act(() => vi.advanceTimersByTime(300));
      samples.push(h.result.current);
      h.rerender({ active: false });
      samples.push(h.result.current);
      act(() => vi.advanceTimersByTime(1700));
    }
    expect(samples.every((value) => value === false)).toBe(true);

    h.rerender({ active: true });
    act(() => vi.advanceTimersByTime(SLOW_REFRESH_MS - 1));
    expect(h.result.current).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(h.result.current).toBe(true);
    h.rerender({ active: false });
    expect(h.result.current).toBe(false);
  });
});
