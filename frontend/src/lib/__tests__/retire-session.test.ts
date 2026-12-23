import { afterEach, expect, it, vi } from 'vitest';
import { describeRetirementFailures, setSessionRetired } from '../retire-session';

afterEach(() => vi.unstubAllGlobals());

function respond(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

it('returns the failed steps of an applied retirement instead of reporting success', async () => {
  respond(200, {
    status: 'retired',
    retired: { at: 1, by: 'operator' },
    pausedTimers: [],
    whileRunning: true,
    failures: [{ stage: 'timers', code: 'prompt_queue_unavailable' }],
  });
  await expect(setSessionRetired('w1', true)).resolves.toEqual({
    failures: [{ stage: 'timers', code: 'prompt_queue_unavailable' }],
    whileRunning: true,
    stoppedWatches: 0,
    heldTimers: 0,
  });
  expect(vi.mocked(fetch).mock.calls[0]![0]).toContain('/api/sessions/w1/retire');
});

it('reads the Reopen receipt and throws when nothing was applied', async () => {
  respond(200, {
    status: 'reopened',
    resumedTimers: ['t1'],
    heldTimers: ['t2'],
    stoppedWatches: 2,
    failures: [],
  });
  await expect(setSessionRetired('w1', false)).resolves.toMatchObject({
    failures: [],
    stoppedWatches: 2,
    heldTimers: 1,
  });
  respond(404, { error: 'Session not found' });
  await expect(setSessionRetired('w1', true)).rejects.toThrow('Session not found');
});

it('describes failed steps in words', () => {
  expect(
    describeRetirementFailures([
      { stage: 'timers', code: 'prompt_queue_unavailable' },
      { stage: 'watches', code: 'step_failed' },
    ]),
  ).toBe(
    'pausing its timers and queued prompts (prompt_queue_unavailable); stopping its PR Watches (step_failed)',
  );
});
