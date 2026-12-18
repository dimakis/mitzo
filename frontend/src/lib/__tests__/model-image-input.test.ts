import { describe, expect, it } from 'vitest';
import { modelAcceptsImageAttachments } from '../model-image-input';

describe('modelAcceptsImageAttachments', () => {
  it('uses the server catalog value when present', () => {
    expect(
      modelAcceptsImageAttachments({
        provider: 'anthropic-api',
        modelId: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
        models: [{ id: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4', inputImages: true }],
      }),
    ).toBe(true);
    expect(
      modelAcceptsImageAttachments({
        provider: 'anthropic-api',
        modelId: 'claude-sonnet-4-6',
        models: [{ id: 'claude-sonnet-4-6', inputImages: false }],
      }),
    ).toBe(false);
  });

  it('falls back to the shared allowlist without a catalog value', () => {
    expect(
      modelAcceptsImageAttachments({ provider: 'anthropic-api', modelId: 'claude-sonnet-4-6' }),
    ).toBe(true);
    expect(
      modelAcceptsImageAttachments({
        provider: 'anthropic-api',
        modelId: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
      }),
    ).toBe(false);
    // An unrecognized model id is conservatively text-only.
    expect(
      modelAcceptsImageAttachments({ provider: 'anthropic-api', modelId: 'mystery-local-llm' }),
    ).toBe(false);
  });

  it('honors operator-declared modalities beside the model id', () => {
    expect(
      modelAcceptsImageAttachments({
        provider: 'anthropic-api',
        modelId: 'mystery-local-llm',
        models: [{ id: 'mystery-local-llm', inputModalities: ['text', 'image'] }],
      }),
    ).toBe(true);
  });

  it('blocks providers whose runtime cannot carry image blocks', () => {
    expect(
      modelAcceptsImageAttachments({ provider: 'google-vertex', modelId: 'gemini-2.5-pro' }),
    ).toBe(false);
  });

  it('keeps an unbound chat permissive so the composer matches the server', () => {
    expect(
      modelAcceptsImageAttachments({ provider: undefined, modelId: 'claude-sonnet-4-6' }),
    ).toBe(true);
    expect(
      modelAcceptsImageAttachments({ provider: undefined, modelId: 'mystery-local-llm' }),
    ).toBe(false);
  });

  it('allows a missing model selection on an image-capable provider', () => {
    expect(modelAcceptsImageAttachments({ provider: 'anthropic-api', modelId: null })).toBe(true);
    expect(modelAcceptsImageAttachments({ provider: 'anthropic-api', modelId: undefined })).toBe(
      true,
    );
  });
});
