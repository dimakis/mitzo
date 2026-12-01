import { afterEach, expect, it, vi } from 'vitest';
import {
  notifyPullRequestPublished,
  onGithubPullRequestPublished,
} from '../github-publishing-tool.js';

afterEach(() => onGithubPullRequestPublished(undefined));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

it('hands a published pull request to the PR Watch listener after the result settles', async () => {
  const listener = vi.fn(async () => ({ started: true }));
  onGithubPullRequestPublished(listener);
  notifyPullRequestPublished('chat', 'operation', {
    repository: 'owner/repo',
    pullRequestId: '12',
    pullRequestUrl: 'https://github.com/owner/repo/pull/12',
  });
  // Never synchronous: the publication result is returned first.
  expect(listener).not.toHaveBeenCalled();
  await flush();
  expect(listener).toHaveBeenCalledWith({
    conversationId: 'chat',
    repository: 'owner/repo',
    pullRequestNumber: 12,
  });
});

it('ignores results without a repository and numeric pull request', async () => {
  const listener = vi.fn(async () => undefined);
  onGithubPullRequestPublished(listener);
  for (const result of [
    null,
    'text',
    { repository: 'owner/repo' },
    { repository: 7, pullRequestId: '12' },
    { repository: 'owner/repo', pullRequestId: 'not-a-number' },
  ])
    notifyPullRequestPublished('chat', 'operation', result);
  await flush();
  expect(listener).not.toHaveBeenCalled();
});

it('contains listener failures so a publication is never affected', async () => {
  const listener = vi.fn(async () => {
    throw Error('connection_ambiguous');
  });
  onGithubPullRequestPublished(listener);
  expect(() =>
    notifyPullRequestPublished('chat', 'operation', {
      repository: 'owner/repo',
      pullRequestId: '12',
    }),
  ).not.toThrow();
  await flush();
  await flush();
  expect(listener).toHaveBeenCalledOnce();
});
