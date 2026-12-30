import { z } from 'zod';
import type { ApiFetch } from './api-client.js';

const QueueSchema = z.object({
  queued: z.array(z.object({ id: z.string(), editable: z.boolean().optional() })),
  hasMore: z.boolean().optional(),
});
const RefusalSchema = z.object({ code: z.string().optional() });

const EDIT_REFUSALS = {
  command_not_queued: 'not_queued',
  command_changed: 'changed',
  command_not_editable: 'not_editable',
  queue_control_refused: 'not_authorized',
} as const;
export type QueuedPromptEditOutcome = 'edited' | (typeof EDIT_REFUSALS)[keyof typeof EDIT_REFUSALS];

/** The prompts a conversation's own server queue holds, for Claude and Codex. */
export class ServerQueueApiClient {
  constructor(private fetch: ApiFetch) {}

  /** What the server still holds, by ID; undefined when its list cannot settle
   * absence. */
  async held(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Map<string, { editable: boolean }> | undefined> {
    const response = await this.fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue`,
      { signal },
    );
    if (!response.ok) throw Error(`Queue read refused (${response.status})`);
    const { queued, hasMore } = QueueSchema.parse(await response.json());
    return hasMore
      ? undefined
      : new Map(queued.map(({ id, editable = false }) => [id, { editable }]));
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

  /** Replace a waiting prompt's text. `from` is the wording being replaced, so
   * another device's edit is never overwritten unseen. Saving the same text
   * twice is safe. A lost reply or any other refusal settles nothing and throws. */
  async edit(
    sessionId: string,
    commandId: string,
    change: { from: string; text: string },
    signal?: AbortSignal,
  ): Promise<QueuedPromptEditOutcome> {
    const response = await this.fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/${encodeURIComponent(commandId)}/edit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
        signal,
      },
    );
    if (response.ok) return 'edited';
    const refusal = RefusalSchema.safeParse(await response.json().catch(() => null));
    const code = refusal.data?.code;
    if (code && code in EDIT_REFUSALS) return EDIT_REFUSALS[code as keyof typeof EDIT_REFUSALS];
    throw Error(`Edit refused (${response.status})`);
  }
}
