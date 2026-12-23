import {
  ApiHarnessConnectionSchema,
  apiHarnessConnection,
  subscriptionHarnessConnection,
} from './account-harness-connection.js';
import { AnthropicApiConnectionSchema } from './anthropic-api-connection.js';
import { protectCodexProfileRoots } from './codex-private-path.js';
import { ClaudeSubscriptionSignInError } from './claude-subscription-custody.js';
import { createLogger } from './logger.js';
import { readReadyOpenAIAccountProfiles } from './openai-account-enrollment.js';
import { readManagedClaudeProfiles } from './claude-account-store.js';
import {
  cachedModels,
  CatalogModel,
  refreshModels,
  readCodexModels,
  ModelDiscoveryError,
} from './model-catalog.js';
import { modelAcceptsImages, modelCatalogProviderImages } from './model-input-modality.js';

const modalityLog = createLogger('account-profiles');

/** Whether the bound account's selected model accepts image input blocks.
 * Falls back to the reviewed allowlist when the account catalog is
 * unavailable or no longer knows the account, so neither a catalog outage
 * nor a mid-chat account removal silently drops images a text-only model
 * must not see; unknown model ids still resolve conservatively text-only
 * inside the allowlist. A missing selection is permissive (matching the
 * composer): the account's default model applies and its modality has not
 * been resolved yet, so the composer cannot reject an attachment it may
 * still accept. Callers that already resolved an AccountProfiles instance
 * pass it as `profiles` so this hot-path check does not reload the catalog
 * per call. */
export function modelAcceptsImagesForBinding(
  binding: { accountId: string; provider?: string } | undefined,
  model?: string,
  profiles?: AccountProfiles,
): boolean {
  if (binding && model) {
    try {
      const loaded = profiles ?? loadAccountProfiles();
      if (loaded.has(binding.accountId)) return loaded.modelAcceptsImages(binding.accountId, model);
      modalityLog.warn('Account missing from the catalog for model modality; using allowlist', {
        code: 'model_modality_account_unresolved',
        stage: 'model_selection',
        accountId: binding.accountId,
        provider: binding.provider,
      });
    } catch (error) {
      modalityLog.warn('Account catalog unavailable for model modality; using reviewed allowlist', {
        code: 'model_modality_catalog_unavailable',
        stage: 'model_selection',
        accountId: binding.accountId,
        causeType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  if (!model) return true;
  return modelAcceptsImages(
    { images: modelCatalogProviderImages(binding?.provider ?? 'anthropic-api') },
    { id: model },
  );
}
import { CredentialReferenceSchema, credentials } from './credentials.js';
import { discoverOpenAIModels } from './openai-enrollment-models.js';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { OrdinaryLocalCodexHostRuntime } from './ordinary-local-codex-host-runtime.js';
import { verifyCodexAccount } from './codex-account.js';
import {
  OpenShellRuntimeManager,
  openShellRuntimeConfig,
  type OpenShellAccountRoute,
} from './openshell-runtime.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import {
  SessionRuntimeBindingV1Schema,
  normalizeModelSpecId,
  type AccountBinding,
} from '@mitzo/protocol';
import type { CodexAccountProfile } from './codex-account.js';
import type { OrdinarySessionRuntimeCatalog } from './ordinary-session-runtime.js';

/** Operator-qualified estimated USD rates per million tokens, scoped to this
 * account and exact model. Private configuration, never client authority. */
const PaidReasoningRate = z
  .object({
    inputPerMillion: z.number().finite().nonnegative(),
    outputPerMillion: z.number().finite().nonnegative(),
    cacheReadPerMillion: z.number().finite().nonnegative().optional(),
    cacheCreationPerMillion: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .refine(
    (rate) => rate.inputPerMillion > 0 || rate.outputPerMillion > 0,
    'A qualified rate must account for input or output usage',
  );
const PaidReasoningRates = z
  .record(z.string().min(1).max(256).regex(/^\S+$/), PaidReasoningRate)
  .refine((rates) => Object.keys(rates).length <= 128, 'Too many model rates');

const VertexProfile = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    label: z.string().min(1),
    provider: z.literal('anthropic-vertex'),
    projectId: z.string().min(1),
    region: z.string().min(1),
    credentialRef: z
      .string()
      .refine(isAbsolute, 'Credential reference must be an absolute ADC path'),
    sandboxProvider: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
      .optional(),
    sandboxProviderId: z.string().trim().min(1).max(128).optional(),
    models: z.array(CatalogModel.strict()).min(1),
    paidReasoningRates: PaidReasoningRates.optional(),
  })
  .superRefine((profile, context) => {
    if (Boolean(profile.sandboxProvider) !== Boolean(profile.sandboxProviderId))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Vertex sandbox binding is incomplete',
      });
  })
  .strict();

const ClaudeProfile = z.strictObject({
  id: VertexProfile.shape.id,
  label: VertexProfile.shape.label,
  provider: z.literal('anthropic-claude'),
  credentialRef: z.string().refine(isAbsolute, 'Claude configuration directory must be absolute'),
  email: z.email(),
  planType: z.enum(['pro', 'max', 'ultra']),
  models: VertexProfile.shape.models,
  paidReasoningRates: PaidReasoningRates.optional(),
});
const CodexProfile = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    label: z.string().min(1),
    provider: z.literal('openai-codex'),
    nativeAuth: z.literal('sandbox-chatgpt').optional(),
    nativeCatalogRevision: z.number().int().positive().optional(),
    nativeCatalogStale: z.boolean().optional(),
    credentialRef: z.string().refine(isAbsolute).optional(),
    email: z.string().min(1),
    planType: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    sandboxProvider: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
      .optional(),
    sandboxProviderType: z.enum(['openai-codex-oauth', 'codex']).optional(),
    sandboxProviderId: z.string().min(1).max(128).optional(),
    sandboxGrantId: z.string().min(1).max(128).optional(),
    models: z.array(CatalogModel.strict()).min(1),
    paidReasoningRates: PaidReasoningRates.optional(),
  })
  .superRefine((profile, context) => {
    if (profile.nativeAuth) {
      if (
        !profile.sandboxProvider ||
        !profile.sandboxProviderId ||
        profile.sandboxProviderType !== 'codex' ||
        profile.credentialRef ||
        profile.sandboxGrantId ||
        profile.workspaceId ||
        profile.planType.toLowerCase() === 'api'
      )
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Native personal ChatGPT requires an isolated Codex provider without host or compatibility credentials',
        });
      return;
    }
    if (profile.sandboxProviderType === 'codex')
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Codex provider requires explicit native sandbox authentication',
      });
    const brokerFields = [
      profile.sandboxProviderType,
      profile.sandboxProviderId,
      profile.sandboxGrantId,
    ];
    const brokered = brokerFields.some(Boolean);
    if (brokered && (!profile.sandboxProvider || brokerFields.some((value) => !value))) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Brokered subscription binding is incomplete',
      });
    }
    if (!profile.credentialRef && !brokered) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Codex profile requires a host login or brokered subscription binding',
      });
    }
    if (profile.credentialRef && brokered) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Codex profile cannot combine a host login with a brokered subscription binding',
      });
    }
  })
  .strict();
const ApiProfile = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    label: z.string().min(1),
    provider: z.literal('openai'),
    connection: ApiHarnessConnectionSchema.optional(),
    credentialRef: CredentialReferenceSchema,
    sandboxProvider: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
      .optional(),
    sandboxProviderId: z.string().trim().min(1).max(128).optional(),
    models: z.array(CatalogModel.strict()).min(1),
    paidReasoningRates: PaidReasoningRates.optional(),
  })
  .strict();
const GoogleProfile = z
  .object({ ...VertexProfile.shape, provider: z.literal('google-vertex') })
  .superRefine((profile, context) => {
    if (Boolean(profile.sandboxProvider) !== Boolean(profile.sandboxProviderId))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Vertex sandbox binding is incomplete',
      });
  })
  .strict();
