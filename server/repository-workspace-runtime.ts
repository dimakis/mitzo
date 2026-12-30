import {
  captureOrdinaryRepositoryPreparation,
  assertOrdinaryRepositoryPreparation,
  assertOrdinarySilentPreparationAuthority,
} from './ordinary-repository-preparation-authority.js';
import { inspectGithubRepositorySource } from './github-repository-source.js';
import { trustedGitHubReadBroker } from './trusted-native-operation.js';
import { githubRepositoryConnections } from './github-repository-connections.js';
import type { Connection } from './connections-store.js';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { loadRepoConfig } from './repo-config.js';
import type { AccountBinding } from '@mitzo/protocol';
import { loadAccountProfiles } from './account-profiles.js';
import { getConnectionsRuntime } from './connections-runtime.js';
import { codexPrivateDirectory } from './codex-private-path.js';
import { RepositoryWorkspaces } from './repository-workspaces.js';

let service: RepositoryWorkspaces | undefined;
let idleReleased = false;
/** Release only the existing idle singleton; never create persistence to close it. */
export function closeIdleRepositoryWorkspaces(): void {
  if (!service) return;
  service.closeIdle();
  idleReleased = true;
}
export function repositoryWorkspacesEnabled() {
  return process.env.MITZO_REPOSITORY_WORKSPACES_ENABLED === '1';
}
export function repositoryWorkspaceBinding(accountId: string, model: string) {
  const profiles = loadAccountProfiles();
  const binding = profiles.resolve(accountId, model);
  if (
    !['openai', 'openai-codex'].includes(binding.provider) &&
    !(
      ['anthropic-vertex', 'anthropic-claude', 'anthropic-api'].includes(binding.provider) &&
      process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED === '1' &&
      profiles
        .ordinaryLocalVertexInventory()
        .some(
          (entry) =>
            entry.account.accountId === binding.accountId &&
            entry.account.profileRevision === binding.profileRevision,
        )
    ) &&
    !(
      binding.provider === 'google-vertex' &&
      process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED === '1' &&
      profiles
        .ordinaryLocalGeminiInventory()
        .some(
          (entry) =>
            entry.account.accountId === binding.accountId &&
            entry.account.profileRevision === binding.profileRevision,
        )
    )
  )
    throw new Error('Selected account is unavailable for repository chats');
  if (binding.provider === 'openai-codex' && profiles.codexProfile(binding).nativeAuth)
    throw new Error('Native Symposium accounts are unavailable for ordinary repository chats');
  return binding;
}
export function configuredLocalRepositories(): Readonly<Record<string, string>> {
  const base = process.env.REPO_PATH;
  return base ? { ...loadRepoConfig(base).repos, primary: base } : {};
}
/** Host configuration supplies search hints, never filesystem read grants. */
export function configuredLocalRepositoryDiscovery(workspace: string): {
  repositoryCatalog: Readonly<Record<string, string>>;
  discoveryRoots: string[];
} {
  const base = process.env.REPO_PATH;
  const config = base ? loadRepoConfig(base) : undefined;
  const repositoryCatalog: Readonly<Record<string, string>> = base
    ? { ...config?.repos, primary: base }
    : {};
  const candidates = [
    workspace,
    ...(config?.roots ?? []).map((root) => root.path),
    ...Object.values(repositoryCatalog).map((path) => dirname(path)),
  ];
  const discoveryRoots = [
    ...new Set(
      candidates.filter(
        (path) => isAbsolute(path) && resolve(path) === path && dirname(path) !== path,
      ),
    ),
  ];
  return { repositoryCatalog, discoveryRoots };
}
function localRepositoryWorkspacesEnabled() {
  return ['CODEX', 'RESPONSES', 'VERTEX', 'GEMINI'].some(
    (harness) => process.env[`MITZO_ORDINARY_LOCAL_${harness}_ENABLED`] === '1',
  );
}
export type RepositoryWorkspaceSourceReason =
  | 'repository_workspaces_disabled'
  | 'repository_connection_unavailable'
  | 'repository_connection_unverified'
  | 'repository_scope_not_assigned'
  | 'repository_scope_ambiguous';
type ManagedRepositorySource = { connectionId: string; label: string; repository: string };
type LocalRepositorySource = {
  repositoryId: string;
  connectionId: 'local';
  repository: string;
  label: string;
};

