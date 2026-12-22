import { describe, expect, it } from 'vitest';
import {
  MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE,
  ModelInputModalitiesSchema,
} from '@mitzo/protocol';
import { modelImageReadDeniedMessage } from '../model-input-modality.js';
import { CatalogInputModalities } from '../model-catalog.js';

describe('CatalogInputModalities', () => {
  it('accepts and rejects exactly what the shared protocol schema does', () => {
    const samples: unknown[] = [
      ['text'],
      ['image'],
      ['text', 'image'],
      ['image', 'text'],
      [],
      ['text', 'text'],
      ['text', 'image', 'text'],
      ['audio'],
      'text',
      null,
      undefined,
    ];
    for (const sample of samples)
      expect(CatalogInputModalities.safeParse(sample).success).toBe(
        ModelInputModalitiesSchema.safeParse(sample).success,
      );
  });
});

describe('modelImageReadDeniedMessage', () => {
  it('keeps the generic unsupported-modality message for plain image extensions', () => {
    for (const extension of ['png', 'jpg', 'pdf']) {
      expect(modelImageReadDeniedMessage({ extension, filePath: `/tmp/shot.${extension}` })).toBe(
        MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE,
      );
    }
  });

  it('hints at a text read of the cells for notebooks instead of a blanket refusal', () => {
    const message = modelImageReadDeniedMessage({
      extension: 'ipynb',
      filePath: '/Users/demo/repo/analysis.ipynb',
    });
    expect(message).toContain('/Users/demo/repo/analysis.ipynb');
    expect(message).toContain('Read the cells as text');
    expect(message).not.toBe(MODEL_INPUT_MODALITY_UNSUPPORTED_MESSAGE);
  });
});
