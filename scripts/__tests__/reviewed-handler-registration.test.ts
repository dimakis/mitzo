import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkReviewedHandlerRegistration,
  parseReviewedHandlerRegistration,
  sortReviewedHandlerRegistration,
} from '../lib/reviewed-handler-registration.mjs';
import {
  reviewedHandlerSourceArtifacts,
  reviewedHandlerSourceFiles,
  reviewedHandlerSourceFingerprint,
} from '../../server/connections/reviewed-handler-artifacts.js';

const manifest = (...files: string[]) =>
  "export const before = 'kept';\n" +
  'export const reviewedHandlerSourceFiles = Object.freeze([\n' +
  files.map((file) => `  '${file}',`).join('\n') +
  '\n] as const);\nexport const after = 1;\n';

describe('reviewed handler registration', () => {
  it('sorts registrations in place without touching the rest of the manifest', () => {
    const sorted = sortReviewedHandlerRegistration(manifest('../b.ts', '../a.ts', '../c.ts'));
    expect(sorted.moved).toBe(2);
    expect(sorted.source).toBe(manifest('../a.ts', '../b.ts', '../c.ts'));
    expect(sortReviewedHandlerRegistration(sorted.source)).toEqual({
      source: sorted.source,
      moved: 0,
    });
  });

  it('refuses duplicates, unsorted lists and unrecognized text instead of guessing', () => {
    expect(() => sortReviewedHandlerRegistration(manifest('../a.ts', '../a.ts'))).toThrow(
      'Duplicate reviewed handler registration: ../a.ts',
    );
    expect(() => checkReviewedHandlerRegistration(['../b.ts', '../a.ts'])).toThrow(
      'not sorted at ../a.ts',
    );
    expect(() => checkReviewedHandlerRegistration([])).toThrow('Unexpected');
    expect(() =>
      parseReviewedHandlerRegistration(manifest('../a.ts').replace("'../a.ts',", "'../a.ts', x,")),
    ).toThrow('unrecognized text');
    expect(() => parseReviewedHandlerRegistration('export const other = 1;')).toThrow(
      'block not found',
    );
  });

  it('keeps the committed manifest sorted, unique and parseable from its text', () => {
    const text = readFileSync(
      new URL('../../server/connections/reviewed-handler-artifacts.ts', import.meta.url),
      'utf8',
    );
    const { files } = parseReviewedHandlerRegistration(text);
    expect(files).toEqual([...reviewedHandlerSourceFiles]);
    expect(checkReviewedHandlerRegistration(files)).toBe(files);
  });

  it('derives every fingerprint from the registered source and freezes the map', () => {
    expect(Object.isFrozen(reviewedHandlerSourceArtifacts)).toBe(true);
    expect(Object.keys(reviewedHandlerSourceArtifacts)).toEqual([...reviewedHandlerSourceFiles]);
    for (const file of reviewedHandlerSourceFiles) {
      const source = readFileSync(
        new URL(`../../server/connections/${file}`, import.meta.url),
        'utf8',
      );
      expect(reviewedHandlerSourceArtifacts[file], file).toBe(
        reviewedHandlerSourceFingerprint(source),
      );
    }
    expect(() => {
      (reviewedHandlerSourceArtifacts as Record<string, string>)['../app.ts'] = 'f'.repeat(64);
    }).toThrow(TypeError);
  });
});
