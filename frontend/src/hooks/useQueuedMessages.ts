import type { MessageReplyContext } from '@mitzo/protocol';
import { chatStorage, CHAT_STORAGE_CHANGED } from '../lib/large-chat-storage';
import { useState, useEffect, useRef, useCallback } from 'react';
import type { ImageAttachment } from '../types/chat';
import type { DraftSessionAssignment } from './useDraft';
import { createBrowserId, sha256Hex } from '../lib/browser-crypto';

const KEY_PREFIX = 'mitzo-queue-';
const QUEUE_CHANGED_EVENT = 'mitzo-queue-changed';

export interface QueuedMessage {
  /** Internal identity of one queue entry, independent of its text. */
  queueEntryId?: string;
  /** Submitted or refused input must never resume automatic queue drain. */
  requiresRetry?: boolean;
  dispatchPending?: boolean;
  dispatchKind?: 'send' | 'interrupt' | 'steer';
  steeringTargetCommandId?: string;
  text: string;
  replyTo?: MessageReplyContext;
  /** Only the new durable draft flow retains attachment bytes. */
  retainAttachments?: boolean;
  images: ImageAttachment[];
  contextBlocks: string[];
}

/** Large payloads use the existing IndexedDB-backed chat storage. */
interface StoredMessage {
  replyTo?: MessageReplyContext;
  images?: Array<Omit<ImageAttachment, 'preview'>>;
  queueEntryId?: string;
  requiresRetry?: boolean;
  dispatchPending?: boolean;
  dispatchKind?: 'send' | 'interrupt' | 'steer';
  steeringTargetCommandId?: string;
  text: string;
  contextBlocks: string[];
}

function queueKey(sessionId: string | undefined): string {
  return `${KEY_PREFIX}${sessionId ?? 'new'}`;
}

function toStored(msgs: QueuedMessage[]): StoredMessage[] {
  return msgs.map(
    ({
      text,
      contextBlocks,
      requiresRetry,
      dispatchPending,
      dispatchKind,
      steeringTargetCommandId,
      queueEntryId,
      replyTo,
      images,
      retainAttachments,
    }) => ({
      text,
      contextBlocks,
      ...(replyTo ? { replyTo } : {}),
      ...(retainAttachments && images.length
        ? { images: images.map(({ preview: _preview, ...image }) => image) }
        : {}),
      ...(requiresRetry ? { requiresRetry: true } : {}),
      ...(dispatchPending ? { dispatchPending: true } : {}),
      ...(dispatchKind ? { dispatchKind } : {}),
      ...(steeringTargetCommandId ? { steeringTargetCommandId } : {}),
      ...(queueEntryId ? { queueEntryId } : {}),
    }),
  );
}

function fromStored(msgs: StoredMessage[]): QueuedMessage[] {
  return msgs.map(
    ({
      text,
      contextBlocks,
      requiresRetry,
      dispatchPending,
      dispatchKind,
      steeringTargetCommandId,
      queueEntryId,
      replyTo,
      images,
    }) => ({
      text,
      contextBlocks,
      ...(replyTo ? { replyTo } : {}),
      ...(images?.length ? { retainAttachments: true } : {}),
      images: (images ?? []).map((image) => ({
        ...image,
        preview: `data:${image.mediaType};base64,${image.data}`,
      })),
      ...(requiresRetry ? { requiresRetry: true } : {}),
      ...(dispatchPending ? { dispatchPending: true } : {}),
      ...(dispatchKind ? { dispatchKind } : {}),
      ...(steeringTargetCommandId ? { steeringTargetCommandId } : {}),
      ...(typeof queueEntryId === 'string' ? { queueEntryId } : {}),
    }),
  );
}

function readQueue(sessionId: string | undefined): QueuedMessage[] {
  const raw = chatStorage.getItem(queueKey(sessionId));
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw Error('Queue storage is unavailable.');
  return fromStored(parsed);
}

function loadQueue(sessionId: string | undefined): QueuedMessage[] {
  try {
    return readQueue(sessionId);
  } catch {
    return [];
  }
}

function mergeLiveImages(stored: QueuedMessage[], live: QueuedMessage[]): QueuedMessage[] {
  const liveById = new Map(live.map((entry) => [entry.queueEntryId, entry]));
  return stored.map((entry) => {
    const previous = entry.queueEntryId ? liveById.get(entry.queueEntryId) : undefined;
    // Preserve transient previews only when their durable attachment payload is
    // unchanged. A fresh peer replacement/removal must remain authoritative.
    const sameImages =
      previous &&
      JSON.stringify(toStored([previous])[0].images) ===
        JSON.stringify(toStored([entry])[0].images);
    return { ...entry, images: sameImages ? previous.images : entry.images };
  });
}

