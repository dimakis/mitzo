import type { Route } from '@playwright/test';

/**
 * Every ordinary chat reads its operator reactions and records first views
 * of agent messages. Offline specs with a strict API list answer those routes
 * as "no reactions yet" so their own request assertions stay unchanged.
 */
export function fulfillMessageReactions(route: Route, path: string): Promise<void> | undefined {
  if (!path.startsWith('/api/message-reactions/')) return undefined;
  const method = route.request().method();
  if (method === 'POST') return route.fulfill({ json: { recorded: 0 } });
  if (method === 'PUT') return route.fulfill({ json: { event: null, current: null } });
  return route.fulfill({ json: { reactions: {} } });
}
