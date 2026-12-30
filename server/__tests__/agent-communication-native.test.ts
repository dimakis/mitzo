import { afterAll, afterEach, expect, it, vi } from 'vitest';

const communicationWarnings = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>);
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      if (module !== 'agent-communication') return logger;
      return new Proxy(logger, {
        get: (target, key, receiver) =>
          key === 'warn'
            ? (message: string, fields: Record<string, unknown>) => {
                communicationWarnings.push([message, fields]);
                return target.warn(message, fields);
              }
            : Reflect.get(target, key, receiver),
      });
    },
  };
});
import { join } from 'node:path';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import * as sandboxedCommand from '../sandboxed-command.js';
import * as childProcess from 'node:child_process';
import { captureNativeLocalRepositoryReader } from '../local-repository-native-read.js';
import { captureNativeLocalRepositoryPreparationSource } from '../local-repository-preparation-source.js';
import { LocalRepositoryReadAccess } from '../local-repository-read-access.js';
import { createHash, randomUUID } from 'node:crypto';
import { type AgentMessage } from '@mitzo/protocol';
import { steerNativeAgentMessage } from '../agent-message-runtime.js';
import { SessionRegistry, resolvePending, type ManagedSession } from '@mitzo/harness';
import { ownedRuntimeFixture } from './fixtures/owned-local-codex-runtime.js';
import { login, authenticateToken, setAuthRevocationStore, revokeAuthSession } from '../auth.js';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import { retainNativeHostToolOperator } from '../native-host-tool-operator.js';
import { retainAgentContextAuthority } from '../agent-context-authority.js';
import {
  captureNativeHostToolContext,
  type NativeHostToolContext,
} from '../native-host-tool-context.js';
import { bindAgentToolSelection } from '../agent-tool-selection.js';
import { CodexConversationStore } from '../codex-conversation-store.js';
import type { Database } from 'better-sqlite3';
import {
  editCodexQueuedCommand,
  editedCodexCommand,
  readEditableCodexQueueOverview,
} from '../codex-chat-session.js';
import { EventStore } from '../event-store.js';
import { retainTelosWorkRoleContext } from '../telos-work-role-context.js';
import { observeWorkConversation } from '../telos-work-observation.js';
import { CodexConversation, type CodexConversationOptions } from '../codex-conversation.js';
import { composeOwnedLocalNativeExecutionPolicy } from '../owned-local-codex-native-policy.js';
import { codexNativeExecutionPolicy } from '../codex-native-execution-policy.js';
import { createCodexNativeApprovalHandler } from '../codex-native-approvals.js';
import type { CodexLifecycleTransport } from '../codex-app-server-client.js';
import {
  OrdinaryLocalCodexOwnedRuntime,
  type OrdinaryLocalCodexOwnedDispatch,
} from '../ordinary-local-codex-owned-runtime.js';
import {
  agentCommunicationDefinitions,
  sessionAgentCommunicationTools,
  recordAgentMessageAcceptance,
  recordAgentMessageCommandOutcome,
  cancelCommandWithAgentReceipt,
} from '../agent-communication-tools.js';
import { createAgentMessageApprover } from '../agent-communication-permission.js';
import { createCredentialSdkServer } from '../credential-sdk-tools.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const hostReadGuard = vi.hoisted(() => ({ forbidden: false }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const guarded = vi.fn((...args: Parameters<typeof actual.execFile>) => {
    if (hostReadGuard.forbidden)
      throw Error('Direct host helper is forbidden for the native factory');
    return actual.execFile(...args);
  });
  // Existing Git fixture owners use Node's custom promisified result shape.
  // Preserve it while guarding the callback helper path under test.
  for (const key of Object.getOwnPropertySymbols(actual.execFile))
    Object.defineProperty(guarded, key, Object.getOwnPropertyDescriptor(actual.execFile, key)!);
  return {
    ...actual,
    execFile: guarded,
  };
});

const cleanups: Array<() => void | Promise<void>> = [];
const revocations = new EventStore(':memory:');
type NativeCall = Parameters<CodexConversationOptions['executeTool']>[3];
type ReadScopeFault =
  | 'tuple'
  | 'call'
  | 'tool'
  | 'hash'
  | 'async-assertion'
  | 'async-capture'
  | 'getter-facet'
  | 'getter-data'
  | 'enumerable-facet';
setAuthRevocationStore(revocations);
afterAll(() => revocations.close());
afterEach(async () => {
  hostReadGuard.forbidden = false;
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('keeps native peer discovery available after viewer replacement, until operator revocation', async () => {
  const f = await fixture();
  cleanups.push(retainNativeHostToolOperator(f.a.session, f.a.session.ownerConnectionId!));
  f.a.session.ownerConnectionId = 'disconnected-viewer';
  const result = await f.a.call({ operation: 'list' });
  expect(result.response.success, String(result.value)).toBe(true);
  expect(result.value.chats).toEqual(
    expect.arrayContaining([expect.objectContaining({ conversationId: f.b.sessionId })]),
  );
  revokeAuthSession(f.auth);
  expect((await f.a.call({ operation: 'list' })).response.success).toBe(false);
}, 20000);
it('names a saved Telos peer from retained setup without inspecting messages or starting it', async () => {
  const f = await fixture();
  const text = JSON.stringify({ summary: 'PR monitor architecture' });
  retainTelosWorkRoleContext(f.f.events, f.b.sessionId, f.b.initial.lease.binding, {
    version: 1,
    itemId: 'architecture-slice',
    role: 'worker',
    leadConversationId: f.a.sessionId,
    brief: { revision: 'r1', text, sha256: createHash('sha256').update(text).digest('hex') },
    parentCriteria: [],
    overallGoal: { itemId: 'monitor', revision: 'r1', text: 'PR monitoring' },
    sources: [],
    artifacts: [],
  });
  const result = await f.a.call({ operation: 'list' });
  expect(observeWorkConversation(f.f.events, f.b.sessionId).name).toBe('PR monitor architecture');
  expect(result.response.success).toBe(true);
  expect(result.value.chats).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        conversationId: f.b.sessionId,
        summary: 'PR monitor architecture',
      }),
    ]),
  );
}, 20000);

it('retains the original combined read owner and refuses borrowed context or scope', async () => {
  let checked = false;
  let failure: unknown;
  const execute = vi.spyOn(sandboxedCommand, 'executeSandboxedCommand');
  const f = await fixture({
    nativeBaseReads: true,
    hostWideNativeReads: true,
    observe: async (context) => {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(context, 'captureNativeReadOwner');
        expect(descriptor).toMatchObject({
          enumerable: false,
          writable: false,
          configurable: false,
        });
        expect(typeof descriptor?.value).toBe('function');
        const capture = descriptor!.value;
        expect(Object.isFrozen(capture)).toBe(true);
        const scope = context.nativeBaseReadScope!;
        const owner = Reflect.apply(capture, context, [scope]);
        if (
          !owner ||
          typeof owner !== 'object' ||
          !('context' in owner) ||
          !('scope' in owner) ||
          !('signal' in owner) ||
          !('assertCurrentSync' in owner) ||
          typeof owner.assertCurrentSync !== 'function' ||
          !('assertCurrent' in owner) ||
          typeof owner.assertCurrent !== 'function'
        )
          throw Error('Fixture combined owner unavailable');
        expect(Object.isFrozen(owner)).toBe(true);
        expect(JSON.stringify(owner)).toBe('{}');
        expect(owner.context).toBe(context);
        expect(owner.scope).toBe(scope);
        expect(owner.signal).toBe(context.signal);
        expect(Object.isFrozen(owner.assertCurrentSync)).toBe(true);
        expect(Object.isFrozen(owner.assertCurrent)).toBe(true);
        owner.assertCurrentSync();
        await owner.assertCurrent();
        const originalDirectory = context.session.cwd;
        try {
          context.session.cwd = originalDirectory + '-drift';
          expect(owner.assertCurrentSync.bind(owner)).toThrow();
          await expect(owner.assertCurrent()).rejects.toThrow();
        } finally {
          context.session.cwd = originalDirectory;
        }
        expect(() => Reflect.apply(capture, context, [{ ...scope }])).toThrow();
        expect(() => Reflect.apply(capture, { ...context }, [scope])).toThrow();
        const descriptors = Object.getOwnPropertyDescriptors(context);
        descriptors.captureNativeReadOwner = {
          ...descriptor,
          value: Object.freeze(capture.bind(context)),
        };
        const borrowed = Object.freeze(Object.create(Object.getPrototypeOf(context), descriptors));
        await expect(
          captureNativeLocalRepositoryReader(borrowed, { deadline: Date.now() + 30000 }),
        ).rejects.toThrow();
        expect(execute).not.toHaveBeenCalled();
        checked = true;
      } catch (error) {
        failure = error;
      }
    },
  });
  const result = await f.a.call({ operation: 'list' });
  if (failure) throw failure;
  expect(result.response.success).toBe(true);
  expect(checked).toBe(true);
}, 20000);

it.runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')(
  'qualifies two unrelated unenrolled preparation sources through the actual original native reader with fresh revalidation',
  async () => {
    const sources: string[] = [];
    const runs: Parameters<typeof sandboxedCommand.executeSandboxedCommand>[0][] = [];
    const timings: Array<{ operation: string; fixturePath: string; ms: number }> = [];
    const verificationTimings: Array<{ helperCount: number; ms: number }> = [];
    const originalVerify = LocalRepositoryReadAccess.prototype.verify;
    vi.spyOn(LocalRepositoryReadAccess.prototype, 'verify').mockImplementation(async function (
      this: LocalRepositoryReadAccess,
    ) {
      const helperCount = timings.length,
        started = performance.now();
      try {
        return await originalVerify.call(this);
      } finally {
        verificationTimings.push({ helperCount, ms: performance.now() - started });
      }
    });
    const actual = sandboxedCommand.executeSandboxedCommand;
    vi.spyOn(sandboxedCommand, 'executeSandboxedCommand').mockImplementation(async (request) => {
      runs.push(request);
      const started = Date.now();
      try {
        return await actual(request);
      } finally {
        timings.push({
          operation: request.command.match(/"operation":"([^"]+)"/)?.[1] ?? 'unknown',
          fixturePath:
            request.command
              .match(/"file_path":"([^"]+)"/)?.[1]
              ?.split('/')
              .slice(-3)
              .join('/') ?? 'unknown',
          ms: Date.now() - started,
        });
      }
    });
    let checked = 0;
    let failure: unknown;
    let stage = 'not-started';
    const ownerTimings = { contextSyncMs: 0, scopeSyncMs: 0, asyncMs: 0, samples: 3 };
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      nativePrivateName: 'Café-private',
      observe: async (context) => {
        try {
          expect(context.nativeBaseReadScope!.assertCurrentSync).toBe(context.assertCurrentSync);
          for (let sample = 0; sample < ownerTimings.samples; sample++) {
            let started = performance.now();
            context.assertCurrentSync();
            ownerTimings.contextSyncMs += performance.now() - started;
            started = performance.now();
            context.nativeBaseReadScope!.assertCurrentSync();
            ownerTimings.scopeSyncMs += performance.now() - started;
            started = performance.now();
            await context.assertCurrent();
            ownerTimings.asyncMs += performance.now() - started;
          }
          for (const source of sources) {
            stage = 'initial-capture';
            const before = await readFile(join(source, '.git', 'index'));
            const sourceBytes = await readFile(join(source, 'unrelated.txt'));
            const held = await captureNativeLocalRepositoryPreparationSource(context, {
              workspaceId: randomUUID(),
              sourcePath: source,
              taskRoot: join(f.f.root, 'pending-tasks'),
            });
            expect(held.source.path).toBe(source);
            expect(held.baseOid).toMatch(/^[a-f0-9]{40}$/);
            expect(held.allocationFacts.source.path).toBe(source);
            expect(held.allocationFactsSha256).toMatch(/^[a-f0-9]{64}$/);
            const initialScratch = new Set(runs.map((request) => request.cwd));
            stage = 'fresh-base-revalidation';
            await held.assertCurrent();
            expect(runs.some((request) => !initialScratch.has(request.cwd))).toBe(true);
            expect(await readFile(join(source, '.git', 'index'))).toEqual(before);
            expect(await readFile(join(source, 'unrelated.txt'))).toEqual(sourceBytes);
            checked++;
            stage = 'complete';
          }
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    });
    await mkdir(join(f.f.root, 'pending-tasks'));
    for (const name of ['unenrolled-one', 'unenrolled-two']) {
      const source = join(f.f.root, name);
      sources.push(source);
      await mkdir(source);
      const git = (...args: string[]) =>
        childProcess.execFileSync(
          'git',
          [
            '-C',
            source,
            '-c',
            'commit.gpgsign=false',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'maintenance.auto=false',
            '-c',
            'gc.auto=0',
            ...args,
          ],
          {
            env: {
              PATH: '/usr/bin:/bin',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_SYSTEM: '/dev/null',
            },
          },
        );
      git('init', '-q', '-b', name);
      git('config', 'user.name', 'Offline fixture');
      git('config', 'user.email', 'offline@example.invalid');
      await writeFile(join(source, 'unrelated.txt'), `${name} ORIGINAL SOURCE BYTES`);
      git('add', '.');
      git('commit', '-qm', name);
    }
    const result = await f.a.call({ operation: 'list' });
    if (failure)
      console.info('Synthetic source helper/owner timings', {
        timings,
        ownerTimings,
        verificationTimings,
      });
    expect({ stage, failure }).toEqual({ stage: 'complete', failure: undefined });
    expect(result.response.success).toBe(true);
    expect(checked).toBe(2);
    expect(f.a.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    for (const directory of new Set(runs.map((request) => request.cwd)))
      await expect(stat(directory)).rejects.toThrow();
  },
  150000,
);

