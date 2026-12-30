import {
  assertChatPageActive,
  ChatStorageFailure,
  trackChatTransaction,
} from './chat-storage-lifecycle';

export class ChatStorageWriteTimeout extends ChatStorageFailure {
  constructor() {
    super('chat_storage_write_timeout', 'Chat storage write timed out');
    this.name = 'ChatStorageWriteTimeout';
  }
}

/** A stalled WebKit write must release its queue before the outgoing-command
 * deadline. Retain the intent; this helper never retries a mutation itself.
 * `commit` ends the transaction once its last request is issued, so it no
 * longer depends on this page staying alive to receive another callback.
 */
export function writeChatStorage<T>(
  db: IDBDatabase,
  run: (
    store: IDBObjectStore,
    current: () => boolean,
    fail: (cause: unknown) => void,
    commit: () => void,
  ) => IDBRequest<T>,
  retire: (db: IDBDatabase) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    assertChatPageActive();
    const tx = db.transaction('payloads', 'readwrite');
    const release = trackChatTransaction(tx);
    let settled = false;
    let request: IDBRequest<T>;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
      complete();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new ChatStorageWriteTimeout()));
      try {
        tx.abort();
      } catch {
        // A commit may have finished while WebKit delayed its acknowledgement.
        console.warn('[chat-storage] write_timeout_abort_unavailable');
      }
      try {
        retire(db);
      } catch {
        console.warn('[chat-storage] write_timeout_retirement_unavailable');
      }
    }, 10_000);
    tx.oncomplete = () => finish(() => resolve(request.result));
    tx.onerror = tx.onabort = () =>
      finish(() => reject(tx.error ?? Error('Chat storage write failed')));
    const fail = (cause: unknown) => {
      finish(() => reject(cause));
      try {
        tx.abort();
      } catch {
        console.warn('[chat-storage] write_failure_abort_unavailable');
      }
    };
    try {
      request = run(
        tx.objectStore('payloads'),
        () => !settled,
        fail,
        () => tx.commit?.(),
      );
    } catch (cause) {
      fail(cause);
    }
  });
}
