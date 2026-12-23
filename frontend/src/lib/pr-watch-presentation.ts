import { useEffect, useMemo, useState } from 'react';
import { describePrMonitor, summarizePrMonitors, type PrMonitorStatus } from '@mitzo/protocol';
import { usePrWatchSnapshot } from './pr-watch-store';

/** Ticks every 15 s so freshness and expiry labels age while a view is open. */
export function useNow(intervalMs = 15_000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function formatAge(at: number | null, now: number) {
  if (at === null) return 'never';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : new Date(at).toLocaleDateString();
}

/** Statuses for one chat, most urgent first; shared by the badge and the section. */
export function useSessionPrStatuses(sessionId: string | undefined) {
  const { inventories } = usePrWatchSnapshot();
  const now = useNow();
  const inventory = sessionId ? inventories[sessionId] : undefined;
  return useMemo(() => {
    const projections = inventory?.data?.subscriptions ?? [];
    const statuses = projections.map((p) => describePrMonitor(p, now));
    return { inventory, projections, ...summarizePrMonitors(statuses) };
  }, [inventory, now]);
}

/** Cross-chat statuses for All pull requests and the desktop right panel. */
export function usePrOverviewStatuses() {
  const { overview } = usePrWatchSnapshot();
  const now = useNow();
  return useMemo(() => {
    const items = overview.data?.items ?? [];
    const titles = new Map(
      items.map((i) => [
        `${i.conversationId}:${i.projection.subscription.id}`,
        i.conversationTitle,
      ]),
    );
    const statuses = items.map((i) => describePrMonitor(i.projection, now));
    return { overview, titles, items, ...summarizePrMonitors(statuses) };
  }, [overview, now]);
}

export function prBadgeLabel(watched: number, needsYou: number) {
  if (!watched) return '';
  return `, ${watched} watched pull ${watched === 1 ? 'request' : 'requests'}${
    needsYou ? `, ${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you` : ''
  }`;
}

export function prPagePath(status: Pick<PrMonitorStatus, 'key'>) {
  const [conversationId, subscriptionId] = status.key.split(':');
  return `/pull-requests/${encodeURIComponent(conversationId)}/${encodeURIComponent(subscriptionId)}`;
}
