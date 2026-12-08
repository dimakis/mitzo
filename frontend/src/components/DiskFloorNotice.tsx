import { useMemo } from 'react';
import { Link, useInRouterContext, useNavigate } from 'react-router-dom';
import {
  DISK_FLOOR_DETAIL,
  DISK_PAGE_PATH,
  diskFloorTitle,
  type DiskFloorReading,
} from '@mitzo/protocol';
import { useDiskFloorReading } from '../hooks/useDiskFloor';
import { ComposerStatusNotice } from './ComposerStatus';
import { UiIcon } from './UiIcon';
import './ChatStatusMessage.css';

const RECLAIM_LABEL = 'See what can be reclaimed';

function ReclaimLink() {
  // The composer can render outside a router (embedded and test hosts).
  return useInRouterContext() ? (
    <Link to={DISK_PAGE_PATH}>{RECLAIM_LABEL}</Link>
  ) : (
    <a href={DISK_PAGE_PATH}>{RECLAIM_LABEL}</a>
  );
}

/** "Not enough disk: N GB free, need 20 GB" with a link to what can be reclaimed. */
export function DiskFloorMessage({ reading }: { reading: DiskFloorReading }) {
  return (
    <div className="chat-status-message chat-status-message--error" role="alert">
      <UiIcon name="error" size={16} />
      <span>
        <strong>{diskFloorTitle(reading)}</strong> {DISK_FLOOR_DETAIL} <ReclaimLink />
      </span>
    </div>
  );
}

function RoutedDiskFloorNotice({ reading }: { reading: DiskFloorReading }) {
  const navigate = useNavigate();
  const action = useMemo(
    () => ({ label: 'What can be reclaimed', onClick: () => navigate(DISK_PAGE_PATH) }),
    [navigate],
  );
  return (
    <ComposerStatusNotice message={diskFloorTitle(reading)} tone="danger" action={action}>
      <DiskFloorMessage reading={reading} />
    </ComposerStatusNotice>
  );
}

/**
 * Named composer state while free space is below the floor. Below it, Mitzo
 * refuses new chats, workspaces and sub-agents; without this the refusal only
 * surfaced as a generic failure. Shows nothing above the floor or when the
 * volume cannot be read.
 */
export function DiskFloorNotice() {
  const reading = useDiskFloorReading();
  const inRouter = useInRouterContext();
  if (!reading?.belowFloor) return null;
  if (inRouter) return <RoutedDiskFloorNotice reading={reading} />;
  return (
    <ComposerStatusNotice message={diskFloorTitle(reading)} tone="danger">
      <DiskFloorMessage reading={reading} />
    </ComposerStatusNotice>
  );
}
