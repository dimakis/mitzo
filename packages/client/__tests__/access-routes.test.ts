import { describe, it, expect } from 'vitest';
import { sessionAccessRoutes, webSearchConsentRoutes } from '../src/access-routes.js';

describe('sessionAccessRoutes', () => {
  it('spells what a chat may reach, encoding its id', () => {
    expect(sessionAccessRoutes.access('s1')).toBe('/api/sessions/s1/access');
    expect(sessionAccessRoutes.access('a/b c')).toBe('/api/sessions/a%2Fb%20c/access');
  });

  it("spells a chat's reusable grants and one grant", () => {
    expect(sessionAccessRoutes.grants('s1')).toBe('/api/sessions/s1/access-grants');
    expect(sessionAccessRoutes.grant('s1', 'g1')).toBe('/api/sessions/s1/access-grants/g1');
  });

  it("spells the chat's PR Watch routes under its grants", () => {
    expect(sessionAccessRoutes.prMonitor('s1')).toBe('/api/sessions/s1/access-grants/pr-monitor');
    expect(sessionAccessRoutes.prWatch('s1', 'w1')).toBe(
      '/api/sessions/s1/access-grants/pr-watch/w1',
    );
    expect(sessionAccessRoutes.prWatch('s1', 'w1', { revoke: false })).toBe(
      '/api/sessions/s1/access-grants/pr-watch/w1',
    );
    expect(sessionAccessRoutes.prWatch('s1', 'w1', { revoke: true })).toBe(
      '/api/sessions/s1/access-grants/pr-watch/w1/revoke',
    );
  });

  it('encodes chat, grant and subscription ids', () => {
    expect(sessionAccessRoutes.grants('a/b c')).toBe('/api/sessions/a%2Fb%20c/access-grants');
    expect(sessionAccessRoutes.grant('a/b', 'g/1')).toBe('/api/sessions/a%2Fb/access-grants/g%2F1');
    expect(sessionAccessRoutes.prMonitor('a/b')).toBe(
      '/api/sessions/a%2Fb/access-grants/pr-monitor',
    );
    expect(sessionAccessRoutes.prWatch('a/b', 'w/1', { revoke: true })).toBe(
      '/api/sessions/a%2Fb/access-grants/pr-watch/w%2F1/revoke',
    );
  });
});

describe('webSearchConsentRoutes', () => {
  it("reads one chat's consent by id and changes it without one", () => {
    expect(webSearchConsentRoutes.read('s1')).toBe('/api/chat/web-search-consent/s1');
    expect(webSearchConsentRoutes.read('a/b c')).toBe('/api/chat/web-search-consent/a%2Fb%20c');
    expect(webSearchConsentRoutes.update()).toBe('/api/chat/web-search-consent');
  });
});
