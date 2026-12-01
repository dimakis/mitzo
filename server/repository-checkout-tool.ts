/**
 * AttachRepositoryCheckout: give a chat a checkout of another GitHub repository
 * inside its own workspace, seeded from the host's shared mirror (see
 * git-mirror-store.ts) instead of a private full clone.
 *
 * Two host-side boundaries matter here because this runs outside any OS sandbox:
 * - Credentials: fetches carry no GitHub login, so only public repositories can
 *   be attached. Private repositories keep their existing approved routes.
 * - Placement: the checkout is built in a host-private staging directory and
 *   moved into `<workspace>/.repository-tasks/<name>` with directory-relative,
 *   no-follow operations, so a link planted in the workspace mid-call cannot
 *   redirect host writes outside it.
 */
import type { ManagedSession, ToolDefinition } from '@mitzo/harness';
import { effectivePermissionMode } from '@mitzo/harness';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { canonicalRepositorySelection } from './github-repository-source.js';
import {
  attachRepositoryCheckout,
  gitMirrorRoot,
  GitMirrorError,
  type GitMirrorCommand,
} from './git-mirror-store.js';
import { createLogger } from './logger.js';

const log = createLogger('repository-checkout');
const exec = promisify(execFile);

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
    'Attach a checkout of a public GitHub repository inside this chat workspace at .repository-tasks/<name>. Supply repository (OWNER/REPO or https://github.com URL), optional ref (branch, default main, or a full 40-character commit), optional new branch to create at that commit, and optional name (default: the repository name). Mitzo fetches its shared host mirror without credentials and seeds the checkout copy-on-write, so no full clone is made. The checkout is self-contained: branch, commit, fetch, rebase, push and gh work natively in it with this chat’s own access. Run npm run setup:dev -- --install there for node_modules from the shared dependency store. Requires Agent or Auto mode.',
  input_schema: z.toJSONSchema(repositoryCheckoutSchema),
};

export const REPOSITORY_CHECKOUT_GUIDANCE =
  'To work on another GitHub repository, call AttachRepositoryCheckout (repository, optional ref, branch and name) when it is listed. It creates .repository-tasks/<name> inside this workspace from the shared host mirror. Do not run gh repo clone or git clone for an existing GitHub repository: each full clone costs its own object store and node_modules. In a Mitzo repository checkout run npm run setup:dev -- --install, never plain npm install or npm ci, so node_modules comes from the shared dependency store. If AttachRepositoryCheckout is unavailable or reports a named refusal, report it rather than cloning. Never git add the .repository-tasks directory to the parent repository.';

/** Only for routes whose own shell carries the operator's GitHub login (Local Mac
 * Claude SDK and Local Mac Codex). The tool itself never uses that login. */
export const PRIVATE_REPOSITORY_CLONE_FALLBACK =
  'Private repositories only: if AttachRepositoryCheckout reports mirror_fetch_failed for a private repository and this chat has the operator’s GitHub login, clone it natively into this workspace instead (gh repo clone OWNER/REPO .repository-tasks/<name>), then run npm run setup:dev -- --install there for a Mitzo checkout. Use the tool for every public repository.';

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
  destination_invalid:
    'The checkout could not be placed: .repository-tasks is not a plain directory inside this workspace (for example a link), or the workspace is on another volume. Nothing was placed there.',
  mirror_busy:
    'The shared repository mirror is busy with another fetch. Retry once shortly. Nothing was created.',
  mirror_invalid:
    'The shared repository mirror failed validation. Report this to the operator. Nothing was created.',
  mirror_fetch_failed:
    'Fetching the repository from GitHub without credentials failed: it is private, missing or unreachable. This tool attaches public repositories only. For a private repository, a chat whose shell has the operator’s GitHub login may clone it natively into .repository-tasks/<name>; otherwise use an approved repository chat or ask the operator. Nothing was created.',
};

function refusal(code: RepositoryCheckoutRefusal) {
  return {
    content: JSON.stringify({ code, effectStatus: 'not_started', message: refusalMessages[code] }),
    isError: true,
  };
}

