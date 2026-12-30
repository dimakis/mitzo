import { createBrowserId } from './browser-crypto';
import { ChatStorageFailure } from './chat-storage-lifecycle';
import { readChatStorage } from './chat-storage-read';
import { chatContentKind, chatStorageScope, isChatProofKey } from './chat-storage-scope';
import { ChatStorageWriteTimeout, writeChatStorage } from './chat-storage-write';

type LegacyDisk = Pick<Storage, 'length' | 'key' | 'getItem'>;
export interface ChatDiskRecord {
  key: string;
  value: string | null;
  revision: string;
  legacy: string | null;
}
type PendingWrite = {
  record: ChatDiskRecord;
  legacy: string | null;
  checkpoint?: boolean;
  authority?: boolean;
  /** Synchronous steps that wrote it, such as a copy and its source's retirement. */
  steps: Set<number>;
  /** What this save clears from a draft or queue. A save still holding the only
   * other copy of it must commit first. */
  clears: string[];
  attempts: number;
};
/** One ordered sequence of saves. Its first failed save blocks everything after
 * it. The main lane holds all saves; a failure moves only the saves that depend
 * on it into a lane of their own. */
type Lane = {
  queue: PendingWrite[];
  scopes: Set<string>;
  failed?: { write: PendingWrite; error: unknown };
  retry: boolean;
};
const newLane = (): Lane => ({ queue: [], scopes: new Set(), retry: false });
interface Backend {
  read(): Promise<ChatDiskRecord[]>;
  write(
    record: ChatDiskRecord,
    expected: string | null,
    legacyUnchanged: () => boolean,
  ): Promise<void>;
}
const conflict = () =>
  new ChatStorageFailure(
    'chat_storage_conflict',
    'This draft changed in another tab. Keep this window open and preserve your edits.',
  );
/** Another chat's failure is the cause, never the error: callers act on errors
 * such as a full storage as their own. */
const busy = (cause?: unknown) =>
  new ChatStorageFailure(
    'chat_storage_busy',
    'An earlier save is still being retried. Try again.',
    { cause },
  );
const notLoaded = () =>
  new ChatStorageFailure('chat_storage_not_loaded', 'Saved chat storage is loading');

/** Failures about one record: storage itself still accepts other saves. */
function concernsOneRecord(error: unknown): boolean {
  if (error instanceof ChatStorageFailure) return error.code === 'chat_storage_conflict';
  return error instanceof DOMException && error.name === 'QuotaExceededError';
}

/** Durable logical keys live in IndexedDB too. Legacy Web Storage is read-only:
 * tombstones hide old records without deleting the last recoverable legacy copy.
 */