function indexedEntries(entries: QueuedMessage[]): Array<[string, QueuedMessage]> {
  const occurrences = new Map<string, number>();
  return entries.map((entry) => {
    if (entry.queueEntryId) return [`id:${entry.queueEntryId}`, entry];
    const serialized = JSON.stringify(toStored([entry])[0]);
    const occurrence = occurrences.get(serialized) ?? 0;
    occurrences.set(serialized, occurrence + 1);
    return [`legacy:${serialized}:${occurrence}`, entry];
  });
}

function sameStoredQueue(a: QueuedMessage[], b: QueuedMessage[]): boolean {
  return JSON.stringify(toStored(a)) === JSON.stringify(toStored(b));
}

function sameQueue(a: QueuedMessage[], b: QueuedMessage[]): boolean {
  return (
    sameStoredQueue(a, b) &&
    a.every(
      (entry, index) =>
        entry.images === b[index]?.images ||
        (entry.images.length === 0 && b[index]?.images.length === 0),
    )
  );
}

/** Apply only known unsaved local changes; fresh external edits/deletions still win. */
function reconcileQueue(
  stored: QueuedMessage[],
  live: QueuedMessage[],
  baseline: QueuedMessage[],
): QueuedMessage[] {
  const prior = new Map(indexedEntries(baseline));
  const local = new Map(indexedEntries(live));
  const indexedStored = indexedEntries(stored);
  const storedIds = new Set(indexedStored.map(([id]) => id));
  const reconciled = indexedStored.flatMap(([id, entry]) => {
    const previous = prior.get(id);
    if (previous && JSON.stringify(toStored([previous])) === JSON.stringify(toStored([entry]))) {
      const current = local.get(id);
      return current ? [current] : [];
    }
    return [entry];
  });
  for (const [id, entry] of local) if (!prior.has(id) && !storedIds.has(id)) reconciled.push(entry);
  const restored = mergeLiveImages(reconciled, live);
  return sameQueue(restored, live) ? live : restored;
}

function saveQueue(sessionId: string | undefined, queue: QueuedMessage[]): boolean {
  try {
    const key = queueKey(sessionId);
    if (queue.length === 0) {
      chatStorage.removeItem(key);
      return chatStorage.getItem(key) === null;
    }
    const serialized = JSON.stringify(toStored(queue));
    chatStorage.setItem(key, serialized);
    return chatStorage.getItem(key) === serialized;
  } catch {
    // Optional storage may be readable but unable to retain newer live work.
    return false;
  }
}

