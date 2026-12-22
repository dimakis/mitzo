import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from './api-fetch';

/** Operator feedback on agent messages. Never sent to an agent. */
export type ReactionLevel = 2 | 1 | -1 | -2;
export const REACTIONS: ReadonlyArray<{ level: ReactionLevel; emoji: string; label: string }> = [
  { level: 2, emoji: '❤️', label: 'Very good' },
  { level: 1, emoji: '👍', label: 'Good' },
  { level: -1, emoji: '👎', label: "Don't like it" },
  { level: -2, emoji: '😠', label: 'Very bad' },
];
export const REACTION_TAGS = [
  ['concise', 'Concise'],
  ['caught_it', 'Caught it'],
  ['decision_ready', 'Decision-ready'],
  ['insight', 'Insight'],
  ['wrong', 'Wrong'],
  ['lazy', 'Lazy'],
  ['sycophantic', 'Sycophantic'],
] as const;
export type ReactionTag = (typeof REACTION_TAGS)[number][0];
export interface MessageReaction {
  level: ReactionLevel;
  tags: ReactionTag[];
  why: string | null;
}
export type ReactionChange = { level: ReactionLevel; tags?: ReactionTag[]; why?: string } | null;

const path = (conversationId: string) =>
  `/api/message-reactions/${encodeURIComponent(conversationId)}`;

/** The operator's reactions in one chat, with optimistic changes that revert on failure. */
export function useMessageReactions(conversationId: string | undefined) {
  const [reactions, setReactions] = useState<Record<string, MessageReaction>>({});
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    setReactions({});
    if (!conversationId) return;
    let live = true;
    apiFetch(path(conversationId))
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.json()) as { reactions: Record<string, MessageReaction> };
        if (live) setReactions(body.reactions);
      })
      .catch((error: unknown) =>
        console.warn('[mitzo] Reactions not loaded', {
          code: 'reactions_load_failed',
          conversationId,
          error: String(error),
        }),
      );
    return () => {
      live = false;
    };
  }, [conversationId]);

  const react = useCallback(
    async (messageId: string, change: ReactionChange) => {
      if (!conversationId) return;
      let previous: MessageReaction | undefined;
      const apply = (value: MessageReaction | undefined) =>
        setReactions((current) => {
          previous = current[messageId];
          const next = { ...current };
          if (value) next[messageId] = value;
          else delete next[messageId];
          return next;
        });
      apply(change ? { tags: [], why: null, ...change } : undefined);
      setFailed(null);
      try {
        const response = await apiFetch(
          `${path(conversationId)}/${encodeURIComponent(messageId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: crypto.randomUUID(), level: null, ...change }),
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } catch (error) {
        apply(previous);
        setFailed(messageId);
        console.warn('[mitzo] Reaction not saved', {
          code: 'reaction_save_failed',
          conversationId,
          messageId,
          error: String(error),
        });
      }
    },
    [conversationId],
  );
  return { reactions, react, failed };
}

const FLUSH_MS = 3000;

/** First-visibility tracking for agent messages: one observer, deduplicated, batched. */
export function useMessageViews(conversationId: string | undefined) {
  const seen = useRef(new Set<string>());
  const pending = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observer = useRef<IntersectionObserver | null>(null);
  const ids = useRef(new WeakMap<Element, string>());

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const messageIds = [...pending.current].slice(0, 100);
    messageIds.forEach((id) => pending.current.delete(id));
    if (!conversationId || !messageIds.length) return;
    apiFetch(`${path(conversationId)}/views`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageIds }),
      keepalive: true,
    })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      })
      .catch((error: unknown) =>
        console.warn('[mitzo] Message views not recorded', {
          code: 'message_views_failed',
          conversationId,
          count: messageIds.length,
          error: String(error),
        }),
      );
    if (pending.current.size) timer.current = setTimeout(flush, FLUSH_MS);
  }, [conversationId]);

  useEffect(() => {
    seen.current = new Set();
    pending.current = new Set();
    if (typeof IntersectionObserver === 'undefined') return;
    observer.current = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = ids.current.get(entry.target);
          if (!entry.isIntersecting || !id || seen.current.has(id)) continue;
          seen.current.add(id);
          pending.current.add(id);
          observer.current?.unobserve(entry.target);
        }
        if (pending.current.size && !timer.current) timer.current = setTimeout(flush, FLUSH_MS);
      },
      { threshold: 0.5 },
    );
    const hidden = () => document.visibilityState === 'hidden' && flush();
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      observer.current?.disconnect();
      observer.current = null;
      flush();
    };
  }, [flush]);

  return useCallback((element: Element | null, messageId: string) => {
    if (!element || seen.current.has(messageId)) return;
    ids.current.set(element, messageId);
    observer.current?.observe(element);
  }, []);
}
