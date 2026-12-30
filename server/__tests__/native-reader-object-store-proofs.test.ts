import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureLocalRepositoryReader } from '../local-repository-native-reader.js';
import type { LocalRepositoryReadAuthority } from '../local-repository-read-access.js';
import { FrozenHostCodexExecutable } from '../frozen-host-codex-executable.js';
import * as sandbox from '../sandboxed-command.js';

// The object-store capture no longer runs its own physical owner proof before
// private scratch setup: the helper transport's proof immediately before spawn
// covers it. These tests pin that every helper still has a fresh full proof
// (synchronous fence, physical owner proof, custody) before its spawn and its
// own post-result proof before any result is released, on every failure path.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

type Outcome = 'ok' | 'isError' | 'invalid' | 'throw';
type Reader = LocalRepositoryReadAuthority & { dispose(): Promise<void> };
type Fixture = {
  reader: Reader;
  root: string;
  source: string;
  events: string[];
  revoke(): void;
  revokePhysical(): void;
  capture(): Promise<unknown>;
  /** Runs inside the sandbox call after scratch setup, before the pre-spawn proof. */
  beforeProof(action: () => void | Promise<void>): void;
  /** Runs at the end of the next physical proof, after it passed. */
  duringProof(action: () => void | Promise<void>): void;
  /** Holds the next spawned helper until released. */
  holdNextSpawn(): { entered: Promise<void>; release(): void };
  outcome(next: Outcome): void;
};

const digest = 'a'.repeat(64);

async function withReader(action: (f: Fixture) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-reader-object-store-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'),
    source = join(root, 'codex'),
    workspace = join(root, 'workspace'),
    common = join(root, 'common');
  await mkdir(home, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(common, { mode: 0o700 });
  await writeFile(source, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]), { mode: 0o755 });
  const executable = FrozenHostCodexExecutable.capture(source, home);
  const events: string[] = [];
  let live = true,
    physicalLive = true,
    outcome: Outcome = 'ok';
  const before: Array<() => void | Promise<void>> = [],
    during: Array<() => void | Promise<void>> = [];
  const holds: Array<{ entered: () => void; released: Promise<void> }> = [];
  vi.spyOn(sandbox, 'executeSandboxedCommand').mockImplementation(async (input) => {
    for (const run of before.splice(0)) await run();
    await input.beforeSpawnAsync?.();
    input.beforeSpawn?.();
    events.push('spawn');
    const hold = holds.shift();
    if (hold) {
      hold.entered();
      await hold.released;
    }
    if (outcome === 'throw') throw Error('Helper failed');
    return {
      stdout:
        outcome === 'invalid' ? '{"files": "not-a-list"}' : JSON.stringify({ files: [], digest }),
      isError: outcome === 'isError',
    } as Awaited<ReturnType<typeof sandbox.executeSandboxedCommand>>;
  });
  // The reader's own guards, without an owner wrapper that adds fences of its
  // own around the physical proof (production owners do; that is extra depth).
  const reader = await captureLocalRepositoryReader(
    Object.freeze({
      readableRoots: Object.freeze(['/']),
      workspaceRoots: Object.freeze([workspace]),
      deniedRoots: Object.freeze([join(root, 'denied')]),
    }),
    new AbortController().signal,
    () => {
      if (!live) throw Error('Original owner revoked');
      executable.assertCurrent();
    },
    async () => {
      events.push('proof');
      if (!physicalLive) throw Error('Physical owner revoked');
      // Lands after the physical proof passed, before it returns.
      for (const run of during.splice(0)) await run();
    },
    { deadline: Date.now() + 15000 },
  );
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
      capture: () =>
        reader.capturePreparationObjectStore!(
          { rootPath: common, identity: { dev: '1', ino: '2' } },
          'sha1',
        ),
      duringProof: (run) => {
        during.push(run);
      },
      beforeProof: (run) => {
        before.push(run);
      },
      holdNextSpawn: () => {
        let entered!: () => void, release!: () => void;
        const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
        holds.push({ entered, released: new Promise<void>((resolve) => (release = resolve)) });
        return { entered: enteredPromise, release };
      },
      outcome: (next) => {
        outcome = next;
      },
    });
  } finally {
    await reader.dispose();
  }
}

const darwin = it.runIf(process.platform === 'darwin');
const spawns = (events: string[]) => events.filter((event) => event === 'spawn').length;

darwin('runs exactly one full owner proof before the helper spawn and one after', async () => {
  await withReader(async (f) => {
    await expect(f.capture()).resolves.toMatchObject({ digest });
    expect(f.events).toEqual(['proof', 'spawn', 'proof']);
  });
});

