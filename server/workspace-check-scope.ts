import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { onPermissionWaitSettled } from '@mitzo/harness';
import {
  tallyCredentialCheck,
  tallyCredentialCheckReused,
  tallyWorkspaceCheckOutcome,
} from './workspace-check-tally.js';

/**
 * Request-scoped reuse of one owner's workspace check (approved by the
 * operator, 7 Dec 2026). A single host tool request or ordinary command
 * request repeats the same physical workspace validation many times (about 52
 * inside one PrepareLocalRepository call, 9 within one command's bootstrap),
 * and each costs seconds. Within ONE request, a successful check for the same
 * owner, working directory and workspace record is reused; nothing is ever
 * reused across requests, and authorization, credential and synchronous
 * fences are still checked on every call by the caller.
 *
 * What voids reuse:
 * - The request settling: a scope exists only inside `withWorkspaceCheckScope`
 *   and is closed afterwards, so callbacks registered during the request that
 *   run later check afresh.
 * - Any row written by a registered workspace store (`RepositoryWorkspaces`
 *   registers its SQLite `total_changes()`), and any store registering or
 *   unregistering.
 * - Any human permission wait settling (approval, denial, expiry,
 *   cancellation), through the harness `onPermissionWaitSettled` hook.
 * - An explicit `invalidateWorkspaceChecks()`.
 *
 * NOT covered: filesystem or git changes to the checkout that write no
 * workspace store row, made by this process or another (for example the
 * model's own shell). Such a change is detected at the next request.
 *
 * Only successes are reused, and only if nothing above happened while the
 * check ran. Failures are never retained. Concurrent callers share one
 * in-flight check; a caller whose own signal aborts stops waiting without
 * cancelling the others, and a waiter whose shared check another caller
 * cancelled checks again itself.
 */
