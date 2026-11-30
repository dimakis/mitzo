import { useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  describePrMonitor,
  type PrMonitorProjectionView,
  type PrMonitorStatus,
} from '@mitzo/protocol';
import { formatAge, prPagePath, useNow, useSessionPrStatuses } from '../lib/pr-watch-presentation';
import { getConnections } from '../lib/connections-api';
import type { ManagedConnection } from '../types/connections';
import {
  dismissPrWatchOperation,
  parsePrReference,
  retryPrWatchOperation,
  startWatch,
  stopWatch,
  usePrWatchSnapshot,
  watchNewPr,
  type PrWatchOperation,
} from '../lib/pr-watch-store';
import { UiIcon } from './UiIcon';
import '../styles/pr-watch.css';

const attentionLabel: Record<PrMonitorStatus['attention'], string> = {
  failing: 'Failing',
  needs_you: 'Needs you',
  in_progress: 'In progress',
  ready: 'Ready',
  quiet: 'Watching',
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

function OperationNotice({
  op,
  passphraseLabel,
}: {
  op: PrWatchOperation;
  passphraseLabel: string;
}) {
  const [passphrase, setPassphrase] = useState('');
  const verb = op.kind === 'register' ? 'Add' : op.kind === 'watch' ? 'Watch' : 'Stop watching';
  const role = op.state === 'blocked' || op.state === 'failed' ? 'alert' : 'status';
  const retryable = op.state === 'uncertain' || op.state === 'failed';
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
        <form
          className="pr-watch-inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void retryPrWatchOperation(op, passphrase || undefined);
            setPassphrase('');
          }}
        >
          {op.needsPassphrase && (
            <label>
              {passphraseLabel}
              <input
                type="password"
                autoComplete="current-password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
              />
            </label>
          )}
          <button
            type="submit"
            className="session-links-new"
            disabled={op.needsPassphrase && !passphrase}
          >
            Retry same request
          </button>
        </form>
      )}
      {op.state !== 'queued' && op.state !== 'uncertain' && (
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
        <OperationNotice key={op.requestId} op={op} passphraseLabel="Passphrase to confirm" />
      ))}
    </div>
  );
}

export function PrWatchRow({
  status,
  chatTitle,
  onStop,
  disabled,
}: {
  status: PrMonitorStatus;
  chatTitle?: string | null;
  onStop?: () => void;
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
              : status.freshness.label}
          </span>
        </span>
        {status.needsYouReason && (
          <span className="pr-watch-row-reason">{status.needsYouReason}</span>
        )}
      </Link>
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
    (op) =>
      op.subscriptionId === projection.subscription.id &&
      (op.state === 'queued' || op.state === 'uncertain'),
  );
  const [confirming, setConfirming] = useState<'watch' | 'stop' | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const id = useId();
  const terminal = status.attention === 'done';
  const watchOn = status.watch.state === 'on' || status.watch.state === 'revoking';
  const confirm = (event: FormEvent) => {
    event.preventDefault();
    if (confirming === 'watch') void startWatch(projection, passphrase);
    if (confirming === 'stop') void stopWatch(projection);
    setPassphrase('');
    setConfirming(null);
  };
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
        <strong>{status.freshness.label}.</strong> Last successful refresh{' '}
        {formatAge(status.lastSuccessfulRefreshAt, now)}.
        {status.freshness.detail ? ` ${status.freshness.detail}` : ''}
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
          <dt>Merge</dt>
          <dd data-state={status.merge.state}>{status.merge.label}</dd>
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
          <ControlRow
            id={`${id}-watch`}
            title="Watch"
            description={
              status.watch.state === 'on' && status.watch.expiresAt
                ? `${status.watch.detail} Until ${new Date(status.watch.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
                : status.watch.detail
            }
            checked={watchOn}
            state={pending ? 'Checking' : status.watch.label}
            disabled={disabled || pending || status.watch.state === 'revoking'}
            onToggle={() => setConfirming(watchOn ? 'stop' : 'watch')}
          >
            {confirming && (
              <form className="pr-watch-inline-form" onSubmit={confirm}>
                {confirming === 'watch' ? (
                  <>
                    <p>
                      Watch reads CI and review status for this PR in the background, read-only, for{' '}
                      up to 8 hours. It never fixes or merges.
                    </p>
                    <label>
                      Passphrase to confirm
                      <input
                        type="password"
                        autoComplete="current-password"
                        value={passphrase}
                        onChange={(e) => setPassphrase(e.target.value)}
                        autoFocus
                      />
                    </label>
                  </>
                ) : (
                  <p>Stop watching? The PR, its owner and the merge gate are unaffected.</p>
                )}
                <button
                  type="submit"
                  className="session-links-new"
                  disabled={confirming === 'watch' && !passphrase}
                >
                  {confirming === 'watch' ? 'Start watching' : 'Stop watching'}
                </button>
                <button
                  type="button"
                  className="session-links-new"
                  onClick={() => setConfirming(null)}
                >
                  Cancel
                </button>
              </form>
            )}
          </ControlRow>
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
                <span>
                  {event.summary || (event.kind === 'ci_failure' ? 'CI failure' : 'Review finding')}
                </span>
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
  const [passphrase, setPassphrase] = useState('');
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
    const secret = passphrase;
    setPassphrase('');
    setValue('');
    void watchNewPr(
      sessionId,
      {
        ...parsed,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        expectedExecutionDigest: executionDigest,
      },
      secret,
    );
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
        <label>
          Passphrase to confirm
          <input
            type="password"
            autoComplete="current-password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" id={`${sessionId}-pr-error`}>
            {error}
          </p>
        )}
        <p className="workspace-muted">Watch is read-only. Auto-fix and merging stay off.</p>
        <button
          type="submit"
          className="session-links-new"
          disabled={disabled || !value.trim() || !passphrase}
        >
          <UiIcon name="plus" size={16} />
          Watch
        </button>
      </form>
    </details>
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
      {inventory?.data && !inventory.data.executionAvailable && (
        <p role="alert">
          This chat’s account or runtime is unavailable, so new PRs cannot be watched.
        </p>
      )}
      {sorted.map((status) => {
        const projection = byKey.get(status.key)!;
        const canStop = status.watch.state === 'on' || status.watch.state === 'expired';
        return (
          <div key={status.key}>
            <PrWatchRow
              status={status}
              disabled={disabled}
              onStop={canStop ? () => setUnwatch(status.key) : undefined}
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