/** Persists queued messages to localStorage per session. */
export function useQueuedMessages(
  sessionId: string | undefined,
  maxQueued: number = 5,
  // Legacy callers omit this; composers pass null until an exact assignment arrives.
  assignment?: DraftSessionAssignment | null,
): {
  queue: QueuedMessage[];
  enqueue: (msg: QueuedMessage) => boolean;
  enqueuePersisted: (msg: QueuedMessage) => Promise<boolean>;
  ensureDispatchIds: () => void;
  acknowledgeSubmission: (messageId: string) => void;
  prepareSubmission: (msg: QueuedMessage) => Promise<QueuedMessage | undefined>;
  releaseSubmission: (retained: QueuedMessage, original: QueuedMessage) => void;
  update: (index: number, msg: QueuedMessage, position: number) => boolean;
  retryPersistence: () => Promise<boolean>;
  dequeue: () => QueuedMessage | undefined;
  restoreRejected: (msg: QueuedMessage) => QueuedMessage;
  removeSubmitted: (msg: QueuedMessage) => void;
  remove: (index: number) => void;
  edit: (index: number) => QueuedMessage | undefined;
} {
  const [queue, setQueueRaw] = useState<QueuedMessage[]>(() => loadQueue(sessionId));
  const queueRef = useRef(queue);
  const sessionRef = useRef(sessionId);
  const pendingAdmission = useRef(new Map<string | undefined, QueuedMessage[]>());
  const submittedOwners = useRef(new Map<string, string | undefined>());
  const suppressOwnEvent = useRef(false);
  const mounted = useRef(false);
  const persistence = useRef({ sessionId, baseline: queue, dirty: false });
  const excludeAccepted = useCallback(
    (entries: QueuedMessage[], live: QueuedMessage[], owner: string | undefined) => {
      // Only exact receipt cleanup removes an owned retained row without also
      // deleting its ownership. Keep that removal through fresh reads and retries.
      const removed = new Set(
        [...submittedOwners.current]
          .filter(
            ([id, source]) => source === owner && !live.some((entry) => entry.queueEntryId === id),
          )
          .map(([id]) => id),
      );
      return removed.size
        ? entries.filter((entry) => !entry.queueEntryId || !removed.has(entry.queueEntryId))
        : entries;
    },
    [],
  );
  const persist = useCallback(
    (id: string | undefined, next: QueuedMessage[], maximum?: number, force = false) => {
      const ownsLiveQueue = mounted.current && persistence.current.sessionId === id;
      let observed: QueuedMessage[] | undefined;
      let readable = true;
      let reconciled = next;
      if (ownsLiveQueue) {
        try {
          observed = readQueue(id);
          if (!sameStoredQueue(observed, persistence.current.baseline))
            reconciled = reconcileQueue(observed, next, persistence.current.baseline);
        } catch {
          readable = false;
        }
      }
      const filtered = ownsLiveQueue ? excludeAccepted(reconciled, next, id) : reconciled;
      const candidate = sameQueue(filtered, next) ? next : filtered;
      if (maximum !== undefined && candidate.length > maximum)
        return { written: false, readable, queue: observed ?? queueRef.current };
      const suppressed = suppressOwnEvent.current;
      suppressOwnEvent.current = true;
      let written: boolean;
      try {
        written =
          readable &&
          ((!force && observed !== undefined && sameStoredQueue(observed, candidate)) ||
            saveQueue(id, candidate));
      } finally {
        suppressOwnEvent.current = suppressed;
      }
      if (persistence.current.sessionId === id) {
        if (written) persistence.current = { sessionId: id, baseline: candidate, dirty: false };
        else if (observed)
          persistence.current = {
            sessionId: id,
            baseline: observed,
            dirty: !sameStoredQueue(observed, candidate),
          };
        else persistence.current.dirty = true;
      }
      return { written, readable, queue: candidate };
    },
    [excludeAccepted],
  );

  useEffect(() => {
    mounted.current = true;
    const changed = (event: Event) => {
      if (suppressOwnEvent.current) return;
      if (
        event.type === QUEUE_CHANGED_EVENT &&
        (event as CustomEvent<{ key: string }>).detail?.key !== queueKey(sessionRef.current)
      )
        return;
      let stored: QueuedMessage[];
      try {
        stored = readQueue(sessionRef.current);
      } catch {
        return;
      }
      const live = queueRef.current;
      const candidate = persistence.current.dirty
        ? reconcileQueue(stored, live, persistence.current.baseline)
        : mergeLiveImages(stored, live);
      const restored = excludeAccepted(candidate, live, sessionRef.current);
      // A verified read is storage-owned even if an incidental later save fails.
      // Keep only the difference from this raw snapshot as unsaved local work.
      persistence.current = {
        sessionId: sessionRef.current,
        baseline: stored,
        dirty: !sameStoredQueue(stored, restored),
      };
      if (!sameQueue(restored, live)) {
        queueRef.current = restored;
        setQueueRaw(restored);
      }
    };
    window.addEventListener(QUEUE_CHANGED_EVENT, changed);
    window.addEventListener(CHAT_STORAGE_CHANGED, changed);
    return () => {
      mounted.current = false;
      window.removeEventListener(QUEUE_CHANGED_EVENT, changed);
      window.removeEventListener(CHAT_STORAGE_CHANGED, changed);
    };
  }, [excludeAccepted]);

  // Keep ref in sync with state
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  // Persist before transferring ownership, including a queue edit batched with navigation.
  useEffect(() => {
    if (!persistence.current.dirty && sameStoredQueue(queue, persistence.current.baseline)) return;
    const saved = persist(sessionRef.current, queue);
    if (saved.readable && saved.queue !== queue) {
      queueRef.current = saved.queue;
      setQueueRaw(saved.queue);
    }
  }, [queue, persist]);

  // When sessionId changes, load queue for new session
  useEffect(() => {
    const prev = sessionRef.current;
    sessionRef.current = sessionId;
    if (prev === sessionId) return;

    const previousSaved = persist(prev, pendingAdmission.current.get(prev) ?? queueRef.current);
    if (previousSaved.readable) queueRef.current = previousSaved.queue;
    persistence.current = { sessionId, baseline: loadQueue(sessionId), dirty: false };
    if (assignment && assignment.fromSessionId === prev && assignment.toSessionId === sessionId) {
      // Keep submitted object identity (including images) for its eventual
      // receipt. Existing destination work must survive the transfer too.
      const destination = loadQueue(sessionId);
      for (const entry of queueRef.current)
        if (entry.queueEntryId && submittedOwners.current.has(entry.queueEntryId))
          submittedOwners.current.set(entry.queueEntryId, sessionId);
      const promoted = destination.length
        ? [...destination, ...queueRef.current]
        : queueRef.current;
      queueRef.current = promoted;
      setQueueRaw(promoted);
      if (persist(sessionId, promoted).written) {
        try {
          chatStorage.removeItem(queueKey(prev));
        } catch {
          /* Optional storage. */
        }
      }
      return;
    }
    if (prev !== undefined || sessionId === undefined || assignment !== undefined) {
      const restored = loadQueue(sessionId);
      queueRef.current = restored;
      setQueueRaw(restored);
      return;
    }

    // Migrate queue from 'new' key when session gets assigned an ID.
    // Use the same persistence baseline as explicit assignment, including quota failure.
    const oldKey = queueKey(prev);
    try {
      const existing = chatStorage.getItem(queueKey(sessionId));
      if (existing) {
        const restored = fromStored(JSON.parse(existing));
        queueRef.current = restored;
        setQueueRaw(restored);
        persistence.current = { sessionId, baseline: restored, dirty: false };
        chatStorage.removeItem(oldKey);
      } else if (persist(sessionId, queueRef.current).written) {
        chatStorage.removeItem(oldKey);
      }
    } catch {
      persistence.current.dirty = true;
    }
  }, [sessionId, assignment, persist]);

  const enqueue = useCallback(
    (msg: QueuedMessage): boolean => {
      if (queueRef.current.length >= maxQueued) return false;
      const next = [...queueRef.current, { ...msg, queueEntryId: createBrowserId() }];
      queueRef.current = next;
      setQueueRaw(next);
      return true;
    },
    [maxQueued],
  );

  const enqueuePersisted = useCallback(
    async (msg: QueuedMessage): Promise<boolean> => {
      const owner = sessionRef.current;
      const admitted = { ...msg, retainAttachments: true, queueEntryId: createBrowserId() };
      const next = [...queueRef.current, admitted];
      const saved = persist(owner, next, maxQueued);
      if (!saved.written) return false;
      pendingAdmission.current.set(owner, saved.queue);
      let restored: QueuedMessage[];
      let retained: boolean;
      try {
        await chatStorage.flush(queueKey(owner));
        if (chatStorage.failedFor(queueKey(owner))) return false;
        const stored = readQueue(owner);
        retained = stored.some(
          (entry) =>
            entry.queueEntryId === admitted.queueEntryId && sameStoredQueue([entry], [admitted]),
        );
        restored = mergeLiveImages(stored, saved.queue);
      } catch {
        return false;
      } finally {
        if (pendingAdmission.current.get(owner) === saved.queue)
          pendingAdmission.current.delete(owner);
      }
      if (mounted.current && sessionRef.current === owner) {
        queueRef.current = restored;
        setQueueRaw(restored);
      }
      return retained;
    },
    [maxQueued, persist],
  );
  const update = useCallback(
    (index: number, msg: QueuedMessage, position: number): boolean => {
      const original = queueRef.current[index];
      if (
        !original ||
        original.dispatchPending ||
        (original.queueEntryId !== undefined && msg.queueEntryId !== original.queueEntryId) ||
        position < 0 ||
        position >= queueRef.current.length ||
        queueRef.current
          .slice(Math.min(index, position), Math.max(index, position) + 1)
          .some((entry) => entry.dispatchPending)
      )
        return false;
      const next = queueRef.current.filter((_, i) => i !== index);
      next.splice(position, 0, { ...msg, queueEntryId: original.queueEntryId });
      const saved = persist(sessionRef.current, next);
      if (!saved.written) return false;
      queueRef.current = saved.queue;
      setQueueRaw(saved.queue);
      return true;
    },
    [persist],
  );

  const dequeue = useCallback((): QueuedMessage | undefined => {
    const current = queueRef.current;
    if (
      current.length === 0 ||
      current[0].requiresRetry ||
      current.some((entry) => entry.dispatchPending)
    )
      return undefined;
    const item = current[0];
    queueRef.current = current.slice(1);
    setQueueRaw(queueRef.current);
    return item;
  }, []);

  /** Retry the current queue's actual write, not just a failed storage barrier.
   * Reconcile fresh peer state before writing and never release another owner. */
  const retryPersistence = useCallback(async (): Promise<boolean> => {
    const owner = sessionRef.current;
    const intended = queueRef.current;
    if (!mounted.current || pendingAdmission.current.has(owner)) return false;
    const saved = persist(owner, intended, undefined, true);
    if (!saved.written) return false;
    queueRef.current = saved.queue;
    setQueueRaw(saved.queue);
    try {
      await chatStorage.flush(queueKey(owner));
      return (
        mounted.current &&
        sessionRef.current === owner &&
        !chatStorage.failedFor(queueKey(owner)) &&
        sameStoredQueue(saved.queue, intended) &&
        sameStoredQueue(readQueue(owner), intended)
      );
    } catch {
      return false; // The caller keeps the visible failed state and dispatch hold.
    }
  }, [persist]);

  // Return already-submitted input without discarding it when the ordinary queue is full.
  const restoreRejected = useCallback(
    (msg: QueuedMessage, preserveIdentity = false) => {
      const retained = {
        ...msg,
        requiresRetry: true,
        queueEntryId: preserveIdentity
          ? (msg.queueEntryId ?? createBrowserId())
          : createBrowserId(),
      };
      submittedOwners.current.set(retained.queueEntryId, sessionRef.current);
      const next = [
        ...queueRef.current.filter(
          (item) => item !== msg && item.queueEntryId !== retained.queueEntryId,
        ),
        retained,
      ];
      queueRef.current = next;
      // The fence must exist before the caller dispatches its command, even if
      // the page disappears before React's persistence effect can commit.
      const saved = persist(sessionRef.current, next);
      queueRef.current = saved.readable ? saved.queue : next;
      setQueueRaw(queueRef.current);
      return retained;
    },
    [persist],
  );

  const ensureDispatchIds = useCallback(() => {
    if (queueRef.current.every((entry) => entry.queueEntryId)) return;
    const owner = sessionRef.current;
    const next = queueRef.current.map((entry, index) => {
      if (entry.queueEntryId) return entry;
      const hash = sha256Hex(JSON.stringify([owner ?? null, index, toStored([entry])[0]]));
      return {
        ...entry,
        queueEntryId: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
      };
    });
    const saved = persist(owner, next);
    queueRef.current = saved.queue;
    setQueueRaw(saved.queue);
  }, [persist]);
  const releaseSubmission = useCallback(
    (retained: QueuedMessage, original: QueuedMessage) => {
      const id = retained.queueEntryId;
      if (!id || !submittedOwners.current.has(id)) return;
      const owner = submittedOwners.current.get(id),
        active = mounted.current && sessionRef.current === owner;
      const live = queueRef.current;
      let observed: QueuedMessage[];
      try {
        observed = readQueue(owner);
      } catch {
        observed = active ? live : [];
      }
      const reconciled = active
        ? persistence.current.dirty
          ? reconcileQueue(observed, live, persistence.current.baseline)
          : mergeLiveImages(observed, live)
        : observed;
      const matches = (entry: QueuedMessage) =>
        entry.queueEntryId === id &&
        JSON.stringify(toStored([entry])) === JSON.stringify(toStored([retained]));
      const replacement = {
        ...original,
        requiresRetry: true,
        dispatchPending: false,
        queueEntryId: createBrowserId(),
      };
      const next = reconciled.map((entry) => (matches(entry) ? replacement : entry));
      const saved = persist(owner, next);
      if (saved.written) submittedOwners.current.delete(id);
      if (active) {
        queueRef.current = saved.queue;
        setQueueRaw(saved.queue);
      }
    },
    [persist],
  );
  const prepareSubmission = useCallback(
    async (msg: QueuedMessage) => {
      const owner = sessionRef.current;
      const retained = restoreRejected({ ...msg, dispatchPending: true }, true);
      try {
        await chatStorage.flush(queueKey(owner));
        if (chatStorage.failedFor(queueKey(owner))) throw Error('storage');
        const stored = readQueue(owner).find(
          (entry) => entry.queueEntryId === retained.queueEntryId,
        );
        if (
          !stored?.requiresRetry ||
          JSON.stringify(toStored([stored])) !== JSON.stringify(toStored([retained]))
        )
          throw Error('claim changed');
        return retained;
      } catch {
        if (!msg.dispatchPending) releaseSubmission(retained, msg);
        return undefined;
      }
    },
    [restoreRejected, releaseSubmission],
  );

  const removeSubmitted = useCallback(
    (msg: QueuedMessage) => {
      const id = msg.queueEntryId;
      if (!id || !submittedOwners.current.has(id)) return;
      const owner = submittedOwners.current.get(id);
      const key = queueKey(owner);
      // A receipt may arrive after navigation or unmount. Reread the owner's
      // storage, preserving locally unsaved work without reviving external deletions.
      const active = mounted.current && sessionRef.current === owner;
      const revised = new Map<string, QueuedMessage>();
      const removeExactClaim = (entries: QueuedMessage[]) =>
        entries.flatMap((entry) => {
          if (entry.queueEntryId !== id) return [entry];
          const signature = JSON.stringify(toStored([entry]));
          if (signature === JSON.stringify(toStored([msg]))) return [];
          // An accepted identity cannot consume text edited by another view.
          let replacement = revised.get(signature);
          if (!replacement) {
            replacement = {
              ...entry,
              queueEntryId: createBrowserId(),
              requiresRetry: true,
              dispatchPending: false,
            };
            revised.set(signature, replacement);
          }
          return [replacement];
        });
      const live = removeExactClaim(queueRef.current);
      let fallback = live;
      try {
        const observed = readQueue(owner);
        const stored = removeExactClaim(observed);
        const remaining = active
          ? persistence.current.dirty
            ? reconcileQueue(stored, live, persistence.current.baseline)
            : mergeLiveImages(stored, live)
          : stored;
        if (active)
          persistence.current = {
            sessionId: owner,
            baseline: observed,
            dirty: !sameStoredQueue(observed, remaining),
          };
        const saved = persist(owner, remaining);
        // Verified fresh fields/deletions can update memory despite write failure;
        // a key-only notification still requires confirmed persistence.
        fallback = saved.readable ? saved.queue : live;
        if (!saved.written) throw Error('Queue storage could not be updated.');
        if (active) {
          queueRef.current = saved.queue;
          setQueueRaw(saved.queue);
        }
        submittedOwners.current.delete(id);
        suppressOwnEvent.current = true;
        try {
          window.dispatchEvent(new CustomEvent(QUEUE_CHANGED_EVENT, { detail: { key } }));
        } finally {
          suppressOwnEvent.current = false;
        }
      } catch {
        // Keep ownership for a later exact cleanup retry. Storage is optional;
        // the accepted active entry must disappear without losing other live work.
        if (active) {
          // An unverified read cannot authorize overwriting a newer owner snapshot.
          persistence.current.dirty = true;
          queueRef.current = fallback;
          setQueueRaw(fallback);
        }
      }
    },
    [persist],
  );

  const acknowledgeSubmission = useCallback(
    (messageId: string) => {
      const row = queueRef.current.find(
        (entry) => entry.queueEntryId === messageId && entry.dispatchPending,
      );
      if (!row) return;
      submittedOwners.current.set(messageId, sessionRef.current);
      removeSubmitted(row);
    },
    [removeSubmitted],
  );
  const remove = useCallback((index: number) => {
    const id = queueRef.current[index]?.queueEntryId;
    if (id) submittedOwners.current.delete(id);
    queueRef.current = queueRef.current.filter((_, i) => i !== index);
    setQueueRaw(queueRef.current);
  }, []);

  const edit = useCallback((index: number): QueuedMessage | undefined => {
    const item = queueRef.current[index];
    if (!item) return undefined;
    if (item.queueEntryId) submittedOwners.current.delete(item.queueEntryId);
    queueRef.current = queueRef.current.filter((_, i) => i !== index);
    setQueueRaw(queueRef.current);
    return item;
  }, []);

  return {
    queue,
    enqueue,
    enqueuePersisted,
    ensureDispatchIds,
    acknowledgeSubmission,
    prepareSubmission,
    releaseSubmission,
    update,
    retryPersistence,
    dequeue,
    restoreRejected,
    removeSubmitted,
    remove,
    edit,
  };
}
