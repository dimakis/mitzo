import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatDiskRecord } from '../indexed-chat-disk';

const RECORD = 'chat-record:v1:';
type Tx = {
  mode: string;
  done: boolean;
  committed: boolean;
  callbacks: number;
  oncomplete?: () => void;
  onabort?: () => void;
  abort: () => void;
  commit: () => void;
  objectStore: () => object;
};

/** One origin's store shared by every page, as in a browser: a readwrite
 * transaction blocks later ones until it completes. A frozen page keeps its
 * transactions but never runs another callback. */
function origin() {
  const records = new Map<string, unknown>();
  const queue: { tx: Tx; page: { frozen: boolean }; start: () => void }[] = [];
  const pump = () => {
    while (queue[0]?.tx.done) queue.shift();
    queue[0]?.start();
  };
  function page() {
    const self = { frozen: false };
    const run = (callback: () => void) => queueMicrotask(() => !self.frozen && callback());
    const open = vi.fn(() => {
      const db = {
        close: vi.fn(),
        transaction(_name: string, mode: string) {
          const writes: [string, unknown][] = [];
          let started = false;
          const work: (() => void)[] = [];
          const finish = (complete: boolean) => {
            if (tx.done) return;
            tx.done = true;
            if (complete) for (const [key, value] of writes) records.set(key, value);
            run(() => (complete ? tx.oncomplete?.() : tx.onabort?.()));
            queueMicrotask(pump);
          };
          const request = (result: () => unknown) => {
            const value: { result?: unknown; onsuccess?: () => void } = {};
            tx.callbacks++;
            const step = () =>
              run(() => {
                value.result = result();
                value.onsuccess?.();
                // Without an explicit commit the page must report it is done.
                if (--tx.callbacks === 0) run(() => finish(true));
              });
            if (started) step();
            else work.push(step);
            return value;
          };
          const tx: Tx = {
            mode,
            done: false,
            committed: false,
            callbacks: 0,
            abort() {
              if (tx.done || tx.committed) throw new DOMException('done', 'InvalidStateError');
              finish(false);
            },
            commit() {
              tx.committed = true;
              // The database process finishes a committed transaction by itself.
              queueMicrotask(() => finish(true));
            },
            objectStore: () => ({
              get: (key: string) => request(() => records.get(key)),
              getAll: () => request(() => [...records.values()]),
              put: (value: unknown, key: string) => {
                writes.push([key, value]);
                return request(() => key);
              },
            }),
          };
          queue.push({
            tx,
            page: self,
            start: () => {
              if (started) return;
              started = true;
              for (const step of work.splice(0)) step();
            },
          });
          queueMicrotask(pump);
          return tx;
        },
      };
      const opening: { result: object; onsuccess?: () => void } = { result: db };
      run(() => opening.onsuccess?.());
      return opening;
    });
    return { self, window: new EventTarget(), indexedDB: { open } };
  }
  return { records, page };
}

async function load(page: ReturnType<ReturnType<typeof origin>['page']>) {
  vi.stubGlobal('window', page.window);
  vi.stubGlobal('indexedDB', page.indexedDB);
  vi.resetModules();
  return import('../large-chat-storage');
}
const saved = (key: string, value: string): ChatDiskRecord => ({
  key,
  value,
  revision: `saved-${key}`,
  legacy: null,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { length: 0, key: () => null, getItem: () => null });
  vi.stubGlobal('IDBKeyRange', { bound: () => ({}) });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('lets the next page read saved chats when the page it replaced froze during a save', async () => {
  const browser = origin();
  browser.records.set(RECORD + 'other', saved('other', 'Other chat draft'));
  const left = browser.page();
  const before = await load(left);
  await before.initializeChatStorage();
  before.chatStorage.setItem('seat', 'typed just before leaving');
  // Stop between the comparison read and the write it leads to.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  left.window.dispatchEvent(new Event('pagehide'));
  left.self.frozen = true;

  const next = browser.page();
  const { chatStorage, initializeChatStorage } = await load(next);
  const ready = initializeChatStorage();
  await vi.advanceTimersByTimeAsync(100);
  await ready;
  expect(chatStorage.getItem('other')).toBe('Other chat draft');
  chatStorage.setItem('worker', 'a new draft');
  await vi.advanceTimersByTimeAsync(100);
  expect(chatStorage.failed).toBe(false);
});

it('keeps a save interrupted by leaving and commits it when the page is shown again', async () => {
  const browser = origin();
  const page = browser.page();
  const { chatStorage, initializeChatStorage } = await load(page);
  await initializeChatStorage();
  page.window.dispatchEvent(new Event('pagehide'));
  chatStorage.setItem('seat', 'typed while leaving');
  await vi.advanceTimersByTimeAsync(10);
  expect(browser.records.size).toBe(0);
  expect(chatStorage.getItem('seat')).toBe('typed while leaving');
  page.window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(100);
  expect(chatStorage.failed).toBe(false);
  expect(browser.records.get(RECORD + 'seat')).toMatchObject({ value: 'typed while leaving' });
});

it('recovers by itself, without a restart, once blocked storage is released', async () => {
  const browser = origin();
  browser.records.set(RECORD + 'worker', saved('worker', 'Saved draft'));
  const holder = browser.page();
  const db = holder.indexedDB.open().result as { transaction(n: string, m: string): Tx };
  const lock = db.transaction('payloads', 'readwrite');
  const { chatStorage, initializeChatStorage, onChatStorageFailure } = await load(browser.page());
  const reports: unknown[] = [];
  onChatStorageFailure((report) => reports.push(report));
  const first = expect(initializeChatStorage()).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(15_000);
  await first;
  expect(chatStorage.loaded).toBe(false);
  expect(() => chatStorage.getItem('worker')).toThrow(/loading/);
  expect(reports).toEqual([
    { stage: 'hydrate', code: 'chat_storage_read_timeout', errorName: 'ChatStorageFailure' },
  ]);
  const changed = vi.fn();
  chatStorage.subscribe(changed);
  // Still blocked: the first automatic attempt fails too and another follows.
  await vi.advanceTimersByTimeAsync(16_500);
  expect(chatStorage.loaded).toBe(false);
  // Repeats of the same failure are not reported or logged again.
  expect(reports).toHaveLength(1);
  expect(console.warn).toHaveBeenCalledTimes(1);
  lock.abort();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(chatStorage.loaded).toBe(true);
  expect(chatStorage.getItem('worker')).toBe('Saved draft');
  expect(changed).toHaveBeenCalled();
  chatStorage.setItem('worker', 'Edited');
  await vi.advanceTimersByTimeAsync(100);
  expect(browser.records.get(RECORD + 'worker')).toMatchObject({ value: 'Edited' });
});

it.each([
  ['unreadable records, which no retry can fix', { broken: true }, 1],
  ['an unexplained failure, after one pass through the delays', undefined, 6],
])('stops retrying %s, until the page is shown again', async (_name, record, reads) => {
  const browser = origin();
  if (record) browser.records.set(RECORD + 'broken', record);
  const page = browser.page();
  if (!record)
    page.indexedDB.open.mockImplementation(() => {
      throw new DOMException('Lost', 'UnknownError');
    });
  const { chatStorage, initializeChatStorage } = await load(page);
  await expect(initializeChatStorage()).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  // An unreadable index still opened the database once per attempt.
  expect(page.indexedDB.open).toHaveBeenCalledTimes(reads);
  expect(console.warn).toHaveBeenCalledTimes(1);
  if (!record) return;
  browser.records.clear();
  page.window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(100);
  expect(chatStorage.loaded).toBe(true);
});
