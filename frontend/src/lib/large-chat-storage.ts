import { createBrowserId } from './browser-crypto';
import { readChatStorage } from './chat-storage-read';
import { writeChatStorage } from './chat-storage-write';
import { createIndexedChatDisk } from './indexed-chat-disk';
import { APP_FOREGROUND_EVENT } from './app-lifecycle-events';
import {
  assertChatPageActive,
  ChatStorageFailure,
  leaveChatPage,
  returnToChatPage,
} from './chat-storage-lifecycle';

const PREFIX = 'mitzo-large-chat:v1:';
const THRESHOLD = 256 * 1024;
export const CHAT_STORAGE_CHANGED = 'mitzo-chat-storage-changed';
type Disk = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'> & {
  ready?: () => Promise<void>;
  flush?: (...keys: string[]) => Promise<void>;
  failedFor?: (key: string) => boolean;
  isLegacy?: (key: string) => boolean;
  setRevision?: (key: string, value: string) => void;
  readonly pending?: boolean;
  readonly failed?: boolean;
};
interface PayloadStore {
  get(id: string): Promise<string | null>;
  put(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
}
/** Synchronous editor view with an explicit durable barrier before command delivery.
 * Only small references occupy Web Storage; payloads commit to IndexedDB first.
 */
export class LargeChatStorage {
  private cache = new Map<string, { reference: string; value: string }>();
  private revisions = new Map<string, number>();
  private writes = new Map<string, { revision: number; value: string; expected: string | null }>();
  private scheduled = new Set<string>();
  private removals = new Map<string, number>();
  private errors = new Map<string, unknown>();
  private tail: Promise<void> = Promise.resolve();
  constructor(
    private disk: Disk,
    private payloads: PayloadStore,
    private changed = () => {},
    private threshold = THRESHOLD,
  ) {}
  get length() {
    return this.keys().length;
  }
  key(index: number) {
    return this.keys()[index] ?? null;
  }
  get pending() {
    return this.writes.size > 0 || this.removals.size > 0 || !!this.disk.pending;
  }
  get failed() {
    return this.errors.size > 0 || !!this.disk.failed;
  }
  /** Whether this key's conversation has a retained save that failed. */
  failedFor(key: string) {
    return this.errors.has(key) || (this.disk.failedFor?.(key) ?? !!this.disk.failed);
  }
  keys() {
    return [
      ...new Set([
        ...Array.from({ length: this.disk.length }, (_, index) => this.disk.key(index)).filter(
          (key): key is string => key !== null,
        ),
        ...this.writes.keys(),
      ]),
    ].filter((key) => !this.removals.has(key));
  }
  async ready(): Promise<void> {
    await this.disk.ready?.();
    const results = await Promise.allSettled(
      this.keys().map(async (key) => {
        const reference = this.disk.getItem(key);
        if (
          !reference?.startsWith(PREFIX) ||
          this.disk.isLegacy?.(key) === false ||
          this.writes.has(key)
        )
          return;
        const value = await this.payloads.get(reference.slice(PREFIX.length));
        if (this.disk.getItem(key) !== reference || this.writes.has(key)) return;
        if (value === null) throw Error('Saved chat payload is unavailable');
        this.cache.set(key, { reference, value });
      }),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  getItem(key: string): string | null {
    if (this.removals.has(key)) return null;
    const write = this.writes.get(key);
    if (write) return write.value;
    const raw = this.disk.getItem(key);
    if (!raw?.startsWith(PREFIX) || this.disk.isLegacy?.(key) === false) return raw;
    const cached = this.cache.get(key);
    if (!cached || cached.reference !== raw) throw Error('Saved chat payload is loading');
    return cached.value;
  }
  /** Revision values use the ordered atomic backend, never the legacy spill path. */
  setRevision(key: string, value: string): void {
    if (!this.disk.setRevision) throw Error('Ordered revision storage is unavailable');
    const expected = this.disk.getItem(key);
    this.disk.setRevision(key, value);
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    this.errors.delete(key);
    this.writes.delete(key);
    this.removals.delete(key);
    this.cache.delete(key);
    this.cleanAfterCommit(expected);
    this.changed();
  }
  setItem(key: string, value: string): void {
    if (this.getReadableValue(key) === value && !this.errors.has(key) && !this.disk.failed) return;
    const revision = (this.revisions.get(key) ?? 0) + 1;
    const expected = this.disk.getItem(key);
    if (
      value.length <= this.threshold &&
      (this.threshold === Infinity || !value.startsWith(PREFIX))
    ) {
      // A failed synchronous replacement must not invalidate an earlier save.
      try {
        this.disk.setItem(key, value);
        this.revisions.set(key, revision);
        this.errors.delete(key);
        this.writes.delete(key);
        this.removals.delete(key);
        this.cache.delete(key);
        this.cleanAfterCommit(expected);
        return;
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
        // IndexedDB records hold full values: a payload would compete for the same
        // space, and its reference would be read back as the draft's own text.
        if (this.disk.isLegacy) throw error;
        // A draft can spill to IndexedDB while its smaller outgoing copy still
        // takes this path. Quota depends on all stored data, not just this value.
        // Use the same durable barrier below; never discard other saved records.
      }
    }
    this.revisions.set(key, revision);
    this.errors.delete(key);
    this.removals.delete(key);
    this.writes.set(key, { revision, value, expected });
    // Register the barrier before notifying synchronous migration/save listeners.
    this.enqueueWrite(key);
    this.changed();
  }
  private enqueueWrite(key: string) {
    if (this.scheduled.has(key)) return;
    this.scheduled.add(key);
    // Queued closures hold only a key. The map retains one latest snapshot, plus
    // at most the one put already in flight, regardless of typing frequency.
    this.tail = this.tail.catch(() => {}).then(() => this.drainWrite(key));
  }
  private async drainWrite(key: string): Promise<void> {
    try {
      // Replacements stay inside this barrier, ahead of queued source cleanup.
      while (true) {
        const write = this.writes.get(key);
        if (!write || this.revisions.get(key) !== write.revision) return;
        const { revision, value, expected } = write;
        let id: string | undefined;
        let failed = false;
        try {
          if (this.disk.getItem(key) !== expected)
            throw Error(
              'This draft changed in another tab. Keep this window open and preserve your edits.',
            );
          id = createBrowserId();
          await this.payloads.put(id, value);
          if (this.revisions.get(key) !== revision) {
            this.clean(PREFIX + id);
            continue;
          }
          if (this.disk.getItem(key) !== expected)
            throw Error(
              'This draft changed in another tab. Keep this window open and preserve your edits.',
            );
          const reference = PREFIX + id;
          this.disk.setItem(key, reference);
          await this.disk.flush?.(key);
          this.cache.set(key, { reference, value });
          this.writes.delete(key);
          this.errors.delete(key);
          this.cleanAfterCommit(expected);
        } catch (error) {
          if (id) this.clean(PREFIX + id);
          if (this.revisions.get(key) === revision) {
            this.errors.set(key, error);
            failed = true;
          }
        } finally {
          this.changed();
        }
        // A notification can install a newer value even after a failed put.
        if (failed && this.revisions.get(key) === revision) return;
      }
    } finally {
      this.scheduled.delete(key);
    }
  }
  removeItem(key: string): void {
    const expected = this.disk.getItem(key);
    const revision = (this.revisions.get(key) ?? 0) + 1;
    const otherPending = [...this.writes.keys(), ...this.removals.keys()].some(
      (pendingKey) => pendingKey !== key,
    );
    if (!otherPending) {
      // A failed immediate discard must leave the pending save valid.
      this.disk.removeItem(key);
      this.revisions.set(key, revision);
      this.writes.delete(key);
      this.removals.delete(key);
      this.errors.delete(key);
      this.cache.delete(key);
      this.cleanAfterCommit(expected);
      this.changed();
      return;
    }
    this.revisions.set(key, revision);
    this.writes.delete(key);
    this.errors.delete(key);
    // Copy/migrate and receipt handoff callers retain their durable source until
    // every preceding replacement has committed. Failed copies keep the source.
    this.removals.set(key, revision);
    this.changed();
    this.tail = this.tail
      .catch(() => {})
      .then(() => {
        if (this.revisions.get(key) !== revision) return;
        try {
          if (this.errors.size) return;
          if (this.disk.getItem(key) !== expected)
            throw Error(
              'This draft changed in another tab before cleanup. Its saved copy was kept.',
            );
          this.disk.removeItem(key);
          this.cache.delete(key);
          this.cleanAfterCommit(expected);
        } catch (error) {
          this.errors.set(key, error);
        } finally {
          this.removals.delete(key);
          this.changed();
        }
      });
  }
  async flush(...keys: string[]): Promise<void> {
    const scoped = keys.length > 0 && !!this.disk.failedFor;
    // Ask the disk now: it also checks the saves made in the caller's own step.
    const committed = scoped ? this.disk.flush?.(...keys) : undefined;
    committed?.catch(() => {}); // Awaited below, after this view's own saves.
    let current;
    do {
      current = this.tail;
      await current;
    } while (current !== this.tail);
    if (scoped) {
      await committed;
      for (const key of keys) {
        if (this.errors.has(key)) throw this.errors.get(key);
        if (this.writes.has(key) || this.removals.has(key))
          throw Error('Chat storage has unfinished writes');
      }
      return;
    }
    await this.disk.flush?.();
    if (this.errors.size) throw this.errors.values().next().value;
    if (this.pending) throw Error('Chat storage has unfinished writes');
  }
  private getReadableValue(key: string) {
    try {
      return this.getItem(key);
    } catch {
      return undefined;
    }
  }
  private cleanAfterCommit(reference: string | null) {
    // IndexedDB shadows legacy keys without removing their retained originals.
    // Keep the original payload too; only the legacy adapter owns its cleanup.
    if (!this.disk.flush) this.clean(reference);
  }
  private clean(reference: string | null) {
    if (reference?.startsWith(PREFIX))
      void this.payloads.delete(reference.slice(PREFIX.length)).catch(() => {});
  }
}

let database: Promise<IDBDatabase> | undefined;
const databaseOwners = new WeakMap<IDBDatabase, () => void>();
function retireDatabase(db: IDBDatabase) {
  databaseOwners.get(db)?.();
  db.close();
}
function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  try {
    assertChatPageActive();
  } catch (cause) {
    return Promise.reject(cause);
  }
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('mitzo-chat-payloads', 1);
    const retire = () => {
      if (database === opened) database = undefined;
    };
    const fail = (cause: unknown) => {
      clearTimeout(timer);
      retire();
      reject(cause);
    };
    const timer = setTimeout(
      () =>
        fail(new ChatStorageFailure('chat_storage_open_timeout', 'Chat storage open timed out')),
      15_000,
    );
    request.onupgradeneeded = () => request.result.createObjectStore('payloads');
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      // An abandoned open can still finish after its retry acquired a new owner.
      if (database !== opened) {
        db.close();
        return;
      }
      // WebKit can close the connection while the app is suspended. A resolved
      // promise for that closed handle must not poison every subsequent read.
      db.onclose = retire;
      databaseOwners.set(db, retire);
      db.onversionchange = () => {
        retire();
        db.close();
      };
      resolve(db);
    };
    request.onerror = () => fail(request.error);
    request.onblocked = () =>
      fail(
        new ChatStorageFailure(
          'chat_storage_open_blocked',
          'Chat storage is blocked by another tab',
        ),
      );
  }).catch((cause: unknown) => {
    // A synchronous open failure also invalidates the cached attempt.
    if (database === opened) database = undefined;
    throw cause;
  });
  database = opened;
  return opened;
}

