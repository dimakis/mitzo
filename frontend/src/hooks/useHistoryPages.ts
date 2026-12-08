import { useMemo } from 'react';
import { useMitzoStore } from '@mitzo/client/hooks';
import type { ChatAreaProps } from '../components/ChatArea';

/**
 * Transcript paging props for the active chat, shared by every chat view that
 * renders the store's messages. Older pages are offered only once the opening
 * read has installed a window for this exact chat.
 */
export function useHistoryPages(
  activeSessionId: string | null,
): Pick<ChatAreaProps, 'earlierMessages' | 'replyOriginals'> {
  const historyLoading = useMitzoStore((s) => s.historyLoading);
  const historyWindow = useMitzoStore((s) => s.historyWindow);
  const loading = useMitzoStore((s) => s.olderHistoryLoading);
  const error = useMitzoStore((s) => s.olderHistoryError);
  const replyOriginals = useMitzoStore((s) => s.historyReplyOriginals);
  const loadOlderMessages = useMitzoStore((s) => s.loadOlderMessages);
  const hasOlder =
    !historyLoading &&
    !!activeSessionId &&
    historyWindow?.sessionId === activeSessionId &&
    historyWindow.olderBefore !== null;
  return useMemo(
    () => ({
      earlierMessages: hasOlder
        ? { loading, error, onLoad: () => void loadOlderMessages() }
        : undefined,
      replyOriginals,
    }),
    [hasOlder, loading, error, loadOlderMessages, replyOriginals],
  );
}
