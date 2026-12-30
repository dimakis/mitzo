import { z } from 'zod';
import type { ApiFetch } from './api-client.js';

const QueueSchema = z.object({
  queued: z.array(z.object({ id: z.string() })),
  hasMore: z.boolean().optional(),
});
const RefusalSchema = z.object({ code: z.string().optional() });

/** The prompts a conversation's own server queue holds, for Claude and Codex. */
export class ServerQueueApiClient {
  constructor(private fetch: ApiFetch) {}

  /** IDs the server still holds; undefined when its list cannot settle absence. */
  async held(sessionId: string, signal?: AbortSignal): Promise<Set<string> | undefined> {
    const response = await this.fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue`,
      { signal },
    );
    if (!response.ok) throw Error(`Queue read refused (${response.status})`);
    const { queued, hasMore } = QueueSchema.parse(await response.json());
    return hasMore ? undefined : new Set(queued.map(({ id }) => id));
  }

  /** The server settles this against the turn starting: exactly one wins.
   * `not_queued` means the prompt already left the queue. Any other refusal or
   * a lost reply settles nothing and throws. */
  async cancel(
    sessionId: string,
    commandId: string,
    signal?: AbortSignal,
  ): Promise<'cancelled' | 'not_queued'> {
    const response = await this.fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/${encodeURIComponent(commandId)}/cancel`,
      { method: 'POST', signal },
    );
    if (response.ok) return 'cancelled';
    const refusal = RefusalSchema.safeParse(await response.json().catch(() => null));
    if (refusal.data?.code === 'command_not_queued') return 'not_queued';
    throw Error(`Cancel refused (${response.status})`);
  }
}
