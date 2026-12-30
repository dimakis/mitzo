// In-app navigation for code outside React (native push taps, plain links).
// Setting window.location or following a plain link reloads the WebView with no
// splash, which shows a black screen until the bundle boots again, and leaves
// the old page holding device storage. A path requested before the router
// mounts (a cold-start tap) is kept and applied once it registers.

type Navigator = (path: string) => void;

let navigator: Navigator | undefined;
let pendingPath: string | undefined;

/** @internal test-only — forget the registered router and any held path */
export function _resetForTest(): void {
  navigator = undefined;
  pendingPath = undefined;
}

export function requestAppNavigation(path: string): void {
  if (navigator) navigator(path);
  else pendingPath = path;
}

export function registerAppNavigator(navigate: Navigator): () => void {
  navigator = navigate;
  const path = pendingPath;
  pendingPath = undefined;
  if (path) navigate(path);
  return () => {
    if (navigator === navigate) navigator = undefined;
  };
}

/**
 * The route a plain tap on a link should open inside the running app, or null
 * when the browser must handle it: another site, a new tab or download, a server
 * resource, an anchor on this page, or a link its own component already handled.
 */
export function inAppLinkPath(event: MouseEvent): string | null {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !(event.target instanceof Element)
  )
    return null;
  const link = event.target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement)) return null;
  if ((link.target && link.target !== '_self') || link.hasAttribute('download')) return null;
  // Compare scheme and host: a custom app scheme has an opaque URL origin.
  if (link.protocol !== location.protocol || link.host !== location.host) return null;
  if (link.getAttribute('href')!.startsWith('#')) return null;
  if (/^\/api(?:\/|$)/.test(link.pathname) || /\.[a-z0-9]+$/i.test(link.pathname)) return null;
  // An editor with unsaved work guards page unloads. Leave the browser's own
  // confirmation in charge instead of silently discarding that work.
  if (!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))) return null;
  return link.pathname + link.search + link.hash;
}
