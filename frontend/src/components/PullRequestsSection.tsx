import { Link } from 'react-router-dom';
import { CollapsibleSection } from './CollapsibleSection';
import { PrWatchRow } from './PrWatch';
import { usePrOverviewStatuses } from '../lib/pr-watch-presentation';
import { UiIcon } from './UiIcon';
import { usePrWatchRefresh } from '../lib/pr-watch-store';

/** Desktop right-panel summary; the full list lives at /pull-requests. */
export function PullRequestsSection() {
  usePrWatchRefresh({ overview: true });
  const { overview, titles, sorted, needsYou } = usePrOverviewStatuses();
  const active = sorted.filter((s) => s.attention !== 'done' && s.attention !== 'stopped');
  return (
    <CollapsibleSection
      title="Pull requests"
      badge={needsYou || undefined}
      storageKey="cc-pull-requests"
    >
      {overview.error && <p role="alert">{overview.error.message}</p>}
      {!overview.data && !overview.error && <p className="cc-empty">Loading pull requests…</p>}
      {overview.data && !active.length && <p className="cc-empty">No watched pull requests.</p>}
      {active.slice(0, 5).map((status) => (
        <PrWatchRow key={status.key} status={status} chatTitle={titles.get(status.key)} />
      ))}
      <Link className="workspace-text-link" to="/pull-requests">
        All pull requests <UiIcon name="forward" size={16} />
      </Link>
    </CollapsibleSection>
  );
}
