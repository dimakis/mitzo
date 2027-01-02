const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/;
export const isGitHubEtag = (value: string | undefined): value is string =>
  typeof value === 'string' && ETAG.test(value);

export type GitHubEtagEntry = { etag: string; body: string; link?: string; validatedAt: number };
export interface GitHubEtagCacheLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxBytes: number;
}

/** Bounded in-memory LRU of GitHub representations and their validators, so an
 * unchanged read is revalidated with a 304, which GitHub does not count against
 * its REST limit. Holds nothing durable and grants nothing: a stored body is
 * only ever served after GitHub confirms it for the current credential, or
 * inside its owner's own freshness window. */
export class GitHubEtagCache {
  private readonly entries = new Map<string, GitHubEtagEntry>();
  private bytes = 0;
  constructor(private readonly limits: GitHubEtagCacheLimits) {}

  get(key: string) {
    return this.entries.get(key);
  }

  /** Store a representation; without a usable validator the key is forgotten. */
  store(
    key: string,
    etag: string | undefined,
    body: string,
    link: string | undefined,
    now: number,
  ) {
    this.forget(key);
    const size = Buffer.byteLength(body);
    if (!isGitHubEtag(etag) || size > this.limits.maxEntryBytes) return;
    this.entries.set(key, { etag, body, ...(link ? { link } : {}), validatedAt: now });
    this.bytes += size;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.limits.maxEntries && this.bytes <= this.limits.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= Buffer.byteLength(entry.body);
    }
  }

  /** GitHub answered 304 for `entry`. Another read may have evicted it while this
   * one was in flight; it is re-admitted so the bounds stay exact. */
  revalidated(key: string, entry: GitHubEtagEntry, now: number) {
    if (this.entries.get(key) === entry) {
      entry.validatedAt = now;
      this.touch(key, entry);
    } else this.store(key, entry.etag, entry.body, entry.link, now);
  }

  forget(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= Buffer.byteLength(entry.body);
  }

  touch(key: string, entry: GitHubEtagEntry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }
}