export class IndexedChatDisk {
  private records = new Map<string, ChatDiskRecord>();
  private writes = new Map<string, PendingWrite>();
  private queued = new Map<string, PendingWrite>();
  private coalescible = new Map<string, PendingWrite>();
  private main = newLane();
  private held = new Set<Lane>();
  private step = { id: 0, open: false, lanes: new Set<Lane>() };
  private draining: PendingWrite | true | undefined;
  private reading: Promise<void> | undefined;
  private initialized = false;
  private keyCache: string[] | undefined;
  private tail: Promise<void> = Promise.resolve();
  constructor(
    private legacy: LegacyDisk,
    private backend: Backend,
    private changed = () => {},
  ) {}
  get pending() {
    return this.lanes().some((lane) => lane.queue.length > 0);
  }
  get failed() {
    return this.lanes().some((lane) => lane.failed);
  }
  /** Whether a save of this key's conversation is retained but not committed
   * because a save failed. Other conversations' failures do not count. */
  failedFor(key: string): boolean {
    const scope = chatStorageScope(key);
    const lane = this.laneOf(scope);
    return !!lane.failed && lane.queue.some((write) => scopeOf(write) === scope);
  }
  private lanes(): Lane[] {
    return [this.main, ...this.held];
  }
  private laneOf(scope: string): Lane {
    for (const lane of this.held) if (lane.scopes.has(scope)) return lane;
    return this.main;
  }
  /** Saves made in one synchronous step belong together: a copy precedes the
   * retirement of its source even when they are different conversations. */
  private currentStep() {
    if (!this.step.open) {
      const step = { id: this.step.id + 1, open: true, lanes: new Set<Lane>() };
      this.step = step;
      queueMicrotask(() => {
        step.open = false;
      });
    }
    return this.step;
  }
  get length() {
    return this.keys().length;
  }
  key(index: number) {
    return this.keys()[index] ?? null;
  }
  keys() {
    if (!this.initialized) throw notLoaded();
    return (this.keyCache ??= [
      ...new Set([
        ...Array.from({ length: this.legacy.length }, (_, i) => this.legacy.key(i)).filter(
          (key): key is string => key !== null,
        ),
        ...this.records.keys(),
        ...this.writes.keys(),
      ]),
    ].filter((key) => {
      const record = this.writes.get(key)?.record ?? this.records.get(key);
      return record
        ? record.value !== null || this.legacy.getItem(key) !== record.legacy
        : this.legacy.getItem(key) !== null;
    }));
  }
  invalidateLegacy() {
    this.keyCache = undefined;
  }
  ready(): Promise<void> {
    return (this.reading ??= this.hydrate().finally(() => {
      this.reading = undefined;
    }));
  }
  private async hydrate() {
    const baseline = new Map(this.records);
    const records = await this.backend.read();
    this.initialized = true;
    this.keyCache = undefined;
    const snapshot = new Map(records.map((record) => [record.key, record]));
    for (const key of new Set([...baseline.keys(), ...this.records.keys(), ...snapshot.keys()])) {
      // A refresh cannot advance the baseline of an unsaved edit or undo a
      // commit that finished while this read was in flight.
      if (this.queued.has(key) || this.records.get(key) !== baseline.get(key)) continue;
      const record = snapshot.get(key);
      if (record) this.records.set(key, record);
      else this.records.delete(key);
    }
  }
  /** Whether this page has ever read the saved records. */
  get hydrated() {
    return this.initialized;
  }
  /** Retry the exact retained operations, in order, after storage recovers.
   * Each keeps its original comparison baseline, so none can overwrite a newer save. */
  retryFailed() {
    if (this.failed) this.schedule(...this.lanes().filter((lane) => lane.failed));
  }
  isLegacy(key: string) {
    return !this.writes.has(key) && !this.records.has(key);
  }
  getItem(key: string): string | null {
    const value = this.readValue(key);
    // A failed revocation never exposes cached replacement authority.
    const failed = this.laneOf(chatStorageScope(key)).failed?.write;
    return (failed?.checkpoint || failed?.authority) && failed.record.key === key ? null : value;
  }
  private readValue(key: string): string | null {
    if (!this.initialized) throw notLoaded();
    const record = this.writes.get(key)?.record ?? this.records.get(key);
    if (record && this.legacy.getItem(key) !== record.legacy) throw conflict();
    return record ? record.value : this.legacy.getItem(key);
  }
  setItem(key: string, value: string) {
    this.replace(key, value);
  }
  removeItem(key: string) {
    this.replace(key, null);
  }
  /** A fresh composer proof must precede its payload. Coalesce only while its
   * proof slot is mutable; once it starts, freeze earlier body snapshots too.
   */
  setRevision(key: string, value: string) {
    if (!this.coalescible.has(key)) this.coalescible.clear();
    this.replace(key, value, true);
  }
  private replace(key: string, value: string | null, authority = false) {
    const step = this.currentStep();
    const scope = chatStorageScope(key);
    const lane = this.laneOf(scope);
    const current = this.readValue(key);
    const cleared = clearedContent(key, current, value);
    for (const other of this.lanes()) {
      if (other === lane) continue;
      // One step cannot span a held lane and another: nothing would keep a copy
      // ahead of its source's retirement. Neither may a later step clear text
      // whose other copy is still held. Refuse, as the ordered queue would.
      const splitsStep = step.lanes.has(other) && (this.held.has(other) || this.held.has(lane));
      if (!splitsStep && !(this.held.has(other) && holdsContent(other.queue, cleared))) continue;
      step.lanes.add(lane);
      const blocked = this.held.has(other) ? other : lane;
      this.schedule(blocked);
      throw blocked === lane && lane.failed ? lane.failed.error : busy(blocked.failed?.error);
    }
    step.lanes.add(lane);
    if (lane.failed) {
      const { write: failed, error } = lane.failed;
      // With no followers, a failed non-destructive snapshot is still one
      // typing segment. Revise its value without refreshing its CAS baseline.
      if (
        this.draining !== failed &&
        lane.queue.length === 1 &&
        failed.record.key === key &&
        failed.record.value !== null &&
        value !== null
      ) {
        if (failed.record.value !== value) {
          if (error instanceof ChatStorageWriteTimeout) {
            // Reconcile the exact possibly committed snapshot before accepting
            // another revision against its original comparison baseline.
            this.schedule(lane);
            throw error;
          }
          failed.record = { ...failed.record, value, revision: createBrowserId() };
        }
        if (authority) failed.authority = true;
        failed.steps.add(step.id);
        this.writes.set(key, failed);
        this.keyCache = undefined;
        this.schedule(lane);
        this.changed();
        return;
      }
      const retry =
        current === value ||
        (failed.record.key === key &&
          failed.record.value === value &&
          this.queued.get(key) === failed);
      // Explicit saves retry the original failed operation first. Do not accept
      // new snapshots behind an unresolved barrier or grow an offline backlog.
      this.schedule(lane);
      if (!retry) throw error;
      if (failed.record.key === key && this.queued.get(key) === failed) {
        this.writes.set(key, failed);
        this.keyCache = undefined;
      }
      this.changed();
      return;
    }
    if (current === value) return;
    this.keyCache = undefined;
    const previous = this.queued.get(key);
    if (previous?.record.value === null && value !== null) previous.checkpoint = true;
    const legacy = this.legacy.getItem(key);
    const record = { key, value, revision: createBrowserId(), legacy };
    // Every deletion closes the coalescing segment for every key: a later edit
    // cannot move a retirement ahead of its copy, or payload bytes ahead of a
    // revision revocation. Ordinary typing within a segment still coalesces.
    if (value === null) this.coalescible.clear();
    const existing = value === null ? undefined : this.coalescible.get(key);
    const write = existing ?? { record, legacy, steps: new Set<number>(), clears: [], attempts: 0 };
    write.steps.add(step.id);
    write.clears.push(...cleared);
    if (existing) existing.record = record;
    else lane.queue.push(write);
    if (authority) write.authority = true;
    if (value !== null) this.coalescible.set(key, write);
    this.queued.set(key, write);
    this.writes.set(key, write);
    this.schedule(lane);
    this.changed();
  }
  private schedule(...lanes: Lane[]) {
    for (const lane of lanes) lane.retry = true;
    if (this.draining || !this.lanes().some((lane) => lane.retry && lane.queue.length)) return;
    this.draining = true;
    this.tail = this.tail
      .catch(() => {})
      .then(async () => {
        try {
          for (;;) {
            const lane = this.lanes().find((item) => item.retry && item.queue.length);
            if (!lane) return;
            await this.commitNext(lane);
          }
        } finally {
          this.draining = undefined;
        }
      });
  }
  private async commitNext(lane: Lane) {
    const write = lane.queue[0];
    const key = write.record.key;
    this.draining = write;
    if (this.coalescible.get(key) === write) this.coalescible.delete(key);
    try {
      await this.backend.write(
        write.record,
        this.records.get(key)?.revision ?? null,
        () => this.legacy.getItem(key) === write.legacy,
      );
      this.records.set(key, write.record);
      lane.queue.shift();
      if (this.queued.get(key) === write) this.queued.delete(key);
      if (this.writes.get(key) === write) this.writes.delete(key);
      lane.failed = undefined;
      this.rejoin();
    } catch (error) {
      write.attempts++;
      // A save that keeps failing is that save's problem, whatever it reports.
      const own = concernsOneRecord(error) || write.attempts > 1;
      const blocked = lane === this.main && own ? this.holdDependents(write) : lane;
      // Keep the failed operation at the head. Followers remain pending,
      // with no independent errors that could deadlock its ordered retry.
      blocked.failed = { write, error };
      blocked.retry = false;
      // No queued retirement committed after this failure. Restore its
      // durable editor view, keeping the ordered operation for retry.
      for (const pending of blocked.queue)
        if (pending.record.value === null && this.writes.get(pending.record.key) === pending)
          this.writes.delete(pending.record.key);
    } finally {
      this.keyCache = undefined;
      this.changed();
    }
  }
  /** Return set-aside saves to the main lane once their failed save commits, so
   * a recovered chat is not treated as failing until its last save is written.
   * No main save depends on them, so they keep their order in front of it. */
  private rejoin() {
    for (const lane of this.held) {
      if (lane.failed || (lane.queue.length && this.main.failed)) continue;
      this.held.delete(lane);
      this.main.queue.unshift(...lane.queue);
      this.main.retry ||= lane.retry;
      if (this.step.lanes.delete(lane)) this.step.lanes.add(this.main);
    }
  }
  /** Move a failed save, and every save that must follow it, out of the way of
   * the others. Nothing is dropped and their relative order is unchanged. */
  private holdDependents(failed: PendingWrite): Lane {
    const lane = newLane();
    const steps = new Set(failed.steps);
    const moved = new Set([failed]);
    lane.scopes.add(scopeOf(failed));
    let found = true;
    while (found) {
      found = false;
      for (const write of this.main.queue) {
        if (moved.has(write)) continue;
        const follows =
          lane.scopes.has(scopeOf(write)) ||
          [...write.steps].some((id) => steps.has(id)) ||
          holdsContent(moved, write.clears);
        if (!follows) continue;
        moved.add(write);
        lane.scopes.add(scopeOf(write));
        for (const id of write.steps) steps.add(id);
        found = true;
      }
    }
    lane.queue = this.main.queue.filter((write) => moved.has(write));
    this.main.queue = this.main.queue.filter((write) => !moved.has(write));
    this.main.failed = undefined;
    // A held snapshot is frozen: a later edit must not move ahead of it.
    for (const write of moved)
      if (this.coalescible.get(write.record.key) === write)
        this.coalescible.delete(write.record.key);
    // The step that is still running may retire what these saves copied.
    if (this.step.open && steps.has(this.step.id)) this.step.lanes.add(lane);
    this.held.add(lane);
    return lane;
  }
  /** Wait for saves to commit. Without keys, any unfinished save fails the
   * barrier. With keys, only those keys' conversations and the saves made in the
   * calling step (such as an accepted send handing over its draft) decide it. */
  async flush(...keys: string[]) {
    const step = this.step.open ? this.step.id : undefined;
    let tail;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
    const scopes = new Set(keys.map(chatStorageScope));
    for (const lane of this.lanes()) {
      const concerned = (write: PendingWrite) =>
        scopes.has(scopeOf(write)) || (step !== undefined && write.steps.has(step));
      if (keys.length && !lane.queue.some(concerned)) continue;
      if (lane.failed) throw lane.failed.error;
      if (lane.queue.length) throw Error('Chat storage has unfinished writes');
    }
  }
}
const scopeOf = (write: PendingWrite) => chatStorageScope(write.record.key);