/** Credential-free Git: no GitHub token, credential helper, prompts or hooks. */
export const runPublicGitCommand: GitMirrorCommand = async (command, args, signal) => {
  if (command !== 'git') throw Error('Only Git is permitted for public repository checkouts');
  const { stdout, stderr } = await exec('git', [...args], {
    signal,
    timeout: 512_000,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/usr/bin/false',
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_CONFIG_KEY_1: 'core.fsmonitor',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'credential.helper',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'http.followRedirects',
      GIT_CONFIG_VALUE_3: 'false',
    },
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

// Directory-relative, no-follow placement (Node has no openat/renameat). Paths
// travel over stdin, never in source or argv. Exit code 3 carries a refusal.
const placementHelper = String.raw`
import errno, json, os, sys
request = json.loads(sys.stdin.read())
def done(code):
    sys.stdout.write(json.dumps({'code': code}))
    sys.exit(0 if code == 'placed' else 3)
if not hasattr(os, 'O_NOFOLLOW') or any(f not in os.supports_dir_fd for f in (os.open, os.mkdir, os.stat, os.rename)):
    done('destination_invalid')
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
try:
    workspace = os.open(request['workspace'], flags)
except OSError:
    done('workspace_unavailable')
try:
    os.mkdir(request['container'], 0o755, dir_fd=workspace)
except FileExistsError:
    pass
except OSError:
    done('destination_invalid')
try:
    container = os.open(request['container'], flags, dir_fd=workspace)
except OSError:
    done('destination_invalid')
try:
    os.stat(request['name'], dir_fd=container, follow_symlinks=False)
    done('destination_exists')
except FileNotFoundError:
    pass
stage = os.open(request['stage'], flags)
try:
    os.rename(request['name'], request['name'], src_dir_fd=stage, dst_dir_fd=container)
except OSError as error:
    done('destination_exists' if error.errno in (errno.EEXIST, errno.ENOTEMPTY) else 'destination_invalid')
done('placed')
`;

type PlacementCode =
  'placed' | 'workspace_unavailable' | 'destination_exists' | 'destination_invalid';

async function placeCheckout(request: {
  workspace: string;
  container: string;
  stage: string;
  name: string;
  signal: AbortSignal;
}): Promise<PlacementCode> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      ['-I', '-c', placementHelper],
      {
        env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin' },
        signal: request.signal,
        timeout: 30_000,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        let code: unknown;
        try {
          code = (JSON.parse(String(stdout)) as { code?: unknown }).code;
        } catch {
          code = undefined;
        }
        if (
          code === 'placed' ||
          code === 'workspace_unavailable' ||
          code === 'destination_exists' ||
          code === 'destination_invalid'
        )
          return resolve(code);
        reject(new Error('Checkout placement helper failed', { cause: error ?? undefined }));
      },
    );
    child.stdin?.on('error', () => {
      /* execFile reports the process failure. */
    });
    child.stdin?.end(
      JSON.stringify({
        workspace: request.workspace,
        container: request.container,
        stage: request.stage,
        name: request.name,
      }),
    );
  });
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
  const name = parsed.data.name ?? repository.split('/')[1]!;
  if (!checkoutName.test(name)) return refusal('invalid_input');
  // Early, advisory answer for an existing checkout; placement re-checks it.
  const existing = await lstat(join(workspace, REPOSITORY_CHECKOUT_DIRECTORY, name)).catch(
    () => null,
  );
  if (existing) return refusal('destination_exists');

  const root = deps.mirrorRoot ?? gitMirrorRoot();
  const staging = join(root, '.staging');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(staging, 'checkout-'));
  try {
    const attached = await attachRepositoryCheckout({
      repository,
      ref: parsed.data.ref ?? 'main',
      ...(parsed.data.branch ? { branch: parsed.data.branch } : {}),
      directory: join(stage, name),
      run: deps.run ?? runPublicGitCommand,
      signal,
      root,
    });
    const placed = await placeCheckout({
      workspace,
      container: REPOSITORY_CHECKOUT_DIRECTORY,
      stage,
      name,
      signal,
    });
    if (placed !== 'placed') {
      log.warn('repository checkout placement refused', {
        code: placed,
        repository,
        sessionId: session.sessionId,
      });
      return refusal(placed);
    }
    const directory = join(workspace, REPOSITORY_CHECKOUT_DIRECTORY, name);
    return {
      content: JSON.stringify({
        state: 'attached',
        directory,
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
  } finally {
    // Holds the staged checkout only when placement did not happen.
    await rm(stage, { recursive: true, force: true }).catch((cleanup: unknown) =>
      log.error('failed to remove checkout staging', {
        code: 'checkout_staging_cleanup_failed',
        stage,
        error: cleanup instanceof Error ? cleanup.message : String(cleanup),
      }),
    );
  }
}
