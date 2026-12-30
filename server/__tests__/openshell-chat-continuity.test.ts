import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { SUPPORTED_CODEX_CLI_VERSION } from '../codex-app-server-client.js';
import { login, authenticateToken, revokeAuthSession } from '../auth.js';
import { ordinaryOpenShellCodexTarget } from '../ordinary-openshell-codex-route.js';
import { ordinaryOpenShellCodexContinuationTarget } from '../openshell-chat-continuity.js';
import { openShellPhysicalCustodyFingerprint } from '../openshell-codex-custody.js';
import type { ArtifactRuntime } from '../codex-conversation-store.js';
import type { OpenShellRuntimeConfig } from '../openshell-runtime.js';

const config: OpenShellRuntimeConfig = {
  cli: '/offline/openshell',
  image: 'image-a',
  policy: '/releases/a/policy',
  seed: '/releases/a/seed',
  workspace: 'work',
  gateway: 'gateway',
  gatewayEndpoint: 'https://gateway.test',
  gatewayInsecure: false,
  workdir: '/sandbox/workspaces/task',
  serviceProviders: [],
  grantableServiceProviders: [],
  createDetached: true,
  sandboxIdLength: 13,
  webSearch: 'disabled',
};
const target = (runtimeContractRevision = 'release-a', selected = config) =>
  ordinaryOpenShellCodexTarget({
    targetId: 'sandbox',
    runtimeContractRevision,
    config: selected,
    openaiApi: 'enabled',
  });
