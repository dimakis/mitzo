import { useEffect, useRef, useState, type FormEvent } from 'react';
import { parseGithubRepository } from '@mitzo/client';
import { addGithubRepository } from '../lib/connections-api';
import type { PendingConnectionChange } from '../lib/connection-change-authorization';
import type { ManagedConnection } from '../types/connections';

type RequireReauthorization = (request?: PendingConnectionChange | true) => boolean;
type OnAction = (
  name: string,
  action: () => Promise<unknown>,
  success: string,
  onFailure?: () => void,
  onSuccess?: () => void,
) => Promise<boolean>;

/** The repositories a read-only GitHub connection may read, and one reviewed
 * way to add another. The scope is shared: PR Watch, repository checkout and
 * publication requests all use it (publication keeps its own approval), so
 * the confirmation names every effect before the change is sent. */
export function GithubRepositoryScope({
  connection,
  csrf,
  busy,
  requireReauthorization,
  onAction,
  pendingChange = null,
  onConfirmIdentity,
}: {
  connection: ManagedConnection;
  csrf: string;
  busy: string | null;
  requireReauthorization: RequireReauthorization;
  onAction: OnAction;
  /** This control's change retained while identity is confirmed. */
  pendingChange?: PendingConnectionChange | null;
  onConfirmIdentity?: () => void;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [proposed, setProposed] = useState<string | null>(null);
  const allowed = Array.isArray(connection.publicConfig.allowedRepositories)
    ? connection.publicConfig.allowedRepositories
    : [];
  const allowedKey = allowed.join('\n').toLowerCase();
  const typed = useRef(value);
  typed.current = value;
  // The repository now in scope (added directly, or after identity
  // confirmation applied the retained change) is cleared from the field.
  useEffect(() => {
    const repository = parseGithubRepository(typed.current);
    if (repository && allowedKey.split('\n').includes(repository.toLowerCase())) setValue('');
  }, [allowedKey]);
  if (connection.templateId !== 'github-readonly' || connection.templateVersion !== 1) return null;
  const active = connection.status === 'active';
  const headingId = `github-repositories-${connection.id}`;
  const review = (event: FormEvent) => {
    event.preventDefault();
    const repository = parseGithubRepository(value);
    if (!repository) {
      setProposed(null);
      return setError('Enter a repository as owner/repository or its GitHub URL.');
    }
    if (allowed.some((r) => r.toLowerCase() === repository.toLowerCase())) {
      setProposed(null);
      return setError(`${repository} is already allowed.`);
    }
    setError('');
    setProposed(repository);
  };
  const add = (repository: string) => {
    const save = (proof: string) =>
      addGithubRepository({
        id: connection.id,
        revision: connection.revision,
        repository,
        csrf: proof,
      });
    const success = `${repository} added to ${connection.label}.`;
    // Retained when identity confirmation is needed, then applied with the
    // fresh capability without another tap (the shared Connections gate).
    const request: PendingConnectionChange = {
      connectionId: connection.id,
      description: `Add ${repository} to ${connection.label}`,
      success,
      apply: save,
      area: 'github-repositories',
    };
    setProposed(null);
    if (!requireReauthorization(request)) return;
    void onAction(`repository:${connection.id}`, () => save(csrf), success);
  };
  const accounts = connection.desiredAccountIds.length
    ? connection.desiredAccountIds.join(', ')
    : 'no AI accounts yet';
  return (
    <section className="connections-repositories" aria-labelledby={headingId}>
      <h3 id={headingId}>GitHub repositories</h3>
      <p className="workspace-muted">
        PR Watch, repository checkout and publishing requests can use only these repositories.
      </p>
      {allowed.length ? (
        <ul className="connections-repository-list">
          {allowed.map((repository) => (
            <li key={repository}>{repository}</li>
          ))}
        </ul>
      ) : (
        <p>No repositories yet.</p>
      )}
      <form className="connections-field" onSubmit={review} noValidate>
        <label htmlFor={`${headingId}-input`}>Repository to add</label>
        <input
          id={`${headingId}-input`}
          value={value}
          placeholder="owner/repository"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${headingId}-error` : undefined}
          onChange={(e) => {
            setValue(e.target.value);
            setProposed(null);
          }}
        />
        {error && (
          <p id={`${headingId}-error`} role="alert">
            {error}
          </p>
        )}
        {!active && (
          <p className="workspace-muted">
            Repositories can be added while the connection is active.
          </p>
        )}
        <button type="submit" disabled={!active || busy !== null || !value.trim()}>
          Review addition
        </button>
      </form>
      {pendingChange && (
        <p className="connections-notice" role="status">
          {pendingChange.description}.{' '}
          {onConfirmIdentity ? (
            <button type="button" className="workspace-text-link" onClick={onConfirmIdentity}>
              Confirm your identity
            </button>
          ) : (
            'Confirm your identity'
          )}{' '}
          and it will be applied automatically.
        </p>
      )}
      {proposed && (
        <div
          className="connections-repository-confirmation"
          role="group"
          aria-label={`Add ${proposed} to ${connection.label}?`}
        >
          <p>
            <strong>
              Add {proposed} to {connection.label}?
            </strong>
          </p>
          <p>
            PR Watch can read its pull requests, CI and reviews, and chats on this connection’s AI
            accounts ({accounts}) can check the repository out. Publishing to it still needs its own
            approval. This is recorded in the connection’s audit history.
          </p>
          <div className="connections-actions">
            <button
              type="button"
              className="workspace-primary"
              disabled={busy !== null}
              onClick={() => add(proposed)}
            >
              Add repository
            </button>
            <button type="button" onClick={() => setProposed(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
