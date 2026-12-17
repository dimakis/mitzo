import { useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  describePrMonitor,
  PR_MONITOR_EVENT_LABELS as PR_EVENT_LABELS,
  PR_RETAINED_EVIDENCE_LABEL,
  type PrMonitorProjectionView,
  type PrMonitorStatus,
} from '@mitzo/protocol';
import { formatAge, prPagePath, useNow, useSessionPrStatuses } from '../lib/pr-watch-presentation';
import { getConnections } from '../lib/connections-api';
import type { ManagedConnection } from '../types/connections';
import {
  dismissPrWatchOperation,
  parsePrReference,
  refreshSessionPrWatch,
  retryPrWatchOperation,
  startWatch,
  stopWatch,
  usePrWatchRefresh,
  usePrWatchSnapshot,
  watchNewPr,
  type PrWatchOperation,
} from '../lib/pr-watch-store';
import { UiIcon } from './UiIcon';
import { PrWatchCoverageCards } from './PrWatchCoverageCards';
import '../styles/pr-watch.css';

const attentionLabel: Record<PrMonitorStatus['attention'], string> = {
  failing: 'Failing',
  needs_you: 'Needs you',
  in_progress: 'In progress',
  ready: 'Ready',
  quiet: 'Watching',
  stopped: 'Not watching',
  done: 'Closed',
};

export function PrStateChip({ status }: { status: PrMonitorStatus }) {
  return (
    <span className="pr-watch-chip" data-attention={status.attention}>
      {status.lifecycle === 'merged' ? 'Merged' : attentionLabel[status.attention]}
    </span>
  );
}

/** Dot for the most urgent state; the count appears only for PRs needing you. */
export function PrWatchBadge({
  urgency,
  needsYou,
  unavailable,
}: {
  urgency: PrMonitorStatus['attention'] | null;
  needsYou: number;
  unavailable: boolean;
}) {
  if (!urgency && !unavailable) return null;
  return (
    <span className="pr-watch-badge" aria-hidden="true">
      <span className="pr-watch-dot" data-attention={unavailable ? 'failing' : urgency} />
      {needsYou > 0 && (
        <span className="pr-watch-count">
          <UiIcon name="pullRequest" size={16} />
          {needsYou}
        </span>
      )}
    </span>
  );
}