async function operation<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  if (mode === 'readonly') return readChatStorage(db, run, retireDatabase);
  return writeChatStorage(db, run, retireDatabase);
}
let disk: ReturnType<typeof createIndexedChatDisk> | undefined;
let channel: BroadcastChannel | undefined;
function indexedDisk() {
  return (disk ??= createIndexedChatDisk(
    localStorage,
    openDatabase,
    () => channel?.postMessage('changed'),
    () => window.dispatchEvent(new Event(CHAT_STORAGE_CHANGED)),
    retireDatabase,
  ));
}
let instance: LargeChatStorage | undefined;
function current() {
  return (instance ??= new LargeChatStorage(
    indexedDisk(),
    {
      get: async (id) => (await operation('readonly', (store) => store.get(id))) ?? null,
      put: async (id, value) => {
        await operation('readwrite', (store) => store.put(value, id));
      },
      delete: async (id) => {
        await operation('readwrite', (store) => store.delete(id));
      },
    },
    () => window.dispatchEvent(new Event(CHAT_STORAGE_CHANGED)),
    // The logical disk is IndexedDB: commit each full record atomically. Only
    // legacy Web Storage pointers need the payload reader above.
    Infinity,
  ));
}
// Environments without IndexedDB retain the established small Web Storage behavior.
export const chatStorage = {
  recover: () => initializeChatStorage(),
  subscribe(listener: () => void) {
    window.addEventListener(CHAT_STORAGE_CHANGED, listener);
    return () => window.removeEventListener(CHAT_STORAGE_CHANGED, listener);
  },
  /** Whether saved records have been read, so lookups can be trusted. */
  get loaded() {
    return typeof indexedDB === 'undefined' || (disk?.hydrated ?? false);
  },
  get asynchronous() {
    return typeof indexedDB !== 'undefined';
  },
  get length() {
    return typeof indexedDB === 'undefined' ? localStorage.length : current().length;
  },
  key: (index: number) =>
    typeof indexedDB === 'undefined' ? localStorage.key(index) : current().key(index),
  getItem: (key: string) =>
    typeof indexedDB === 'undefined' ? localStorage.getItem(key) : current().getItem(key),
  setItem: (key: string, value: string) =>
    typeof indexedDB === 'undefined'
      ? localStorage.setItem(key, value)
      : current().setItem(key, value),
  setRevision: (key: string, value: string) =>
    typeof indexedDB === 'undefined'
      ? localStorage.setItem(key, value)
      : current().setRevision(key, value),
  removeItem: (key: string) =>
    typeof indexedDB === 'undefined' ? localStorage.removeItem(key) : current().removeItem(key),
  /** Wait for saves to commit; name keys so other conversations cannot fail it. */
  flush: (...keys: string[]) => instance?.flush(...keys) ?? Promise.resolve(),
  failedFor: (key: string) => instance?.failedFor(key) ?? false,
  get pending() {
    return instance?.pending ?? false;
  },
  get failed() {
    return instance?.failed ?? false;
  },
};
export function chatStorageKeys(): string[] {
  return Array.from({ length: chatStorage.length }, (_, index) => chatStorage.key(index)).filter(
    (key): key is string => key !== null,
  );
}
export async function initializeChatStorage(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('mitzo-chat-storage');
    channel.onmessage = () => {
      void refreshChatStorage();
    };
  }
  try {
    await current().ready();
  } catch (cause) {
    reportFailure('hydrate', cause);
    recoverLater(cause);
    throw cause;
  }
  recoveryAttempt = 0;
  lastFailure = undefined;
  // Saves refused while storage was unavailable keep their original order and
  // comparison baseline; commit them now rather than at the next keystroke.
  disk?.retryFailed();
}

