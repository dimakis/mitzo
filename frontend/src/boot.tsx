import { createRoot, type Root } from 'react-dom/client';
import { BootFailure, BootStatus } from './components/BootShell';

// Paint before chat storage hydrates. IndexedDB open and hydrate can each take
// up to 15 s; without a shell the WebView stays on its near-black background.
// The app modules still load only after hydration, because drafts and the
// outbox read storage when they are imported.
export async function bootApp(options: {
  container: HTMLElement;
  hydrate: () => Promise<void>;
  loadApp: () => Promise<{ renderApp: (root: Root) => void }>;
  diagnostics?: {
    install: () => void;
    boot: () => void;
    error: (source: 'boot', cause: unknown) => void;
  };
}): Promise<void> {
  options.diagnostics?.install();
  const root = createRoot(options.container);
  root.render(<BootStatus />);
  try {
    await options.hydrate();
  } catch {
    // Chat storage reported this failure with its own code and keeps retrying.
    // Missing payloads retain the existing fail-closed draft/outbox recovery behavior.
  }
  try {
    const { renderApp } = await options.loadApp();
    renderApp(root);
  } catch (cause: unknown) {
    console.error('[mitzo] App startup failed', {
      stage: 'load_app',
      code: 'app_bundle_load_failed',
      exceptionType: cause instanceof Error ? cause.name : 'Error',
    });
    options.diagnostics?.error('boot', cause);
    root.render(<BootFailure />);
    return;
  }
  options.diagnostics?.boot();
}