/** Reviewed repository names from a connection's public configuration. */
function configuredRepositoriesOf(connection: Connection): string[] {
  const value = connection.publicConfig.allowedRepositories;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** Repository sources offered to one account: active, identity-verified,
 * account-scoped, and only where the repository resolves to one connection. */
function githubRepositorySources(connections: readonly Connection[], accountId: string) {
  return connections.flatMap((connection) => {
    if (
      connection.templateId !== 'github-readonly' ||
      connection.status !== 'active' ||
      !connection.desiredAccountIds.includes(accountId) ||
      !connection.identity
    )
      return [];
    return [...new Set(configuredRepositoriesOf(connection).map((value) => value.toLowerCase()))]
      .filter(
        (repository) =>
          githubRepositoryConnections(connections, accountId, repository).length === 1,
      )
      .map((repository) => ({ connectionId: connection.id, label: connection.label, repository }));
  });
}
/** Name the reason an account has no source. The eligibility predicate above
 * decides what is offered, so the refusal cannot disagree with the fact. */
function repositorySourceReason(
  connections: readonly Connection[],
  accountId: string,
): RepositoryWorkspaceSourceReason {
  const active = connections.filter(
    (connection) =>
      connection.templateId === 'github-readonly' &&
      connection.status === 'active' &&
      Array.isArray(connection.publicConfig.allowedRepositories),
  );
  if (!active.length) return 'repository_connection_unavailable';
  const assigned = active.filter((connection) => connection.desiredAccountIds.includes(accountId));
  if (!assigned.length) return 'repository_scope_not_assigned';
  const verified = assigned.filter((connection) => connection.identity);
  if (!verified.length) return 'repository_connection_unverified';
  return verified.some((connection) => configuredRepositoriesOf(connection).length > 0)
    ? 'repository_scope_ambiguous'
    : 'repository_connection_unavailable';
}
/** Catalog facts plus an optional named reason, so a missing source is explicit. */
export function repositoryWorkspaceSourceInventory(
  binding: AccountBinding,
  runOn?: 'local' | 'openshell',
): {
  available: boolean;
  repositories: ManagedRepositorySource[] | LocalRepositorySource[];
  reason?: RepositoryWorkspaceSourceReason;
} {
  if (runOn === 'local') {
    const enabled = localRepositoryWorkspacesEnabled();
    return {
      available: enabled,
      repositories: enabled
        ? Object.entries(configuredLocalRepositories())
            .filter(([id]) => /^[A-Za-z0-9._-]+$/.test(id))
            .map(([repositoryId, path]) => ({
              repositoryId,
              connectionId: 'local',
              repository: `local/${repositoryId.toLowerCase()}`,
              label: basename(path),
            }))
        : [],
      ...(enabled ? {} : { reason: 'repository_workspaces_disabled' as const }),
    };
  }
  if (!repositoryWorkspacesEnabled())
    return {
      available: false,
      repositories: [],
      reason: 'repository_workspaces_disabled',
    };
  const runtime = getConnectionsRuntime();
  const connections = runtime?.store.list('operator') ?? [];
  const repositories = githubRepositorySources(connections, binding.accountId);
  return repositories.length
    ? { available: true, repositories }
    : {
        available: true,
        repositories: [],
        reason: repositorySourceReason(connections, binding.accountId),
      };
}
export function repositoryWorkspaceCatalog(binding: AccountBinding, runOn?: 'local' | 'openshell') {
  if (runOn === 'local') {
    const { available, repositories } = repositoryWorkspaceSourceInventory(binding, 'local');
    return { location: 'local' as const, available, repositories };
  }
  const { available, repositories } = repositoryWorkspaceSourceInventory(binding);
  return { available, repositories };
}
/** Lazy, explicit enrollment: importing the app performs no source acquisition or metadata writes. */
function workspaceOwner(readOnly = false, ordinary = false, local = false) {
  if (idleReleased) throw Error('Repository workspace owner released');
  if (
    !readOnly &&
    (local
      ? !localRepositoryWorkspacesEnabled()
      : ordinary
        ? process.env.MITZO_ORDINARY_LOCAL_CODEX_ENABLED !== '1' &&
          process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED !== '1' &&
          process.env.MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED !== '1'
        : !repositoryWorkspacesEnabled())
  )
    throw new Error(
      ordinary
        ? 'Ordinary local workspaces are not enabled'
        : 'Repository-backed chats are not enabled',
    );
  if (
    readOnly &&
    !service &&
    !existsSync(join(codexPrivateDirectory(), 'repository-sources', 'workspaces.db'))
  )
    throw new Error('Repository preparation state is unavailable');
  service ??= new RepositoryWorkspaces(join(codexPrivateDirectory(), 'repository-sources'), {
    localRepositories: configuredLocalRepositories,
    // Preview REST reads go through the shared mitzo-gh quota owner when the
    // application installed the broker; each read is metered, delay-aware and
    // coalesced across chats instead of an unmetered gh call per preview.
    inspect: (selected: string, signal: AbortSignal) => {
      const broker = trustedGitHubReadBroker();
      return broker
        ? inspectGithubRepositorySource(selected, signal, undefined, (endpoint, options) =>
            broker.read(endpoint, options),
          )
        : inspectGithubRepositorySource(selected, signal);
    },
    ordinaryPreparation: {
      capture: captureOrdinaryRepositoryPreparation,
      assert: assertOrdinaryRepositoryPreparation,
      assertSilent: assertOrdinarySilentPreparationAuthority,
    },
    authorize: async (binding, connectionId, repository, signal) => {
      const profiles = loadAccountProfiles();
      profiles.resumeRouting(binding);
      if (
        (!['openai', 'openai-codex'].includes(binding.provider) &&
          !(
            ['anthropic-vertex', 'anthropic-claude', 'anthropic-api'].includes(binding.provider) &&
            process.env.MITZO_ORDINARY_LOCAL_VERTEX_ENABLED === '1' &&
            profiles
              .ordinaryLocalVertexInventory()
              .some(
                (entry) =>
                  entry.account.accountId === binding.accountId &&
                  entry.account.profileRevision === binding.profileRevision,
              )
          ) &&
          !(
            binding.provider === 'google-vertex' &&
            process.env.MITZO_ORDINARY_LOCAL_GEMINI_ENABLED === '1' &&
            profiles
              .ordinaryLocalGeminiInventory()
              .some(
                (entry) =>
                  entry.account.accountId === binding.accountId &&
                  entry.account.profileRevision === binding.profileRevision,
              )
          )) ||
        (binding.provider === 'openai-codex' && profiles.codexRoutingProfile(binding).nativeAuth)
      )
        throw new Error('Repository AI account changed');
      const runtime = getConnectionsRuntime();
      const connection = runtime?.store.get(connectionId);
      if (
        !runtime ||
        !connection ||
        connection.templateId !== 'github-readonly' ||
        connection.status !== 'active' ||
        !connection.desiredAccountIds.includes(binding.accountId) ||
        !Array.isArray(connection.publicConfig.allowedRepositories) ||
        !connection.publicConfig.allowedRepositories.some(
          (value) => typeof value === 'string' && value.toLowerCase() === repository,
        ) ||
        githubRepositoryConnections(runtime.store.list('operator'), binding.accountId, repository)
          .length !== 1 ||
        !(await runtime.verifyGithubPublishingIdentity?.(connectionId, signal, connection.revision))
      )
        throw new Error(
          'Selected GitHub connection does not authorize this repository and account',
        );
      const current = runtime.store.get(connectionId);
      if (
        current?.revision !== connection.revision ||
        current.status !== 'active' ||
        githubRepositoryConnections(runtime.store.list('operator'), binding.accountId, repository)
          .length !== 1
      )
        throw new Error('GitHub connection changed');
      return {
        revision: connection.revision,
        allowedBaseBranches: Array.isArray(current.publicConfig.allowedBaseBranches)
          ? current.publicConfig.allowedBaseBranches
          : [],
      };
    },
  });
  return service;
}

export function readRepositoryWorkspaceForConversation(
  conversationId: string,
  expectedWorkspaceId?: string | null,
) {
  if (idleReleased) throw Error('Repository workspace owner released');
  const directory = join(codexPrivateDirectory(), 'repository-sources');
  if (!existsSync(join(directory, 'workspaces.db'))) {
    if (expectedWorkspaceId)
      throw new Error('Repository claim ledger is unavailable; preserve the conversation');
    return undefined;
  }
  const record = getRepositoryWorkspaces(true).getForConversation(conversationId);
  if (expectedWorkspaceId && record?.id !== expectedWorkspaceId)
    throw new Error('Repository claim ledger is unavailable or changed; preserve the conversation');
  return record;
}

/** Existing repository callers keep their original enrollment gate. */
export function getRepositoryWorkspaces(readOnly = false) {
  return workspaceOwner(readOnly);
}
/** Source review reads existing custody without enrolling another workspace. */
export function getRepositoryWorkspaceCustody() {
  return getRepositoryWorkspaces(true);
}
/** Local selection reuses configured checkouts and the existing workspace ledger. */
export function getLocalRepositoryWorkspaces() {
  return workspaceOwner(false, false, true);
}
/** Same allocation/custody owner and SQLite, without requiring a Git feature grant. */
export function getOrdinaryWorkspaces(readOnly = false) {
  return workspaceOwner(readOnly, true);
}
