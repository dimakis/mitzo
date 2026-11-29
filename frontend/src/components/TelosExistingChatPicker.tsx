import { useEffect, useMemo, useState } from 'react';
import type { TelosAdoptionCandidate, TelosAdoptionCandidates } from '@mitzo/protocol';
import { UiIcon } from './UiIcon';
import './TelosExistingChatPicker.css';

const REASON_LABELS: Record<NonNullable<TelosAdoptionCandidate['reason']>, string> = {
  existing_chat_busy: 'Busy',
  existing_chat_openshell: 'OpenShell',
  existing_chat_foreign_operator: 'Other login',
  existing_chat_incompatible: 'Not supported',
  existing_chat_has_role: 'Has a role',
};

function describe(candidate: TelosAdoptionCandidate) {
  return [
    candidate.accountLabel,
    candidate.model,
    candidate.location === 'openshell' ? 'OpenShell' : candidate.location ? 'Local Mac' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Rows of the operator's existing chats. Ineligible chats stay listed with
 * their named reason; selection grants nothing until the reviewed setup. */
export function TelosExistingChatPicker({
  role,
  load,
  selectedId,
  disabled,
  onSelect,
}: {
  role: 'lead' | 'worker';
  load(signal: AbortSignal): Promise<TelosAdoptionCandidates>;
  selectedId: string | null;
  disabled: boolean;
  onSelect(candidate: TelosAdoptionCandidate): void;
}) {
  const [result, setResult] = useState<TelosAdoptionCandidates | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [eligibleOnly, setEligibleOnly] = useState(false);
  const [explained, setExplained] = useState<TelosAdoptionCandidate | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    setError(null);
    load(abort.signal)
      .then((next) => {
        if (!abort.signal.aborted) setResult(next);
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setError('Your chats could not be loaded. Nothing was assigned. Try again.');
      });
    return () => abort.abort();
  }, [load, attempt]);
  const rows = useMemo(() => {
    const words = query.trim().toLowerCase();
    return (result?.candidates ?? []).filter(
      (candidate) =>
        (!eligibleOnly || !candidate.reason) &&
        (!words || `${candidate.title} ${describe(candidate)}`.toLowerCase().includes(words)),
    );
  }, [result, query, eligibleOnly]);
  if (error)
    return (
      <div className="telos-existing-chats">
        <p role="alert">{error}</p>
        <button type="button" className="home-secondary" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </button>
      </div>
    );
  if (!result)
    return (
      <p role="status" className="telos-existing-chats-status">
        Loading your chats…
      </p>
    );
  return (
    <div className="telos-existing-chats">
      <p>
        Pick any of your chats, Codex or Claude. It keeps its history, workspace and settings, and
        becomes this item&rsquo;s {role}.
      </p>
      <label className="telos-existing-chats-search">
        <UiIcon name="search" size={16} />
        <span className="sr-only">Search chats</span>
        <input
          type="search"
          placeholder="Search chats"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className="telos-existing-chats-filter">
        <label>
          <input
            type="checkbox"
            checked={eligibleOnly}
            onChange={(event) => setEligibleOnly(event.target.checked)}
          />
          Only chats that can be chosen
        </label>
        <span>
          {rows.length} {rows.length === 1 ? 'chat' : 'chats'}
          {result.truncated ? ' (most recent 100)' : ''}
        </span>
      </div>
      <div className="telos-existing-chats-rows" role="radiogroup" aria-label="Your chats">
        {rows.length === 0 && <p className="telos-existing-chats-status">No chats match.</p>}
        {rows.map((candidate) => {
          const selected = candidate.conversationId === selectedId;
          return (
            <button
              key={candidate.conversationId}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-disabled={candidate.reason ? true : undefined}
              disabled={disabled}
              className="telos-existing-chat-row"
              onClick={() => {
                if (candidate.reason) setExplained(candidate);
                else {
                  setExplained(null);
                  onSelect(candidate);
                }
              }}
            >
              <UiIcon name="chats" size={16} />
              <span className="telos-existing-chat-copy">
                <span className="telos-existing-chat-title">{candidate.title}</span>
                <span className="telos-existing-chat-meta">
                  {candidate.engine && (
                    <span className="telos-existing-chat-engine">
                      {candidate.engine === 'claude' ? 'Claude' : 'Codex'}
                    </span>
                  )}
                  {describe(candidate)}
                </span>
              </span>
              <span
                className={
                  candidate.reason
                    ? 'telos-existing-chat-state telos-existing-chat-state--blocked'
                    : 'telos-existing-chat-state'
                }
              >
                {candidate.reason ? REASON_LABELS[candidate.reason] : selected ? 'Selected' : ''}
              </span>
            </button>
          );
        })}
      </div>
      {explained && (
        <p role="status" className="telos-existing-chats-reason">
          {explained.title}: {explained.message}
        </p>
      )}
    </div>
  );
}
