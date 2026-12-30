import { useEffect, useRef, useState } from 'react';
import { useInRouterContext, useSearchParams } from 'react-router-dom';
import {
  RuntimeReadinessSchema,
  SessionHelperSupportSchema,
  type SessionAccessEvidence,
} from '@mitzo/protocol';
import { sessionAccessRoutes } from '@mitzo/client';
import type { AccountSelection } from '../types/account-selection';
import type { ConnectionsAccessInventory } from '../types/connections-access';
import { apiFetch, AUTH_LOST_EVENT } from '../lib/api-fetch';
import { getConnectionsAccess } from '../lib/connections-access-api';
import { connectionTitle, connectionStatus } from '../lib/connections-access-presentation';
import { HomeDialog } from './HomeDialog';
import { UiIcon } from './UiIcon';
import { ReusableAccessGrants } from './ReusableAccessGrants';
import { SessionChatLinks } from './SessionChatLinks';
import { SessionCapabilities } from './SessionCapabilities';
import { PrWatchBadge, PrWatchSection } from './PrWatch';
import { usePrWatchRefresh } from '../lib/pr-watch-store';
import { prBadgeLabel, useSessionPrStatuses } from '../lib/pr-watch-presentation';
import type { SessionLinksData } from '../hooks/useSessionLaunch';
import '../styles/session-access.css';
import '../styles/chat-sheets.css';

