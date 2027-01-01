import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { cpSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { setDeviceShift } from './fixtures/renumbered-volume.js';
import { ownedRuntimeFixture } from './fixtures/owned-local-codex-runtime.js';
import { ownedOrdinaryRuntimeFixture } from './fixtures/owned-ordinary-workspace-runtime.js';
import { OrdinaryLocalWorkspaceOwner } from '../ordinary-local-workspace-owner.js';
import { retainedLocalCodexRecoveryReservation } from '../retained-local-codex-effects.js';
import { CodexConversationStore } from '../codex-conversation-store.js';
import {
  OrdinaryLocalCodexOwnedRuntime,
  type OrdinaryLocalCodexOwnedDispatch,
} from '../ordinary-local-codex-owned-runtime.js';

vi.mock('node:fs', async (original) =>
  (await import('./fixtures/renumbered-volume.js')).renumberedFs(await original()),
);
vi.mock('node:fs/promises', async (original) =>
  (await import('./fixtures/renumbered-volume.js')).renumberedFsPromises(await original()),
);
vi.mock('../auth.js', async (original) => ({
  ...(await original<typeof import('../auth.js')>()),
  hasPersistentRevocationAuthority: () => true,
}));
// Each case builds a real repository workspace and a cold runtime.
vi.setConfig({ testTimeout: 120_000 });
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(resetOfflineUserEnvironment);
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  setDeviceShift(() => 0);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A Codex chat with a completed bootstrap, then a restart. */
async function resumeAfterRestart(
  shift: (path: string, root: string) => number,
  change: (root: string) => void = () => {},
) {
  const f = await ownedRuntimeFixture(cleanups, {
    continuityV2: true,
    chatRoute: true,
    localRepository: true,
    realPreparationAuthority: true,
  });
  const first = f.create();
  await first.admit(f.request);
  const original = f.dispatch.mock.calls[0][0];
  const native = new CodexConversationStore(join(f.root, 'native-continuity.db'));
  cleanups.push(() => native.close());
  native.create(original.sessionId, original.lease.binding, original.workspace.directory!);
  original.admission.persistCustody(native);
  native.bindThread(original.sessionId, original.lease.binding, 'same-native-thread');
  const custody = native.readHostCustody(original.sessionId, original.lease.binding);
  first.close();

  change(f.root);
  setDeviceShift((path) => shift(path, f.root));
  const next = {
    ...structuredClone(f.request),
    clientMsgId: randomUUID(),
    payload: { text: 'Continue after the restart' },
  };
  const dispatch = vi.fn(async (value: OrdinaryLocalCodexOwnedDispatch) => {
    value.admission.persistCustody(native);
  });
  const cold = new OrdinaryLocalCodexOwnedRuntime({
    ...f.dependencies,
    commandId: next.clientMsgId,
    nativeStore: native,
    launch: () => f.rpc,
    dispatch,
  });
  cleanups.push(() => cold.close());
  return {
    resumed: cold.admitResume(next),
    dispatch,
    custody,
    retained: () => native.readHostCustody(original.sessionId, original.lease.binding),
  };
}

it('resumes the same Codex thread after a restart renumbered the volume', async () => {
  const x = await resumeAfterRestart(() => 1);
  await expect(x.resumed).resolves.toEqual({ dispatched: true });
  expect(x.dispatch).toHaveBeenCalledOnce();
  // The original record is accepted as it is, not rewritten.
  expect(x.retained()).toEqual(x.custody);
});
it('refuses a Codex sign-in folder that was replaced', async () => {
  const x = await resumeAfterRestart(
    () => 0,
    (root) => {
      renameSync(join(root, 'login'), join(root, 'login-before'));
      cpSync(join(root, 'login-before'), join(root, 'login'), { recursive: true });
    },
  );
  await expect(x.resumed).rejects.toThrow();
  expect(x.dispatch).not.toHaveBeenCalled();
});
it('refuses another volume mounted at the Codex sign-in folder', async () => {
  const x = await resumeAfterRestart((path, root) =>
    path === join(root, 'login') || path.startsWith(join(root, 'login/')) ? 1 : 0,
  );
  await expect(x.resumed).rejects.toThrow();
  expect(x.dispatch).not.toHaveBeenCalled();
});
it('keeps the workspace of a chat without a repository across the restart, and refuses a replaced one', async () => {
  const f = await ownedOrdinaryRuntimeFixture(cleanups);
  const driver = f.first.create();
  await driver.admitPreparedFirst(f.first.receipt.allocationOperationId, f.first.request);
  driver.close();
  f.reopenStorage();
  setDeviceShift(() => 1);
  const retained = f.workspaces.getOrdinaryWorkspace(f.first.reserved.id);
  const owner = new OrdinaryLocalWorkspaceOwner(
    f.workspaces,
    'ordinary',
    retainedLocalCodexRecoveryReservation(
      f.events.getSession(retained.conversationId)!,
      retained,
      retained.settings.binding,
    ),
  );
  const signal = new AbortController().signal;
  // Includes the credential proof, which digested the earlier device number.
  await expect(owner.revalidate(signal)).resolves.toBeUndefined();
  expect(f.workspaces.getOrdinaryWorkspace(retained.id)).toEqual(retained);
  renameSync(retained.directory, `${retained.directory}-before`);
  cpSync(`${retained.directory}-before`, retained.directory, { recursive: true });
  await expect(owner.revalidate(signal)).rejects.toThrow();
});
