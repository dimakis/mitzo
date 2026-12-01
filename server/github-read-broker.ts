import type { EventStore } from './event-store.js';
import type { GitHubReadAdmission } from './github-read-admission.js';
import type { GitHubReadResponse } from './github-read-response.js';

/** One raw authenticated REST response from the fixed trusted reader. `etag`
 * asks for a conditional read; GitHub does not count a 304 against its limit. */
export type GitHubConditionalTransport = (
  endpoint: string,
  etag: string | undefined,
  signal: AbortSignal,
  assertCurrent?: () => void,
) => Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
  retryAfterMs?: number;
}>;

export type GitHubReadSource = 'cache' | 'coalesced' | 'revalidated' | 'network';
export interface GitHubBrokerResult {
  status: number;
  body: string;
  link?: string;
  source: GitHubReadSource;
}
export interface GitHubQuotaWaitNotice {
  retryAt: number;
  reason: string;
}

/** A named, bounded quota wait the caller can report instead of an opaque 403. */
export class GitHubQuotaWaitError extends Error {
  readonly code = 'github_quota_wait';
  constructor(
    readonly retryAt: number | undefined,
    readonly reason: string,
    readonly boundMs: number,
    options?: { cause?: unknown },
  ) {
    super(
      `GitHub REST quota wait: ${reason}; ` +
        (retryAt === undefined
          ? 'no admissible time is known yet'
          : `next admission at ${new Date(retryAt).toISOString()}`) +
        ` (beyond the ${Math.round(boundMs / 1000)}s wait bound, not retried)`,
      options,
    );
  }
}

const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/;
export const isGitHubEtag = (value: string | undefined): value is string =>
  typeof value === 'string' && ETAG.test(value);

type Entry = { etag: string; body: string; link?: string; validatedAt: number };
type Identity = { etag: string; body: string; principalId: string };
type Pending = {
  promise: Promise<Omit<GitHubBrokerResult, 'source'> & { source: 'revalidated' | 'network' }>;
  listeners: Set<(notice: GitHubQuotaWaitNotice) => void>;
};

export interface GitHubReadBrokerOptions {
  /** Identical reads inside this window are served from memory without I/O. */
  freshMs?: number;
  /** Longest admission wait a read sits through before a named refusal. */
  waitBoundMs?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxBytes?: number;
  now?: () => number;
}

const abortableSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

const raceSignal = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });

/** Agents' authenticated GitHub REST reads, through the existing EventStore
 * quota owner and trusted credential reader. It adds what many concurrent chats
 * polling the same PRs need: a short shared cache, coalescing of identical
 * in-flight reads, conditional revalidation (304 is uncharged by GitHub and
 * settled uncharged locally) and a bounded, named quota wait. It owns no
 * credential, database or timer beyond a caller's own bounded wait. */
export class GitHubReadBroker {
  readonly stats = {
    requests: 0,
    cacheHits: 0,
    coalesced: 0,
    revalidated: 0,
    network: 0,
    identityRevalidated: 0,
    waits: 0,
    refusals: 0,
  };
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private readonly pending = new Map<string, Pending>();
  private identity?: Identity;
  private readonly freshMs: number;
  private readonly waitBoundMs: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(
    private readonly admission: GitHubReadAdmission,
    private readonly quota: Pick<EventStore['githubReadQuota'], 'inspect'>,
    private readonly transport: GitHubConditionalTransport,
    private readonly connectionId: string,
    options: GitHubReadBrokerOptions = {},
  ) {
    this.freshMs = options.freshMs ?? 10_000;
    this.waitBoundMs = options.waitBoundMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 256;
    this.maxEntryBytes = options.maxEntryBytes ?? 1024 * 1024;
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
    this.now = options.now ?? Date.now;
  }

  /** Trusted `/user` attestation, admitted once (no broker wait; the quota
   * owner's own errors propagate unchanged). With a cached identity it is a
   * conditional read: a 304 proves the same representation, so the same
   * numeric account, for this credential without spending REST quota. */
  async attest(
    signal: AbortSignal,
    assertCurrent: () => void = () => undefined,
    connectionId = this.connectionId,
  ): Promise<{ principalId: string; body: string }> {
    const cached = this.identity;
    try {
      return await this.identityRead(cached, signal, assertCurrent, connectionId);
    } catch (error) {
      // A different account behind the credential, or an unusable cache, fails
      // the conditional check. Retry once without the stale validator.
      if (!cached || !(error instanceof Error) || error.message !== 'connection_unavailable')
        throw error;
      this.identity = undefined;
      return this.identityRead(undefined, signal, assertCurrent, connectionId);
    }
  }

