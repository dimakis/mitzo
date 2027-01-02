import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isWaitingPrompt, type FinishedMessage, type MessageReplyContext } from '@mitzo/protocol';
import { ServerQueueApiClient, type QueuedPromptEditOutcome } from '@mitzo/client';
import { useMitzoStore } from '@mitzo/client/hooks';
import { apiFetch } from '../lib/api-fetch';

/** A prompt the server already holds, shown in "Up next" until its turn starts. */
export interface WaitingPrompt {
  id: string;
  text: string;
  images: string[];
  replyTo?: MessageReplyContext;
  /** Not yet accepted by the server, so there is nothing to cancel there. */
  sending: boolean;
  /** The server accepts a new wording for it. */
  editable: boolean;
}

/** `unconfirmed`: the reply was lost or unclear. Saving again is safe. */
export type WaitingPromptEditOutcome = QueuedPromptEditOutcome | 'unconfirmed';

export interface WaitingPrompts {
  /** The conversation without the prompts listed in `waiting`. */
  transcript: FinishedMessage[];
  waiting: WaitingPrompt[];
  cancelling: string | null;
  notice: string;
  cancel(id: string): Promise<void>;
  edit(id: string, change: { from: string; text: string }): Promise<WaitingPromptEditOutcome>;
  dismissNotice(): void;
}

const NONE: ReadonlySet<string> = new Set();
/** A just-accepted prompt may reach the server's list a moment after its state. */
const RECHECK_MS = 1000;
const serverQueue = new ServerQueueApiClient(apiFetch);

/** A saved wording, shown until the edit's own event or a newer one arrives. */
interface Saved {
  text: string;
  editedSeq?: number;
}
const NOTHING_SAVED: ReadonlyMap<string, Saved> = new Map();

const withId = (ids: ReadonlySet<string>, id: string) => new Set([...ids, id]);

/**
 * Split a conversation into its transcript and the operator prompts waiting on
 * the server. Only a prompt returned in `waiting` is left out of `transcript`,
 * so a prompt is always visible in one of the two.
 */
export function useWaitingPrompts(
  sessionId: string | null | undefined,
  messages: FinishedMessage[],
): WaitingPrompts {
  const queueRevision = useMitzoStore((state) => state.queueRevision);
  /** Stored as queued, but the server no longer holds it (it started or failed). */
  const [released, setReleased] = useState(NONE);
  const [cancelled, setCancelled] = useState(NONE);
  const [editable, setEditable] = useState(NONE);
  const [saved, setSaved] = useState(NOTHING_SAVED);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [check, setCheck] = useState(0);
  const session = useRef(sessionId);
  session.current = sessionId;

  useEffect(() => {
    setReleased(NONE);
    setCancelled(NONE);
    setEditable(NONE);
    setSaved(NOTHING_SAVED);
    setCancelling(null);
    setNotice('');
  }, [sessionId]);

  const candidates = useMemo(() => messages.filter(isWaitingPrompt), [messages]);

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
      const held = await serverQueue.held(sessionId, signal);
      if (signal.aborted || !held) return;
      setEditable((current) => {
        const next = new Set(ids.filter((id) => held.get(id)?.editable));
        return next.size === current.size && [...next].every((id) => current.has(id))
          ? current
          : next;
      });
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
    const savedText = (message: FinishedMessage) => {
      const edit = saved.get(message.messageId);
      return edit && edit.editedSeq === message.editedSeq ? edit.text : undefined;
    };
    const shown = (message: FinishedMessage): FinishedMessage => {
      const content = savedText(message);
      if (content === undefined && !cancelled.has(message.messageId)) return message;
      return {
        ...message,
        ...(cancelled.has(message.messageId) && isWaitingPrompt(message)
          ? { commandState: 'cancelled' as const }
          : {}),
        ...(content === undefined
          ? {}
          : {
              blocks: message.blocks.map((block) =>
                block.blockType === 'text' ? { ...block, content } : block,
              ),
            }),
      };
    };
    return {
      transcript:
        hidden.size || cancelled.size || saved.size
          ? messages
              .filter(({ messageId }) => !hidden.has(messageId))
              .map((message) =>
                cancelled.has(message.messageId) || saved.has(message.messageId)
                  ? shown(message)
                  : message,
              )
          : messages,
      waiting: listed.map((message): WaitingPrompt => ({
        id: message.messageId,
        text:
          savedText(message) ??
          message.blocks.find((block) => block.blockType === 'text')?.content ??
          '',
        images: message.images ?? [],
        sending: message.commandState === 'sending',
        editable: message.commandState === 'queued' && editable.has(message.messageId),
        ...(message.inReplyTo ? { replyTo: message.inReplyTo } : {}),
      })),
    };
  }, [candidates, released, cancelled, editable, saved, messages]);

  const cancel = useCallback(
    async (id: string) => {
      if (!sessionId || cancelling) return;
      const current = () => session.current === sessionId;
      setCancelling(id);
      setNotice('');
      try {
        const outcome = await serverQueue.cancel(sessionId, id, AbortSignal.timeout(15000));
        if (!current()) return;
        if (outcome === 'cancelled') setCancelled((ids) => withId(ids, id));
        else setNotice('Not cancelled. This prompt may have already started.');
      } catch (cause) {
        console.warn('Waiting prompt could not be cancelled', {
          code: 'waiting_prompt_cancel_unconfirmed',
          stage: 'cancel',
          sessionId,
          commandId: id,
          cause: cause instanceof Error ? cause.message : typeof cause,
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
  const latest = useRef(messages);
  latest.current = messages;
  const edit = useCallback(
    async (
      id: string,
      change: { from: string; text: string },
    ): Promise<WaitingPromptEditOutcome> => {
      if (!sessionId) return 'unconfirmed';
      const current = () => session.current === sessionId;
      const editedSeq = latest.current.find(({ messageId }) => messageId === id)?.editedSeq;
      try {
        const outcome = await serverQueue.edit(sessionId, id, change, AbortSignal.timeout(15000));
        if (outcome === 'edited' && current())
          setSaved((edits) => new Map(edits).set(id, { text: change.text, editedSeq }));
        return outcome;
      } catch (cause) {
        console.warn('Waiting prompt edit could not be confirmed', {
          code: 'waiting_prompt_edit_unconfirmed',
          stage: 'edit',
          sessionId,
          commandId: id,
          cause: cause instanceof Error ? cause.message : typeof cause,
        });
        return 'unconfirmed';
      } finally {
        if (current()) setCheck((value) => value + 1);
      }
    },
    [sessionId],
  );
  const dismissNotice = useCallback(() => setNotice(''), []);

  return { transcript, waiting, cancelling, notice, cancel, edit, dismissNotice };
}
