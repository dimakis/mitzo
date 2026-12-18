import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionPromptStore } from '../session-prompt-store.js';

// The runtime owns ordering only: the real service and dispatch port are
// replaced so the test controls drain and observes the store's lifetime.
const drained = vi.fn();
vi.mock('../session-prompt-dispatch.js', () => ({
  createSessionPromptPort: () => ({ close() {} }),
}));
vi.mock('../session-prompt-service.js', () => ({
  SessionPromptService: class {
    constructor(readonly store: SessionPromptStore) {}
    start() {}
    async drain() {
      drained();
    }
  },
}));

const runtime = await import('../session-prompt-runtime.js');
const { createStoppedChatFollowUpRuntime } = await import('../stopped-chat-follow-up.js');

const login = { id: 'login-current', expiresAt: Date.now() + 60_000 };
let dir: string | undefined;
afterEach(async () => {
  await runtime.closeSessionPrompts();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  drained.mockClear();
});

describe('session prompt runtime shutdown order', () => {
  it('keeps the store open for a requester wake after dispatch stops (#1617)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mitzo-prompt-runtime-'));
    runtime.initializeSessionPrompts(join(dir, 'prompts.db'), {} as never);
    const followUp = createStoppedChatFollowUpRuntime({
      launches: () =>
        ({
          forSession: () => [{ childSessionId: 'child', sourceSessionId: 'term-1' }],
        }) as never,
      sessionTitle: () => 'worker',
      currentLogin: (id) => (id === login.id ? login : undefined),
      prompts: () => runtime.getSessionPromptStore(),
    });

    // Shutdown step 1: timers and dispatch stop before live turns are interrupted.
    await runtime.stopSessionPromptDispatch();
    expect(drained).toHaveBeenCalledOnce();
    expect(() => runtime.getSessionPrompts()).toThrow(/not available/);

    // A turn the shutdown interrupted settles afterwards: its wake is queued
    // durably for the next process instead of failing (interruption_wake_failed).
    followUp.stopped({
      sessionId: 'child',
      commandId: 'cmd-1',
      cause: 'runtime_ended',
      uncertainOperations: 0,
      authSessionId: login.id,
    });
    const [notice, ...others] = runtime.getSessionPromptStore().deliveries();
    expect(others).toEqual([]);
    expect(notice).toMatchObject({
      attribution: 'mitzo',
      // A Mitzo notice's subject is attribution only (#1661).
      senderSessionId: null,
      aboutSessionId: 'child',
      recipientSessionId: 'term-1',
      state: 'pending',
    });

    // Shutdown's last step closes the store.
    await runtime.closeSessionPrompts();
    expect(drained).toHaveBeenCalledOnce();
    expect(() => runtime.getSessionPromptStore()).toThrow(/not available/);
  });

  it('closes directly when dispatch was never stopped', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mitzo-prompt-runtime-'));
    runtime.initializeSessionPrompts(join(dir, 'prompts.db'), {} as never);
    await runtime.closeSessionPrompts();
    expect(drained).toHaveBeenCalledOnce();
    expect(() => runtime.getSessionPromptStore()).toThrow(/not available/);
    // A fresh controller can initialize again.
    runtime.initializeSessionPrompts(join(dir, 'prompts-2.db'), {} as never);
    expect(runtime.getSessionPromptStore()).toBeDefined();
  });
});
