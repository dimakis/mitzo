import { describe, expect, it } from 'vitest';
import { FIXTURE_TIME_MS, stabilised } from '../wire-capture.js';

describe('stabilised', () => {
  it("replaces this run's identifiers wherever they appear", () => {
    expect(
      stabilised(
        { sessionId: 'run-1', rows: [{ clientId: 'conn-9:run-1' }], note: 'about run-1' },
        { 'run-1': 'chat-a', 'conn-9': 'conn-fixture' },
      ),
    ).toEqual({
      sessionId: 'chat-a',
      rows: [{ clientId: 'conn-fixture:chat-a' }],
      note: 'about chat-a',
    });
  });

  it('fixes clock readings and leaves other numbers alone', () => {
    expect(
      stabilised(
        { completedAt: 1_796_000_000_000, idleMinutes: 3, rows: [{ lastEventAt: 5 }] },
        {},
      ),
    ).toEqual({
      completedAt: FIXTURE_TIME_MS,
      idleMinutes: 3,
      rows: [{ lastEventAt: FIXTURE_TIME_MS }],
    });
  });

  // An empty identifier would be inserted between every character of every string.
  it('refuses an empty identifier instead of scrambling the message', () => {
    expect(() => stabilised({ title: 'Parity text turn' }, { '': 'conn-fixture' })).toThrow(
      /conn-fixture.*empty/,
    );
  });
});