  private async identityRead(
    cached: Identity | undefined,
    signal: AbortSignal,
    assertCurrent: () => void,
    connectionId: string,
  ) {
    let body = '';
    const response = await this.admission.read(
      '/user',
      {
        connectionId,
        background: false,
        signal,
        assertCurrent,
        ...(cached ? { principalId: cached.principalId } : {}),
      },
      async (): Promise<GitHubReadResponse> => {
        const raw = await this.transport('/user', cached?.etag, signal, assertCurrent);
        body = raw.status === 304 && cached ? cached.body : raw.body;
        let data: unknown = null;
        if (raw.status === 200 || (raw.status === 304 && cached)) {
          try {
            data = JSON.parse(body);
          } catch (cause) {
            throw Error('github_response_invalid', { cause });
          }
        }
        return { status: raw.status, headers: raw.headers, retryAfterMs: raw.retryAfterMs, data };
      },
    );
    this.rateLimited(response.status, response.headers);
    if (response.status === 304 && cached) {
      this.stats.identityRevalidated++;
      return { principalId: cached.principalId, body: cached.body };
    }
    const id = (response.data as { id?: unknown } | null)?.id;
    if (response.status !== 200 || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
      throw Error('connection_unavailable');
    const principalId = `github:${id}`;
    const etag = response.headers.etag;
    this.identity = isGitHubEtag(etag) ? { etag, body, principalId } : undefined;
    return { principalId, body };
  }

  /** Read one trusted REST endpoint (the caller validates its shape). */
  async read(
    endpoint: string,
    options: { signal: AbortSignal; onWait?: (notice: GitHubQuotaWaitNotice) => void },
  ): Promise<GitHubBrokerResult> {
    this.stats.requests++;
    const cached = this.entries.get(endpoint);
    if (cached && this.now() - cached.validatedAt < this.freshMs) {
      this.stats.cacheHits++;
      this.touch(endpoint, cached);
      return { status: 200, body: cached.body, link: cached.link, source: 'cache' };
    }
    let pending = this.pending.get(endpoint);
    const joined = pending !== undefined;
    if (!pending) {
      const listeners = new Set<(notice: GitHubQuotaWaitNotice) => void>();
      // The shared dispatch is bounded by the transport timeout and the wait
      // bound; one caller leaving does not cancel it for the others.
      const promise = this.bounded(
        new AbortController().signal,
        (notice) => listeners.forEach((listener) => listener(notice)),
        () => this.upstream(endpoint),
      ).finally(() => this.pending.delete(endpoint));
      pending = { promise, listeners };
      this.pending.set(endpoint, pending);
    }
    if (joined) this.stats.coalesced++;
    const listener = options.onWait;
    if (listener) pending.listeners.add(listener);
    try {
      const result = await raceSignal(pending.promise, options.signal);
      return joined ? { ...result, source: 'coalesced' } : result;
    } finally {
      if (listener) pending.listeners.delete(listener);
    }
  }

  private async upstream(endpoint: string) {
    const signal = AbortSignal.timeout(45_000);
    // Inside the caller's single bounded loop: one wait bound per read.
    const identity = await this.attest(signal, assertCurrent, this.connectionId);
    const { principalId } = identity;
    // `/user` is the attestation itself (conditional, so normally an uncharged
    // 304). The admission owner treats a `/user` read as identity discovery,
    // so it is never dispatched a second time as an ordinary endpoint.
    if (endpoint === '/user') {
      this.stats.network++;
      return { status: 200, body: identity.body, source: 'network' as const };
    }
    const prior = this.entries.get(endpoint);
    const response = await this.admission.read(
      endpoint,
      { connectionId: this.connectionId, background: false, signal, principalId, assertCurrent },
      async (): Promise<GitHubReadResponse & { body: string }> => {
        const raw = await this.transport(endpoint, prior?.etag, signal);
        return { ...raw, data: null };
      },
    );
    this.rateLimited(response.status, response.headers);
    const now = this.now();
    if (response.status === 304 && prior) {
      this.stats.revalidated++;
      // Another read may have evicted the entry while this one was in flight;
      // re-admit it through store() so the byte and entry bounds stay exact.
      if (this.entries.get(endpoint) === prior) {
        prior.validatedAt = now;
        this.touch(endpoint, prior);
      } else this.store(endpoint, prior.etag, prior.body, prior.link, now);
      return { status: 200, body: prior.body, link: prior.link, source: 'revalidated' as const };
    }
    this.stats.network++;
    const link = response.headers.link;
    if (response.status === 200)
      this.store(endpoint, response.headers.etag, response.body, link, now);
    else this.forget(endpoint);
    return {
      status: response.status,
      body: response.body,
      ...(link ? { link } : {}),
      source: 'network' as const,
    };
  }

  /** GitHub's own exhausted-limit answer becomes the same named wait. */
  private rateLimited(status: number, headers: Record<string, string>) {
    if ((status !== 403 && status !== 429) || headers['x-ratelimit-remaining'] !== '0') return;
    const reset = Number(headers['x-ratelimit-reset']);
    const retryAt = Number.isSafeInteger(reset) && reset > 0 ? reset * 1000 : undefined;
    throw new GitHubQuotaWaitError(
      retryAt,
      'GitHub reports the account REST limit is exhausted',
      this.waitBoundMs,
    );
  }

  /** Wait, abortably and up to the bound, while the shared quota owner reports
   * a known admissible time. Longer or unknown delays become a named refusal. */
  private async bounded<T>(
    signal: AbortSignal,
    onWait: ((notice: GitHubQuotaWaitNotice) => void) | undefined,
    attempt: () => Promise<T>,
  ): Promise<T> {
    const deadline = this.now() + this.waitBoundMs;
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (error instanceof GitHubQuotaWaitError) {
          this.stats.refusals++;
          throw error;
        }
        if (!(error instanceof Error) || error.message !== 'quota_delayed') throw error;
        const { retryAt } = error as Error & { retryAt?: unknown };
        const at = typeof retryAt === 'number' ? retryAt : undefined;
        const reason = this.describe(at);
        if (at === undefined || at > deadline) {
          this.stats.refusals++;
          throw new GitHubQuotaWaitError(at, reason, this.waitBoundMs, { cause: error });
        }
        this.stats.waits++;
        onWait?.({ retryAt: at, reason });
        await abortableSleep(Math.max(250, at - this.now()), signal);
      }
    }
  }

  private describe(retryAt: number | undefined) {
    const principal = this.identity?.principalId;
    const now = this.now();
    if (!principal) return 'the shared account identity probe is paced to one per minute';
    const s = this.quota.inspect(principal);
    if (retryAt === undefined)
      return 'the shared budget has no fresh GitHub rate-limit observation yet';
    if (s.retryAt > now && retryAt <= s.retryAt + 1000)
      return 'GitHub asked clients to back off (Retry-After)';
    if (s.resetAt > now && retryAt >= s.resetAt - 1000)
      return `the shared REST budget reached its 20% reserve (${s.remaining}/${s.limit} left) until the hourly reset`;
    if (retryAt - now <= 1000) return 'all shared GitHub read slots are in flight';
    return 'the shared per-minute GitHub read window (60 reads/minute) is full';
  }

  private store(
    endpoint: string,
    etag: string | undefined,
    body: string,
    link: string | undefined,
    now: number,
  ) {
    this.forget(endpoint);
    const size = Buffer.byteLength(body);
    if (!isGitHubEtag(etag) || size > this.maxEntryBytes) return;
    this.entries.set(endpoint, { etag, body, ...(link ? { link } : {}), validatedAt: now });
    this.bytes += size;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.entries.delete(key);
      this.bytes -= Buffer.byteLength(entry.body);
    }
  }

  private forget(endpoint: string) {
    const entry = this.entries.get(endpoint);
    if (!entry) return;
    this.entries.delete(endpoint);
    this.bytes -= Buffer.byteLength(entry.body);
  }

  private touch(endpoint: string, entry: Entry) {
    this.entries.delete(endpoint);
    this.entries.set(endpoint, entry);
  }
}

const assertCurrent = () => undefined;
