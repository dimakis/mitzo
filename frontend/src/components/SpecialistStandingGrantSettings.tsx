import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  SpecialistStandingGrantSaveSchema,
  SpecialistStandingGrantSummarySchema,
  type SpecialistStandingGrantSummary,
} from '@mitzo/protocol';
import { apiFetch, AUTH_LOST_EVENT } from '../lib/api-fetch';
import { createBrowserId } from '../lib/browser-crypto';
import { MotionDetails } from './MotionDetails';

const ViewSchema = z.object({
  accounts: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      models: z.array(z.object({ id: z.string(), label: z.string().optional() })),
    }),
  ),
  standingGrants: z.array(SpecialistStandingGrantSummarySchema).default([]),
  grantSources: z
    .array(z.object({ connectionId: z.string(), repository: z.string(), accountId: z.string() }))
    .default([]),
  grantSourcesUnavailable: z.boolean().optional(),
});
type View = z.infer<typeof ViewSchema>;
type Save = z.infer<typeof SpecialistStandingGrantSaveSchema>;
type GrantMode = 'ask' | 'agent' | 'auto';
/** The same repository can be reachable through more than one connection, so
 * the connection+repository pair is the option identity, never the name alone. */
const sourceKey = (entry: { connectionId: string; repository: string }) =>
  JSON.stringify([entry.connectionId, entry.repository]);

/** A standing grant replaces the per-chat authorize card for covered requests.
 * Creating one is operator configuration, so this editor stays deliberately
 * minimal: list, revoke, create. */
export function SpecialistStandingGrantSettings({ sessionId }: { sessionId: string }) {
  const [requested, setRequested] = useState(false);
  return (
    <MotionDetails
      summary="Standing grants"
      summaryClassName="collection-section-toggle"
      onExpandedChange={(open) => {
        if (open) setRequested(true);
      }}
    >
      {requested && <SpecialistStandingGrantEditor key={sessionId} sessionId={sessionId} />}
    </MotionDetails>
  );
}

