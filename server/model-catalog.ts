import { z } from 'zod';

/** Mirrors `ModelInputModalitiesSchema` from `@mitzo/protocol`. Kept local so the
 * dependency-light staging custodian graph (which loads this module) does not
 * gain a runtime dependency on the protocol package. Parity with the shared
 * schema is asserted in model-input-modality.test.ts. */
export const CatalogInputModalities = z
  .array(z.enum(['text', 'image']))
  .min(1)
  .max(2)
  .refine((value) => new Set(value).size === value.length, {
    message: 'Input modalities must be unique',
  });

export const CatalogModel = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  reasoningEfforts: z.array(z.string().min(1)).optional(),
  defaultReasoningEffort: z.string().optional(),
  /** Operator-declared input modalities; wins over the shared allowlist so a
   * proven multimodal model is not refused images, and vice versa. */
  inputModalities: CatalogInputModalities.optional(),
});
export type CatalogModel = z.infer<typeof CatalogModel>;
/** Admission depends on support and availability, not discovery time, labels or
 * whether an identical catalog came from configuration or a successful refresh.
 * Keep the full discovery diagnostics in inventory responses for observation. */
export function modelAdmissionCapabilities(entry: {
  models: readonly CatalogModel[];
  modelDiscovery: { stale: boolean };
}) {
  return {
    models: entry.models
      .map(({ id, reasoningEfforts, defaultReasoningEffort }) => ({
        id,
        reasoningEfforts: [...new Set(reasoningEfforts ?? [])].sort(),
        defaultReasoningEffort,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    stale: entry.modelDiscovery.stale,
  };
}
/** Only application-owned diagnostics may cross the catalog boundary. */
export class ModelDiscoveryError extends Error {
  readonly failure: { code: 'claude_sign_in_unavailable'; diagnosticId: string };
  constructor(diagnosticId: string, options: ErrorOptions) {
    super('Claude sign-in could not be verified for model discovery', options);
    this.failure = {
      code: 'claude_sign_in_unavailable',
      diagnosticId: z.uuid().parse(diagnosticId),
    };
  }
}
const Page = z.object({
  data: z.array(
    z.object({
      model: z.string().min(1),
      displayName: z.string().min(1),
      supportedReasoningEfforts: z
        .array(z.object({ reasoningEffort: z.string().min(1) }))
        .default([]),
      defaultReasoningEffort: z.string().optional(),
    }),
  ),
  nextCursor: z.string().nullable().optional(),
});
export async function readCodexModels(client: {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}): Promise<CatalogModel[]> {
  const models = new Map<string, CatalogModel>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = Page.parse(
      await client.request('model/list', {
        limit: 100,
        includeHidden: true,
        ...(cursor ? { cursor } : {}),
      }),
    );
    for (const m of page.data)
      models.set(m.model, {
        id: m.model,
        label: m.displayName,
        reasoningEfforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
        defaultReasoningEffort: m.defaultReasoningEffort,
      });
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor))
      throw new Error('Model discovery pagination did not advance');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (!models.size) throw new Error('No models returned by account');
  return [...models.values()];
}

// Keyed by the entire profile, so changing credentials/configuration never reuses another account's catalog.
const cache = new Map<
  string,
  {
    models?: CatalogModel[];
    updatedAt?: number;
    error?: boolean;
    pending?: Promise<void>;
    failure?: ModelDiscoveryError['failure'];
  }
>();
export function cachedModels(key: string) {
  return cache.get(key);
}
export async function refreshModels(
  key: string,
  discover: () => Promise<CatalogModel[]>,
  force = false,
) {
  const entry = cache.get(key) ?? {};
  cache.set(key, entry);
  if (entry.pending) return entry.pending;
  if (!force && entry.updatedAt && Date.now() - entry.updatedAt < 60 * 60 * 1000) return;
  entry.pending = (async () => {
    try {
      entry.models = z
        .array(CatalogModel)
        .min(1)
        .parse(await discover());
      entry.updatedAt = Date.now();
      entry.error = false;
      entry.failure = undefined;
    } catch (cause) {
      entry.error = true;
      entry.failure = cause instanceof ModelDiscoveryError ? { ...cause.failure } : undefined;
    } finally {
      entry.pending = undefined;
    }
  })();
  return entry.pending;
}
