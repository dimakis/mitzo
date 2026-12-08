import type { AccountBinding } from '@mitzo/protocol';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CodexConversationStore } from '../codex-conversation-store.js';
import {
  migrateRetainedRuntime,
  type RuntimeMigrationAdapters,
} from '../openshell-runtime-migration.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
const binding: AccountBinding = {
  accountLabel: 'Offline fixture',
  accountId: 'account',
  provider: 'codex',
  model: 'offline',
  profileRevision: 'v1',
};
function fixture(persistSource = true, owner: 'ordinary' | 'symposium' = 'ordinary') {
  const root = mkdtempSync(join(tmpdir(), 'migration-'));
  roots.push(root);
  const store = new CodexConversationStore(join(root, 'state.db'));
  store.create('chat', binding, root, null, owner);
  store.bindThread('chat', binding, 'same-thread');
  const source = {
    runtime: {
      sandboxName: 'old',
      sandboxId: 'old-id',
      workdir: '/sandbox/workspaces/mgmt',
      appServerCommand: '/sandbox/run-mitzo-app-server' as const,
      cli: 'openshell',
      workspace: 'default',
      gateway: 'g',
      gatewayInsecure: false,
    },
    route: { kind: 'api' as const, provider: 'bound-provider', model: 'offline' },
  };
  if (persistSource) store.setArtifactRuntime('chat', binding, source);
  const candidate = {
    ...source,
    runtime: { ...source.runtime, sandboxName: 'candidate', sandboxId: 'new-id' },
  };
  const adapters: RuntimeMigrationAdapters = {
    observe: vi.fn(async (runtime) => ({
      image: runtime.runtime.sandboxId === 'old-id' ? 'old-digest' : 'new-digest',
      policy: 'policy',
      resourceVersion: 'r1',
    })),
    quiescent: vi.fn(async () => {}),
    capture: vi.fn(async () => ({ path: join(root, 'archive'), digest: 'digest' })),
    create: vi.fn(async (name) => {
      candidate.runtime.sandboxName = name;
      return candidate;
    }),
    attest: vi.fn(async () => {}),
    restore: vi.fn(async () => {}),
    verifyRestored: vi.fn(async (_, identity) => {
      expect(identity.thread).toBe('same-thread');
      expect(identity.image).toBe('old-digest');
    }),
  };
  const input = {
    conversationId: 'chat',
    binding,
    store,
    source,
    targetImage: 'new-digest',
    targetPolicy: 'policy',
    supportedSourceImages: ['old-digest'],
    adapters,
  };
  return { store, source, candidate, adapters, input };
}
it('atomically switches only after attestation, strict origin restore and same-thread verification', async () => {
  const f = fixture();
  f.adapters.verifyRestored = vi.fn(async (_, identity) => {
    expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
    expect(identity.sandboxId).toBe('old-id');
  });
  expect(await migrateRetainedRuntime(f.input)).toEqual(f.candidate);
  expect(f.store.readRuntimeMigration('chat', binding)).toMatchObject({
    phase: 'committed',
    identity: { image: 'old-digest', sandboxId: 'old-id', thread: 'same-thread' },
    targetImage: 'new-digest',
  });
  expect(f.store.read('chat', binding).threadId).toBe('same-thread');
  expect(f.candidate.runtime.sandboxName).toMatch(/^mitzo-[a-f0-9]{12}$/);
});
it.each(['rejected', 'uncertain', 'candidate', 'later-phase'])(
  'repairs a legacy candidate name only for pre-create rejection: %s',
  async (variant) => {
    const f = fixture();
    f.adapters.create = vi.fn().mockRejectedValueOnce(new Error('create rejected'));
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('create rejected');
    const record = f.store.readRuntimeMigration('chat', binding)!;
    const legacy = {
      ...record,
      candidateName: 'mitzo-migrate-a3c37b00-fb91-4d00-8eeb-b53b04532cc6',
      failure:
        'Command failed: openshell sandbox create\nError: name exceeds\n  │ maximum length (50 > 19)"\n',
    };
    if (variant === 'uncertain') legacy.failure = 'connection closed';
    if (variant === 'candidate') legacy.candidate = f.candidate;
    if (variant === 'later-phase') legacy.resumePhase = 'candidate';
    // Load a historical record without weakening the normal immutable-origin API.
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(join(f.store.read('chat', binding).cwd, 'state.db'));
    db.prepare('UPDATE codex_runtime_migrations SET data=? WHERE conversation_id=?').run(
      JSON.stringify(legacy),
      'chat',
    );
    db.close();
    if (variant !== 'rejected') {
      await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('blocked; inspect');
      expect(f.store.readRuntimeMigration('chat', binding)?.candidateName).toBe(
        legacy.candidateName,
      );
      expect(f.adapters.create).toHaveBeenCalledTimes(1);
      return;
    }
    f.adapters.create = vi.fn(async (name) => {
      expect(name).toMatch(/^mitzo-[a-f0-9]{12}$/);
      const saved = f.store.readRuntimeMigration('chat', binding)!;
      expect(saved.candidateName).toBe(name);
      expect(saved.checkpoint).toEqual(record.checkpoint);
      expect(saved.identity).toEqual(record.identity);
      f.candidate.runtime.sandboxName = name;
      return f.candidate;
    });
    expect(await migrateRetainedRuntime(f.input)).toEqual(f.candidate);
    expect(f.store.read('chat', binding).threadId).toBe('same-thread');
  },
);
it.each(['capture', 'create', 'attest', 'restore', 'verifyRestored'] as const)(
  'retains original mapping and source when %s fails',
  async (step) => {
    const f = fixture();
    f.adapters[step] = vi.fn(async () => {
      throw new Error('injected failure');
    }) as never;
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('injected failure');
    expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
    expect(f.store.readRuntimeMigration('chat', binding)?.phase).toBe('blocked');
  },
);
it('recovers only the known maintenance-lock rejection before any checkpoint or candidate', async () => {
  const f = fixture();
  f.adapters.quiescent = vi
    .fn()
    .mockRejectedValueOnce(
      new Error(
        'Command failed: ssh checkpoint capture\ncheckpoint: unsupported provider state: .sqlite-maintenance.lock\n',
      ),
    )
    .mockResolvedValue(undefined);
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('.sqlite-maintenance.lock');
  expect(f.store.readRuntimeMigration('chat', binding)).toMatchObject({
    phase: 'blocked',
    resumePhase: 'observed',
    retryable: false,
  });
  expect(await migrateRetainedRuntime(f.input)).toEqual(f.candidate);
  expect(f.adapters.capture).toHaveBeenCalledTimes(1);
  expect(f.adapters.quiescent).toHaveBeenCalledTimes(3);
  expect(f.store.read('chat', binding).threadId).toBe('same-thread');
});
it.each(['other-file', 'checkpointed', 'candidate'])(
  'keeps the maintenance-lock recovery closed for %s',
  async (variant) => {
    const f = fixture();
    f.adapters.quiescent = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          `checkpoint: unsupported provider state: ${variant === 'other-file' ? 'other-file' : '.sqlite-maintenance.lock'}\n`,
        ),
      );
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('unsupported provider state');
    const record = f.store.readRuntimeMigration('chat', binding)!;
    if (variant !== 'other-file')
      f.store.advanceRuntimeMigration(
        'chat',
        binding,
        record.generation,
        variant === 'checkpointed'
          ? { checkpoint: { path: '/saved', digest: 'saved' } }
          : { candidate: f.candidate },
      );
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('blocked; inspect');
    expect(f.adapters.capture).not.toHaveBeenCalled();
    expect(f.adapters.create).not.toHaveBeenCalled();
  },
);
it('rejects unknown image, policy mismatch and changed account profile before capture', async () => {
  const f = fixture();
  await expect(migrateRetainedRuntime({ ...f.input, supportedSourceImages: [] })).rejects.toThrow(
    'supported contract',
  );
  await expect(migrateRetainedRuntime({ ...f.input, targetPolicy: 'other' })).rejects.toThrow(
    'supported contract',
  );
  await expect(
    migrateRetainedRuntime({ ...f.input, binding: { ...binding, profileRevision: 'other' } }),
  ).rejects.toThrow('binding');
  expect(f.adapters.capture).not.toHaveBeenCalled();
});
it('checks thread generation again before atomic switch', async () => {
  const f = fixture();
  f.adapters.verifyRestored = async () => {
    f.store.replaceThread(
      'chat',
      binding,
      'same-thread',
      'other-thread',
      'provider_transport_failure',
    );
  };
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('activity changed');
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
});
it('rejects active command and source writers without changing active ownership', async () => {
  const f = fixture();
  f.adapters.quiescent = async () => {
    throw new Error('writer active');
  };
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('writer active');
  expect(f.adapters.capture).not.toHaveBeenCalled();
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
});
it('returns committed candidate after restart without repeating migration', async () => {
  const f = fixture();
  await migrateRetainedRuntime(f.input);
  expect(await migrateRetainedRuntime({ ...f.input, source: f.candidate })).toEqual(f.candidate);
  expect(f.adapters.create).toHaveBeenCalledTimes(1);
});
it.each(['route', 'physical', 'workspace'] as const)(
  'rejects candidate %s drift before restore and switch',
  async (field) => {
    const f = fixture();
    const candidate = structuredClone(f.candidate);
    if (field === 'route') candidate.route.provider = 'other-account';
    if (field === 'physical') candidate.runtime.sandboxId = 'old-id';
    if (field === 'workspace') candidate.runtime.workspace = 'other-workspace';
    f.adapters.create = async (name) => {
      candidate.runtime.sandboxName = name;
      return candidate;
    };
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('candidate identity');
    expect(f.adapters.restore).not.toHaveBeenCalled();
    expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
  },
);