type Written = {
  text?: unknown;
  images?: unknown;
  contextBlocks?: unknown;
  queueEntryId?: unknown;
};
/** What identifies one draft or queued message in another record: its text, or
 * its attachments when it has none. */
function contentOf(written: Written): string[] {
  if (typeof written.text === 'string' && written.text.trim()) return [written.text.trim()];
  const images = Array.isArray(written.images) ? (written.images as Array<{ data?: unknown }>) : [];
  const blocks = Array.isArray(written.contextBlocks) ? (written.contextBlocks as unknown[]) : [];
  return [...images.map((image) => image?.data), ...blocks].filter(
    (part): part is string => typeof part === 'string' && part !== '',
  );
}
function writtenIn(key: string, value: string | null): Written[] {
  const kind = chatContentKind(key);
  if (!kind || !value) return [];
  if (kind === 'plain') return [{ text: value }];
  try {
    const parsed: unknown = JSON.parse(value);
    const written = kind === 'queue' ? parsed : [parsed];
    if (Array.isArray(written) && written.every((item) => item && typeof item === 'object'))
      return written as Written[];
  } catch {
    // Unreadable: only an exact copy can match it.
  }
  return [{ text: value }];
}
/** What this save removes from a draft or queue. Editing a draft or a queued
 * message in place removes nothing. */
