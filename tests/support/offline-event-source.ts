import type { Page } from '@playwright/test';

/**
 * Offline chat stream for layout specs: welcomes the client on
 * `/api/chat/events` and answers its liveness probe like the real server.
 *
 * The client probes an idle stream every 10 s and replaces it when no `_probe`
 * echo arrives (`liveness_probe_timeout`). A stream that only says `welcome`
 * therefore resets mid-test whenever a slow browser keeps a test running past
 * that interval, and the reset's diagnostic beacon reaches the network. The
 * echo follows the accepted HTTP POST, matching the real HTTP→SSE round trip;
 * an HTTP 200 alone is not a probe acknowledgement. The POST itself still goes
 * through the spec's network routing.
 */
export async function installOfflineEventSource(
  page: Page,
  options: { connectionId: string; exposeAs?: string },
): Promise<void> {
  await page.addInitScript(({ connectionId, exposeAs }) => {
    const streams: OfflineEventSource[] = [];
    class OfflineEventSource extends EventTarget {
      readyState = 1;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(url: string) {
        super();
        if (!url.includes('/api/chat/events')) return;
        streams.push(this);
        if (exposeAs) (window as unknown as Record<string, unknown>)[exposeAs] = this;
        setTimeout(
          () =>
            this.dispatchEvent(
              new MessageEvent('welcome', { data: JSON.stringify({ connectionId }) }),
            ),
          0,
        );
      }
      close() {
        this.readyState = 2;
      }
    }
    window.EventSource = OfflineEventSource as unknown as typeof EventSource;
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await nativeFetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (
        response.ok &&
        init?.method === 'POST' &&
        new URL(url, location.href).pathname === '/api/chat/probe'
      ) {
        const { nonce } = JSON.parse(String(init.body)) as { nonce?: unknown };
        const target = streams.at(-1);
        if (typeof nonce !== 'string' || !target) throw new Error('Invalid offline probe');
        setTimeout(() => {
          if (target.readyState !== 1) return;
          target.onmessage?.(
            new MessageEvent('message', { data: JSON.stringify({ type: '_probe', nonce }) }),
          );
        }, 0);
      }
      return response;
    };
  }, options);
}
