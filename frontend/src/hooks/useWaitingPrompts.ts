import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { isWaitingPrompt, type FinishedMessage, type MessageReplyContext } from '@mitzo/protocol';
import { useMitzoStore } from '@mitzo/client/hooks';
import { apiFetch } from '../lib/api-fetch';

/** A prompt the server already holds, shown in "Up next" until its turn starts. */
export interface WaitingPrompt {
  id: string;
  text: string;
  images: string[];
  replyTo?: MessageReplyContext;
}

export interface WaitingPrompts {
  /** The conversation without the prompts listed in `waiting`. */
  transcript: FinishedMessage[];
  waiting: WaitingPrompt[];
  cancelling: string | null;
  notice: string;
  cancel(id: string): Promise<void>;
  dismissNotice(): void;
}

const NO_REPLIES: Record<string, string> = {};
const NONE: ReadonlySet<string> = new Set();
/** A just-accepted prompt may reach the server's list a moment after its state. */
const RECHECK_MS = 1000;
const ServerQueue = z.object({
  queued: z.array(z.object({ id: z.string() })),
  hasMore: z.boolean().optional(),
});

const withId = (ids: ReadonlySet<string>, id: string) => new Set([...ids, id]);

/** IDs the server still holds; undefined when its list cannot settle absence. */
async function readServerQueue(
  sessionId: string,
  signal: AbortSignal,
): Promise<Set<string> | undefined> {
  const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/codex-queue`, {
    signal,
  });
  if (!response.ok) throw Error(`Queue read refused (${response.status})`);
  const { queued, hasMore } = ServerQueue.parse(await response.json());
  return hasMore ? undefined : new Set(queued.map(({ id }) => id));
}

/**
 * Split a conversation into its transcript and the operator prompts waiting on
 * the server. Only a prompt returned in `waiting` is left out of `transcript`,
 * so a prompt is always visible in one of the two.
 */
export function useWaitingPrompts(
  sessionId: string | null | undefined,
  messages: FinishedMessage[],
  replySources: Record<string, string> = NO_REPLIES,
): WaitingPrompts {
  const queueRevision = useMitzoStore((state) => state.queueRevision);
  /** Stored as queued, but the server no longer holds it (it started or failed). */
  const [released, setReleased] = useState(NONE);
  const [cancelled, setCancelled] = useState(NONE);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [check, setCheck] = useState(0);
  const session = useRef(sessionId);
  session.current = sessionId;

  useEffect(() => {
    setReleased(NONE);
    setCancelled(NONE);
    setCancelling(null);
    setNotice('');
  }, [sessionId]);

  const candidates = useMemo(() => {
    const waiting = messages.filter(isWaitingPrompt);
    if (!waiting.length) return waiting;
    // A reply proves the prompt started, even if its running state is late.
    const answered = new Set(Object.values(replySources));
    for (const message of messages)
      if (message.replyToMessageId) answered.add(message.replyToMessageId);
    return waiting.filter((message) => !answered.has(message.messageId));
  }, [messages, replySources]);

  // The stored state can outlive the prompt (a failed dispatch records none).
  // Ask the server before leaving a prompt in "Up next" indefinitely.
  const admitted = candidates
    .filter((message) => message.commandState === 'queued')
    .map((message) => message.messageId)
    .join('\n');
  useEffect(() => {
    if (!sessionId || !admitted) return;
    const ids = admitted.split('\n');
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reconcile = async (final: boolean): Promise<void> => {
      const held = await readServerQueue(sessionId, signal);
      if (signal.aborted || !held) return;
      const absent = ids.filter((id) => !held.has(id));
      if (absent.length && !final) {
        timer = setTimeout(() => void reconcile(true).catch(report), RECHECK_MS);
        return;
      }
      setReleased((current) => {
        const next = new Set([...current].filter((id) => !held.has(id)));
        for (const id of absent) next.add(id);
        return next.size === current.size && [...next].every((id) => current.has(id))
          ? current
          : next;
      });
    };
    // An unreadable queue keeps the stored state: the prompt stays in "Up next".
    const report = (cause: unknown) => {
      if (signal.aborted) return;
      console.warn('Waiting prompts could not be checked', {
        code: 'waiting_prompts_unverified',
        stage: 'read_queue',
        sessionId,
        cause: cause instanceof Error ? cause.name : typeof cause,
      });
    };
    void reconcile(false).catch(report);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, admitted, queueRevision, check]);

  const { transcript, waiting } = useMemo(() => {
    const listed = candidates.filter(
      ({ messageId }) => !released.has(messageId) && !cancelled.has(messageId),
    );
    const hidden = new Set(listed.map(({ messageId }) => messageId));
    return {
      transcript:
        hidden.size || cancelled.size
          ? messages
              .filter(({ messageId }) => !hidden.has(messageId))
              .map((message) =>
                cancelled.has(message.messageId) && isWaitingPrompt(message)
                  ? { ...message, commandState: 'cancelled' as const }
                  : message,
              )
          : messages,
      waiting: listed.map((message): WaitingPrompt => ({
        id: message.messageId,
        text: message.blocks.find((block) => block.blockType === 'text')?.content ?? '',
        images: message.images ?? [],
        ...(message.inReplyTo ? { replyTo: message.inReplyTo } : {}),
      })),
    };
  }, [candidates, released, cancelled, messages]);

  const cancel = useCallback(
    async (id: string) => {
      if (!sessionId || cancelling) return;
      const current = () => session.current === sessionId;
      setCancelling(id);
      setNotice('');
      try {
        // The server settles this against the turn starting: exactly one wins.
        const response = await apiFetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/${encodeURIComponent(id)}/cancel`,
          { method: 'POST', signal: AbortSignal.timeout(15000) },
        );
        if (!current()) return;
        if (response.ok) setCancelled((ids) => withId(ids, id));
        else if (response.status === 409)
          setNotice('Not cancelled. This prompt may have already started.');
        else throw Error(`Cancel refused (${response.status})`);
      } catch (cause) {
        console.warn('Waiting prompt could not be cancelled', {
          code: 'waiting_prompt_cancel_unconfirmed',
          stage: 'cancel',
          sessionId,
          commandId: id,
          cause: cause instanceof Error ? cause.name : typeof cause,
        });
        if (current()) setNotice('Could not confirm the cancellation. The prompt may still run.');
      } finally {
        if (current()) {
          setCancelling(null);
          setCheck((value) => value + 1);
        }
      }
    },
    [sessionId, cancelling],
  );
  const dismissNotice = useCallback(() => setNotice(''), []);

  return { transcript, waiting, cancelling, notice, cancel, dismissNotice };
}
