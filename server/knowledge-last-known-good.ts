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

export interface LastKnownGoodOptions {
  /** Private Mitzo state; never inside a workspace. */
  recordPath: string;
  /** Retained bundles must stay inside the adapter's private publications. */
  bundleRoot: string;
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

  const contained = (seed: string) => {
    const root = realpathSync(options.bundleRoot);
    return seed.startsWith(root + sep);
  };
  const remember = (selection: KnowledgeBundleSelection) => {
    const record: VerifiedRecord = {
      schema: 1,
      storeId: store.id,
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
  const failed = (error: unknown) => {
    const classified = options.classify(error);
    const reason = reasonPattern.test(classified) ? classified : 'unexpected_failure';
    failure = { since: failure?.since ?? now(), reason };
    if (latest)
      latest = {
        status: 'stale',
        sourceCommit: latest.sourceCommit,
        verifiedAt: latest.verifiedAt,
        failingSince: failure.since,
        reason,
      };
    return failure;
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
    if (record.storeId !== store.id || !contained(record.seed)) return undefined;
    reverifiedKnowledgeBundle(record, signal);
    return record;
  };

  return {
    id: store.id,
    freshness: () => latest,
    async reconcile(signal) {
      let fresh: KnowledgeBundleSelection;
      try {
        fresh = await store.reconcile(signal);
      } catch (error) {
        signal.throwIfAborted();
        const current = failed(error);
        let record: VerifiedRecord | undefined;
        try {
          record = retained(signal);
        } catch (retainedError) {
          signal.throwIfAborted();
          // A damaged or tampered bundle is never served; refuse with the original cause.
          options.log?.warn('Retained knowledge bundle failed re-verification', {
            stage: 'knowledge_last_known_good',
            code: 'knowledge_retained_bundle_rejected',
            reason: current.reason,
            errorName: retainedError instanceof Error ? retainedError.name : 'unknown',
          });
          throw error;
        }
        if (!record) throw error;
        latest = {
          status: 'stale',
          sourceCommit: record.sourceCommit,
          verifiedAt: record.verifiedAt,
          failingSince: current.since,
          reason: current.reason,
        };
        return {
          seed: record.seed,
          sourceCommit: record.sourceCommit,
          baselineSha256: record.baselineSha256,
          freshness: latest,
        };
      }
      return remember(fresh);
    },
    ...(store.prewarm
      ? {
          async prewarm(signal: AbortSignal) {
            try {
              const selection = (await store.prewarm!(signal)) as KnowledgeBundleSelection;
              return remember(selection);
            } catch (error) {
              if (!signal.aborted) failed(error);
              throw error;
            }
          },
        }
      : {}),
  };
}