class WorkspaceCheckScope {
  closed = false;
  readonly owners = new WeakMap<object, Map<string, WorkspaceCheckEntry>>();
  /** Native sign-in verifications by credential identity (see reuseCredentialCheck). */
  readonly credentials = new Map<string, WorkspaceCheckEntry & { readonly at: number }>();
  /** Diagnosis only: target (cwd + record) of each success, so a repeat whose
   * reuse a mutation voided can be counted. Never consulted for reuse. */
  readonly succeeded = new WeakMap<object, Set<string>>();
}
interface WorkspaceCheckEntry {
  readonly promise: Promise<void>;
  readonly signal: AbortSignal;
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

/** Void every reusable check, in every open scope. */
export function invalidateWorkspaceChecks(): void {
  generation++;
}

// A human wait can last minutes: nothing checked before it is reused after it.
onPermissionWaitSettled(invalidateWorkspaceChecks);

/** Durable workspace stores register a monotonic write counter (SQLite
 * `total_changes()`), so any row they write voids reuse without each write
 * site having to remember. Registering and unregistering also void reuse, so
 * the summed stamp can never return to an earlier value. Returns the
 * unregister function for `close()`. */
const mutationSources = new Set<() => number>();
export function registerWorkspaceMutationSource(read: () => number): () => void {
  mutationSources.add(read);
  generation++;
  return () => {
    if (mutationSources.delete(read)) generation++;
  };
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
  if (!scope || scope.closed) {
    tallyWorkspaceCheckOutcome('unscoped');
    return check();
  }
  const started = mutationStamp();
  const target = `${cwd}\u0000${recordDigest(record)}`;
  const key = `${started}\u0000${target}`;
  let entries = scope.owners.get(owner);
  if (!entries) scope.owners.set(owner, (entries = new Map()));
  let succeeded = scope.succeeded.get(owner);
  if (!succeeded) scope.succeeded.set(owner, (succeeded = new Set()));
  const existing = entries.get(key);
  if (!existing && succeeded.has(target)) tallyWorkspaceCheckOutcome('voided');
  if (existing) {
    try {
      await abandonOnAbort(existing.promise, signal);
      // Counted only once satisfied: a fallback below is a physical check.
      tallyWorkspaceCheckOutcome('reused');
      return;
    } catch (error) {
      // Another caller's cancellation is not this caller's result.
      if (signal.aborted || !existing.signal.aborted) throw error;
      return check();
    }
  }
  const promise = check();
  const owned = entries;
  owned.set(key, { promise, signal });
  try {
    await promise;
    succeeded.add(target);
    // A mutation while the check ran, or a closed scope, voids reuse.
    if (mutationStamp() !== started || scope.closed) owned.delete(key);
  } catch (error) {
    owned.delete(key);
    throw error;
  }
}

/**
 * Run a native sign-in verification, or reuse a successful one for the same
 * credential identity from earlier in the current request.
 *
 * Measured on deploy-12 (17 Dec 2026): one send ran 14 workspace revalidations
 * and one session-launch approval about 25, each spawning the account's CLI
 * status check (`claude auth status`, 130-400 ms), about 2-5 s per request.
 * The native check is the only one that sees the signed-in account, so
 * reuse is bounded on three sides:
 * - `identity`, recomputed by the caller on every call, must change whenever
 *   the sign-in may have changed. For Claude it includes the signed-in account
 *   recorded in the config directory and the stat of its token file
 *   (ClaudeSubscriptionCustody signInStamp), so a login, logout or account
 *   switch that records them is verified natively at the next call.
 * - A result is reused for at most `maxAgeMs`, even within one request (a
 *   session-launch scope can last up to the 120 s startup deadline). A change
 *   that writes no file the stamp covers (a Keychain-only change on macOS) is
 *   therefore seen by the native check at most `maxAgeMs` later. The SDK
 *   itself also refuses to run without a valid sign-in.
 * - Everything that voids workspace-check reuse except workspace store writes:
 *   a human permission wait settling, an explicit `invalidateWorkspaceChecks()`
 *   and the request settling.
 * The caller's synchronous custody fence still runs on every call. Failures
 * are never retained; a caller whose own signal aborts stops waiting without
 * cancelling the shared verification.
 */
export const CREDENTIAL_CHECK_MAX_AGE_MS = 5_000;
/** How a credential check was satisfied. A reused result is only as good as
 * `stillValid()` (age bound, invalidation and request scope): a caller that
 * awaits anything after reuse must re-check it immediately before relying on
 * the result. `accept()` does that check and, for a reused result, counts the
 * reuse (credentialChecksReused counts only reuses a caller relied on). A
 * result verified by this caller itself is always valid. */
export interface CredentialCheckReceipt {
  reused: boolean;
  stillValid(): boolean;
  accept(): boolean;
}
const verified: CredentialCheckReceipt = {
  reused: false,
  stillValid: () => true,
  accept: () => true,
};
export async function reuseCredentialCheck(
  identity: unknown,
  signal: AbortSignal,
  check: () => Promise<void>,
  maxAgeMs = CREDENTIAL_CHECK_MAX_AGE_MS,
): Promise<CredentialCheckReceipt> {
  const scope = storage.getStore();
  const physical = async (): Promise<CredentialCheckReceipt> => {
    await tallyCredentialCheck(check);
    return verified;
  };
  if (!scope || scope.closed) return physical();
  const started = generation;
  const key = `${started}\u0000${recordDigest(identity)}`;
  const existing = scope.credentials.get(key);
  if (existing && performance.now() - existing.at > maxAgeMs) {
    scope.credentials.delete(key);
  } else if (existing) {
    try {
      await abandonOnAbort(existing.promise, signal);
    } catch (error) {
      if (signal.aborted || !existing.signal.aborted) throw error;
      return physical();
    }
    // The shared check may have run past the age bound, or been voided, while
    // this caller waited for it: such a result is not reused.
    const stillValid = () =>
      performance.now() - existing.at <= maxAgeMs && generation === started && !scope.closed;
    if (stillValid()) {
      let accepted = false;
      return {
        reused: true,
        stillValid,
        accept: () => {
          if (!stillValid()) return false;
          if (!accepted) tallyCredentialCheckReused();
          accepted = true;
          return true;
        },
      };
    }
    signal.throwIfAborted();
    return physical();
  }
  const promise = tallyCredentialCheck(check);
  scope.credentials.set(key, { promise, signal, at: performance.now() });
  try {
    await promise;
    if (generation !== started || scope.closed) scope.credentials.delete(key);
  } catch (error) {
    scope.credentials.delete(key);
    throw error;
  }
  return verified;
}
