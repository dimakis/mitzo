import { useEffect, useRef } from 'react';
import { UiIcon } from './UiIcon';

export interface EarlierMessagesState {
  loading: boolean;
  error: string | null;
  onLoad(): void;
}

/**
 * Transcript row at the top of a partially loaded chat. Reaching it loads the
 * next older page automatically; the button remains for keyboard and assistive
 * use, and a failure stays visible with an explicit retry.
 */
export function EarlierMessages({
  loading,
  error,
  onLoad,
  scrollRoot,
}: EarlierMessagesState & { scrollRoot: React.RefObject<HTMLElement | null> }) {
  const row = useRef<HTMLDivElement>(null);
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    const target = row.current;
    if (!target || error || loading || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) load.current();
      },
      { root: scrollRoot.current, rootMargin: '400px 0px 0px 0px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [scrollRoot, error, loading]);
  return (
    <div className="chat-history-earlier" ref={row}>
      <button
        type="button"
        className="chat-history-earlier-action"
        onClick={onLoad}
        disabled={loading}
        aria-busy={loading}
      >
        <UiIcon name={error ? 'retry' : loading ? 'loading' : 'up'} size={16} />
        <span>
          {loading
            ? 'Loading earlier messages…'
            : error
              ? 'Retry earlier messages'
              : 'Show earlier messages'}
          {error && <small role="alert">{error}</small>}
        </span>
      </button>
    </div>
  );
}