it.runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')(
  'qualifies an ordinary unenrolled source with 26 loose refs through the original signed native reader',
  async () => {
    let source = '',
      expectedHead = '',
      qualified = false,
      failure: unknown;
    let phase = 'initial';
    const timings: { operation: string; elapsedMs: number }[] = [];
    const runs: Parameters<typeof sandboxedCommand.executeSandboxedCommand>[0][] = [];
    const actual = sandboxedCommand.executeSandboxedCommand;
    vi.spyOn(sandboxedCommand, 'executeSandboxedCommand').mockImplementation(async (request) => {
      runs.push(request);
      const started = Date.now();
      try {
        return await actual(request);
      } finally {
        timings.push({
          operation: request.command.match(/"operation":"([^"]+)"/)?.[1] ?? 'capture',
          elapsedMs: Date.now() - started,
        });
      }
    });
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      observe: async (context) => {
        try {
          const index = await readFile(join(source, '.git', 'index'));
          const held = await captureNativeLocalRepositoryPreparationSource(context, {
            workspaceId: randomUUID(),
            sourcePath: source,
            taskRoot: join(f.f.root, 'pending-tasks'),
          });
          expect(held.baseOid).toBe(expectedHead);
          expect(held.baseBranch).toBe('base');
          expect(held.referenceCoverage).toBe('preparation-head-and-namespace-v1');
          const original = held.allocationFacts.source;
          expect(original.referenceCoverage).toBe(held.referenceCoverage);
          expect(held.anchorsSha256).toBe(
            createHash('sha256')
              .update(
                JSON.stringify({
                  source: original.sourceAnchor,
                  common: original.commonAnchor,
                  referenceCoverage: held.referenceCoverage,
                }),
              )
              .digest('hex'),
          );
          phase = 'fresh';
          const firstScratch = new Set(runs.map((request) => request.cwd));
          await held.revalidateAllocationFacts();
          expect(runs.some((request) => !firstScratch.has(request.cwd))).toBe(true);
          expect(await readFile(join(source, '.git', 'index'))).toEqual(index);
          expect(await readFile(join(source, 'source.txt'), 'utf8')).toBe('MANY-REF SOURCE BYTES');
          qualified = true;
        } catch (error) {
          failure = error;
        }
      },
    });
    source = join(f.f.root, 'unenrolled-many-refs');
    await mkdir(source);
    await mkdir(join(f.f.root, 'pending-tasks'));
    const git = (...args: string[]) =>
      childProcess
        .execFileSync(
          'git',
          [
            '-C',
            source,
            '-c',
            'commit.gpgsign=false',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'maintenance.auto=false',
            '-c',
            'gc.auto=0',
            ...args,
          ],
          {
            encoding: 'utf8',
            env: {
              PATH: '/usr/bin:/bin',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_SYSTEM: '/dev/null',
            },
          },
        )
        .trim();
    git('init', '-q', '-b', 'base');
    git('config', 'user.name', 'Offline fixture');
    git('config', 'user.email', 'offline@example.invalid');
    await writeFile(join(source, 'source.txt'), 'MANY-REF SOURCE BYTES');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    for (let index = 0; index < 25; index++)
      git('branch', `topic/branch-${String(index).padStart(2, '0')}`);
    expectedHead = git('rev-parse', 'HEAD');
    expect(git('for-each-ref', '--format=%(refname)', 'refs/heads').split('\n')).toHaveLength(26);
    const result = await f.a.call({ operation: 'list' });
    if (failure)
      console.info('Synthetic many-ref refusal profile', {
        phase,
        timings,
        helperCount: runs.length,
        referenceByteCalls: runs.filter(
          (request) =>
            request.command.includes('"operation":"ReadBytes"') &&
            request.command.includes('/refs/heads/'),
        ).length,
      });
    expect(failure).toBeUndefined();
    expect(
      runs.filter(
        (request) =>
          request.command.includes('"operation":"ReadBytes"') &&
          request.command.includes('/refs/heads/topic/'),
      ),
    ).toHaveLength(0);
    expect(qualified).toBe(true);
    expect(result.response.success).toBe(true);
    expect(f.a.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    for (const path of new Set(runs.map((request) => request.cwd)))
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  },
  90000,
);

it.runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')(
  'native reader factory uses the original host-wide scope and only owned scratch for actual sandboxed bytes',
  async () => {
    const original = sandboxedCommand.executeSandboxedCommand;
    const runs: Parameters<typeof original>[0][] = [];
    vi.spyOn(sandboxedCommand, 'executeSandboxedCommand').mockImplementation(async (options) => {
      runs.push(options);
      return original(options);
    });
    let read = '';
    let privateSerialization = false;
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      nativePrivateName: 'Café-private',
      observe: async (context) => {
        expect(context.nativeBaseReadScope!.readableRoots).toContain('/');
        const reader = await captureNativeLocalRepositoryReader(context, {
          deadline: Date.now() + 30000,
        });
        const access = new LocalRepositoryReadAccess(reader);
        privateSerialization = JSON.stringify(reader) === '{}';
        try {
          await access.pinRoot(join(f.f.root, 'reader-source'));
          read = (
            await access.read(join(f.f.root, 'reader-source', 'allowed-read.txt'), 1024)
          ).toString();
          expect(await access.readLink(join(f.f.root, 'reader-source', 'AGENTS.md'))).toBe(
            'allowed-read.txt',
          );
          await access.verify();
        } finally {
          await reader.dispose();
        }
        expect(runs.length).toBeGreaterThanOrEqual(3);
        for (const operation of ['CaptureReadAnchor', 'ListDirectory', 'ReadBytes', 'ReadLink'])
          expect(
            runs.some((options) => options.command.includes(`"operation":"${operation}"`)),
          ).toBe(true);
        for (const options of runs) {
          expect(options.readableRoots).toBeUndefined();
          expect(options.writableRoots).toEqual([options.cwd]);
          expect(options.cwd).not.toBe(f.f.root);
          expect(options.cwd.startsWith(f.f.root + '/')).toBe(false);
          expect(options.deniedRoots).toEqual(
            expect.arrayContaining([...context.nativeBaseReadScope!.deniedRoots]),
          );
          expect(options.privateOutput).toBe('separate');
          expect(options.networkAccess).toBeUndefined();
          expect(options.env).toEqual({ PATH: '/usr/bin:/bin' });
          await expect(stat(options.cwd)).rejects.toThrow();
        }
        await expect(reader.captureReadAnchor(f.f.root)).rejects.toThrow();
      },
    });
    await mkdir(join(f.f.root, 'reader-source'));
    await writeFile(
      join(f.f.root, 'reader-source', 'allowed-read.txt'),
      'synthetic authorized bytes',
    );
    await symlink('allowed-read.txt', join(f.f.root, 'reader-source', 'AGENTS.md'));
    const hostHelper = vi.mocked(childProcess.execFile);
    hostHelper.mockClear();
    hostReadGuard.forbidden = true;
    expect((await f.a.call({ operation: 'list' })).response.success).toBe(true);
    expect(privateSerialization).toBe(true);
    expect(hostHelper).not.toHaveBeenCalled();
    expect(read).toBe('synthetic authorized bytes');
    expect(await readFile(join(f.f.root, 'reader-source', 'allowed-read.txt'), 'utf8')).toBe(read);
    expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  },
  60000,
);

it
  .runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')
  .each([false, true])(
  'native reader factory exposes actual qualified absence only while its original owner remains current (revoke=%s)',
  async (revoke) => {
    const original = sandboxedCommand.executeSandboxedCommand;
    let currentPolicy = true;
    let missingOperation = false;
    let checked = false;
    vi.spyOn(sandboxedCommand, 'executeSandboxedCommand').mockImplementation(async (options) => {
      const result = await original(options);
      if (missingOperation && revoke) currentPolicy = false;
      return result;
    });
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      nativePrivateName: 'Café-private',
      nativePolicyCheck: () => {
        if (!currentPolicy) throw Error('Original native policy revoked');
      },
      observe: async (context) => {
        const reader = await captureNativeLocalRepositoryReader(context, {
          deadline: Date.now() + 30000,
        });
        const absent = join(f.f.root, 'absent-native-directory');
        try {
          expect((await reader.captureReadAnchor(f.f.root)).rootPath).toBe(f.f.root);
          missingOperation = true;
          const error = await reader.captureReadAnchor(absent).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          expect(error).toBeInstanceOf(Error);
          expect(error).toMatchObject({
            message: revoke
              ? 'Local repository native reads unavailable'
              : 'Anchored native read unavailable',
          });
          if (revoke) expect(error).not.toHaveProperty('code');
          else expect(error).toHaveProperty('code', 'ENOENT');
          expect(String(error)).not.toContain(absent);
          checked = true;
        } finally {
          await reader.dispose();
        }
      },
    });
    expect((await f.a.call({ operation: 'list' })).response.success).toBe(!revoke);
    expect(checked).toBe(true);
    expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  },
  40000,
);

it.each([false, true])(
  'native reader factory refuses missing or narrow original scopes before source lookup (scope=%s)',
  async (nativeBaseReads) => {
    const run = vi.spyOn(sandboxedCommand, 'executeSandboxedCommand');
    const f = await fixture({
      nativeBaseReads,
      observe: async (context) => {
        await expect(
          captureNativeLocalRepositoryReader(context, { deadline: Date.now() + 30000 }),
        ).rejects.toThrow();
      },
    });
    expect((await f.a.call({ operation: 'list' })).response.success).toBe(true);
    expect(run).not.toHaveBeenCalled();
  },
  20000,
);

it
  .runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')
  .each(['case', 'unicode'] as const)(
  'native reader factory denies actual synthetic %s-equivalent private directories without returning their identity',
  async (alias) => {
    let attempted = false;
    let equivalentVolume = false;
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      nativePrivateName: 'Café-private',
      observe: async (context) => {
        const denied = join(f.f.root, 'Café-private');
        const variant = join(
          f.f.root,
          alias === 'case' ? 'CAFÉ-PRIVATE' : 'Café-private'.normalize('NFD'),
        );
        const actual = await stat(denied, { bigint: true });
        const other = await stat(variant, { bigint: true }).catch(() => undefined);
        equivalentVolume = actual.dev === other?.dev && actual.ino === other?.ino;
        if (!equivalentVolume) return; // Explicit case-sensitive-volume distinction.
        const reader = await captureNativeLocalRepositoryReader(context, {
          deadline: Date.now() + 30000,
        });
        try {
          // A denied result alone could reflect a broken interpreter or sandbox.
          // Prove the same actual original-scope runner admits this safe control.
          const allowed = await reader.captureReadAnchor(f.f.root);
          expect(allowed.rootPath).toBe(f.f.root);
          const deniedError = await reader
            .captureReadAnchor(variant)
            .catch((error: unknown) => error);
          expect(deniedError).toMatchObject({
            message: 'Local repository native reads unavailable',
          });
          expect(deniedError).not.toHaveProperty('code');
          const file = await stat(join(denied, 'fixture-probe.txt'), { bigint: true });
          const result = await reader.executeReadOperation!(
            {
              operation: 'ReadBytes',
              deniedRoots: [], // This must never drop the original actual denials.
              file_path: join(variant, 'fixture-probe.txt'),
              rootAnchor: allowed,
              parentIdentity: { dev: String(actual.dev), ino: String(actual.ino) },
              identity: { dev: String(file.dev), ino: String(file.ino) },
              limit: 512,
            },
            context.signal,
            15000,
          );
          expect(result.is_error).toBe(true);
          expect(JSON.stringify(result)).not.toContain('SYNTHETIC-NATIVE-DENIED');
          expect(JSON.stringify(result)).not.toContain('fixture-probe');
          attempted = true;
        } finally {
          await reader.dispose();
        }
      },
    });
    await writeFile(join(f.f.root, 'Café-private', 'fixture-probe.txt'), 'SYNTHETIC-NATIVE-DENIED');
    const result = await f.a.call({ operation: 'list' });
    expect(result.response.success).toBe(true);
    expect(attempted).toBe(equivalentVolume);
  },
  40000,
);

