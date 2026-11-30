/**
 * AttachRepositoryCheckout: give a chat a checkout of another GitHub repository
 * inside its own workspace, seeded from the host's shared mirror (see
 * git-mirror-store.ts) instead of a private full clone.
 */
import type { ManagedSession, ToolDefinition } from '@mitzo/harness';
import { effectivePermissionMode } from '@mitzo/harness';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import {
  canonicalRepositorySelection,
  runGithubRepositoryCommand,
} from './github-repository-source.js';
import {
  attachRepositoryCheckout,
  GitMirrorError,
  type GitMirrorCommand,
} from './git-mirror-store.js';
import { createLogger } from './logger.js';

const log = createLogger('repository-checkout');

export const REPOSITORY_CHECKOUT_TOOL = 'AttachRepositoryCheckout';
/** Checkouts live here, inside the chat's own writable workspace. */
export const REPOSITORY_CHECKOUT_DIRECTORY = '.repository-tasks';

const checkoutName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const repositoryCheckoutSchema = z.strictObject({
  repository: z.string().min(1).max(512),
  ref: z.string().min(1).max(255).optional(),
  branch: z.string().min(1).max(255).optional(),
  name: z.string().regex(checkoutName).optional(),
});

export const repositoryCheckoutDefinition: ToolDefinition = {
  name: REPOSITORY_CHECKOUT_TOOL,
  description:
    'Attach a checkout of a GitHub repository inside this chat workspace at .repository-tasks/<name>. Supply repository (OWNER/REPO or https://github.com URL), optional ref (branch, default main, or a full 40-character commit), optional new branch to create at that commit, and optional name (default: the repository name). Mitzo fetches its shared host mirror and seeds the checkout copy-on-write, so no full clone or download is made. The checkout is self-contained: branch, commit, fetch, rebase, push and gh work natively in it. Run npm run setup:dev -- --install there for node_modules from the shared dependency store. Requires Agent or Auto mode.',
  input_schema: z.toJSONSchema(repositoryCheckoutSchema),
};

export const REPOSITORY_CHECKOUT_GUIDANCE =
  'To work on another GitHub repository, call AttachRepositoryCheckout (repository, optional ref, branch and name) when it is listed. It creates .repository-tasks/<name> inside this workspace from the shared host mirror. Do not run gh repo clone or git clone for an existing GitHub repository: each full clone costs its own object store and node_modules. In a Mitzo repository checkout run npm run setup:dev -- --install, never plain npm install or npm ci, so node_modules comes from the shared dependency store. If AttachRepositoryCheckout is unavailable or reports a named refusal, report it rather than cloning. Never git add the .repository-tasks directory to the parent repository.';

/** OpenShell sandboxes cannot see the host mirror, so the tool is not listed there. */
export const OPENSHELL_REPOSITORY_CHECKOUT_REFUSAL =
  'AttachRepositoryCheckout is unavailable in this OpenShell sandbox (route_unsupported): the host repository mirror is not visible here. For work in another repository, tell the user and suggest a Local Mac chat.';

export type RepositoryCheckoutRefusal =
  | 'invalid_input'
  | 'ask_mode'
  | 'route_unsupported'
  | 'workspace_unavailable'
  | GitMirrorError['code'];

const refusalMessages: Record<RepositoryCheckoutRefusal, string> = {
  invalid_input:
    'Supply repository as OWNER/REPO or a https://github.com URL, optional ref (branch or full commit), optional branch and name (letters, digits, . _ -). Nothing was created.',
  ask_mode: 'Attaching a repository checkout requires Agent or Auto mode. Nothing was created.',
  route_unsupported:
    'This chat runs in an OpenShell sandbox, which cannot see the host repository mirror. Attaching a checkout is unavailable on this route; report this rather than cloning. Use a Local Mac chat, or ask the user to start one, for work in another repository.',
  workspace_unavailable:
    'This chat has no host workspace directory to attach a checkout into. Nothing was created.',
  repository_invalid: 'Select a GitHub OWNER/REPO. Nothing was created.',
  ref_invalid: 'Select a valid branch name or a full 40-character commit ID. Nothing was created.',
  ref_not_found: 'That branch or commit does not exist on GitHub. Nothing was created.',
  destination_exists:
    'A checkout with that name already exists in this workspace. Continue in it, or choose another name. It was not changed.',
  destination_invalid: 'The checkout destination is invalid. Nothing was created.',
  mirror_busy:
    'The shared repository mirror is busy with another fetch. Retry once shortly. Nothing was created.',
  mirror_invalid:
    'The shared repository mirror failed validation. Report this to the operator. Nothing was created.',
  mirror_fetch_failed:
    'Fetching the repository from GitHub failed (access or network). Check the repository name and access. Nothing was created.',
};

