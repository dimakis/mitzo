import type { ApiFetch } from './api-client.js';

/** `owner/name` with GitHub's owner and repository name rules (the server
 * canonicalises and re-validates; this only catches typing mistakes early). */
export const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[\w.-]{1,100}$/;

export function parseGithubRepository(value: string): string | null {
  // Pasted forms: https/http, with or without scheme or www., the SSH remote
  // (git@github.com:owner/repo.git), and a trailing slash after .git.
  const repository = value
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const name = repository.split('/')[1];
  return GITHUB_REPOSITORY_PATTERN.test(repository) && name !== '.' && name !== '..'
    ? repository
    : null;
}

/** Adds one repository to a read-only GitHub connection's scope through the
 * operator's audited Connections route. Requires the recent-reauthorization
 * capability; a refusal throws with the server's message. */
export class GithubRepositoryScopeApiClient {
  constructor(private fetch: ApiFetch) {}

  async add<T = unknown>(
    input: { id: string; revision: number; repository: string; csrf: string },
    signal?: AbortSignal,
  ): Promise<T> {
    const { id, revision, repository, csrf } = input;
    const response = await this.fetch(
      `/api/connections/${encodeURIComponent(id)}/github-repositories`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ revision, repository, csrf }),
        signal,
      },
    );
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = (body as { error?: unknown } | null)?.error;
      throw Error(
        typeof error === 'string' && error
          ? error
          : 'The repository was not added. Refresh the connection and try again.',
      );
    }
    const connection = (body as { connection?: unknown } | null)?.connection;
    if (!connection || typeof connection !== 'object')
      throw Error('The server did not confirm the change. Refresh the connection.');
    return connection as T;
  }
}
