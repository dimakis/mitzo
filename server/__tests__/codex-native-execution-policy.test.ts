import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  codexNativeExecutionPolicy,
  codexNativePermissionProfiles,
  assertNativeExecutionRefresh,
  assertNativeExecutionCurrent,
} from '../codex-native-execution-policy.js';
import { codexThreadOptions, codexTurnStartParams } from '../codex-ordinary-packet.js';
import { codexRuntimeOverrides } from '../codex-runtime-policy.js';

const input = {
  bindingRevision: 'selected-account-and-permission-v1',
  mode: 'agent' as const,
  cwd: '/workspace/one',
  readableRoots: ['/'],
  writableRoots: ['/workspace/one'],
  deniedRoots: ['/private/provider-auth'],
  writeProtectedRoots: ['/operator/runtime'],
};

it('keeps an admitted command current when another runtime adds redundant protection entries', () => {
  const initial = codexNativeExecutionPolicy(input);
  const next = codexNativeExecutionPolicy({
    ...input,
    deniedRoots: [...input.deniedRoots, '/private/provider-auth/another-chat'],
  });
  expect(next.policyRevision).not.toBe(initial.policyRevision);
  expect(() => assertNativeExecutionCurrent(initial, next)).not.toThrow();
  expect(() => assertNativeExecutionRefresh(initial, next)).not.toThrow();
  expect(() => assertNativeExecutionCurrent(next, initial)).not.toThrow();
  expect(() => assertNativeExecutionRefresh(next, initial)).not.toThrow();
});

it.each(['agent', 'auto'] as const)(
  'retains %s positive read-rule changes across implicit native temporary writes',
  (mode) => {
    const initial = codexNativeExecutionPolicy({
      ...input,
      mode,
      writeProtectedRoots: ['/private'],
    });
    const next = codexNativeExecutionPolicy({
      ...input,
      mode,
      writeProtectedRoots: ['/private', '/private/tmp/new-runtime'],
    });
    expect(() => assertNativeExecutionCurrent(initial, next)).toThrow(
      'Native execution policy changed',
    );
    expect(() => assertNativeExecutionRefresh(initial, next)).toThrow(
      'Native execution policy changed',
    );
    expect(() => assertNativeExecutionCurrent(next, initial)).toThrow(
      'Native execution policy changed',
    );
    expect(() => assertNativeExecutionRefresh(next, initial)).toThrow(
      'Native execution policy changed',
    );
  },
);

it.each(['profileRevision', 'policyRevision'] as const)(
  'rejects a substituted %s rather than treating it as redundant discovery',
  (field) => {
    const initial = codexNativeExecutionPolicy(input);
    const forged = Object.freeze({ ...initial, [field]: '0'.repeat(64) });
    expect(() => assertNativeExecutionCurrent(initial, forged)).toThrow(
      'Native execution policy changed',
    );
    expect(() => assertNativeExecutionRefresh(initial, forged)).toThrow(
      'Native execution policy changed',
    );
  },
);

it.each([
  { deniedRoots: [...input.deniedRoots, '/new-private'] },
  { deniedRoots: ['/private/provider-auth/child'] },
  { deniedRoots: [...input.deniedRoots, '/private/provider-auth-sibling'] },
  { deniedRoots: [] },
  { writeProtectedRoots: [...input.writeProtectedRoots, '/new-runtime'] },
  { writeProtectedRoots: [] },
  { mode: 'auto' as const },
  { bindingRevision: 'replacement-account' },
  { readableRoots: ['/workspace/one'] },
  { cwd: '/workspace/two', writableRoots: ['/workspace/two'] },
])('retains the command fence for a real scope change: %j', (change) => {
  const initial = codexNativeExecutionPolicy(input);
  // An empty protection list is malformed at composition and must also fail closed.
  if (change.deniedRoots?.length === 0) {
    expect(() => codexNativeExecutionPolicy({ ...input, ...change })).toThrow();
    return;
  }
  const next = codexNativeExecutionPolicy({ ...input, ...change });
  try {
    assertNativeExecutionCurrent(initial, next);
    throw Error('changed authority was accepted');
  } catch (error) {
    expect(error).toMatchObject({ code: 'native_policy_changed' });
    expect((error as Error).message).not.toContain('/new-private');
  }
});

