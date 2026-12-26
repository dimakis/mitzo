import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MessageReactionsApiClient,
  type MessageReaction,
  type MessageReactionChange,
  type MessageReactionLevel,
  type MessageReactionTag,
} from '@mitzo/client';
import { apiFetch } from './api-fetch';
import { createBrowserId } from './browser-crypto';

/** Operator feedback on agent messages. Never sent to an agent. */
export type { MessageReaction };
export type ReactionLevel = MessageReactionLevel;
export type ReactionTag = MessageReactionTag;
export type ReactionChange = MessageReactionChange;
export const REACTIONS: ReadonlyArray<{ level: ReactionLevel; emoji: string; label: string }> = [
  { level: 2, emoji: '❤️', label: 'Very good' },
  { level: 1, emoji: '👍', label: 'Good' },
  { level: -1, emoji: '👎', label: "Don't like it" },
  { level: -2, emoji: '😠', label: 'Very bad' },
];
export const REACTION_TAGS: ReadonlyArray<readonly [ReactionTag, string]> = [
  ['concise', 'Concise'],
  ['caught_it', 'Caught it'],
  ['decision_ready', 'Decision-ready'],
  ['insight', 'Insight'],
  ['wrong', 'Wrong'],
  ['lazy', 'Lazy'],
  ['sycophantic', 'Sycophantic'],
];

const api = new MessageReactionsApiClient(apiFetch);
type Reactions = Record<string, MessageReaction>;
const withValue = (current: Reactions, messageId: string, value: MessageReaction | null) => {
  const next = { ...current };
  if (value) next[messageId] = value;
  else delete next[messageId];
  return next;
};

/**
 * The operator's reactions in one chat. Changes apply optimistically and are
 * sent in order per message; only the latest change of a message may settle
 * or revert it, so the screen follows the server's final state.
 */
export function useMessageReactions(conversationId: string | undefined) {
  const [reactions, setReactions] = useState<Reactions>({});
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [failed, setFailed] = useState<string | null>(null);
  const confirmed = useRef<Reactions>({});
  const latest = useRef(new Map<string, number>());
  const queues = useRef(new Map<string, Promise<unknown>>());
  // Messages changed in this chat since it opened, and the server's reply for
  // each (null = cleared). Both are newer than any load still in flight.
  const changed = useRef(new Set<string>());
  const settled = useRef(new Map<string, MessageReaction | null>());
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    setReactions({});
    setFailed(null);
    confirmed.current = {};
    latest.current = new Map();
    queues.current = new Map();
    changed.current = new Set();
    settled.current = new Map();
    if (!conversationId) return;
    setLoadState('loading');
    const controller = new AbortController();
    api.load(conversationId, controller.signal).then(
      (loaded) => {
        let base: Reactions = { ...loaded };
        for (const [id, value] of settled.current) base = withValue(base, id, value);
        confirmed.current = base;
        // A change made or saved while loading wins over the loaded snapshot.
        setReactions((current) => {
          let next = base;
          for (const id of changed.current) next = withValue(next, id, current[id] ?? null);
          return next;
        });
        setLoadState('ready');
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadState('failed');
        console.warn('[mitzo] Reactions not loaded', {
          code: 'reactions_load_failed',
          conversationId,
          error: String(error),
        });
      },
    );
    return () => controller.abort();
  }, [conversationId, attempt]);

  const react = useCallback(
    async (messageId: string, change: ReactionChange) => {
      if (!conversationId) return;
      const owner = generation.current;
      const seq = (latest.current.get(messageId) ?? 0) + 1;
      latest.current.set(messageId, seq);
      changed.current.add(messageId);
      setFailed(null);
      setReactions((current) =>
        withValue(current, messageId, change ? { tags: [], why: null, ...change } : null),
      );
      const send = (queues.current.get(messageId) ?? Promise.resolve()).then(() =>
        api.react(conversationId, messageId, change, createBrowserId()),
      );
      queues.current.set(
        messageId,
        send.catch(() => undefined),
      );
      // A late reply from a chat the operator has left settles nothing here.
      const current = () => generation.current === owner && latest.current.get(messageId) === seq;
      try {
        const saved = await send;
        if (generation.current !== owner) return;
        settled.current.set(messageId, saved);
        confirmed.current = withValue(confirmed.current, messageId, saved);
        if (current()) setReactions((state) => withValue(state, messageId, saved));
      } catch (error) {
        console.warn('[mitzo] Reaction not saved', {
          code: 'reaction_save_failed',
          conversationId,
          messageId,
          error: String(error),
        });
        if (current()) {
          // Nothing of ours reached the server: a load still in flight decides.
          if (!settled.current.has(messageId)) changed.current.delete(messageId);
          setReactions((state) =>
            withValue(state, messageId, confirmed.current[messageId] ?? null),
          );
          setFailed(messageId);
        }
      }
    },
    [conversationId],
  );
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { reactions, react, failed, loadState, reload };
}

const FLUSH_MS = 3000;

/**
 * First-visibility tracking for agent messages: one observer per chat,
 * deduplicated and sent in batches. observe(element, id) is stable; React
 * calls it with null when the message unmounts.
 */
export function useMessageViews(conversationId: string | undefined) {
  const seen = useRef(new Set<string>());
  const pending = useRef(new Set<string>());
  const registered = useRef(new Map<string, Element>());
  const ids = useRef(new WeakMap<Element, string>());
  const observer = useRef<IntersectionObserver | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const messageIds = [...pending.current];
    pending.current.clear();
    if (!conversationId || !messageIds.length) return;
    api.recordViews(conversationId, messageIds).catch((error: unknown) =>
      console.warn('[mitzo] Message views not recorded', {
        code: 'message_views_failed',
        conversationId,
        count: messageIds.length,
        error: String(error),
      }),
    );
  }, [conversationId]);

  useEffect(() => {
    seen.current = new Set();
    pending.current = new Set();
    if (!conversationId || typeof IntersectionObserver === 'undefined') return;
    const current = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = ids.current.get(entry.target);
          if (!entry.isIntersecting || !id || seen.current.has(id)) continue;
          seen.current.add(id);
          pending.current.add(id);
          current.unobserve(entry.target);
        }
        if (pending.current.size && !timer.current) timer.current = setTimeout(flush, FLUSH_MS);
      },
      { threshold: 0.5 },
    );
    observer.current = current;
    // Messages that mounted before this effect ran are observed now.
    for (const element of registered.current.values()) current.observe(element);
    const hidden = () => document.visibilityState === 'hidden' && flush();
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      current.disconnect();
      observer.current = null;
      flush();
    };
  }, [conversationId, flush]);

  return useCallback((element: Element | null, messageId: string) => {
    const previous = registered.current.get(messageId);
    if (previous && previous !== element) {
      observer.current?.unobserve(previous);
      registered.current.delete(messageId);
    }
    if (!element) return;
    registered.current.set(messageId, element);
    ids.current.set(element, messageId);
    if (!seen.current.has(messageId)) observer.current?.observe(element);
  }, []);
}
