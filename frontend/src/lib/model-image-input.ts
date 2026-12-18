import { normalizeModelSpecId, resolveModelInputModalities } from '@mitzo/protocol';

export interface ModelImageInputSource {
  id: string;
  /** Server-computed effective flag; absent on older inventories. */
  inputImages?: boolean;
  /** Operator-declared override carried beside the model id. */
  inputModalities?: unknown;
}

/** Providers whose runtime can carry image blocks to a model at all. Gemini
 * (google-vertex) refuses images at admission today, so its models cannot
 * accept them regardless of the model family. An unbound legacy chat has no
 * provider gate: the server accepts its images, so the composer must not
 * block attaching before an account is selected. */
function providerSupportsImages(provider: string | undefined): boolean {
  return !provider || (provider !== 'google-vertex' && provider !== 'gemini');
}

/**
 * Whether the selected model accepts image attachments. Uses the server's
 * per-model catalog value when present and falls back to the same shared
 * allowlist the server applies, so both sides agree without extra wire fields.
 * An unknown model without a catalog value resolves conservatively to text-only.
 */
export function modelAcceptsImageAttachments(input: {
  provider?: string;
  modelId?: string | null;
  models?: ModelImageInputSource[];
}): boolean {
  if (!providerSupportsImages(input.provider)) return false;
  if (!input.modelId) return true;
  // Match the catalog entry the way the server does: a raw spec selection
  // (e.g. `x:high`) resolves like its parsed model id, so both sides find the
  // same catalog entry and cannot disagree on the capability.
  const spec = normalizeModelSpecId(input.modelId);
  const model = input.models?.find(
    (candidate) => candidate.id === input.modelId || candidate.id === spec,
  );
  if (model?.inputImages !== undefined) return model.inputImages;
  const resolved = resolveModelInputModalities({
    modelId: input.modelId,
    declared: model?.inputModalities,
  });
  return resolved.image;
}