it('preserves immutable origin but allows normal thread rollover after committed migration', async () => {
  const f = fixture();
  await migrateRetainedRuntime(f.input);
  f.store.replaceThread(
    'chat',
    binding,
    'same-thread',
    'replacement',
    'provider_transport_failure',
  );
  expect(await migrateRetainedRuntime({ ...f.input, source: f.candidate })).toEqual(f.candidate);
  expect(f.store.readRuntimeMigration('chat', binding)?.identity.thread).toBe('same-thread');
});
it('rejects a competing source ownership mapping before commit', async () => {
  const f = fixture();
  f.adapters.verifyRestored = async () => {
    f.store.setArtifactRuntime('chat', binding, {
      ...f.source,
      runtime: { ...f.source.runtime, sandboxId: 'competing-id' },
    });
  };
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('ownership');
});
it('retries cancellation from its durable phase after backoff without another candidate', async () => {
  const f = fixture();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  f.adapters.verifyRestored = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
    .mockResolvedValue(undefined);
  try {
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('cancelled');
    expect(f.store.readRuntimeMigration('chat', binding)).toMatchObject({
      phase: 'blocked',
      resumePhase: 'restored',
      retryable: true,
    });
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('blocked');
    vi.mocked(Date.now).mockReturnValue(now + 60_001);
    expect(await migrateRetainedRuntime(f.input)).toEqual(f.candidate);
    expect(f.adapters.create).toHaveBeenCalledTimes(1);
    expect(f.adapters.restore).toHaveBeenCalledTimes(1);
    expect(f.adapters.quiescent).toHaveBeenCalledTimes(3);
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
});
it('fences stale generation writes and immutable origin replacement', async () => {
  const f = fixture();
  await migrateRetainedRuntime(f.input);
  const record = f.store.readRuntimeMigration('chat', binding)!;
  expect(() =>
    f.store.advanceRuntimeMigration('chat', binding, record.generation - 1, { phase: 'observed' }),
  ).toThrow('generation');
  expect(() =>
    f.store.advanceRuntimeMigration('chat', binding, record.generation, {
      identity: { ...record.identity, image: 'new-digest' },
    }),
  ).toThrow();
});

it('accepts volatile ensure metadata but fences the authoritative physical source', async () => {
  const f = fixture();
  f.store.setArtifactRuntime('chat', binding, {
    ...f.source,
    runtime: { ...f.source.runtime, created: true, resourceVersion: 'old' },
  });
  const observed = { ...f.source, runtime: { ...f.source.runtime, resourceVersion: 'new' } };
  expect(await migrateRetainedRuntime({ ...f.input, source: observed })).toEqual(f.candidate);
});
it('does not bypass actual policy validation on an already current image', async () => {
  const f = fixture();
  f.adapters.observe = async () => ({
    image: 'new-digest',
    policy: 'unreviewed',
    resourceVersion: 'r1',
  });
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('policy');
});
it('leaves subsequent candidate recreation to the ordinary strict checkpoint lifecycle', async () => {
  const f = fixture();
  await migrateRetainedRuntime(f.input);
  const recreated = {
    ...f.candidate,
    runtime: { ...f.candidate.runtime, sandboxId: 'recreated-id', created: true },
  };
  expect(await migrateRetainedRuntime({ ...f.input, source: recreated })).toEqual(recreated);
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.candidate);
  expect(f.store.readRuntimeMigration('chat', binding)?.candidate).toEqual(f.candidate);
});

