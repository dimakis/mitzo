import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexNativeExecutionPolicy } from '../codex-native-execution-policy.js';
import { withPreparedRepositoryBarrierReadScope } from '../prepared-repository-barrier-read.js';
import { capturePreparedRepositoryReader } from '../local-repository-native-read.js';
import type { LocalRepositoryReadAuthority } from '../local-repository-read-access.js';
import { nativeReaderCarriedProofMs } from '../local-repository-native-reader.js';
import { FrozenHostCodexExecutable } from '../frozen-host-codex-executable.js';
import * as sandbox from '../sandboxed-command.js';

// Fencepost batching of the reader's physical owner proof: a helper's completed
// post-result proof also serves as the next sequential helper's pre-spawn proof.
// These tests pin that every other guarantee is unchanged: the synchronous fence
// and custody still run before every spawn, every result still needs its own
// post-result proof, and a distinct pre-read proof is never carried.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

type Reader = LocalRepositoryReadAuthority & { dispose(): Promise<void> };
type Fixture = {
  reader: Reader;
  root: string;
  source: string;
  events: string[];
  /** Synchronous-fence revocation, as an operator or lease revocation. */
  revoke(): void;
  /** Revocation only the asynchronous physical owner proof observes. */
  revokePhysical(): void;
  read(): Promise<unknown>;
  /** Holds the next spawned helper until released. */
  holdNextSpawn(): { entered: Promise<void>; release(): void };
};

async function withReader(
  action: (f: Fixture) => Promise<void>,
  options: { beforePhysicalRead?: () => Promise<void>; carryPhysicalProof?: true } = {
    carryPhysicalProof: true,
  },
  /** Runs inside the sandbox call, before beforeSpawnAsync (sandbox setup). */
  setup: () => void = () => {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-reader-batching-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'),
    source = join(root, 'codex'),
    workspace = join(root, 'workspace');
  await mkdir(home, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(source, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]), { mode: 0o755 });
  const executable = FrozenHostCodexExecutable.capture(source, home);
  const events: string[] = [];
  let live = true,
    physicalLive = true;
  const policy = codexNativeExecutionPolicy({
    bindingRevision: 'fixture',
    mode: 'agent',
    cwd: workspace,
    readableRoots: ['/'],
    writableRoots: [workspace],
    deniedRoots: [join(root, 'denied')],
    writeProtectedRoots: [],
  });
  const holds: Array<{ entered: () => void; released: Promise<void> }> = [];
  vi.spyOn(sandbox, 'executeSandboxedCommand').mockImplementation(async (input) => {
    setup();
    await input.beforeSpawnAsync?.();
    input.beforeSpawn?.();
    events.push('spawn');
    const hold = holds.shift();
    if (hold) {
      hold.entered();
      await hold.released;
    }
    const content = JSON.stringify({ rootPath: root, identity: { dev: '1', ino: '2' } });
    return {
      stdout: `{"content": ${JSON.stringify(content)}, "is_error": false}\n`,
      isError: false,
    } as Awaited<ReturnType<typeof sandbox.executeSandboxedCommand>>;
  });
  await withPreparedRepositoryBarrierReadScope(
    policy,
    'fixture',
    {
      signal: new AbortController().signal,
      selectedPolicy: () => policy,
      assertCurrentSync: () => {
        if (!live) throw Error('Original owner revoked');
        executable.assertCurrent();
      },
      revalidate: async () => {
        events.push('proof');
        if (!physicalLive) throw Error('Physical owner revoked');
      },
    },
    async (scope) => {
      const reader = await capturePreparedRepositoryReader(scope, {
        deadline: Date.now() + 15000,
        ...options,
      });
      try {
        events.length = 0;
        await action({
          reader,
          root,
          source,
          events,
          revoke: () => {
            live = false;
          },
          revokePhysical: () => {
            physicalLive = false;
          },
          read: () => reader.captureReadAnchor!(root),
          holdNextSpawn: () => {
            let entered!: () => void, release!: () => void;
            const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
            holds.push({ entered, released: new Promise<void>((resolve) => (release = resolve)) });
            return { entered: enteredPromise, release };
          },
        });
      } finally {
        await reader.dispose();
      }
    },
  );
}

const darwin = it.runIf(process.platform === 'darwin');

darwin('runs N+1 physical proofs for N sequential helpers, one before every spawn', async () => {
  await withReader(async (f) => {
    for (let index = 0; index < 3; index++) await f.read();
    // proof, spawn, proof (post-result of 1 = pre-spawn of 2), spawn, proof, spawn, proof
    expect(f.events).toEqual(['proof', 'spawn', 'proof', 'spawn', 'proof', 'spawn', 'proof']);
  });
});

