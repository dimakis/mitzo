/** Availability policy for published knowledge (option C, approved 28 Nov 2026):
 * serve the newest verified bundle; when fresh publication fails, keep serving the
 * last verified bundle with a visible staleness notice; refuse only when no bundle
 * was ever verified. A retained bundle is completely re-verified before each use.
 *
 * Bounded freshness (6 Dec 2026): one shared fresh refresh runs detached from the
 * commands waiting for it. A command with a budget waits at most that long, then
 * keeps the last verified bundle (stale, `refresh_in_progress`) for its whole turn
 * while the refresh completes for later commands. */
import { chmodSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { reverifiedKnowledgeBundle } from './knowledge-adapter-cache.js';
import type { KnowledgeBundleSelection } from './knowledge-publication-bridge.js';
import type { KnowledgeStore } from './knowledge-store-config.js';

export type KnowledgeFreshness =
  | { status: 'current'; sourceCommit: string; verifiedAt: number }
  | {
      status: 'stale';
      sourceCommit: string;
      verifiedAt: number;
      failingSince: number;
      reason: string;
    };

const VerifiedRecordSchema = z
  .object({
    schema: z.literal(1),
    storeId: z.string(),
    enrollment: z
      .object({
        builderCommit: z.string().regex(/^[a-f0-9]{40}$/),
        sourceUrl: z.string().min(1),
        portablePolicy: z.boolean(),
      })
      .strict(),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
    seed: z.string().refine(isAbsolute),
    baselineSha256: z.string().regex(/^[a-f0-9]{64}$/),
    verifiedAt: z.number().int().nonnegative(),
  })
  .strict();
type VerifiedRecord = z.infer<typeof VerifiedRecordSchema>;

const reasonPattern = /^[a-z][a-z_]{0,47}$/;

function age(milliseconds: number): string {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

/** Agent- and operator-visible notice; empty when the selection is current. */
export function knowledgeFreshnessNotice(
  freshness: KnowledgeFreshness | undefined,
  now = Date.now(),
): string {
  if (freshness?.status !== 'stale') return '';
  const served =
    `Knowledge freshness: STALE. This is the last verified publication ` +
    `(${freshness.sourceCommit}, verified ${age(now - freshness.verifiedAt)} ago). `;
  if (freshness.reason === REFRESH_IN_PROGRESS)
    return (
      served +
      `A fresh publication has been in preparation for ${age(now - freshness.failingSince)} ` +
      `(reason: ${REFRESH_IN_PROGRESS}); this turn keeps this revision and a later turn ` +
      `selects the newer one once it is verified.\n`
    );
  return (
    served +
    `Fresh publication has failed for ${age(now - freshness.failingSince)} ` +
    `(reason: ${freshness.reason}); newer accepted knowledge may exist.\n`
  );
}

/** Stale reason when the bounded wait elapsed while the shared refresh continues. */
export const REFRESH_IN_PROGRESS = 'refresh_in_progress';

/** The caller's freshness budget elapsed, the refresh is still running and no
 * verified bundle can be served meanwhile. Callers that must not fail a user's
 * message start without published knowledge and say so. */
export class KnowledgeRefreshPendingError extends Error {
  constructor(
    readonly budgetMs: number,
    /** `refresh_in_progress`, or the recorded failure category while refreshes fail. */
    readonly reason: string = REFRESH_IN_PROGRESS,
    options?: { cause?: unknown },
  ) {
    super('Fresh knowledge publication is still being prepared', options);
    this.name = 'KnowledgeRefreshPendingError';
  }
}

/** Freshness belongs to this turn's publication, never to a cached view: a
 * cached selection reused after recovery must not keep an earlier STALE marker. */
export function withPublicationFreshness<T extends { freshness?: KnowledgeFreshness }>(
  selection: T,
  publication: { freshness?: KnowledgeFreshness } | undefined,
): T {
  const rest = { ...selection };
  delete rest.freshness;
  return (
    publication?.freshness?.status === 'stale'
      ? { ...rest, freshness: publication.freshness }
      : rest
  ) as T;
}

export interface LastKnownGoodOptions {
  /** Private Mitzo state; never inside a workspace. */
  recordPath: string;
  /** Retained bundles must stay inside the adapter's private publications. */
  bundleRoot: string;
  /** Adapter enrollment the bundle must have been built under to be reused. */
  enrollment: { builderCommit: string; sourceUrl: string; portablePolicy: boolean };
  /** Bounded failure category; never messages, paths or credentials. */
  classify(error: unknown): string;
  now?: () => number;
  /** Upper bound for one shared fresh refresh, independent of any caller. */
  refreshTimeoutMs?: number;
  log?: {
    warn(message: string, fields: Record<string, unknown>): void;
    info?(message: string, fields: Record<string, unknown>): void;
  };
}

type FlightOutcome =
  | { ok: true; selection: KnowledgeBundleSelection }
  | { ok: false; error: unknown; failure: { since: number; reason: string; applied: boolean } };
/** `startedAt` is unset while a follow-up refresh waits for the one ahead of it. */
type Flight = { startedAt?: number; outcome: Promise<FlightOutcome> };

/** The flight's outcome, or `undefined` once `budgetMs` elapses. Rejects with the
 * caller's abort reason; the shared flight itself is never cancelled by a caller. */
function within(
  flight: Flight,
  signal: AbortSignal,
  budgetMs: number | undefined,
): Promise<FlightOutcome | undefined> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const aborted = () => {
      settle();
      reject(signal.reason);
    };
    const settle = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
    };
    signal.addEventListener('abort', aborted, { once: true });
    if (budgetMs !== undefined)
      timer = setTimeout(
        () => {
          settle();
          resolve(undefined);
        },
        Math.max(0, budgetMs),
      );
    void flight.outcome.then((outcome) => {
      settle();
      resolve(outcome);
    });
  });
}

