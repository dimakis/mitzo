import { describe, it, expect } from 'vitest';
import { chatRuntimeRoutes, sessionLaunchRoutes, sessionRoutes } from '../src/session-routes.js';

describe('sessionRoutes', () => {
  it('spells the session list with an optional limit', () => {
    expect(sessionRoutes.list()).toBe('/api/sessions');
    expect(sessionRoutes.list({ limit: 30 })).toBe('/api/sessions?limit=30');
  });

  it('encodes session ids', () => {
    expect(sessionRoutes.meta('a/b c')).toBe('/api/sessions/a%2Fb%20c/meta');
    expect(sessionRoutes.rename('a/b')).toBe('/api/sessions/a%2Fb/rename');
    expect(sessionRoutes.remove('a/b')).toBe('/api/sessions/a%2Fb');
    expect(sessionRoutes.deletionPreview('a/b')).toBe('/api/sessions/a%2Fb/deletion-preview');
    expect(sessionRoutes.removalStep('a/b', 'keep-chat')).toBe('/api/sessions/a%2Fb/keep-chat');
  });

  it('requests a metadata refresh only when asked', () => {
    expect(sessionRoutes.meta('s1')).toBe('/api/sessions/s1/meta');
    expect(sessionRoutes.meta('s1', { refresh: true })).toBe('/api/sessions/s1/meta?refresh=1');
  });

  it('selects the saved messages or the transcript view', () => {
    expect(sessionRoutes.messages('s1')).toBe('/api/sessions/s1/messages');
    expect(sessionRoutes.messages('s1', { transcript: true })).toBe(
      '/api/sessions/s1/messages?transcript=1',
    );
  });

  it('deletes a chat, or archives it only when asked', () => {
    expect(sessionRoutes.remove('s1')).toBe('/api/sessions/s1');
    expect(sessionRoutes.remove('s1', { archive: false })).toBe('/api/sessions/s1');
    expect(sessionRoutes.remove('s1', { archive: true })).toBe('/api/sessions/s1?archive=1');
  });

  it('spells the removal review and its two steps', () => {
    expect(sessionRoutes.deletionPreview('s1')).toBe('/api/sessions/s1/deletion-preview');
    expect(sessionRoutes.removalStep('s1', 'prepare-deletion')).toBe(
      '/api/sessions/s1/prepare-deletion',
    );
    expect(sessionRoutes.removalStep('s1', 'keep-chat')).toBe('/api/sessions/s1/keep-chat');
  });
});

describe('sessionLaunchRoutes', () => {
  it('spells the operator defaults and the direct start', () => {
    expect(sessionLaunchRoutes.defaults()).toBe('/api/session-launch/defaults');
    expect(sessionLaunchRoutes.start()).toBe('/api/session-launch/requests/start');
  });

  it("reads one chat's requests and links", () => {
    expect(sessionLaunchRoutes.requests('s1')).toBe('/api/session-launch/requests?sessionId=s1');
    expect(sessionLaunchRoutes.requests('a/b c')).toBe(
      '/api/session-launch/requests?sessionId=a%2Fb%20c',
    );
  });

  it.each(['approve', 'cancel', 'resume', 'release'] as const)(
    'spells the %s decision on a request',
    (decision) => {
      expect(sessionLaunchRoutes.decide('p1', decision)).toBe(
        `/api/session-launch/requests/p1/${decision}`,
      );
    },
  );

  it('encodes proposal and chat ids', () => {
    expect(sessionLaunchRoutes.decide('p/1', 'approve')).toBe(
      '/api/session-launch/requests/p%2F1/approve',
    );
    expect(sessionLaunchRoutes.link('a/b', 'c d')).toBe('/api/session-launch/links/a%2Fb/c%20d');
  });
});

describe('chatRuntimeRoutes', () => {
  it('always asks for workspace defaults with the runtime capabilities', () => {
    expect(chatRuntimeRoutes.capabilities()).toBe(
      '/api/chat/runtime/capabilities?workspaceDefaults=1',
    );
  });

  it('scopes capabilities to a chat and a model account', () => {
    expect(chatRuntimeRoutes.capabilities({ sessionId: 'a/b' })).toBe(
      '/api/chat/runtime/capabilities?workspaceDefaults=1&sessionId=a%2Fb',
    );
    expect(chatRuntimeRoutes.capabilities({ sessionId: 's1', modelAccount: 'acct 1' })).toBe(
      '/api/chat/runtime/capabilities?workspaceDefaults=1&sessionId=s1&modelAccount=acct%201',
    );
  });

  it('refreshes the model list only for a named account', () => {
    expect(chatRuntimeRoutes.capabilities({ modelAccount: 'acct', refreshModels: true })).toBe(
      '/api/chat/runtime/capabilities?workspaceDefaults=1&modelAccount=acct&refreshModels=1',
    );
    expect(chatRuntimeRoutes.capabilities({ refreshModels: true })).toBe(
      '/api/chat/runtime/capabilities?workspaceDefaults=1',
    );
  });

  it('spells the local Codex fallback', () => {
    expect(chatRuntimeRoutes.localCodexCapabilities()).toBe('/api/chat/local-codex/capabilities');
  });
});
