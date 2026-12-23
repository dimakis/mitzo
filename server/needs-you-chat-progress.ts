import type { SessionMeta } from '@mitzo/protocol';
import type { ChatProgress } from './notification-store.js';

/** The event-store reads Needs-you hygiene needs. */
export interface ChatProgressSource {
  getSession(sessionId: string): SessionMeta | null;
  lastPromptAt(sessionId: string): number | null;
  hasSessionEvents(sessionId: string): boolean;
}

/**
 * Needs-you hygiene (NotificationStore.retireStale). A chat is gone only on
 * positive evidence: archived (isHidden), or deleted (no session row and no
 * events left). A chat whose metadata is missing but whose events remain is
 * not gone; its latest prompt still shows whether it moved on. The seat
 * retirement field (`meta.retired`, from the chat retire work in #1675) joins
 * `gone` here when it lands.
 */
export function createNeedsYouChatProgress(source: ChatProgressSource): ChatProgress {
  return (sessionId) => {
    const meta = source.getSession(sessionId);
    if (meta?.isHidden) return { gone: true };
    const lastMessageAt = source.lastPromptAt(sessionId);
    if (!meta && lastMessageAt === null && !source.hasSessionEvents(sessionId))
      return { gone: true };
    return { gone: false, lastMessageAt };
  };
}
