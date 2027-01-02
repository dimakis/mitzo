import { GitHubReadAdmission } from './github-read-admission.js';
import type { EventStore } from './event-store.js';
import { PrMonitorConsent } from './pr-monitor-consent.js';
import { PrMonitorObserver } from './pr-monitor-observer.js';
import { createPrMonitorGitHubReader } from './pr-monitor-github.js';
import type { PrMonitorAuthorPolicy } from './pr-monitor-author-policy.js';
import type { PrMonitorReadRequest } from './pr-monitor-observer.js';
import { GitHubEtagCache } from './github-etag-cache.js';
import type { GitHubReadResponse } from './github-read-response.js';

/** Retained GitHub representations. One watched PR needs six, about 210 KB
 * measured on dimakis/mitzo, so this covers the 100-Watch operator cap. Evicted
 * entries only cost a charged read. */
const PR_WATCH_CACHE = { maxEntries: 1024, maxEntryBytes: 1048576, maxBytes: 32 * 1048576 };

/** Explicit controller composition. The existing prompt scheduler owns tick and
 * drain; the connection owner must supply an attested authenticated transport.
 * This factory performs no live read, activation, model or timer admission. */
export function createPrMonitorObservationRuntime(options: {
  eventStore: EventStore;
  consent: Omit<ConstructorParameters<typeof PrMonitorConsent>[0], 'store'>;
  /** `etag` validates a retained representation: answer 304 when unchanged. */
  transport(
    endpoint: string,
    signal: AbortSignal,
    assertCurrent: () => void,
    request: PrMonitorReadRequest,
    etag?: string,
  ): Promise<GitHubReadResponse>;
  eligibleAuthors: PrMonitorAuthorPolicy;
  /** Dedicated Centaur status App login (see createPrMonitorGitHubReader). */
  centaurStatusLogin?: Parameters<typeof createPrMonitorGitHubReader>[0]['centaurStatusLogin'];
  published?: ConstructorParameters<typeof PrMonitorObserver>[0]['published'];
  liveOwners?: ConstructorParameters<typeof PrMonitorObserver>[0]['liveOwners'];
}) {
  const consent = new PrMonitorConsent({ ...options.consent, store: options.eventStore.prMonitor });
  const admission = new GitHubReadAdmission(options.eventStore.githubReadQuota);
  const cache = new GitHubEtagCache(PR_WATCH_CACHE);
  /** Every read is conditional on what this process last saw of the same
   * endpoint, through the same account and connection revision. GitHub answers
   * an unchanged one with 304, which costs nothing: re-reading a quiet PR, or
   * resuming a collection the quota interrupted, spends only what changed. */
  const conditional: Parameters<typeof createPrMonitorGitHubReader>[0]['transport'] = async (
    endpoint,
    signal,
    current,
    request,
  ) => {
    const { connectionId, identityRevision } = request.subscription.github;
    const key = JSON.stringify([request.principalId, connectionId, identityRevision, endpoint]);
    const prior = cache.get(key);
    const response = await admission.read(
      endpoint,
      {
        signal,
        assertCurrent: current,
        principalId: request.principalId,
        connectionId,
        // A wake held back by delayed evidence is not paced with the routine
        // refreshes. The minute window and GitHub's 20% reserve still apply.
        background: !request.wakeWaiting,
        scheduled: true,
      },
      () => options.transport(endpoint, signal, current, request, prior?.etag),
    );
    if (response.status === 304 && prior) {
      cache.revalidated(key, prior, Date.now());
      return { ...response, status: 200, data: JSON.parse(prior.body) as unknown };
    }
    if (response.status === 200)
      cache.store(key, response.headers.etag, JSON.stringify(response.data), undefined, Date.now());
    else cache.forget(key);
    return response;
  };
  const read = createPrMonitorGitHubReader({
    transport: conditional,
    eligibleAuthors: options.eligibleAuthors,
    centaurStatusLogin: options.centaurStatusLogin,
    assertConnection: (request) => {
      const current = options.consent.connection(request.subscription);
      if (
        current.githubPrincipalId !== request.principalId ||
        current.connectionId !== request.subscription.github.connectionId ||
        current.connectionRevision !== request.subscription.github.identityRevision
      )
        throw Error('connection_unavailable');
    },
    observeQuota: () => undefined, // The shared transport owner observes before delivery fences.
  });
  const observer = new PrMonitorObserver({
    store: options.eventStore.prMonitor,
    capture: (conversationId, id) => consent.capture(conversationId, id),
    read,
    eligibleAuthors: options.eligibleAuthors,
    // Each read is charged by the shared quota owner; the observer still caps a
    // refresh at PR_MONITOR_MAX_REQUESTS calls within its 20-second deadline.
    reserve: () => undefined,
    published: options.published,
    liveOwners: options.liveOwners,
  });
  return {
    consent,
    observer,
    reconcileDue: () => observer.reconcileDue(),
    close: () => observer.close(),
    stopConversation: (id: string, reason: 'deleted' | 'stopped') => {
      options.eventStore.prMonitor.stopConversation(id, reason);
      observer.cancelConversation(id);
    },
  };
}
