import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import {
  invalidateWorkspaceChecks,
  registerWorkspaceMutationSource,
  reuseCredentialCheck,
  reuseWorkspaceCheck,
  withWorkspaceCheckScope,
} from '../workspace-check-scope.js';
import {
  newWorkspaceCheckTally,
  withWorkspaceCheckTally,
  workspaceCheckTallyFields,
} from '../workspace-check-tally.js';
import { RepositoryWorkspaces } from '../repository-workspaces.js';

// Capture the listener the scope module registers for human permission waits.
const permissionWait = vi.hoisted(() => ({ listener: undefined as (() => void) | undefined }));
vi.mock('@mitzo/harness', async (original) => ({
  ...(await original<typeof import('@mitzo/harness')>()),
  onPermissionWaitSettled: (listener: () => void) => {
    permissionWait.listener = listener;
    return () => {};
  },
}));

const record = { id: 'workspace', state: 'claimed', directory: '/task' };
const live = () => new AbortController().signal;
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function storeRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-check-scope-')));
  roots.push(root);
  return join(root, 'private');
}
const authorize = async () => ({ revision: 1, allowedBaseBranches: ['main'] });

it('voids reuse after a human permission wait settles inside the same request', async () => {
  const owner = {};
  const check = vi.fn(async () => {});
  expect(permissionWait.listener).toBeTypeOf('function');
  await withWorkspaceCheckScope(async () => {
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
    permissionWait.listener!();
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
  });
  expect(check).toHaveBeenCalledTimes(2);
});

it('voids reuse after a real RepositoryWorkspaces write and stops reading it once closed', async () => {
  const store = new RepositoryWorkspaces(storeRoot(), { authorize } as never);
  const owner = {};
  const check = vi.fn(async () => {});
  try {
    await withWorkspaceCheckScope(async () => {
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      expect(check).toHaveBeenCalledTimes(1);
      // Any row this store's own connection writes changes its total_changes().
      (store as unknown as { db: import('better-sqlite3').Database })['db']
        .prepare('INSERT INTO repository_workspaces(id,record,conversation_id) VALUES(?,?,?)')
        .run('probe', '{}', null);
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      expect(check).toHaveBeenCalledTimes(2);
    });
  } finally {
    store.close();
  }
  // A closed store is unregistered: checks keep working without reading it.
  await withWorkspaceCheckScope(() => reuseWorkspaceCheck(owner, '/task', record, live(), check));
  expect(check).toHaveBeenCalledTimes(3);
});

it('never registers a store whose construction failed', async () => {
  const failure = new Error('custody unavailable');
  vi.spyOn(
    RepositoryWorkspaces.prototype as unknown as { ordinaryWorkspaceProvider(): unknown },
    'ordinaryWorkspaceProvider',
  ).mockImplementationOnce(() => {
    throw failure;
  });
  expect(() => new RepositoryWorkspaces(storeRoot(), { authorize } as never)).toThrow(failure);
  // A reader left on the closed connection would throw from every scoped check.
  const check = vi.fn(async () => {});
  await withWorkspaceCheckScope(() => reuseWorkspaceCheck({}, '/task', record, live(), check));
  expect(check).toHaveBeenCalledOnce();
});

it('checks every time outside a request scope', async () => {
  const owner = {};
  const check = vi.fn(async () => {});
  await reuseWorkspaceCheck(owner, '/task', record, live(), check);
  await reuseWorkspaceCheck(owner, '/task', record, live(), check);
  expect(check).toHaveBeenCalledTimes(2);
});

it('reuses one successful check within a request and checks again in the next request', async () => {
  const owner = {};
  const check = vi.fn(async () => {});
  await withWorkspaceCheckScope(async () => {
    for (let i = 0; i < 5; i++) await reuseWorkspaceCheck(owner, '/task', record, live(), check);
  });
  expect(check).toHaveBeenCalledTimes(1);
  await withWorkspaceCheckScope(async () => {
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
  });
  expect(check).toHaveBeenCalledTimes(2);
});

it('never reuses after the request settles, even from a callback it registered', async () => {
  const owner = {};
  const check = vi.fn(async () => {});
  let later!: () => Promise<void>;
  await withWorkspaceCheckScope(async () => {
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
    later = () => reuseWorkspaceCheck(owner, '/task', record, live(), check);
  });
  await later();
  expect(check).toHaveBeenCalledTimes(2);
});

