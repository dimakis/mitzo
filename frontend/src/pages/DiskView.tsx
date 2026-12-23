import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import { diskFloorTitle, formatDiskGb } from '@mitzo/protocol';
import { UiIcon } from '../components/UiIcon';
import { WorkspacePageHeading } from '../components/WorkspacePageHeading';
import { readApiJson } from '../lib/api-json-read';
import { parseDiskStatus, type DiskStatusView } from '../lib/disk-status';
import { useLiveRead } from '../hooks/useLiveRead';
import './DiskView.css';

const ACTION_LABELS: Record<string, string> = {
  'drop-caches': 'Drop caches',
  retire: 'Retire',
  prune: 'Prune',
};

function when(value: string | null) {
  return value ? new Date(value).toLocaleString() : null;
}

/** Last path segment, with the full path available on hover and to assistive tech. */
function shortPath(path: string) {
  return path.split('/').filter(Boolean).slice(-2).join('/') || path;
}

/**
 * Where the disk went and what Mitzo can reclaim. Below the floor, new chats,
 * workspaces and sub-agents are refused; this page is where that state links.
 */
export function DiskView() {
  const load = useCallback(
    async (signal: AbortSignal) => parseDiskStatus(await readApiJson('/api/disk', signal)),
    [],
  );
  const { value, error, loading, refresh } = useLiveRead<DiskStatusView>(load, {
    intervalMs: 60_000,
  });
  const floor = value?.floor ?? null;
  const retention = value?.retention ?? null;
  return (
    <main className="workspace-page disk-page">
      <Link className="workspace-text-link" to="/">
        <UiIcon name="back" size={16} /> Today
      </Link>
      <WorkspacePageHeading
        title="Disk"
        description="Free space, what is using it and what Mitzo can reclaim."
      />
      {error && (
        <p role="alert" className="disk-error">
          Disk status unavailable: {error}{' '}
          <button type="button" className="home-secondary" onClick={refresh}>
            Retry
          </button>
        </p>
      )}
      {!value && loading && <p role="status">Loading disk status…</p>}
      {value && (
        <>
          <section className="disk-section" aria-labelledby="disk-free">
            <h2 id="disk-free">Free space</h2>
            {floor ? (
              <p
                className={floor.belowFloor ? 'disk-floor disk-floor--below' : 'disk-floor'}
                role={floor.belowFloor ? 'alert' : undefined}
              >
                {floor.belowFloor
                  ? `${diskFloorTitle(floor)}. New chats, workspaces and sub-agents are refused until free space is back above the floor.`
                  : `${formatDiskGb(floor.freeBytes)} free${floor.totalBytes ? ` of ${formatDiskGb(floor.totalBytes)}` : ''}. New work needs at least ${formatDiskGb(floor.floorBytes)}.`}
              </p>
            ) : (
              <p className="workspace-muted">Mitzo could not read free space on this volume.</p>
            )}
          </section>

          <section className="disk-section" aria-labelledby="disk-reclaim">
            <h2 id="disk-reclaim">What can be reclaimed</h2>
            {!retention ? (
              <p className="workspace-muted">
                {value.retentionMode === 'off'
                  ? 'Disk retention is turned off on this Mitzo, so nothing is reclaimed automatically.'
                  : 'No retention sweep has run since Mitzo started. It runs 10 minutes after start, then every 6 hours.'}
              </p>
            ) : (
              <>
                <p className="workspace-muted">
                  {retention.preview
                    ? 'Dry run before the first cleanup after start: nothing has been deleted yet.'
                    : retention.mode === 'apply'
                      ? `Last sweep${when(retention.finishedAt) ? ` ${when(retention.finishedAt)}` : ''} freed ${formatDiskGb(retention.freedBytes)}.`
                      : 'Retention is in report mode: it lists what it would reclaim and deletes nothing.'}{' '}
                  Unpushed or uncommitted work is kept as a bundle and patch before a workspace is
                  retired.
                </p>
                {retention.reclaim.length ? (
                  <ul className="disk-list">
                    {retention.reclaim.map((item) => (
                      <li key={`${item.action}:${item.directory}`}>
                        <span className="disk-list-main">
                          <strong>{ACTION_LABELS[item.action] ?? item.action}</strong>{' '}
                          <code title={item.directory}>{shortPath(item.directory)}</code>
                        </span>
                        <small>
                          {[
                            item.bucket,
                            item.reason,
                            item.outcome,
                            item.freedBytes ? `${formatDiskGb(item.freedBytes)} freed` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </small>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>Nothing is idle long enough to reclaim yet.</p>
                )}
                {retention.kept.length > 0 && (
                  <p className="workspace-muted disk-kept">
                    Kept:{' '}
                    {retention.kept.map((entry) => `${entry.count} ${entry.reason}`).join(', ')}.
                  </p>
                )}
              </>
            )}
            <p className="workspace-muted">
              Agents&apos; nested clones can hold large private <code>node_modules</code>. In the
              Mitzo checkout, <code>node scripts/reclaim-nested-clones.mjs</code> lists them, and{' '}
              <code>--apply</code> reclaims those idle for a week without touching source,{' '}
              <code>.git</code> or unpushed work.
            </p>
          </section>

          <section className="disk-section" aria-labelledby="disk-buckets">
            <h2 id="disk-buckets">What is using space</h2>
            {value.buckets.length ? (
              <ul className="disk-list">
                {value.buckets.map((bucket) => (
                  <li key={bucket.name}>
                    <span className="disk-list-main">{bucket.name}</span>
                    <small>{formatDiskGb(bucket.bytes)}</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="workspace-muted">
                Bucket sizes are measured a minute after start and then every 6 hours.
              </p>
            )}
            {value.unmeasuredBuckets.length > 0 && (
              <p className="workspace-muted">Not measured: {value.unmeasuredBuckets.join(', ')}.</p>
            )}
            {value.bucketsMeasuredAt && (
              <p className="workspace-muted">Measured {when(value.bucketsMeasuredAt)}.</p>
            )}
          </section>
        </>
      )}
    </main>
  );
}
