import { afterAll, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonical } from '../sandbox-authority.js';
const setup = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-owned-execution-'));
  for (const [key, value] of Object.entries({
    REPO_PATH: root,
    MITZO_INTERNAL_TOKEN_PATH: path.join(root, 'internal-token'),
    MITZO_CODEX_PRIVATE_DIR: path.join(root, 'private'),
  }))
    vi.stubEnv(key, value);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw Error('Offline test forbids external network/model calls');
    }),
  );
  return { root, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
});
vi.mock('../mcp-config.js', () => ({ loadMcpServers: () => ({}) }));
// The integration exercises the existing physical owner and host adapter with
// synthetic executable bytes. The exact-artifact classifier has separate tests;
// kernel fixtures exercise the official bytes without a model call.
vi.mock('../codex-native-artifact-qualification.js', async (original) => ({
  ...(await original<typeof import('../codex-native-artifact-qualification.js')>()),
  assertQualifiedNativeMacExecutionArtifact: vi.fn(),
}));
// Never read the developer's real gh login; the fixture stands in for the
// host operator's Keychain-backed token that native Codex cannot reach.
vi.mock('../host-github-credential.js', async (original) => ({
  ...(await original<typeof import('../host-github-credential.js')>()),
  resolveHostGithubCredential: vi.fn(() => ({ token: 'gho_fixtureHostLogin', gh: '/fixture/gh' })),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => {
    throw Error('Offline test forbids SDK/model calls');
  },
  listSessions: () => [],
}));
import { ownedRuntimeFixture } from './fixtures/owned-local-codex-runtime.js';
import { CodexAppServerClient } from '../codex-app-server-client.js';
import { login, authenticateToken, setAuthRevocationStore } from '../auth.js';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import * as workspaces from '../repository-workspace-runtime.js';
import * as library from '../agent-library-runtime.js';
import { setConnectionsRuntime } from '../connections-runtime.js';
import { googleWorkspaceChatFixture } from './fixtures/google-workspace-chat.js';
import { resolvePending } from '../permissions.js';
import { SessionCapabilityGrants } from '../session-capability-grants.js';
const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  setup.remove();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('reads Google documents through an admitted Local Mac chat while credentials stay denied', async () => {
  const f = await ownedRuntimeFixture(cleanups, {
    chatRoute: true,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'AgentCommunication', 'GoogleWorkspaceRead'].map(
      (name) => ({
        id: `mitzo:${name}`,
        version: 1,
      }),
    ),
  });
  const google = await googleWorkspaceChatFixture(f.root);
  setConnectionsRuntime(google.runtime);
  cleanups.push(() => {
    setConnectionsRuntime(null);
    google.runtime.store.close();
  });
  // The runtime/transport are synthetic; qualify this fixture's Mac host identity
  // after loading the actual host dependencies, including SQLite.
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  const chat = await import('../chat.js');
  const native = await import('../codex-chat-session.js');
  setAuthRevocationStore(chat.eventStore);
  vi.spyOn(workspaces, 'getRepositoryWorkspaces').mockReturnValue(f.workspace);
  vi.spyOn(library, 'getAgentLibrary').mockReturnValue(f.library);
  f.detach();
  const auth = (await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!))!;
  cleanups.push(bindAgentLibraryTransport(f.dependencies.operatorConnectionId, auth));
  const first = f.rpc.request.getMockImplementation()!;
  let providerCalls = 0;
  f.rpc.request.mockImplementation(async (method) => {
    if (method === 'thread/start')
      return {
        thread: { id: 'real-host-thread' },
        model: 'fixture-model',
        modelProvider: 'openai',
      };
    if (method === 'turn/start') {
      expect(chat.eventStore.getOrdinaryCommandAdmission(f.request.clientMsgId)?.state).toBe(
        'consumed',
      );
      providerCalls++;
      return { turn: { id: 'real-host-turn' } };
    }
    return first(method);
  });
  let callbacks: NonNullable<Parameters<typeof CodexAppServerClient.launchIsolated>[2]>;
  const launch = vi
    .spyOn(CodexAppServerClient, 'launchIsolated')
    .mockImplementation((_home, _env, lifecycle) => {
      callbacks = lifecycle!;
      return f.rpc as never;
    });
  const clientId = `${f.dependencies.operatorConnectionId}:${f.reservation.conversationId}`;
  cleanups.push(async () => {
    chat.registry.abort(clientId);
    await vi.waitFor(() =>
      expect(chat.registry.findBySessionId(f.reservation.conversationId)).toBeFalsy(),
    );
    native.getCodexConversationStore().close();
    chat.eventStore.close();
  });
  const transport = { send: vi.fn(), isOpen: () => true };
  const input = {
    command: f.request,
    reservation: f.reservation,
    commandId: f.request.clientMsgId,
    operatorConnectionId: f.dependencies.operatorConnectionId,
    ownerConnectionId: f.dependencies.operatorConnectionId,
    signal: new AbortController().signal,
  };
  const result = await chat.startOwnedLocalCodexCommand(transport, clientId, input);
  expect(result.dispatched).toBe(true);
  await vi.waitFor(() => expect(providerCalls).toBe(1), { timeout: 10_000 });
  expect(launch).toHaveBeenCalledOnce();
  const calls = f.rpc.request.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
  const thread = calls.find(([method]) => method === 'thread/start')?.[1] as Record<
    string,
    unknown
  >;
  const turn = calls.find(([method]) => method === 'turn/start')?.[1] as Record<string, unknown>;
  expect(thread).toMatchObject({
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    permissions: 'mitzo-native-agent',
    config: {
      'features.shell_tool': true,
      'features.unified_exec': true,
      'features.shell_zsh_fork': false,
      notify: [],
    },
  });
  expect(thread).not.toHaveProperty('sandbox');
  expect(turn).toMatchObject({
    approvalPolicy: 'on-request',
    permissions: 'mitzo-native-agent',
    runtimeWorkspaceRoots: [expect.any(String)],
  });
  expect(turn).not.toHaveProperty('sandboxPolicy');
  const names = ((thread.dynamicTools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
  for (const name of ['Bash', 'Read', 'Write', 'Edit']) expect(names).not.toContain(name);
  expect(thread.developerInstructions).toContain(
    'Native Codex tools execute on the selected Local Mac',
  );
  expect(thread.developerInstructions).toContain('Automatic review is unavailable');
  expect(
    native
      .getCodexConversationStore()
      .commandStatus(f.reservation.conversationId, f.reservation.binding, f.request.clientMsgId),
  ).toBe('running');
  expect(await chat.startOwnedLocalCodexCommand(transport, clientId, input)).toMatchObject({
    dispatched: false,
  });
  expect(providerCalls).toBe(1);
  expect(launch).toHaveBeenCalledOnce();
  const call = (tool: string, arguments_: Record<string, unknown>, callId: string) =>
    callbacks!.onRequest(
      'item/tool/call',
      {
        threadId: 'real-host-thread',
        turnId: 'real-host-turn',
        callId,
        tool,
        arguments: arguments_,
      },
      new AbortController().signal,
    );
  const approvals = () =>
    transport.send.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'permission_request');
  const nextApproval = async (before: number) => {
    await vi.waitFor(() => expect(approvals().length).toBeGreaterThan(before), { timeout: 10000 });
    return approvals().at(-1)!;
  };
  // Reuse the admitted chat to prove gh takes the native approval path, without
  // executing GitHub commands, contacting GitHub or creating another app journey.
  expect(names).not.toContain('GitHubCli');
  expect(thread.developerInstructions).toContain('Use native gh');
  expect(thread.developerInstructions).toContain('git remote set-url');
  expect(thread.developerInstructions).not.toContain(
    'Another repository needs its own verified preparation',
  );
  // The host gh config store is a credential store: never granted. (It is in
  // the profile's deny entries only when it exists; the grant fence below
  // refuses it either way.)
  expect(JSON.stringify(thread.config)).not.toMatch(/\.config\/gh[^"]*":"(?:read|write)"/);
  // The sandbox cannot read the Keychain, so the host login reaches native
  // commands only through this private thread frame, never argv or prompts.
  expect(
    (thread.config as Record<string, Record<string, string>>)['shell_environment_policy.set'],
  ).toMatchObject({
    GH_TOKEN: 'gho_fixtureHostLogin',
    GIT_CONFIG_VALUE_1: '!/fixture/gh auth git-credential',
  });
  expect(
    JSON.stringify(launch.mock.calls, (_key, value) =>
      typeof value === 'bigint' ? String(value) : value,
    ),
  ).not.toContain('gho_fixtureHostLogin');
  expect(String(thread.developerInstructions)).not.toContain('gho_fixtureHostLogin');
  expect(thread.developerInstructions).toContain('gh api user --jq .login');
  expect(thread.developerInstructions).not.toContain('credential store is readable');
  // Native gh needs only network: the login arrives as GH_TOKEN. A request to
  // read the gh config store is a credential-store grant and is refused by the
  // fence without ever reaching the user.
  {
    const before = approvals().length;
    const refused = await callbacks!.onRequest(
      'item/commandExecution/requestApproval',
      {
        threadId: 'real-host-thread',
        turnId: 'real-host-turn',
        itemId: 'native-gh-config-store',
        startedAtMs: Date.now(),
        kind: 'command',
        environmentId: 'local',
        command: 'gh pr checks 358 --repo owner/repo',
        additionalPermissions: {
          network: { enabled: true },
          fileSystem: { read: [join(homedir(), '.config', 'gh')], write: null },
        },
        availableDecisions: ['accept', 'decline'],
      },
      new AbortController().signal,
      { requestId: 'native-gh-config-store', registerResponseFence: () => {} },
    );
    expect(refused).toEqual({ decision: 'decline' });
    expect(approvals().length).toBe(before);
  }
  const project = join(f.root, 'new projects', 'example');
  for (const operation of [
    {
      id: 'gh',
      command: 'gh pr checks 358 --repo owner/repo',
      additionalPermissions: {
        network: { enabled: true },
        fileSystem: null,
      },
    },
    {
      id: 'project',
      command: `mkdir -p '${project}/src' && git -C '${project}' init -b main && git -C '${project}' remote add origin https://example.invalid/team/project.git && git -C '${project}' remote set-url origin https://example.invalid/team/renamed.git`,
      additionalPermissions: {
        network: null,
        fileSystem: { read: null, write: [join(f.root, 'new projects')] },
      },
    },
  ]) {
    for (const decision of ['once', 'deny'] as const) {
      const before = approvals().length;
      const command = operation.command;
      const fences: Array<() => void> = [];
      const pending = callbacks!.onRequest(
        'item/commandExecution/requestApproval',
        {
          threadId: 'real-host-thread',
          turnId: 'real-host-turn',
          itemId: `native-${operation.id}-${decision}`,
          startedAtMs: Date.now(),
          kind: 'command',
          environmentId: 'local',
          command,
          additionalPermissions: operation.additionalPermissions,
          availableDecisions: ['accept', 'decline'],
        },
        new AbortController().signal,
        {
          requestId: `native-${operation.id}-${decision}`,
          registerResponseFence: (fence) => fences.push(fence),
        },
      );
      const approval = await Promise.race([
        nextApproval(before),
        pending.then((result) => {
          throw Error(`Native request settled before approval: ${JSON.stringify(result)}`);
        }),
      ]);
      expect(approval.toolName).toBe('NativeCommandApproval');
      expect(JSON.parse(approval.toolInput).params.command).toBe(command);
      expect(JSON.parse(approval.toolInput).params.additionalPermissions).toEqual(
        operation.additionalPermissions,
      );
      resolvePending(approval.permId, decision, undefined, f.reservation.conversationId);
      expect(await pending).toEqual({ decision: decision === 'once' ? 'accept' : 'decline' });
      for (const fence of fences) expect(fence).not.toThrow();
    }
  }
  expect(names).toContain('GoogleWorkspaceRead');
  const listing = await call(
    'ListIntegrationTools',
    { query: 'Google', limit: 20 },
    'google-discovery',
  );
  expect(JSON.stringify(listing)).toContain('GoogleWorkspaceRead');
  const beforeGoogleRead = approvals().length;
  const read = call(
    'GoogleWorkspaceRead',
    { operation: 'drive.export', fileId: 'fixture-document', mimeType: 'text/plain' },
    'google-read',
  );
  const approval = await nextApproval(beforeGoogleRead);
  expect(approval.description).toContain('fixture@example.test');
  expect(google.contentReads()).toHaveLength(0);
  expect(resolvePending(approval.permId, 'once', undefined, f.reservation.conversationId)).toBe(
    true,
  );
  const googleResult = await read;
  expect(googleResult).toMatchObject({ success: true });
  expect(JSON.stringify(googleResult)).toContain('Google document content from the approved read');
  expect(google.contentReads()).toHaveLength(1);
  expect(JSON.stringify(googleResult)).not.toContain('SECRET');
  const readInput = {
    operation: 'drive.export',
    fileId: 'fixture-document',
    mimeType: 'text/plain',
  };
  const deniedRead = call('GoogleWorkspaceRead', readInput, 'denied-google-read');
  const deniedApproval = await nextApproval(approvals().length);
  resolvePending(deniedApproval.permId, 'deny', undefined, f.reservation.conversationId);
  expect(await deniedRead).toMatchObject({ success: false });
  expect(google.contentReads()).toHaveLength(1);
  google.content.text = 'Approved long Google document. '.repeat(1000);
  const longRead = call('GoogleWorkspaceRead', readInput, 'long-google-read');
  const longApproval = await nextApproval(approvals().length);
  resolvePending(longApproval.permId, 'once', undefined, f.reservation.conversationId);
  const longResult = await longRead;
  expect(longResult).toMatchObject({ success: true });
  const preview = JSON.parse((longResult.contentItems as Array<{ text: string }>)[0]!.text);
  expect(preview).toMatchObject({
    format: 'tool-output-preview',
    complete: false,
    outputId: expect.any(String),
  });
  expect(names).toContain('ReadToolOutput');
  for (const toolId of ['GoogleWorkspaceRead', 'ReadToolOutput']) {
    const detail = await call('DescribeIntegrationTool', { toolId }, 'describe-' + toolId);
    expect(detail).toMatchObject({ success: true });
    expect(JSON.parse((detail.contentItems as Array<{ text: string }>)[0]!.text)).toMatchObject({
      toolId,
      invocation: 'direct',
      inputSchema:
        toolId === 'GoogleWorkspaceRead'
          ? { oneOf: expect.any(Array) }
          : { properties: { outputId: { type: 'string' }, limit: { maximum: 4096 } } },
    });
  }
  const retained = await call(
    'ReadToolOutput',
    { outputId: preview.outputId, offset: 0, limit: 1000 },
    'retained-google-read',
  );
  expect(retained).toMatchObject({ success: true });
  expect(JSON.stringify(retained)).toContain('Approved long Google document.');
  const grants = new SessionCapabilityGrants(chat.registry);
  const grant = grants.create(auth.id, {
    sessionIds: [f.reservation.conversationId],
    capability: {
      kind: 'google-read',
      email: 'fixture@example.test',
      resource: { kind: 'file', id: 'fixture-document' },
    },
    durationMinutes: 60,
  });
  const beforeReusable = approvals().length;
  const reusable = await call('GoogleWorkspaceRead', readInput, 'reusable-google-read');
  expect(reusable).toMatchObject({ success: true });
  expect(approvals()).toHaveLength(beforeReusable);
  const reusablePreview = JSON.parse((reusable.contentItems as Array<{ text: string }>)[0]!.text);
  expect(
    await call(
      'ReadToolOutput',
      { outputId: reusablePreview.outputId, limit: 1000 },
      'reusable-retained',
    ),
  ).toMatchObject({ success: true });
  await grants.revoke(auth.id, f.reservation.conversationId, grant.id);
  const revokedOutput = await call(
    'ReadToolOutput',
    { outputId: reusablePreview.outputId, limit: 1000 },
    'revoked-retained',
  );
  expect(revokedOutput).toMatchObject({ success: false });
  expect(JSON.stringify(revokedOutput)).not.toContain('Approved long Google document.');
  const retiredRead = call('GoogleWorkspaceRead', readInput, 'retired-google-read');
  const retiredApproval = await nextApproval(approvals().length);
  setConnectionsRuntime(null);
  resolvePending(retiredApproval.permId, 'once', undefined, f.reservation.conversationId);
  expect(await retiredRead).toMatchObject({ success: false });
  expect(google.contentReads()).toHaveLength(3);
  expect(JSON.stringify(transport.send.mock.calls)).not.toContain('SECRET');
  const profiles = JSON.stringify(thread.config);
  // This test runs against the real home, so it never creates a store there.
  // The Codex login root is always denied; the Google CLI store is denied when
  // present (absent stores are omitted from the bounded native policy) and is
  // never granted. The grant fence refusing absent stores is covered in
  // home-credential-stores.test.ts.
  expect(profiles).toContain(`${JSON.stringify(canonical(join(setup.root, 'private')))}:"deny"`);
  const gws = canonical(join(homedir(), '.config', 'gws'));
  if (existsSync(gws)) expect(profiles).toContain(`${JSON.stringify(gws)}:"deny"`);
  expect(profiles).not.toMatch(/\.config\/gws[^"]*":"(?:read|write)"/);
}, 40000);