it('checks again for another owner, directory or workspace record', async () => {
  const owner = {};
  const check = vi.fn(async () => {});
  await withWorkspaceCheckScope(async () => {
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
    await reuseWorkspaceCheck({}, '/task', record, live(), check);
    await reuseWorkspaceCheck(owner, '/other', record, live(), check);
    await reuseWorkspaceCheck(owner, '/task', { ...record, state: 'retired' }, live(), check);
  });
  expect(check).toHaveBeenCalledTimes(4);
});

it('checks again after any registered workspace write or explicit invalidation', async () => {
  const owner = {};
  const check = vi.fn(async () => {});
  let writes = 0;
  const unregister = registerWorkspaceMutationSource(() => writes);
  try {
    await withWorkspaceCheckScope(async () => {
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      writes++;
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      invalidateWorkspaceChecks();
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
    });
  } finally {
    unregister();
  }
  expect(check).toHaveBeenCalledTimes(3);
});

it('does not retain a check during which the workspace was written', async () => {
  const owner = {};
  let writes = 0;
  const unregister = registerWorkspaceMutationSource(() => writes);
  const check = vi.fn(async () => {
    writes++;
  });
  try {
    await withWorkspaceCheckScope(async () => {
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
      await reuseWorkspaceCheck(owner, '/task', record, live(), check);
    });
  } finally {
    unregister();
  }
  expect(check).toHaveBeenCalledTimes(2);
});

it('never retains a failed check', async () => {
  const owner = {};
  const failure = new Error('topology changed');
  const check = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
  await withWorkspaceCheckScope(async () => {
    await expect(reuseWorkspaceCheck(owner, '/task', record, live(), check)).rejects.toBe(failure);
    await reuseWorkspaceCheck(owner, '/task', record, live(), check);
  });
  expect(check).toHaveBeenCalledTimes(2);
});

it('shares one in-flight check and lets each caller stop waiting on its own signal', async () => {
  const owner = {};
  let finish!: () => void;
  const check = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await withWorkspaceCheckScope(async () => {
    const first = reuseWorkspaceCheck(owner, '/task', record, live(), check);
    const waiter = new AbortController();
    const abandoned = reuseWorkspaceCheck(owner, '/task', record, waiter.signal, check);
    const second = reuseWorkspaceCheck(owner, '/task', record, live(), check);
    waiter.abort(new Error('caller cancelled'));
    await expect(abandoned).rejects.toThrow('caller cancelled');
    finish();
    await Promise.all([first, second]);
  });
  expect(check).toHaveBeenCalledOnce();
});

it("checks again itself when another caller's cancellation ended the shared check", async () => {
  const owner = {};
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
  await withWorkspaceCheckScope(async () => {
    const first = reuseWorkspaceCheck(owner, '/task', record, firstCaller.signal, check);
    const second = reuseWorkspaceCheck(owner, '/task', record, live(), check);
    firstCaller.abort(new Error('first caller closed'));
    await expect(first).rejects.toThrow('first caller closed');
    await second;
  });
  expect(check).toHaveBeenCalledTimes(2);
});

