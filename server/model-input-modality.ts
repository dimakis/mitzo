import { resolveModelInputModalities } from '@mitzo/protocol';
import { createLogger } from './logger.js';

const log = createLogger('model-input-modality');

/** File extensions the Read tool renders as image/document content blocks. A
 * text-only model must never receive these; the permission layer denies the
 * Read instead, keeping the block out of the turn's saved history. Notebooks
 * are included: the Read tool renders their image outputs as image blocks. */
export const MODEL_READ_IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'heic',
  'heif',
  'avif',
  'tif',
  'tiff',
  'pdf',
  'ipynb',
]);

/** Provider-level image support from the account catalog capabilities. The
 * deferred Gemini route has no image serialization today, so its models are
 * conservatively text-only regardless of the model family. */
export function modelCatalogProviderImages(provider: string): boolean {
  return (
    provider === 'anthropic-vertex' ||
    provider === 'anthropic-claude' ||
    provider === 'anthropic-api' ||
    provider === 'openai-codex' ||
    provider === 'openai'
  );
}

const loggedUnknown = new Set<string>();

/**
 * Whether the selected model accepts image input blocks. The provider must
 * support images AND the model must be proven image-capable; an unrecognized
 * model id is conservatively text-only, with one logged diagnostic per
 * provider/model so the operator can declare the real modality on the profile.
 */
export function modelAcceptsImages(
  providerImages: { images: boolean },
  model: { id: string; inputModalities?: unknown },
): boolean {
  const resolved = resolveModelInputModalities({
    modelId: model.id,
    declared: model.inputModalities,
  });
  if (resolved.source === 'unknown') {
    const key = `${model.id}`;
    if (!loggedUnknown.has(key)) {
      loggedUnknown.add(key);
      log.info('unrecognized model id resolves to text-only input', {
        code: 'model_modality_unknown',
        stage: 'model_selection',
        modelId: model.id,
      });
    }
  }
  return providerImages.images && resolved.image;
}
