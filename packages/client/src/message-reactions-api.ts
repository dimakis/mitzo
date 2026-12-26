import { z } from 'zod';
import type { ApiFetch } from './api-client.js';

/** Operator feedback on agent messages. The server never shows it to an agent. */
export const MessageReactionLevelSchema = z.union([
  z.literal(2),
  z.literal(1),
  z.literal(-1),
  z.literal(-2),
]);
export type MessageReactionLevel = z.infer<typeof MessageReactionLevelSchema>;
export const MessageReactionTagSchema = z.enum([
  'concise',
  'caught_it',
  'decision_ready',
  'insight',
  'wrong',
  'lazy',
  'sycophantic',
]);
export type MessageReactionTag = z.infer<typeof MessageReactionTagSchema>;
export const MessageReactionSchema = z.object({
  level: MessageReactionLevelSchema,
  tags: z.array(MessageReactionTagSchema),
  why: z.string().nullable(),
});
export type MessageReaction = z.infer<typeof MessageReactionSchema>;
/** null removes the operator's reaction. */
export type MessageReactionChange = {
  level: MessageReactionLevel;
  tags?: MessageReactionTag[];
  why?: string;
} | null;

const CurrentSchema = z.object({ reactions: z.record(z.string(), MessageReactionSchema) });
const SavedSchema = z.object({ current: MessageReactionSchema.nullable() });
const VIEW_BATCH = 100;

const base = (conversationId: string) =>
  `/api/message-reactions/${encodeURIComponent(conversationId)}`;

export class MessageReactionsApiClient {
  constructor(private fetch: ApiFetch) {}

  /** The operator's active reactions in one chat, keyed by message id. */
  async load(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, MessageReaction>> {
    const response = await this.fetch(base(conversationId), { credentials: 'include', signal });
    if (!response.ok) throw Error(`Reactions could not be loaded (HTTP ${response.status})`);
    return CurrentSchema.parse(await response.json()).reactions;
  }

  /** Set, change or remove one reaction. Resolves with the server's current reaction. */
  async react(
    conversationId: string,
    messageId: string,
    change: MessageReactionChange,
    requestId: string,
  ): Promise<MessageReaction | null> {
    const response = await this.fetch(`${base(conversationId)}/${encodeURIComponent(messageId)}`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, level: null, ...change }),
    });
    if (!response.ok) throw Error(`Reaction not saved (HTTP ${response.status})`);
    return SavedSchema.parse(await response.json()).current;
  }

  /** First views, sent in batches of at most 100 ids. */
  async recordViews(conversationId: string, messageIds: string[]): Promise<void> {
    for (let at = 0; at < messageIds.length; at += VIEW_BATCH) {
      const response = await this.fetch(`${base(conversationId)}/views`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIds: messageIds.slice(at, at + VIEW_BATCH) }),
        keepalive: true,
      });
      if (!response.ok) throw Error(`Message views not recorded (HTTP ${response.status})`);
    }
  }
}
