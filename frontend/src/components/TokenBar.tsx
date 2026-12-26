import { MotionPresence } from './MotionPresence';
import { useEffect, useId, useState } from 'react';
import type { TokensState as TokenState } from '@mitzo/client';
import { formatTokens } from '../lib/formatTokens';
import { effectiveContextLimit } from '../lib/context-usage';
import { ContextSnapshotInspector } from './ContextSnapshotInspector';

function getContextColor(ratio: number): string {
  if (ratio >= 0.95) return 'flashing';
  if (ratio >= 0.8) return 'red';
  if (ratio >= 0.5) return 'yellow';
  return 'normal';
}

interface Props {
  tokenState: TokenState;
  userTurns?: number;
  alwaysVisible?: boolean;
  ownerName?: string;
  sessionId?: string;
}

export function TokenBar({
  tokenState,
  userTurns,
  alwaysVisible = false,
  ownerName,
  sessionId,
}: Props) {
  const [, refreshExpiry] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const summaryId = useId();

  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [expanded]);

  const expiry = tokenState.tokenLimits?.expiresAt;
  useEffect(() => {
    if (expiry === undefined || expiry <= Date.now()) return;
    const timer = setTimeout(
      () => refreshExpiry((value) => value + 1),
      Math.min(expiry - Date.now() + 1, 2 ** 31 - 1),
    );
    return () => clearTimeout(timer);
  }, [expiry]);

  // Don't render until we have data
  if (
    !alwaysVisible &&
    tokenState.turnIndex === 0 &&
    !tokenState.agentContext &&
    !tokenState.sessionTotal
  )
    return null;

  // Legacy replay events can carry the former hardcoded ceiling. Capacity must
  // come from evidence for the model, independently of the measured count. The
  // same limit serves every context meter and seat rotation.
  const ceiling = effectiveContextLimit(tokenState.tokenLimits) ?? 0;
  const agentContext = tokenState.agentContext ?? 0;
  const sessionTotal = tokenState.sessionTotal ?? 0;
  const numCompactions = tokenState.numCompactions ?? 0;
  const nativeUsage = tokenState.sessionTotalStatus !== undefined;
  // Zero is also the initial/restored sentinel; it does not prove an empty window.
  const hasCount = Number.isFinite(agentContext) && agentContext > 0;
  const stale = !!tokenState.tokenLimits?.stale || (expiry !== undefined && expiry <= Date.now());
  const hasContext = hasCount && Number.isFinite(ceiling) && ceiling > 0 && !stale;
  const ratio = hasContext ? Math.min(1, agentContext / ceiling) : 0;
  const color = hasContext ? getContextColor(ratio) : 'unknown';
  const summary = hasContext
    ? `Context ${formatTokens(agentContext)}/${formatTokens(ceiling)} (${Math.round(ratio * 100)}%)`
    : hasCount
      ? `Context ${formatTokens(agentContext)}; limit not reported`
      : 'Context usage not reported';

  return (
    <div className="token-wheel-control">
      <button
        className={`token-bar token-bar--${color}`}
        onClick={() => setExpanded((v) => !v)}
        onContextMenu={(event) => {
          event.preventDefault();
          setExpanded((value) => !value);
        }}
        aria-label="Token usage"
        aria-expanded={expanded}
        aria-describedby={summaryId}
        title={ownerName ? `Token usage — ${ownerName}` : 'Token usage — press for details'}
      >
        <svg className="token-wheel" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
          <circle
            className="token-wheel-track"
            cx="12"
            cy="12"
            r="9"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
          />
          {hasContext ? (
            <circle
              className="token-wheel-fill"
              cx="12"
              cy="12"
              r="9"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              pathLength="100"
              strokeDasharray="100"
              strokeDashoffset={100 - ratio * 100}
              transform="rotate(-90 12 12)"
              opacity={0.45 + ratio * 0.55}
            />
          ) : (
            <text x="12" y="16" textAnchor="middle" fill="currentColor" fontSize="12">
              ?
            </text>
          )}
        </svg>
        <span id={summaryId} className="sr-only">
          {ownerName ? `${ownerName}: ` : ''}
          {summary}
          {sessionTotal > 0 ? `; Cumulative usage ${formatTokens(sessionTotal)}` : ''}
        </span>
      </button>
      <MotionPresence open={expanded} kind="popover" appear={false}>
        <div className="token-bar-detail">
          {sessionId && <ContextSnapshotInspector sessionId={sessionId} disabled={!expanded} />}
          {ownerName && (
            <div className="token-bar-detail-row">
              <span>Agent</span>
              <span>{ownerName}</span>
            </div>
          )}
          <section className="token-bar-metric">
            <div className="token-bar-detail-row">
              <span>{nativeUsage ? 'Latest request' : 'Current context'}</span>
              <span>
                {hasContext
                  ? `${agentContext.toLocaleString()} / ${ceiling.toLocaleString()}`
                  : hasCount
                    ? `${agentContext.toLocaleString()} / limit not reported`
                    : 'Not reported'}
              </span>
            </div>
            {hasContext && (
              <p className="token-bar-note">
                {Math.round(ratio * 100)}% of{' '}
                {ceiling === tokenState.tokenLimits?.autoCompactThreshold
                  ? 'the point where this chat compacts'
                  : 'effective limit'}
              </p>
            )}
            <p className="token-bar-note">
              {nativeUsage
                ? 'Input + output for the latest model request, including cached input.'
                : 'Input context from the latest model request, including cached input.'}
            </p>
          </section>
          {userTurns !== undefined && (
            <div className="token-bar-detail-row">
              <span>User turns</span>
              <span>{userTurns}</span>
            </div>
          )}
          <div className="token-bar-detail-row">
            <span>{nativeUsage ? 'Runtime turns' : 'Agent turns'}</span>
            <span>
              {tokenState.numTurns > 0
                ? `${tokenState.numTurns} ${tokenState.numTurns === 1 ? 'turn' : 'turns'}`
                : 'Not reported'}
            </span>
          </div>
          <div className="token-bar-detail-row">
            <span>Compactions</span>
            <span>
              {tokenState.compactionPhase === 'compacting' ? 'In progress' : numCompactions}
            </span>
          </div>
          <section className="token-bar-metric">
            <div className="token-bar-detail-row">
              <span>Cumulative usage</span>
              <span>
                {tokenState.sessionTotalStatus === 'unknown'
                  ? 'Not reported'
                  : sessionTotal.toLocaleString()}
              </span>
            </div>
            <p className="token-bar-note">
              Input + output across model requests. Earlier context can be counted again.
            </p>
            <p className="token-bar-note">
              {nativeUsage
                ? 'Reported so far for the current runtime thread, including any resumed history.'
                : 'Reported across agent runs in this session.'}
            </p>
          </section>
          <details className="token-bar-help">
            <summary>How these numbers work</summary>
            <p>
              The model requests a tool, its result is added to retained history, and the next model
              request uses that history again. Usage adds up across those requests and can exceed
              the context limit. A user turn can contain many model requests.
            </p>
            <p>
              Prompt caching reuses computed KV states for unchanged input. Cached tokens still
              count as context and usage; caching does not increase the context limit.
            </p>
            <p>
              Compaction reduces retained history as the current context grows. Cumulative usage
              does not trigger compaction.
            </p>
            <p>
              User turns count submitted messages in this transcript. Agent/runtime turns follow the
              runtime’s definition and can include multiple model requests and tools. Website count
              is not a token count. Context blocks, instructions and retained tool results occupy
              the current window; cumulative usage counts repeated input and generated output over
              time.
            </p>
            <p>
              Repeated context and large tool results can reveal optimization opportunities. Compare
              cache reuse and model pricing before judging efficiency: this total is not a cost
              figure or a final billing record.
            </p>
          </details>
          {tokenState.tokenLimits && (
            <>
              <div className="token-bar-detail-row">
                <span>Model</span>
                <span>{tokenState.tokenLimits.model}</span>
              </div>
              {tokenState.tokenLimits.autoCompactThreshold && (
                <div className="token-bar-detail-row">
                  <span>Compacts at</span>
                  <span>{tokenState.tokenLimits.autoCompactThreshold.toLocaleString()}</span>
                </div>
              )}
              {tokenState.tokenLimits.contextWindow && (
                <div className="token-bar-detail-row">
                  <span>
                    {tokenState.tokenLimits.source === 'runtime'
                      ? 'Effective context limit'
                      : 'Model context limit'}
                  </span>
                  <span>{tokenState.tokenLimits.contextWindow.toLocaleString()}</span>
                </div>
              )}
              {tokenState.tokenLimits.inputTokenLimit && (
                <div className="token-bar-detail-row">
                  <span>Maximum input</span>
                  <span>{tokenState.tokenLimits.inputTokenLimit.toLocaleString()}</span>
                </div>
              )}
              {tokenState.tokenLimits.outputTokenLimit && (
                <div className="token-bar-detail-row">
                  <span>Maximum output</span>
                  <span>{tokenState.tokenLimits.outputTokenLimit.toLocaleString()}</span>
                </div>
              )}
              <div className="token-bar-detail-row">
                <span>Limit source</span>
                <span>
                  {tokenState.tokenLimits.sourceName ??
                    {
                      runtime: 'Runtime',
                      provider: 'Provider',
                      catalog: 'Catalog',
                      unknown: 'Not reported',
                    }[tokenState.tokenLimits.source]}
                  {stale ? ' (stale)' : ''}
                </span>
              </div>
              {tokenState.tokenLimits.checkedAt !== undefined && (
                <div className="token-bar-detail-row">
                  <span>Last checked</span>
                  <span>{new Date(tokenState.tokenLimits.checkedAt).toLocaleString()}</span>
                </div>
              )}
            </>
          )}
          {!nativeUsage && (
            <div className="token-bar-detail-row">
              <span>Agent #</span>
              <span>{tokenState.turnIndex}</span>
            </div>
          )}
        </div>
      </MotionPresence>
    </div>
  );
}
