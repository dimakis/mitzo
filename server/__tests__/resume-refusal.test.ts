import { beforeEach, expect, it, vi } from 'vitest';
import { annotateAuthorityFailure } from '../runtime-failure-diagnostics.js';
import { checkResume, resumeRefusalReason } from '../resume-refusal.js';

const log = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', async (original) => ({
  ...(await original<object>()),
  createLogger: () => ({ warn: log }),
}));
beforeEach(() => log.mockClear());
const refused = () => {
  throw annotateAuthorityFailure(Error('offline'), 'claude.config_identity');
};
const moved = expect.stringContaining('sign-in folder was moved or replaced');

it('logs a repeated refusal once', () => {
  expect(checkResume('repeated', refused)).toBe(false);
  expect(checkResume('repeated', refused)).toBe(false);
  expect(log).toHaveBeenCalledOnce();
  expect(resumeRefusalReason('repeated')).toEqual(moved);
});
it.each([true, false])(
  'forgets the refusal once a check answers %s, and logs it again when it returns',
  (answer) => {
    const chat = `answered-${answer}`;
    checkResume(chat, refused);
    expect(checkResume(chat, () => answer)).toBe(answer);
    expect(resumeRefusalReason(chat)).toBe(
      'The original runtime custody is unavailable. The saved conversation and workspace are retained.',
    );
    checkResume(chat, refused);
    expect(log).toHaveBeenCalledTimes(2);
    expect(resumeRefusalReason(chat)).toEqual(moved);
  },
);
