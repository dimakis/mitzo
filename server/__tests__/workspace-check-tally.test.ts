import { afterEach, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { reuseWorkspaceCheck, withWorkspaceCheckScope } from '../workspace-check-scope.js';
import {
  newWorkspaceCheckTally,
  tallyPhysicalWorkspaceCheck,
  withWorkspaceCheckTally,
  workspaceCheckTallyFields,
} from '../workspace-check-tally.js';

afterEach(() => vi.restoreAllMocks());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

it('reports overlapping checks as cumulative time and as wall-clock coverage', async () => {
  // Two overlapping checks (0-100 and 10-110), then a separate one (200-205).
  const clock = [0, 10, 100, 110, 200, 205];
  vi.spyOn(performance, 'now').mockImplementation(() => clock.shift()!);
  const tally = newWorkspaceCheckTally();
  await withWorkspaceCheckTally(tally, async () => {
    const a = deferred();
    const b = deferred();
    const first = tallyPhysicalWorkspaceCheck(() => a.promise);
    const second = tallyPhysicalWorkspaceCheck(() => b.promise);
    a.resolve();
    await first;
    b.resolve();
    await second;
    await tallyPhysicalWorkspaceCheck(async () => {});
  });
  expect(workspaceCheckTallyFields(tally)).toMatchObject({
    workspaceChecks: 3,
    workspaceCheckMs: 205,
    workspaceCheckWallMs: 115,
  });
});

it("does not count a reuse when another caller's cancellation made this caller check itself", async () => {
  const owner = {};
  const record = { id: 'workspace' };
  const firstCaller = new AbortController();
  const check = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) =>
          firstCaller.signal.addEventListener('abort', () => reject(firstCaller.signal.reason)),
        ),
    )
    .mockResolvedValue(undefined);
  const tally = newWorkspaceCheckTally();
  await withWorkspaceCheckTally(tally, () =>
    withWorkspaceCheckScope(async () => {
      const first = reuseWorkspaceCheck(owner, '/task', record, firstCaller.signal, check);
      const second = reuseWorkspaceCheck(
        owner,
        '/task',
        record,
        new AbortController().signal,
        check,
      );
      firstCaller.abort(new Error('first caller closed'));
      await expect(first).rejects.toThrow('first caller closed');
      await second;
      // A fallback check is not retained, so the next call checks; a genuine
      // reuse of that success is still counted.
      await reuseWorkspaceCheck(owner, '/task', record, new AbortController().signal, check);
      await reuseWorkspaceCheck(owner, '/task', record, new AbortController().signal, check);
    }),
  );
  expect(check).toHaveBeenCalledTimes(3);
  expect(tally.reused).toBe(1);
});