it
  .runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')
  .each(['policy', 'abort', 'context-dispose'] as const)(
  'native reader factory discards actual sandbox results and cleans scratch after %s during its wait',
  async (change) => {
    const original = sandboxedCommand.executeSandboxedCommand;
    let currentPolicy = true;
    let activeContext!: NativeHostToolContext;
    let scratch: string | undefined;
    let refused = false;
    const abort = new AbortController();
    vi.spyOn(sandboxedCommand, 'executeSandboxedCommand').mockImplementation(async (options) => {
      scratch = options.cwd;
      const result = await original(options);
      expect(result.isError).toBe(false); // Real safe control, not a fabricated result.
      if (change === 'policy') currentPolicy = false;
      if (change === 'abort') abort.abort();
      if (change === 'context-dispose') activeContext.dispose();
      return result;
    });
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      nativePrivateName: 'Café-private',
      nativePolicyCheck: () => {
        if (!currentPolicy) throw Error('Actual original native policy revoked');
      },
      observe: async (context) => {
        activeContext = context;
        const reader = await captureNativeLocalRepositoryReader(context, {
          deadline: Date.now() + 30000,
        });
        try {
          await expect(reader.captureReadAnchor(f.f.root)).rejects.toThrow(
            'Local repository native reads unavailable',
          );
          refused = true;
        } finally {
          await reader.dispose();
        }
      },
    });
    expect((await f.a.call({ operation: 'list' }, undefined, abort.signal)).response.success).toBe(
      false,
    );
    expect(refused).toBe(true);
    expect(scratch).toBeDefined();
    await expect(stat(scratch!)).rejects.toThrow();
    expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  },
  40000,
);

it.runIf(process.platform === 'darwin' && process.env.MITZO_SANDBOX_INTEGRATION === '1')(
  'native reader factory joins pending helpers and removes owned scratch for every concurrent disposal caller',
  async () => {
    const original = sandboxedCommand.executeSandboxedCommand;
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let scratch: string | undefined;
    let helperReleased = false;
    let readingSettled = false;
    let secondJoined = false;
    let scratchRemovedAtSecondReturn = false;
    vi.spyOn(sandboxedCommand, 'executeSandboxedCommand').mockImplementation(async (options) => {
      scratch = options.cwd;
      const result = await original(options);
      expect(result.isError).toBe(false);
      entered();
      await held;
      helperReleased = true;
      return result;
    });
    const f = await fixture({
      nativeBaseReads: true,
      hostWideNativeReads: true,
      nativePrivateName: 'Café-private',
      observe: async (context) => {
        const reader = await captureNativeLocalRepositoryReader(context, {
          deadline: Date.now() + 30000,
        });
        const reading = reader.captureReadAnchor(f.f.root).then(
          () => {
            throw Error('A disposed reader returned an anchor');
          },
          () => {
            readingSettled = true;
          },
        );
        await waiting;
        const first = reader.dispose();
        const second = reader.dispose();
        const timer = setTimeout(release, 25);
        try {
          await second;
          secondJoined = helperReleased && readingSettled;
          scratchRemovedAtSecondReturn = await stat(scratch!).then(
            () => false,
            () => true,
          );
        } finally {
          clearTimeout(timer);
          release();
          await first;
          await reading;
        }
      },
    });
    expect((await f.a.call({ operation: 'list' })).response.success).toBe(true);
    expect(secondJoined).toBe(true);
    expect(scratchRemovedAtSecondReturn).toBe(true);
    expect(helperReleased).toBe(true);
    expect(readingSettled).toBe(true);
    await expect(stat(scratch!)).rejects.toThrow();
  },
  40000,
);

