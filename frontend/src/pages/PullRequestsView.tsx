import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { PrMonitorStatus } from '@mitzo/protocol';
import { WorkspacePageHeading } from '../components/WorkspacePageHeading';
import { UiIcon } from '../components/UiIcon';
import { PrWatchCard, PrWatchOperations, PrWatchRow } from '../components/PrWatch';
import { PrWatchCoverageCards } from '../components/PrWatchCoverageCards';
import { formatAge, useNow, usePrOverviewStatuses } from '../lib/pr-watch-presentation';
import { refreshPrWatchOverview, usePrWatchRefresh } from '../lib/pr-watch-store';

type Filter = 'all' | 'needs_you';
const groups: { title: string; match(s: PrMonitorStatus): boolean }[] = [
  { title: 'Needs you', match: (s) => s.needsYou || s.attention === 'failing' },
  { title: 'In progress', match: (s) => s.attention === 'in_progress' || s.attention === 'quiet' },
  { title: 'Ready', match: (s) => s.attention === 'ready' },
  { title: 'Not watching', match: (s) => s.attention === 'stopped' },
  { title: 'Closed and merged', match: (s) => s.attention === 'done' },
];

function PullRequestDetail({
  conversationId,
  subscriptionId,
}: {
  conversationId: string;
  subscriptionId: string;
}) {
  const { overview, items } = usePrOverviewStatuses();
  const item = items.find(
    (i) => i.conversationId === conversationId && i.projection.subscription.id === subscriptionId,
  );
  return (
    <main className="workspace-page pr-watch-page">
      <Link className="workspace-text-link" to="/pull-requests">
        <UiIcon name="left" size={16} /> All pull requests
      </Link>
      {overview.error && <p role="alert">{overview.error.message}</p>}
      {item ? (
        <>
          <PrWatchCard projection={item.projection} chatTitle={item.conversationTitle} />
          <Link className="workspace-text-link" to={`/chat/${encodeURIComponent(conversationId)}`}>
            Open owner chat <UiIcon name="forward" size={16} />
          </Link>
        </>
      ) : overview.loading || !overview.data ? (
        <p role="status">Loading pull request…</p>
      ) : (
        <>
          <p role="alert">This pull request is no longer watched or is not visible to you.</p>
          <PrWatchOperations sessionId={conversationId} subscriptionId={subscriptionId} />
        </>
      )}
    </main>
  );
}

export function PullRequestsView() {
  const params = useParams<{ conversationId?: string; subscriptionId?: string }>();
  usePrWatchRefresh({ overview: true });
  if (params.conversationId && params.subscriptionId)
    return (
      <PullRequestDetail
        conversationId={params.conversationId}
        subscriptionId={params.subscriptionId}
      />
    );
  return <PullRequestList />;
}

function PullRequestList() {
  const [filter, setFilter] = useState<Filter>('all');
  const { overview, titles, sorted, needsYou } = usePrOverviewStatuses();
  const now = useNow();
  const visible = filter === 'needs_you' ? sorted.filter((s) => s.needsYou) : sorted;
  return (
    <main className="workspace-page pr-watch-page">
      <WorkspacePageHeading
        title="Pull requests"
        description="Watched pull requests across your chats. Watch is read-only."
      />
      <div className="agent-view-switch" role="group" aria-label="Filter pull requests">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
          All
        </button>
        <button
          type="button"
          aria-pressed={filter === 'needs_you'}
          onClick={() => setFilter('needs_you')}
        >
          Needs you{needsYou ? ` (${needsYou})` : ''}
        </button>
      </div>
      {overview.error && (
        <p role="alert">
          {overview.error.message}
          {overview.data ? ' Earlier status is shown and may be stale.' : ''}{' '}
          <button
            type="button"
            className="session-links-new"
            onClick={() => void refreshPrWatchOverview()}
          >
            Retry
          </button>
        </p>
      )}
      {!overview.data && !overview.error && <p role="status">Loading pull requests…</p>}
      <PrWatchCoverageCards />
      {groups.map((group) => {
        const rows = visible.filter(group.match);
        if (!rows.length) return null;
        return (
          <section className="more-group" key={group.title} aria-label={group.title}>
            <h2>{group.title}</h2>
            <div className="access-row-group">
              {rows.map((status) => (
                <PrWatchRow key={status.key} status={status} chatTitle={titles.get(status.key)} />
              ))}
            </div>
          </section>
        );
      })}
      {overview.data && !visible.length && (
        <p className="workspace-muted">
          {filter === 'needs_you'
            ? 'Nothing needs you right now.'
            : 'No watched pull requests yet. Add one from a chat’s Links & access.'}
        </p>
      )}
      {overview.data && (
        <p className="workspace-muted">
          Source: PR Watch through your read-only GitHub connection · observed{' '}
          {formatAge(overview.data.observedAt, now)}
          {overview.data.truncated ? ' · older pull requests are not shown' : ''}
        </p>
      )}
    </main>
  );
}