const AnthropicApiProfile = z.strictObject({
  id: VertexProfile.shape.id,
  label: VertexProfile.shape.label,
  provider: z.literal('anthropic-api'),
  connection: AnthropicApiConnectionSchema,
  credentialRef: CredentialReferenceSchema.extend({ provider: z.literal('keychain') }),
  credentialVersion: z.uuid(),
  models: VertexProfile.shape.models,
  paidReasoningRates: PaidReasoningRates.optional(),
});
const Profile = z.discriminatedUnion('provider', [
  VertexProfile,
  ClaudeProfile,
  GoogleProfile,
  CodexProfile,
  ApiProfile,
  AnthropicApiProfile,
]);
const MODEL_DISCOVERY_TIMEOUT_MS = 60_000;

/** Bind routing identity, not presentation or the mutable model allowlist. */
function routingRevision(profile: z.infer<typeof Profile>): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        profile.provider === 'openai-codex'
          ? [
              profile.provider,
              profile.credentialRef,
              profile.email,
              profile.planType,
              profile.workspaceId,
              profile.sandboxProvider,
              profile.sandboxProviderType,
              profile.sandboxProviderId,
              profile.sandboxGrantId,
              ...(profile.nativeAuth ? [profile.nativeAuth] : []),
              ...(profile.nativeCatalogRevision ? [profile.nativeCatalogRevision] : []),
              ...(profile.paidReasoningRates
                ? [['paidReasoningRates', profile.paidReasoningRates]]
                : []),
            ]
          : profile.provider === 'anthropic-api'
            ? [
                profile.provider,
                profile.connection,
                profile.credentialRef,
                profile.credentialVersion,
                profile.paidReasoningRates,
              ]
            : profile.provider === 'openai'
              ? [
                  profile.provider,
                  profile.credentialRef,
                  profile.sandboxProvider,
                  profile.sandboxProviderId,
                  ...(profile.connection ? [profile.connection] : []),
                  ...(profile.paidReasoningRates
                    ? [['paidReasoningRates', profile.paidReasoningRates]]
                    : []),
                ]
              : profile.provider === 'anthropic-claude'
                ? [
                    profile.provider,
                    profile.credentialRef,
                    profile.email,
                    profile.planType,
                    ...(profile.paidReasoningRates
                      ? [['paidReasoningRates', profile.paidReasoningRates]]
                      : []),
                  ]
                : [
                    profile.provider,
                    profile.projectId,
                    profile.region,
                    profile.credentialRef,
                    profile.sandboxProvider,
                    profile.sandboxProviderId,
                    ...(profile.paidReasoningRates
                      ? [['paidReasoningRates', profile.paidReasoningRates]]
                      : []),
                  ],
      ),
    )
    .digest('hex');
}

/** Resolve one model's image-input capability for a profile. An operator
 * declaration on the model itself wins; otherwise the declaration for the same
 * id on the configured profile applies. Discovery replaces the configured model
 * list and carries no declaration, so without this fallback an operator-declared
 * modality would be silently dropped as soon as discovery runs. */
function profileModelAcceptsImages(
  profile: { provider: string; models: { id: string; inputModalities?: unknown }[] },
  model: { id: string; inputModalities?: unknown },
): boolean {
  const inputModalities =
    model.inputModalities ??
    profile.models.find((candidate) => candidate.id === model.id)?.inputModalities;
  return modelAcceptsImages(
    { images: modelCatalogProviderImages(profile.provider) },
    { id: model.id, inputModalities },
  );
}

function supportedModels(profile: z.infer<typeof Profile>, models: z.infer<typeof CatalogModel>[]) {
  // API sessions always expose tools. Nano models reject requests that include
  // tool_search, so reject both current and dated aliases before execution.
  const admitted =
    profile.provider === 'openai' && !profile.connection
      ? models.filter((model) => !/(?:^|-)nano(?:$|-)/i.test(model.id))
      : models;
  // Publish the model's resolved image-input capability beside its id so the
  // composer can gate attachments without re-deriving modality client-side.
  return admitted.map((model) => ({
    ...model,
    inputImages: profileModelAcceptsImages(profile, model),
  }));
}

function withDiscoveryDeadline<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Model discovery timed out'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
      return;
    }
    let pending: Promise<T>;
    try {
      pending = operation();
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      reject(error);
      return;
    }
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface AccountSignIn {
  status: 'verified' | 'failed' | 'stale' | 'not-checked' | 'unsupported';
  source: 'host-account-read' | 'openshell-provider-grant' | 'isolated-native-auth' | null;
  checkedAt: number | null;
  expiresAt?: number | null;
  configuredIdentity: { email: string; planType: string };
  observedIdentity: { email: string; planType: string } | null;
  profileRevision: string;
  explanation: string;
}

// Profile reloads share proof only for the exact parsed configuration. Keep it
// process-local and bounded; the catalog never treats this as a login guarantee.
const signInEvidence = new Map<string, AccountSignIn>();
// Unique tokens remain safe even if bounded tracking evicts an in-flight key:
// its eventual completion cannot match a later token or repopulate old proof.
const signInGenerations = new Map<string, symbol>();
function beginSignInCheck(revision: string): symbol {
  const generation = Symbol();
  signInGenerations.delete(revision);
  signInGenerations.set(revision, generation);
  while (signInGenerations.size > MAX_SIGN_IN_EVIDENCE)
    signInGenerations.delete(signInGenerations.keys().next().value!);
  return generation;
}
const SIGN_IN_RETENTION_MS = 60 * 60_000;
const MAX_SIGN_IN_EVIDENCE = 256;

/** Account configuration is server-owned; invocation adapters remain harness-owned. */
export class AccountProfiles {
  private profiles: z.infer<typeof Profile>[];

  constructor(
    config: unknown,
    private options: {
      codexEnabled?: boolean;
      enrolledOpenAIAccountIds?: ReadonlySet<string>;
      modelDiscoveryTimeoutMs?: number;
      signInTimeoutMs?: number;
      /** Supplied only by the retained personal registry, never profile JSON. */
      personalConnectionLinks?: ReadonlyMap<string, { id: string; revision: number }>;
    } = {},
  ) {
    const parsed = z.array(Profile).safeParse(config);
    if (!parsed.success)
      throw new Error('Invalid account profiles configuration. Check the server profile file.');
    this.profiles = parsed.data;
    if (new Set(this.profiles.map((p) => p.id)).size !== this.profiles.length) {
      throw new Error('Account profile IDs must be unique');
    }
    protectCodexProfileRoots(
      this.profiles.flatMap((profile) =>
        typeof profile.credentialRef === 'string' ? [profile.credentialRef] : [],
      ),
    );
  }

  isEnrolledOpenAIAccount(id: string): boolean {
    return this.options.enrolledOpenAIAccountIds?.has(id) ?? false;
  }

  privateCodexRoots(): string[] {
    return this.profiles.flatMap((profile) =>
      profile.provider === 'openai-codex' && profile.credentialRef ? [profile.credentialRef] : [],
    );
  }

  /** Dormant local host-login configuration metadata, not authentication or readiness proof. */
  ordinaryLocalCodexAccounts(): Extract<
    OrdinarySessionRuntimeCatalog['accounts'][number],
    { provider: 'openai-codex' }
  >[] {
    if (!this.options.codexEnabled) return [];
    return this.profiles.flatMap((profile) =>
      profile.provider === 'openai-codex' &&
      !profile.nativeAuth &&
      profile.credentialRef &&
      SessionRuntimeBindingV1Schema.shape.account.shape.accountId.safeParse(profile.id).success &&
      profile.planType.trim().length > 0 &&
      profile.planType.trim().toLowerCase() !== 'api'
        ? [
            {
              accountId: profile.id,
              provider: profile.provider,
              profileRevision: routingRevision(profile),
              planType: profile.planType,
              auth: { kind: 'host-login' as const },
            },
          ]
        : [],
    );
  }