darwin('refuses a physical-only revocation landing after scratch setup, before spawn', async () => {
  await withReader(async (f) => {
    // The window the removed early proof used to cover: only the transport's
    // pre-spawn proof stands between it and the helper.
    f.beforeProof(() => f.revokePhysical());
    await expect(f.capture()).rejects.toThrow();
    expect(spawns(f.events)).toBe(0);
  });
});

darwin('refuses a synchronous revocation landing after scratch setup, before spawn', async () => {
  await withReader(async (f) => {
    f.beforeProof(() => f.revoke());
    await expect(f.capture()).rejects.toThrow();
    expect(spawns(f.events)).toBe(0);
  });
});

darwin.each(['rewritten', 'symlinked'] as const)(
  'refuses an owner executable %s after scratch setup, before spawn',
  async (kind) => {
    await withReader(async (f) => {
      f.beforeProof(async () => {
        if (kind === 'rewritten')
          await writeFile(f.source, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 3, 2, 1]));
        else {
          const moved = join(f.root, 'codex-original');
          await writeFile(moved, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]), { mode: 0o755 });
          await rm(f.source);
          await symlink(moved, f.source);
        }
      });
      await expect(f.capture()).rejects.toThrow();
      expect(spawns(f.events)).toBe(0);
    });
  },
);

darwin.each(['revoked', 'rewritten', 'symlinked'] as const)(
  'refuses an owner %s while the pre-spawn physical proof completes',
  async (kind) => {
    await withReader(async (f) => {
      // The physical proof itself passed; only the synchronous fence that
      // follows it (and the one immediately before spawn) can refuse.
      f.duringProof(async () => {
        if (kind === 'revoked') f.revoke();
        else if (kind === 'rewritten')
          await writeFile(f.source, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 3, 2, 1]));
        else {
          const moved = join(f.root, 'codex-original');
          await writeFile(moved, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]), { mode: 0o755 });
          await rm(f.source);
          await symlink(moved, f.source);
        }
      });
      await expect(f.capture()).rejects.toThrow();
      expect(f.events).toEqual(['proof']);
    });
  },
);

darwin('refuses a result after a physical-only revocation during the helper', async () => {
  await withReader(async (f) => {
    const hold = f.holdNextSpawn();
    const pending = f.capture();
    await hold.entered;
    f.revokePhysical();
    hold.release();
    await expect(pending).rejects.toThrow();
    expect(f.events).toEqual(['proof', 'spawn', 'proof']);
  });
});

darwin('refuses a result after a synchronous revocation during the helper', async () => {
  await withReader(async (f) => {
    const hold = f.holdNextSpawn();
    const pending = f.capture();
    await hold.entered;
    f.revoke();
    hold.release();
    await expect(pending).rejects.toThrow();
    // The post-result synchronous fence refuses before the physical proof runs.
    expect(f.events).toEqual(['proof', 'spawn']);
  });
});

darwin.each(['isError', 'invalid'] as const)(
  'still runs the post-result proof and releases nothing for an %s helper result',
  async (outcome) => {
    await withReader(async (f) => {
      f.outcome(outcome);
      await expect(f.capture()).rejects.toThrow();
      expect(f.events).toEqual(['proof', 'spawn', 'proof']);
    });
  },
);

darwin('releases nothing when the helper throws', async () => {
  await withReader(async (f) => {
    f.outcome('throw');
    await expect(f.capture()).rejects.toThrow();
    expect(f.events).toEqual(['proof', 'spawn']);
  });
});

darwin('releases nothing when the reader is cancelled during the helper', async () => {
  await withReader(async (f) => {
    const hold = f.holdNextSpawn();
    const pending = f.capture();
    await hold.entered;
    const disposed = f.reader.dispose();
    hold.release();
    await expect(pending).rejects.toThrow();
    await disposed;
    expect(f.events).toEqual(['proof', 'spawn']);
  });
});

darwin('gives each concurrent helper its own pre-spawn and post-result proof', async () => {
  await withReader(async (f) => {
    const first = f.holdNextSpawn(),
      second = f.holdNextSpawn();
    const pending = [f.capture(), f.capture()];
    await Promise.all([first.entered, second.entered]);
    // Interleaving may vary; each spawn must still follow its own proof.
    let proofs = 0,
      spawned = 0;
    for (const event of f.events)
      if (event === 'proof') proofs++;
      else expect(proofs).toBeGreaterThan(spawned++);
    expect([proofs, spawned]).toEqual([2, 2]);
    first.release();
    second.release();
    await Promise.all(pending);
    expect(f.events.filter((event) => event === 'proof')).toHaveLength(4);
  });
});
