// In-app navigation for code outside React (native push taps).
// Setting window.location reloads the WebView with no splash, which shows a
// black screen until the bundle boots again. A path requested before the router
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