// Actual signed login/revocation, physical host/login custody, repository owner,
// command admission, permission handler, native tool callback/FIFO/ACK and SQLite.
// Only external native process/RPC effects use the existing synthetic fixture.
async function fixture(
  options: {
    observe?: (scope: NativeHostToolContext, invocation: NativeCall) => void | Promise<void>;
    assertExtra?: () => unknown;
    cloneCall?: boolean;
    nativeBaseReads?: boolean;
    hostWideNativeReads?: boolean;
    nativePrivateName?: string;
    nativePolicyCheck?: (sessionId: string) => unknown;
    productionPolicy?: boolean;
    beforeNativePolicy?: (sessionId: string, commandId: string) => Promise<void>;
    steerBusy?: 'accepted' | 'lost' | 'rejected';
    onVerifyBinding?: (sessionId: string) => void | Promise<void>;
    /** Defensive fault injection inside a genuine verified callback. These
     * malformed server facets are not evidence of production authority. */
    readScopeFault?: ReadScopeFault;
    onReadScopeGetter?: () => void;
  } = {},
) {
  vi.stubEnv('MITZO_WORKSPACE_RUNTIME_CONFIG', undefined);
  vi.stubEnv('MITZO_KNOWLEDGE_LIBRARY_CONFIG', undefined);
  const f = await ownedRuntimeFixture(cleanups, {
    tools: [{ id: 'mitzo:AgentCommunication', version: 1 }],
  });
  if (options.nativePrivateName) {
    const privateDirectory = join(f.root, options.nativePrivateName);
    await mkdir(privateDirectory);
    vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', privateDirectory);
  }
  f.detach();
  const token = await login(process.env.AUTH_PASSPHRASE!);
  const auth = (await authenticateToken(token!))!;
  const operatorConnectionId = f.dependencies.operatorConnectionId;
  cleanups.push(bindAgentLibraryTransport(operatorConnectionId, auth));
  const native = new CodexConversationStore(join(f.root, 'peer-native.db'));
  cleanups.push(() => native.close());
  const registry = new SessionRegistry();
  cleanups.push(() => registry.dispose());
  const handles = new Map<string, Awaited<ReturnType<typeof start>>>();
  const permissions: Array<Record<string, unknown>> = [];
  let permissionAction: (event: Record<string, unknown>) => void = (event) => {
    resolvePending(event.permId as string, 'once', undefined, event.sessionId as string);
  };

  async function start(
    selected: typeof f | Awaited<ReturnType<typeof f.prepareSibling>>,
    prepared = false,
  ) {
    const sessionId = selected.reservation.conversationId;
    const clientId = `${operatorConnectionId}:${sessionId}`;
    registry.register(clientId, {
      sessionId,
      ownerConnectionId: operatorConnectionId,
      ownedLocalAuthSessionId: auth.id,
      transport: {
        isOpen: () => true,
        send: (event) => {
          if (event.type === 'permission_request') {
            permissions.push(event);
            queueMicrotask(() => permissionAction(event));
          }
        },
      },
      abortController: new AbortController(),
      sessionAllowList: new Set(),
      mode: 'agent',
      cwd: selected.reserved.directory,
    });
    const session = registry.get(clientId)!;
    bindAgentToolSelection(session, f.agentProfile.definition, 'codex-owned-local');
    let conversation!: CodexConversation;
    let callbacks!: CodexLifecycleTransport;
    let tools!: ReturnType<typeof sessionAgentCommunicationTools>;
    let turn = 0;
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const originalRequest = selected.rpc.request.getMockImplementation()!;
    selected.rpc.request.mockImplementation(
      async (method: string, params?: Record<string, unknown>) => {
        requests.push({ method, params: params ?? {} });
        if (method === 'thread/start' || method === 'thread/resume')
          return {
            thread: { id: `thread-${sessionId}` },
            model: 'fixture-model',
            modelProvider: 'openai',
          };
        if (method === 'turn/start') return { turn: { id: `turn-${++turn}` } };
        if (method === 'turn/steer') {
          if (options.steerBusy === 'lost') throw Error('Steering response lost');
          return { turnId: params!.expectedTurnId };
        }
        return originalRequest(method);
      },
    );
    let initial!: OrdinaryLocalCodexOwnedDispatch;
    const driver = new OrdinaryLocalCodexOwnedRuntime({
      ...selected.dependencies,
      nativeStore: native,
      operatorConnectionId,
      dispatch: async (dispatch) => {
        initial = dispatch;
        session.cwd = dispatch.workspace.directory;
        if (options.observe || options.assertExtra)
          session.accountBinding = structuredClone(dispatch.lease.binding);
        const contextAuthority =
          options.observe || options.assertExtra
            ? retainAgentContextAuthority(auth, session.abortController)
            : undefined;
        if (contextAuthority) cleanups.push(() => contextAuthority.release());
        const runtimeId = randomUUID();
        dispatch.admission.assertOptions({
          conversationId: sessionId,
          messageId: dispatch.commandId,
          binding: dispatch.lease.binding,
          profile: dispatch.profile,
          session,
          prompt: dispatch.payload.text,
          systemPrompt: dispatch.payload.systemPrompt,
          intent: dispatch.payload.intent,
          model: dispatch.expected.selection.model,
          reasoningEffort: dispatch.expected.selection.thinking,
          agentProfile: dispatch.expected.agentProfile,
          agentContext: dispatch.expected.agentContext,
          repositoryWorkspace: dispatch.workspace,
        });
        tools = sessionAgentCommunicationTools({
          events: f.events,
          native,
          registry,
          session,
          conversationId: sessionId,
          assertRuntimeCurrent: () => dispatch.admission.assertCurrent(),
          assertRuntimeCurrentSync: () => dispatch.admission.assertCurrentSync(),
          approve: createAgentMessageApprover({
            events: f.events,
            registry,
            conversationId: sessionId,
            assertCurrent: () => dispatch.admission.assertCurrentSync(),
          }),
          startQueued: async (target: ManagedSession) => {
            await handles.get(target.sessionId!)!.conversation.startQueued();
          },
          ...(options.steerBusy
            ? {
                steer: async (
                  target: ManagedSession,
                  message: AgentMessage,
                  assertCurrent: () => void,
                ) => {
                  return steerNativeAgentMessage(
                    handles.get(target.sessionId!)!.conversation,
                    message,
                    assertCurrent,
                  );
                },
              }
            : {}),
        });
        const selectedNativePolicy = () =>
          options.productionPolicy
            ? codexNativeExecutionPolicy({
                bindingRevision: 'offline-policy-owner',
                mode: session.mode,
                cwd: dispatch.workspace.directory!,
                readableRoots: ['/'],
                writableRoots: [dispatch.workspace.directory!],
                deniedRoots: [join(f.root, 'custody')],
              })
            : composeOwnedLocalNativeExecutionPolicy({
                session,
                binding: dispatch.lease.binding,
                ...(options.hostWideNativeReads
                  ? {}
                  : { readableRoots: [dispatch.workspace.directory!] }),
                assertCurrentSync: () => dispatch.admission.assertCurrentSync(),
              });
        const nativeExecution =
          options.nativeBaseReads || options.productionPolicy ? selectedNativePolicy() : undefined;
        conversation = new CodexConversation({
          conversationId: sessionId,
          cwd: dispatch.workspace.directory!,
          profile: dispatch.profile,
          storedBinding: dispatch.lease.binding,
          enableCapacityRecovery: false,
          store: native,
          systemPrompt: dispatch.payload.systemPrompt,
          getMode: () => session.mode,
          tools: agentCommunicationDefinitions,
          createClient: (cb) => {
            callbacks = cb;
            return dispatch.admission.attach(cb);
          },
          emit: (event) => f.events.append(sessionId, event.type as string, event),
          ...(nativeExecution
            ? {
                nativeExecution,
                resolveNativeExecutionPolicy: async ({ commandId }) => {
                  if (options.beforeNativePolicy)
                    await options.beforeNativePolicy(sessionId, commandId);
                  if (options.productionPolicy)
                    dispatch.admission.nativeExecutionWorkspace(commandId);
                  return selectedNativePolicy();
                },
                assertNativeExecutionCurrent: (policy: NonNullable<typeof nativeExecution>) => {
                  dispatch.admission.assertCurrentSync();
                  if (selectedNativePolicy().policyRevision !== policy.policyRevision)
                    throw Error('Original selected native read policy changed');
                  return options.nativePolicyCheck?.(sessionId);
                },
                requestNativeApproval: createCodexNativeApprovalHandler({
                  clientId,
                  registry,
                  runtimeId,
                  environmentId: 'local',
                  deniedRoots: nativeExecution.deniedRoots,
                  writeProtectedRoots: nativeExecution.writeProtectedRoots,
                }),
              }
            : {}),
          verifyBinding: async () => {
            await dispatch.admission.assertCurrent();
            await options.onVerifyBinding?.(sessionId);
            return dispatch.lease.binding;
          },
          beforeThreadInitialization: (store) => dispatch.admission.persistCustody(store),
          beforeEnqueue: (input) => dispatch.admission.assertBeforeEnqueue(input),
          canClaimCommand: (id) => dispatch.admission.canClaimCommand(id),
          editedCommand: (command) => editedCodexCommand(f.events, sessionId, command),
          withQueueMutation: (operation) => dispatch.admission.withQueueMutation(operation),
          onProviderDispatch: (id) => dispatch.admission.assertBeforeDispatch(id),
          assertSteeringCurrent: () => {
            dispatch.admission.assertCurrentSync();
            if (options.steerBusy === 'rejected') throw Error('Offline steering not permitted');
          },
          onProviderAccepted: (id, threadId, turnId) =>
            recordAgentMessageAcceptance(
              f.events,
              native,
              sessionId,
              dispatch.lease.binding,
              auth.id,
              id,
              threadId,
              turnId,
            ),
          onQueueChange: () => {
            for (const command of conversation.queue())
              if (command.status === 'failed' || command.status === 'cancelled')
                recordAgentMessageCommandOutcome(
                  f.events,
                  native,
                  sessionId,
                  dispatch.lease.binding,
                  auth.id,
                  command.id,
                );
          },
          executeTool: async (name, input, signal, call) => {
            if (!options.observe && !options.assertExtra)
              return {
                content: JSON.stringify(await tools.execute(input, signal, call)),
                isError: false,
              };
            const meta = f.events.getSession(sessionId)!;
            let contextCall = options.cloneCall ? Object.freeze(structuredClone(call)) : call;
            if (options.readScopeFault) {
              const capture = call.captureNativeBaseReadScope!;
              const faulty = { turnId: call.turnId, callId: call.callId };
              Object.defineProperty(
                faulty,
                'assertCurrentSync',
                Object.getOwnPropertyDescriptor(call, 'assertCurrentSync')!,
              );
              if (options.readScopeFault === 'getter-facet')
                Object.defineProperty(faulty, 'captureNativeBaseReadScope', {
                  get() {
                    options.onReadScopeGetter?.();
                    return capture;
                  },
                });
              else
                Object.defineProperty(faulty, 'captureNativeBaseReadScope', {
                  enumerable: options.readScopeFault === 'enumerable-facet',
                  value: Object.freeze(() => {
                    const original = capture.call(call);
                    if (options.readScopeFault === 'async-capture')
                      return Promise.resolve(original);
                    const value = { ...original };
                    if (options.readScopeFault === 'tuple')
                      value.nativeTarget = Object.freeze({
                        ...original.nativeTarget,
                        generation: original.nativeTarget.generation + 1,
                      });
                    if (options.readScopeFault === 'call') value.callId = 'different-call';
                    if (options.readScopeFault === 'tool') value.toolName = 'OtherTool';
                    if (options.readScopeFault === 'hash') value.requestHash = 'f'.repeat(64);
                    if (options.readScopeFault === 'async-assertion')
                      value.assertCurrentSync = Object.freeze(async () => {
                        original.assertCurrentSync();
                      });
                    if (options.readScopeFault === 'getter-data')
                      Object.defineProperty(value, 'readableRoots', {
                        get() {
                          options.onReadScopeGetter?.();
                          return original.readableRoots;
                        },
                      });
                    return Object.freeze(value);
                  }),
                });
              contextCall = Object.freeze(faulty) as NativeCall;
            }
            const scope = captureNativeHostToolContext({
              events: f.events,
              native,
              registry,
              session,
              conversationId: sessionId,
              binding: dispatch.lease.binding,
              runtime: conversation,
              runtimeId,
              currentRuntime: () => conversation,
              admission: dispatch.admission,
              assertAgentContextAuthorization: () => {
                contextAuthority!.assertCurrent();
                return options.assertExtra?.();
              },
              profile: dispatch.expected.agentProfile,
              agentContext: dispatch.expected.agentContext,
              workspace: {
                kind: meta.ordinaryWorkspaceId ? 'ordinary' : 'repository',
                id: dispatch.workspace.id,
                directory: dispatch.workspace.directory!,
              },
              toolName: name,
              input,
              call: contextCall,
              signal,
            });
            try {
              await options.observe?.(scope, call);
              await scope.assertCurrent();
              return {
                content: JSON.stringify(await tools.execute(input, scope.signal, call)),
                isError: false,
              };
            } finally {
              scope.dispose();
            }
          },
        });
        cleanups.push(() => conversation.close());
        await conversation.initialize();
        await conversation.admitExplicitSend({
          id: dispatch.commandId,
          prompt: dispatch.payload.text,
          intent: dispatch.payload.intent,
          model: dispatch.expected.selection.model,
          reasoningEffort: dispatch.expected.selection.thinking,
        });
        // The first pump can race coordinator completion. It must leave the
        // original queued head untouched and issue no RPC while uncertain.
        await conversation.startQueued();
        expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(0);
      },
      dispatchContinuation: async (dispatch) => {
        await conversation.admitExplicitSend(
          {
            id: dispatch.commandId,
            prompt: dispatch.payload.text,
            intent: dispatch.payload.intent,
            model: dispatch.expected.selection.model,
            reasoningEffort: dispatch.expected.selection.thinking,
          },
          dispatch.preparationSignal,
        );
      },
    });
    cleanups.push(() => driver.close());
    if (prepared)
      await driver.admitPreparedFirst(
        selected.preparation!.receipt.allocationOperationId,
        selected.request,
      );
    else await driver.admit(selected.request);
    session.ordinaryRuntimeOwner = {
      location: 'local',
      authSessionId: auth.id,
      identity: driver,
      initialCommandId: selected.request.clientMsgId,
      admit: (command, signal) => driver.admitContinuation(command, signal),
      admitAgentMessage: (id, assertCurrent, signal, assertPermissionCurrent) =>
        driver.admitAgentMessage(id, assertCurrent, signal, assertPermissionCurrent),
      agentMessageAdmissionBlocker: (options) => driver.agentMessageAdmissionBlocker(options),
      retryInitial: (command) => driver.admit(command),
      close: () => driver.close(),
    };
    const result = {
      sessionId,
      session,
      clientId,
      driver,
      conversation,
      requests,
      rpc: selected.rpc,
      initial,
      request: selected.request,
      async call(
        input: Record<string, unknown>,
        override?: Record<string, unknown>,
        callSignal?: AbortSignal,
      ) {
        const response = await callbacks.onRequest(
          'item/tool/call',
          {
            threadId: `thread-${sessionId}`,
            turnId: `turn-${turn}`,
            callId: randomUUID(),
            namespace: null,
            tool: 'AgentCommunication',
            arguments: input,
            ...override,
          },
          callSignal ?? new AbortController().signal,
        );
        const item = (response.contentItems as Array<{ text: string }>)[0];
        return { response, value: response.success ? JSON.parse(item.text) : item.text };
      },
      async complete() {
        const running = native
          .commands(sessionId, initial.lease.binding)
          .find((c) => c.status === 'running')!;
        callbacks.onNotification('turn/completed', {
          threadId: `thread-${sessionId}`,
          turn: { id: `turn-${turn}`, status: 'completed' },
        });
        await vi.waitFor(() =>
          expect(native.commandStatus(sessionId, initial.lease.binding, running.id)).toBe(
            'completed',
          ),
        );
      },
    };
    handles.set(sessionId, result);
    await conversation.startQueued();
    return result;
  }
  const a = await start(f);
  const b = await start(await f.prepareSibling(), true);
  return {
    f,
    native,
    auth,
    a,
    b,
    registry,
    permissions,
    setPermissionAction(fn: typeof permissionAction) {
      permissionAction = fn;
    },
  };
}

it('reports positive pre-provider native policy failure as failed, visibly, without replay', async () => {
  const policyState: { blockedSession?: string } = {};
  const f = await fixture({
    productionPolicy: true,
    nativePolicyCheck: (sessionId) => {
      if (sessionId === policyState.blockedSession) throw Error('Offline native policy changed');
    },
  });
  await f.b.complete();
  policyState.blockedSession = f.b.sessionId;
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'This message did not reach the provider.',
  };
  const sent = await f.a.call(input);
  expect(sent.response.success).toBe(true);
  expect(sent.value).toMatchObject({ status: 'failed', reason: 'before_provider_submission' });
  expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect((await f.a.call(input)).value.status).toBe('failed');
  const { replayEventsToMessages } = await import('../conversation-transcript.js');
  expect(
    replayEventsToMessages(f.f.events.getSessionEvents(f.b.sessionId)).find(
      (message) => message.agentMessage,
    )?.agentMessage?.message.status,
  ).toBe('failed');
}, 20000);

it.each([false, true])(
  'delivers through the production command workspace policy after a busy recipient finishes (held policy: %s)',
  async (heldPolicy) => {
    const policyGate: { commandId?: string; held: boolean } = { held: false };
    const f = await fixture({
      productionPolicy: true,
      beforeNativePolicy: async (_sessionId, commandId) => {
        if (!heldPolicy || commandId !== policyGate.commandId) return;
        policyGate.held = true;
        expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
        // Valid owner/workspace verification has no one-second delivery promise.
        // Keep the original production check AFTER this controlled wait.
        await new Promise<void>((resolve) => setTimeout(resolve, 1200));
      },
    });
    const result = await f.a.call({
      operation: 'send',
      requestId: randomUUID(),
      recipientConversationId: f.b.sessionId,
      text: 'Do not strand the command at native_policy.',
    });
    policyGate.commandId = result.value.commandId;
    expect(result.value.status).toBe('queued');
    let unsubscribe = () => {};
    const delivered = new Promise<void>((resolve, reject) => {
      const changed = () => {
        try {
          const receipt = f.f.events.agentCommunication.read(f.a.sessionId, result.value.messageId);
          if (receipt.status === 'delivered') resolve();
          else if (receipt.status === 'failed')
            reject(Error(`Peer delivery failed: ${receipt.reason}`));
        } catch (cause) {
          reject(cause);
        }
      };
      // Subscribe before the completion that wakes the queued command. Observe
      // durable ACK projection within the original 20s case budget, rather than
      // polling full authorization and assuming preparation finishes within 1s.
      unsubscribe = f.f.events.agentCommunication.subscribe(f.a.sessionId, changed);
      changed();
    });
    cleanups.push(unsubscribe);
    try {
      await Promise.all([f.b.complete(), delivered]);
    } finally {
      unsubscribe();
    }
    expect(
      (await f.a.call({ operation: 'read', messageId: result.value.messageId })).value.status,
    ).toBe('delivered');
    expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
    expect(policyGate.held).toBe(heldPolicy);
  },
  20000,
);

