import { describe, expect, it, vi } from 'vitest';
import { createStoppedChatFollowUp, stoppedTurnRequestId } from '../stopped-chat-follow-up.js';

const login = { id: 'login-current', expiresAt: Date.now() + 60_000 };
function fixture(overrides: Partial<Parameters<typeof createStoppedChatFollowUp>[0]> = {}) {
  const deps = {
    sessionTitle: vi.fn((id: string) => (id === 'child' ? 'kernel-v1.md r17' : undefined)),
    notify: vi.fn(),
    resolve: vi.fn(),
    requester: vi.fn((): string | undefined => 'seat-term'),
    currentLogin: vi.fn((id: string) => (id === login.id ? login : undefined)),
    wake: vi.fn(),
    ...overrides,
  };
  return { deps, followUp: createStoppedChatFollowUp(deps) };
}
const turn = {
  sessionId: 'child',
  commandId: 'cmd-1',
  cause: 'runtime_ended',
  uncertainOperations: 1,
  authSessionId: login.id,
};

describe('stopped chat follow-up', () => {
  it('raises Needs you for the requesting seat and wakes the requester once per command', () => {
    const { deps, followUp } = fixture();
    followUp.stopped(turn);
    expect(deps.notify).toHaveBeenCalledWith({
      id: 'stopped:child:cmd-1',
      sessionId: 'child',
      relatedSessionId: 'seat-term',
      title: 'kernel-v1.md r17 stopped',
      body: expect.stringMatching(
        /stopped mid-turn because its agent process stopped unexpectedly\. Nothing was re-run\. 1 tool call may or may not have taken effect.*Open it and send a message/,
      ),
    });
    const requestId = stoppedTurnRequestId('child', 'cmd-1');
    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(stoppedTurnRequestId('child', 'cmd-2')).not.toBe(requestId);
    expect(deps.wake).toHaveBeenCalledWith(
      {
        requestId,
        sessionId: 'seat-term',
        text: expect.stringMatching(/"kernel-v1\.md r17" \(child\), stopped mid-turn/),
      },
      login,
      'child',
    );
  });

  // 00:39: the login itself expired, so nothing could be woken until a sign-in.
  it('still raises Needs you but defers the wake when the login is no longer current', () => {
    const { deps, followUp } = fixture();
    followUp.stopped({ ...turn, cause: 'operator_login_expired', authSessionId: 'login-expired' });
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringMatching(/because the Mitzo sign-in that started it expired/),
      }),
    );
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('wakes nobody for a chat that no other chat started, or that started itself', () => {
    for (const requester of [undefined, 'child']) {
      const { deps, followUp } = fixture({ requester: vi.fn(() => requester) });
      followUp.stopped(turn);
      expect(deps.notify).toHaveBeenCalledOnce();
      expect(deps.wake).not.toHaveBeenCalled();
    }
  });

  it('says when Mitzo could not tell which tool calls were running', () => {
    const { deps, followUp } = fixture();
    followUp.stopped({ ...turn, uncertainOperations: undefined });
    expect(vi.mocked(deps.notify).mock.calls[0]![0].body).toMatch(
      /could not tell which tool calls/,
    );
  });

  it('keeps each step independent: a failing notice, lookup or wake never throws', () => {
    const { deps, followUp } = fixture({
      notify: vi.fn(() => {
        throw Error('notifications unavailable');
      }),
      sessionTitle: vi.fn(() => {
        throw Error('store closed');
      }),
      wake: vi.fn(() => {
        throw Error('recipient removed');
      }),
      resolve: vi.fn(() => {
        throw Error('store closed');
      }),
    });
    expect(() => followUp.stopped(turn)).not.toThrow();
    expect(deps.wake).toHaveBeenCalledOnce();
    expect(() => followUp.resumed('child')).not.toThrow();
  });

  it('resolves the chat when it resumes', () => {
    const { deps, followUp } = fixture();
    followUp.resumed('child');
    expect(deps.resolve).toHaveBeenCalledWith('child');
  });
});
