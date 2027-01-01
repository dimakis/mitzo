import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AccountBinding } from '@mitzo/protocol';
import { loadAccountProfiles } from './account-profiles.js';
import { OpenShellRuntimeManager } from './openshell-runtime.js';
import { loadOrdinaryOpenShellCodexTarget } from './ordinary-openshell-codex-entry-owner.js';
import { openAIAccountKeyAuthority } from './openai-account-key-authority.js';
import { VertexAdcCustody } from './ordinary-local-vertex-custody.js';
import type { ClaudeSubscriptionCustodySnapshot } from '@mitzo/protocol';
import {
  captureClaudeSdkCredentials,
  verifyClaudeSdkCredentialsInRequest,
} from './claude-sdk-credentials.js';
import { ClaudeSubscriptionCustody } from './claude-subscription-custody.js';
import { observeLocalCodexPhase } from './local-codex-observation.js';
import { currentIdentity } from './volume-identity.js';
import {
  readPrivateRuntimeSettings,
  OrdinaryLocalCodexHostRuntime,
} from './ordinary-local-codex-host-runtime.js';
import {
  OrdinaryRepositoryPreparationSchema,
  OrdinarySilentPreparationSelectionSchema,
  type OrdinaryRepositoryPreparation,
  type OrdinaryRepositoryRuntimeSelection,
} from './ordinary-repository-preparation.js';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable = () => Error('Original ordinary repository preparation authority unavailable');
function privateFile(path: string | undefined) {
  if (!path || realpathSync(path) !== path) throw unavailable();
  const before = lstatSync(path),
    value = readPrivateRuntimeSettings(path),
    after = lstatSync(path);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  )
    throw unavailable();
  return { path, dev: after.dev, ino: after.ino, digest: digest(value) };
}
/** A saved proof's digest, and the device number recorded alongside it. */
type SavedCredential = { digest: string; recordedDevice?: number };
/** The current credential identity as the same files were numbered when the
 * proof was captured. Each file must pass `currentIdentity` from that number. */