it('composes the explicit Claude MCP sender with actual native ownership and turn steering', async () => {
  const f = await fixture({ steerBusy: 'accepted' });
  const id = randomUUID();
  const clientId = `sdk:${id}`;
  const binding = {
    version: 2 as const,
    account: {
      accountId: 'offline-claude',
      provider: 'anthropic-vertex' as const,
      profileRevision: 'offline',
    },
    harness: { implementation: 'claude-sdk' as const },
    execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'offline' },
  };
  f.f.events.createSessionWithRuntimeBinding(
    {
      sessionId: id,
      mode: 'agent',
      repositoryWorkspaceId: 'sdk-workspace',
      cwd: f.a.session.cwd,
      accountBinding: { ...binding.account, accountLabel: 'Offline Claude', model: 'offline' },
    },
    binding,
  );
  // The SDK process is outside this offline sender fixture. Tool exposure,
  // permission/profile routing and the recipient's real native owners are composed.
  f.registry.register(clientId, {
    sessionId: id,
    ownerConnectionId: f.a.session.ownerConnectionId,
    transport: { send() {}, isOpen: () => true },
    abortController: new AbortController(),
    mode: 'agent',
    sessionAllowList: new Set([`agent-communication:adapters-v1:${f.auth.id}:${id}`]),
    ordinaryRuntimeOwner: {
      location: 'local',
      authSessionId: f.auth.id,
      identity: {},
      initialCommandId: 'sdk-original',
      admit: vi.fn(),
      retryInitial: vi.fn(),
      close() {},
    },
  });
  const source = f.registry.get(clientId)!;
  const toolName = 'mcp__mitzo-connections__AgentCommunication';
  bindAgentToolSelection(
    source,
    { tools: [{ id: 'mitzo:AgentCommunication', version: 1 }] } as never,
    'claude-sdk',
  );
  source.activeSkillPolicy = new Set([toolName]);
  const tools = sessionAgentCommunicationTools({
    toolName,
    events: f.f.events,
    native: f.native,
    registry: f.registry,
    conversationId: id,
    session: source,
    assertRuntimeCurrent: async () => {},
    assertRuntimeCurrentSync() {},
    approve: createAgentMessageApprover({
      toolName,
      events: f.f.events,
      registry: f.registry,
      conversationId: id,
      assertCurrent() {},
    }),
    startQueued: async () => {
      throw Error('Busy steering must never queue');
    },
    nativeState: () => f.b.conversation.peerMessageState(),
    steer: (recipient, message, current) => {
      expect(recipient).toBe(f.b.session);
      return steerNativeAgentMessage(f.b.conversation, message, current);
    },
  });
  const server = createCredentialSdkServer(() => id, source, f.registry, {
    profilesOnly: true,
    assertCurrent: async () => {},
    assertCurrentSync() {},
    agentCommunication: () => tools,
  });
  const client = new Client({ name: 'sdk-to-native-offline', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  await client.connect(b);
  try {
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'AgentCommunication',
      'ReadToolOutput',
    ]);
    const result = await client.callTool({
      name: 'AgentCommunication',
      arguments: {
        operation: 'send',
        requestId: randomUUID(),
        recipientConversationId: f.b.sessionId,
        text: 'Correct the active native turn.',
      },
    });
    expect(result.isError).not.toBe(true);
    const receipt = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(receipt.status).toBe('delivered');
    expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
    expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
    expect(
      f.native
        .commands(f.b.sessionId, f.b.initial.lease.binding)
        .some((command) => command.id === receipt.commandId),
    ).toBe(false);
  } finally {
    await client.close();
    await server.instance.close();
  }
}, 20000);

it('delivers an attributed peer message to the current native turn once without waiting for completion or enqueuing another command', async () => {
  const f = await fixture({ steerBusy: 'accepted' });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Pause PR work at the next safe checkpoint.',
  };
  const sent = await f.a.call(input);
  expect(sent.value.status).toBe('delivered');
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
  expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(
    f.native
      .commands(f.b.sessionId, f.b.initial.lease.binding)
      .some((command) => command.id === sent.value.commandId),
  ).toBe(false);
  expect(JSON.stringify(f.b.requests.find((request) => request.method === 'turn/steer'))).toContain(
    'grants no action',
  );
  expect((await f.a.call(input)).response.success).toBe(true);
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
  expect(f.permissions).toHaveLength(1);
}, 20000);

it('records a rejected active-turn message visibly without falling back to another command', async () => {
  const f = await fixture({ steerBusy: 'rejected' });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'A rejected steering request must be visible.',
  };
  const sent = await f.a.call(input);
  expect(sent.response.success).toBe(true);
  expect(sent.value).toMatchObject({ status: 'failed', reason: 'steering_rejected' });
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
  expect(
    f.native
      .commands(f.b.sessionId, f.b.initial.lease.binding)
      .some((command) => command.id === sent.value.commandId),
  ).toBe(false);
  expect((await f.a.call(input)).value.status).toBe('failed');
}, 20000);

it('delivers to the next native turn, once, when the steered turn completes before submission', async () => {
  let onVerify: ((id: string) => Promise<void>) | undefined;
  const f = await fixture({ steerBusy: 'accepted', onVerifyBinding: (id) => onVerify?.(id) });
  onVerify = async (id) => {
    if (id !== f.b.sessionId) return;
    onVerify = undefined;
    await f.b.complete();
  };
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Account for this at your next turn if this one has ended.',
  };
  const sent = await f.a.call(input);
  // Nothing was steered (stale target), so the same message goes to the
  // recipient's guarded FIFO as its next turn instead of failing.
  expect(['queued', 'delivered']).toContain(sent.value.status);
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
  const admitted = () =>
    f.native
      .commands(f.b.sessionId, f.b.initial.lease.binding)
      .filter((command) => command.id === sent.value.commandId);
  expect(admitted()).toHaveLength(1);
  // An exact retry inspects the receipt; it never admits a second turn.
  await f.a.call(input);
  expect(admitted()).toHaveLength(1);
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
}, 20000);

it.each([
  // [state after the first stale steer, second steer result, expected outcome]
  ['busy', 'accepted', 'accepted'],
  ['busy', 'stale_target', { failed: 'stale_target' }],
  ['idle', undefined, 'fallback'],
  ['stopped', undefined, { failed: 'recipient_stopped' }],
  ['preparing', undefined, { failed: 'stale_target' }],
] as const)(
  'after a stale native steer re-reads the recipient (%s), steers a successor once and never queues behind a Stop',
  async (after, second, expected) => {
    const states: Array<'busy' | 'idle' | 'stopped' | 'preparing'> = ['busy', 'busy', after];
    const steer = vi
      .fn<CodexConversation['steer']>()
      .mockResolvedValueOnce({ status: 'stale_target' })
      .mockResolvedValueOnce({ status: second ?? 'accepted' } as never);
    let target = 0;
    const runtime = {
      peerMessageState: () => states.shift() ?? after,
      captureInterruptTarget: () => ({ commandId: `turn-${++target}` }),
      steer,
    } as unknown as CodexConversation;
    const message = {
      messageId: randomUUID(),
      commandId: 'agent-message:test',
      text: 'Next safe checkpoint.',
    } as never;
    expect(await steerNativeAgentMessage(runtime, message, () => {})).toEqual(expected);
    // Never a third attempt, and only a busy successor is steered again.
    expect(steer).toHaveBeenCalledTimes(after === 'busy' ? 2 : 1);
    if (after === 'busy')
      expect(steer.mock.calls.map(([input]) => input.targetCommandId)).toEqual([
        'turn-1',
        'turn-2',
      ]);
  },
);

it('fails a missed native steer definitely when the next-turn admission is blocked, without admitting it', async () => {
  let onVerify: ((id: string) => Promise<void>) | undefined;
  const f = await fixture({ steerBusy: 'accepted', onVerifyBinding: (id) => onVerify?.(id) });
  // The same owner (its identity is part of the admission guard) reports a
  // blocker once the steered turn has completed.
  const owner = f.b.session.ordinaryRuntimeOwner!;
  const admit = vi.spyOn(owner, 'admitAgentMessage');
  onVerify = async (id) => {
    if (id !== f.b.sessionId) return;
    onVerify = undefined;
    await f.b.complete();
    vi.spyOn(owner, 'agentMessageAdmissionBlocker').mockReturnValue('recipient_command_unsettled');
  };
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Account for this at your next turn.',
  });
  expect(sent.value).toMatchObject({
    status: 'failed',
    reason: 'before_provider_submission',
    cause: 'fallback_admission_failed',
  });
  expect(admit).not.toHaveBeenCalled();
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
  expect(
    f.native
      .commands(f.b.sessionId, f.b.initial.lease.binding)
      .some((command) => command.id === sent.value.commandId),
  ).toBe(false);
}, 20000);

it('keeps a native turn stopped during steering uncertain, without queue fallback', async () => {
  let onVerify: ((id: string) => Promise<void>) | undefined;
  const f = await fixture({ steerBusy: 'accepted', onVerifyBinding: (id) => onVerify?.(id) });
  onVerify = async (id) => {
    if (id !== f.b.sessionId) return;
    onVerify = undefined;
    await f.b.conversation.interrupt();
  };
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Apply only to the captured active turn.',
  });
  // Stop invalidates the recipient authority inside native verification;
  // its thrown guard leaves a conservative receipt, never an enqueue retry.
  expect(sent.value).toMatchObject({ status: 'uncertain', reason: 'admission_uncertain' });
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
  expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  expect(
    f.native
      .commands(f.b.sessionId, f.b.initial.lease.binding)
      .some((command) => command.id === sent.value.commandId),
  ).toBe(false);
}, 20000);

it('does not enqueue or steer again after losing an active-turn delivery acknowledgement', async () => {
  const f = await fixture({ steerBusy: 'lost' });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Delivery outcome must stay honest.',
  };
  const sent = await f.a.call(input);
  expect(sent.value.status).toBe('uncertain');
  await f.a.call(input);
  await f.a.call({ operation: 'lookup', requestId: input.requestId });
  expect(f.b.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(1);
  expect(
    f.native
      .commands(f.b.sessionId, f.b.initial.lease.binding)
      .some((command) => command.id === sent.value.commandId),
  ).toBe(false);
}, 20000);

it('uses one explicit session messaging grant for further sends and correlated replies, and observes revocation', async () => {
  const f = await fixture();
  f.setPermissionAction((event) => {
    resolvePending(event.permId as string, 'always', undefined, event.sessionId as string);
  });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Coordinate this landing.',
  };
  const first = await f.a.call(input);
  expect(first.response.success).toBe(true);
  expect(f.permissions).toHaveLength(1);
  expect(f.permissions[0].allowSessionGrant).not.toBe(false);
  expect(
    (await f.a.call({ ...input, requestId: randomUUID(), text: 'Hold the next merge.' })).response
      .success,
  ).toBe(true);
  const reply = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.a.sessionId,
    replyTo: first.value.messageId,
    text: 'Holding.',
  };
  expect((await f.b.call(reply)).response.success).toBe(true);
  expect(f.permissions).toHaveLength(1);
  f.registry.findBySessionId(f.a.sessionId)!.session.sessionAllowList.clear();
  f.setPermissionAction((event) => {
    resolvePending(event.permId as string, 'once', undefined, event.sessionId as string);
  });
  expect((await f.b.call({ ...reply, requestId: randomUUID() })).response.success).toBe(true);
  expect(f.permissions).toHaveLength(2);
}, 20000);

it('keeps correlated replies under the receiving chat Ask-mode ceiling', async () => {
  const f = await fixture();
  f.setPermissionAction((event) => {
    resolvePending(event.permId as string, 'always', undefined, event.sessionId as string);
  });
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'A grant does not change your permission mode.',
  });
  f.b.session.mode = 'ask';
  const replyInput = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.a.sessionId,
    replyTo: sent.value.messageId,
    text: 'This reply must be denied.',
  };
  const approval = await createAgentMessageApprover({
    events: f.f.events,
    registry: f.registry,
    conversationId: f.b.sessionId,
    assertCurrent: () => {},
  })(replyInput, new AbortController().signal);
  expect(approval.behavior).toBe('deny');
  const reply = await f.b.call(replyInput);
  expect(reply.response.success).toBe(false);
  expect(f.permissions).toHaveLength(1);
  expect(f.f.events.agentCommunication.inbox(f.a.sessionId).messages).toEqual([]);
}, 20000);

