import { afterEach, expect, it, vi } from 'vitest';
import type { SseRegistry } from '@mitzo/harness';

// Tests must never reach the developer's live local services through their
// default localhost URLs. vitest.config.ts points them at the discard port;
// this guard fails if that default silently returns.
const DISCARD = 'http://127.0.0.1:9';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('points host-service URLs at the discard port under the test environment', () => {
  expect(process.env.CONTEXGIN_URL).toBe(DISCARD);
  expect(process.env.YAPPER_PROXY_TARGET).toBe(DISCARD);
  // index.ts is the only reader of CENTAUR_URL.
  expect(process.env.CENTAUR_URL).toBe(DISCARD);
});

it('resolves the goal client and the health monitor to the discard port', async () => {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      requested.push(String(url));
      return new Response('{}', { status: 503 });
    }),
  );
  const goals = await import('../goal-client.js');
  goals.resetAvailability();
  await goals.createGoal('Guard title');

  vi.useFakeTimers();
  const { HealthMonitor } = await import('../health-monitor.js');
  const monitor = new HealthMonitor({ broadcast: vi.fn() } as unknown as SseRegistry);
  monitor.start();
  await vi.advanceTimersByTimeAsync(0);
  monitor.destroy();

  expect(requested.length).toBeGreaterThanOrEqual(3);
  for (const url of requested) expect(url.startsWith(`${DISCARD}/`)).toBe(true);
});
