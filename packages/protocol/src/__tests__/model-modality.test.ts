import { describe, expect, it } from 'vitest';
import {
  MODEL_IMAGE_PLACEHOLDER,
  MODEL_INPUT_MODALITY_UNSUPPORTED_CODE,
  MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE,
  ModelInputModalitiesSchema,
  normalizeModelSpecId,
  resolveModelInputModalities,
} from '../model-modality.js';

describe('resolveModelInputModalities', () => {
  it('lets a declared capability override every other source', () => {
    expect(
      resolveModelInputModalities({
        modelId: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
        declared: ['text', 'image'],
      }),
    ).toEqual({ image: true, text: true, source: 'declared' });
    expect(
      resolveModelInputModalities({ modelId: 'claude-sonnet-4-5', declared: ['text'] }),
    ).toEqual({ image: false, text: true, source: 'declared' });
  });

  it('rejects malformed declared modalities instead of guessing', () => {
    expect(
      resolveModelInputModalities({ modelId: 'claude-sonnet-4-5', declared: 'image' }).source,
    ).toBe('allowlist');
    expect(
      resolveModelInputModalities({ modelId: 'claude-sonnet-4-5', declared: ['text', 'text'] })
        .source,
    ).toBe('allowlist');
    expect(
      resolveModelInputModalities({ modelId: 'claude-sonnet-4-5', declared: ['text', 'video'] })
        .source,
    ).toBe('allowlist');
  });

  it.each([
    'default',
    'sonnet',
    'opus',
    'haiku',
    'opusplan',
    'claude-opus',
    'claude-sonnet',
    'claude-haiku',
  ])('treates Claude alias %s as multimodal via the reviewed allowlist', (id) => {
    expect(resolveModelInputModalities({ modelId: id })).toEqual({
      image: true,
      text: true,
      source: 'allowlist',
    });
  });

  it.each([
    'claude-sonnet-4-5',
    'us.anthropic.claude-opus-4-5',
    'anthropic/claude-fable-5-2',
    'gpt-5.2',
    'chatgpt-4x',
    'o4-mini',
    'codex-mini-latest',
    'gemini-3-pro',
    'google/gemini-2.5-flash',
  ])('recognizes reviewed multimodal family %s', (id) => {
    expect(resolveModelInputModalities({ modelId: id })).toEqual({
      image: true,
      text: true,
      source: 'allowlist',
    });
  });

  it.each([
    'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
    'rits/some-other-model',
    'RITS/uppercase-namespace',
    'gpt-oss-120b',
    'gpt-oss-20b',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'openai.gpt-oss-120b-1:0',
    'azure-gpt-oss-20b',
    'o1-mini',
    'o1-preview',
    'o3-mini',
  ])('treats the reviewed text-only family %s as text-only', (id) => {
    expect(resolveModelInputModalities({ modelId: id })).toEqual({
      image: false,
      text: true,
      source: 'allowlist',
    });
  });

  it.each(['', '   ', 'deepseek-r2', 'some/internal-llm'])(
    'resolves unrecognized id %j conservatively to text-only',
    (id) => {
      expect(resolveModelInputModalities({ modelId: id })).toEqual({
        image: false,
        text: true,
        source: 'unknown',
      });
    },
  );

  it('strips a bracketed thinking suffix before matching aliases and families', () => {
    for (const id of ['opus[1m]', 'sonnet[1m]', 'fable[1m]', 'claude-sonnet-4-6[1m]']) {
      expect(resolveModelInputModalities({ modelId: id })).toMatchObject({
        image: true,
        source: 'allowlist',
      });
    }
    // The text-only families stay text-only with the suffix too.
    expect(resolveModelInputModalities({ modelId: 'rits/some-model[1m]' })).toMatchObject({
      image: false,
      source: 'allowlist',
    });
  });

  it('strips a legacy :effort suffix with the same parsing as model specs', () => {
    for (const id of [
      'opus:max',
      'sonnet:high',
      'claude-sonnet-4-5:low',
      'claude-sonnet-4-6[1m]:high',
    ]) {
      expect(resolveModelInputModalities({ modelId: id })).toMatchObject({
        image: true,
        source: 'allowlist',
      });
    }
    // A text-only family cannot be rescued by an effort suffix, and an
    // unrecognized id with a suffix stays conservatively text-only.
    expect(resolveModelInputModalities({ modelId: 'rits/some-model:high' })).toMatchObject({
      image: false,
      source: 'allowlist',
    });
    expect(resolveModelInputModalities({ modelId: 'some/internal-llm:low' })).toMatchObject({
      image: false,
      source: 'unknown',
    });
    expect(normalizeModelSpecId('claude-opus-4-8:max')).toBe('claude-opus-4-8');
    expect(normalizeModelSpecId('claude-opus-4-8')).toBe('claude-opus-4-8');
  });

  it('trims the id before resolving', () => {
    expect(resolveModelInputModalities({ modelId: '  claude-sonnet-4-5  ' }).source).toBe(
      'allowlist',
    );
  });

  it('validates unique text and image modalities', () => {
    expect(ModelInputModalitiesSchema.parse(['text'])).toEqual(['text']);
    expect(ModelInputModalitiesSchema.parse(['text', 'image'])).toEqual(['text', 'image']);
    expect(ModelInputModalitiesSchema.safeParse([]).success).toBe(false);
    expect(ModelInputModalitiesSchema.safeParse(['text', 'text']).success).toBe(false);
    expect(ModelInputModalitiesSchema.safeParse(['text', 'image', 'audio']).success).toBe(false);
  });

  it('exports the reviewed stable code, message and placeholder', () => {
    expect(MODEL_INPUT_MODALITY_UNSUPPORTED_CODE).toBe('model_input_modality_unsupported');
    expect(MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE).toMatch(/can't read images/i);
    expect(MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE).toMatch(/file path as text/i);
    expect(MODEL_IMAGE_PLACEHOLDER).toBe('[image omitted: model has no image input]');
  });
});
