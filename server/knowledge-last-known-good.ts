/** Availability policy for published knowledge (option C, approved 28 Nov 2026):
 * serve the newest verified bundle; when fresh publication fails, keep serving the
 * last verified bundle with a visible staleness notice; refuse only when no bundle
 * was ever verified. A retained bundle is completely re-verified before each use. */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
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
  return (
    `Knowledge freshness: STALE. This is the last verified publication ` +
    `(${freshness.sourceCommit}, verified ${age(now - freshness.verifiedAt)} ago). ` +
    `Fresh publication has failed for ${age(now - freshness.failingSince)} ` +
    `(reason: ${freshness.reason}); newer accepted knowledge may exist.\n`
  );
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
  log?: {
    warn(message: string, fields: Record<string, unknown>): void;
  };
}

export type FreshKnowledgeStore = KnowledgeStore & { freshness(): KnowledgeFreshness | undefined };

export function lastKnownGoodKnowledgeStore(
  store: KnowledgeStore,
  options: LastKnownGoodOptions,
): FreshKnowledgeStore {
  const now = options.now ?? Date.now;
  let failure: { since: number; reason: string } | undefined;
  let latest: KnowledgeFreshness | undefined;
  // Convergence under rapid change: concurrent turns and prewarm race to the
  // publisher, and their completions can arrive in any order.
  // - Among fresh reconciliations, the one that started last decides host state
  //   (freshness, failure age, retained record); a slow, superseded one never
  //   regresses it and is served the host's newest applied selection instead.
  // - Prewarm only observes a snapshot without the freshness barrier. Its failure
  //   marks host state stale only when no reconciliation started after it has
  //   applied; it never outranks a fresh reconciliation's success.
  let started = 0;
  let appliedReconcile = 0;
  let served: Omit<KnowledgeBundleSelection, 'freshness'> | undefined;
  const newestReconcile = (attempt: number) => {
    if (attempt < appliedReconcile) return false;
    appliedReconcile = attempt;
    return true;
  };

  const contained = (seed: string) => {
    const root = realpathSync(options.bundleRoot);
    return seed.startsWith(root + sep);
  };
  // Only a fresh reconciliation passes the publisher's freshness barrier, so only
  // it clears a failure or advances verifiedAt. Prewarm observes an existing
  // snapshot and must not make a failing publication look current.
  const remember = (selection: KnowledgeBundleSelection, attempt: number, signal: AbortSignal) => {
    if (!newestReconcile(attempt)) {
      // A newer reconciliation already decided: serve the host's selection with its
      // true freshness, so this turn never reports an older commit as current. Like
      // any retained bundle, it is re-verified completely before this use.
      if (served && latest) {
        try {
          reverifiedKnowledgeBundle(served, options.enrollment, signal);
          return { ...served, freshness: latest };
        } catch (error) {
          signal.throwIfAborted();
          served = undefined;
          options.log?.warn('Host knowledge selection failed re-verification', {
            stage: 'knowledge_last_known_good',
            code: 'knowledge_served_bundle_rejected',
            errorName: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      // No verified newer selection exists; this turn keeps the bundle it verified.
      return {
        ...selection,
        freshness: {
          status: 'current' as const,
          sourceCommit: selection.sourceCommit,
          verifiedAt: now(),
        },
      };
    }
    served = {
      seed: selection.seed,
      sourceCommit: selection.sourceCommit,
      baselineSha256: selection.baselineSha256,
    };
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
  const retained = (signal: AbortSignal): VerifiedRecord | undefined => {
    let raw: string;
    try {
      raw = readFileSync(options.recordPath, 'utf8');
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
    reverifiedKnowledgeBundle(record, options.enrollment, signal);
    return record;
  };

  return {
    id: store.id,
    freshness: () => latest,
    async reconcile(signal) {
      const attempt = ++started;
      let fresh: KnowledgeBundleSelection;
      try {
        fresh = await store.reconcile(signal);
      } catch (error) {
        signal.throwIfAborted();
        const current = failed(error, newestReconcile(attempt));
        let record: VerifiedRecord | undefined;
        try {
          record = retained(signal);
        } catch (retainedError) {
          signal.throwIfAborted();
          // The rejected bundle can no longer be served to any turn.
          if (current.applied) served = undefined;
          // A damaged or tampered bundle is never served; refuse with the original cause.
          options.log?.warn('Retained knowledge bundle failed re-verification', {
            stage: 'knowledge_last_known_good',
            code: 'knowledge_retained_bundle_rejected',
            reason: current.reason,
            errorName: retainedError instanceof Error ? retainedError.name : 'unknown',
          });
          throw error;
        }
        if (!record) {
          if (current.applied) served = undefined;
          throw error;
        }
        const stale: KnowledgeFreshness = {
          status: 'stale',
          sourceCommit: record.sourceCommit,
          verifiedAt: record.verifiedAt,
          failingSince: current.since,
          reason: current.reason,
        };
        if (current.applied) {
          latest = stale;
          served = {
            seed: record.seed,
            sourceCommit: record.sourceCommit,
            baselineSha256: record.baselineSha256,
          };
        }
        return {
          seed: record.seed,
          sourceCommit: record.sourceCommit,
          baselineSha256: record.baselineSha256,
          freshness: stale,
        };
      }
      return remember(fresh, attempt, signal);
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
