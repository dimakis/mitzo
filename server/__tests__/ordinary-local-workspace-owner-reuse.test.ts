import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { OrdinaryLocalWorkspaceOwner } from '../ordinary-local-workspace-owner.js';
import {
  registerWorkspaceMutationSource,
  withWorkspaceCheckScope,
} from '../workspace-check-scope.js';
import { newWorkspaceCheckTally, withWorkspaceCheckTally } from '../workspace-check-tally.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A claimed ordinary workspace over a fake store; its task root is real. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordinary-owner-')));
  roots.push(root);
  const stat = lstatSync(root);
  const binding = { accountId: 'personal' };
  const runtimeBinding = { execution: { location: 'local' } };
  const descriptor = {
    kind: 'ordinary',
    id: 'workspace-1',
    conversationId: 'chat-1',
    binding,
    settings: { binding: runtimeBinding },
    preparationFingerprint: 'fingerprint',
    hostReservation: { taskRoot: root, rootIdentity: { dev: stat.dev, ino: stat.ino } },
    directory: root,
    state: 'claimed',
  };
  let current: typeof descriptor = descriptor;
  const store = {
    getOrdinaryWorkspace: vi.fn(() => current),
    revalidateOrdinaryWorkspace: vi.fn(async () => {}),
    validateOrdinaryWorkspace: vi.fn(),
  };
  const owner = new OrdinaryLocalWorkspaceOwner(store as never, 'ordinary', {
    id: 'workspace-1',
    conversationId: 'chat-1',
    binding,
    runtimeBinding,
    commandFingerprint: 'fingerprint',
    taskRoot: root,
  } as never);
  return {
    owner,
    store,
    replace: (next: Partial<typeof descriptor>) => (current = { ...descriptor, ...next }),
  };
}
const live = () => new AbortController().signal;

it('reuses the physical validation within a request while the reservation fence runs every call', async () => {
  const f = fixture();
  const tally = newWorkspaceCheckTally();
  let writes = 0;
  const unregister = registerWorkspaceMutationSource(() => writes);
  try {
    await withWorkspaceCheckTally(tally, () =>
      withWorkspaceCheckScope(async () => {
        await f.owner.revalidate(live());
        await f.owner.revalidate(live());
        expect(tally).toMatchObject({ physical: 1, reused: 1 });
        // The reservation and readiness step is never reused.
        expect(f.store.revalidateOrdinaryWorkspace).toHaveBeenCalledTimes(2);
        // A workspace store write voids reuse.
        writes++;
        await f.owner.revalidate(live());
        expect(tally).toMatchObject({ physical: 2, reused: 1 });
        // The synchronous fence still refuses a changed record after a reuse.
        f.replace({ state: 'released' });
        await expect(f.owner.revalidate(live())).rejects.toThrow();
        f.replace({});
        f.store.validateOrdinaryWorkspace.mockImplementationOnce(() => {
          throw new Error('checkout replaced');
        });
        await expect(f.owner.revalidate(live())).rejects.toThrow('checkout replaced');
      }),
    );
  } finally {
    unregister();
  }
  // A new request validates physically again.
  f.replace({});
  await withWorkspaceCheckTally(tally, () =>
    withWorkspaceCheckScope(() => f.owner.revalidate(live())),
  );
  expect(tally.physical).toBe(3);
});