function fixture() {
  const account = {
    accountId: 'work',
    accountLabel: 'Work',
    provider: 'openai' as const,
    profileRevision: 'account-r1',
    model: 'offline',
  };
  const binding = {
    version: 2 as const,
    account: {
      accountId: account.accountId,
      provider: account.provider,
      profileRevision: account.profileRevision,
    },
    harness: { implementation: 'codex' as const },
    execution: {
      location: 'openshell' as const,
      targetId: 'sandbox',
      targetRevision: 'legacy-release-fingerprint',
    },
  };
  const artifact: ArtifactRuntime = {
    route: { kind: 'api', provider: 'work-provider', model: 'offline' },
    runtime: {
      sandboxName: 'original-sandbox',
      sandboxId: 'original-physical-id',
      cli: config.cli,
      workspace: config.workspace,
      gateway: config.gateway,
      gatewayEndpoint: config.gatewayEndpoint,
      gatewayInsecure: config.gatewayInsecure,
      workdir: config.workdir,
      appServerCommand: '/sandbox/run-mitzo-app-server',
    },
  };
  const custody = {
    version: 1 as const,
    authSessionId: 'original-login',
    binding,
    workspace: { workspaceId: 'repo', cwd: config.workdir },
    physicalIdentitySha256: openShellPhysicalCustodyFingerprint(artifact),
  };
  return {
    account,
    binding,
    artifact,
    custody,
    target: target('release-b'),
    config,
    authSessionId: 'original-login',
  };
}
describe('OpenShell chat continuity across upgrades (offline)', () => {
  it('keeps the chat target stable when deployed code, release paths, image or seed changes', () => {
    expect(
      target('release-b', {
        ...config,
        image: 'image-b',
        policy: '/releases/b/policy',
        seed: '/releases/b/seed',
        seedStackManifest: { revision: 'b' },
      }),
    ).toEqual(target());
  });
  it.each(['gateway', 'workspace', 'gatewayEndpoint', 'workdir', 'cli'] as const)(
    'separates a different %s namespace',
    (key) => {
      expect(target('release-a', { ...config, [key]: 'different' })).not.toEqual(target());
    },
  );
  it('qualifies a legacy saved binding from exact native custody without rewriting its history', () => {
    const f = fixture();
    const before = structuredClone(f);
    expect(ordinaryOpenShellCodexContinuationTarget(f)).toEqual({
      ...f.target,
      targetRevision: f.binding.execution.targetRevision,
    });
    expect(f).toEqual(before);
  });
  it.each(['0.171.0', '0.160.0'])(
    'continues a chat bound under the reviewed %s Codex pin on 0.178.0 without rewriting it',
    (prior) => {
      expect(SUPPORTED_CODEX_CLI_VERSION).toBe('0.178.0');
      // Mirrors ordinaryOpenShellCodexTarget's identity tuple; the first assertion
      // proves the mirror before deriving the prior identity from it.
      const identity = (version: string) =>
        createHash('sha256')
          .update(
            JSON.stringify([
              'ordinary-openshell-codex-target-v2',
              'sandbox',
              version,
              'enabled',
              config.cli,
              config.workspace,
              config.gateway,
              config.gatewayEndpoint,
              config.gatewayInsecure,
              [],
              config.workdir,
              config.cliContract,
            ]),
          )
          .digest('hex');
      expect(identity(SUPPORTED_CODEX_CLI_VERSION)).toBe(target().targetRevision);
      const original = identity(prior);
      expect(original).not.toBe(target().targetRevision);
      const f = fixture();
      f.binding.execution.targetRevision = original;
      f.custody.binding = f.binding;
      const before = structuredClone(f);
      expect(ordinaryOpenShellCodexContinuationTarget(f)).toEqual({
        ...f.target,
        targetRevision: original,
      });
      expect(f).toEqual(before);
    },
  );
  it.each([
    'login',
    'account',
    'target',
    'custody',
    'physical',
    'gateway',
    'workspace',
    'cli-environment',
  ] as const)('refuses changed %s authority', (change) => {
    const f = fixture();
    if (change === 'login') f.authSessionId = 'other-login';
    if (change === 'account') f.account.profileRevision = 'other-account';
    if (change === 'target') f.target.targetId = 'other-target';
    if (change === 'custody')
      f.custody.binding = {
        ...f.binding,
        execution: { ...f.binding.execution, targetRevision: 'foreign' },
      };
    if (change === 'physical') f.artifact.runtime.sandboxId = 'replacement-sandbox';
    if (change === 'gateway') f.config = { ...config, gateway: 'other-gateway' };
    if (change === 'workspace') f.config = { ...config, workdir: '/different' };
    if (change === 'cli-environment')
      f.config = {
        ...config,
        cliEnvironment: { HOME: '/other', XDG_CONFIG_HOME: '/other/config', PATH: '/bin' },
      };
    expect(() => ordinaryOpenShellCodexContinuationTarget(f)).toThrow();
  });
});

it('keeps current deployment attestation sensitive to code, seed paths and policy changes', async () => {
  const { ordinaryOpenShellCodexDeploymentRevision } =
    await import('../ordinary-openshell-codex-route.js');
  const declaration = {
    targetId: 'sandbox',
    runtimeContractRevision: 'release-a',
    config,
    openaiApi: 'enabled' as const,
  };
  const original = ordinaryOpenShellCodexDeploymentRevision(declaration);
  expect(
    ordinaryOpenShellCodexDeploymentRevision({
      ...declaration,
      runtimeContractRevision: 'release-b',
    }),
  ).not.toBe(original);
  expect(
    ordinaryOpenShellCodexDeploymentRevision({
      ...declaration,
      config: { ...config, policy: '/releases/b/policy' },
    }),
  ).not.toBe(original);
});

it('resumes a retained OpenShell chat after verified reauthentication without changing custody', async () => {
  const f = fixture();
  const actor = await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!);
  if (!actor) throw Error('Fixture login failed');
  f.authSessionId = actor.id;
  const before = structuredClone(f);
  try {
    expect(ordinaryOpenShellCodexContinuationTarget(f).targetRevision).toBe(
      f.binding.execution.targetRevision,
    );
    expect(f).toEqual(before);
    revokeAuthSession(actor);
    expect(() => ordinaryOpenShellCodexContinuationTarget(f)).toThrow();
  } finally {
    revokeAuthSession(actor);
  }
});
