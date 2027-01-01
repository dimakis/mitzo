import { z } from 'zod';
import type { ApiFetch } from './api-client.js';

/** One dismissed Needs-you item, as the reversible Dismissed view lists it. */
export const NeedsYouDismissalSchema = z.object({
  itemId: z.string(),
  title: z.string(),
  dismissedAt: z.number(),
});
export type NeedsYouDismissal = z.infer<typeof NeedsYouDismissalSchema>;
/** ok, or the HTTP status (0 when no reply arrived) for the caller's copy. */
export type NeedsYouDismissalOutcome = { ok: true } | { ok: false; status: number };

const ListSchema = z.object({ items: z.array(NeedsYouDismissalSchema) });

/**
 * Needs-you Dismiss: hides an item only. These routes never answer, approve
 * or resolve a request; a pending one stays answerable in its chat. A lost
 * reply is reported as status 0, never retried here.
 */
export class NeedsYouDismissalApiClient {
  constructor(private fetch: ApiFetch) {}

  async list(signal?: AbortSignal): Promise<NeedsYouDismissal[]> {
    const response = await this.fetch('/api/notifications/needs-you/dismissed', { signal });
    if (!response.ok) throw Error(`http_${response.status}`);
    return ListSchema.parse(await response.json()).items;
  }

  /** The title is the server's audit copy (240 characters kept), so a long
   * question's full text is trimmed before sending. */
  dismiss(item: { itemId: string; fingerprint: string; title: string }) {
    return this.post('dismiss', { ...item, title: item.title.slice(0, 240) });
  }

  restore(itemId: string) {
    return this.post('restore', { itemId });
  }

  private async post(
    action: 'dismiss' | 'restore',
    body: Record<string, string>,
  ): Promise<NeedsYouDismissalOutcome> {
    try {
      const response = await this.fetch(`/api/notifications/needs-you/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return response.ok ? { ok: true } : { ok: false, status: response.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }
}