interface Props {
  sessionId?: string;
  selection?: Pick<AccountSelection, 'accountId' | 'model'> | null;
  connected?: boolean;
  onShowApproval?: () => void;
  launches?: SessionLinksData;
  disabled?: boolean;
}
type AccessPage = 'links' | 'permissions' | 'connections';
function AccessContent({
  sessionId,
  selection,
  connected = true,
  onShowApproval,
  launches,
  disabled,
  page,
  onNavigate,
}: Props & { page: AccessPage; onNavigate(page: AccessPage, trigger: HTMLElement): void }) {
  const [evidence, setEvidence] = useState<SessionAccessEvidence | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(Boolean(sessionId));
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const connections = page === 'connections';
  const [inventory, setInventory] = useState<ConnectionsAccessInventory | null>(null);
  const [inventoryError, setInventoryError] = useState(false);
  const lastFailure = useRef<unknown>(null);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    const timer = setTimeout(() => {
      controller.abort();
      if (active) {
        setError(true);
        setLoading(false);
      }
    }, 15000);
    void apiFetch(sessionAccessRoutes.access(sessionId), {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('Unavailable');
        const value = (await response.json()) as SessionAccessEvidence;
        if (value.sessionId !== sessionId) throw new Error('Session mismatch');
        // Older servers may omit these fields. Present evidence must validate;
        // a malformed observation is a visible failed refresh, never success.
        if (value.readiness !== undefined) {
          value.readiness = RuntimeReadinessSchema.parse(value.readiness);
          if (value.readiness.sessionId !== sessionId)
            throw new Error('Readiness session mismatch');
          const observed = value.readiness.session;
          if (
            observed.state === 'observed' &&
            ((value.account != null &&
              (value.account.accountId !== observed.account.accountId ||
                value.account.provider !== observed.account.provider)) ||
              (value.model != null && value.model !== observed.model))
          )
            throw new Error('Readiness account or model mismatch');
        }
        if (value.helperSupport !== undefined)
          value.helperSupport = SessionHelperSupportSchema.parse(value.helperSupport);
        if (active && !controller.signal.aborted) {
          setEvidence(value);
          setError(false);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          lastFailure.current = cause;
          console.warn('Session access could not be checked', {
            code: 'session_access_read_failed',
            stage: 'read',
            sessionId,
            cause: cause instanceof Error ? cause.name : 'UnknownError',
          });
          setError(true);
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [sessionId, attempt]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!connections) return;
    const controller = new AbortController();
    setInventoryError(false);
    void getConnectionsAccess(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setInventory(value);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          lastFailure.current = cause;
          console.warn('Connections could not be checked', {
            code: 'connections_read_failed',
            stage: 'read',
            sessionId,
            cause: cause instanceof Error ? cause.name : 'UnknownError',
          });
          setInventoryError(true);
        }
      });
    return () => controller.abort();
  }, [connections, sessionId]);
  const stale = Boolean(evidence && (error || !connected || now - evidence.observedAt > 30000));
  const current = evidence?.state === 'current' && !stale && !loading;
  return (
    <div className="session-access">
      {page !== 'links' && error && !loading && (
        <p role="alert">
          {evidence
            ? 'Stale — refresh failed. Showing the earlier observation.'
            : 'Could not check access. Refresh to try again.'}
        </p>
      )}
      <div hidden={!connections}>
        <p className="workspace-muted">
          Configured account and service access. Current session attachments are unknown.
        </p>
        {inventoryError && (
          <p role="alert">Connections could not be checked. Return to Access and retry.</p>
        )}
        {!inventory && !inventoryError && <p role="status">Loading Connections…</p>}
        {inventory && (
          <>
            <p className="workspace-muted">
              Observed {new Date(inventory.generatedAt).toLocaleTimeString()}
            </p>
            <div className="access-row-group">
              {inventory.resources
                .filter(
                  (r) =>
                    r.owner !== 'symposium-account-profiles' && r.kind !== 'personal-connection',
                )
                .map((resource) => (
                  <details key={resource.id} className="session-access-connection">
                    <summary>
                      <span>{connectionTitle(resource, inventory.resources)}</span>
                      <span className="workspace-muted">{connectionStatus(resource)}</span>
                    </summary>
                    <p>{resource.access.summary}</p>
                    <p className="workspace-muted">{resource.verification.reason}</p>
                    <p className="workspace-muted">{resource.access.appliesTo}</p>
                  </details>
                ))}
            </div>
            {!inventory.resources.length && <p>No configured connections reported.</p>}
            {inventory.sources
              .filter((source) => source.state === 'unavailable')
              .map((source) => (
                <p role="status" key={source.id}>
                  {source.id}: unavailable — {source.reason}
                </p>
              ))}
          </>
        )}
      </div>
      <div hidden={page !== 'links'}>
        <SessionChatLinks
          sessionId={sessionId}
          data={launches}
          disabled={Boolean(disabled || !connected || launches?.error)}
        />
        <PrWatchSection sessionId={sessionId} disabled={Boolean(disabled || !connected)} />
        {!sessionId && (
          <p>
            No session has started. The selected account has not been used in this conversation.
          </p>
        )}
        {loading && <p role="status">Checking Access…</p>}
        {page === 'links' && sessionId && !loading && (
          <p role="status">
            {stale
              ? error
                ? 'Stale — refresh failed. Showing the earlier observation.'
                : 'Stale — reconnect or refresh Access.'
              : error
                ? 'Could not check access. Refresh to try again.'
                : evidence?.state === 'current'
                  ? 'Current session observation'
                  : 'Unknown — live evidence is unavailable for this route.'}
          </p>
        )}
        {evidence && (
          <p className="workspace-muted">
            Observed {new Date(evidence.observedAt).toLocaleTimeString()}
          </p>
        )}
        {sessionId && !loading && evidence?.state === 'unknown' && (
          <p className="workspace-muted">
            This runtime has not supplied current session evidence. Configured accounts and services
            do not establish live access; refreshing cannot supply missing measurements.
          </p>
        )}
        <details className="session-access-details">
          <summary>
            Session details<span className="workspace-muted">Account, model and runtime</span>
          </summary>
          <dl className="access-resource-facts">
            <div>
              <dt>Account</dt>
              <dd>
                {evidence?.account?.accountLabel ??
                  (!sessionId ? selection?.accountId : null) ??
                  'Unknown'}
              </dd>
            </div>
            <div>
              <dt>Model</dt>
              <dd>{evidence?.model ?? (!sessionId ? selection?.model : null) ?? 'Unknown'}</dd>
            </div>
            <div>
              <dt>Effective mode</dt>
              <dd>{evidence?.mode ?? 'Unknown'}</dd>
            </div>
            <div>
              <dt>Service attachments</dt>
              <dd>Unknown — configured services have not been observed in this session.</dd>
            </div>
            <div>
              <dt>Tool approvals</dt>
              <dd>
                {evidence?.grants
                  ? evidence.grants.join(', ') || 'No session tool grants'
                  : 'Unknown'}
                <p className="workspace-muted">
                  Skill, workspace and exact-action restrictions still apply.
                </p>
              </dd>
            </div>
            <div>
              <dt>Skill restriction</dt>
              <dd>
                {evidence?.state === 'current'
                  ? (evidence.skillCeiling?.join(', ') ?? 'No active skill ceiling')
                  : 'Unknown'}
              </dd>
            </div>
            <div>
              <dt>Available tools</dt>
              <dd>Unknown — callable tools have not been inventoried for this route.</dd>
            </div>
            <div>
              <dt>Execution limits</dt>
              <dd>Unknown — runtime limits have not been reported here.</dd>
            </div>
          </dl>
        </details>
        <SessionCapabilities evidence={evidence} stale={stale} now={now} />
        <button
          type="button"
          className="session-access-navigation"
          onClick={(event) => onNavigate('permissions', event.currentTarget)}
        >
          Permissions
          <span className="workspace-muted">
            Grants, scope and expiry
            {evidence?.pending?.length ? ` · ${evidence.pending.length} pending` : ''}
          </span>
          <UiIcon name="forward" size={16} />
        </button>
        <button
          type="button"
          className="session-access-navigation"
          onClick={(event) => onNavigate('connections', event.currentTarget)}
        >
          Connections
          <UiIcon name="forward" size={16} />
        </button>
      </div>
      <div hidden={page !== 'permissions'}>
        <section className="access-detail-card">
          <h3>Pending approvals</h3>
          {evidence?.pending ? (
            evidence.pending.length ? (
              evidence.pending.map((p) => (
                <p key={p.permId}>
                  {p.toolName} · {p.scope}
                </p>
              ))
            ) : (
              <p>No pending requests observed.</p>
            )
          ) : (
            <p>Unknown</p>
          )}
          {current && Boolean(evidence?.pending?.length) && onShowApproval && (
            <button className="home-secondary" onClick={onShowApproval}>
              View pending approvals
            </button>
          )}
        </section>
        {sessionId && <ReusableAccessGrants sessionId={sessionId} connected={connected} />}
      </div>
      {!connections && (
        <div className="access-resource-actions">
          {sessionId && (
            <button
              className="home-secondary"
              disabled={loading}
              onClick={() => {
                setNow(Date.now());
                setAttempt((value) => value + 1);
              }}
            >
              Refresh Access
            </button>
          )}
        </div>
      )}
    </div>
  );
}
/** Opens Links & access when navigation adds ?access=links (Session details →
 * "Manage in Links & access"), including while this chat is already mounted.
 * The parameter is consumed so it cannot reopen the dialog later. */
