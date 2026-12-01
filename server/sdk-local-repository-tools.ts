import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  buildPermissionHandler,
  checkSkillPolicy,
  effectivePermissionMode,
  throwIfApprovalExpired,
  type ManagedSession,
  type SessionRegistry,
} from '@mitzo/harness';
import { isDeepStrictEqual } from 'node:util';
import type { EventStore } from './event-store.js';
import {
  localRepositoryToolSchemas,
  localRepositoryToolDefinitions,
} from './session-local-repository-tools.js';
import {
  localRepositoryReadFailure,
  localRepositoryReadHooks,
} from './local-repository-read-hooks.js';
import {
  inputSchema,
  parseLocalRepositoryPreparationInput,
} from './local-repository-preparation-input.js';
import { discoverLocalRepository, inspectLocalRepository } from './local-repository-discovery.js';
import { configuredLocalRepositoryDiscovery } from './repository-workspace-runtime.js';
import {
  assertSdkRepositoryReadOwner,
  type SdkRepositoryReadOwner,
} from './ordinary-local-vertex-sdk-authority.js';
import {
  prepareSdkSecondaryRepository,
  retainSdkSecondaryRepositoryTask,
} from './sdk-secondary-repository.js';
import {
  copyCallbackOutcome,
  retainCallbackOutcome,
  type TurnCallbackRunner,
} from './turn-callbacks.js';
import { qualifyToolResult, reportToolFailure } from './tool-failure-reporting.js';
import { CodexToolFailure, withCodexToolCleanup } from './codex-tool-failure.js';
import { agentToolAllowed } from './agent-tool-selection.js';
import { PRIVATE_REPOSITORY_CLONE_FALLBACK } from './native-project-instructions.js';

export const SDK_REPOSITORY_INSTRUCTIONS = `
GitHub and other repositories in this Claude chat: native git and gh run in Bash with the Mac operator's signed-in GitHub account when that login is available (verify with gh api user --jq .login). The sandbox cannot read the macOS Keychain, so gh auth status may call its stored account invalid even when the transferred GH_TOKEN authenticates. If the login transfer is unavailable, report that rather than asking for repeated gh auth login unless the operator's own terminal also fails; the next ordinary SDK launch resolves the host login again. Never print, copy or store the credential, and do not run gh auth login, refresh or setup-git. Commits made here are unsigned. Writes are limited to this chat workspace, so develop any other GitHub repository in a checkout inside it: call AttachRepositoryCheckout (repository, optional ref, branch and name) when it is listed, which creates .repository-tasks/<name> from the shared host mirror, then use relative paths or git -C. Do not run gh repo clone or git clone for an existing GitHub repository the tool can attach: a full clone duplicates its object store and node_modules. Only if this chat's tools do not include AttachRepositoryCheckout, clone natively instead: gh repo clone OWNER/REPO .repository-tasks/<name>. For a new repository, git init in .repository-tasks/<name>. In such a checkout, branch, commit, fetch, rebase, push, gh pr create, gh pr checkout and review replies are native. In a Mitzo checkout run npm run setup:dev -- --install, never plain npm install or npm ci, so node_modules comes from the shared dependency store. Never git add the .repository-tasks directory to the parent repository. ${PRIVATE_REPOSITORY_CLONE_FALLBACK} Files that the sandbox always protects (.vscode, .idea, .gitmodules, .mcp.json, .claude/commands, .claude/agents, Git hooks) cannot be written by a checkout here; report that instead of working around it. If this workspace itself is a linked worktree, its shared Git storage stays write-protected: commit its files with TaskExecution operation commit (this directory as cwd, selected files), then push and open the pull request with native git push origin HEAD and gh, or with RequestGithubPublish when selected. Read CI logs with TaskExecution github_read; gh run view --log is unavailable. GitHub REST quota is shared by every chat, Mitzo and Centaur: prefer a PR Watch subscription over polling, never loop gh run watch or gh pr checks --watch, and use gh pr view --json statusCheckRollup or gh pr checks (one GraphQL query) for PR and CI status. gh api GET reads of /user and /repos/... go through the shared quota owner; a mitzo-gh quota wait names when the next read is admitted, so do not retry before then. Publish, comment or merge only when the user asked for it: command approval is not publication consent, and a pull request never authorizes a merge or deployment. PrepareLocalRepository remains available to attach the current local state of an existing Mac repository as an isolated linked worktree (Discover, Inspect, then Prepare with path); commits there use TaskExecution commit, and task grants must be refreshed after attaching. Do not require a new chat or a workspace ID to develop another repository. The outer host sandbox remains enforced when a Bash request asks to disable the SDK sandbox; that option cannot expand task or credential access.
`;
const prepareDefinition = {
  name: 'PrepareLocalRepository',
  description:
    'Prepare an isolated task from an existing Mac repository in this Claude chat. Supply path or source {kind:"existing",path:"..."}. Omit base for the refreshed default branch, or use base {kind:"ref",ref:"HEAD"} for an unremoted repository. Returns the directory for subsequent code operations; preserves the primary SDK cwd/history. Clone/new use native Git setup in an admitted directory. Explicit approval is required.',
};
/** Each source repository is a distinct host effect: the prompt names one path. */
export function sdkRepositoryPreparationApproval(request: {
  path: string;
  cwd: string;
  signal: AbortSignal;
  toolUseID: string;
}) {
  return {
    signal: request.signal,
    toolUseID: request.toolUseID,
    forcePrompt: true,
    // An Always answer for one repository (or any mitzo-connections tool) must
    // never approve preparing another source; keep every approval request-scoped.
    allowSessionGrant: false,
    title: 'Prepare this repository for Claude development?',
    description: `Create an isolated worktree from ${request.path} inside ${request.cwd}. Continue in this chat with its returned task directory.`,
  };
}
export interface SdkRepositoryToolsBoundary {
  events: EventStore;
  runCallback?: TurnCallbackRunner;
  captureRepositoryReadOwner(
    name: string,
    input: unknown,
    requestId: unknown,
    signal: AbortSignal,
  ): SdkRepositoryReadOwner;
}
/** Only the actual SDK query supplies callback/read provenance. Filesystem and
 * Git operations reuse the shared readers and Vertex materializer. */
