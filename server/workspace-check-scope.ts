import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

/**
 * Request-scoped reuse of one owner's workspace check (approved by the
 * operator, 7 Dec 2026). A single host tool request or ordinary command
 * request repeats the same physical workspace validation many times (about 52
 * inside one PrepareLocalRepository call, 10–14 per command), and each costs
 * seconds. Within ONE request, a successful check for the same owner, working
 * directory and workspace record is reused; nothing is ever reused across
 * requests, and authorization, credential and synchronous fences are still
 * checked on every call by the caller.
 *
 * Safety rules:
 * - A scope exists only inside `withWorkspaceCheckScope`; once that request
 *   settles the scope is closed and every later lookup (including callbacks
 *   registered during the request that run afterwards) checks afresh.
 * - Only successes are reused, and only if no workspace mutation happened
 *   while the check ran. Failures are never retained.
 * - Any in-process workspace mutation calls `invalidateWorkspaceChecks()`,
 *   which bumps a generation that is part of every key.
 * - Concurrent callers share one in-flight check; a caller whose own signal
 *   aborts stops waiting without cancelling the others, and a waiter whose
 *   shared check was cancelled by another caller checks again itself.
 */
class WorkspaceCheckScope {
  closed = false;
  readonly owners = new WeakMap<object, Map<string, WorkspaceCheckEntry>>();
}
interface WorkspaceCheckEntry {
  readonly promise: Promise<void>;
  readonly signal: AbortSignal;
  settled: boolean;
}

const storage = new AsyncLocalStorage<WorkspaceCheckScope>();
let generation = 0;

/** Run one request with its own workspace-check scope; it closes on settle. */
export async function withWorkspaceCheckScope<T>(work: () => Promise<T>): Promise<T> {
  const scope = new WorkspaceCheckScope();
  try {
    return await storage.run(scope, work);
  } finally {
    scope.closed = true;
  }
}

/** Every in-process workspace mutation invalidates all reusable checks. */
export function invalidateWorkspaceChecks(): void {
  generation++;
}

/** Durable workspace stores register a monotonic write counter (SQLite
 * `total_changes()`), so any row they write voids reuse without each write
 * site having to remember. Returns the unregister function for `close()`. */
const mutationSources = new Set<() => number>();
export function registerWorkspaceMutationSource(read: () => number): () => void {
  mutationSources.add(read);
  return () => mutationSources.delete(read);
}
function mutationStamp(): string {
  let writes = 0;
  for (const read of mutationSources) writes += read();
  return `${generation}:${writes}`;
}

function recordDigest(record: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(record) ?? 'undefined')
    .digest('hex');
}

function abandonOnAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort: () => void = () => {};
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Run `check`, or reuse a successful check of the same owner, directory and
 * record from earlier in the current request.
 */
export async function reuseWorkspaceCheck(
  owner: object,
  cwd: string,
  record: unknown,
  signal: AbortSignal,
  check: () => Promise<void>,
): Promise<void> {
  const scope = storage.getStore();
  if (!scope || scope.closed) return check();
  const started = mutationStamp();
  const key = `${started}\u0000${cwd}\u0000${recordDigest(record)}`;
  let entries = scope.owners.get(owner);
  if (!entries) scope.owners.set(owner, (entries = new Map()));
  const existing = entries.get(key);
  if (existing) {
    try {
      return await abandonOnAbort(existing.promise, signal);
    } catch (error) {
      // Another caller's cancellation is not this caller's result.
      if (signal.aborted || !existing.signal.aborted) throw error;
      return check();
    }
  }
  const promise = check();
  const entry: WorkspaceCheckEntry = { promise, signal, settled: false };
  const owned = entries;
  owned.set(key, entry);
  try {
    await promise;
    entry.settled = true;
    // A mutation while the check ran, or a closed scope, voids reuse.
    if (mutationStamp() !== started || scope.closed) owned.delete(key);
  } catch (error) {
    owned.delete(key);
    throw error;
  }
}