function clearedContent(key: string, current: string | null, next: string | null): string[] {
  if (current === next) return [];
  const before = writtenIn(key, current);
  const after = writtenIn(key, next);
  if (chatContentKind(key) !== 'queue')
    return after.some((item) => contentOf(item).length) ? [] : before.flatMap(contentOf);
  const ids = new Set(after.map((item) => item.queueEntryId));
  const kept = new Set(after.flatMap(contentOf));
  // Two messages may share a text, so an entry with an ID is matched by ID alone.
  return before.flatMap((item) => {
    if (item.queueEntryId === undefined) return contentOf(item).filter((part) => !kept.has(part));
    return ids.has(item.queueEntryId) ? [] : contentOf(item);
  });
}
/** Whether one of these saves may be the copy of cleared content. */
function holdsContent(writes: Iterable<PendingWrite>, cleared: string[]): boolean {
  if (!cleared.length) return false;
  const parts = cleared.flatMap((part) => [part, JSON.stringify(part).slice(1, -1)]);
  for (const { record } of writes)
    if (
      record.value !== null &&
      !isChatProofKey(record.key) &&
      parts.some((part) => record.value!.includes(part))
    )
      return true;
  return false;
}

const PREFIX = 'chat-record:v1:';
const recordKey = (key: string) => PREFIX + encodeURIComponent(key);
export function createIndexedChatDisk(
  legacy: LegacyDisk,
  open: () => Promise<IDBDatabase>,
  committed: () => void,
  changed: () => void,
  retire: (db: IDBDatabase) => void = (db) => db.close(),
) {
  return new IndexedChatDisk(
    legacy,
    {
      async read() {
        const db = await open();
        const records: unknown[] = await readChatStorage(
          db,
          (store) => store.getAll(IDBKeyRange.bound(PREFIX, PREFIX + '\uffff')),
          retire,
        );
        if (records.some((record) => !validRecord(record)))
          throw new ChatStorageFailure('chat_storage_index_invalid', 'Saved chat index is invalid');
        return records as ChatDiskRecord[];
      },
      async write(record, expected, legacyUnchanged) {
        const db = await open();
        await writeChatStorage(
          db,
          (store, currentWrite, rejectWrite, commit) => {
            const read = store.get(recordKey(record.key));
            read.onsuccess = () => {
              if (!currentWrite()) return;
              const current: unknown = read.result;
              const exactRetry =
                validRecord(current) &&
                current.key === record.key &&
                current.revision === record.revision &&
                current.value === record.value &&
                current.legacy === record.legacy;
              if (
                (current !== undefined && !validRecord(current)) ||
                (!exactRetry &&
                  ((current as ChatDiskRecord | undefined)?.revision ?? null) !== expected) ||
                !legacyUnchanged()
              ) {
                // Preserve the comparison failure before abort's generic error event.
                rejectWrite(conflict());
              } else {
                try {
                  if (!exactRetry) store.put(record, recordKey(record.key));
                  commit();
                } catch (cause) {
                  rejectWrite(cause);
                }
              }
            };
            return read;
          },
          retire,
        );
        // Notifications do not change the outcome of a committed transaction.
        try {
          committed();
        } catch {
          /* A suspended tab will refresh on resume. */
        }
      },
    },
    changed,
  );
}
function validRecord(value: unknown): value is ChatDiskRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as ChatDiskRecord;
  return (
    typeof record.key === 'string' &&
    typeof record.revision === 'string' &&
    (record.legacy === null || typeof record.legacy === 'string') &&
    (record.value === null || typeof record.value === 'string')
  );
}