function SpecialistStandingGrantEditor({ sessionId }: { sessionId: string }) {
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState<Save>();
  const [label, setLabel] = useState('');
  const [source, setSource] = useState('');
  const [role, setRole] = useState('');
  const [account, setAccount] = useState('');
  const [model, setModel] = useState('');
  const [duration, setDuration] = useState(60);
  const [perChatConsultations, setPerChatConsultations] = useState<number | ''>('');
  const [contextBytes, setContextBytes] = useState(32000);
  const [daily, setDaily] = useState(10);
  const [days, setDays] = useState(30);
  const [profileIds, setProfileIds] = useState('');
  const [sessionIds, setSessionIds] = useState('');
  const [routeMode, setRouteMode] = useState<'ask' | 'agent' | 'auto'>('auto');
  const [routes, setRoutes] = useState<
    { role: string; accountId: string; model: string; permissionMode: 'ask' | 'agent' | 'auto' }[]
  >([]);
  const lifetime = useRef({ generation: 0 });
  const endpoint = `/api/specialist-model-policy/${encodeURIComponent(sessionId)}`;
  const recoveryKey = `mitzo-standing-grant-save:${sessionId}`;
  const retain = (save?: Save) => {
    setPending(save);
    try {
      if (save) sessionStorage.setItem(recoveryKey, JSON.stringify(save));
      else sessionStorage.removeItem(recoveryKey);
    } catch {
      setStatus('Save recovery is available while this dialog remains open.');
    }
  };
  const load = async () => {
    const current = lifetime.current.generation;
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(endpoint, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Error('Standing grants could not be loaded. Refresh to try again.');
      const value = ViewSchema.parse(await response.json());
      if (current !== lifetime.current.generation) return;
      setView(value);
      setAccount((old) => old || value.accounts[0]?.id || '');
      setSource((old) => old || (value.grantSources[0] ? sourceKey(value.grantSources[0]) : ''));
    } catch (cause) {
      if (current === lifetime.current.generation)
        setError(cause instanceof Error ? cause.message : 'Standing grants unavailable.');
    } finally {
      if (current === lifetime.current.generation) setBusy(false);
    }
  };
  useEffect(() => {
    const owner = lifetime.current;
    let recovery: Save | undefined;
    try {
      const retained = sessionStorage.getItem(recoveryKey);
      if (retained) {
        recovery = SpecialistStandingGrantSaveSchema.parse(JSON.parse(retained));
        setPending(recovery);
      }
    } catch {
      setError('Saved recovery could not be read. Refresh standing grants before another save.');
    }
    void load();
    const retire = () => {
      owner.generation++;
      setView(undefined);
      setPending(undefined);
      setBusy(false);
      setError('Sign in again to edit standing grants.');
      try {
        sessionStorage.removeItem(recoveryKey);
      } catch {
        /* Storage may be unavailable. */
      }
    };
    window.addEventListener(AUTH_LOST_EVENT, retire);
    return () => {
      owner.generation++;
      window.removeEventListener(AUTH_LOST_EVENT, retire);
    };
    // The parent keys this component by the ordinary conversation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  const request = (grant: Save['grant']): Save => {
    // A new grant is its own request: the store requires grantId === requestId.
    const requestId = createBrowserId();
    return { requestId, grantId: requestId, expectedRevision: 0, grant };
  };
  const save = async (save: Save) => {
    const current = lifetime.current.generation;
    retain(save);
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const response = await apiFetch(`${endpoint}/standing-grants`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(save),
        signal: AbortSignal.timeout(20000),
      });
      const body = await response.json();
      if (current !== lifetime.current.generation) return;
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) retain();
        throw Error(
          typeof body.error === 'string'
            ? body.error
            : 'Save could not be confirmed. Retry the original save.',
        );
      }
      retain();
      setLabel('');
      setRoutes([]);
      setStatus('Standing grant saved. Covered authorizations skip their approval card.');
      await load();
    } catch (cause) {
      if (current === lifetime.current.generation)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Save could not be confirmed. Retry the original save.',
        );
    } finally {
      if (current === lifetime.current.generation) setBusy(false);
    }
  };
  const revoke = async (grant: SpecialistStandingGrantSummary) => {
    const current = lifetime.current.generation;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const response = await apiFetch(
        `${endpoint}/standing-grants/${encodeURIComponent(grant.grantId)}/revoke`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: createBrowserId(), expectedRevision: grant.revision }),
          signal: AbortSignal.timeout(20000),
        },
      );
      const body = await response.json();
      if (current !== lifetime.current.generation) return;
      if (!response.ok)
        throw Error(
          typeof body.error === 'string'
            ? body.error
            : 'Revocation could not be confirmed. Refresh and retry.',
        );
      setStatus('Standing grant revoked. Covered policies stop at their next consult.');
      await load();
    } catch (cause) {
      if (current === lifetime.current.generation)
        setError(
          cause instanceof Error ? cause.message : 'Revocation could not be confirmed. Refresh.',
        );
    } finally {
      if (current === lifetime.current.generation) setBusy(false);
    }
  };
  const splitIds = (value: string) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
  const selectedSource = view?.grantSources.find((entry) => sourceKey(entry) === source);
  const draftGrant = (): Save['grant'] | undefined => {
    if (!selectedSource || !label.trim() || !routes.length) return undefined;
    const grant = {
      label: label.trim(),
      expiresAt: Date.now() + Math.max(1, days) * 86_400_000,
      routes,
      repositories: [
        { connectionId: selectedSource.connectionId, repository: selectedSource.repository },
      ],
      perChat: {
        durationMinutes: Math.max(1, duration),
        maxConsultations: perChatConsultations === '' ? null : perChatConsultations,
        maxContextBytes: Math.max(1, contextBytes),
      },
      dailyConsultations: Math.max(1, daily),
      eligible: { profileIds: splitIds(profileIds), sessionIds: splitIds(sessionIds) },
    };
    return SpecialistStandingGrantSaveSchema.safeParse({
      requestId: createBrowserId(),
      grantId: createBrowserId(),
      expectedRevision: 0,
      grant,
    }).success
      ? grant
      : undefined;
  };
  const grantReady = draftGrant();
  return (
    <div className="conversation-agent-identity">
      <p>
        A standing grant covers eligible Symposium authorizations without a per-chat approval card.
        Chats launched with an eligible Agent Library profile, or named sessions, may use it within
        these bounds and a daily consultation budget. Each route names the autonomy its covered
        authorizations may run at; a request for anything wider keeps the card.
      </p>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      {!view && (
        <p role="status">{busy ? 'Loading standing grants…' : 'Standing grants unavailable.'}</p>
      )}
      <button
        type="button"
        className="conversation-agents-row"
        disabled={busy || !!pending}
        onClick={() => void load()}
      >
        Refresh standing grants
      </button>
      {pending && (
        <button
          type="button"
          className="conversation-agents-row"
          disabled={busy}
          onClick={() => void save(pending)}
        >
          Retry original save
        </button>
      )}
      {view &&
        view.standingGrants.map((grant) => (
          <div className="conversation-agent-identity" key={grant.grantId}>
            <strong>{grant.label}</strong>
            <small>
              {grant.revokedAt
                ? 'Revoked'
                : grant.expiresAt <= Date.now()
                  ? 'Expired'
                  : `Revision ${grant.revision} · ${grant.dailyUsed}/${grant.dailyConsultations} consultations today · expires ${new Date(grant.expiresAt).toLocaleDateString()}`}
            </small>
            {!grant.revokedAt && (
              <button
                type="button"
                className="conversation-agents-row"
                disabled={busy}
                onClick={() => void revoke(grant)}
              >
                Revoke {grant.label}
              </button>
            )}
          </div>
        ))}
      {view && (
        <fieldset disabled={busy || !!pending} className="conversation-agent-identity">
          <legend>New standing grant</legend>
          <label className="conversation-agent-field">
            Label
            <input value={label} onChange={(event) => setLabel(event.target.value)} />
          </label>
          <label className="conversation-agent-field">
            Repository
            <select value={source} onChange={(event) => setSource(event.target.value)}>
              {view.grantSources.map((entry) => {
                const duplicated = view.grantSources.some(
                  (other) => other !== entry && other.repository === entry.repository,
                );
                return (
                  <option key={sourceKey(entry)} value={sourceKey(entry)}>
                    {duplicated ? `${entry.repository} · ${entry.connectionId}` : entry.repository}
                  </option>
                );
              })}
            </select>
          </label>
          {view.grantSourcesUnavailable && (
            <p role="alert">
              Repository sources are unavailable right now. Refresh standing grants to retry.
            </p>
          )}
          {routes.map((route, index) => (
            <div
              className="conversation-agent-identity"
              key={`${route.role}:${route.accountId}:${route.model}`}
            >
              <strong>
                {route.role} · {route.model} · {route.permissionMode}
              </strong>
              <button
                type="button"
                className="conversation-agents-row"
                onClick={() => setRoutes(routes.filter((_, i) => i !== index))}
              >
                Remove {route.role} route
              </button>
            </div>
          ))}
          <label className="conversation-agent-field">
            Role
            <input value={role} onChange={(event) => setRole(event.target.value)} />
          </label>
          <label className="conversation-agent-field">
            Charged account
            <select
              value={account}
              onChange={(event) => {
                setAccount(event.target.value);
                setModel('');
              }}
            >
              {view.accounts.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
            </select>
          </label>
          <label className="conversation-agent-field">
            Model ID
            <input
              list={`standing-grant-models-${sessionId}`}
              value={model}
              onChange={(event) => setModel(event.target.value)}
            />
          </label>
          <datalist id={`standing-grant-models-${sessionId}`}>
            {view.accounts
              .find((entry) => entry.id === account)
              ?.models.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
          </datalist>
          <label className="conversation-agent-field">
            Route autonomy
            <select
              value={routeMode}
              onChange={(event) => setRouteMode(event.target.value as GrantMode)}
            >
              <option value="auto">Auto</option>
              <option value="agent">Agent</option>
              <option value="ask">Ask</option>
            </select>
          </label>
          <small>
            The approved autonomy ceiling for this route. A covered authorization running at this
            mode or narrower skips its approval card; a wider request keeps the card.
          </small>
          <button
            type="button"
            className="conversation-agents-row"
            disabled={
              !role.trim() ||
              !account ||
              !model.trim() ||
              routes.some(
                (route) =>
                  route.role === role.trim() &&
                  route.accountId === account &&
                  route.model === model.trim(),
              )
            }
            onClick={() => {
              setRoutes([
                ...routes,
                {
                  role: role.trim(),
                  accountId: account,
                  model: model.trim(),
                  permissionMode: routeMode,
                },
              ]);
              setRole('');
              setModel('');
              setRouteMode('auto');
            }}
          >
            Add route
          </button>
          <label className="conversation-agent-field">
            Duration minutes per chat
            <input
              type="number"
              min="1"
              max="120"
              value={duration}
              onChange={(event) => setDuration(Number(event.target.value))}
            />
          </label>
          <label className="conversation-agent-field">
            Consultations per chat
            <input
              type="number"
              min="1"
              step="1"
              placeholder="Unlimited"
              value={perChatConsultations}
              onChange={(event) =>
                setPerChatConsultations(event.target.value === '' ? '' : Number(event.target.value))
              }
            />
          </label>
          <label className="conversation-agent-field">
            Context bytes per chat
            <input
              type="number"
              min="1"
              max="128000"
              value={contextBytes}
              onChange={(event) => setContextBytes(Number(event.target.value))}
            />
          </label>
          <label className="conversation-agent-field">
            Consultations per day
            <input
              type="number"
              min="1"
              step="1"
              value={daily}
              onChange={(event) => setDaily(Number(event.target.value))}
            />
          </label>
          <label className="conversation-agent-field">
            Days active
            <input
              type="number"
              min="1"
              value={days}
              onChange={(event) => setDays(Number(event.target.value))}
            />
          </label>
          <label className="conversation-agent-field">
            Eligible Agent Library profile IDs
            <input
              value={profileIds}
              placeholder="worker-profile"
              onChange={(event) => setProfileIds(event.target.value)}
            />
          </label>
          <label className="conversation-agent-field">
            Eligible session IDs
            <input
              value={sessionIds}
              placeholder="seat chat session IDs"
              onChange={(event) => setSessionIds(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="conversation-agents-row"
            disabled={!grantReady}
            onClick={() => grantReady && void save(request(grantReady))}
          >
            Save standing grant
          </button>
        </fieldset>
      )}
    </div>
  );
}
