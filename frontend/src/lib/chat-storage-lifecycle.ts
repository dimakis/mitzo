/** A device-storage failure with a stable code for diagnostics. The message is
 * shown to the user; the code names the stage and never carries saved content. */
export class ChatStorageFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChatStorageFailure';
  }
}

// Every open chat transaction, so a page that is being left can release the
// store. WebKit may freeze a left page instead of destroying it: a transaction
// still waiting for a JavaScript callback then never finishes, and its lock
// blocks every later page of the app until the app process ends.
const active = new Set<IDBTransaction>();
let leaving = false;

export function trackChatTransaction(tx: IDBTransaction): () => void {
  active.add(tx);
  return () => {
    active.delete(tx);
  };
}

/** No transaction may start once the page is being left; its intent is retained. */
export function assertChatPageActive(): void {
  if (leaving)
    throw new ChatStorageFailure(
      'chat_storage_page_left',
      'Chat storage is paused while this page is closed',
    );
}

/** Release the store. A write that already issued its commit still completes. */
export function leaveChatPage(): void {
  leaving = true;
  for (const tx of [...active]) {
    try {
      tx.abort();
    } catch {
      // Already committing or finished: it needs no callback to complete.
    }
  }
}

/** The page is shown again (a restored page, or a leave that was cancelled). */
export function returnToChatPage(): void {
  leaving = false;
}