it('recovers an uncertain candidate create with its precommitted name', async () => {
  const f = fixture();
  const names: string[] = [];
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  f.adapters.create = async (name) => {
    names.push(name);
    f.candidate.runtime.sandboxName = name;
    if (names.length === 1)
      throw Object.assign(new Error('create timed out after provision'), { name: 'TimeoutError' });
    return f.candidate;
  };
  try {
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('timed out');
    const persisted = f.store.readRuntimeMigration('chat', binding)!;
    expect(persisted).toMatchObject({ phase: 'blocked', resumePhase: 'checkpointed' });
    vi.mocked(Date.now).mockReturnValue(now + 60_001);
    await migrateRetainedRuntime(f.input);
    expect(names).toEqual([persisted.candidateName, persisted.candidateName]);
    expect(f.adapters.capture).toHaveBeenCalledTimes(1);
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
});
it('fences concurrent attempts so only one can commit candidate ownership', async () => {
  const f = fixture();
  let captured = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.adapters.capture = async () => {
    captured++;
    if (captured === 2) release();
    await gate;
    return { path: '/immutable/archive', digest: 'digest' };
  };
  const outcomes = await Promise.allSettled([
    migrateRetainedRuntime(f.input),
    migrateRetainedRuntime(f.input),
  ]);
  expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1);
  expect(f.store.readRuntimeMigration('chat', binding)?.phase).toBe('committed');
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.candidate);
  expect(f.adapters.create).toHaveBeenCalledTimes(1);
});

