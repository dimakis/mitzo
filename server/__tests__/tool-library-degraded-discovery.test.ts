import './fixtures/offline-user-home.js';
import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { SessionRegistry } from '@mitzo/harness';
import { createSdkToolLibrary } from '../tool-library-sdk.js';
import { connectCodexMcpTools, mcpSourceId } from '../codex-mcp-tools.js';
import { runtimeFailureDiagnostics } from '../runtime-failure-diagnostics.js';
import { bindToolLibraryStatus, readToolLibraryStatus } from '../tool-library-status.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Two default sources: `jira` never answers initialize (the MCP SDK's own
 * request timeout, McpError -32001), `files` is healthy. */
function sources() {
  let jiraHealthy = false;
  const closed: string[] = [];
  const connect = vi.fn(async (config: { command: string }) => {
    if (config.command === 'jira' && !jiraHealthy)
      throw Error('MCP connection failed', {
        cause: Object.assign(Error('Request timed out'), { code: -32001 }),
      });
    return {
      listTools: async () => ({
        tools: [{ name: `${config.command}_search`, inputSchema: { type: 'object' } }],
      }),
      callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      close: async () => {
        closed.push(config.command);
      },
    };
  });
  return {
    configs: { jira: { command: 'jira' }, files: { command: 'files' } },
    connect,
    closed,
    recover: () => {
      jiraHealthy = true;
    },
  };
}

function chat() {
  const registry = new SessionRegistry();
  cleanups.push(() => registry.dispose());
  registry.register('owner', {
    sessionId: 'degraded-chat',
    cwd: process.cwd(),
    mode: 'auto',
    abortController: new AbortController(),
    sessionAllowList: new Set(),
    transport: { isOpen: () => true, send: () => {} },
  } as never);
  return { registry, session: registry.get('owner')! };
}

it('keeps the default MCP owner fail-fast unless isolation is requested, naming the source', async () => {
  const { configs, connect } = sources();
  const failure: unknown = await connectCodexMcpTools(configs, {
    cwd: process.cwd(),
    env: {},
    signal: new AbortController().signal,
    connect: connect as never,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(runtimeFailureDiagnostics(failure)).toMatchObject({
    mcpSourceId: mcpSourceId('jira'),
    mcpStage: 'connect',
    mcpFailure: 'timeout',
  });
});

it('starts without one slow default source, names it, and recovers it on retry', async () => {
  const { configs, connect, closed, recover } = sources();
  const { registry, session } = chat();
  const library = (await createSdkToolLibrary({
    sessionId: 'degraded-chat',
    session,
    registry,
    defaultMcpServers: configs,
    cwd: process.cwd(),
    env: {},
    configured: { connect } as never,
    assertCurrent: async () => {},
    assertCurrentSync: () => {},
  }))!;
  // The healthy source's tools stay published; only jira is omitted.
  expect(library.allowedTools).toHaveLength(1);
  expect(library.unavailable()).toEqual([
    { server: 'jira', sourceId: mcpSourceId('jira'), stage: 'connect', reason: 'timeout' },
  ]);
  bindToolLibraryStatus(session, library);
  expect(readToolLibraryStatus(session)).toEqual({
    live: true,
    retrying: false,
    unavailable: [{ server: 'jira', stage: 'connect', reason: 'timeout' }],
  });

  const server = library.createServer({
    assertCurrent: async () => {},
    assertCurrentSync: () => {},
  });
  const client = new Client({ name: 'offline-sdk', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  await client.connect(b);
  cleanups.push(async () => {
    await client.close();
    await server.instance.close();
  });
  expect((await client.listTools()).tools.map(({ description }) => description)).toEqual([
    expect.stringMatching(/^mcp__files__files_search/),
  ]);
  const changed = new Promise<void>((resolve) =>
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()),
  );

  recover();
  await expect(library.retryUnavailable()).resolves.toEqual([]);
  await changed;
  expect(library.unavailable()).toEqual([]);
  const tools = (await client.listTools()).tools;
  expect(tools.map(({ description }) => description)).toEqual([
    expect.stringMatching(/^mcp__files__files_search/),
    expect.stringMatching(/^mcp__jira__jira_search/),
  ]);
  // Recovered tools are handled by the same published owner.
  expect(library.handles(`mcp__mitzo-tool-library__${tools[1]!.name}`)).toBe(true);
  // Retry launched only the omitted source, and closed its discovery peer.
  expect(connect.mock.calls.slice(-1).map(([config]) => config.command)).toEqual(['jira']);
  expect(closed).toContain('jira');
});
