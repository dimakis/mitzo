import { chatStorage } from './large-chat-storage';

// Command receipts observed before this page could read its saved chats. The
// event that carried one must not fail, because refusing it stalls every chat's
// stream, and it must not be lost, because that would leave its launch locked.
// They are applied in their original order once storage loads.
type Receipt = { kind: string; args: unknown[]; durable: boolean };
/** Web Storage, which works while the chat database is blocked. Holds receipts
 * nothing else repeats, so they also survive the app closing before recovery. */
const JOURNAL = 'mitzo-deferred-command-receipts';
const MAX_JOURNAL = 200;
const handlers = new Map<string, (...args: never[]) => unknown>();
const pending = new Map<string, Receipt>();
let stopWaiting: (() => void) | undefined;

const idOf = (receipt: Receipt) => JSON.stringify([receipt.kind, receipt.args]);
const nameOf = (cause: unknown) => (cause instanceof Error ? cause.name : 'NonError');

function readJournal(): Receipt[] {
  const raw = localStorage.getItem(JOURNAL);
  if (!raw) return [];
  try {
    const saved: unknown = JSON.parse(raw);
    if (!Array.isArray(saved)) throw Error('Not a receipt list');
    return saved.map((item) => {
      const value = item as Partial<Receipt> | null;
      if (typeof value?.kind !== 'string' || !Array.isArray(value.args))
        throw Error('Not a receipt');
      return { kind: value.kind, args: value.args, durable: true };
    });
  } catch (cause) {
    console.warn('[mitzo] Saved command receipts unreadable', {
      code: 'deferred_receipt_journal_invalid',
      errorName: nameOf(cause),
    });
    return [];
  }
}
function writeJournal(receipts: Receipt[]): void {
  if (receipts.length)
    localStorage.setItem(
      JOURNAL,
      JSON.stringify(receipts.map(({ kind, args }) => ({ kind, args }))),
    );
  else localStorage.removeItem(JOURNAL);
}

async function applyPending(): Promise<void> {
  if (!chatStorage.loaded) return;
  stopWaiting?.();
  stopWaiting = undefined;
  const receipts = [...pending.values()];
  pending.clear();
  for (const { kind, args } of receipts) {
    try {
      handlers.get(kind)?.(...(args as never[]));
    } catch (cause) {
      // Its record stays pending; reopening that chat observes the receipt again.
      console.warn('[mitzo] Saved command receipt not applied', {
        code: 'deferred_receipt_apply_failed',
        kind,
        errorName: nameOf(cause),
      });
    }
  }
  const applied = new Set(receipts.filter((receipt) => receipt.durable).map(idOf));
  if (!applied.size) return;
  try {
    await chatStorage.flush();
  } catch (cause) {
    // The result stays queued and storage retries it. Keeping the receipt too
    // could replay it later, over a newer attempt at the same command.
    console.warn('[mitzo] Saved command receipt result not yet stored', {
      code: 'deferred_receipt_commit_pending',
      errorName: nameOf(cause),
    });
  }
  try {
    writeJournal(readJournal().filter((receipt) => !applied.has(idOf(receipt))));
  } catch (cause) {
    console.warn('[mitzo] Saved command receipts not cleared', {
      code: 'deferred_receipt_journal_clear_failed',
      errorName: nameOf(cause),
    });
  }
}
function waitForStorage(): void {
  stopWaiting ??= chatStorage.subscribe(() => void applyPending());
}

/** Register how a kind of receipt is applied, at import time. */
export function handleDeferredReceipt<A extends unknown[]>(
  kind: string,
  apply: (...args: A) => unknown,
): void {
  handlers.set(kind, apply);
}

function keep(receipt: Receipt): void {
  const journal = readJournal();
  if (journal.some((saved) => idOf(saved) === idOf(receipt))) return;
  if (journal.length >= MAX_JOURNAL) throw Error('Too many command receipts are waiting');
  writeJournal([...journal, receipt]);
}

/** Returns false when storage is readable and the caller should proceed now.
 * Otherwise keeps the receipt and applies it after storage loads. A durable one
 * that cannot be kept throws, so its event is refused and offered again. A
 * waiting receipt named by `follows` is kept with it: after a restart this one
 * would otherwise be applied without the state it depends on. */
export function deferReceipt(
  kind: string,
  args: unknown[],
  { durable, follows }: { durable: boolean; follows?: { kind: string; args: unknown[] } },
): boolean {
  if (chatStorage.loaded) return false;
  const receipt = { kind, args, durable };
  const id = idOf(receipt);
  if (!pending.has(id)) {
    if (durable) {
      const earlier = follows && pending.get(idOf({ ...follows, durable: true }));
      if (earlier) {
        keep(earlier);
        earlier.durable = true;
      }
      keep(receipt);
    }
    pending.set(id, receipt);
  }
  waitForStorage();
  return true;
}

/** Take up receipts a previous page kept but could not apply. */
export function resumeDeferredReceipts(): void {
  try {
    for (const receipt of readJournal()) pending.set(idOf(receipt), receipt);
  } catch (cause) {
    // Web Storage itself is unavailable: there is nothing this page can resume.
    console.warn('[mitzo] Saved command receipts unavailable', {
      code: 'deferred_receipt_journal_unavailable',
      errorName: nameOf(cause),
    });
  }
  if (!pending.size) return;
  if (chatStorage.loaded) void applyPending();
  else waitForStorage();
}
