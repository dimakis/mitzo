import { describe, it, expect } from 'vitest';
import { sessionRoutes } from '../src/session-routes.js';

describe('sessionRoutes', () => {
  it('spells the session list with an optional limit', () => {
    expect(sessionRoutes.list()).toBe('/api/sessions');
    expect(sessionRoutes.list({ limit: 30 })).toBe('/api/sessions?limit=30');
  });

  it('encodes session ids', () => {
    expect(sessionRoutes.meta('a/b c')).toBe('/api/sessions/a%2Fb%20c/meta');
    expect(sessionRoutes.rename('a/b')).toBe('/api/sessions/a%2Fb/rename');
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
});