function numberedAs(recordedDevice: number, credential: unknown): unknown {
  if (!credential || typeof credential !== 'object') return credential;
  const value = Object.fromEntries(
    Object.entries(credential).map(([key, entry]) => [key, numberedAs(recordedDevice, entry)]),
  ) as Record<string, string | number | undefined>;
  const { path, dev, ino, parentDev } = value;
  if (typeof path !== 'string' || dev === undefined || ino === undefined) return value;
  const recorded = typeof dev === 'number' ? recordedDevice : String(recordedDevice);
  if (
    currentIdentity<{ dev: string | number; ino: string | number }>(path, { dev: recorded, ino })
      .dev !== dev
  )
    return value;
  return { ...value, dev: recorded, ...(parentDev === dev ? { parentDev: recorded } : {}) };
}
async function credentialDigest(
  binding: AccountBinding,
  selection: OrdinaryRepositoryRuntimeSelection,
  signal: AbortSignal,
  legacyNative?: Awaited<ReturnType<OrdinaryLocalCodexHostRuntime['legacyObservation']>>,
  legacyClaudeExecutable?: ClaudeSubscriptionCustodySnapshot['executable'],
  saved?: SavedCredential,
) {
  const profiles = loadAccountProfiles();
  const source = process.env.MITZO_ACCOUNT_PROFILES_FILE
    ? privateFile(process.env.MITZO_ACCOUNT_PROFILES_FILE)
    : undefined;
  let credential: unknown;
  if (binding.provider === 'anthropic-claude' || binding.provider === 'anthropic-api') {
    if (selection.runOn !== 'local') throw unavailable();
    const env = profiles.sdkEnv(
      binding,
      Object.fromEntries(
        ['HOME', 'PATH', 'TMPDIR'].flatMap((key) =>
          process.env[key] === undefined ? [] : [[key, process.env[key]!]],
        ),
      ),
    );
    const personal = captureClaudeSdkCredentials(env);
    // Subscription sign-in status is reused within the request (bounded; see
    // reuseCredentialCheck); its synchronous fence runs on every call.
    await verifyClaudeSdkCredentialsInRequest(personal, env, binding.accountId, signal);
    // The SDK binary is execution authority installed per release, not credential
    // identity (as for local Codex below); it is checked when the SDK launches.
    // Earlier releases digested it, so a retained proof is reproduced only from
    // its own conversation's stored executable, never from caller input.
    credential =
      personal instanceof ClaudeSubscriptionCustody
        ? legacyClaudeExecutable
          ? { ...personal.accountIdentity(), executable: legacyClaudeExecutable }
          : personal.accountIdentity()
        : personal.snapshot();
  } else if (binding.provider === 'anthropic-vertex' || binding.provider === 'google-vertex') {
    const env =
      binding.provider === 'anthropic-vertex'
        ? profiles.sdkEnv(binding, {})
        : (() => {
            const profile = profiles.googleProfile(binding);
            return {
              CLAUDE_CODE_USE_VERTEX: '1',
              GOOGLE_APPLICATION_CREDENTIALS: profile.credentialRef,
              ANTHROPIC_VERTEX_PROJECT_ID: profile.projectId,
              CLOUD_ML_REGION: profile.region,
            };
          })();
    credential = VertexAdcCustody.capture(env).snapshot();
  } else if (binding.provider === 'openai-codex' && selection.runOn === 'local') {
    const profile = profiles.codexRoutingProfile(binding);
    if (!profile.credentialRef || realpathSync(profile.credentialRef) !== profile.credentialRef)
      throw unavailable();
    const root = lstatSync(profile.credentialRef);
    if (!root.isDirectory() || root.mode & 0o077 || root.uid !== process.getuid?.())
      throw unavailable();
    credential = {
      root: { path: profile.credentialRef, dev: root.dev, ino: root.ino },
      auth: privateFile(join(profile.credentialRef, 'auth.json')),
      ...(legacyNative ? { native: legacyNative } : {}),
    };
    // Code attestation is current execution authority, not credential identity.
    // It is still independently checked on every qualification.
    await new OrdinaryLocalCodexHostRuntime().observe();
  } else if (binding.provider === 'openai' && selection.runOn === 'local') {
    const connection = profiles.harnessConnection(binding);
    if (connection.authentication !== 'api-key') throw unavailable();
    const manager = openAIAccountKeyAuthority(binding, profiles, {
      consumer: 'host',
      endpoint: connection.endpoint,
    });
    // Host resolution already validates the current controller, profile and
    // rotation fence around the Keychain read. Host assertReady does that same
    // read again; sandwiching resolution triples every repository fence.
    credential = digest(await manager.resolveKey(binding.accountId, signal));
  } else {
    const configured = loadOrdinaryOpenShellCodexTarget();
    if (!configured) throw unavailable();
    const route =
      binding.provider === 'openai-codex'
        ? (() => {
            const profile = profiles.codexRoutingProfile(binding);
            if (
              !profile.sandboxProvider ||
              !profile.sandboxProviderId ||
              !profile.sandboxGrantId ||
              profile.sandboxProviderType !== 'openai-codex-oauth' ||
              profile.credentialRef ||
              profile.nativeAuth
            )
              throw unavailable();
            return {
              kind: 'chatgpt-subscription' as const,
              provider: profile.sandboxProvider,
              providerType: 'openai-codex-oauth' as const,
              providerId: profile.sandboxProviderId,
              grantId: profile.sandboxGrantId,
              model: binding.model,
            };
          })()
        : (() => {
            const profile = profiles.apiRoutingProfile(binding);
            if (!profile.sandboxProvider) throw unavailable();
            return {
              kind: 'api' as const,
              provider: profile.sandboxProvider,
              model: binding.model,
            };
          })();
    if (route.kind === 'chatgpt-subscription') {
      const manager = new OpenShellRuntimeManager({
        ...configured.config,
        account: route,
        connectionAccountId: binding.accountId,
      });
      const expiresAt = await manager.verifySubscriptionSignIn(signal);
      if (Date.now() >= expiresAt) throw unavailable();
      credential = {
        kind: route.kind,
        provider: route.provider,
        providerType: route.providerType,
        providerId: route.providerId,
        grantId: route.grantId,
      };
    } else {
      const manager = openAIAccountKeyAuthority(binding, profiles);
      // Gateway resolution already verifies readiness inside its credential
      // owner. Keep the fresh post-resolution fence, without repeating that
      // preliminary gateway/Keychain read before the resolver does it again.
      credential = digest(await manager.resolveKey(binding.accountId, signal));
      await manager.assertReady(signal);
    }
    const current = loadOrdinaryOpenShellCodexTarget();
    if (!current || current.deploymentRevision !== configured.deploymentRevision)
      throw unavailable();
  }
  signal.throwIfAborted();
  if (
    !isDeepStrictEqual(
      source,
      process.env.MITZO_ACCOUNT_PROFILES_FILE
        ? privateFile(process.env.MITZO_ACCOUNT_PROFILES_FILE)
        : undefined,
    )
  )
    throw unavailable();
  const digestOf = (credential: unknown) =>
    digest({
      routingSourcePath: source?.path ?? null,
      enrolledSourcePath: process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB ?? null,
      credential,
    });
  const current = digestOf(credential);
  if (!saved || saved.recordedDevice === undefined || current === saved.digest) return current;
  // The digest covers device numbers, which a restart can change.
  const original = digestOf(numberedAs(saved.recordedDevice, credential));
  return original === saved.digest ? original : current;
}
export async function captureOrdinaryRepositoryPreparation(
  binding: AccountBinding,
  selection: OrdinaryRepositoryRuntimeSelection,
  signal: AbortSignal,
  requireModelReadiness = true,
): Promise<OrdinaryRepositoryPreparation> {
  return captureCurrentPreparation(binding, selection, signal, requireModelReadiness);
}

