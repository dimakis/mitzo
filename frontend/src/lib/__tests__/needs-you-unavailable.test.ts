import { describe, expect, it } from 'vitest';
import { needsYouUnavailableCopy } from '../needs-you';

// A seat-derived Needs you source that fails is named in the caption, never
// dropped silently (repository error-reporting rule).
describe('needsYouUnavailableCopy', () => {
  it('names every failed source, worker rotation and seat sign-in included', () => {
    expect(needsYouUnavailableCopy(undefined)).toBe('');
    expect(needsYouUnavailableCopy(['worker_rotation'])).toBe(
      ' · worker rotations couldn’t be checked',
    );
    expect(needsYouUnavailableCopy(['merge_ready', 'orphaned_prs', 'worker_held'])).toBe(
      ' · ready PRs couldn’t be checked · offline workers’ PRs couldn’t be checked · held workers couldn’t be checked',
    );
    expect(needsYouUnavailableCopy(['worker_rotation', 'seat_authority'])).toBe(
      ' · worker rotations couldn’t be checked · seat sign-in couldn’t be checked',
    );
  });
});