darwin('refuses a synchronous revocation that lands mid-batch before the next spawn', async () => {
  await withReader(async (f) => {
    await f.read();
    f.revoke();
    await expect(f.read()).rejects.toThrow();
    expect(f.events.filter((event) => event === 'spawn')).toHaveLength(1);
  });
});

darwin(
  'refuses a physical-only revocation mid-batch at the helper post-result proof and never carries a failed proof',
  async () => {
    await withReader(async (f) => {
      await f.read();
      f.revokePhysical();
      // The carried proof lets this helper spawn, but its own post-result proof
      // fails, so no result is released.
      await expect(f.read()).rejects.toThrow();
      const spawned = f.events.filter((event) => event === 'spawn').length;
      expect(spawned).toBe(2);
      // No proof is carried out of that failure: the next helper runs its own
      // pre-spawn proof, which refuses it before any spawn.
      await expect(f.read()).rejects.toThrow();
      expect(f.events.filter((event) => event === 'spawn')).toHaveLength(spawned);
    });
  },
);

darwin.each(['rewritten', 'symlinked'] as const)(
  'refuses an owner path %s between batched helpers before the next spawn',
  async (kind) => {
    await withReader(async (f) => {
      await f.read();
      if (kind === 'rewritten')
        await writeFile(f.source, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 3, 2, 1]));
      else {
        const moved = join(f.root, 'codex-original');
        await writeFile(moved, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]), { mode: 0o755 });
        await rm(f.source);
        await symlink(moved, f.source);
      }
      await expect(f.read()).rejects.toThrow();
      expect(f.events.filter((event) => event === 'spawn')).toHaveLength(1);
    });
  },
);

darwin('never carries a proof for a reader that did not opt in', async () => {
  // Live tool, SDK and preparation readers: both proofs run for every helper.
  await withReader(async (f) => {
    await f.read();
    await f.read();
    expect(f.events).toEqual(['proof', 'spawn', 'proof', 'proof', 'spawn', 'proof']);
  }, {});
});

darwin('never carries a distinct pre-read proof', async () => {
  const beforePhysicalRead = vi.fn(async () => {});
  await withReader(
    async (f) => {
      beforePhysicalRead.mockClear();
      await f.read();
      await f.read();
      expect(beforePhysicalRead).toHaveBeenCalledTimes(2);
      expect(f.events).toEqual(['spawn', 'proof', 'spawn', 'proof']);
    },
    { beforePhysicalRead },
  );
});

darwin('refuses an opt-in combined with a distinct pre-read proof', async () => {
  await expect(
    withReader(async () => {}, {
      beforePhysicalRead: async () => {},
      carryPhysicalProof: true,
    }),
  ).rejects.toThrow();
});

darwin('does not carry a proof across concurrent helpers', async () => {
  await withReader(async (f) => {
    await f.read();
    f.events.length = 0;
    const hold = f.holdNextSpawn();
    const first = f.read();
    await hold.entered;
    // The first helper consumed the carried proof. The concurrent second helper
    // runs its own pre-spawn proof.
    const second = f.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    hold.release();
    await Promise.all([first, second]);
    // The second helper's post-result proof completed while the first was in
    // flight, so it was not carried. The first completed last, alone, so its
    // post-result proof carries to the next sequential helper.
    await f.read();
    expect(f.events).toEqual(['spawn', 'proof', 'spawn', 'proof', 'proof', 'spawn', 'proof']);
  });
});

darwin('runs a fresh pre-spawn proof once the carried proof is older than its bound', async () => {
  await withReader(async (f) => {
    await f.read();
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + nativeReaderCarriedProofMs + 1);
    await f.read();
    expect(f.events).toEqual(['proof', 'spawn', 'proof', 'proof', 'spawn', 'proof']);
  });
});

darwin('applies the age bound at spawn, after slow sandbox setup', async () => {
  // Fresh at helper entry, stale by the time setup reaches the spawn hook.
  let advance = false;
  const base = performance.now();
  await withReader(
    async (f) => {
      await f.read();
      vi.spyOn(performance, 'now').mockImplementation(() =>
        advance ? base + 3_600_000 : base + 1,
      );
      advance = false;
      f.events.length = 0;
      await f.read();
      expect(f.events).toEqual(['proof', 'spawn', 'proof']);
    },
    { carryPhysicalProof: true },
    () => {
      advance = true;
    },
  );
});