it('bootstraps a legacy mapping only from an authoritative ordinary provider thread and reviewed observed source', async () => {
  const f = fixture(false);
  await migrateRetainedRuntime(f.input);
  expect(f.store.readRuntimeMigration('chat', binding)).toMatchObject({
    bootstrappedSource: true,
    phase: 'committed',
    identity: { thread: 'same-thread', sandboxId: 'old-id' },
  });
  const other = fixture(false, 'symposium');
  await expect(migrateRetainedRuntime(other.input)).rejects.toThrow('ordinary ownership');
  expect(other.store.readArtifactRuntime('chat', binding)).toBeNull();
  expect(other.adapters.capture).not.toHaveBeenCalled();
});

it('preserves paused queued FIFO while migrating a verified idle source', async () => {
  const f = fixture();
  f.store.enqueue('chat', binding, { id: 'saved', prompt: 'private task' });
  f.store.pauseForRecovery('chat', binding);
  await migrateRetainedRuntime(f.input);
  expect(f.store.lifecycleQueue('chat', binding)).toMatchObject({
    queued: 1,
    running: 0,
    recovery: true,
  });
});

it('admits an actually current policy-verified runtime during ordinary provider fork recovery', async () => {
  const f = fixture();
  f.store.enqueue('chat', binding, { id: 'pending', prompt: 'continue' });
  f.store.pauseForRecovery('chat', binding, undefined, 'interrupted', 'fork');
  f.adapters.observe = vi.fn(async () => ({
    image: 'new-digest',
    policy: 'policy',
    resourceVersion: 'r1',
  }));
  expect(await migrateRetainedRuntime(f.input)).toEqual(f.source);
  expect(f.store.read('chat', binding).recoveryStrategy).toBe('fork');
  expect(f.adapters.observe).toHaveBeenCalledOnce();
  expect(f.adapters.capture).not.toHaveBeenCalled();
  expect(f.store.readRuntimeMigration('chat', binding)).toBeNull();
});
it('still blocks legacy-image fork recovery before checkpoint or candidate creation', async () => {
  const f = fixture();
  f.store.enqueue('chat', binding, { id: 'pending', prompt: 'continue' });
  f.store.pauseForRecovery('chat', binding, undefined, 'interrupted', 'fork');
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('resumable provider thread');
  expect(f.adapters.capture).not.toHaveBeenCalled();
  expect(f.adapters.create).not.toHaveBeenCalled();
});
it.each(['image', 'policy'] as const)(
  'reobserves terminal migration and rejects fresh current candidate %s drift',
  async (field) => {
    const f = fixture();
    await migrateRetainedRuntime(f.input);
    const original = f.store.readRuntimeMigration('chat', binding)!.identity;
    f.adapters.observe = vi.fn(async () => ({
      image: field === 'image' ? 'unexpected-digest' : 'new-digest',
      policy: field === 'policy' ? 'unexpected-policy' : 'policy',
      resourceVersion: 'r3',
    }));
    await expect(migrateRetainedRuntime({ ...f.input, source: f.candidate })).rejects.toThrow(
      'current candidate contract differs',
    );
    expect(f.store.readRuntimeMigration('chat', binding)!.identity).toEqual(original);
    expect(f.adapters.create).toHaveBeenCalledTimes(1);
  },
);
it('retains immutable effective policy origin, permits same-definition revision updates, and rejects provider identity drift', async () => {
  const f = fixture();
  const proof = {
    basePolicyHash: 'base-hash',
    effectivePolicyHash: 'effective-hash',
    providers: [
      {
        name: 'bound-provider',
        id: 'provider-id',
        type: 'reviewed-type',
        profileHash: 'profile-hash',
        resourceVersion: 6,
        source: 'user',
        scope: 'workspace',
      },
    ],
  };
  f.adapters.observe = vi.fn(async () => ({
    image: 'old-digest',
    policy: 'policy',
    resourceVersion: 'r1',
    policyAttestation: proof,
  }));
  f.adapters.attest = vi.fn(async () => structuredClone(proof));
  f.adapters.quiescent = vi.fn(async () => {
    throw new Error('source writer running');
  });
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('source writer running');
  const recorded = f.store.readRuntimeMigration('chat', binding)!;
  expect(recorded.sourcePolicyAttestation).toEqual(proof);
  expect(() =>
    f.store.advanceRuntimeMigration('chat', binding, recorded.generation, {
      sourcePolicyAttestation: undefined,
    }),
  ).toThrow('immutable origin');
  // Make this retry eligible without replacing immutable source/checkpoint metadata.
  f.store.advanceRuntimeMigration('chat', binding, recorded.generation, { retryNotBefore: 0 });
  f.adapters.quiescent = vi.fn(async () => {});
  f.adapters.observe = vi.fn(async () => ({
    image: 'old-digest',
    policy: 'policy',
    resourceVersion: 'r2',
    policyAttestation: { ...proof, providers: [{ ...proof.providers[0], resourceVersion: 7 }] },
  }));
  await migrateRetainedRuntime(f.input);
  expect(
    f.store.readRuntimeMigration('chat', binding)!.sourcePolicyAttestation?.providers[0]
      .resourceVersion,
  ).toBe(6);
  expect(f.store.readRuntimeMigration('chat', binding)!.candidatePolicyAttestation).toEqual(proof);
});
it('blocks source profile/provider authority drift on retry rather than relabeling existing checkpoint identity', async () => {
  const f = fixture();
  const proof = {
    basePolicyHash: 'base-hash',
    effectivePolicyHash: 'effective-hash',
    providers: [
      {
        name: 'bound-provider',
        id: 'provider-id',
        type: 'reviewed-type',
        profileHash: 'profile-hash',
        source: 'user',
        scope: 'workspace',
      },
    ],
  };
  f.adapters.observe = vi.fn(async () => ({
    image: 'old-digest',
    policy: 'policy',
    resourceVersion: 'r1',
    policyAttestation: proof,
  }));
  f.adapters.quiescent = vi.fn(async () => {
    throw new Error('source writer running');
  });
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('source writer running');
  const recorded = f.store.readRuntimeMigration('chat', binding)!;
  f.store.advanceRuntimeMigration('chat', binding, recorded.generation, { retryNotBefore: 0 });
  f.adapters.observe = vi.fn(async () => ({
    image: 'old-digest',
    policy: 'policy',
    resourceVersion: 'r2',
    policyAttestation: {
      ...proof,
      providers: [{ ...proof.providers[0], id: 'different-provider-id' }],
    },
  }));
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow(
    'source effective policy authority changed',
  );
  expect(f.store.readRuntimeMigration('chat', binding)!.identity).toEqual(recorded.identity);
  expect(f.adapters.create).not.toHaveBeenCalled();
});
it('rechecks candidate effective authority after native reattachment and blocks drift before commit', async () => {
  const f = fixture();
  const proof = { basePolicyHash: 'base', effectivePolicyHash: 'effective', providers: [] };
  f.adapters.observe = vi.fn(async () => ({
    image: 'old-digest',
    policy: 'policy',
    resourceVersion: 'r1',
    policyAttestation: proof,
  }));
  let calls = 0;
  f.adapters.attest = vi.fn(async () =>
    ++calls === 1 ? proof : { ...proof, effectivePolicyHash: 'changed' },
  );
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow(
    'final effective policy authority differs',
  );
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
  expect(f.store.readRuntimeMigration('chat', binding)!.identity.image).toBe('old-digest');
});

