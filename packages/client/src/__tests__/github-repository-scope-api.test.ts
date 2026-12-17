import { expect, it, vi } from 'vitest';
import {
  GithubRepositoryScopeApiClient,
  parseGithubRepository,
} from '../github-repository-scope-api.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

it('accepts owner/name and GitHub URLs, and rejects anything else', () => {
  expect(parseGithubRepository(' dimakis/mitzo-core ')).toBe('dimakis/mitzo-core');
  expect(parseGithubRepository('https://github.com/dimakis/contexgin.git')).toBe(
    'dimakis/contexgin',
  );
  expect(parseGithubRepository('https://github.com/dimakis/life-ops/')).toBe('dimakis/life-ops');
  // Common pasted forms: no scheme, http, www, SSH remote, .git plus slash.
  for (const pasted of [
    'github.com/dimakis/centaur',
    'http://github.com/dimakis/centaur',
    'https://www.github.com/dimakis/centaur',
    'www.github.com/dimakis/centaur',
    'git@github.com:dimakis/centaur.git',
    'https://github.com/dimakis/centaur.git/',
    'HTTPS://GitHub.com/dimakis/centaur',
  ])
    expect(parseGithubRepository(pasted)).toBe('dimakis/centaur');
  // A repository genuinely named with a .git-like suffix keeps the rest.
  expect(parseGithubRepository('dimakis/site.github.io')).toBe('dimakis/site.github.io');
  for (const bad of ['', 'mitzo', 'a/b/c', '-x/y', 'x/..', 'x/.', 'own er/repo', 'x/y z'])
    expect(parseGithubRepository(bad)).toBeNull();
});

it('posts exactly one repository with the revision and the step-up capability', async () => {
  const fetch = vi.fn(async () => json({ connection: { id: 'c1', revision: 4 } }));
  const api = new GithubRepositoryScopeApiClient(fetch);
  await expect(
    api.add({ id: 'c 1', revision: 3, repository: 'dimakis/centaur', csrf: 'fresh' }),
  ).resolves.toEqual({ id: 'c1', revision: 4 });
  expect(fetch).toHaveBeenCalledWith(
    '/api/connections/c%201/github-repositories',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'x-csrf-token': 'fresh' }),
      body: JSON.stringify({ revision: 3, repository: 'dimakis/centaur', csrf: 'fresh' }),
    }),
  );
});

it('surfaces the server refusal instead of reporting success', async () => {
  const fetch = vi.fn(async () =>
    json({ error: 'Connection changed; refresh and try again.' }, 409),
  );
  const api = new GithubRepositoryScopeApiClient(fetch);
  const input = { id: 'c1', revision: 3, repository: 'dimakis/centaur', csrf: 'fresh' };
  await expect(api.add(input)).rejects.toThrow('Connection changed; refresh and try again.');
  fetch.mockResolvedValueOnce(new Response('oops', { status: 500 }));
  await expect(api.add(input)).rejects.toThrow('was not added');
  fetch.mockResolvedValueOnce(json({}));
  await expect(api.add(input)).rejects.toThrow('did not confirm');
});