describe('native Mac execution permission profile', () => {
  it('allows Auto networking at both native boundaries while Agent requires approval', () => {
    const agent = codexNativeExecutionPolicy(input);
    const auto = codexNativeExecutionPolicy({ ...input, mode: 'auto' });
    const profiles = codexNativePermissionProfiles(auto).permissions;
    expect(auto.networkAccess).toBe('enabled');
    expect(agent.networkAccess).toBe('restricted');
    expect(auto.permissions).toBe('mitzo-native-auto');
    expect(profiles['mitzo-native-auto'].filesystem).toEqual(
      profiles['mitzo-native-agent'].filesystem,
    );
    expect(profiles['mitzo-native-agent'].network.enabled).toBe(false);
    expect(() => assertNativeExecutionRefresh(agent, auto)).not.toThrow();
    expect(
      codexThreadOptions({
        model: 'offline',
        modelProvider: 'openai',
        cwd: '/ignored',
        runtimeConfig: {},
        webSearch: 'disabled',
        systemPrompt: '',
        nativeExecution: auto,
      }),
    ).toMatchObject({
      permissions: 'mitzo-native-auto',
      approvalsReviewer: 'user',
      approvalPolicy: 'on-request',
    });
    expect(
      codexTurnStartParams({
        threadId: 't',
        commandId: 'c',
        model: 'offline',
        prompt: 'run',
        additionalContext: {},
        modelImages: true,
        nativeExecution: agent,
      }),
    ).toMatchObject({
      permissions: 'mitzo-native-agent',
      approvalsReviewer: 'user',
      approvalPolicy: 'on-request',
    });
  });
  it('permits ordinary scratch writes only in the agent profile while retaining credential denials', () => {
    const profiles = codexNativePermissionProfiles(codexNativeExecutionPolicy(input)).permissions;
    for (const root of [':tmpdir', ':slash_tmp']) {
      expect(profiles['mitzo-native-agent'].filesystem[root]).toBe('write');
      expect(profiles['mitzo-native-ask'].filesystem[root]).toBe('read');
    }
    for (const profile of Object.values(profiles))
      expect(profile.filesystem['/private/provider-auth{,/**}']).toBe('deny');
  });
  it.each(['ask', 'agent', 'auto'] as const)(
    'preserves narrow read ceilings in the compiled %s profile',
    (mode) => {
      const policy = codexNativeExecutionPolicy({
        ...input,
        mode,
        readableRoots: ['/workspace/one'],
      });
      expect(policy.temporaryAccess).toBeUndefined();
      for (const profile of Object.values(codexNativePermissionProfiles(policy).permissions)) {
        expect(profile.filesystem).not.toHaveProperty(':tmpdir');
        expect(profile.filesystem).not.toHaveProperty(':slash_tmp');
      }
    },
  );
  it('rejects generic read exceptions within a credential deny, including canonical aliases', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'mitzo-policy-alias-'));
    try {
      const denied = join(temporary, 'credentials');
      const nested = join(denied, 'nested');
      mkdirSync(nested, { recursive: true });
      const alias = join(temporary, 'alias');
      symlinkSync(nested, alias);
      for (const path of [denied, nested, alias]) {
        expect(() =>
          codexNativeExecutionPolicy({
            ...input,
            deniedRoots: [denied],
            readableRoots: ['/', path],
          }),
        ).toThrow('Native read scope exposes protected storage');
        expect(() =>
          codexNativeExecutionPolicy({
            ...input,
            deniedRoots: [denied],
            writeProtectedRoots: [path],
          }),
        ).toThrow('Native read scope exposes protected storage');
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
  it.each(['readableRoots', 'writeProtectedRoots'] as const)(
    'refuses literal positive-map metacharacters in %s rather than widening their parent',
    (field) => {
      const root = mkdtempSync(join(tmpdir(), 'mitzo-native-literal-'));
      try {
        const literal = join(root, '**');
        mkdirSync(literal);
        const alias = join(root, 'alias');
        symlinkSync(literal, alias);
        for (const path of [literal, alias]) {
          expect(() =>
            codexNativeExecutionPolicy({
              ...input,
              [field]: [path],
            }),
          ).toThrow('Native positive filesystem path requires unsupported literal encoding');
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('retains literal workspace paths through the special runtime roots array', () => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-native-workspace-literal-'));
    try {
      const workspace = join(root, '**');
      mkdirSync(workspace);
      const policy = codexNativeExecutionPolicy({
        ...input,
        cwd: workspace,
        writableRoots: [workspace],
      });
      expect(policy.workspaceRoots).toEqual([realpathSync(workspace)]);
      const native = codexThreadOptions({
        model: 'fixture',
        modelProvider: 'openai',
        cwd: '/old',
        runtimeConfig: {},
        webSearch: 'disabled',
        systemPrompt: '',
        nativeExecution: policy,
      });
      if (!('runtimeWorkspaceRoots' in native)) throw Error('Expected native execution options');
      expect(native.runtimeWorkspaceRoots).toEqual([realpathSync(workspace)]);
      expect(
        codexNativePermissionProfiles(policy).permissions['mitzo-native-agent'].filesystem,
      ).not.toHaveProperty(workspace);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves a narrower readable ceiling without making outside authority files readable', () => {
    const policy = codexNativeExecutionPolicy({
      ...input,
      readableRoots: ['/workspace/one', '/usr'],
      writeProtectedRoots: ['/operator/runtime', '/usr/trusted'],
    });
    const profiles = codexNativePermissionProfiles(policy).permissions;
    for (const profile of Object.values(profiles)) {
      expect(profile.filesystem).not.toHaveProperty('/operator/runtime');
      expect(profile.filesystem).toMatchObject({
        '/workspace/one': 'read',
        '/usr': 'read',
        '/usr/trusted': 'read',
      });
    }
    expect(policy.writeProtectedRoots).toContain('/operator/runtime');
  });
  it('grants native Git metadata writes inside runtime workspaces while Ask remains read only', () => {
    const profiles = codexNativePermissionProfiles(codexNativeExecutionPolicy(input)).permissions;
    expect(profiles['mitzo-native-agent'].filesystem[':workspace_roots']).toEqual({
      '.': 'write',
      '.git': 'write',
    });
    expect(profiles['mitzo-native-ask'].filesystem[':workspace_roots']).toBe('read');
    expect(profiles['mitzo-native-agent'].filesystem['/private/provider-auth{,/**}']).toBe('deny');
  });

  it('compiles real native profiles with fixed credential deny globs and dynamic workspace roots', () => {
    const policy = codexNativeExecutionPolicy(input);
    expect(policy).toMatchObject({
      version: 'native-mac-permissions-v1',
      bindingRevision: input.bindingRevision,
      enforcement: 'configured',
      scopeKind: 'base-profile',
      grantState: 'upstream-owned',
      readableRoots: ['/'],
      writableRoots: ['/workspace/one'],
      networkAccess: 'restricted',
      approvalPolicy: 'on-request',
      reviewer: 'user',
    });
    expect(codexNativePermissionProfiles(policy)).toEqual({
      default_permissions: 'mitzo-native-agent',
      permissions: {
        'mitzo-native-ask': {
          filesystem: {
            '/': 'read',
            ':workspace_roots': 'read',
            ':tmpdir': 'read',
            ':slash_tmp': 'read',
            '/operator/runtime': 'read',
            '/private/provider-auth': 'deny',
            '/private/provider-auth{,/**}': 'deny',
          },
          network: { enabled: false },
        },
        'mitzo-native-agent': {
          filesystem: {
            '/': 'read',
            ':workspace_roots': { '.': 'write', '.git': 'write' },
            ':tmpdir': 'write',
            ':slash_tmp': 'write',
            '/operator/runtime': 'read',
            '/private/provider-auth': 'deny',
            '/private/provider-auth{,/**}': 'deny',
          },
          network: { enabled: false },
        },
        'mitzo-native-auto': {
          filesystem: {
            '/': 'read',
            ':workspace_roots': { '.': 'write', '.git': 'write' },
            ':tmpdir': 'write',
            ':slash_tmp': 'write',
            '/operator/runtime': 'read',
            '/private/provider-auth': 'deny',
            '/private/provider-auth{,/**}': 'deny',
          },
          network: { enabled: true },
        },
      },
    });
    expect(codexRuntimeOverrides({}, undefined, policy)).toMatchObject({
      'features.shell_tool': true,
      'features.unified_exec': true,
      'features.exec_permission_approvals': true,
      'features.request_permissions_tool': true,
      'features.shell_zsh_fork': false,
      'features.apps': false,
      'features.multi_agent': false,
    });
  });

  it('escapes credential path metacharacters before compiling the fixed subtree deny glob', () => {
    const path = '/credential[*]?{literal}\\name';
    const profile = codexNativePermissionProfiles(
      codexNativeExecutionPolicy({ ...input, deniedRoots: [path] }),
    );
    expect(profile.permissions['mitzo-native-agent'].filesystem).toHaveProperty(
      '/credential\\[\\*\\]\\?\\{literal\\}\\\\name{,/**}',
      'deny',
    );
  });

  it('uses named permissions at both native boundaries without a stale sandbox policy', () => {
    const policy = codexNativeExecutionPolicy(input);
    const thread = codexThreadOptions({
      model: 'offline',
      modelProvider: 'openai',
      cwd: '/ignored',
      runtimeConfig: {},
      webSearch: 'disabled',
      systemPrompt: '',
      nativeExecution: policy,
    });
    expect(thread).toMatchObject({
      cwd: policy.cwd,
      permissions: 'mitzo-native-agent',
      runtimeWorkspaceRoots: ['/workspace/one'],
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    });
    expect(thread).not.toHaveProperty('sandbox');
    const turn = codexTurnStartParams({
      threadId: 't',
      commandId: 'c',
      model: 'offline',
      prompt: 'Run',
      additionalContext: {},
      modelImages: true,
      sandboxPolicy: { type: 'readOnly' },
      nativeExecution: policy,
    });
    expect(turn).toMatchObject({
      cwd: policy.cwd,
      permissions: 'mitzo-native-agent',
      runtimeWorkspaceRoots: ['/workspace/one'],
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    });
    expect(turn).not.toHaveProperty('sandboxPolicy');
  });

  it('keeps Ask read-only and makes unavailable automatic review explicit', () => {
    const policy = codexNativeExecutionPolicy({ ...input, mode: 'ask' });
    expect(policy.permissions).toBe('mitzo-native-ask');
    expect(policy.writableRoots).toEqual([]);
    expect(policy.reviewer).toBe('user');
    expect(policy.reviewerAvailability).toBe('unqualified');
  });

  it('preserves a narrower selected read scope rather than inferring root reads from Agent mode', () => {
    const policy = codexNativeExecutionPolicy({
      ...input,
      readableRoots: ['/workspace/one', '/usr'],
    });
    expect(policy.readableRoots).toEqual(['/usr', '/workspace/one']);
    expect(
      codexNativePermissionProfiles(policy).permissions['mitzo-native-agent'].filesystem,
    ).not.toHaveProperty('/');
  });

  it('allows a safe-point workspace transition but rejects changed binding or credential fences', () => {
    const first = codexNativeExecutionPolicy(input);
    const next = codexNativeExecutionPolicy({
      ...input,
      cwd: '/workspace/two',
      writableRoots: ['/workspace/two'],
    });
    expect(() => assertNativeExecutionRefresh(first, next)).not.toThrow();
    expect(next.policyRevision).not.toBe(first.policyRevision);
    for (const changed of [
      { bindingRevision: 'other-account' },
      { deniedRoots: ['/new-auth'] },
      { readableRoots: ['/workspace'] },
      { writeProtectedRoots: [] },
    ])
      expect(() =>
        assertNativeExecutionRefresh(first, codexNativeExecutionPolicy({ ...input, ...changed })),
      ).toThrow('Native execution policy changed');
  });

  it('fails closed for absent credential fences, relative roots and private workspaces', () => {
    for (const changed of [
      { deniedRoots: [] },
      { cwd: 'relative' },
      { writableRoots: ['relative'] },
      { cwd: '/private/provider-auth/task', writableRoots: ['/private/provider-auth/task'] },
      { cwd: '/operator/runtime', writableRoots: ['/operator/runtime'] },
    ])
      expect(() => codexNativeExecutionPolicy({ ...input, ...changed })).toThrow();
  });
});
