import { z } from 'zod';

/** Where a model's input modality answer came from. `declared` beats everything
 * (the operator proved the model's capability); `catalog` is provider-reported;
 * `allowlist` is the reviewed built-in list; `unknown` means the model id is
 * not recognized, so the conservative answer is text-only. */
export const MODEL_MODALITY_SOURCES = ['declared', 'catalog', 'allowlist', 'unknown'] as const;
export type ModelModalitySource = (typeof MODEL_MODALITY_SOURCES)[number];

export const ModelInputModalitiesSchema = z
  .array(z.enum(['text', 'image']))
  .min(1)
  .max(2)
  .refine((value) => new Set(value).size === value.length, {
    message: 'Input modalities must be unique',
  });
export type ModelInputModalities = z.infer<typeof ModelInputModalitiesSchema>;

export interface ResolvedModelInputModalities {
  /** Whether the model accepts image content blocks as input. */
  image: boolean;
  /** Always true today; kept explicit so adding audio later is not a rewrite. */
  text: true;
  source: ModelModalitySource;
}

/** Claude subscription aliases in the model catalog. */
const CLAUDE_ALIASES = new Set([
  'default',
  'sonnet',
  'opus',
  'haiku',
  'fable',
  'claude-opus',
  'claude-sonnet',
  'claude-haiku',
]);

/** Reviewed multimodal model families. Unknown ids are NOT here: they resolve
 * text-only with source 'unknown' so an unproven model never receives images. */
const MULTIMODAL_MODEL_PATTERNS: RegExp[] = [
  /(^|[/\-.])claude-/i,
  /(^|[/\-.])gpt-/i,
  /(^|[/\-.])chatgpt/i,
  /^o\d/i,
  /(^|[/\-.])gemini/i,
  /(^|[/\-.])anthropic[.\-/]?(?:claude)?/i,
];

/** Reviewed text-only model namespaces. Listed explicitly so the conservative
 * default below cannot silently drift for them. */
const TEXT_ONLY_MODEL_PATTERNS: RegExp[] = [/^rits\//i];

/** Resolve one model's input modalities. Pure and shared by the server
 * (admission, runtimes) and the frontend (composer gating). */
export function resolveModelInputModalities(input: {
  modelId: string;
  declared?: unknown;
}): ResolvedModelInputModalities {
  const id = input.modelId.trim();
  const parsed = ModelInputModalitiesSchema.safeParse(input.declared);
  if (parsed.success) {
    return {
      image: parsed.data.includes('image'),
      text: true,
      source: 'declared',
    };
  }
  if (!id) return { image: false, text: true, source: 'unknown' };
  if (TEXT_ONLY_MODEL_PATTERNS.some((pattern) => pattern.test(id)))
    return { image: false, text: true, source: 'allowlist' };
  if (CLAUDE_ALIASES.has(id.toLowerCase())) return { image: true, text: true, source: 'allowlist' };
  if (MULTIMODAL_MODEL_PATTERNS.some((pattern) => pattern.test(id)))
    return { image: true, text: true, source: 'allowlist' };
  return { image: false, text: true, source: 'unknown' };
}

/** Stable error code for a model that cannot accept image input blocks. */
export const MODEL_INPUT_MODALITY_UNSUPPORTED_CODE = 'model_input_modality_unsupported';

/** Reviewed replacement text where an image block is removed from content a
 * text-only model is about to receive. */
export const MODEL_IMAGE_PLACEHOLDER = '[image omitted: model has no image input]';

/** Reviewed public guidance when image input is unsupported. */
export const MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE =
  "This model can't read images. Switch to a model with image input, or send the file path as text.";