export type FreshKnowledgeStore = KnowledgeStore & { freshness(): KnowledgeFreshness | undefined };

export function lastKnownGoodKnowledgeStore(
  store: KnowledgeStore,
  options: LastKnownGoodOptions,
): FreshKnowledgeStore {
  const now = options.now ?? Date.now;
  let failure: { since: number; reason: string } | undefined;
  let latest: KnowledgeFreshness | undefined;
  // Convergence under rapid change. Fresh reconciliations run one at a time (see
  // `run`), so each completes in start order and decides host state (freshness,
  // failure age and the retained record). Prewarm runs beside them and observes
  // a snapshot without the freshness barrier: its failure marks host state stale
  // only if no reconciliation that started after it has already applied, and it
  // never outranks a reconciliation's success, even one that started earlier.
  let started = 0;
  /** Start order of the last reconciliation that applied its outcome. */
  let appliedReconcile = 0;

  const contained = (seed: string) => {
    const root = realpathSync(options.bundleRoot);
    return seed.startsWith(root + sep);
  };
  // Only a fresh reconciliation passes the publisher's freshness barrier, so only
  // it clears a failure or advances verifiedAt. Prewarm observes an existing
  // snapshot and must not make a failing publication look current.
  const remember = (selection: KnowledgeBundleSelection) => {
    const record: VerifiedRecord = {
      schema: 1,
      storeId: store.id,
      enrollment: { ...options.enrollment },
      sourceCommit: selection.sourceCommit,
      seed: selection.seed,
      baselineSha256: selection.baselineSha256,
      verifiedAt: now(),
    };
    failure = undefined;
    latest = {
      status: 'current',
      sourceCommit: record.sourceCommit,
      verifiedAt: record.verifiedAt,
    };
    if (!contained(selection.seed)) return { ...selection, freshness: latest };
    try {
      mkdirSync(dirname(options.recordPath), { recursive: true, mode: 0o700 });
      const temporary = `${options.recordPath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, options.recordPath);
    } catch (error) {
      // The fresh selection is still served; only the fallback is not extended.
      options.log?.warn('Knowledge last-verified record could not be saved', {
        stage: 'knowledge_last_known_good',
        code: 'knowledge_record_write_failed',
        errorCode: (error as { code?: unknown }).code,
      });
    }
    return { ...selection, freshness: latest };
  };
  const failed = (error: unknown, applies: boolean) => {
    const classified = options.classify(error);
    const reason = reasonPattern.test(classified) ? classified : 'unexpected_failure';
    // A newer reconciliation already decided host state; this attempt reports its own cause.
    if (!applies) return { since: failure?.since ?? now(), reason, applied: false };
    failure = { since: failure?.since ?? now(), reason };
    if (latest)
      latest = {
        status: 'stale',
        sourceCommit: latest.sourceCommit,
        verifiedAt: latest.verifiedAt,
        failingSince: failure.since,
        reason,
      };
    return { ...failure, applied: true };
  };
  const retained = async (signal: AbortSignal): Promise<VerifiedRecord | undefined> => {
    let raw: string;
    try {
      raw = await readFile(options.recordPath, 'utf8');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
      throw error;
    }
    const record = VerifiedRecordSchema.parse(JSON.parse(raw));
    if (
      record.storeId !== store.id ||
      !isDeepStrictEqual(record.enrollment, options.enrollment) ||
      !contained(record.seed)
    )
      return undefined;
    await reverifiedKnowledgeBundle(record, options.enrollment, signal);
    return record;
  };
  /** The retained bundle re-verified for this caller; undefined when absent or rejected. */
  const fallback = async (signal: AbortSignal, reason: string) => {
    try {
      return await retained(signal);
    } catch (retainedError) {
      signal.throwIfAborted();
      // A damaged or tampered bundle is never served.
      options.log?.warn('Retained knowledge bundle failed re-verification', {
        stage: 'knowledge_last_known_good',
        code: 'knowledge_retained_bundle_rejected',
        reason,
        errorName: retainedError instanceof Error ? retainedError.name : 'unknown',
      });
      return undefined;
    }
  };
  const served = (record: VerifiedRecord, freshness: KnowledgeFreshness) => ({
    seed: record.seed,
    sourceCommit: record.sourceCommit,
    baselineSha256: record.baselineSha256,
    freshness,
  });

  // Every command's selection passes a publisher reconciliation that started at
  // or after its admission (the per-command freshness barrier). A command never
  // joins a refresh that was already running when it arrived: it joins the one
  // follow-up refresh queued behind it, shared by everything arriving
  // meanwhile, so a burst costs at most two publisher passes. Refreshes are
  // detached from callers: a command that stops waiting (budget or Stop) leaves
  // them running, so a later command finds the result ready.
  let flight: Flight | undefined;
  let queued: Flight | undefined;
  const refreshTimeoutMs = options.refreshTimeoutMs ?? 20 * 60_000;
  const run = (entry: Flight): Promise<FlightOutcome> => {
    const attempt = ++started;
    entry.startedAt = now();
    // Owned before the work starts, so even a synchronous throw clears it.
    flight = entry;
    return (async (): Promise<FlightOutcome> => {
      try {
        const selection = await store.reconcile(AbortSignal.timeout(refreshTimeoutMs));
        appliedReconcile = attempt;
        return { ok: true, selection: remember(selection) };
      } catch (error) {
        // Serialized: no newer reconciliation can have applied before this one.
        appliedReconcile = attempt;
        return { ok: false, error, failure: failed(error, true) };
      } finally {
        if (flight === entry) flight = undefined;
      }
    })();
  };
  const admit = (): Flight => {
    if (queued) return queued;
    if (!flight) {
      const entry = {} as Flight;
      entry.outcome = run(entry);
      return entry;
    }
    const entry = {} as Flight;
    entry.outcome = flight.outcome.then(() => {
      if (queued === entry) queued = undefined;
      return run(entry);
    });
    queued = entry;
    return entry;
  };
  /** A refresh running this long is not merely in progress; operators get a warning. */
  const SLOW_REFRESH_MS = 5 * 60_000;

  return {
    id: store.id,
    freshness: () => latest,
    async reconcile(signal, request) {
      signal.throwIfAborted();
      const entry = admit();
      // The refresh this command waits behind: its own, or the one ahead of it.
      const ahead = entry.startedAt === undefined ? flight : entry;
      const aheadElapsedMs = ahead?.startedAt === undefined ? 0 : now() - ahead.startedAt;
      // A refresh already running longer than the budget is known to be slow
      // (typically converting a new revision): serve the retained bundle now
      // instead of making every command during the conversion wait again.
      const budgetMs =
        request?.budgetMs === undefined
          ? undefined
          : aheadElapsedMs >= request.budgetMs
            ? 0
            : request.budgetMs;
      // When the refresh is still running halfway through the budget, start
      // re-verifying the retained bundle beside it. Deploy-11: right after a
      // restart the refresh outlasted the 3 s budget and the retained bundle's
      // own re-verification then outlasted the 1 s grace, so the command
      // started without knowledge although a verified bundle existed. The
      // retained bundle is still completely re-verified before it is served;
      // the work only starts earlier and is abandoned when the refresh wins.
      const speculation = new AbortController();
      const stopSpeculation = () => speculation.abort(signal.reason);
      signal.addEventListener('abort', stopSpeculation, { once: true });
      let early: Promise<VerifiedRecord | undefined> | undefined;
      const speculate = () => {
        // The command's abort listener lives exactly as long as this work.
        early ??= fallback(speculation.signal, failure?.reason ?? REFRESH_IN_PROGRESS).finally(() =>
          signal.removeEventListener('abort', stopSpeculation),
        );
        // Settled here; the waiting branch below observes its result.
        early.catch(() => {});
        return early;
      };
      const timer =
        budgetMs !== undefined && budgetMs > 0
          ? setTimeout(speculate, Math.floor(budgetMs / 2))
          : undefined;
      let outcome: FlightOutcome | undefined;
      try {
        outcome = await within(entry, signal, budgetMs);
      } finally {
        if (timer) clearTimeout(timer);
        if (!early) {
          signal.removeEventListener('abort', stopSpeculation);
          speculation.abort();
        }
      }
      signal.throwIfAborted();
      if (outcome?.ok) speculation.abort();
      if (!outcome) {
        // The budget elapsed and the refresh continues for later commands. This
        // command keeps the last verified revision for its whole turn. A recorded
        // failure keeps its real reason and age; only a refresh with no failure
        // behind it is reported as in progress.
        const pending = failure
          ? { reason: failure.reason, since: failure.since }
          : { reason: REFRESH_IN_PROGRESS, since: ahead?.startedAt ?? now() };
        const record = await (early ?? fallback(signal, pending.reason));
        signal.throwIfAborted();
        if (!record) throw new KnowledgeRefreshPendingError(request?.budgetMs ?? 0, pending.reason);
        const refreshElapsedMs = Math.max(0, now() - pending.since);
        const fields = {
          stage: 'knowledge_last_known_good',
          code:
            refreshElapsedMs >= SLOW_REFRESH_MS
              ? 'knowledge_refresh_slow'
              : 'knowledge_refresh_pending',
          reason: pending.reason,
          sourceCommit: record.sourceCommit.slice(0, 12),
          verifiedAgeMs: Math.max(0, now() - record.verifiedAt),
          refreshElapsedMs,
          budgetMs: request?.budgetMs,
        };
        if (failure || refreshElapsedMs >= SLOW_REFRESH_MS)
          options.log?.warn(
            'Knowledge refresh not completing; serving last verified bundle',
            fields,
          );
        else
          options.log?.info?.(
            'Knowledge refresh still running; serving last verified bundle',
            fields,
          );
        return served(record, {
          status: 'stale',
          sourceCommit: record.sourceCommit,
          verifiedAt: record.verifiedAt,
          failingSince: pending.since,
          reason: pending.reason,
        });
      }
      if (outcome.ok) return outcome.selection;
      const current = outcome.failure;
      const record = await (early ?? fallback(signal, current.reason));
      signal.throwIfAborted();
      // Without a verified bundle, refuse with the original cause.
      if (!record) throw outcome.error;
      const stale: KnowledgeFreshness = {
        status: 'stale',
        sourceCommit: record.sourceCommit,
        verifiedAt: record.verifiedAt,
        failingSince: current.since,
        reason: current.reason,
      };
      if (current.applied) latest = stale;
      return served(record, stale);
    },
    ...(store.prewarm
      ? {
          async prewarm(signal: AbortSignal) {
            const attempt = ++started;
            try {
              return await store.prewarm!(signal);
            } catch (error) {
              if (!signal.aborted) failed(error, attempt > appliedReconcile);
              throw error;
            }
          },
        }
      : {}),
  };
}