it.each(['capacity', 'validation'])(
  'source grant revocation during %s preserves origin and cannot commit inherited authority',
  async (phase) => {
    const f = fixture();
    let granted = true;
    const proof = () => ({
      basePolicyHash: 'policy',
      effectivePolicyHash: granted ? 'approved-gws' : 'revoked-gws',
      providers: [],
    });
    f.adapters.observe = vi.fn(async () => ({
      image: 'old-digest',
      policy: 'policy',
      resourceVersion: 'r1',
      policyAttestation: proof(),
    }));
    f.adapters.attest = vi.fn(async () => ({
      basePolicyHash: 'policy',
      effectivePolicyHash: 'approved-gws',
      providers: [],
    }));
    if (phase === 'capacity')
      f.adapters.capacity = vi.fn(async () => {
        granted = false;
        return {} as never;
      });
    else
      f.adapters.verifyRestored = vi.fn(async () => {
        granted = false;
      });
    await expect(migrateRetainedRuntime(f.input)).rejects.toThrow(
      'source effective policy authority changed',
    );
    expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
    expect(
      f.store.readRuntimeMigration('chat', binding)?.sourcePolicyAttestation?.effectivePolicyHash,
    ).toBe('approved-gws');
    if (phase === 'capacity') expect(f.adapters.create).not.toHaveBeenCalled();
    else expect(f.store.readRuntimeMigration('chat', binding)?.candidate).toEqual(f.candidate);
  },
);
it('synchronous pending-source-policy fence blocks ownership commit after final asynchronous observation', async () => {
  const f = fixture();
  f.adapters.beforeCommit = () => {
    throw new Error('source provider policy mutation is pending');
  };
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('mutation is pending');
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.source);
  expect(f.store.readRuntimeMigration('chat', binding)?.checkpoint?.digest).toBe('digest');
});