it.each(['send', 'reply'])(
  'rechecks the original grant after asynchronous %s steering verification',
  async (kind) => {
    const revocation: { onVerify?: (id: string) => void } = {};
    const f = await fixture({
      steerBusy: 'accepted',
      onVerifyBinding: (id) => revocation.onVerify?.(id),
    });
    f.setPermissionAction((event) => {
      resolvePending(event.permId as string, 'always', undefined, event.sessionId as string);
    });
    const first = await f.a.call({
      operation: 'send',
      requestId: randomUUID(),
      recipientConversationId: f.b.sessionId,
      text: 'Establish one session grant.',
    });
    const sender = kind === 'reply' ? f.b : f.a;
    const recipient = kind === 'reply' ? f.a : f.b;
    const before = recipient.requests.filter((request) => request.method === 'turn/steer').length;
    revocation.onVerify = (id) => {
      if (id === recipient.sessionId) f.a.session.sessionAllowList.clear();
    };
    const sent = await sender.call({
      operation: 'send',
      requestId: randomUUID(),
      recipientConversationId: recipient.sessionId,
      ...(kind === 'reply' ? { replyTo: first.value.messageId } : {}),
      text: 'Revoked while the native owner was being verified.',
    });
    expect(sent.value.status).not.toBe('delivered');
    expect(recipient.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(
      before,
    );
    expect(f.permissions).toHaveLength(1);
  },
  20000,
);

it('rechecks a queued message grant at provider dispatch after the sending tool has returned', async () => {
  const f = await fixture();
  f.setPermissionAction((event) => {
    resolvePending(event.permId as string, 'always', undefined, event.sessionId as string);
  });
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Revoke this queued message before provider submission.',
  });
  expect(sent.value.status).toBe('queued');
  f.a.session.sessionAllowList.clear();
  await f.b.complete();
  await vi.waitFor(() =>
    expect(
      f.native.commandStatus(f.b.sessionId, f.b.initial.lease.binding, sent.value.commandId),
    ).toBe('failed'),
  );
  expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
}, 20000);

/** Reopen chat b from its saved custody, as a new send does after its owner closed. */
async function captureResumed(f: Awaited<ReturnType<typeof fixture>>, authSessionId: string) {
  const { OwnedLocalCodexChatAdmission } = await import('../owned-local-codex-chat-admission.js');
  const { OwnedCodexLifecycleBridge } = await import('../owned-codex-lifecycle-bridge.js');
  const first = f.b.initial;
  const resumeId = randomUUID();
  f.f.events.admitOrdinaryLocalContinuation(
    {
      sessionId: f.b.sessionId,
      cwd: first.workspace.directory,
      repositoryWorkspaceId: first.workspace.id,
      accountBinding: first.lease.binding,
      agentProfile: first.expected.agentProfile,
      agentContext: first.expected.agentContext,
      mode: 'agent',
      selectedModel: first.expected.selection.model,
      reasoningEffort: first.expected.selection.thinking,
    },
    first.expected.binding,
    {
      clientMsgId: resumeId,
      requestFingerprint: 'explicit-resume-fixture',
      selection: first.expected.selection,
      payload: first.payload,
    },
  );
  f.f.events.claimOrdinaryLocalCommandDispatch(resumeId);
  const resumed = OwnedLocalCodexChatAdmission.captureResume({
    eventStore: f.f.events,
    sessionId: f.b.sessionId,
    commandId: resumeId,
    expected: first.expected,
    lease: first.lease,
    bridge: new OwnedCodexLifecycleBridge(() => first.lease),
    authSessionId,
    nativeStore: f.native,
    custody: f.native.readHostCustody(f.b.sessionId, first.lease.binding)!,
  });
  return { resumed, resumeId, first };
}

it('refuses a retained peer queue after captureResume loses its live permission fence', async () => {
  const f = await fixture();
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'A retained queue is not fresh peer consent.',
  });
  expect(sent.value.status).toBe('queued');
  f.b.conversation.close();
  const { resumed, resumeId, first } = await captureResumed(f, f.auth.id);
  resumed.assertOptions({
    conversationId: f.b.sessionId,
    messageId: resumeId,
    binding: first.lease.binding,
    profile: first.profile,
    session: f.b.session,
    prompt: first.payload.text,
    systemPrompt: first.payload.systemPrompt,
    intent: first.payload.intent,
    images: first.payload.images,
    model: first.expected.selection.model,
    reasoningEffort: first.expected.selection.thinking,
    agentProfile: first.expected.agentProfile,
    agentContext: first.expected.agentContext,
    repositoryWorkspace: first.workspace,
    resume: true,
  });
  expect(resumed.canClaimCommand(sent.value.commandId)).toBe(true);
  expect(() => resumed.assertBeforeDispatch(sent.value.commandId)).toThrow();
  expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('projects cold queue cancellation into both transcripts without a live callback or receipt lookup', async () => {
  const f = await fixture();
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Cancel after the recipient runtime closes.',
  });
  expect(sent.value.status).toBe('queued');
  f.b.conversation.close();
  expect(
    cancelCommandWithAgentReceipt(
      f.f.events,
      f.native,
      f.b.sessionId,
      f.b.initial.lease.binding,
      sent.value.commandId,
      () => f.native.cancelQueued(f.b.sessionId, f.b.initial.lease.binding, sent.value.commandId),
    ),
  ).toBe('cancelled');
  const { replayEventsToMessages } = await import('../conversation-transcript.js');
  for (const id of [f.a.sessionId, f.b.sessionId])
    expect(
      replayEventsToMessages(f.f.events.getSessionEvents(id)).find(
        (message) => message.agentMessage?.message.messageId === sent.value.messageId,
      )?.agentMessage?.message,
    ).toMatchObject({ status: 'failed', reason: 'cancelled' });
}, 20000);

it('routes a verified agent send through real approval/admission into a busy native FIFO, then ACKs and correlates an explicit reply', async () => {
  const f = await fixture();
  const listed = await f.a.call({ operation: 'list' });
  expect(listed.value.chats.map((c: { conversationId: string }) => c.conversationId)).toContain(
    f.b.sessionId,
  );
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Can you review this result?',
  };
  const sent = await f.a.call(input);
  expect(sent.response.success).toBe(true);
  expect(sent.value.status).toBe('queued');
  expect(f.permissions).toHaveLength(1);
  expect(f.permissions[0]).toMatchObject({ toolName: 'AgentCommunication' });
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(f.native.commands(f.b.sessionId, f.b.initial.lease.binding).map((c) => c.id)).toContain(
    sent.value.commandId,
  );
  await f.b.complete();
  await vi.waitFor(() =>
    expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2),
  );
  const receipt = await f.a.call({ operation: 'read', messageId: sent.value.messageId });
  expect(receipt.value.status).toBe('delivered');
  expect(f.native.capacityRecovery(f.b.sessionId, f.b.initial.lease.binding)).toBeUndefined();
  const inbox = await f.b.call({ operation: 'inbox' });
  expect(inbox.value.messages[0]).toMatchObject({
    senderConversationId: f.a.sessionId,
    text: input.text,
  });
  const reply = await f.b.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.a.sessionId,
    replyTo: sent.value.messageId,
    text: 'Reviewed; the result looks correct.',
  });
  expect(reply.value.replyTo).toBe(sent.value.messageId);
  expect((await f.a.call({ operation: 'inbox' })).value.messages[0].text).toBe(
    'Reviewed; the result looks correct.',
  );
  const replay = await f.a.call(input);
  expect(replay.value.messageId).toBe(sent.value.messageId);
  const lookup = await f.a.call({ operation: 'lookup', requestId: input.requestId });
  expect(lookup.value.messageId).toBe(sent.value.messageId);
  expect(lookup.value.status).toBe('delivered');
  const changed = await f.a.call({ ...input, text: 'Different message under an old request' });
  expect(changed.response.success).toBe(false);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
  f.f.events.hideSession(f.b.sessionId);
  expect(
    (await f.a.call({ operation: 'read', messageId: sent.value.messageId })).value.status,
  ).toBe('delivered');
  expect(
    (await f.a.call({ operation: 'lookup', requestId: input.requestId })).value.messageId,
  ).toBe(sent.value.messageId);
  expect((await f.a.call({ ...input, requestId: randomUUID() })).response.success).toBe(false);
}, 20000);

it('wakes an idle native queue once while leaving paused recovery and later cancellation with their existing owners', async () => {
  const f = await fixture();
  await f.b.complete();
  const first = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Idle recipient message',
  });
  expect(first.value.status).toBe('delivered');
  const request = f.b.requests.filter((r) => r.method === 'turn/start').at(-1)!;
  expect(JSON.stringify(request.params)).toContain('Idle recipient message');
  expect(JSON.stringify(request.params)).toContain(f.a.sessionId);
  expect(JSON.stringify(request.params)).toContain('grants no action');
  await f.b.complete();
  await f.b.conversation.interrupt();
  expect(f.b.conversation.isPaused()).toBe(true);
  const paused = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Must remain queued after Stop',
  });
  expect(paused.value.status).toBe('queued');
  expect(f.b.conversation.isPaused()).toBe(true);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
  expect(f.b.conversation.cancelQueued(paused.value.commandId)).toBe('cancelled');
  expect(f.f.events.agentCommunication.read(f.a.sessionId, paused.value.messageId)).toMatchObject({
    status: 'failed',
    reason: 'cancelled',
  });
  const cancelled = await f.a.call({ operation: 'read', messageId: paused.value.messageId });
  expect(cancelled.value).toMatchObject({ status: 'failed', reason: 'cancelled' });
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
}, 20000);

it('retains an unavailable approved receipt when its recipient disappears after reservation, without wake or forged identity', async () => {
  const f = await fixture();
  await expect(f.a.call({ operation: 'inbox' }, { threadId: 'forged-thread' })).rejects.toThrow(
    /identity/,
  );
  const reserve = f.f.events.agentCommunication.reserve.bind(f.f.events.agentCommunication);
  vi.spyOn(f.f.events.agentCommunication, 'reserve').mockImplementation((...args) => {
    const retained = reserve(...args);
    delete f.b.session.ordinaryRuntimeOwner;
    return retained;
  });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Unavailable recipient',
  };
  const sent = await f.a.call(input);
  expect(sent.value.status).toBe('unavailable');
  expect(
    (await f.a.call({ operation: 'lookup', requestId: input.requestId })).value.messageId,
  ).toBe(sent.value.messageId);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(f.native.commands(f.b.sessionId, f.b.initial.lease.binding)).toHaveLength(1);
}, 20000);

it('does not enqueue after signed operator revocation during exact-message approval', async () => {
  const f = await fixture();
  f.setPermissionAction((event) => {
    revokeAuthSession(f.auth);
    resolvePending(event.permId as string, 'once', undefined, event.sessionId as string);
  });
  const result = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Do not deliver after logout',
  });
  expect(result.response.success).toBe(false);
  expect(f.f.events.agentCommunication.inbox(f.b.sessionId).messages).toEqual([]);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('lists a registered recipient whose retained runtime closed as unavailable with its reason, and refuses a send before any receipt', async () => {
  // Incident 169cb61c: the chat list said live/idle while every send ended
  // admission_uncertain. A registered owner is not proof of admission.
  const f = await fixture();
  await f.b.complete();
  f.b.driver.close();
  expect(f.b.session.ordinaryRuntimeOwner).toBeDefined();
  const listed = (await f.a.call({ operation: 'list' })).value.chats.find(
    (chat: { conversationId: string }) => chat.conversationId === f.b.sessionId,
  );
  expect(listed).toMatchObject({
    availability: 'unavailable',
    capability: {
      activeDelivery: 'unsupported',
      idleDelivery: 'unsupported',
      state: 'unavailable',
      reason: 'recipient_runtime_closed',
    },
  });
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Must not become an uncertain admission',
  });
  // Refused before reservation: no receipt, so nothing is left uncertain.
  expect(sent.response.success).toBe(false);
  expect(f.f.events.agentCommunication.inbox(f.b.sessionId).messages).toEqual([]);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('names an expired or revoked recipient login as authority loss, not an ordinary runtime close', async () => {
  const f = await fixture();
  await f.b.complete();
  expect(f.b.driver.agentMessageAdmissionBlocker({ idle: true })).toBeNull();
  revokeAuthSession(f.auth);
  // Revocation aborts and closes the runtime; the reason must still be authority.
  expect(f.b.driver.agentMessageAdmissionBlocker({ idle: true })).toBe(
    'recipient_authority_unavailable',
  );
  expect(f.b.driver.agentMessageAdmissionBlocker({ idle: false })).toBe(
    'recipient_authority_unavailable',
  );
}, 20000);