  /** Selected local Claude profiles; configuration/cache projection performs no credential I/O. */
  ordinaryLocalVertexInventory() {
    return this.profiles
      .filter(
        (
          profile,
        ): profile is
          | z.infer<typeof ClaudeProfile>
          | z.infer<typeof VertexProfile>
          | z.infer<typeof AnthropicApiProfile> =>
          profile.provider === 'anthropic-claude' ||
          profile.provider === 'anthropic-api' ||
          (profile.provider === 'anthropic-vertex' &&
            !profile.sandboxProvider &&
            !profile.sandboxProviderId),
      )
      .map((profile) => {
        const discovered = cachedModels(JSON.stringify(profile));
        return {
          account: {
            accountId: profile.id,
            provider: profile.provider,
            profileRevision: routingRevision(profile),
          },
          label: profile.label,
          models: structuredClone(discovered?.models ?? profile.models).map((model) => ({
            ...model,
            ...(model.reasoningEfforts
              ? {
                  reasoningEfforts: model.reasoningEfforts.filter((effort) =>
                    ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort),
                  ),
                }
              : {}),
            // Publish the resolved image-input capability beside the id, the
            // same derivation the catalog uses, so the composer gates
            // attachments for local Claude/Vertex/API chats without
            // re-deriving modality client-side.
            inputImages: profileModelAcceptsImages(profile, model),
          })),
          modelDiscovery: {
            source: discovered?.models ? ('cached' as const) : ('configured' as const),
            stale: !!discovered?.error,
            ...(discovered?.failure ? { failure: { ...discovered.failure } } : {}),
            ...(discovered?.updatedAt === undefined ? {} : { updatedAt: discovered.updatedAt }),
          },
        };
      });
  }

  ordinaryLocalCodexInventory() {
    // One shared projection for both billing classes, so a future catalog
    // field cannot silently appear on one branch only. The strict capability
    // inventory admits model identity, thinking metadata and the resolved
    // image-input flag: the composer and the server gate image attachments
    // on this one derived value. Operator-declared inputModalities never
    // cross the boundary; the derived flag carries their effect.
    const projectModel = (
      model: {
        id: string;
        label: string;
        reasoningEfforts?: string[];
        defaultReasoningEffort?: string;
      },
      inputImages: boolean,
    ) => ({
      id: model.id,
      label: model.label,
      ...(model.reasoningEfforts ? { reasoningEfforts: model.reasoningEfforts } : {}),
      ...(model.defaultReasoningEffort
        ? { defaultReasoningEffort: model.defaultReasoningEffort }
        : {}),
      inputImages,
    });
    const subscriptions = this.ordinaryLocalCodexAccounts().map((account) => {
      const profile = this.profiles.find((candidate) => candidate.id === account.accountId)!;
      const discovered = cachedModels(JSON.stringify(profile));
      const { accountId, provider, profileRevision, planType } = account;
      return {
        account: { accountId, provider, profileRevision },
        planType,
        label: profile.label,
        models: structuredClone(discovered?.models ?? profile.models).map((model) =>
          projectModel(model, profileModelAcceptsImages(profile, model)),
        ),
        modelDiscovery: {
          source: discovered?.models ? ('cached' as const) : ('configured' as const),
          stale: !!discovered?.error,
          ...(discovered?.updatedAt === undefined ? {} : { updatedAt: discovered.updatedAt }),
        },
      };
    });
    return this.options.codexEnabled
      ? [
          ...subscriptions,
          ...this.ordinaryApiInventory().map((account) => ({
            ...account,
            planType: 'api' as const,
            // supportedModels already resolved each model against its profile.
            models: account.models.map((model) => projectModel(model, model.inputImages)),
          })),
        ]
      : subscriptions;
  }

  /** Local API configuration projection; enrollment custody remains the owning gate. */
  ordinaryLocalGeminiInventory() {
    return this.profiles.flatMap((profile) => {
      if (profile.provider !== 'google-vertex') return [];
      const discovered = cachedModels(JSON.stringify(profile));
      return [
        {
          account: {
            accountId: profile.id,
            provider: 'google-vertex' as const,
            profileRevision: routingRevision(profile),
          },
          label: profile.label,
          models: structuredClone(supportedModels(profile, discovered?.models ?? profile.models)),
          modelDiscovery: {
            source: discovered?.models ? ('cached' as const) : ('configured' as const),
            stale: !!discovered?.error,
            ...(discovered?.updatedAt === undefined ? {} : { updatedAt: discovered.updatedAt }),
          },
        },
      ];
    });
  }

  /** Retained legacy Responses supports only its original official endpoint. */
  ordinaryLocalResponsesInventory() {
    const official = new Set(
      this.profiles
        .filter((profile) => profile.provider === 'openai' && !profile.connection)
        .map((profile) => profile.id),
    );
    return this.ordinaryApiInventory().filter((entry) => official.has(entry.account.accountId));
  }

  private ordinaryApiInventory() {
    return this.profiles.flatMap((profile) => {
      if (profile.provider !== 'openai') return [];
      const discovered = cachedModels(JSON.stringify(profile));
      return [
        {
          account: {
            accountId: profile.id,
            provider: 'openai' as const,
            profileRevision: routingRevision(profile),
          },
          label: profile.label,
          models: structuredClone(supportedModels(profile, discovered?.models ?? profile.models)),
          modelDiscovery: {
            source: discovered?.models ? ('cached' as const) : ('configured' as const),
            stale: !!discovered?.error,
            ...(discovered?.updatedAt === undefined ? {} : { updatedAt: discovered.updatedAt }),
          },
        },
      ];
    });
  }

  /** Existing ordinary broker/API routes projected for one explicit server target.
   * Configuration and cached metadata only; no discovery, credentials or launch.
   * Native Symposium and ambiguous legacy API-plan Codex profiles are excluded.
   */
  ordinaryOpenShellCodexInventory(targetId: string, openaiApi: boolean) {
    SessionRuntimeBindingV1Schema.shape.account.shape.accountId.parse(targetId);
    return this.profiles.flatMap((profile) => {
      let account: OrdinarySessionRuntimeCatalog['accounts'][number];
      if (profile.provider === 'openai-codex') {
        if (
          !this.options.codexEnabled ||
          profile.nativeAuth ||
          profile.credentialRef ||
          profile.planType.trim().toLowerCase() === 'api' ||
          !profile.sandboxProvider ||
          profile.sandboxProviderType !== 'openai-codex-oauth' ||
          !profile.sandboxProviderId ||
          !profile.sandboxGrantId
        )
          return [];
        account = {
          accountId: profile.id,
          provider: profile.provider,
          profileRevision: routingRevision(profile),
          planType: profile.planType,
          auth: { kind: 'brokered-oauth', targetIds: [targetId] },
        };
      } else if (
        profile.provider === 'openai' &&
        !profile.connection &&
        openaiApi &&
        profile.sandboxProvider &&
        profile.sandboxProviderId
      ) {
        account = {
          accountId: profile.id,
          provider: profile.provider,
          profileRevision: routingRevision(profile),
          auth: { kind: 'api-credential', openshellTargetIds: [targetId] },
        };
      } else return [];
      const discovered = cachedModels(JSON.stringify(profile));
      return [
        {
          account,
          label: profile.label,
          models: structuredClone(supportedModels(profile, discovered?.models ?? profile.models)),
          modelDiscovery: {
            source: discovered?.models ? ('cached' as const) : ('configured' as const),
            stale: !!discovered?.error,
            ...(discovered?.updatedAt === undefined ? {} : { updatedAt: discovered.updatedAt }),
          },
        },
      ];
    });
  }

  catalog() {
    return this.profiles
      .filter((p) => p.provider !== 'openai-codex' || this.options.codexEnabled)
      .map((profile) => {
        const { id, label, provider } = profile;
        let qualified = true;
        if (profile.provider === 'openai' && profile.connection) {
          try {
            apiHarnessConnection(profile.connection);
          } catch {
            qualified = false;
          }
        }
        const discovered = cachedModels(JSON.stringify(profile));
        return {
          id,
          label,
          provider,
          ...(provider === 'openai-codex' && this.options.personalConnectionLinks?.has(id)
            ? { personalConnection: { ...this.options.personalConnectionLinks.get(id)! } }
            : {}),
          ...(provider === 'openai-codex' || provider === 'anthropic-claude'
            ? { signIn: this.signIn(profile) }
            : {}),
          billing:
            provider === 'anthropic-api'
              ? 'anthropic-api'
              : provider === 'anthropic-claude'
                ? 'claude-subscription'
                : provider === 'openai-codex'
                  ? 'chatgpt-subscription'
                  : provider === 'openai'
                    ? 'openai-api'
                    : 'google-cloud',
          models: supportedModels(
            profile,
            provider === 'anthropic-vertex' || provider === 'anthropic-api'
              ? profile.models
              : (discovered?.models ?? profile.models),
          ),
          modelDiscovery: {
            updatedAt: discovered?.updatedAt,
            ...(discovered?.failure ? { failure: { ...discovered.failure } } : {}),
            stale:
              !!discovered?.error ||
              (profile.provider === 'openai-codex' &&
                profile.nativeAuth === 'sandbox-chatgpt' &&
                (!profile.nativeCatalogRevision || !!profile.nativeCatalogStale)),
          },
          capabilities: {
            streaming: qualified && provider !== 'google-vertex',
            tools: qualified,
            images:
              provider === 'anthropic-vertex' ||
              provider === 'anthropic-claude' ||
              provider === 'anthropic-api' ||
              provider === 'openai-codex',
          },
        };
      })
      .filter((account) => account.models.length > 0);
  }

  private recordSignIn(revision: string, evidence: AccountSignIn, generation: symbol): void {
    if (signInGenerations.get(revision) !== generation) return;
    signInEvidence.delete(revision);
    signInEvidence.set(revision, evidence);
    while (signInEvidence.size > MAX_SIGN_IN_EVIDENCE) {
      const oldest = signInEvidence.keys().next().value!;
      signInEvidence.delete(oldest);
    }
  }

  private signIn(
    profile: Extract<z.infer<typeof Profile>, { provider: 'openai-codex' | 'anthropic-claude' }>,
  ): AccountSignIn {
    const nativeAuth = profile.provider === 'openai-codex' && profile.nativeAuth;
    const profileRevision = createHash('sha256').update(JSON.stringify(profile)).digest('hex');
    let evidence = signInEvidence.get(profileRevision);
    if (
      evidence?.checkedAt !== null &&
      evidence?.checkedAt !== undefined &&
      Date.now() - evidence.checkedAt > SIGN_IN_RETENTION_MS
    ) {
      signInEvidence.delete(profileRevision);
      evidence = undefined;
    }
    if (evidence)
      return {
        ...evidence,
        configuredIdentity: { ...evidence.configuredIdentity },
        observedIdentity: evidence.observedIdentity ? { ...evidence.observedIdentity } : null,
        status:
          evidence.status === 'verified' &&
          evidence.checkedAt !== null &&
          (Date.now() < evidence.checkedAt ||
            Date.now() - evidence.checkedAt > 5 * 60_000 ||
            Date.now() >= (evidence.expiresAt ?? Infinity))
            ? 'stale'
            : evidence.status,
      };
    return {
      status: nativeAuth ? 'unsupported' : 'not-checked',
      source: nativeAuth
        ? 'isolated-native-auth'
        : profile.credentialRef
          ? 'host-account-read'
          : 'openshell-provider-grant',
      checkedAt: null,
      expiresAt: null,
      configuredIdentity: { email: profile.email, planType: profile.planType },
      observedIdentity: null,
      profileRevision,
      explanation: nativeAuth
        ? 'Native ChatGPT sign-in must be checked by its isolated personal connection.'
        : profile.credentialRef
          ? 'Sign-in has not been checked. The identity is configured, not observed.'
          : 'Connection has not been checked. The identity is configured, not observed.',
    };
  }

  /** Reads provider inventory and refresh status only. Never creates a sandbox or refreshes credentials. */
  async checkSignIn(signal: AbortSignal): Promise<void> {
    await Promise.all(
      this.profiles
        .filter((profile) => profile.provider === 'anthropic-claude')
        .map(async (profile) => {
          const evidence = this.signIn(profile);
          const generation = beginSignInCheck(evidence.profileRevision);
          try {
            signal.throwIfAborted();
            const env = this.sdkEnv(
              this.resolve(profile.id, profile.models[0].id, true),
              Object.fromEntries(
                ['HOME', 'PATH', 'TMPDIR'].flatMap((key) =>
                  process.env[key] === undefined ? [] : [[key, process.env[key]!]],
                ),
              ),
            );
            const { discoverClaudeModels } = await import('./claude-model-discovery.js');
            await discoverClaudeModels(env, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
            signal.throwIfAborted();
            this.recordSignIn(
              evidence.profileRevision,
              {
                ...evidence,
                status: 'verified',
                checkedAt: Date.now(),
                observedIdentity: { email: profile.email, planType: profile.planType },
                explanation:
                  'The native Claude sign-in and chat runtime match this configured subscription account.',
              },
              generation,
            );
          } catch (cause) {
            const failure =
              cause instanceof ClaudeSubscriptionSignInError
                ? cause
                : new ClaudeSubscriptionSignInError(
                    signal.aborted ? 'cancelled' : 'native_command_failed',
                    { cause },
                  );
            const diagnostic = {
              ...failure.telemetry(),
              accountId: profile.id,
              profileRevision: evidence.profileRevision,
            };
            const log = createLogger('account-profiles');
            if (signal.aborted)
              log.debug('Claude subscription sign-in verification cancelled', diagnostic);
            else log.warn('Claude subscription sign-in verification failed', diagnostic);
            this.recordSignIn(
              evidence.profileRevision,
              {
                ...evidence,
                status: 'failed',
                checkedAt: Date.now(),
                observedIdentity: null,
                explanation: signal.aborted
                  ? 'Claude sign-in check was cancelled. Check again when ready.'
                  : `Claude sign-in could not be verified. Check the connection diagnostics and retry. Reference: ${failure.diagnosticId}`,
              },
              generation,
            );
            if (signal.aborted) signal.throwIfAborted();
          }
        }),
    );
    await Promise.all(
      this.profiles
        .filter(
          (profile) =>
            profile.provider === 'openai-codex' &&
            this.options.codexEnabled &&
            !profile.nativeAuth &&
            !profile.credentialRef,
        )
        .map(async (profile) => {
          if (profile.provider !== 'openai-codex') return;
          const evidence = this.signIn(profile);
          const generation = beginSignInCheck(evidence.profileRevision);
          const deadline = new AbortController();
          const timer = setTimeout(() => deadline.abort(), this.options.signInTimeoutMs ?? 3_000);
          const checkSignal = AbortSignal.any([signal, deadline.signal]);
          try {
            checkSignal.throwIfAborted();
            const runtime = openShellRuntimeConfig(process.env);
            if (!runtime) throw new Error('OpenShell runtime is unavailable');
            const manager = new OpenShellRuntimeManager({
              ...runtime,
              serviceProviders: [],
              account: {
                kind: 'chatgpt-subscription',
                provider: profile.sandboxProvider!,
                providerType: 'openai-codex-oauth',
                providerId: profile.sandboxProviderId!,
                grantId: profile.sandboxGrantId!,
                model: profile.models[0].id,
              },
            });
            const expiresAt = await withDiscoveryDeadline(
              () => manager.verifySubscriptionSignIn(checkSignal),
              checkSignal,
            );
            checkSignal.throwIfAborted();
            this.recordSignIn(
              evidence.profileRevision,
              {
                ...evidence,
                status: 'verified',
                checkedAt: Date.now(),
                expiresAt,
                explanation:
                  'Your OpenShell connection is valid. Email and plan come from your account settings; model and tool access are checked separately.',
              },
              generation,
            );
          } catch {
            this.recordSignIn(
              evidence.profileRevision,
              {
                ...evidence,
                status: 'failed',
                checkedAt: Date.now(),
                observedIdentity: null,
                expiresAt: null,
                explanation: checkSignal.aborted
                  ? 'Connection check timed out or was cancelled. Retry later.'
                  : 'The configured subscription provider and grant could not be verified. Check the connection settings and retry.',
              },
              generation,
            );
          } finally {
            clearTimeout(timer);
          }
        }),
    );
  }

  /** GitHub controller publication does not mount sandbox credentials. Other services retain their sandbox ceiling. */
  connectionEligibleIds(templateId?: string): string[] {
    if (templateId === 'github-readonly') return this.catalog().map((account) => account.id);
    const visible = new Set(this.catalog().map((account) => account.id));
    return this.profiles
      .filter(
        (profile) =>
          visible.has(profile.id) &&
          (profile.provider === 'openai' || profile.provider === 'openai-codex') &&
          !!profile.sandboxProvider,
      )
      .map((profile) => profile.id);
  }

  /** Sandbox provider labels active in this deployment for lifecycle telemetry. */
  openShellSandboxProviders(): string[] {
    const visible = new Set(this.catalog().map((account) => account.id));
    return [
      ...new Set(
        this.profiles.flatMap((profile) => {
          if (
            !visible.has(profile.id) ||
            (profile.provider !== 'openai' && profile.provider !== 'openai-codex') ||
            !profile.sandboxProvider
          )
            return [];
          return [profile.sandboxProvider];
        }),
      ),
    ];
  }

  /** Legacy requests use the server's Vertex route, not any other account's models. */
  legacyModels(projectId: string | undefined, region: string, credentialRef: string | undefined) {
    // Ambient ADC can resolve through several sources; do not guess a profile identity.
    if (!projectId || !credentialRef) return undefined;
    const profiles = this.profiles.filter(
      (p) =>
        p.provider === 'anthropic-vertex' &&
        p.projectId === projectId &&
        p.region === region &&
        p.credentialRef === credentialRef,
    );
    if (profiles.length > 1) throw new Error('Ambiguous legacy Vertex account profiles');
    return profiles[0]?.models;
  }

  async refresh(force = false, options: { discoverApi?: boolean; accountId?: string } = {}) {
    await Promise.all(
      this.profiles
        .filter((p) => !options.accountId || p.id === options.accountId)
        .filter(
          (p) =>
            p.provider === 'anthropic-claude' ||
            (p.provider === 'openai' && !p.connection && options.discoverApi !== false) ||
            (p.provider === 'openai-codex' && this.options.codexEnabled),
        )
        .map((profile) =>
          refreshModels(
            JSON.stringify(profile),
            async () => {
              if (profile.provider === 'anthropic-claude')
                return this.discoverSubscriptionModels(profile);
              if (profile.provider === 'openai') return this.discoverApiModels(profile);
              if (profile.provider !== 'openai-codex') return profile.models;
              return this.discoverCodexModels(profile);
            },
            force,
          ),
        ),
    );
  }

  private async discoverSubscriptionModels(profile: z.infer<typeof ClaudeProfile>) {
    const deadline = new AbortController();
    const timeout = setTimeout(
      () => deadline.abort(new Error('Claude model discovery timed out')),
      this.options.modelDiscoveryTimeoutMs ?? 10_000,
    );
    try {
      const env = this.sdkEnv(
        this.resolve(profile.id, profile.models[0].id, true),
        Object.fromEntries(
          ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL'].flatMap((key) =>
            process.env[key] === undefined ? [] : [[key, process.env[key]!]],
          ),
        ),
      );
      // Keep native SDK and credential-boundary initialization out of other accounts.
      const { discoverClaudeModels } = await import('./claude-model-discovery.js');
      const models = await discoverClaudeModels(env, deadline.signal);
      // Configured ordering remains the account default when native discovery includes it.
      const configured = new Map(
        profile.models.map((model, index) => [model.id, { model, index }]),
      );
      return models
        .map((model) => {
          const effort = configured.get(model.id)?.model.defaultReasoningEffort;
          return {
            ...model,
            ...(effort && model.reasoningEfforts?.includes(effort)
              ? { defaultReasoningEffort: effort }
              : {}),
          };
        })
        .sort(
          (a, b) =>
            (configured.get(a.id)?.index ?? profile.models.length) -
            (configured.get(b.id)?.index ?? profile.models.length),
        );
    } catch (cause) {
      createLogger('account-profiles').warn('Claude model discovery failed', {
        accountId: profile.id,
        code: 'claude_model_discovery_failed',
        stage: 'claude_model_discovery',
        reason: deadline.signal.aborted ? 'timeout' : 'native_metadata_unavailable',
        ...(cause instanceof ClaudeSubscriptionSignInError
          ? { signIn: cause.telemetry() }
          : { errorType: cause instanceof Error ? cause.name : 'unknown' }),
      });
      if (cause instanceof ClaudeSubscriptionSignInError)
        throw new ModelDiscoveryError(cause.diagnosticId, { cause });
      throw cause;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Metadata-only control-plane request using this account's explicit key reference. */
  private async discoverApiModels(
    profile: Extract<z.infer<typeof Profile>, { provider: 'openai' }>,
  ) {
    const deadline = new AbortController();
    const timeout = setTimeout(
      () => deadline.abort(),
      this.options.modelDiscoveryTimeoutMs ?? MODEL_DISCOVERY_TIMEOUT_MS,
    );
    try {
      const key = await withDiscoveryDeadline(async () => {
        if (!process.env.MITZO_KEYCHAIN_HELPER) return credentials.resolve(profile.credentialRef);
        // Loading account metadata must not initialize a credential controller.
        const { KeychainRotationCredentials } = await import('./keychain-rotation-credentials.js');
        return (
          await new KeychainRotationCredentials().read(profile.credentialRef, deadline.signal)
        ).value;
      }, deadline.signal);
      const models = await withDiscoveryDeadline(
        () => discoverOpenAIModels(key, deadline.signal),
        deadline.signal,
      );
      // Configured presentation/capabilities are retained only for models the key still lists.
      return models.map(
        (model) =>
          profile.models.find((entry) => entry.id === model.id) ?? {
            ...model,
            // Enrollment also carries Codex-only levels; API requests stop at max.
            reasoningEfforts: model.reasoningEfforts?.filter((effort) => effort !== 'ultra'),
          },
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Model discovery is deliberately account-scoped, not conversation-scoped.
   * The named sandbox is reusable for the one-hour catalog cache and distinct
   * from chat runtimes. OpenShell validates the selected provider/grant before
   * it is created or reused; only that inference provider is attached. A route
   * identity hash includes the deployed runtime image and its locked digest,
   * so discovery upgrades alongside new chat runtimes. It also prevents a retained
   * sandbox from blocking a rebinding under the same profile ID. It is retained
   * by OpenShell beyond the one-hour catalog cache; runtime/provider/grant rotation
   * produces a new retained sandbox and the old
   * one remains subject to the established OpenShell sandbox lifecycle/cleanup. */
  private async launchBrokeredModelDiscovery(
    profile: Extract<z.infer<typeof Profile>, { provider: 'openai-codex' }>,
    signal: AbortSignal,
  ) {
    const configuredRuntime = openShellRuntimeConfig(process.env);
    if (!configuredRuntime)
      throw new Error('OpenShell runtime configuration is required for brokered model discovery');
    if (
      !profile.sandboxProvider ||
      profile.sandboxProviderType !== 'openai-codex-oauth' ||
      !profile.sandboxProviderId ||
      !profile.sandboxGrantId
    )
      throw new Error('Brokered subscription binding is incomplete');
    const account: OpenShellAccountRoute = {
      kind: 'chatgpt-subscription',
      provider: profile.sandboxProvider,
      providerType: profile.sandboxProviderType,
      providerId: profile.sandboxProviderId,
      grantId: profile.sandboxGrantId,
      model: profile.models[0].id,
    };
    const manager = new OpenShellRuntimeManager({
      ...configuredRuntime,
      // Model listing does not need host service providers or compiled context.
      serviceProviders: [],
      account,
    });
    const routeIdentity = createHash('sha256')
      .update(
        JSON.stringify([
          profile.sandboxProvider,
          profile.sandboxProviderType,
          profile.sandboxProviderId,
          profile.sandboxGrantId,
          configuredRuntime.image,
          (configuredRuntime.seedStackManifest?.runtime as Record<string, unknown> | undefined)
            ?.digest,
          configuredRuntime.gateway,
          configuredRuntime.workspace,
        ]),
      )
      .digest('hex');
    const runtime = await manager.ensure(`model-discovery:${profile.id}:${routeIdentity}`, signal);
    return CodexAppServerClient.launchOpenShell(runtime);
  }

  private async discoverCodexModels(
    profile: Extract<z.infer<typeof Profile>, { provider: 'openai-codex' }>,
  ) {
    if (profile.nativeAuth)
      throw new Error('Native ChatGPT model discovery requires the isolated Symposium runtime');
    // Controller mode is validated before app imports. Discovery must never
    // bypass ordinary dispatch isolation through startup or catalog refresh.
    if (process.env.MITZO_SYMPOSIUM_CUSTODIAN_CONTROLLER === '1' && profile.credentialRef)
      throw new Error('Custodian model discovery requires a brokered OpenShell account');
    const deadline = new AbortController();
    const timeout = setTimeout(
      () => deadline.abort(),
      this.options.modelDiscoveryTimeoutMs ?? MODEL_DISCOVERY_TIMEOUT_MS,
    );
    let client:
      | ReturnType<typeof CodexAppServerClient.launch>
      | ReturnType<typeof CodexAppServerClient.launchOpenShell>
      | undefined;
    let hostIdentityVerified = false;
    const hostEvidence = profile.credentialRef ? this.signIn(profile) : undefined;
    const hostGeneration = hostEvidence
      ? beginSignInCheck(hostEvidence.profileRevision)
      : undefined;
    try {
      const hostRuntime =
        profile.credentialRef && process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED === '1'
          ? new OrdinaryLocalCodexHostRuntime()
          : undefined;
      const hostObservation = await hostRuntime?.observe();
      client = profile.credentialRef
        ? hostObservation
          ? CodexAppServerClient.launchPreflight(
              profile.credentialRef,
              hostObservation.executablePath,
            )
          : CodexAppServerClient.launch(profile.credentialRef)
        : await this.launchBrokeredModelDiscovery(profile, deadline.signal);
      await withDiscoveryDeadline(() => client!.initialize(), deadline.signal);
      // Brokered account/read does not identify the configured host login.
      // Its OpenShell provider/grant was verified before launch instead.
      if (profile.credentialRef)
        await withDiscoveryDeadline(
          () =>
            verifyCodexAccount(client!, {
              accountId: profile.id,
              accountLabel: profile.label,
              credentialRef: profile.credentialRef,
              email: profile.email,
              planType: profile.planType,
              workspaceId: profile.workspaceId,
              sandboxProvider: profile.sandboxProvider,
              model: profile.models[0].id,
            }),
          deadline.signal,
        );
      if (profile.credentialRef) {
        hostIdentityVerified = true;
        const evidence = hostEvidence!;
        this.recordSignIn(
          evidence.profileRevision,
          {
            ...evidence,
            status: 'verified',
            checkedAt: Date.now(),
            observedIdentity: { email: profile.email, planType: profile.planType },
            explanation:
              'ChatGPT reported this email and plan at the recorded time. Model and tool access are checked separately.',
          },
          hostGeneration!,
        );
      }
      const models = await readCodexModels({
        request: (method, params) =>
          withDiscoveryDeadline(() => client!.request(method, params), deadline.signal),
      });
      hostRuntime?.assertCurrentSync();
      return models;
    } catch (error) {
      if (profile.credentialRef && !hostIdentityVerified) {
        const evidence = hostEvidence!;
        this.recordSignIn(
          evidence.profileRevision,
          {
            ...evidence,
            status: 'failed',
            checkedAt: Date.now(),
            observedIdentity: null,
            explanation:
              'The configured ChatGPT email and plan could not be verified. Check sign-in and retry.',
          },
          hostGeneration!,
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      client?.close();
    }
  }

  resolve(accountId: string, model?: string, configured = false): AccountBinding {
    const profile = this.profiles.find((p) => p.id === accountId);
    if (!profile)
      throw new Error('Account is unavailable. Select a configured account for a new task.');
    if (profile.provider === 'openai-codex' && !this.options.codexEnabled)
      throw new Error('Codex execution is not enabled; development acceptance is required');
    const selectableModels = supportedModels(
      profile,
      configured || profile.provider === 'anthropic-vertex' || profile.provider === 'anthropic-api'
        ? profile.models
        : (cachedModels(JSON.stringify(profile))?.models ?? profile.models),
    );
    if (!model || !selectableModels.some((m) => m.id === model)) {
      throw new Error('Model is unavailable for this account. Select a model from its catalog.');
    }
    const profileRevision = routingRevision(profile);
    return {
      accountId,
      accountLabel: profile.label,
      provider: profile.provider,
      model,
      profileRevision,
    };
  }

  validateModelSelection(
    binding: AccountBinding,
    model: string,
    reasoningEffort?: string | null,
  ): void {
    const current = this.resolve(binding.accountId, model);
    if (
      current.provider !== binding.provider ||
      current.profileRevision !== binding.profileRevision
    )
      throw new Error('Account configuration changed');
    if (!reasoningEffort) return;
    const entry = this.catalog()
      .find((account) => account.id === binding.accountId)
      ?.models.find((candidate) => candidate.id === model);
    if (!entry?.reasoningEfforts?.includes(reasoningEffort))
      throw new Error('Thinking level unavailable for this model');
  }

  /** Whether the account's selected model accepts image input blocks. A model
   * missing from the catalog falls back to the shared reviewed allowlist (the
   * API can report a full id for an alias selection, which the catalog lists
   * under its alias); a model unknown to both is conservatively text-only.
   * `resolve` owns the model-availability refusal, so this answers capability,
   * not existence. A legacy spec's `:effort` suffix is stripped the same way
   * the server parses model specs, so a raw spec selection resolves like its
   * parsed model. */
  /** Whether the account id resolves to a configured profile. */
  has(accountId: string): boolean {
    return this.profiles.some((profile) => profile.id === accountId);
  }

  modelAcceptsImages(accountId: string, model?: string): boolean {
    const profile = this.profiles.find((p) => p.id === accountId);
    if (!profile || !model) return false;
    const models = supportedModels(
      profile,
      cachedModels(JSON.stringify(profile))?.models ?? profile.models,
    );
    const entry =
      models.find((candidate) => candidate.id === model) ??
      models.find((candidate) => candidate.id === normalizeModelSpecId(model));
    return entry?.inputImages ?? profileModelAcceptsImages(profile, { id: model });
  }

  resume(binding: AccountBinding): AccountBinding {
    const current = this.resolve(
      binding.accountId,
      binding.model,
      this.profiles.some(
        (p) => p.id === binding.accountId && p.models.some((m) => m.id === binding.model),
      ),
    );
    if (current.profileRevision !== binding.profileRevision) {
      throw new Error(
        'Account configuration changed. Start a new task to select the account explicitly.',
      );
    }
    return binding;
  }

  /** Native history/source custody validates routing independently of its
   * historical model key. This never authorizes an inference selection.
   */
  resumeRouting(binding: AccountBinding): AccountBinding {
    const profile = this.profiles.find((entry) => entry.id === binding.accountId);
    if (
      !profile ||
      profile.provider !== binding.provider ||
      routingRevision(profile) !== binding.profileRevision ||
      (profile.provider === 'openai-codex' && !this.options.codexEnabled)
    )
      throw new Error('Account configuration changed');
    return structuredClone(binding);
  }

  /** A routing-fenced private cost estimate; this never invokes a provider. */
  paidReasoningRate(binding: AccountBinding): z.infer<typeof PaidReasoningRate> | undefined {
    this.resumeRouting(binding);
    const rate = this.profiles.find((profile) => profile.id === binding.accountId)
      ?.paidReasoningRates?.[binding.model];
    return rate ? structuredClone(rate) : undefined;
  }

  validateModel(binding: AccountBinding, model: string, reasoningEffort?: string | null): void {
    const entry = this.catalog()
      .find((account) => account.id === binding.accountId)
      ?.models.find((candidate) => candidate.id === model);
    if (reasoningEffort && (!entry || !entry.reasoningEfforts?.includes(reasoningEffort)))
      throw new Error('Thinking level unavailable for this model');
    const current = this.resolve(binding.accountId, model);
    if (
      current.provider !== binding.provider ||
      current.profileRevision !== binding.profileRevision
    )
      throw new Error('Account configuration changed');
  }

  codexProfile(binding: AccountBinding): CodexAccountProfile {
    this.resume(binding);
    return this.projectCodexProfile(binding);
  }
  /** Shared local Codex engine; API billing retains its existing credential owner. */
  localCodexProfile(binding: AccountBinding, historical = false): CodexAccountProfile {
    if (binding.provider !== 'openai')
      return historical ? this.codexRoutingProfile(binding) : this.codexProfile(binding);
    this.harnessConnection(binding);
    if (historical) this.apiRoutingProfile(binding);
    else this.apiProfile(binding, { allowCustomEndpoint: true });
    return {
      accountId: binding.accountId,
      accountLabel: binding.accountLabel,
      email: 'api',
      planType: 'api',
      model: binding.model,
    };
  }
  /** Physical/native routing only; callers must validate the actual command model separately. */
  codexRoutingProfile(binding: AccountBinding): CodexAccountProfile {
    this.resumeRouting(binding);
    return this.projectCodexProfile(binding);
  }
  private projectCodexProfile(binding: AccountBinding): CodexAccountProfile {
    const profile = this.profiles.find((p) => p.id === binding.accountId);
    if (!profile || profile.provider !== 'openai-codex') throw new Error('Not a Codex account');
    return {
      accountId: profile.id,
      accountLabel: profile.label,
      ...(profile.nativeAuth ? { nativeAuth: profile.nativeAuth } : {}),
      credentialRef: profile.credentialRef,
      email: profile.email,
      planType: profile.planType,
      ...(profile.workspaceId ? { workspaceId: profile.workspaceId } : {}),
      ...(profile.sandboxProvider ? { sandboxProvider: profile.sandboxProvider } : {}),
      ...(profile.sandboxProviderType ? { sandboxProviderType: profile.sandboxProviderType } : {}),
      ...(profile.sandboxProviderId ? { sandboxProviderId: profile.sandboxProviderId } : {}),
      ...(profile.sandboxGrantId ? { sandboxGrantId: profile.sandboxGrantId } : {}),
      model: binding.model,
    };
  }

  googleProfile(binding: AccountBinding) {
    this.resume(binding);
    const profile = this.profiles.find((p) => p.id === binding.accountId);
    if (!profile || profile.provider !== 'google-vertex')
      throw new Error('Not a Google Vertex account');
    return {
      projectId: profile.projectId,
      region: profile.region,
      credentialRef: profile.credentialRef,
    };
  }

  /** Configuration-only projection. No credentials, target or process ownership. */
  harnessConnection(binding: AccountBinding) {
    this.resumeRouting(binding);
    const profile = this.profiles.find((p) => p.id === binding.accountId)!;
    if (profile.provider === 'openai') return apiHarnessConnection(profile.connection);
    if (profile.provider === 'openai-codex') return subscriptionHarnessConnection();
    throw Error('Account requires its existing provider harness');
  }

  apiCredential(binding: AccountBinding) {
    return this.apiProfile(binding).credentialRef;
  }

  /** All configured identities remain reserved, independently of credential mutation eligibility. */
  configuredAccountIds(): readonly string[] {
    return this.profiles.map((profile) => profile.id);
  }

  /** All API resource custody, independent of endpoint or key-rotation eligibility. */
  openAIKeyResourceAccounts(): readonly import('./openai-key-management.js').OpenAIKeyResourceAccount[] {
    return Object.freeze(
      this.profiles.flatMap((profile) =>
        profile.provider === 'openai'
          ? [
              Object.freeze({
                id: profile.id,
                profileRevision: routingRevision(profile),
                credentialRef: Object.freeze(structuredClone(profile.credentialRef)),
                providerName: profile.sandboxProvider,
                providerId: profile.sandboxProviderId,
              }),
            ]
          : [],
      ),
    );
  }

  /** Legacy rotation only; fresh enrolled custody has its own immutable readiness authority. */
  openAIKeyManagementAccounts(): import('./openai-key-management.js').ManagedOpenAIAccount[] {
    return this.profiles.flatMap((profile) =>
      profile.provider === 'openai' &&
      !profile.connection &&
      !this.isEnrolledOpenAIAccount(profile.id)
        ? [
            {
              id: profile.id,
              label: profile.label,
              credentialRef: profile.credentialRef,
              providerName: profile.sandboxProvider ?? '',
              providerId: profile.sandboxProviderId ?? '',
            },
          ]
        : [],
    );
  }

  /** Routing custody is independent of a completed historical inference model. */
  apiRoutingProfile(binding: AccountBinding) {
    this.resumeRouting(binding);
    const profile = this.profiles.find((p) => p.id === binding.accountId);
    if (!profile || profile.provider !== 'openai') throw Error('Not an OpenAI API account');
    return {
      credentialRef: profile.credentialRef,
      ...(profile.connection ? { connection: structuredClone(profile.connection) } : {}),
      sandboxProvider: profile.sandboxProvider,
      sandboxProviderId: profile.sandboxProviderId,
    };
  }

  apiProfile(binding: AccountBinding, options?: { allowCustomEndpoint: boolean }) {
    this.resume(binding);
    const profile = this.profiles.find((p) => p.id === binding.accountId);
    if (!profile || profile.provider !== 'openai') throw new Error('Not an OpenAI API account');
    if (profile.connection) {
      if (!options?.allowCustomEndpoint)
        throw Error('Custom endpoint requires the shared Codex harness');
      apiHarnessConnection(profile.connection);
    }
    return {
      credentialRef: profile.credentialRef,
      ...(profile.connection ? { connection: structuredClone(profile.connection) } : {}),
      sandboxProvider: profile.sandboxProvider,
      sandboxProviderId: profile.sandboxProviderId,
    };
  }

  /** A process-local Vertex route; host ADC remains outside the sandbox. */
  vertexSandboxRoute(binding: AccountBinding) {
    this.resume(binding);
    const profile = this.profiles.find((p) => p.id === binding.accountId);
    if (!profile || profile.provider !== 'anthropic-vertex')
      throw new Error('Not a Claude Vertex account');
    if (!profile.sandboxProvider)
      throw new Error('Claude Vertex account has no explicit OpenShell sandbox provider');
    if (!profile.sandboxProviderId)
      throw new Error('Claude Vertex account has no pinned OpenShell provider identity');
    return {
      provider: profile.sandboxProvider,
      providerId: profile.sandboxProviderId,
      projectId: profile.projectId,
      region: profile.region,
      model: binding.model,
    };
  }

  sdkEnv(binding: AccountBinding, base: Record<string, string>): Record<string, string> {
    this.resumeRouting(binding);
    const profile = this.profiles.find((p) => p.id === binding.accountId)!;
    if (profile.provider === 'openai-codex')
      throw new Error('Codex accounts require the subscription runtime');
    if (profile.provider === 'openai')
      throw new Error('OpenAI API accounts require their native runtime');
    if (profile.provider === 'google-vertex')
      throw new Error('Google Vertex accounts require their native runtime');
    const env = { ...base };
    // Remove inherited alternate billing/routing controls before setting the chosen profile.
    for (const key of Object.keys(env)) {
      if (
        /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_|VERTEX_REGION_|GOOGLE_|GCLOUD_)/.test(
          key,
        ) ||
        [
          // Controller-only publishing authority is independent of inference routing.
          'GH_TOKEN',
          'GITHUB_TOKEN',
          'CLOUD_ML_REGION',
          'CLAUDE_CODE_OAUTH_TOKEN',
          'CLAUDE_CONFIG_DIR',
          'MITZO_CLAUDE_EXPECTED_EMAIL',
          'MITZO_CLAUDE_EXPECTED_PLAN',
          'MITZO_ANTHROPIC_API_CUSTODY',
          'GOOGLE_API_KEY',
          'GOOGLE_APPLICATION_CREDENTIALS',
          'GOOGLE_CLOUD_QUOTA_PROJECT',
          'GOOGLE_CLOUD_PROJECT',
          'GCLOUD_PROJECT',
        ].includes(key)
      )
        delete env[key];
    }
    if (profile.provider === 'anthropic-api')
      return {
        ...env,
        CLAUDE_CODE_USE_VERTEX: '0',
        // The locked SDK removes billing credentials from native tool children
        // only when its subprocess scrub mechanism is explicitly enabled.
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
        ANTHROPIC_BASE_URL: profile.connection.endpoint,
        MITZO_ANTHROPIC_API_CUSTODY: JSON.stringify({
          kind: 'anthropic-api-key',
          version: 1,
          endpoint: profile.connection.endpoint,
          authentication: profile.connection.authentication,
          credentialRef: profile.credentialRef,
          credentialVersion: profile.credentialVersion,
        }),
      };
    if (profile.provider === 'anthropic-claude')
      return {
        ...env,
        CLAUDE_CONFIG_DIR: profile.credentialRef,
        MITZO_CLAUDE_EXPECTED_EMAIL: profile.email,
        MITZO_CLAUDE_EXPECTED_PLAN: profile.planType,
      };
    // Preserve the operator's existing Vertex history root, but never carry a
    // personal account's selected directory into a work session.
    const vertexConfigDirectory = base.MITZO_CLAUDE_EXPECTED_EMAIL
      ? undefined
      : base.CLAUDE_CONFIG_DIR;
    return {
      ...env,
      ...(vertexConfigDirectory ? { CLAUDE_CONFIG_DIR: vertexConfigDirectory } : {}),
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: profile.projectId,
      CLOUD_ML_REGION: profile.region,
      GOOGLE_APPLICATION_CREDENTIALS: profile.credentialRef,
    };
  }
}

/** Generated custody coordinates can only originate in the retained registry. */
function claimsEnrolledOpenAIResources(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Record<string, unknown>;
  const reference =
    profile.credentialRef && typeof profile.credentialRef === 'object'
      ? (profile.credentialRef as Record<string, unknown>)
      : undefined;
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  return (
    (typeof profile.id === 'string' && new RegExp('^openai-' + uuid + '$', 'i').test(profile.id)) ||
    (typeof profile.sandboxProvider === 'string' &&
      new RegExp('^mitzo-openai-' + uuid + '$', 'i').test(profile.sandboxProvider)) ||
    (typeof reference?.service === 'string' &&
      reference.service.startsWith('mitzo.openai.enrollment.'))
  );
}

/** A file contains profiles and credential references, never credential values. */
export function loadAccountProfiles(): AccountProfiles {
  const managedClaude = readManagedClaudeProfiles();
  if (process.env.MITZO_ACCOUNT_PROFILES_FILE) {
    try {
      const configured: unknown = JSON.parse(
        readFileSync(process.env.MITZO_ACCOUNT_PROFILES_FILE, 'utf8'),
      );
      if (!Array.isArray(configured)) throw new Error('Invalid account profiles');
      if (configured.some(claimsEnrolledOpenAIResources))
        throw new Error('Enrolled OpenAI resources require their retained registry');
      const registryPath = process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB;
      if (registryPath && !isAbsolute(registryPath))
        throw new Error('Enrollment registry must be absolute');
      if (registryPath) protectCodexProfileRoots([dirname(registryPath)]);
      const enrolled = registryPath ? readReadyOpenAIAccountProfiles(registryPath, configured) : [];
      return new AccountProfiles([...configured, ...enrolled, ...managedClaude], {
        enrolledOpenAIAccountIds: new Set(enrolled.map((profile) => profile.id)),
        codexEnabled:
          process.env.MITZO_CODEX_ENABLED === '1' ||
          (process.env.MITZO_CODEX_DEV_ENABLED === '1' && process.env.NODE_ENV !== 'production'),
      });
    } catch {
      // Raw parser/schema errors may contain credential material from an invalid profile.
      throw new Error(
        'Cannot load account profiles. Check MITZO_ACCOUNT_PROFILES_FILE on the Mac.',
      );
    }
  }
  if (process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB)
    throw new Error(
      'Cannot load account profiles. Enrollment requires MITZO_ACCOUNT_PROFILES_FILE.',
    );
  // Existing Vertex project configuration supplies a visible, explicitly selected billing
  // profile; catalog presence alone never launches a request. Set CLAUDE_CODE_USE_VERTEX=0 to hide it.
  const projectId = process.env.ANTHROPIC_VERTEX_PROJECT_ID;
  if (!projectId || process.env.CLAUDE_CODE_USE_VERTEX === '0')
    return new AccountProfiles(managedClaude);
  return new AccountProfiles([
    {
      id: 'vertex-default',
      label: 'Vertex AI · Google Cloud billing',
      provider: 'anthropic-vertex',
      projectId,
      region: process.env.CLOUD_ML_REGION || 'us-east5',
      credentialRef:
        process.env.GOOGLE_APPLICATION_CREDENTIALS ||
        join(homedir(), '.config/gcloud/application_default_credentials.json'),
      models: LEGACY_MODELS.map(({ id, label }) => ({ id, label })),
    },
    ...managedClaude,
  ]);
}

export const LEGACY_MODELS = [
  { id: 'claude-opus-4-6', label: 'Opus 4.6', desc: 'Most capable' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', desc: 'Balanced' },
  { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', desc: 'Previous Sonnet' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', desc: 'Fastest' },
];

/** Legacy sessions stay on their existing route; explicit bindings cannot be switched. */
export function resolveAccountSelection(
  selection: { accountId?: string; model?: string },
  stored?: AccountBinding | null,
  resuming = false,
  profiles?: AccountProfiles,
): AccountBinding | undefined {
  if (stored) {
    if (stored.profileRevision === 'invalid' && stored.provider === 'unavailable')
      throw new Error(
        'Stored account binding is corrupt. Start a new task or repair its metadata.',
      );
    if (selection.accountId && selection.accountId !== stored.accountId) {
      throw new Error(
        'This task is bound to its original account. Start a new task to change accounts.',
      );
    }
    if (selection.accountId && selection.model) {
      const next = (profiles ?? loadAccountProfiles()).resolve(stored.accountId, selection.model);
      if (next.profileRevision !== stored.profileRevision)
        throw new Error('Account configuration changed');
    }
    // Legacy clients attach their global model preference without an account ID.
    // Ignore that hint for bound tasks; only an explicit account selection may request a switch.
    return (profiles ?? loadAccountProfiles()).resume(stored);
  }
  if (!selection.accountId) return undefined;
  if (resuming) throw new Error('Existing legacy tasks cannot change accounts. Start a new task.');
  return (profiles ?? loadAccountProfiles()).resolve(selection.accountId, selection.model);
}

/** Normalize the model and reasoning pair once for startup admission and dispatch. */
export function resolveEffectiveAccountSelection(
  selection: {
    accountId?: string;
    model?: string;
    reasoningEffort?: string | null;
  },
  stored: { selectedModel?: string | null; reasoningEffort?: string | null } | null | undefined,
  binding: AccountBinding | undefined,
): { model?: string; reasoningEffort?: string | null } {
  if (!binding) {
    return { model: selection.model, reasoningEffort: selection.reasoningEffort };
  }
  const storedModel = stored?.selectedModel ?? binding.model;
  if (!selection.accountId) {
    return {
      model: storedModel,
      reasoningEffort: stored?.reasoningEffort ?? undefined,
    };
  }
  return {
    model: selection.model ?? storedModel,
    reasoningEffort:
      selection.reasoningEffort !== undefined
        ? selection.reasoningEffort
        : selection.model && selection.model !== storedModel
          ? null
          : (stored?.reasoningEffort ?? undefined),
  };
}
