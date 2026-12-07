import { describe, expect, it, vi } from 'vitest';
import type { SessionTimer } from '@mitzo/protocol';

vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn() }));
import { seatCheckIn, seatCheckInDetail, seatCheckInLabel } from '../useCosSeat';

const now = Date.parse('2026-12-06T12:00:00Z');
const timer = (patch: Partial<SessionTimer>): SessionTimer => ({
  id: 't',
  sessionId: 'term',
  prompt: 'Check in',
  intervalMinutes: 30,
  maxRuns: null,
  revision: 1,
  status: 'active',
  createdBy: 'user',
  sourceSessionId: null,
  createdAt: 1,
  updatedAt: 1,
  nextRunAt: now + 10 * 60_000,
  lastRunAt: null,
  runCount: 0,
  lastError: null,
  ...patch,
});
const read = (value: SessionTimer[] | null, error: string | null = null) => ({ value, error });

describe('seatCheckIn', () => {
  it('prefers the seat check-in over an earlier hand-made timer on the term chat', () => {
    const value = [
      timer({ id: 'legacy', nextRunAt: now + 5 * 60_000 }),
      timer({ id: 'seat', nextRunAt: now + 20 * 60_000, seatCheckIn: true }),
      timer({ id: 'other', sessionId: 'elsewhere', nextRunAt: now + 60_000 }),
    ];
    const state = seatCheckIn(read(value), 'term');
    expect(state).toMatchObject({ state: 'scheduled', timer: { id: 'seat' } });
    expect(seatCheckInDetail(state, now)).toMatch(/every 30 min \(seat check-in\)$/);
  });

  it('counts a legacy term timer when there is no seat check-in', () => {
    const state = seatCheckIn(read([timer({ id: 'legacy' })]), 'term');
    expect(state).toMatchObject({ state: 'scheduled', timer: { id: 'legacy' } });
    expect(seatCheckInDetail(state, now)).toMatch(/\(term chat timer\)$/);
  });

  it('reports a blocked timer with its reason rather than "No check-in"', () => {
    const state = seatCheckIn(
      read([
        timer({
          status: 'blocked',
          nextRunAt: null,
          lastError: 'Timer authorization expired or was revoked. Sign in and resume the timer.',
        }),
      ]),
      'term',
    );
    expect(state.state).toBe('blocked');
    expect(seatCheckInLabel(state, now)).toBe('Check-in blocked');
    expect(seatCheckInDetail(state, now)).toBe(
      'Blocked: the every-30-min term chat timer isn’t running. Timer authorization expired or was revoked. Sign in and resume the timer. Resume it from Needs you.',
    );
  });

  it('an active timer outranks a blocked one; paused and none are distinct', () => {
    expect(
      seatCheckIn(read([timer({ id: 'b', status: 'blocked', nextRunAt: null }), timer({})]), 'term')
        .state,
    ).toBe('scheduled');
    expect(seatCheckIn(read([timer({ status: 'paused', nextRunAt: null })]), 'term').state).toBe(
      'paused',
    );
    expect(seatCheckIn(read([timer({ status: 'cancelled' })]), 'term').state).toBe('none');
  });

  it('never claims "No check-in" before the timer list has been read', () => {
    expect(seatCheckInLabel(seatCheckIn(read(null), 'term'))).toBe('Check-in…');
    const failed = seatCheckIn(read(null, 'offline'), 'term');
    expect(seatCheckInLabel(failed)).toBe('Check-in unknown');
    expect(seatCheckInDetail(failed)).toBe('Timers couldn’t be read.');
  });
});