export function registerSdkLocalRepositoryTools(
  server: McpServer,
  sessionId: () => string | undefined,
  session: ManagedSession,
  registry: SessionRegistry,
  boundary: SdkRepositoryToolsBoundary,
) {
  const definitions = [...localRepositoryToolDefinitions, prepareDefinition];
  for (const definition of definitions) {
    const name = definition.name;
    if (!agentToolAllowed(session, name)) continue;
    const wire = `mcp__mitzo-connections__${name}`;
    server.registerTool(
      name,
      {
        description: definition.description,
        inputSchema:
          name === 'PrepareLocalRepository'
            ? inputSchema
            : localRepositoryToolSchemas[name as keyof typeof localRepositoryToolSchemas],
      },
      async (
        input: Record<string, unknown>,
        extra: { signal: AbortSignal; requestId?: string | number },
      ) => {
        const signal = AbortSignal.any([session.abortController.signal, extra.signal]);
        return (boundary.runCallback ?? ((work) => work()))(async () => {
          let effectStarted = false;
          let reader: Awaited<ReturnType<SdkRepositoryReadOwner['captureReader']>> | undefined;
          try {
            const owner = boundary.captureRepositoryReadOwner(wire, input, extra.requestId, signal);
            assertSdkRepositoryReadOwner(owner);
            const current = async () => {
              assertSdkRepositoryReadOwner(owner);
              const id = sessionId();
              const live = id && registry.findBySessionId(id);
              if (
                !live ||
                live.session !== session ||
                id !== owner.conversationId ||
                session.cwd !== owner.cwd ||
                !agentToolAllowed(session, name) ||
                checkSkillPolicy(registry, live.clientId, wire) === 'deny'
              )
                throw Error('Original Claude repository owner changed');
              await owner.assertCurrent();
              assertSdkRepositoryReadOwner(owner);
            };
            await current();
            reader = await owner.captureReader({ deadline: Date.now() + 30000 });
            const heldReader = reader;
            return await withCodexToolCleanup(async () => {
              const request = {
                accessScope: { kind: 'host-wide' as const, deniedRoots: heldReader.deniedRoots },
                signal,
                revalidateReadAccess: current,
                assertReadAccess: async () => assertSdkRepositoryReadOwner(owner),
                ...localRepositoryReadHooks({
                  current: () => assertSdkRepositoryReadOwner(owner),
                  exclusions: () => heldReader.deniedRoots,
                  anchor: (path) => heldReader.captureReadAnchor(path),
                }),
              };
              // A code-owned read refusal is a result, not an internal failure;
              // facts are withheld when the original owner is no longer current.
              const refuse = async (error: unknown) => {
                const refusal = localRepositoryReadFailure(error);
                if (!refusal) throw error;
                await current();
                return retainCallbackOutcome(
                  {
                    content: [{ type: 'text' as const, text: JSON.stringify(refusal) }],
                    isError: true,
                  },
                  'settled',
                );
              };
              const native = <T extends object>(value: T) =>
                Object.defineProperty(value, 'nativeReader', { value: heldReader });
              let value: unknown;
              if (name === 'DiscoverLocalRepository') {
                const parsed = localRepositoryToolSchemas.DiscoverLocalRepository.parse(input);
                try {
                  value = await discoverLocalRepository(
                    native({
                      ...request,
                      ...configuredLocalRepositoryDiscovery(owner.cwd),
                      query: parsed.query,
                      explicitPath: parsed.path,
                    }),
                  );
                } catch (error) {
                  return await refuse(error);
                }
              } else {
                const parsed =
                  name === 'PrepareLocalRepository'
                    ? parseLocalRepositoryPreparationInput(input)
                    : undefined;
                const source =
                  parsed?.source ??
                  (parsed ? { kind: 'existing' as const, path: parsed.path! } : undefined);
                if (source && source.kind !== 'existing')
                  return retainCallbackOutcome(
                    {
                      content: [
                        {
                          type: 'text' as const,
                          text: 'This Claude adapter prepares existing local repositories. For a GitHub repository call AttachRepositoryCheckout, which attaches it at .repository-tasks/<name> from the shared host mirror; for a new repository use native git init there. Then operate there with explicit cwd.',
                        },
                      ],
                      isError: true,
                    },
                    'settled',
                  );
                const path =
                  source?.path ??
                  localRepositoryToolSchemas.InspectLocalRepository.parse(input).path;
                let inspected: Awaited<ReturnType<typeof inspectLocalRepository>>;
                try {
                  inspected = await inspectLocalRepository(native({ ...request, path }));
                } catch (error) {
                  return await refuse(error);
                }
                if (!parsed) value = inspected;
                else {
                  if (
                    !inspected.instructions.complete ||
                    effectivePermissionMode(session) === 'ask'
                  )
                    throw new CodexToolFailure('permission_denied');
                  const live = registry.findBySessionId(owner.conversationId)!;
                  const decision = await buildPermissionHandler(live.clientId, registry)(
                    wire,
                    input as Record<string, unknown>,
                    sdkRepositoryPreparationApproval({
                      path,
                      cwd: owner.cwd,
                      signal,
                      toolUseID: owner.callback.toolUseId,
                    }),
                  );
                  await current();
                  throwIfApprovalExpired(decision);
                  if (
                    decision.behavior !== 'allow' ||
                    !isDeepStrictEqual(decision.updatedInput ?? input, input)
                  )
                    throw new CodexToolFailure('permission_denied');
                  effectStarted = true;
                  const task = await prepareSdkSecondaryRepository({
                    sourcePath: path,
                    workspaceDirectory: owner.cwd,
                    conversationId: owner.conversationId,
                    wtId: owner.sdkSessionId,
                    base: parsed.base,
                    events: boundary.events,
                    signal,
                    assertCurrent: current,
                    ...(parsed.newCheckout ? { generation: owner.commandId } : {}),
                  });
                  await current();
                  session.worktreePaths.set(task.repoName, {
                    path: task.directory,
                    wtId: owner.sdkSessionId,
                  });
                  await retainSdkSecondaryRepositoryTask(
                    session,
                    boundary.events,
                    owner.conversationId,
                    task.directory,
                  );
                  await current();
                  value = task;
                }
              }
              await current();
              const result = { content: JSON.stringify(value), isError: false };
              qualifyToolResult(name, input as Record<string, unknown>, signal, result);
              return copyCallbackOutcome(result, {
                content: [{ type: 'text' as const, text: result.content }],
                isError: false,
              });
            }, [() => heldReader.dispose(), current]);
          } catch (cause) {
            const result = reportToolFailure(cause, {
              sessionId: sessionId() ?? 'unavailable',
              tool: name,
              signal,
            });
            if (!effectStarted && !signal.aborted) retainCallbackOutcome(result, 'settled');
            return copyCallbackOutcome(result, {
              content: [{ type: 'text' as const, text: result.content }],
              isError: true,
            });
          }
        });
      },
    );
  }
}
