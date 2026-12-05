// @vitest-environment jsdom
import { expect, it } from 'vitest';

// Run by live-service-port-guard.test.ts in a child Vitest whose environment
// sets NODE_ENV=production: the guard must load in a DOM suite and still refuse.
it('refuses a live service port from a DOM suite', async () => {
  const error = (await fetch('http://127.0.0.1:3100/__guard__').catch(
    (cause: unknown) => cause,
  )) as Error & { cause?: Error };
  expect(error.cause?.message).toContain('must not connect to live local service port 3100');
});
