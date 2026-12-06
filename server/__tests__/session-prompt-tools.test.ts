import { afterEach, expect, it, vi } from 'vitest';
import { SessionRegistry } from '@mitzo/harness';
import { randomUUID } from 'node:crypto';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import { bindAgentToolSelection } from '../agent-tool-selection.js';
import { sessionPromptTools } from '../session-prompt-tools.js';
import { agentToolCatalog } from '../agent-tool-catalog.js';
import { retainNativeHostToolOperator } from '../native-host-tool-operator.js';
import { revokeAuthSession } from '../auth.js';
import { setPrStatusSource } from '../pr-status-tool.js';

const f = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'timer', status: 'active' })),
  send: vi.fn(async () => ({ id: 'message', state: 'pending' })),
  change: vi.fn(),
  list: vi.fn(() => []),
  sessions: vi.fn(async () => []),
  approve: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
    behavior: 'allow',
    updatedInput: input,
  })),
}));
vi.mock('../session-prompt-runtime.js', () => ({ getSessionPrompts: () => f }));
vi.mock('../permission-handler.js', () => ({ buildPermissionHandler: () => f.approve }));
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  vi.clearAllMocks();
});
function fixture(signed = true) {
  const registry = new SessionRegistry();
  cleanup.push(() => registry.dispose());
  registry.register('operator:worker', {
    transport: { send() {}, isOpen: () => true },
    abortController: new AbortController(),
    sessionId: 'worker',
    mode: 'agent',
    sessionAllowList: new Set(),
  });
  const session = registry.get('operator:worker')!;
  if (signed)
    cleanup.push(
      bindAgentLibraryTransport('operator', { id: 'login', expiresAt: Date.now() + 60000 }),
    );
  const tools = sessionPromptTools(
    'worker',
    session,
    registry,
    '',
    async () => {},
    () => {},
  );
  return {
    tools,
    registry,
    session,
    call: { turnId: 'turn', callId: 'verified-call' },
    signal: new AbortController().signal,
  };
}
it.each(['logout', 'expiry', 'release'])(
  'sends after viewer disconnect but refuses %s without borrowing a replacement viewer',
  async (reason) => {
    const x = fixture(false);
    const auth = { id: randomUUID(), expiresAt: Date.now() + 60000 };
    x.session.ownedLocalAuthSessionId = auth.id;
    x.session.ownerConnectionId = 'viewer';
    const disconnect = bindAgentLibraryTransport('viewer', auth);
    cleanup.push(disconnect);
    const release = retainNativeHostToolOperator(x.session, 'viewer');
    cleanup.push(release);
    disconnect();
    const input = { requestId: randomUUID(), sessionId: 'coordinator', text: 'Finished' };
    expect((await x.tools.execute('SendSessionMessage', input, x.signal, x.call))?.isError).toBe(
      false,
    );
    cleanup.push(
      bindAgentLibraryTransport('replacement', { id: randomUUID(), expiresAt: auth.expiresAt }),
    );
    x.session.ownerConnectionId = 'replacement';
    if (reason === 'logout') revokeAuthSession(auth);
    else if (reason === 'expiry') {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(auth.expiresAt + 1);
    } else release();
    expect(
      (
        await x.tools.execute(
          'SendSessionMessage',
          { ...input, requestId: randomUUID() },
          x.signal,
          x.call,
        )
      )?.isError,
    ).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  },
);