export type ChatStorageFailureReport = { stage: 'hydrate'; code: string; errorName: string };
let failureListener: ((report: ChatStorageFailureReport) => void) | undefined;
let lastFailure: string | undefined;
/** Observe storage failures (stable codes only) for the client diagnostics. */
export function onChatStorageFailure(listener: typeof failureListener): void {
  failureListener = listener;
}
function reportFailure(stage: ChatStorageFailureReport['stage'], cause: unknown): void {
  const report = {
    stage,
    code: cause instanceof ChatStorageFailure ? cause.code : 'chat_storage_unavailable',
    errorName: cause instanceof Error || cause instanceof DOMException ? cause.name : 'NonError',
  };
  // Automatic retries repeat the same failure; report it once until it changes.
  const failure = report.code + '|' + report.errorName;
  if (failure === lastFailure) return;
  lastFailure = failure;
  console.warn('[mitzo] Chat storage failed', report);
  try {
    failureListener?.(report);
  } catch {
    // Reporting must not replace the storage failure being reported.
    console.warn('[mitzo] Chat storage failure not reported', {
      code: 'chat_storage_report_failed',
    });
  }
}

// A page that never read its saved chats cannot save drafts or send. Keep
// trying: the browser may release storage at any time, and nothing else would
// wake this page while it stays in the foreground. Storage that is only held
// is retried for as long as the page is visible. Unreadable records are not: a
// retry cannot fix them. Any other failure gets one pass through the delays.
// Showing the page again always starts over.
const RECOVERY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
let recoveryAttempt = 0;
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
function recoverLater(cause: unknown): void {
  if (recoveryTimer !== undefined || disk?.hydrated || typeof window === 'undefined') return;
  const held = cause instanceof ChatStorageFailure && cause.code !== 'chat_storage_index_invalid';
  if (cause instanceof ChatStorageFailure && !held) return;
  if (!held && recoveryAttempt >= RECOVERY_DELAYS_MS.length) return;
  const delay = RECOVERY_DELAYS_MS[Math.min(recoveryAttempt++, RECOVERY_DELAYS_MS.length - 1)];
  recoveryTimer = setTimeout(() => {
    recoveryTimer = undefined;
    if (!disk?.hydrated && window.document?.visibilityState !== 'hidden') void refreshChatStorage();
  }, delay);
}
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.storageArea !== localStorage) return;
    disk?.invalidateLegacy();
    void refreshChatStorage();
  });

let refreshing: Promise<void> | undefined;
function refreshChatStorage(): Promise<void> {
  return (refreshing ??= (async () => {
    try {
      await initializeChatStorage();
      window.dispatchEvent(new Event(CHAT_STORAGE_CHANGED));
      window.dispatchEvent(new Event('storage'));
      window.dispatchEvent(new Event('mitzo-chat-drafts-changed'));
    } catch {
      window.dispatchEvent(new Event(CHAT_STORAGE_CHANGED));
    }
  })().finally(() => {
    refreshing = undefined;
  }));
}
if (typeof window !== 'undefined') {
  const refreshOnResume = () => {
    returnToChatPage();
    recoveryAttempt = 0;
    if (instance) void refreshChatStorage();
  };
  window.addEventListener('pagehide', () => {
    leaveChatPage();
    // A frozen page must not keep its connection either.
    void database?.then(retireDatabase, () => {});
  });
  window.addEventListener('focus', refreshOnResume);
  window.addEventListener('pageshow', refreshOnResume);
  window.addEventListener(APP_FOREGROUND_EVENT, refreshOnResume);
  window.document?.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !disk?.hydrated) refreshOnResume();
  });
}
