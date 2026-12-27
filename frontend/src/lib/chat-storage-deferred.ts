import { chatStorage } from './large-chat-storage';

// Receipts observed before this page could read its saved chats. A transcript
// or live event must not fail because of them, and dropping one would leave its
// launch locked, so they are applied in their original order once storage loads.
const deferred = new Map<string, () => void>();
let stopWaiting: (() => void) | undefined;

function applyDeferred(): void {
  if (!chatStorage.loaded) return;
  stopWaiting?.();
  stopWaiting = undefined;
  const receipts = [...deferred.values()];
  deferred.clear();
  for (const apply of receipts) {
    try {
      apply();
    } catch (cause) {
      // Its record stays pending; reopening that chat observes the receipt again.
      console.warn('[mitzo] Saved command receipt not applied', {
        code: 'deferred_receipt_apply_failed',
        errorName: cause instanceof Error ? cause.name : 'NonError',
      });
    }
  }
}

/** Returns false when storage is readable and the caller should proceed now.
 * Otherwise keeps one application per id and runs it after storage loads. */
export function deferUntilChatStorageLoads(id: string, apply: () => void): boolean {
  if (chatStorage.loaded) return false;
  if (!deferred.has(id)) deferred.set(id, apply);
  stopWaiting ??= chatStorage.subscribe(applyDeferred);
  return true;
}