it('keeps the admitted sender through a viewer reconnect during message approval', async () => {
  const x = fixture(false);
  const auth = { id: randomUUID(), expiresAt: Date.now() + 60000 };
  x.session.ownedLocalAuthSessionId = auth.id;
  x.session.ownerConnectionId = 'viewer';
  const disconnect = bindAgentLibraryTransport('viewer', auth);
  cleanup.push(disconnect, retainNativeHostToolOperator(x.session, 'viewer'));
  f.approve.mockImplementationOnce(async (_name, input) => {
    disconnect();
    x.session.ownerConnectionId = 'new-viewer';
    return { behavior: 'allow', updatedInput: input };
  });
  expect(
    (
      await x.tools.execute(
        'SendSessionMessage',
        { requestId: randomUUID(), sessionId: 'coordinator', text: 'Finished' },
        x.signal,
        x.call,
      )
    )?.isError,
  ).toBe(false);
  expect(f.send).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id: auth.id }),
    'worker',
    expect.any(Function),
  );
});
it('uses verified runtime source for agent timers and callbacks and preserves ordinary approval', async () => {
  const x = fixture();
  const input = { requestId: randomUUID(), prompt: 'Check PR #7', intervalMinutes: 10 };
  expect((await x.tools.execute('SchedulePrompt', input, x.signal, x.call))?.isError).toBe(false);
  expect(f.create).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 'worker' }),
    expect.objectContaining({ id: 'login' }),
    'agent',
    'worker',
    expect.any(Function),
  );
  const message = {
    requestId: randomUUID(),
    sessionId: 'coordinator',
    text: 'Task T finished.',
    workId: 'T',
  };
  expect((await x.tools.execute('SendSessionMessage', message, x.signal, x.call))?.isError).toBe(
    false,
  );
  expect(f.send).toHaveBeenCalledWith(
    message,
    expect.objectContaining({ id: 'login' }),
    'worker',
    expect.any(Function),
  );
  expect(f.approve).toHaveBeenCalledTimes(2);
});
it('rejects missing signed actor, forged source, missing call identity, and deselected tools', async () => {
  const x = fixture(false),
    input = { requestId: randomUUID(), sessionId: 'other', text: 'Hello' };
  expect((await x.tools.execute('SendSessionMessage', input, x.signal, x.call))?.isError).toBe(
    true,
  );
  cleanup.push(
    bindAgentLibraryTransport('operator', { id: 'login', expiresAt: Date.now() + 60000 }),
  );
  expect(
    (
      await x.tools.execute(
        'SendSessionMessage',
        { ...input, senderSessionId: 'forged' },
        x.signal,
        x.call,
      )
    )?.isError,
  ).toBe(true);
  expect((await x.tools.execute('SendSessionMessage', input, x.signal))?.isError).toBe(true);
  bindAgentToolSelection(x.session, { tools: [] } as never);
  expect((await x.tools.execute('SendSessionMessage', input, x.signal, x.call))?.isError).toBe(
    true,
  );
  expect(f.send).not.toHaveBeenCalled();
});
it('serves PrStatus through the dispatcher without operator capture, and refuses it when deselected or denied', async () => {
  // No signed operator: a chat PR Watch woke in the background can still read.
  const x = fixture(false);
  const rows = vi.fn(() => []);
  setPrStatusSource({ rows });
  cleanup.push(() => setPrStatusSource(undefined));
  const ok = await x.tools.execute('PrStatus', { pr: 7 }, x.signal, x.call);
  expect(ok?.isError).toBe(false);
  expect(JSON.parse(ok!.content)).toMatchObject({ githubCalls: 0, watched: false });
  expect(f.approve).not.toHaveBeenCalled();
  // Invalid input never reaches the source.
  expect(
    (await x.tools.execute('PrStatus', { repository: 'not a repo' }, x.signal, x.call))?.isError,
  ).toBe(true);
  // A missing PR Watch source is an explicit error result, not an empty answer.
  setPrStatusSource(undefined);
  const missing = await x.tools.execute('PrStatus', {}, x.signal, x.call);
  expect(missing).toMatchObject({ isError: true });
  expect(missing?.content).toMatch(/PR Watch is not available/);
  setPrStatusSource({ rows });
  // An active skill whose ceiling excludes it refuses it.
  x.session.activeSkillPolicy = new Set(['Read']);
  const denied = await x.tools.execute('PrStatus', {}, x.signal, x.call);
  expect(denied).toMatchObject({ isError: true });
  expect(denied?.content).toMatch(/can no longer use this tool/);
  x.session.activeSkillPolicy = null;
  // A profile that does not select it refuses it.
  bindAgentToolSelection(x.session, { tools: [] } as never);
  const deselected = await x.tools.execute('PrStatus', {}, x.signal, x.call);
  expect(deselected).toMatchObject({ isError: true });
  expect(deselected?.content).toMatch(/can no longer use this tool/);
  expect(rows).toHaveBeenCalledTimes(1);
});
it('keeps listings read-only and makes task and session tools selectable across ordinary host routes', async () => {
  const x = fixture();
  expect((await x.tools.execute('SessionTimers', { operation: 'list' }, x.signal))?.isError).toBe(
    false,
  );
  expect(f.approve).not.toHaveBeenCalled();
  const taskExecution = agentToolCatalog().find((tool) => tool.name === 'TaskExecution');
  expect(taskExecution?.description).toMatch(/run has no GitHub login/);
  expect(taskExecution?.description).toMatch(/native gh.*github_read.*RequestGithubPublish/);
  expect(taskExecution?.description).toMatch(/nested repository.*native git/);
  expect(agentToolCatalog().find((tool) => tool.name === 'TaskExecution')?.routes).toEqual([
    'local-api',
    'codex',
    'codex-owned-local',
    'claude-sdk',
  ]);
  for (const name of ['SchedulePrompt', 'SessionTimers', 'SendSessionMessage'])
    expect(agentToolCatalog().find((tool) => tool.name === name)?.routes).toEqual([
      'local-api',
      'codex',
      'codex-owned-local',
      ...(name === 'TaskExecution' ? [] : ['claude-sdk']),
    ]);
});
