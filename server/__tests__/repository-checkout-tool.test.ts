import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ManagedSession } from '@mitzo/harness';
import { afterEach, expect, it, vi } from 'vitest';
import type { GitMirrorCommand } from '../git-mirror-store.js';
import {
  executeRepositoryCheckout,
  OPENSHELL_REPOSITORY_CHECKOUT_REFUSAL,
  PRIVATE_REPOSITORY_CLONE_FALLBACK,
  REPOSITORY_CHECKOUT_GUIDANCE,
  runPublicGitCommand,
} from '../repository-checkout-tool.js';
import { sessionLocalServiceTools } from '../session-local-service-tools.js';
import { SESSION_TOOL_INSTRUCTIONS } from '../session-credential-tools.js';
import { NATIVE_PROJECT_SETUP_INSTRUCTIONS } from '../native-project-instructions.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

async function fixture(mode: 'ask' | 'agent' | 'auto' = 'agent') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'repository-checkout-')));
  roots.push(root);
  const work = join(root, 'work');
  execFileSync('git', ['init', '-q', '-b', 'main', work], { env });
  await writeFile(join(work, 'README.md'), 'tool\n');
  execFileSync('git', ['-C', work, 'add', '.'], { env });
  execFileSync(
    'git',
    [
      '-C',
      work,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-qm',
      'base',
    ],
    { env },
  );
  const remote = join(root, 'remote', 'example', 'tool.git');
  await mkdir(join(root, 'remote', 'example'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', work, remote], { env });
  const run = vi.fn<GitMirrorCommand>(async (command, args, signal) => {
    const { stdout, stderr } = await promisify(execFile)(command, [...args], {
      signal,
      env: {
        ...env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${join(root, 'remote')}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      },
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  });
  const workspace = join(root, 'chat-workspace');
  await mkdir(workspace);
  const session = {
    mode,
    cwd: workspace,
    sessionId: 'chat-1',
  } as unknown as ManagedSession;
  const deps = { run, mirrorRoot: join(root, 'mirrors') };
  const signal = new AbortController().signal;
  return { root, workspace, session, deps, run, signal };
}
const parse = (result: { content: string }) => JSON.parse(result.content);

it('attaches a checkout inside the chat workspace from the shared mirror', async () => {
  const f = await fixture();
  const result = await executeRepositoryCheckout(
    f.session,
    { repository: 'https://github.com/Example/Tool' },
    f.signal,
    f.deps,
  );
  expect(result.isError).toBe(false);
  expect(parse(result)).toMatchObject({
    state: 'attached',
    directory: join(f.workspace, '.repository-tasks', 'tool'),
    relativeDirectory: '.repository-tasks/tool',
    repository: 'example/tool',
    branch: 'main',
    upstream: 'origin/main',
  });
  expect(await readFile(join(f.workspace, '.repository-tasks/tool/README.md'), 'utf8')).toBe(
    'tool\n',
  );
  expect(f.run.mock.calls.some(([, args]) => args.includes('clone'))).toBe(false);

  const again = await executeRepositoryCheckout(
    f.session,
    { repository: 'example/tool' },
    f.signal,
    f.deps,
  );
  expect(parse(again)).toMatchObject({ code: 'destination_exists', effectStatus: 'not_started' });
  const named = await executeRepositoryCheckout(
    f.session,
    { repository: 'example/tool', name: 'tool-review', branch: 'mitzo/review' },
    f.signal,
    f.deps,
  );
  expect(parse(named)).toMatchObject({ branch: 'mitzo/review', upstream: null });
});

it('attaches the repository default branch when no ref is given, not a literal main', async () => {
  const f = await fixture();
  const remote = join(f.root, 'remote', 'example', 'tool.git');
  execFileSync('git', ['--git-dir', remote, 'branch', '-m', 'main', 'trunk'], { env });
  const result = await executeRepositoryCheckout(
    f.session,
    { repository: 'example/tool' },
    f.signal,
    f.deps,
  );
  expect(parse(result)).toMatchObject({
    state: 'attached',
    branch: 'trunk',
    upstream: 'origin/trunk',
  });
});

it('names refusals for Ask mode, OpenShell, bad input and redirected destinations', async () => {
  const ask = await fixture('ask');
  expect(
    parse(
      await executeRepositoryCheckout(
        ask.session,
        { repository: 'example/tool' },
        ask.signal,
        ask.deps,
      ),
    ),
  ).toMatchObject({ code: 'ask_mode' });

  const f = await fixture();
  const openshell = {
    ...f.session,
    ordinaryRuntimeOwner: { location: 'openshell' },
  } as unknown as ManagedSession;
  expect(
    parse(
      await executeRepositoryCheckout(openshell, { repository: 'example/tool' }, f.signal, f.deps),
    ),
  ).toMatchObject({ code: 'route_unsupported' });
  expect(
    parse(
      await executeRepositoryCheckout(
        f.session,
        { repository: 'example/tool', name: '../x' },
        f.signal,
        f.deps,
      ),
    ),
  ).toMatchObject({ code: 'invalid_input' });
  expect(
    parse(
      await executeRepositoryCheckout(f.session, { repository: 'not a repo' }, f.signal, f.deps),
    ),
  ).toMatchObject({ code: 'repository_invalid' });
  expect(f.run).not.toHaveBeenCalled();

  // A planted link must never send the checkout outside the chat workspace.
  const outside = join(f.root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(f.workspace, '.repository-tasks'));
  expect(
    parse(
      await executeRepositoryCheckout(f.session, { repository: 'example/tool' }, f.signal, f.deps),
    ),
  ).toMatchObject({ code: 'destination_invalid' });
  expect(existsSync(join(outside, 'tool'))).toBe(false);
});

it('never writes outside the workspace when a link is swapped in during the attach', async () => {
  const f = await fixture();
  const outside = join(f.root, 'outside');
  await mkdir(outside);
  await mkdir(join(f.workspace, '.repository-tasks'));
  const original = f.run.getMockImplementation()!;
  f.run.mockImplementation(async (command, args, signal) => {
    const result = await original(command, args, signal);
    // After the checkout is written (last Git step), swap the container for a link.
    if (args.includes('read-tree')) {
      await rm(join(f.workspace, '.repository-tasks'), { recursive: true });
      await symlink(outside, join(f.workspace, '.repository-tasks'));
    }
    return result;
  });
  const result = await executeRepositoryCheckout(
    f.session,
    { repository: 'example/tool' },
    f.signal,
    f.deps,
  );
  expect(parse(result)).toMatchObject({ code: 'destination_invalid' });
  expect(await readdir(outside)).toEqual([]);
  // The staged checkout was removed, not left in the host namespace.
  expect(await readdir(join(f.deps.mirrorRoot, '.staging'))).toEqual([]);
});

it('fetches without any GitHub credentials', async () => {
  const signal = new AbortController().signal;
  // The production runner refuses non-Git commands and configures no helper,
  // so a private repository fails instead of using the operator's login.
  await expect(runPublicGitCommand('gh', ['auth', 'token'], signal)).rejects.toThrow(
    'Only Git is permitted',
  );
  const { stdout } = await runPublicGitCommand(
    'git',
    ['config', '--get-all', 'credential.helper'],
    signal,
  );
  expect(stdout.trim()).toBe('');
});

it('lists the checkout tool for Local Mac Codex with its guidance', () => {
  const tools = sessionLocalServiceTools({
    sessionId: 'local-codex',
    session: {} as ManagedSession,
    registry: {} as never,
    assertCurrent: async () => {},
    assertCurrentSync: () => {},
  });
  expect(tools.definitions.map((tool) => tool.name)).toContain('AttachRepositoryCheckout');
  expect(tools.handles('AttachRepositoryCheckout')).toBe(true);
  expect(tools.instructions).toContain(REPOSITORY_CHECKOUT_GUIDANCE);
  // Its shell carries the operator's login: private repositories may fall back.
  expect(tools.instructions).toContain(PRIVATE_REPOSITORY_CLONE_FALLBACK);
});

it('applies the skill ceiling and current owner before a Local Mac Codex attach', async () => {
  const f = await fixture();
  const owner = { clientId: 'local-client', session: f.session };
  const registry = {
    findBySessionId: (id: string) => (id === 'local-codex' ? owner : undefined),
    get: (clientId: string) => (clientId === 'local-client' ? f.session : undefined),
  };
  const tools = sessionLocalServiceTools({
    sessionId: 'local-codex',
    session: f.session,
    registry: registry as never,
    assertCurrent: async () => {},
    assertCurrentSync: () => {},
  });
  const call = { assertCurrentSync: () => {} };
  // An active skill whose ceiling omits the tool denies it before any effect.
  (f.session as { activeSkillPolicy?: Set<string> }).activeSkillPolicy = new Set(['Read']);
  const denied = await tools.execute(
    'AttachRepositoryCheckout',
    { repository: 'example/tool' },
    f.signal,
    call,
  );
  expect(denied.isError).toBe(true);
  expect(JSON.parse(denied.content as string)).toMatchObject({
    code: 'tool_unavailable',
    effectStatus: 'not_started',
  });
  // A conversation now owned by another session is refused the same way.
  (f.session as { activeSkillPolicy?: Set<string> }).activeSkillPolicy = undefined;
  owner.session = {} as ManagedSession;
  const foreign = await tools.execute(
    'AttachRepositoryCheckout',
    { repository: 'example/tool' },
    f.signal,
    call,
  );
  expect(JSON.parse(foreign.content as string)).toMatchObject({ code: 'tool_unavailable' });
  expect(f.run).not.toHaveBeenCalled();
  expect(existsSync(join(f.workspace, '.repository-tasks'))).toBe(false);
});

it('replaces clone instructions on Codex and API routes with the checkout tool', () => {
  expect(SESSION_TOOL_INSTRUCTIONS).toContain(REPOSITORY_CHECKOUT_GUIDANCE);
  // Shared by Codex, Responses/API and full Claude SDK chats: a session whose
  // profile does not list the tool keeps a native route, and so does a private
  // repository where the shell carries the operator's login. Nothing else clones.
  expect(REPOSITORY_CHECKOUT_GUIDANCE).toContain(
    "Clone natively into .repository-tasks/<name> only when this chat's tools do not include AttachRepositoryCheckout, or when it refuses a private repository with mirror_fetch_failed and this chat's shell has the operator's GitHub login",
  );
  expect(REPOSITORY_CHECKOUT_GUIDANCE).not.toMatch(/report it rather than cloning|Do not run gh/);
  expect(OPENSHELL_REPOSITORY_CHECKOUT_REFUSAL).toContain("Use this sandbox's own git");
  expect(NATIVE_PROJECT_SETUP_INSTRUCTIONS).toContain('AttachRepositoryCheckout');
  // Budgeted tool text: Local Mac Codex gets the fallback via its service tools.
  expect(NATIVE_PROJECT_SETUP_INSTRUCTIONS).not.toContain(PRIVATE_REPOSITORY_CLONE_FALLBACK);
  expect(NATIVE_PROJECT_SETUP_INSTRUCTIONS).not.toMatch(/: mkdir, git init, git clone/);
  expect(PRIVATE_REPOSITORY_CLONE_FALLBACK).toMatch(
    /^Private repositories only: .*mirror_fetch_failed/,
  );
});