function AccessLinkRequest({ onOpen }: { onOpen(): void }) {
  const [params, setParams] = useSearchParams();
  const requested = params.get('access') === 'links';
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => {
    if (!requested) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('access');
        return next;
      },
      { replace: true },
    );
    open.current();
  }, [requested, setParams]);
  return null;
}
export function SessionAccess(props: Props) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<AccessPage>('links');
  const paneTrigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (page === 'links' && paneTrigger.current?.isConnected) paneTrigger.current.focus();
  }, [page]);
  const inRouter = useInRouterContext();
  useEffect(() => {
    const lost = () => setOpen(false);
    window.addEventListener(AUTH_LOST_EVENT, lost);
    return () => window.removeEventListener(AUTH_LOST_EVENT, lost);
  }, []);
  usePrWatchRefresh({ sessionId: props.sessionId }, props.connected ?? true);
  const pr = useSessionPrStatuses(props.sessionId);
  // A failed read never leaves the last healthy colour in place.
  const prUnavailable = Boolean(pr.inventory?.error) && pr.projections.length > 0;
  const label = `Links & access${prBadgeLabel(pr.watched, pr.needsYou)}${
    prUnavailable ? ', pull request status unavailable' : ''
  }`;
  return (
    <>
      {inRouter && (
        <AccessLinkRequest
          onOpen={() => {
            setPage('links');
            setOpen(true);
          }}
        />
      )}
      <button
        type="button"
        className="session-access-trigger header-action"
        aria-label={label}
        title={label}
        onClick={(event) => {
          event.currentTarget.focus();
          setPage('links');
          setOpen(true);
        }}
      >
        <UiIcon name="connections" />
        <span className="session-access-label">Links &amp; access</span>
        <PrWatchBadge urgency={pr.urgency} needsYou={pr.needsYou} unavailable={prUnavailable} />
      </button>
      {open && (
        <HomeDialog
          title={
            page === 'links'
              ? 'Links & access'
              : page === 'permissions'
                ? 'Permissions'
                : 'Connections'
          }
          onBack={page === 'links' ? undefined : () => setPage('links')}
          backLabel="Back to Links & access"
          className="chat-access-dialog"
          onClose={() => setOpen(false)}
        >
          <AccessContent
            key={props.sessionId ?? 'empty'}
            {...props}
            page={page}
            onNavigate={(next, trigger) => {
              paneTrigger.current = trigger;
              setPage(next);
            }}
            onShowApproval={() => {
              setOpen(false);
              if (props.onShowApproval) props.onShowApproval();
              else
                requestAnimationFrame(() => {
                  const banner = document.querySelector<HTMLElement>('.perm-banner');
                  banner?.scrollIntoView({ block: 'center' });
                  banner?.querySelector<HTMLElement>('button, input')?.focus();
                });
            }}
          />
        </HomeDialog>
      )}
    </>
  );
}
