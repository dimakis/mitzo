import { z } from 'zod';
import { PrWatchCoverageRequestSchema } from '@mitzo/protocol';
import type { ApiFetch } from './api-client.js';

/** A PR Watch approval card: PR Watch asks to read one pushed repository
 * through the read-only GitHub connection. */
export const PrWatchCoverageCardSchema = PrWatchCoverageRequestSchema.extend({
  conversationTitle: z.string().nullable(),
});
export type PrWatchCoverageCard = z.infer<typeof PrWatchCoverageCardSchema>;
export type PrWatchCoverageDecision = 'approve' | 'decline';
export type PrWatchCoverageOutcome =
  { ok: true } | { ok: false; message: string; reauthorize?: boolean };

const ListSchema = z.object({ requests: z.array(PrWatchCoverageCardSchema) });

/** Explicit authenticated requests only; a refusal is returned, never retried. */
export class PrWatchCoverageApiClient {
  constructor(private fetch: ApiFetch) {}

  /** Cards across visible chats. A server without PR Watch (503) or without
   * this route (404) has none. */
  async list(signal?: AbortSignal): Promise<PrWatchCoverageCard[]> {
    const response = await this.fetch('/api/pr-monitor/coverage', {
      credentials: 'include',
      signal,
    });
    if (response.status === 503 || response.status === 404) return [];
    if (!response.ok) throw Error('PR Watch approvals could not be loaded. Refresh to retry.');
    return ListSchema.parse(await response.json()).requests;
  }

  /** One decision. Resolves with the server's refusal message so the card can
   * show it; a lost reply is reported as uncertain. */
  async decide(
    id: string,
    decision: PrWatchCoverageDecision,
    signal?: AbortSignal,
    /** Recent-reauthorization capability; required to approve. */
    csrf?: string,
  ): Promise<PrWatchCoverageOutcome> {
    let response: Response;
    try {
      response = await this.fetch(
        `/api/pr-monitor/coverage/${encodeURIComponent(id)}/${decision}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Mitzo-Access-Intent': 'manage-grants',
          },
          body: JSON.stringify(csrf ? { csrf } : {}),
          signal,
        },
      );
    } catch {
      return {
        ok: false,
        message: 'No reply from the server. The decision may have applied. Refreshing.',
        reauthorize: false,
      };
    }
    if (response.ok) return { ok: true };
    const body: unknown = await response.json().catch(() => null);
    const error = (body as { error?: unknown } | null)?.error;
    return {
      ok: false,
      // The step-up lapsed or was never given: the caller asks for identity.
      reauthorize:
        response.status === 403 &&
        (error === 'Recent reauthorization required' ||
          (body as { code?: unknown } | null)?.code === 'reauthorization_required'),
      message:
        typeof error === 'string' && error
          ? error
          : 'The decision was not recorded. Refresh and try again.',
    };
  }
}