function refusal(code: RepositoryCheckoutRefusal) {
  return {
    content: JSON.stringify({ code, effectStatus: 'not_started', message: refusalMessages[code] }),
    isError: true,
  };
}

export interface RepositoryCheckoutDependencies {
  run?: GitMirrorCommand;
  mirrorRoot?: string;
}

/** Executes for an already admitted, current session. Callers enforce profile
 * selection, skill policy and runtime authority before calling this. */
export async function executeRepositoryCheckout(
  session: ManagedSession,
  input: Record<string, unknown>,
  signal: AbortSignal,
  deps: RepositoryCheckoutDependencies = {},
): Promise<{ content: string; isError: boolean }> {
  const parsed = repositoryCheckoutSchema.safeParse(input);
  if (!parsed.success) return refusal('invalid_input');
  if (effectivePermissionMode(session) === 'ask') return refusal('ask_mode');
  // The mirror lives on the Mac host; an OpenShell container cannot see it, and a
  // host-side checkout would not appear inside the container either.
  if (session.ordinaryRuntimeOwner?.location === 'openshell') return refusal('route_unsupported');
  const cwd = session.cwd;
  if (!cwd || !isAbsolute(cwd)) return refusal('workspace_unavailable');
  let repository: string;
  try {
    repository = canonicalRepositorySelection(parsed.data.repository);
  } catch {
    return refusal('repository_invalid');
  }
  let workspace: string;
  try {
    workspace = await realpath(cwd);
    if (!(await lstat(workspace)).isDirectory()) return refusal('workspace_unavailable');
  } catch {
    return refusal('workspace_unavailable');
  }
  const parent = join(workspace, REPOSITORY_CHECKOUT_DIRECTORY);
  const name = parsed.data.name ?? repository.split('/')[1]!;
  if (!checkoutName.test(name)) return refusal('invalid_input');
  try {
    await mkdir(parent, { mode: 0o755 });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
  }
  const parentInfo = await lstat(parent);
  // Never follow a planted link out of the chat workspace.
  if (
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    (await realpath(parent)) !== parent
  )
    return refusal('destination_invalid');
  try {
    const attached = await attachRepositoryCheckout({
      repository,
      ref: parsed.data.ref ?? 'main',
      ...(parsed.data.branch ? { branch: parsed.data.branch } : {}),
      directory: join(parent, name),
      run: deps.run ?? runGithubRepositoryCommand,
      signal,
      ...(deps.mirrorRoot ? { root: deps.mirrorRoot } : {}),
    });
    return {
      content: JSON.stringify({
        state: 'attached',
        directory: attached.directory,
        relativeDirectory: `${REPOSITORY_CHECKOUT_DIRECTORY}/${name}`,
        repository: attached.repository,
        ref: attached.ref,
        commit: attached.oid,
        branch: attached.branch,
        upstream: attached.upstream,
        next: 'Work in this directory with cwd or git -C. For a Mitzo checkout run npm run setup:dev -- --install there.',
      }),
      isError: false,
    };
  } catch (error) {
    if (error instanceof GitMirrorError) {
      const cause = error.cause instanceof Error ? error.cause.message : undefined;
      log.warn('repository checkout refused', {
        code: error.code,
        repository,
        sessionId: session.sessionId,
        ...(cause ? { cause: cause.slice(0, 500) } : {}),
      });
      return refusal(error.code);
    }
    log.error('repository checkout failed', {
      code: 'repository_checkout_failed',
      repository,
      sessionId: session.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