function OperationNotice({ op }: { op: PrWatchOperation }) {
  const verb = op.kind === 'register' ? 'Add' : op.kind === 'watch' ? 'Watch' : 'Stop watching';
  const role = op.state === 'blocked' || op.state === 'failed' ? 'alert' : 'status';
  // Only an unconfirmed send may be repeated; a failed one (e.g. stale revision) cannot succeed.
  const retryable = op.state === 'uncertain';
  return (
    <div className="pr-watch-operation" data-state={op.state} role={role}>
      <p>
        <strong>
          {verb} {op.reference}:{' '}
          {op.state === 'queued'
            ? 'sending'
            : op.state === 'delivered'
              ? 'confirmed'
              : op.state === 'uncertain'
                ? 'not confirmed'
                : op.state}
        </strong>{' '}
        {op.message}
      </p>
      {retryable && (
        <button
          type="button"
          className="session-links-new"
          onClick={() => void retryPrWatchOperation(op)}
        >
          Retry same request
        </button>
      )}
      {op.state !== 'queued' && (
        <button
          type="button"
          className="session-links-new"
          onClick={() => dismissPrWatchOperation(op.requestId)}
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

export function PrWatchOperations({
  sessionId,
  subscriptionId,
}: {
  sessionId?: string;
  subscriptionId?: string;
}) {
  const { operations } = usePrWatchSnapshot();
  const visible = operations.filter(
    (op) =>
      (!sessionId || op.sessionId === sessionId) &&
      (subscriptionId === undefined || op.subscriptionId === subscriptionId),
  );
  if (!visible.length) return null;
  return (
    <div className="pr-watch-operations">
      {visible.map((op) => (
        <OperationNotice key={op.requestId} op={op} />
      ))}
    </div>
  );
}

export function PrWatchRow({
  status,
  chatTitle,
  onStop,
  onRenew,
  disabled,
}: {
  status: PrMonitorStatus;
  chatTitle?: string | null;
  onStop?: () => void;
  /** Shown only for an expired Watch: one tap renews it. */
  onRenew?: () => void;
  disabled?: boolean;
}) {
  const now = useNow();
  return (
    <div className="pr-watch-row" data-attention={status.attention}>
      <Link to={prPagePath(status)} className="pr-watch-row-link">
        <span className="pr-watch-row-title">
          <UiIcon name="pullRequest" size={16} />
          <span>
            {status.reference} · {status.title}
          </span>
        </span>
        <span className="workspace-muted pr-watch-row-meta">
          <PrStateChip status={status} />
          {status.mergeWhenReady.state === 'armed' && <span>merge armed</span>}
          <span>{status.ci.label}</span>
          {chatTitle && <span>{chatTitle}</span>}
          <span>
            {status.freshness.state === 'current'
              ? `Checked ${formatAge(status.lastSuccessfulRefreshAt, now)}`
              : status.lastSuccessfulRefreshAt === null
                ? status.freshness.label
                : `${status.freshness.label} · ${formatAge(status.lastSuccessfulRefreshAt, now)}`}
          </span>
        </span>
        {status.needsYouReason && (
          <span className="pr-watch-row-reason">{status.needsYouReason}</span>
        )}
      </Link>
      {onRenew && status.watchAction.kind === 'renew' && (
        <button
          type="button"
          className="session-links-new"
          disabled={disabled}
          aria-label={`Renew watch for ${status.reference}`}
          onClick={onRenew}
        >
          Renew watch
        </button>
      )}
      {onStop && (
        <button
          type="button"
          className="header-action"
          disabled={disabled}
          aria-label={`Stop watching ${status.reference}`}
          onClick={onStop}
        >
          <UiIcon name="close" size={16} />
        </button>
      )}
    </div>
  );
}

function ControlRow({
  id,
  title,
  description,
  checked,
  state,
  disabled,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  description: string;
  checked: boolean;
  state: string;
  disabled: boolean;
  onToggle?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="pr-watch-control">
      <div className="pr-watch-control-text">
        <span id={`${id}-label`}>{title}</span>
        <span id={`${id}-description`} className="workspace-muted">
          {description}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        className="pr-watch-switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-description`}
        disabled={disabled}
        onClick={onToggle}
      >
        <span>{state}</span>
      </button>
      {children}
    </div>
  );
}

/** The Watch control: its state as text, and buttons named for what they do.
 * A switch showing "On" was read as "turn on" and stopped an expired Watch;
 * an expired Watch now leads with Renew watch, and only "Stop watching" stops. */
function WatchControl({
  id,
  status,
  pending,
  disabled,
  onStart,
  onStop,
}: {
  id: string;
  status: PrMonitorStatus;
  pending: boolean;
  disabled: boolean;
  onStart(): void;
  onStop(): void;
}) {
  const action = status.watchAction;
  const busy = disabled || pending || action.kind === 'none';
  return (
    <div className="pr-watch-control" role="group" aria-labelledby={`${id}-label`}>
      <div className="pr-watch-control-text">
        <span id={`${id}-label`}>Watch</span>
        <span id={`${id}-description`} className="workspace-muted">
          {status.watch.detail}
        </span>
      </div>
      <span className="pr-watch-control-state" data-state={status.watch.state}>
        {pending ? 'Checking' : status.watch.label}
      </span>
      <div className="pr-watch-control-actions">
        {(action.kind === 'start' || action.kind === 'renew') && (
          <button
            type="button"
            className="workspace-primary"
            aria-describedby={`${id}-description`}
            disabled={busy}
            onClick={onStart}
          >
            {action.label}
          </button>
        )}
        {(action.kind === 'stop' || action.kind === 'renew') && (
          <button
            type="button"
            className="session-links-new"
            aria-describedby={`${id}-description`}
            disabled={disabled || pending}
            onClick={onStop}
          >
            Stop watching
          </button>
        )}
        {action.kind === 'none' && (
          <button type="button" className="session-links-new" disabled>
            {action.label}
          </button>
        )}
      </div>
    </div>
  );
}

/** One PR's evidence and its three independent controls. */
export function PrWatchCard({
  projection,
  chatTitle,
  disabled = false,
}: {
  projection: PrMonitorProjectionView;
  chatTitle?: string | null;
  disabled?: boolean;
}) {
  const now = useNow();
  const status = describePrMonitor(projection, now);
  const { operations } = usePrWatchSnapshot();
  const pending = operations.some(
    (op) => op.subscriptionId === projection.subscription.id && op.state === 'queued',
  );
  const id = useId();
  const terminal = status.attention === 'done';
  return (
    <section className="pr-watch-card" aria-labelledby={`${id}-title`}>
      <header className="pr-watch-card-header">
        <h3 id={`${id}-title`}>
          <UiIcon name="pullRequest" size={20} />
          <span>
            {status.reference} · {status.title}
          </span>
        </h3>
        <PrStateChip status={status} />
      </header>
      {chatTitle && <p className="workspace-muted">Owner chat: {chatTitle}</p>}
      <p
        className="pr-watch-freshness"
        data-state={status.freshness.state}
        role={
          status.freshness.state === 'dependency' || status.freshness.state === 'error'
            ? 'alert'
            : 'status'
        }
      >
        <strong>{status.freshness.label}</strong>
        {status.lastSuccessfulRefreshAt !== null &&
          ` · last successful refresh ${formatAge(status.lastSuccessfulRefreshAt, now)}`}
        {status.freshness.detail ? `. ${status.freshness.detail}` : ''}
      </p>
      <dl className="pr-watch-facts">
        <div>
          <dt>Head</dt>
          <dd>
            {status.headSha ? (
              <code title={status.headSha}>{status.headShort}</code>
            ) : (
              'Not observed yet'
            )}
          </dd>
        </div>
        <div>
          <dt>CI</dt>
          <dd data-state={status.ci.state}>{status.ci.label}</dd>
        </div>
        <div>
          <dt>Review</dt>
          <dd data-state={status.review.state}>{status.review.label}</dd>
        </div>
        <div>
          <dt>Gate</dt>
          <dd data-state={status.gate.state}>{status.gate.label}</dd>
        </div>
        <div>
          <dt>Threads</dt>
          <dd data-state={status.threads.count ? 'open' : 'none'}>{status.threads.label}</dd>
        </div>
        <div>
          <dt>Merge</dt>
          <dd data-state={status.merge.state}>{status.merge.label}</dd>
        </div>
        <div>
          <dt>Gate-ready</dt>
          <dd data-state={status.gateReady.ready ? 'ready' : 'waiting'}>
            {status.gateReady.label}
          </dd>
        </div>
        <div>
          <dt>Chat wakes</dt>
          <dd>
            {status.delivery ? (
              <span role={status.delivery.alert ? 'alert' : undefined}>
                {status.delivery.label}
              </span>
            ) : (
              'Wake status unavailable'
            )}
          </dd>
        </div>
      </dl>
      {!terminal && (
        <div
          className="pr-watch-controls"
          role="group"
          aria-label={`Controls for ${status.reference}`}
        >
          <WatchControl
            id={`${id}-watch`}
            status={status}
            pending={pending}
            disabled={disabled}
            onStart={() => void startWatch(projection)}
            onStop={() => void stopWatch(projection)}
          />
          <ControlRow
            id={`${id}-autofix`}
            title="Auto-fix flakes"
            description={status.autoFix.detail}
            checked={status.autoFix.state === 'on'}
            state={status.autoFix.label}
            disabled
          />
          <ControlRow
            id={`${id}-merge`}
            title="Merge when ready"
            description={status.mergeWhenReady.detail}
            checked={status.mergeWhenReady.state === 'armed'}
            state={status.mergeWhenReady.label}
            disabled
          />
        </div>
      )}
      <PrWatchOperations
        sessionId={projection.subscription.conversationId}
        subscriptionId={projection.subscription.id}
      />
      {projection.events.length > 0 && (
        <details className="pr-watch-events">
          <summary>Recent evidence ({projection.events.length + projection.hiddenEvents})</summary>
          <ol>
            {projection.events.map((event) => (
              <li key={event.id}>
                <span className="workspace-muted">
                  {new Date(event.observedAt).toLocaleString()} ·{' '}
                  <code>{event.headSha.slice(0, 7)}</code> ·{' '}
                  {event.disposition === 'actionable' ? 'woke chat' : 'no wake'}
                </span>
                <span>{event.summary || PR_EVENT_LABELS[event.kind]}</span>
                {event.references.slice(0, 3).map((ref) => (
                  <a key={ref.id} href={ref.url} target="_blank" rel="noreferrer">
                    {ref.kind} <UiIcon name="arrowUpRight" size={16} />
                  </a>
                ))}
              </li>
            ))}
          </ol>
        </details>
      )}
      <p className="workspace-muted pr-watch-card-footer">
        No model turns while waiting · woke this chat {projection.counters.wakes ?? 0}×{' · '}
        <a href={status.url} target="_blank" rel="noreferrer">
          Open on GitHub <UiIcon name="arrowUpRight" size={16} />
        </a>
      </p>
    </section>
  );
}

function WatchPullRequestForm({
  sessionId,
  executionDigest,
  disabled,
}: {
  sessionId: string;
  executionDigest: string | null;
  disabled: boolean;
}) {
  const [connections, setConnections] = useState<ManagedConnection[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const loadConnections = () => {
    if (connections) return;
    getConnections()
      .then((catalog) => {
        const eligible = catalog.connections.filter(
          (c) => c.templateId === 'github-readonly' && c.status === 'active',
        );
        setConnections(eligible);
        if (eligible.length === 1) setConnectionId(eligible[0].id);
      })
      .catch((cause: unknown) => {
        console.warn('GitHub connections could not be loaded', {
          code: 'pr_watch_connections_failed',
          stage: 'read',
          sessionId,
          cause: cause instanceof Error ? cause.name : 'UnknownError',
        });
        setLoadError('GitHub connections could not be loaded. Close and reopen to retry.');
      });
  };
  const connection = connections?.find((c) => c.id === connectionId);
  const allowed = Array.isArray(connection?.publicConfig?.allowedRepositories)
    ? (connection.publicConfig.allowedRepositories as string[])
    : [];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!connection) return setError('Choose a read-only GitHub connection.');
    if (!executionDigest)
      return setError('This chat’s account or runtime is unavailable. Refresh the chat first.');
    const parsed = parsePrReference(value, allowed);
    if ('error' in parsed) return setError(parsed.error);
    setError('');
    setValue('');
    void watchNewPr(sessionId, {
      ...parsed,
      connectionId: connection.id,
      connectionRevision: connection.revision,
      expectedExecutionDigest: executionDigest,
    });
  };
  return (
    <details
      className="session-link-picker"
      onToggle={(e) => e.currentTarget.open && loadConnections()}
    >
      <summary>Watch a pull request</summary>
      <form className="pr-watch-inline-form" onSubmit={submit} noValidate>
        {loadError && <p role="alert">{loadError}</p>}
        {connections && !connections.length && (
          <p role="alert">No active read-only GitHub connection. Add one in Connections.</p>
        )}
        {connections && connections.length > 1 && (
          <label>
            GitHub connection
            <select value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
              <option value="">Choose…</option>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {connection && (
          <p className="workspace-muted">
            Reads through {connection.label}
            {allowed.length === 1 ? ` · ${allowed[0]}` : ''}
          </p>
        )}
        <label>
          Pull request
          <input
            value={value}
            placeholder="PR number or GitHub PR URL"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${sessionId}-pr-error` : undefined}
          />
        </label>
        {error && (
          <p role="alert" id={`${sessionId}-pr-error`}>
            {error}
          </p>
        )}
        <p className="workspace-muted">
          PR Watch reads GitHub only. Auto-fix and merging stay off.
        </p>
        <button type="submit" className="session-links-new" disabled={disabled || !value.trim()}>
          <UiIcon name="plus" size={16} />
          Watch
        </button>
      </form>
    </details>
  );
}

/** Session details summary (v008): #1439's evidence rows, no controls. */
export function PrWatchSessionSummary({
  sessionId,
  onNavigate,
}: {
  sessionId: string;
  /** Called when leaving for Links & access, so a hosting dialog can close. */
  onNavigate?: () => void;
}) {
  usePrWatchRefresh({ sessionId });
  const { inventory, projections } = useSessionPrStatuses(sessionId);
  const now = useNow();
  if (!inventory || (!projections.length && !inventory.error)) return null;
  return (
    <section className="pr-watch-summary" aria-labelledby={`${sessionId}-pr-summary`}>
      <h3 id={`${sessionId}-pr-summary`}>Pull requests</h3>
      {inventory.error && (
        <p role="alert">
          {inventory.error.message}
          {inventory.data ? ` ${PR_RETAINED_EVIDENCE_LABEL}.` : ''}
        </p>
      )}
      {projections.map((projection) => {
        const status = describePrMonitor(projection, now);
        return (
          <dl className="pr-watch-facts" key={status.key}>
            <div>
              <dt>Pull request</dt>
              <dd>
                <a href={status.url} target="_blank" rel="noreferrer">
                  {status.reference} <UiIcon name="arrowUpRight" size={16} />
                </a>
              </dd>
            </div>
            <div>
              <dt>Observed head</dt>
              <dd>
                {status.headShort ? <code title={status.headSha!}>{status.headShort}</code> : '—'}
              </dd>
            </div>
            <div>
              <dt>State</dt>
              <dd>
                {status.merge.label} · {status.ci.label} · {status.review.label}
              </dd>
            </div>
            <div>
              <dt>Last successful refresh</dt>
              <dd>
                {status.freshness.state === 'current'
                  ? formatAge(status.lastSuccessfulRefreshAt, now)
                  : status.lastSuccessfulRefreshAt === null
                    ? status.freshness.label
                    : `${status.freshness.label} · ${formatAge(status.lastSuccessfulRefreshAt, now)}`}
              </dd>
            </div>
            <div>
              <dt>Next refresh</dt>
              <dd>
                {projection.subscription.nextRefreshAt === null
                  ? 'Not scheduled'
                  : projection.subscription.nextRefreshAt <= now
                    ? 'Due now'
                    : new Date(projection.subscription.nextRefreshAt).toLocaleTimeString()}
              </dd>
            </div>
            <details className="pr-watch-events">
              <summary>Activity and runtime</summary>
              <p className="workspace-muted">
                {projection.counters.observations} observations ·{' '}
                {projection.counters.distinctEvents} distinct events · woke this chat{' '}
                {projection.counters.wakes ?? 0}× · refresh {projection.refreshState}
                {projection.diagnostic ? ` · ${projection.diagnostic.code}` : ''}
              </p>
            </details>
          </dl>
        );
      })}
      <div className="session-links-heading">
        <button
          type="button"
          className="session-links-new"
          disabled={inventory.loading}
          onClick={() => void refreshSessionPrWatch(sessionId)}
        >
          {inventory.loading ? 'Refreshing…' : 'Refresh PR status'}
        </button>
        <Link
          className="workspace-text-link"
          to={`/chat/${encodeURIComponent(sessionId)}?access=links`}
          onClick={onNavigate}
        >
          Manage in Links &amp; access <UiIcon name="forward" size={16} />
        </Link>
      </div>
    </section>
  );
}

/** "Pull requests" section of Links & access; mirrors Linked chats. */
export function PrWatchSection({
  sessionId,
  disabled = false,
}: {
  sessionId?: string;
  disabled?: boolean;
}) {
  const { inventory, projections, sorted } = useSessionPrStatuses(sessionId);
  const { operations } = usePrWatchSnapshot();
  const [unwatch, setUnwatch] = useState<string | null>(null);
  if (!sessionId) return null;
  const error = inventory?.error;
  const byKey = new Map(
    projections.map((p) => [`${p.subscription.conversationId}:${p.subscription.id}`, p]),
  );
  return (
    <section className="session-links pr-watch-section" aria-labelledby={`${sessionId}-pr-heading`}>
      <div className="session-links-heading">
        <h3 id={`${sessionId}-pr-heading`}>Pull requests</h3>
        {inventory?.loading && (
          <span className="workspace-muted" role="status">
            Checking…
          </span>
        )}
      </div>
      {error && (
        <p role="alert">
          {error.message}
          {inventory?.data ? ' Earlier status is shown and may be stale.' : ''}
        </p>
      )}
      <PrWatchCoverageCards sessionId={sessionId} disabled={disabled} />
      {inventory?.data && !inventory.data.executionAvailable && (
        <p role="alert">
          This chat’s account or runtime is unavailable, so new PRs cannot be watched.
        </p>
      )}
      {sorted.map((status) => {
        const projection = byKey.get(status.key)!;
        // Follows the Watch action, so a Watch that lost its connection keeps Stop.
        const canStop = status.watchAction.kind === 'stop' || status.watchAction.kind === 'renew';
        return (
          <div key={status.key}>
            <PrWatchRow
              status={status}
              // A queued change for this PR (for example a Renew in flight)
              // disables its row controls, as on the PR page.
              disabled={
                disabled ||
                operations.some(
                  (op) => op.subscriptionId === projection.subscription.id && op.state === 'queued',
                )
              }
              onStop={canStop ? () => setUnwatch(status.key) : undefined}
              onRenew={() => void startWatch(projection)}
            />
            {unwatch === status.key && (
              <div className="pr-watch-inline-form">
                <p>Stop watching? The PR, its owner and the merge gate are unaffected.</p>
                <button
                  type="button"
                  className="session-links-new"
                  disabled={disabled}
                  onClick={() => {
                    setUnwatch(null);
                    void stopWatch(projection);
                  }}
                >
                  Stop watching
                </button>
                <button
                  type="button"
                  className="session-links-new"
                  onClick={() => setUnwatch(null)}
                >
                  Keep watching
                </button>
              </div>
            )}
          </div>
        );
      })}
      {inventory?.data && !sorted.length && !error && (
        <p className="workspace-muted">No pull requests watched in this chat.</p>
      )}
      {!inventory && <p role="status">Checking pull requests…</p>}
      <PrWatchOperations sessionId={sessionId} />
      {inventory?.data && error?.kind !== 'permission' && (
        <WatchPullRequestForm
          sessionId={sessionId}
          executionDigest={inventory.data.executionDigest}
          disabled={disabled || !inventory.data.executionAvailable}
        />
      )}
      <Link className="workspace-text-link" to="/pull-requests">
        All pull requests <UiIcon name="forward" size={16} />
      </Link>
    </section>
  );
}