/** Retained context is private to assertion of an existing owner-store proof.
 * Fresh capture never receives this argument and cannot mint a legacy route.
 */
async function captureCurrentPreparation(
  binding: AccountBinding,
  selection: OrdinaryRepositoryRuntimeSelection,
  signal: AbortSignal,
  requireModelReadiness: boolean,
  retainedBinding?: OrdinaryRepositoryPreparation['runtimeBinding'],
  continuation?: { conversationId: string; workspaceId: string },
  saved?: SavedCredential,
): Promise<OrdinaryRepositoryPreparation> {
  signal.throwIfAborted();
  const { ordinaryRepositoryRuntimeInventory } = await import('./ordinary-local-codex-entry.js');
  const { profiles, catalog } = ordinaryRepositoryRuntimeInventory(
    selection.runOn,
    selection.runtime.harness,
    retainedBinding,
    continuation,
  );
  const resolved = catalog.resolve({ ...selection.runtime, mode: 'agent' });
  if (
    resolved.status !== 'compatible' ||
    resolved.binding.execution.location !== selection.runOn ||
    !isDeepStrictEqual(resolved.binding.account, {
      accountId: binding.accountId,
      provider: binding.provider,
      profileRevision: binding.profileRevision,
    })
  )
    throw unavailable();
  profiles.resumeRouting(binding);
  if (requireModelReadiness) profiles.validateModelSelection(binding, binding.model);
  const proof = OrdinaryRepositoryPreparationSchema.parse({
    version: 1,
    originalBinding: binding,
    runtimeBinding: resolved.binding,
    ...(selection.runOn === 'openshell'
      ? { sandboxWorkdir: loadOrdinaryOpenShellCodexTarget()?.config.workdir }
      : {}),
    credentialDigest: await observeLocalCodexPhase('repository_credential_check', () =>
      credentialDigest(binding, selection, signal, undefined, undefined, saved),
    ),
    ...(binding.provider === 'openai-codex' && selection.runOn === 'local'
      ? { credentialDigestVersion: 2 }
      : {}),
  });
  signal.throwIfAborted();
  // Re-resolve after credential waits; a prior projection is not a final fence.
  const current = ordinaryRepositoryRuntimeInventory(
    selection.runOn,
    selection.runtime.harness,
    retainedBinding,
    continuation,
  ).catalog.resolve({ ...selection.runtime, mode: 'agent' });
  if (current.status !== 'compatible' || !isDeepStrictEqual(current.binding, proof.runtimeBinding))
    throw unavailable();
  return proof;
}
export async function assertOrdinaryRepositoryPreparation(
  raw: OrdinaryRepositoryPreparation,
  binding: AccountBinding,
  signal: AbortSignal,
  requireModelReadiness = false,
  selection?: Pick<
    import('@mitzo/protocol').OrdinaryWorkspaceSettings['selection'],
    'model' | 'thinking'
  >,
  continuation?: { conversationId: string; workspaceId: string; recordedDevice?: number },
) {
  const saved = OrdinaryRepositoryPreparationSchema.parse(raw);
  const savedCredential = {
    digest: saved.credentialDigest,
    recordedDevice: saved.sourceIdentity?.dev ?? continuation?.recordedDevice,
  };
  if (
    !isDeepStrictEqual(
      { ...saved.originalBinding, accountLabel: binding.accountLabel, model: binding.model },
      binding,
    )
  )
    throw unavailable();
  // Explicit ordinary V2 selections qualify exact thinking before allocation.
  // Legacy callers without this extra tuple retain their existing behavior.
  const assertSelectionCurrent = () => {
    if (!selection) return;
    if (!requireModelReadiness || selection.model !== binding.model) throw unavailable();
    const profiles = loadAccountProfiles();
    profiles.validateModelSelection(binding, selection.model, selection.thinking);
    const model = profiles
      .catalog()
      .find((account) => account.id === binding.accountId)
      ?.models.find((model) => model.id === selection.model);
    if (!model || (selection.thinking === null && model.reasoningEfforts?.length))
      throw unavailable();
  };
  assertSelectionCurrent();
  const current = await captureCurrentPreparation(
    binding,
    {
      runOn: saved.runtimeBinding.execution.location,
      runtime: {
        account: saved.runtimeBinding.account,
        harness: saved.runtimeBinding.harness.implementation,
        targetId: saved.runtimeBinding.execution.targetId,
      },
    },
    signal,
    requireModelReadiness,
    saved.runtimeBinding,
    continuation,
    savedCredential,
  );
  let sameRuntime = isDeepStrictEqual(current.runtimeBinding, saved.runtimeBinding);
  const localCodex =
    saved.runtimeBinding.execution.location === 'local' &&
    saved.runtimeBinding.harness.implementation === 'codex';
  if (!sameRuntime && localCodex) {
    const declaration = new OrdinaryLocalCodexHostRuntime().continuationDeclaration(
      saved.runtimeBinding.execution.targetRevision,
    );
    sameRuntime =
      declaration.targetId === current.runtimeBinding.execution.targetId &&
      isDeepStrictEqual(
        {
          ...current.runtimeBinding,
          execution: {
            ...current.runtimeBinding.execution,
            targetRevision: declaration.targetRevision,
          },
        },
        saved.runtimeBinding,
      );
  }
  let sameCredential = current.credentialDigest === saved.credentialDigest;
  if (
    !sameCredential &&
    localCodex &&
    saved.originalBinding.provider === 'openai-codex' &&
    saved.credentialDigestVersion === undefined
  ) {
    const native = await new OrdinaryLocalCodexHostRuntime().legacyObservation(
      saved.runtimeBinding.execution.targetRevision,
    );
    sameCredential =
      saved.credentialDigest ===
      (await credentialDigest(
        binding,
        {
          runOn: 'local',
          runtime: {
            account: saved.runtimeBinding.account,
            harness: 'codex',
            targetId: saved.runtimeBinding.execution.targetId,
          },
        },
        signal,
        native,
        undefined,
        savedCredential,
      ));
  }
  if (
    !sameCredential &&
    continuation &&
    saved.originalBinding.provider === 'anthropic-claude' &&
    saved.runtimeBinding.harness.implementation === 'claude-sdk' &&
    saved.credentialDigestVersion === undefined
  ) {
    // A proof from an earlier release also digested that release's SDK binary.
    // Its conversation retained the same executable identity at admission;
    // the account, plan and config root must still reproduce the exact digest.
    const { eventStore } = await import('./chat.js');
    const retained = eventStore.getOrdinaryLocalVertexCustody(
      continuation.conversationId,
    )?.credentialAuthority;
    if (retained && 'kind' in retained && retained.kind === 'claude-host-login')
      sameCredential =
        saved.credentialDigest ===
        (await credentialDigest(
          binding,
          {
            runOn: 'local',
            runtime: {
              account: saved.runtimeBinding.account,
              harness: 'claude-sdk',
              targetId: saved.runtimeBinding.execution.targetId,
            },
          },
          signal,
          undefined,
          retained.executable,
          savedCredential,
        ));
  }
  if (
    !sameRuntime ||
    !sameCredential ||
    (saved.sandboxWorkdir !== undefined && current.sandboxWorkdir !== saved.sandboxWorkdir)
  )
    throw unavailable();
  assertSelectionCurrent();
}

/** Read-only requalification for silent allocation; API/SDK queue preparation and
 * native recipes remain unavailable. The existing account/runtime custody owner
 * is the authority, with model readiness rechecked before recording allocation. */
export async function assertOrdinarySilentPreparationAuthority(
  raw: OrdinaryRepositoryPreparation,
  binding: AccountBinding,
  settings: import('@mitzo/protocol').CollaborationSettings,
  signal: AbortSignal,
): Promise<void> {
  const selection = OrdinarySilentPreparationSelectionSchema.parse(settings);
  const proof = OrdinaryRepositoryPreparationSchema.parse(raw);
  if (
    !isDeepStrictEqual(proof.runtimeBinding, selection.binding) ||
    binding.model !== selection.selection.model
  )
    throw unavailable();
  await assertOrdinaryRepositoryPreparation(proof, binding, signal, true);
}