it('refuses an admission whose runtime closed after capability with its stable code, never the generic one', async () => {
  const f = await fixture();
  await f.b.complete();
  const old = f.b.session.ordinaryRuntimeOwner!;
  f.b.session.ordinaryRuntimeOwner = {
    ...old,
    admitAgentMessage: (id, current, signal, permission) => {
      f.b.driver.close();
      return old.admitAgentMessage!(id, current, signal, permission);
    },
  };
  const sent = await f.a.call({
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Closed during admission',
  });
  expect(sent.value.status).toBe('uncertain');
  expect(
    communicationWarnings.find(
      ([message, fields]) =>
        message === 'Agent message delivery not confirmed' &&
        fields.messageId === sent.value.messageId,
    )?.[1],
  ).toMatchObject({ code: 'recipient_runtime_closed', stage: 'delivery' });
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('retains uncertainty after recipient replacement during guarded admission and never retries that request as a fresh native turn', async () => {
  const f = await fixture();
  const initialRequest = f.f.events.getLatestOrdinaryCommandAdmission(f.b.sessionId)!;
  const old = f.b.session.ordinaryRuntimeOwner!;
  const original = f.b.driver.admitAgentMessage.bind(f.b.driver);
  f.b.session.ordinaryRuntimeOwner = {
    ...old,
    admitAgentMessage: async (id, current, signal) => {
      await Promise.resolve();
      f.b.session.ordinaryRuntimeOwner = old;
      return original(id, current, signal);
    },
  };
  const request = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Retain this exact uncertain request',
  };
  const result = await f.a.call(request);
  expect(result.value.status).toBe('uncertain');
  const lookup = await f.a.call({ operation: 'lookup', requestId: request.requestId });
  expect(lookup.value.messageId).toBe(result.value.messageId);
  expect((await f.a.call(request)).value.messageId).toBe(result.value.messageId);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  expect(f.f.events.getLatestOrdinaryCommandAdmission(f.b.sessionId)).toEqual(initialRequest);
  f.f.events.hideSession(f.b.sessionId);
  const retained = await f.a.call({ operation: 'lookup', requestId: request.requestId });
  expect(retained.value).toMatchObject({ messageId: result.value.messageId, status: 'uncertain' });
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('repairs receipt projection from its exact durable native ACK without rerunning a delivered turn', async () => {
  const f = await fixture();
  await f.b.complete();
  const record = f.f.events.agentCommunication.recordForHost.bind(f.f.events.agentCommunication);
  const projection = vi
    .spyOn(f.f.events.agentCommunication, 'recordForHost')
    .mockImplementation((id, stage, reason) => {
      if (stage === 'delivered')
        throw Error('Offline injected receipt write failure after native ACK');
      return record(id, stage, reason);
    });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Retain ACK even if receipt projection fails',
  };
  const lost = await f.a.call(input);
  expect(lost.response.success).toBe(false);
  projection.mockRestore();
  const recovered = await f.a.call({ operation: 'lookup', requestId: input.requestId });
  expect(recovered.value.status).toBe('delivered');
  expect((await f.a.call(input)).value.messageId).toBe(recovered.value.messageId);
  expect(f.b.requests.filter((r) => r.method === 'turn/start')).toHaveLength(2);
}, 20000);

it('reports uncertain native dispatch failure without treating it as queued or replaying the request', async () => {
  const f = await fixture();
  await f.b.complete();
  const request = f.b.rpc.request.getMockImplementation()!;
  f.b.rpc.request.mockImplementation(async (method) => {
    if (method === 'turn/start') throw Error('Offline injected lost native acceptance');
    return request(method);
  });
  const input = {
    operation: 'send',
    requestId: randomUUID(),
    recipientConversationId: f.b.sessionId,
    text: 'Unconfirmed native dispatch',
  };
  const result = await f.a.call(input);
  expect(result.value.status).toBe('uncertain');
  expect(
    (await f.a.call({ operation: 'lookup', requestId: input.requestId })).value.messageId,
  ).toBe(result.value.messageId);
  expect((await f.a.call(input)).value.status).toBe('uncertain');
  expect(f.native.commands(f.b.sessionId, f.b.initial.lease.binding)).toHaveLength(2);
}, 20000);

it.each(['user-closing', 'aborted', 'missing-owner', 'unsupported', 'unverified-owner'] as const)(
  'does not advertise or prompt a fresh message to a known %s recipient and retains queued history',
  async (failure) => {
    const f = await fixture();
    const original = await f.a.call({
      operation: 'send',
      requestId: randomUUID(),
      recipientConversationId: f.b.sessionId,
      text: 'Original queued message',
    });
    expect(original.value.status).toBe('queued');
    const permissions = f.permissions.length;
    const commands = f.native.commands(f.b.sessionId, f.b.initial.lease.binding);
    if (failure === 'user-closing') f.registry.markUserClose(f.b.clientId);
    if (failure === 'aborted') f.b.session.abortController.abort();
    if (failure === 'missing-owner') delete f.b.session.ordinaryRuntimeOwner;
    if (failure === 'unsupported')
      f.b.session.ordinaryRuntimeOwner = {
        ...f.b.session.ordinaryRuntimeOwner!,
        admitAgentMessage: undefined,
      };
    if (failure === 'unverified-owner')
      f.b.session.ordinaryRuntimeOwner = {
        ...f.b.session.ordinaryRuntimeOwner!,
        authSessionId: 'different-login',
      };
    const list = await f.a.call({ operation: 'list' });
    const peer = list.value.chats.find(
      (row: { conversationId: string }) => row.conversationId === f.b.sessionId,
    );
    // Historical custody does not reveal an unverified live owner. Our original
    // queued receipt remains readable below without granting new peer access.
    if (failure === 'unverified-owner') expect.soft(peer).toBeUndefined();
    else expect.soft(peer?.availability).toBe('unavailable');
    const requestId = randomUUID();
    const result = await f.a.call({
      operation: 'send',
      requestId,
      recipientConversationId: f.b.sessionId,
      text: 'Do not prompt or reserve this new message',
    });
    expect.soft(result.response.success).toBe(false);
    expect.soft(f.permissions).toHaveLength(permissions);
    expect.soft(() => f.f.events.agentCommunication.byRequest(f.a.sessionId, requestId)).toThrow();
    const retained = await f.a.call({ operation: 'read', messageId: original.value.messageId });
    expect(retained.value).toMatchObject({ messageId: original.value.messageId, status: 'queued' });
    expect(f.native.commands(f.b.sessionId, f.b.initial.lease.binding)).toEqual(commands);
    expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  },
  20000,
);

it('rechecks known recipient closure after asynchronous approval before reserving a new message', async () => {
  const f = await fixture();
  f.setPermissionAction((event) => {
    f.registry.markUserClose(f.b.clientId);
    resolvePending(event.permId as string, 'once', undefined, event.sessionId as string);
  });
  const requestId = randomUUID();
  const result = await f.a.call({
    operation: 'send',
    requestId,
    recipientConversationId: f.b.sessionId,
    text: 'Do not reserve after closure during approval',
  });
  expect(result.response.success).toBe(false);
  expect(f.permissions).toHaveLength(1);
  expect(() => f.f.events.agentCommunication.byRequest(f.a.sessionId, requestId)).toThrow();
  expect(f.native.commands(f.b.sessionId, f.b.initial.lease.binding)).toHaveLength(1);
  expect(f.b.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('captures and disposes genuine signed host scope inside the existing native callback without another turn or capacity grant', async () => {
  let captured!: NativeHostToolContext;
  const f = await fixture({
    observe: async (scope) => {
      captured = scope;
      expect(Object.isFrozen(scope)).toBe(true);
      expect(Object.isFrozen(scope.accountBinding)).toBe(true);
      expect(Object.isFrozen(scope.profile)).toBe(true);
      scope.assertCurrentSync();
      await scope.assertCurrent();
    },
  });
  const priorAck = f.native.hasAcceptedProviderTurn(f.a.sessionId, f.a.initial.lease.binding);
  const priorCommands = f.native.commands(f.a.sessionId, f.a.initial.lease.binding);
  const command = priorCommands.find((entry) => entry.status === 'running')!;
  const expectedTarget = f.native.nativeTurnTarget(
    f.a.sessionId,
    f.a.initial.lease.binding,
    command.id,
    command.attempt,
  );
  const result = await f.a.call({ operation: 'list' });
  expect(result.response.success).toBe(true);
  expect(captured.nativeTarget).toEqual(expectedTarget);
  expect(Object.keys(captured.nativeTarget).sort()).toEqual(
    ['commandId', 'attempt', 'threadId', 'turnId', 'generation'].sort(),
  );
  expect(Object.isFrozen(captured.nativeTarget)).toBe(true);
  expect(Reflect.set(captured.nativeTarget, 'attempt', 999)).toBe(false);
  expect(captured.conversationId).toBe(f.a.sessionId);
  expect(captured.clientId).toBe(f.a.clientId);
  expect(captured.session).toBe(f.a.session);
  expect(captured.operatorId).toBe(f.auth.id);
  expect(captured.profile).toEqual(f.f.agentProfile);
  expect(captured.workspace.directory).toBe(f.a.session.cwd);
  expect(captured.signal.aborted).toBe(true);
  expect(() => captured.assertCurrentSync()).toThrow();
  expect(f.native.hasAcceptedProviderTurn(f.a.sessionId, f.a.initial.lease.binding)).toBe(priorAck);
  expect(f.native.commands(f.a.sessionId, f.a.initial.lease.binding)).toEqual(priorCommands);
  const forgedTarget = { ...expectedTarget, commandId: 'model-claimed', attempt: 999 };
  const forged = await f.a.call({ operation: 'list', nativeTarget: forgedTarget });
  expect(forged.response.success).toBe(false);
  expect(captured.nativeTarget).toEqual(expectedTarget);
  expect(captured.nativeTarget).not.toEqual(forgedTarget);
  expect(captured.signal.aborted).toBe(true);
  expect(() => captured.assertCurrentSync()).toThrow();
  expect(f.permissions).toHaveLength(0);
  expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
}, 20000);

it.each(['command-completed', 'thread-replaced', 'tool-completed'] as const)(
  'retains historical native target data but revokes %s pending proof',
  async (failure) => {
    let captured!: NativeHostToolContext;
    let entered!: () => void, release!: () => void;
    const executing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      observe: async (scope) => {
        captured = scope;
        entered();
        await held;
      },
    });
    const result = f.a.call({ operation: 'list' });
    const outcome = result.then(
      (value) => value.response.success,
      () => false,
    );
    await executing;
    try {
      captured.assertCurrentSync();
      const target = structuredClone(captured.nativeTarget);
      expect(target).toBeDefined();
      if (failure === 'command-completed')
        f.native.finish(
          f.a.sessionId,
          f.a.initial.lease.binding,
          target.commandId,
          'completed',
          target.turnId,
        );
      if (failure === 'thread-replaced')
        f.native.replaceThread(
          f.a.sessionId,
          f.a.initial.lease.binding,
          target.threadId,
          `${target.threadId}-replacement`,
          'provider_transport_failure',
        );
      if (failure === 'tool-completed')
        f.native.recordToolResult(
          f.a.sessionId,
          f.a.initial.lease.binding,
          target.commandId,
          captured.callId,
          {
            turnId: captured.turnId,
            toolName: captured.toolName,
            requestHash: captured.requestHash,
          },
          { content: 'Already completed', isError: false },
        );
      expect(() => captured.assertCurrentSync()).toThrow();
      await expect(captured.assertCurrent()).rejects.toThrow();
      expect(captured.nativeTarget).toEqual(target);
      expect(Object.isFrozen(captured.nativeTarget)).toBe(true);
    } finally {
      release();
    }
    expect(await outcome).toBe(false);
    expect(f.permissions).toHaveLength(0);
    expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  },
  20000,
);

it('retains qualified native base reads as private immutable original-call facts', async () => {
  let captured!: NativeHostToolContext;
  const f = await fixture({
    nativeBaseReads: true,
    observe: (context, invocation) => {
      captured = context;
      const original = invocation.captureNativeBaseReadScope!();
      original.assertCurrentSync();
      const scope = context.nativeBaseReadScope!;
      expect(scope).toBeDefined();
      expect(scope.nativeTarget).toEqual(context.nativeTarget);
      expect(scope.nativeTarget).toEqual(original.nativeTarget);
      expect(scope.nativeTarget).not.toBe(original.nativeTarget);
      for (const name of ['callId', 'toolName', 'requestHash'] as const)
        expect(scope[name]).toBe(context[name]);
      for (const name of ['bindingRevision', 'profileRevision', 'policyRevision'] as const)
        expect(scope[name]).toBe(original[name]);
      for (const name of ['readableRoots', 'workspaceRoots', 'deniedRoots'] as const) {
        expect(scope[name]).toEqual(original[name]);
        expect(scope[name]).not.toBe(original[name]);
        expect(Object.isFrozen(scope[name])).toBe(true);
      }
      expect(scope.readableRoots).not.toContain('/');
      expect(Object.isFrozen(scope)).toBe(true);
      expect(Object.isFrozen(scope.nativeTarget)).toBe(true);
      expect(Object.isFrozen(scope.assertCurrentSync)).toBe(true);
      expect(Object.getOwnPropertyDescriptor(context, 'nativeBaseReadScope')).toMatchObject({
        enumerable: false,
        writable: false,
        configurable: false,
        value: scope,
      });
      expect({ ...context }).not.toHaveProperty('nativeBaseReadScope');
      const serialized = { ...context, session: undefined };
      expect(JSON.stringify(serialized)).not.toContain('nativeBaseReadScope');
      scope.assertCurrentSync();
    },
  });
  const result = await f.a.call({ operation: 'list' });
  expect(captured).toBeDefined();
  expect(captured.nativeBaseReadScope).toBeDefined();
  expect(result.response.success).toBe(true);
  expect(() => captured.nativeBaseReadScope!.assertCurrentSync()).toThrow();
  expect(f.permissions).toHaveLength(0);
  expect(f.a.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
}, 20000);

it('keeps signed history context usable when the original native read facet is absent', async () => {
  const observe = vi.fn((context: NativeHostToolContext, invocation: NativeCall) => {
    expect(invocation).not.toHaveProperty('captureNativeBaseReadScope');
    expect(context).not.toHaveProperty('nativeBaseReadScope');
    context.assertCurrentSync();
  });
  const f = await fixture({ observe });
  expect((await f.a.call({ operation: 'list' })).response.success).toBe(true);
  expect(observe).toHaveBeenCalledOnce();
}, 20000);

it.each(['command', 'policy', 'mode', 'tuple', 'dispose', 'abort', 'async-assertion'] as const)(
  'revokes retained native base reads on %s without extending the original call lifetime',
  async (change) => {
    let captured!: NativeHostToolContext;
    let original!: ReturnType<NonNullable<NativeCall['captureNativeBaseReadScope']>>;
    let entered!: () => void, release!: () => void;
    const executing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let policyCurrent = true;
    let assertionResult: unknown;
    const f = await fixture({
      nativeBaseReads: true,
      nativePolicyCheck: () => {
        if (!policyCurrent) throw Error('Current native policy revoked');
        return assertionResult;
      },
      observe: async (context, invocation) => {
        captured = context;
        original = invocation.captureNativeBaseReadScope!();
        entered();
        await held;
      },
    });
    const controller = new AbortController();
    const result = f.a.call({ operation: 'list' }, undefined, controller.signal);
    const outcome = result.then(
      (value) => value.response.success,
      () => false,
    );
    await Promise.race([
      executing,
      outcome.then(() => {
        throw Error('Original native read scope was unavailable');
      }),
    ]);
    try {
      const scope = captured.nativeBaseReadScope!;
      expect(scope).toBeDefined();
      scope.assertCurrentSync();
      if (change === 'command')
        f.native.finish(
          f.a.sessionId,
          f.a.initial.lease.binding,
          scope.nativeTarget.commandId,
          'completed',
          scope.nativeTarget.turnId,
        );
      if (change === 'policy') policyCurrent = false;
      if (change === 'mode') f.registry.setMode(f.a.clientId, 'ask');
      if (change === 'tuple')
        f.native.replaceThread(
          f.a.sessionId,
          f.a.initial.lease.binding,
          scope.nativeTarget.threadId,
          `${scope.nativeTarget.threadId}-replacement`,
          'provider_transport_failure',
        );
      if (change === 'dispose') {
        captured.dispose();
        // The consumer's disposal narrows the lifetime even while the original
        // native producer remains current inside this held callback.
        expect(() => original.assertCurrentSync()).not.toThrow();
      }
      if (change === 'abort') controller.abort();
      if (change === 'async-assertion') assertionResult = Promise.resolve();
      expect(() => scope.assertCurrentSync()).toThrow();
      expect(() => captured.assertCurrentSync()).toThrow();
      await expect(captured.assertCurrent()).rejects.toThrow();
    } finally {
      release();
    }
    expect(await outcome).toBe(false);
    expect(f.permissions).toHaveLength(0);
    expect(f.a.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  },
  20000,
);

it.each([
  'tuple',
  'call',
  'tool',
  'hash',
  'async-assertion',
  'async-capture',
  'getter-facet',
  'getter-data',
  'enumerable-facet',
] satisfies ReadScopeFault[])(
  'refuses malformed native read facet %s inside the actual verified callback',
  async (readScopeFault) => {
    const observe = vi.fn();
    const getter = vi.fn();
    const f = await fixture({
      nativeBaseReads: true,
      readScopeFault,
      onReadScopeGetter: getter,
      observe,
    });
    const result = await f.a.call({ operation: 'list' });
    expect(result.response.success).toBe(false);
    expect(observe).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();
    expect(f.permissions).toHaveLength(0);
    expect(f.a.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  },
  20000,
);

it.each(['logout', 'closing', 'root-changed'] as const)(
  'refuses %s signed host scope after its actual asynchronous native wait',
  async (failure) => {
    let captured!: NativeHostToolContext;
    let entered!: () => void, release!: () => void;
    const executing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      observe: async (scope) => {
        captured = scope;
        entered();
        await held;
      },
    });
    const result = f.a.call({ operation: 'list' });
    await executing;
    captured.assertCurrentSync();
    if (failure === 'logout') revokeAuthSession(f.auth);
    if (failure === 'closing') f.registry.markUserClose(f.a.clientId);
    if (failure === 'root-changed') f.a.session.cwd = join(f.f.root, 'different-root');
    expect(() => captured.assertCurrentSync()).toThrow();
    release();
    expect((await result).response.success).toBe(false);
    expect(f.permissions).toHaveLength(0);
    expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  },
  20000,
);

it.each(['async-resolve', 'async-reject', 'value', 'cloned-labels'] as const)(
  'refuses and drains a %s context assertion instead of accepting a void annotation',
  async (failure) => {
    const observe = vi.fn();
    const f = await fixture({
      observe,
      cloneCall: failure === 'cloned-labels',
      assertExtra:
        failure === 'cloned-labels'
          ? undefined
          : () =>
              failure === 'value'
                ? true
                : failure === 'async-reject'
                  ? Promise.reject(Error('Synthetic async authority failure'))
                  : Promise.resolve(),
    });
    const result = await f.a.call({ operation: 'list' });
    expect(result.response.success).toBe(false);
    expect(observe).not.toHaveBeenCalled();
    expect(f.permissions).toHaveLength(0);
    expect(f.a.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
  },
  20000,
);

/** Chat b runs its first turn; one more operator prompt waits behind it. */
async function waitingPrompt() {
  const f = await fixture();
  const { sessionId, initial, driver } = f.b;
  const account = initial.lease.binding;
  const send = {
    ...f.b.request,
    clientMsgId: randomUUID(),
    payload: { text: 'Original wording' },
  };
  await driver.admitContinuation(send);
  f.f.events.append(sessionId, 'user_message', {
    v: 2,
    messageId: send.clientMsgId,
    text: send.payload.text,
  });
  const edit = (text: string, from: string = send.payload.text) =>
    editCodexQueuedCommand(
      f.f.events,
      account,
      { sessionId, commandId: send.clientMsgId, from, text },
      f.native,
    );
  const status = () => f.native.commandStatus(sessionId, account, send.clientMsgId);
  const turns = () =>
    f.b.requests
      .filter(({ method }) => method === 'turn/start')
      .map(({ params }) => JSON.stringify(params));
  expect(status()).toBe('queued');
  return { ...f, send, account, sessionId, driver, edit, status, turns };
}

it('runs an edited waiting Codex prompt once in its new wording, also when the original send is repeated', async () => {
  const f = await waitingPrompt();
  expect(f.edit('Edited wording')).toEqual({ status: 'edited', seq: expect.any(Number) });
  expect(f.edit('Another device', 'Original wording')).toEqual({ status: 'changed' });
  // The phone lost the first receipt and sends the same command again.
  await f.driver.admitContinuation(f.send);
  await f.b.complete();
  await vi.waitFor(() => expect(f.turns()).toHaveLength(2));
  expect(f.turns()[1]).toContain('Edited wording');
  expect(f.turns()[1]).not.toContain('Original wording');
  // Started: the edit is refused and cannot change the record of what ran.
  expect(f.edit('Too late', 'Edited wording')).toEqual({ status: 'not_queued' });
  await f.driver.admitContinuation(f.send);
  await f.b.complete();
  expect(f.status()).toBe('completed');
  expect(f.turns()).toHaveLength(2);
}, 20000);

it('refuses a Codex edit that lands as the turn starts', async () => {
  const f = await waitingPrompt();
  const claim = f.native.claimNext.bind(f.native);
  const edits: unknown[] = [];
  vi.spyOn(f.native, 'claimNext').mockImplementation((...args) => {
    const command = claim(...args);
    if (command?.id === f.send.clientMsgId) edits.push(f.edit('Too late'));
    return command;
  });
  await f.b.complete();
  await vi.waitFor(() => expect(f.turns()).toHaveLength(2));
  expect(edits).toEqual([{ status: 'not_queued' }]);
  expect(f.turns()[1]).toContain('Original wording');
}, 20000);

it.each(['failed before the provider was reached', 'was retried after a failed turn'] as const)(
  'refuses to edit a Codex prompt whose start %s, and still runs it',
  async (kind) => {
    const f = await waitingPrompt();
    const { native, sessionId, account } = f;
    const id = f.send.clientMsgId;
    const db = (native as unknown as { db: Database }).db;
    const claim = () =>
      native.claimNext(sessionId, account, undefined, (command) =>
        editedCodexCommand(f.f.events, sessionId, command),
      );
    const editable = () =>
      readEditableCodexQueueOverview(f.f.events, sessionId, account, native).queued.find(
        (row) => row.id === id,
      )?.editable;
    f.edit('First edit');
    expect(editable()).toBe(true);
    // The first turn ends, and this test makes the next claim itself.
    const held = vi.spyOn(native, 'claimNext').mockReturnValue(undefined);
    await f.b.complete();
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    held.mockRestore();
    const started = claim()!;
    expect(started).toMatchObject({ id, prompt: 'First edit' });
    native.finish(sessionId, account, id, 'failed');
    if (kind === 'failed before the provider was reached') {
      expect(native.recordPreDispatchFailure(sessionId, account, started)).toBe(true);
      native.requeueUndispatchedCommand(sessionId, account, id, () => {});
    } else {
      db.prepare('UPDATE codex_commands SET retryable=1 WHERE id=?').run(id);
      expect(native.retryLatestFailed(sessionId, account, Date.now(), true)).toBe('queued');
    }
    expect(f.status()).toBe('queued');
    expect(editable()).toBe(false);
    expect(f.edit('Second edit', 'First edit')).toEqual({ status: 'not_queued' });
    // The queue moves on, in the wording the first start recorded.
    expect(claim()).toMatchObject({ id, prompt: 'First edit' });
  },
  20000,
);

it.each([
  ['still waiting', false],
  // A start that failed before the provider was reached waits again.
  ['returned to the queue after a failed start', true],
])(
  'reopens a Codex chat with an edited prompt %s',
  async (_case, claimed) => {
    const f = await waitingPrompt();
    f.edit('Edited wording');
    f.b.conversation.close();
    if (claimed)
      // The claim stored the edit as the input, then the row went back in line.
      (f.native as unknown as { db: Database }).db
        .prepare(
          "UPDATE codex_commands SET original_input=input,input=json_set(input,'$.prompt','Edited wording') WHERE id=?",
        )
        .run(f.send.clientMsgId);
    const { resumed } = await captureResumed(f, f.auth.id);
    expect(resumed.canClaimCommand(f.send.clientMsgId)).toBe(true);
    // Either way the reopened chat runs the edited wording.
    const queued = f.native
      .commands(f.sessionId, f.account)
      .find(({ id }) => id === f.send.clientMsgId)!;
    const next = editedCodexCommand(f.f.events, f.sessionId, queued) ?? queued;
    expect(next.prompt).toBe('Edited wording');
    expect(queued.status).toBe('queued');
  },
  20000,
);
