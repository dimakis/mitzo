import { StrictMode } from 'react';
import type { Root } from 'react-dom/client';
import { MitzoStoreProvider } from '@mitzo/client/hooks';
import { App } from './App';
import { startAuthentication } from './lib/startup-auth';
import { preloadLandingPage } from './route-pages';
import { clientStore } from './client-store';
import './lib/session-activity-store';
import { reloadStaleWebClientOnReturn, reportResponseValidationFailures } from './lib/build-skew';

// A client running another release reports unreadable responses to the server
// log, and a stale web tab reloads when the user next returns to it.
reportResponseValidationFailures();
reloadStaleWebClientOnReturn();

void startAuthentication(location.pathname);
preloadLandingPage(location.pathname);

// Unregister any previously installed service workers — the SW was causing
// WS disconnects (code 1001) via clients.claim() on activate. For a tool
// running over Tailscale, offline caching provides no value.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((regs) => {
    for (const reg of regs) reg.unregister();
  });
}

/** Replaces the boot shell already painted into the root by `boot.tsx`. */
export function renderApp(root: Root): void {
  root.render(
    <StrictMode>
      <MitzoStoreProvider value={clientStore}>
        <App />
      </MitzoStoreProvider>
    </StrictMode>,
  );
}
