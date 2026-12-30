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
  'opusplan',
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
  /^codex-mini-latest$/i,
];

/** Reviewed text-only model namespaces. Listed explicitly so the conservative
 * default below cannot silently drift for them. These are checked BEFORE the
 * multimodal patterns so neither a family prefix nor a provider namespace can
 * rescue a text-only member (e.g. `openai/gpt-oss-120b` or `o1-preview`, both
 * text-only despite matching a multimodal pattern). */
const TEXT_ONLY_MODEL_PATTERNS: RegExp[] = [
  /^rits\//i,
  /(^|[/\-.])gpt-oss/i,
  /^o[13]-mini/i,
  /^o1-preview/i,
];

/** Context-window suffixes the SDK model list can append to an alias or id
 * (e.g. `opus[1m]`). They never change a model's input modalities. */
function stripModelSuffix(id: string): string {
  const bracket = id.indexOf('[');
  return bracket === -1 ? id : id.slice(0, bracket);
}

/** Legacy model specs carry a `:effort` suffix after the model id (e.g.
 * `opus:max`), which the server's parseModelSpec strips before use. Shared
 * here so modality resolution strips the same suffix: a raw spec must not
 * resolve as an unknown (text-only) id on one path while a parsed id resolves
 * multimodal on another. */
export function normalizeModelSpecId(id: string): string {
  const colon = id.indexOf(':');
  return colon === -1 ? id : id.slice(0, colon);
}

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
  const bare = stripModelSuffix(id);
  const spec = normalizeModelSpecId(bare);
  const isClaudeAlias = [id, bare, spec].some((candidate) =>
    CLAUDE_ALIASES.has(candidate.toLowerCase()),
  );
  if (isClaudeAlias) return { image: true, text: true, source: 'allowlist' };
  const isMultimodal = [id, spec].some((candidate) =>
    MULTIMODAL_MODEL_PATTERNS.some((pattern) => pattern.test(candidate)),
  );
  if (isMultimodal) return { image: true, text: true, source: 'allowlist' };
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