it('keeps committed migration history immutable across same-account model selection and reopen', async () => {
  const f = fixture();
  await migrateRetainedRuntime(f.input);
  const selected = { ...f.candidate, route: { ...f.candidate.route, model: 'offline-next' } };
  expect(await migrateRetainedRuntime({ ...f.input, source: selected })).toEqual(selected);
  f.store.setArtifactRuntime('chat', binding, selected);
  expect(await migrateRetainedRuntime({ ...f.input, source: selected })).toEqual(selected);
  expect(f.store.readRuntimeMigration('chat', binding)?.candidate?.route.model).toBe('offline');
  expect(f.adapters.create).toHaveBeenCalledTimes(1);
  expect(f.adapters.capture).toHaveBeenCalledTimes(1);
  expect(f.adapters.restore).toHaveBeenCalledTimes(1);
});
/** A committed migration to new-digest, then a later image rebuild retargets
 * the same conversation at rebuilt-digest. */
async function rebuiltTarget(supportCommittedTarget = true) {
  const f = fixture();
  await migrateRetainedRuntime(f.input);
  const committed = f.store.readRuntimeMigration('chat', binding)!;
  const first = structuredClone(f.candidate);
  const rebuilt = {
    ...first,
    runtime: { ...first.runtime, sandboxName: 'rebuilt', sandboxId: 'rebuilt-id' },
  };
  const images: Record<string, string> = {
    'old-id': 'old-digest',
    'new-id': 'new-digest',
    'recreated-id': 'new-digest',
    'rebuilt-id': 'rebuilt-digest',
  };
  f.adapters.observe = vi.fn(async (runtime) => ({
    image: images[runtime.runtime.sandboxId],
    policy: 'policy',
    resourceVersion: 'r2',
  }));
  f.adapters.create = vi.fn(async (name) => {
    rebuilt.runtime.sandboxName = name;
    return rebuilt;
  });
  f.adapters.verifyRestored = vi.fn(async (_, identity) => {
    expect(identity.image).toBe('new-digest');
    expect(identity.sandboxId).toBe('new-id');
  });
  const input = {
    ...f.input,
    source: first,
    targetImage: 'rebuilt-digest',
    supportedSourceImages: supportCommittedTarget ? ['old-digest', 'new-digest'] : ['old-digest'],
  };
  return { ...f, committed, first, rebuilt, input };
}
it('chains a committed migration to a rebuilt target and retains the original as history', async () => {
  const f = await rebuiltTarget();
  expect(await migrateRetainedRuntime(f.input)).toEqual(f.rebuilt);
  const record = f.store.readRuntimeMigration('chat', binding)!;
  expect(record).toMatchObject({
    phase: 'committed',
    targetImage: 'rebuilt-digest',
    source: f.first,
    candidate: f.rebuilt,
    identity: { image: 'new-digest', sandboxId: 'new-id', thread: 'same-thread' },
  });
  expect(record.generation).toBeGreaterThan(f.committed.generation);
  expect(record.previous).toEqual([f.committed]);
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.rebuilt);
  // Every sandbox in the chain stays protected as conversation-owned evidence.
  expect(
    f.store
      .listSandboxOwnership()
      .map((entry) => entry.physicalId)
      .sort(),
  ).toEqual(['new-id', 'new-id', 'old-id', 'rebuilt-id', 'rebuilt-id']);
  // A restart on the rebuilt target returns it without another migration.
  expect(await migrateRetainedRuntime({ ...f.input, source: f.rebuilt })).toEqual(f.rebuilt);
  expect(f.adapters.create).toHaveBeenCalledTimes(1);
});
it('chains after a same-account model selection rewrote the committed mapping', async () => {
  const f = await rebuiltTarget();
  // persistArtifactRuntime rewrites the mapping on later startups; the committed
  // candidate snapshot keeps the model it was created with.
  const selected = { ...f.first, route: { ...f.first.route, model: 'offline-next' } };
  f.store.setArtifactRuntime('chat', binding, selected);
  const rebuilt = { ...f.rebuilt, route: selected.route };
  f.adapters.create = vi.fn(async (name) => {
    rebuilt.runtime.sandboxName = name;
    return rebuilt;
  });
  expect(await migrateRetainedRuntime({ ...f.input, source: selected })).toEqual(rebuilt);
  const record = f.store.readRuntimeMigration('chat', binding)!;
  expect(record).toMatchObject({ phase: 'committed', source: selected, candidate: rebuilt });
  expect(record.previous).toEqual([f.committed]);
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(rebuilt);
});
it('chains after the ordinary lifecycle recreated the committed candidate under its name', async () => {
  const f = await rebuiltTarget();
  const recreated = {
    ...f.first,
    runtime: { ...f.first.runtime, sandboxId: 'recreated-id', resourceVersion: 'r9' },
  };
  f.store.setArtifactRuntime('chat', binding, recreated);
  f.adapters.verifyRestored = vi.fn(async (_, identity) => {
    expect(identity.sandboxId).toBe('recreated-id');
  });
  expect(await migrateRetainedRuntime({ ...f.input, source: recreated })).toEqual(f.rebuilt);
  expect(f.store.readRuntimeMigration('chat', binding)).toMatchObject({
    phase: 'committed',
    source: recreated,
    identity: { sandboxId: 'recreated-id', image: 'new-digest' },
  });
});
it.each(['provider', 'workspace', 'sandbox'] as const)(
  'refuses a chain whose authoritative mapping changed %s authority after commit',
  async (field) => {
    const f = await rebuiltTarget();
    const drifted = structuredClone(f.first);
    if (field === 'provider') drifted.route.provider = 'other-provider';
    if (field === 'workspace') drifted.runtime.workspace = 'other-workspace';
    if (field === 'sandbox') drifted.runtime.sandboxName = 'other-sandbox';
    f.store.setArtifactRuntime('chat', binding, drifted);
    await expect(migrateRetainedRuntime({ ...f.input, source: drifted })).rejects.toThrow();
    expect(f.store.readRuntimeMigration('chat', binding)).toEqual(f.committed);
    expect(f.adapters.create).not.toHaveBeenCalled();
  },
);
it('refuses to chain from a committed target image that is not a reviewed source', async () => {
  const f = await rebuiltTarget(false);
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow(
    'not a reviewed supported contract',
  );
  expect(f.store.readRuntimeMigration('chat', binding)).toEqual(f.committed);
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.first);
  expect(f.adapters.create).not.toHaveBeenCalled();
});
it('retries an interrupted chain from its durable phase with the original history intact', async () => {
  const f = await rebuiltTarget();
  const create = f.adapters.create;
  f.adapters.create = vi.fn().mockRejectedValueOnce(new Error('connection closed'));
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('connection closed');
  const interrupted = f.store.readRuntimeMigration('chat', binding)!;
  expect(interrupted.phase).not.toBe('committed');
  expect(interrupted.previous).toEqual([f.committed]);
  expect(f.store.readArtifactRuntime('chat', binding)).toEqual(f.first);
  // Durable retry backoff is part of the existing contract.
  const Database = (await import('better-sqlite3')).default;
  const db = new Database(join(f.store.read('chat', binding).cwd, 'state.db'));
  db.prepare('UPDATE codex_runtime_migrations SET data=? WHERE conversation_id=?').run(
    JSON.stringify({ ...interrupted, retryNotBefore: 0 }),
    'chat',
  );
  db.close();
  f.adapters.create = create;
  expect(await migrateRetainedRuntime(f.input)).toEqual(f.rebuilt);
  expect(f.store.readRuntimeMigration('chat', binding)?.previous).toEqual([f.committed]);
});
it('refuses a chain that starts from anything but the committed candidate', async () => {
  const f = await rebuiltTarget();
  await expect(migrateRetainedRuntime({ ...f.input, source: f.source })).rejects.toThrow(
    'committed routing changed',
  );
  expect(f.store.readRuntimeMigration('chat', binding)).toEqual(f.committed);
  expect(f.adapters.create).not.toHaveBeenCalled();
});
it('keeps refusing a changed target for an uncommitted migration', async () => {
  const f = fixture();
  f.adapters.create = vi.fn().mockRejectedValueOnce(new Error('create interrupted'));
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('create interrupted');
  await expect(
    migrateRetainedRuntime({ ...f.input, targetImage: 'rebuilt-digest' }),
  ).rejects.toThrow('Retained migration target changed');
});
it('fences chained migration history against replacement', async () => {
  const f = await rebuiltTarget();
  f.adapters.create = vi.fn().mockRejectedValueOnce(new Error('create interrupted'));
  await expect(migrateRetainedRuntime(f.input)).rejects.toThrow('create interrupted');
  const interrupted = f.store.readRuntimeMigration('chat', binding)!;
  expect(() =>
    f.store.advanceRuntimeMigration('chat', binding, interrupted.generation, { previous: [] }),
  ).toThrow('immutable origin');
  expect(f.store.readRuntimeMigration('chat', binding)).toEqual(interrupted);
});
it.each(['provider', 'kind', 'providerId', 'providerType', 'grantId'])(
  'still rejects committed routing authority drift in %s during model selection',
  async (field) => {
    const f = fixture();
    await migrateRetainedRuntime(f.input);
    const selected = {
      ...f.candidate,
      route: { ...f.candidate.route, model: 'offline-next', [field]: 'different' },
    };
    await expect(migrateRetainedRuntime({ ...f.input, source: selected })).rejects.toThrow(
      'committed routing changed',
    );
    expect(f.adapters.create).toHaveBeenCalledTimes(1);
  },
);