it('verifies a credential once per request and identity, and again after a wait or in the next request', async () => {
  const check = vi.fn(async () => {});
  const tally = newWorkspaceCheckTally();
  await withWorkspaceCheckTally(tally, () =>
    withWorkspaceCheckScope(async () => {
      await reuseCredentialCheck({ account: 'personal', executable: 1 }, live(), check);
      const reused = await reuseCredentialCheck(
        { account: 'personal', executable: 1 },
        live(),
        check,
      );
      expect(check).toHaveBeenCalledTimes(1);
      // A reuse counts once, and only when the caller accepts it.
      expect(tally.credentialChecksReused).toBe(0);
      expect(reused.accept()).toBe(true);
      expect(reused.accept()).toBe(true);
      expect(tally.credentialChecksReused).toBe(1);
      // A reuse the caller declines (stale by then) is never counted.
      const declined = await reuseCredentialCheck(
        { account: 'personal', executable: 1 },
        live(),
        check,
      );
      invalidateWorkspaceChecks();
      expect(declined.accept()).toBe(false);
      expect(tally.credentialChecksReused).toBe(1);
      // Another identity (for example a replaced executable) verifies itself.
      await reuseCredentialCheck({ account: 'personal', executable: 2 }, live(), check);
      expect(check).toHaveBeenCalledTimes(2);
      // A human permission wait can last minutes: verify again after it.
      permissionWait.listener!();
      await reuseCredentialCheck({ account: 'personal', executable: 1 }, live(), check);
      expect(check).toHaveBeenCalledTimes(3);
    }),
  );
  expect(workspaceCheckTallyFields(tally)).toMatchObject({
    credentialChecks: 3,
    credentialChecksReused: 1,
  });
  await withWorkspaceCheckScope(() =>
    reuseCredentialCheck({ account: 'personal', executable: 1 }, live(), check),
  );
  expect(check).toHaveBeenCalledTimes(4);
  // Outside a request scope every call verifies.
  await reuseCredentialCheck({ account: 'personal', executable: 1 }, live(), check);
  expect(check).toHaveBeenCalledTimes(5);
});

it('verifies a credential again once its result is older than the maximum age', async () => {
  const clock = { now: 0 };
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  const check = vi.fn(async () => {});
  await withWorkspaceCheckScope(async () => {
    await reuseCredentialCheck({ id: 1 }, live(), check, 5_000);
    clock.now = 5_000;
    await expect(reuseCredentialCheck({ id: 1 }, live(), check, 5_000)).resolves.toMatchObject({
      reused: true,
    });
    expect(check).toHaveBeenCalledTimes(1);
    clock.now = 5_001;
    await expect(reuseCredentialCheck({ id: 1 }, live(), check, 5_000)).resolves.toMatchObject({
      reused: false,
    });
    expect(check).toHaveBeenCalledTimes(2);
  });
});

it("reports a reused result's validity at the moment the caller asks", async () => {
  const clock = { now: 0 };
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  const check = vi.fn(async () => {});
  await withWorkspaceCheckScope(async () => {
    const own = await reuseCredentialCheck({ id: 3 }, live(), check, 5_000);
    const reused = await reuseCredentialCheck({ id: 3 }, live(), check, 5_000);
    expect(reused.reused).toBe(true);
    expect(reused.stillValid()).toBe(true);
    clock.now = 5_001;
    expect(reused.stillValid()).toBe(false);
    expect(own.stillValid()).toBe(true);
    clock.now = 0;
    invalidateWorkspaceChecks();
    expect(reused.stillValid()).toBe(false);
  });
});

it('does not reuse a shared check that outlived the age bound or was voided while waiting', async () => {
  const clock = { now: 0 };
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  const deferred = () => {
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    return { done, release };
  };
  for (const voidWhileWaiting of [
    () => {
      clock.now = 9_000; // a slow native check finishes long after the bound
    },
    () => {
      permissionWait.listener!(); // a human wait settled meanwhile
    },
  ]) {
    clock.now = 0;
    const first = deferred();
    const check = vi.fn().mockReturnValueOnce(first.done).mockResolvedValue(undefined);
    await withWorkspaceCheckScope(async () => {
      const owner = reuseCredentialCheck({ id: 2 }, live(), check, 5_000);
      clock.now = 4_999;
      const joined = reuseCredentialCheck({ id: 2 }, live(), check, 5_000);
      voidWhileWaiting();
      first.release();
      await expect(owner).resolves.toMatchObject({ reused: false });
      await expect(joined).resolves.toMatchObject({ reused: false });
    });
    expect(check).toHaveBeenCalledTimes(2);
  }
});

it('never reuses a failed credential verification and is not voided by workspace writes', async () => {
  let writes = 0;
  const unregister = registerWorkspaceMutationSource(() => writes);
  try {
    const check = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('signed out'))
      .mockResolvedValue(undefined);
    await withWorkspaceCheckScope(async () => {
      await expect(reuseCredentialCheck({ id: 1 }, live(), check)).rejects.toThrow('signed out');
      await reuseCredentialCheck({ id: 1 }, live(), check);
      writes++;
      await reuseCredentialCheck({ id: 1 }, live(), check);
    });
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    unregister();
  }
});
