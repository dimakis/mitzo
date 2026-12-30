import { mkdirSync, renameSync, symlinkSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createTelosOrdinaryWorkFixture } from './fixtures/telos-ordinary-work.js';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { eventStore as startupStore } from '../chat.js';
import { setAuthRevocationStore, revokeAuthSession } from '../auth.js';
import { TelosItemStore } from '../telos-item-store.js';
import { reviewTelosWorkRoleContext } from '../telos-work-role-review.js';
import { createTelosSessionLaunchHost } from '../telos-session-launch-host.js';
import { createTelosWorkRoleHost } from '../telos-work-role-host.js';
import { SessionLaunchStore } from '../session-launch-store.js';
import { SessionLaunchService } from '../session-launch-service.js';
import { sessionLaunchFailureCause } from '../session-launch-diagnostics.js';
import {
  isAvailableTelosWorkConversation,
  isAvailableTelosSourceConversation,
} from '../telos-work-conversation.js';
import type { SessionLaunchConfig } from '@mitzo/protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SessionRegistry } from '@mitzo/harness';
import { createCredentialSdkServer } from '../credential-sdk-tools.js';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import { bindAgentToolSelection } from '../agent-tool-selection.js';
import * as launchController from '../session-launch-controller.js';
// Isolate chat's legacy startup metadata before imports. This is not a Git source
// or an admitted workspace; every actual task must use its separate private ID/cwd.
const startup = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-native-startup-')));
  vi.stubEnv('REPO_PATH', root);
  vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', path.join(root, 'controller-private'));
  vi.stubEnv('MITZO_SYMPOSIUM_CUSTODIAN_CONTROLLER', undefined);
  vi.stubEnv('MITZO_SYMPOSIUM_CUSTODIAN_OWNER', undefined);
  return { root, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
});
vi.mock('../internal-token.js', () => ({
  INTERNAL_TOKEN: 'synthetic-only-ordinary-native-token',
  isValidInternalToken: () => false,
  createSignalCallbackToken: vi.fn(() => 'synthetic-callback'),
  revokeSignalCallbackToken: vi.fn(),
  isValidSignalCallbackToken: () => false,
}));
vi.mock('../mcp-config.js', () => ({
  loadMcpServers: () => ({}),
  getMcpConfigPaths: () => [],
  loadFromFile: () => ({}),
}));
beforeAll(() => setAuthRevocationStore(startupStore));
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(() => {
  startupStore.close();
  startup.remove();
  vi.unstubAllEnvs();
});

const fixture = (role?: 'advisor' | 'lead' | 'worker') =>
  createTelosOrdinaryWorkFixture(cleanup, role);

it.each([
  ['outcome', 'success'],
  ['coordinator', 'success'],
  ['work_item', 'success'],
  ['outcome', 'lost response'],
  ['outcome', 'partial context'],
  ['outcome', 'concurrent'],
  ['outcome', 'competing owner'],
  ['outcome', 'revoked'],
  ['outcome', 'cancelled'],
  ['outcome', 'busy'],
  ['outcome', 'release'],
] as const)(
  'reviews replacement of a current %s owner from an unassigned ordinary chat (%s)',
  async (kind, scenario) => {
    const f = await fixture();
    const old = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
    let previous = old.work.assignments[0];
    const target = f.native.first.receipt.sessionId;
    const items = new TelosItemStore(f.canonical.dbPath);
    cleanup.push(() => items.close());
    let itemId = 'studio';
    if (kind === 'coordinator')
      f.work.execute(
        {
          operation: 'classify',
          itemId: 'studio',
          kind,
          requestId: 'replacement-kind',
          expectedRevision: f.work.read('studio', f.actor).revision,
        },
        f.actor,
      );
    if (kind === 'work_item') {
      itemId = items.createChildGuarded(
        {
          parentId: 'studio',
          expectedParentRevision: items.read('studio').revision,
          requestId: randomUUID(),
          summary: 'Existing slice',
          intent: 'Complete the slice',
          rationale: 'Qualify owner replacement',
          acceptanceCriteria: ['Owner replacement works'],
          note: 'Offline fixture',
        },
        previous.conversation.conversationId,
        () => {},
        () => {},
      ).item.id;
      const contextSelection = reviewTelosWorkRoleContext({
        work: f.work,
        artifacts: f.canonical.artifacts,
        actor: f.actor,
        itemId,
        role: 'worker',
        selectedSourceSnapshotIds: [],
        selectedArtifactRefs: [],
      });
      const workerInput = {
        ...f.input,
        itemId,
        requestId: randomUUID(),
        role: 'worker' as const,
        contextSelection,
        expectedRevision: contextSelection.brief.revision,
      };
      const worker = await f
        .createOwner(workerInput)
        .setup(f.actor, workerInput, f.native.signal.signal);
      previous = worker.work.assignments.find((a) => a.role === 'worker')!;
    }
    const role = kind === 'work_item' ? 'worker' : 'lead';
    const assignment = f.work.read(itemId, f.actor).assignments.find((a) => a.role === role)!;
    const store = new SessionLaunchStore(':memory:');
    cleanup.push(() => store.close());
    const settings = f.input.settings;
    const available = (id: string) =>
      isAvailableTelosWorkConversation(f.native.events.getSession(id));
    const sourceConversation = (id: string) =>
      isAvailableTelosSourceConversation(f.native.events.getSession(id));
    let authorized = true;
    const assertCurrent = () => {
      if (!authorized) throw Error('Revoked synthetic operator');
    };
    let finishRetirement!: () => void;
    const retirement = new Promise<void>((resolve) => {
      finishRetirement = resolve;
    });
    const retire = vi.fn(async () => {
      if (scenario === 'concurrent') await retirement;
      if (scenario === 'revoked') authorized = false;
      if (scenario === 'cancelled') f.native.signal.abort();
      if (scenario === 'release') throw Error('Retirement response lost');
    });
    const roleHost = createTelosWorkRoleHost({
      dbPath: () => f.canonical.dbPath,
      events: f.native.events,
      ordinaryConversation: available,
      sourceConversation,
      workspaces: () => f.native.workspaces,
      resolvePreparation: async () => {
        throw Error('No repository allocation');
      },
      authorizeSettings: async () => {
        throw Error('No repository settings');
      },
      ordinary: {
        adoption: {
          assertQuiescent: () => {
            if (scenario === 'busy') throw Error('Busy native owner');
          },
          retire,
        },
        resolveSelection: async () => ({
          binding: f.native.binding,
          agentProfile: f.native.library.version(
            'user',
            settings.selection.agent.profileId,
            settings.selection.agent.revision,
          )!,
          taskRoot: f.native.taskRoot,
        }),
        authorizeSettings: async () => {},
      },
    });
    const configuration: SessionLaunchConfig = {
      version: 1,
      runtime: {
        version: 1,
        account: {
          accountId: settings.binding.account.accountId,
          model: settings.selection.model,
          reasoningEffort: settings.selection.thinking,
        },
        accountReference: settings.binding.account,
        agentProfile: settings.selection.agent,
        execution: { location: 'local', targetId: settings.binding.execution.targetId },
      },
      mode: settings.selection.permission.mode,
      isolation: true,
      repositoryWorkspaceId: null,
      contextBlocks: [],
      extraTools: [],
    };
    let loseResponse = scenario === 'lost response';
    const host = createTelosSessionLaunchHost({
      store,
      events: f.native.events,
      workspaces: () => f.native.workspaces,
      dbPath: () => f.canonical.dbPath,
      ordinaryConversation: available,
      sourceConversation,
      roleHost: () => ({
        ...roleHost,
        setupReviewedOrdinary: async (request) => {
          const receipt = await roleHost.setupReviewedOrdinary(request);
          if (loseResponse) {
            loseResponse = false;
            throw Error('Synthetic response loss');
          }
          return receipt;
        },
      }),
      qualify: async () => {},
      prepareSettings: async () => {
        throw Error('No new settings');
      },
    });
    const authority = {
      operatorConnectionId: 'reviewing-operator',
      authSessionId: f.actor.id,
      signal: f.native.signal.signal,
      assertCurrent,
    };
    const input = {
      requestId: randomUUID(),
      itemId,
      expectedRevision: items.read(itemId).revision,
      title: 'Replace current owner',
      prompt: 'Review the owner change.',
      replaceOwner: true,
      existingConversationId: target,
      sourceSnapshotIds: [],
      artifactRefs: [],
    };
    const reserve = vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace');
    const history = f.native.events.getSessionEvents(previous.conversation.conversationId);
    const proposal = await host.propose(target, input, authority);
    expect(proposal.telos).toMatchObject({
      role,
      replacement: {
        conversationId: assignment.conversation.conversationId,
        assignmentRevision: assignment.revision,
      },
    });
    expect(f.work.read(itemId, f.actor).assignments.find((a) => a.role === role)).toEqual(
      assignment,
    );
    const edits = { title: input.title, prompt: input.prompt, configuration };
    const record = store.propose({
      ...edits,
      ...proposal,
      sourceSessionId: target,
      requestId: input.requestId,
      operatorId: 'user',
      originalInput: input,
    });
    const ordinary = {
      validate: vi.fn(),
      assertSpace: vi.fn(),
      start: vi.fn(),
      inspect: vi.fn(),
    };
    const service = new SessionLaunchService(store, ordinary, host);
    if (scenario === 'competing owner') {
      f.work.execute(
        {
          operation: 'assign',
          itemId,
          role,
          conversationId: assignment.conversation.conversationId,
          expectedAssignmentRevision: assignment.revision,
          expectedRevision: f.work.read(itemId, f.actor).revision,
          requestId: randomUUID(),
        },
        f.actor,
      );
      await expect(
        service.approve(record.proposalId, 'user', edits, record.revision, authority),
      ).rejects.toMatchObject({ effectStatus: 'not_started' });
      expect(retire).not.toHaveBeenCalled();
      expect(store.get(record.proposalId, 'user').state).toBe('pending');
      return;
    }
    if (scenario === 'partial context') {
      const append = f.native.events.append.bind(f.native.events);
      vi.spyOn(f.native.events, 'append').mockImplementationOnce((sessionId, type, payload) => {
        if (type === 'telos_work_role_context') throw Error('Synthetic context storage failure');
        return append(sessionId, type, payload);
      });
    }
    const approval = service.approve(record.proposalId, 'user', edits, record.revision, authority);
    if (scenario === 'concurrent') {
      try {
        await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
        const duplicate = await service.approve(
          record.proposalId,
          'user',
          edits,
          record.revision,
          authority,
        );
        expect(duplicate.state).toBe('starting');
        expect(f.work.read(itemId, f.actor).assignments.find((a) => a.role === role)).toEqual(
          assignment,
        );
      } finally {
        finishRetirement();
      }
    }
    let result = await approval;
    if (['busy', 'revoked', 'cancelled', 'release'].includes(scenario)) {
      expect(result.state).toBe('uncertain');
      expect(sessionLaunchFailureCause(record.proposalId)?.cause).toBeInstanceOf(Error);
      expect(result.error).not.toMatch(/Synthetic|Revoked|Busy|Retirement response/);
      expect(f.work.read(itemId, f.actor).assignments.find((a) => a.role === role)).toEqual(
        assignment,
      );
      expect(ordinary.start).not.toHaveBeenCalled();
      if (scenario === 'release') {
        // Missing retirement proof cannot be guessed from a lost response.
        await expect(
          service.release(record.proposalId, 'user', result.revision, authority),
        ).rejects.toThrow();
        expect(store.get(record.proposalId, 'user').state).toBe('uncertain');
      }
      return;
    }
    if (scenario === 'lost response' || scenario === 'partial context') {
      expect(result.state).toBe('uncertain');
      f.restart();
      result = await new SessionLaunchService(store, ordinary, host).refresh(
        record.proposalId,
        'user',
        authority,
      );
    }
    if (result.state !== 'assigned')
      throw sessionLaunchFailureCause(record.proposalId) ?? Error(result.error);
    expect(result).toMatchObject({ state: 'assigned', childSessionId: target, commandId: null });
    expect(f.work.read(itemId, f.actor).assignments.find((a) => a.role === role)).toMatchObject({
      revision: assignment.revision + 1,
      conversation: { conversationId: target },
    });
    expect(f.work.assignmentHistory(itemId, f.actor)).toEqual(expect.arrayContaining([assignment]));
    expect(f.native.events.getSessionEvents(previous.conversation.conversationId)).toEqual(history);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(reserve).not.toHaveBeenCalled();
    expect(ordinary.start).not.toHaveBeenCalled();
    expect(await service.refresh(record.proposalId, 'user', authority)).toMatchObject({
      state: 'assigned',
      childSessionId: target,
    });
    if (role === 'lead') {
      const child = items.createChildGuarded(
        {
          parentId: itemId,
          expectedParentRevision: items.read(itemId).revision,
          requestId: randomUUID(),
          summary: 'Next child',
          intent: 'Continue after replacement',
          rationale: 'Verify current authority',
          acceptanceCriteria: ['Current owner can create its child'],
          note: 'Offline replacement fence',
        },
        target,
        () => {},
        () => {},
      ).item.id;
      expect(f.work.sessionCreationScope(target, child).parentAssignmentRevision).toBe(
        assignment.revision + 1,
      );
      expect(() =>
        f.work.sessionCreationScope(assignment.conversation.conversationId, child),
      ).toThrow(/current assigned ordinary lead/i);
    }
  },
);

it('releases only a proved absent create allocation and permanently fences its original allocator', async () => {
  const f = await fixture();
  const input = { ...f.input, createOnly: true as const };
  const saved = f.work.prepareOrdinaryRoleSetup(input, f.actor);
  const operationId = saved.setup.allocationOperationId;
  const settings = input.settings;
  f.native.workspaces.releaseAbsentOrdinaryAllocation(operationId, () => {
    expect(f.native.events.getOrdinaryWorkspaceSessionPreparation(operationId)).toBeUndefined();
  });
  f.work.releaseAbsentOrdinaryRoleSetup(saved.setup, f.actor, () => undefined);
  f.restart();
  expect(() => f.work.prepareOrdinaryRoleSetup(input, f.actor)).toThrow(/released/i);
  expect(f.work.ordinaryRoleSetupForHost(input.requestId, f.actor)?.released).toBe(true);
  await expect(
    f.native.workspaces.reserveOrdinaryWorkspace({
      allocationOperationId: operationId,
      preparationId: settings.workspace.preparationId,
      settings,
      binding: f.native.binding,
      taskRoot: f.native.taskRoot,
      agentProfile: f.native.library.version(
        'user',
        settings.selection.agent.profileId,
        settings.selection.agent.revision,
      )!,
      signal: f.native.signal.signal,
    }),
  ).rejects.toThrow(/released/i);
  expect(
    f.work.prepareOrdinaryRoleSetup({ ...input, requestId: randomUUID() }, f.actor).receipt,
  ).toBeNull();
  expect(() =>
    f.native.workspaces.releaseAbsentOrdinaryAllocation(
      f.native.first.receipt.allocationOperationId,
      () => undefined,
    ),
  ).toThrow(/allocation/i);
});

it.each([
  'success',
  'lost response',
  'context failure',
  'busy',
  'changed custody',
  'cancelled',
] as const)(
  'adopts an exact existing ordinary chat without allocating or dispatching (%s)',
  async (scenario) => {
    const { observeTelosAdoptionTarget } = await import('../telos-existing-chat-adoption.js');
    const f = await fixture();
    const id = f.native.first.receipt.sessionId;
    const adoption = observeTelosAdoptionTarget(f.native.events, f.native.workspaces, id);
    const input = { ...f.input, createOnly: true as const, adoption };
    const history = f.native.events.getSessionEvents(id);
    const reserve = vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace');
    let lost = scenario === 'lost response';
    const signal = new AbortController();
    const runtime = {
      assertQuiescent: vi.fn(() => {
        if (scenario === 'busy') throw Error('busy native owner');
      }),
      retire: vi.fn(async () => {
        if (scenario === 'cancelled') signal.abort();
        if (lost) {
          lost = false;
          throw Error('lost retirement response');
        }
      }),
    };
    if (scenario === 'changed custody')
      f.native.events.upsertSession({ sessionId: id, selectedModel: 'changed-model' });
    const owner = f.createOwner(input, runtime);
    const append = f.native.events.append.bind(f.native.events);
    let failContext = scenario === 'context failure';
    vi.spyOn(f.native.events, 'append').mockImplementation((sessionId, type, payload) => {
      if (type === 'telos_work_role_context' && failContext) {
        failContext = false;
        throw Error('context storage failed');
      }
      return append(sessionId, type, payload);
    });
    if (scenario !== 'success') {
      await expect(owner.setup(f.actor, input, signal.signal)).rejects.toThrow();
      expect(f.work.read('studio', f.actor).assignments).toHaveLength(
        scenario === 'context failure' ? 1 : 0,
      );
      expect(reserve).not.toHaveBeenCalled();
      if (scenario !== 'lost response' && scenario !== 'context failure') return;
      if (scenario === 'context failure')
        runtime.retire.mockRejectedValue(Error('must recover durable retirement'));
      f.restart();
    }
    const result = await f.createOwner(input, runtime).setup(f.actor, input, signal.signal);
    expect(result.work.assignments[0].conversation.conversationId).toBe(id);
    expect(await f.createOwner(input, runtime).setup(f.actor, input, signal.signal)).toEqual(
      result,
    );
    expect(reserve).not.toHaveBeenCalled();
    expect(f.native.events.getSessionEvents(id).slice(0, history.length)).toEqual(history);
    expect(f.native.events.contextTransitions.observe(id)).toEqual({ epoch: 1, held: false });
    expect(f.native.events.getSession(id)?.ordinaryWorkspaceId).toBe(adoption.workspaceId);
  },
);

it.each([
  'recovery',
  'sdk-default',
  'sdk-explicit',
  'sdk-owner-replacement',
  'existing adoption',
  'changed thinking adoption',
  'lost completed adoption',
  'partial adoption context',
  'adoption release',
  'safe release',
  'feature lead recovery',
  'Symposium origin recovery',
  'stale Symposium origin before allocation',
  'stale before allocation',
  'stale after reservation',
] as const)(
  'creates only with current parent authority and recovers original custody (%s)',
  async (scenario) => {
    const f = await fixture();
    const sourceConversation = (id: string) =>
      isAvailableTelosSourceConversation(f.native.events.getSession(id));
    if (scenario === 'feature lead recovery') {
      f.work.execute(
        {
          operation: 'classify',
          itemId: 'studio',
          requestId: 'outcome-level',
          expectedRevision: f.work.read('studio', f.actor).revision,
          kind: 'coordinator',
        },
        f.actor,
      );
      f.input.contextSelection = reviewTelosWorkRoleContext({
        work: f.work,
        artifacts: f.canonical.artifacts,
        actor: f.actor,
        itemId: 'studio',
        role: 'lead',
        selectedSourceSnapshotIds: [],
        selectedArtifactRefs: f.input.contextSelection.artifacts,
      });
      f.input.expectedRevision = f.input.contextSelection.brief.revision;
    }
    const lead = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
    let sourceSessionId = lead.work.assignments.find((a) => a.role === 'lead')!.conversation
      .conversationId;
    const items = new TelosItemStore(f.canonical.dbPath);
    cleanup.push(() => items.close());
    const child = items.createChildGuarded(
      {
        parentId: 'studio',
        expectedParentRevision: items.read('studio').revision,
        requestId: 'agent-session-slice',
        summary: 'Review panel placement',
        intent: 'Place the acoustic panels',
        rationale: 'Improve recorded sound',
        acceptanceCriteria: ['Panel placement reviewed'],
        note: 'Approved first slice',
      },
      sourceSessionId,
      () => {},
      () => {},
    );
    const targetId = f.native.first.receipt.sessionId;
    if (scenario === 'sdk-owner-replacement') sourceSessionId = targetId;
    if (scenario === 'changed thinking adoption') {
      const profilesPath = join(f.native.root, 'profiles.json');
      const profiles = JSON.parse(readFileSync(profilesPath, 'utf8'));
      profiles[0].models[0].reasoningEfforts.push('high');
      writeFileSync(profilesPath, JSON.stringify(profiles));
      // Retain completed synthetic admissions; no native/provider command runs.
      const firstCommand = {
        clientMsgId: 'before-settings-change',
        requestFingerprint: 'before-settings-change',
        selection: f.input.settings.selection,
        payload: { text: 'Offline initial command' },
      };
      const session = f.native.events.getSession(targetId)!;
      const meta = {
        sessionId: targetId,
        ordinaryWorkspaceId: session.ordinaryWorkspaceId,
        cwd: session.cwd,
        accountBinding: session.accountBinding!,
        agentProfile: session.agentProfile,
        agentContext: session.agentContext,
        selectedModel: session.selectedModel,
        reasoningEffort: session.reasoningEffort,
        mode: session.mode,
      };
      f.native.events.admitPreparedOrdinaryWorkspaceCommand(
        f.native.first.receipt.allocationOperationId,
        meta,
        f.input.settings.binding,
        firstCommand,
      );
      f.native.events.claimOrdinaryLocalCommandDispatch(firstCommand.clientMsgId);
      f.native.events.completeOrdinaryLocalCommand(firstCommand.clientMsgId);
      f.native.events.upsertSession({ sessionId: targetId, reasoningEffort: 'high' });
      f.native.events.admitOrdinaryLocalContinuation(
        { ...meta, reasoningEffort: 'high' },
        f.input.settings.binding,
        {
          ...firstCommand,
          clientMsgId: 'after-settings-change',
          requestFingerprint: 'after-settings-change',
          selection: { ...firstCommand.selection, thinking: 'high' },
        },
      );
      f.native.events.claimOrdinaryLocalCommandDispatch('after-settings-change');
      f.native.events.completeOrdinaryLocalCommand('after-settings-change');
    }
    const settings =
      scenario === 'changed thinking adoption'
        ? f.native.events.getOrdinaryWorkspaceConversationSettings(targetId)!
        : f.input.settings;
    if (scenario === 'changed thinking adoption') {
      expect(settings.selection.thinking).toBe('high');
      expect(settings).not.toEqual(f.native.first.receipt.settings);
    }
    if (scenario.includes('Symposium origin')) {
      f.native.events.upsertSession({ sessionId: 'symposium-origin', conversationSource: 'mitzo' });
      f.native.events.setSymposiumConfig('symposium-origin', {
        version: 1,
        revision: 1,
        state: 'draft',
        seats: [
          {
            id: 'builder',
            name: 'Builder',
            role: 'primary',
            model: 'offline',
            systemPrompt: 'Build.',
            color: '#8040cc',
          },
          {
            id: 'reviewer',
            name: 'Reviewer',
            role: 'reviewer',
            model: 'offline',
            systemPrompt: 'Review.',
            color: '#008888',
          },
        ],
        turnRules: { mode: 'directed', maxTurns: 4 },
        interceptMode: 'manual',
      });
      expect(sourceConversation('symposium-origin')).toBe(true);
      expect(isAvailableTelosWorkConversation(f.native.events.getSession('symposium-origin'))).toBe(
        false,
      );
      f.work.execute(
        {
          operation: 'link',
          itemId: child.item.id,
          requestId: 'visible-symposium-origin',
          expectedRevision: f.work.read(child.item.id, f.actor).revision,
          role: 'origin',
          conversation: { namespace: 'mitzo', conversationId: 'symposium-origin' },
        },
        f.actor,
      );
      expect(
        f.work.read(child.item.id, f.actor).links.find((link) => link.role === 'origin')
          ?.availability,
      ).toBe('available');
    }
    const replaceParent = () => {
      const parent = f.work.read('studio', f.actor);
      f.work.execute(
        {
          operation: 'setup_role',
          itemId: 'studio',
          requestId: 'replace-parent',
          expectedRevision: parent.revision,
          role: 'lead',
          expectedAssignmentRevision: parent.assignments.find((a) => a.role === 'lead')!.revision,
          conversationId: f.native.first.receipt.sessionId,
        },
        f.actor,
      );
    };
    const configuration: SessionLaunchConfig = {
      version: 1,
      runtime: {
        version: 1,
        account: {
          accountId: settings.binding.account.accountId,
          model: settings.selection.model,
          reasoningEffort: settings.selection.thinking,
        },
        accountReference: settings.binding.account,
        agentProfile: settings.selection.agent,
        execution: { location: 'local', targetId: settings.binding.execution.targetId },
      },
      mode: settings.selection.permission.mode,
      isolation: true,
      repositoryWorkspaceId: null,
      contextBlocks: [],
      extraTools: [],
    };
    const store = new SessionLaunchStore(':memory:');
    cleanup.push(() => store.close());
    let retiredForAbort = false;
    const roleHost = createTelosWorkRoleHost({
      dbPath: () => f.canonical.dbPath,
      events: f.native.events,
      ordinaryConversation: (id) =>
        isAvailableTelosWorkConversation(f.native.events.getSession(id)),
      sourceConversation,
      workspaces: () => f.native.workspaces,
      resolvePreparation: async () => {
        throw Error('Repository preparation must not run');
      },
      authorizeSettings: async () => {
        throw Error('Repository settings must not run');
      },
      ordinary: {
        adoption: {
          assertQuiescent: () => {},
          retire: async () => {
            retiredForAbort = scenario === 'adoption release';
          },
        },
        resolveSelection: async () => ({
          binding: f.native.binding,
          agentProfile: f.native.library.version(
            'user',
            settings.selection.agent.profileId,
            settings.selection.agent.revision,
          )!,
          taskRoot: f.native.taskRoot,
        }),
        authorizeSettings: async () => {
          if (retiredForAbort) throw Error('Authority changed after retirement');
        },
      },
    });
    let loseResponse = !['existing adoption', 'partial adoption context'].includes(scenario);
    if (scenario === 'existing adoption')
      vi.spyOn(f.native.events.contextTransitions, 'release').mockImplementationOnce(() => {
        throw Error('Lost context release');
      });
    const host = createTelosSessionLaunchHost({
      workspaces: () => f.native.workspaces,
      store,
      events: f.native.events,
      dbPath: () => f.canonical.dbPath,
      ordinaryConversation: (id) =>
        isAvailableTelosWorkConversation(f.native.events.getSession(id)),
      sourceConversation,
      roleHost: () => ({
        ...roleHost,
        setupReviewedOrdinary: async (request) => {
          const result = await roleHost.setupReviewedOrdinary(request);
          if (loseResponse) {
            loseResponse = false;
            throw Error('Assignment response lost');
          }
          return result;
        },
      }),
      qualify: async () => {},
      prepareSettings: async () => {
        if (scenario === 'stale before allocation') replaceParent();
        if (scenario === 'stale Symposium origin before allocation')
          f.native.events.hideSession('symposium-origin');
        return settings;
      },
    });
    const authority = {
      operatorConnectionId: 'reviewing-operator',
      authSessionId: f.actor.id,
      signal: f.native.signal.signal,
      assertCurrent: () => {},
    };
    const input = {
      ...([
        'existing adoption',
        'changed thinking adoption',
        'lost completed adoption',
        'partial adoption context',
        'adoption release',
      ].includes(scenario)
        ? { existingConversationId: f.native.first.receipt.sessionId }
        : {}),
      requestId: randomUUID(),
      title: 'Panel placement worker',
      prompt: 'Review the selected slice.',
      itemId: child.item.id,
      expectedRevision: items.read(child.item.id).revision,
      sourceSnapshotIds: [],
      artifactRefs: [],
      ...(scenario === 'sdk-owner-replacement'
        ? {
            itemId: 'studio',
            expectedRevision: items.read('studio').revision,
            replaceOwner: true as const,
            existingConversationId: targetId,
          }
        : {}),
    };
    await expect(
      host.propose(sourceSessionId, { ...input, expectedRevision: '0'.repeat(64) }, authority),
    ).rejects.toThrow(/revision/i);
    const proposal = await host.propose(sourceSessionId, input, authority);
    const edits = { title: input.title, prompt: input.prompt, configuration };
    let record = store.propose({
      ...edits,
      ...proposal,
      sourceSessionId,
      requestId: input.requestId,
      operatorId: 'user',
      originalInput: input,
    });
    const ordinary = {
      validate: vi.fn(),
      assertSpace: vi.fn(),
      start: vi.fn(),
      inspect: vi.fn(),
    };
    const service = new SessionLaunchService(store, ordinary, host);
    if (scenario.startsWith('sdk-')) {
      const controller = vi.spyOn(launchController, 'getSessionLaunches').mockReturnValue({
        launches: service,
        telos: host,
        changed: vi.fn(),
        defaults: { get: () => ({ configuration }) } as never,
      });
      const registry = new SessionRegistry();
      registry.register('sdk-lead', {
        sessionId: sourceSessionId,
        mode: 'agent',
        sessionAllowList: new Set(),
        abortController: new AbortController(),
        transport: { isOpen: () => true, send: vi.fn() },
      });
      const session = registry.get('sdk-lead')!;
      const unbind = bindAgentLibraryTransport('sdk-lead', {
        id: f.actor.id,
        expiresAt: Date.now() + 60_000,
      });
      bindAgentToolSelection(
        session,
        scenario === 'sdk-explicit'
          ? ({
              tools: [{ id: 'mitzo:TelosCreateSession', version: 1 }],
            } as never)
          : undefined,
        'claude-sdk',
      );
      const server = createCredentialSdkServer(() => sourceSessionId, session, registry, {
        profilesOnly: true,
        connectionBoundary: 'sdk-callback',
        assertCurrent: async (signal) => signal.throwIfAborted(),
        assertCurrentSync: (signal) => signal.throwIfAborted(),
      });
      const client = new Client({ name: 'synthetic-claude', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(a);
      await client.connect(b);
      try {
        // Use a fresh request to reach the actual canonical proposal handler,
        // then recover it with unchanged input before any reviewed allocation.
        const sdkInput = { ...input, requestId: randomUUID() };
        for (let i = 0; i < 2; i++) {
          const result = await client.callTool({ name: 'TelosCreateSession', arguments: sdkInput });
          expect(result.isError).toBe(false);
          const receipt = JSON.parse((result.content as Array<{ text: string }>)[0].text);
          expect(receipt).toMatchObject({
            state: 'pending',
            childSessionId: null,
            telos: { itemId: input.itemId },
          });
          expect(store.forRequest(sourceSessionId, 'user', sdkInput.requestId)?.proposalId).toBe(
            receipt.proposalId,
          );
          record = store.get(receipt.proposalId, 'user');
        }
        expect(f.native.events.getOrdinaryInitialCommandId(sourceSessionId)).toBeUndefined();
      } finally {
        await client.close();
        await server.instance.close();
        unbind();
        registry.dispose();
        controller.mockRestore();
      }
    }
    const before = f.native.events.listSessions().length;
    const hiddenOriginReservation =
      scenario === 'stale Symposium origin before allocation'
        ? vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace')
        : undefined;
    if (scenario === 'stale after reservation') {
      const reserve = f.native.workspaces.reserveOrdinaryWorkspace.bind(f.native.workspaces);
      vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace').mockImplementation(
        async (input) => {
          const reserved = await reserve(input);
          replaceParent();
          return reserved;
        },
      );
    }
    if (scenario === 'safe release')
      vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace').mockRejectedValue(
        Error('allocation unavailable'),
      );
    if (scenario === 'partial adoption context') {
      const append = f.native.events.append.bind(f.native.events);
      let fail = true;
      vi.spyOn(f.native.events, 'append').mockImplementation((...args) => {
        if (args[1] === 'contributor_guidance' && fail) {
          fail = false;
          throw Error('Partial context storage failure');
        }
        return append(...args);
      });
    }
    const uncertain = await service.approve(record.proposalId, 'user', edits, 1, authority);
    expect(uncertain.state).toBe('uncertain');
    if (scenario === 'sdk-owner-replacement') {
      expect(f.native.events.listSessions()).toHaveLength(before);
      expect(await service.refresh(record.proposalId, 'user', authority)).toMatchObject({
        state: 'assigned',
        childSessionId: targetId,
      });
      expect(f.work.sessionCreationScope(targetId, child.item.id).parentAssignmentRevision).toBe(2);
      expect(ordinary.start).not.toHaveBeenCalled();
      expect(f.native.first.launch).not.toHaveBeenCalled();
      return;
    }
    if (scenario === 'lost completed adoption')
      f.native.events.upsertSession({
        sessionId: f.native.first.receipt.sessionId,
        selectedModel: 'user-choice-after-adoption',
      });
    if (scenario === 'safe release' || scenario === 'adoption release') {
      if (scenario === 'adoption release')
        items.update(
          {
            itemId: child.item.id,
            requestId: randomUUID(),
            expectedRevision: items.read(child.item.id).revision,
            note: 'Work changed during retirement',
          },
          sourceSessionId,
        );
      vi.spyOn(store, 'markReleased').mockImplementationOnce(() => {
        throw Error('Lost release response');
      });
      await expect(
        service.release(record.proposalId, 'user', uncertain.revision, authority),
      ).rejects.toThrow(/Release/);
      if (scenario === 'adoption release')
        f.native.events.upsertSession({
          sessionId: f.native.first.receipt.sessionId,
          selectedModel: 'user-changed-after-release',
        });
      const released = await service.refresh(record.proposalId, 'user', authority);
      expect(released.state).toBe('cancelled');
      expect(f.work.ordinaryRoleSetupForHost(record.proposalId, f.actor)?.released).toBe(true);
      expect(f.native.events.listSessions()).toHaveLength(before);
      expect(
        f.native.events.contextTransitions.observe(f.native.first.receipt.sessionId).held,
      ).toBe(false);
      expect((await service.refresh(record.proposalId, 'user', authority)).state).toBe('cancelled');
      return;
    }
    if (scenario === 'partial adoption context')
      items.update(
        {
          itemId: child.item.id,
          requestId: randomUUID(),
          expectedRevision: items.read(child.item.id).revision,
          note: 'Work changed after partial context',
        },
        sourceSessionId,
      );
    if (scenario.startsWith('stale')) {
      // Hiding the existing Symposium removes one visible row; it must not allocate a child.
      expect(f.native.events.listSessions()).toHaveLength(
        before - (hiddenOriginReservation ? 1 : 0),
      );
      if (hiddenOriginReservation) expect(hiddenOriginReservation).not.toHaveBeenCalled();
      expect(f.work.read(child.item.id, f.actor).assignments).toHaveLength(0);
      expect(f.native.first.launch).not.toHaveBeenCalled();
      expect(ordinary.start).not.toHaveBeenCalled();
      const refresh = await service.refresh(record.proposalId, 'user', authority);
      expect(refresh.state).toBe('uncertain');
      expect(refresh.error).toContain(record.proposalId);
      if (scenario === 'stale after reservation') {
        await expect(
          service.release(record.proposalId, 'user', uncertain.revision, authority),
        ).rejects.toThrow(/Release/);
        const setup = store.get(record.proposalId, 'user').telosSetup!;
        expect(() =>
          f.work.prepareOrdinaryRoleSetup(
            { ...setup.input, requestId: 'unsafe-replacement' },
            f.actor,
          ),
        ).toThrow(record.proposalId);
      }
      return;
    }
    const recovered = await service.refresh(record.proposalId, 'user', authority);
    expect(recovered.state, recovered.error ?? undefined).toBe('assigned');
    expect(recovered.telos?.role).toBe(scenario === 'feature lead recovery' ? 'lead' : 'worker');
    expect(recovered.childSessionId).not.toBe(sourceSessionId);
    expect(f.native.events.listSessions()).toHaveLength(
      before +
        ([
          'existing adoption',
          'changed thinking adoption',
          'lost completed adoption',
          'partial adoption context',
        ].includes(scenario)
          ? 0
          : 1),
    );
    if (scenario === 'existing adoption')
      expect(recovered.childSessionId).toBe(f.native.first.receipt.sessionId);
    if (scenario === 'existing adoption')
      expect(f.native.events.contextTransitions.observe(recovered.childSessionId!).held).toBe(
        false,
      );
    expect(f.work.read(child.item.id, f.actor).assignments[0].conversation.conversationId).toBe(
      recovered.childSessionId,
    );
    if (scenario === 'Symposium origin recovery')
      expect(
        f.work.read(child.item.id, f.actor).links.find((link) => link.role === 'origin')
          ?.availability,
      ).toBe('available');
    expect(f.native.events.getOrdinaryInitialCommandId(recovered.childSessionId!)).toBe(
      scenario === 'changed thinking adoption' ? 'before-settings-change' : undefined,
    );
    if (scenario === 'changed thinking adoption') {
      expect(recovered.childSessionId).toBe(targetId);
      expect(store.get(record.proposalId, 'user').telosSetup?.input.settings).toEqual(settings);
      expect(f.native.events.contextTransitions.observe(targetId).held).toBe(false);
    }
    expect(f.native.first.launch).not.toHaveBeenCalled();
    expect(ordinary.start).not.toHaveBeenCalled();
    expect(await service.refresh(record.proposalId, 'user', authority)).toEqual(recovered);
  },
);
it('takes a newly created standalone feature through independent lead and slice worker setup', async () => {
  const f = await fixture();
  const items = new TelosItemStore(f.canonical.dbPath);
  cleanup.push(() => items.close());
  const brief = {
    requestId: 'first-use-feature',
    summary: 'Deliver the acoustic plan',
    intent: 'A useful plan',
    rationale: 'Make the studio usable',
    acceptanceCriteria: ['Plan reviewed'],
    note: 'Reviewed first-use feature',
  };
  const feature = items.createFeatureGuarded(brief, 'planning', () => {});
  const slice = items.createChildGuarded(
    {
      ...brief,
      requestId: 'first-use-slice',
      parentId: feature.item.id,
      expectedParentRevision: feature.item.revision,
    },
    'planning',
    () => {},
    () => items.assertLifecycleActive(feature.item.id),
  );
  const conversations: string[] = [];
  for (const [itemId, role] of [
    [feature.item.id, 'lead'],
    [slice.item.id, 'worker'],
  ] as const) {
    const contextSelection = reviewTelosWorkRoleContext({
      work: f.work,
      artifacts: f.canonical.artifacts,
      actor: f.actor,
      itemId,
      role,
      selectedSourceSnapshotIds: [],
      selectedArtifactRefs: [],
    });
    const input = {
      version: 2 as const,
      itemId,
      role,
      requestId: randomUUID(),
      expectedRevision: contextSelection.brief.revision,
      expectedAssignmentRevision: 0,
      contextSelection,
      settings: f.input.settings,
    };
    const owner = f.createOwner(input);
    const receipt = await owner.setup(f.actor, input, f.native.signal.signal);
    const id = receipt.work.assignments.find((a) => a.role === role)!.conversation.conversationId;
    conversations.push(id);
    expect(f.native.events.getSession(id)?.ordinaryWorkspaceId).toBeTruthy();
    expect(f.native.events.getOrdinaryInitialCommandId(id)).toBeUndefined();
    expect(await owner.setup(f.actor, input, f.native.signal.signal)).toEqual(receipt);
  }
  expect(new Set(conversations).size).toBe(2);
  expect(f.native.first.launch).not.toHaveBeenCalled();
  expect(f.native.forbidden).not.toHaveBeenCalled();
});
it.each(['advisor', 'lead', 'worker'] as const)(
  'silently creates a %s for canonical home-studio work through non-Git ordinary owners',
  async (role) => {
    const f = await fixture(role),
      before = f.native.events.listSessions().length;
    const receipt = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
    const linked = receipt.work.links.find((link) => link.role === role)!;
    expect(linked.conversation.namespace).toBe('mitzo');
    const id = linked.conversation.conversationId;
    expect(f.native.events.listSessions()).toHaveLength(before + 1);
    const session = f.native.events.getSession(id);
    expect(session?.ordinaryWorkspaceId).toBeTruthy();
    expect(session?.repositoryWorkspaceId).toBeUndefined();
    expect(f.native.workspaces.getOrdinaryWorkspaceForConversation(id)?.state).toBe('reserved');
    expect(f.native.events.getOrdinaryInitialCommandId(id)).toBeUndefined();
    expect(f.native.first.launch).not.toHaveBeenCalled();
    expect(f.native.forbidden).not.toHaveBeenCalled();
    expect(await f.owner.setup(f.actor, f.input, f.native.signal.signal)).toEqual(receipt);
    expect(f.native.events.listSessions()).toHaveLength(before + 1);
  },
);
it('rejects an unsupported Git operation before role/allocation intent, session, task or command effects', async () => {
  const f = await fixture(),
    before = f.native.events.listSessions().length;
  f.unsupported();
  const reserve = vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace');
  await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow(
    'Required capability is unsupported by an ordinary non-Git workspace',
  );
  expect(reserve).not.toHaveBeenCalled();
  expect(f.native.events.listSessions()).toHaveLength(before);
  expect(f.db.prepare('SELECT count(*) AS n FROM telos_work_role_setups').get()).toEqual({ n: 0 });
  expect(
    f.native.events.getOrdinaryInitialCommandId(f.native.first.receipt.sessionId),
  ).toBeUndefined();
  expect(f.native.first.launch).not.toHaveBeenCalled();
  expect(f.native.forbidden).not.toHaveBeenCalled();
});

it('refuses a committed V2 receipt when its original ordinary session has become hidden', async () => {
  const f = await fixture();
  const receipt = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
  const conversationId = receipt.work.links.find((link) => link.role === 'lead')!.conversation
    .conversationId;
  f.native.events.hideSession(conversationId);
  expect(f.native.events.getSession(conversationId)?.isHidden).toBe(true);
  await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow();
  expect(f.db.prepare('SELECT count(*) AS n FROM telos_work_role_setups').get()).toEqual({ n: 1 });
});

it('recovers a V2 allocation interrupted after reservation across canonical owner restart without another workspace or session', async () => {
  const f = await fixture(),
    before = f.native.events.listSessions().length;
  const reserve = vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace');
  vi.spyOn(f.native.events, 'prepareOrdinaryWorkspaceSession').mockImplementationOnce(() => {
    throw Error('Injected before session receipt');
  });
  await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow(
    'Injected before session receipt',
  );
  expect(reserve).toHaveBeenCalledOnce();
  const original = await reserve.mock.results[0].value;
  expect(f.native.events.getSession(original.conversationId)).toBeNull();
  const intent = f.work.prepareOrdinaryRoleSetup(f.input, f.actor).setup;
  f.restart();
  const receipt = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
  expect(receipt.work.links.find((link) => link.role === 'lead')?.conversation.conversationId).toBe(
    original.conversationId,
  );
  expect(f.work.prepareOrdinaryRoleSetup(f.input, f.actor).setup).toEqual(intent);
  expect(await reserve.mock.results[1].value).toEqual(original);
  expect(f.native.events.listSessions()).toHaveLength(before + 1);
  expect(f.native.events.getSession(original.conversationId)?.ordinaryWorkspaceId).toBe(
    original.id,
  );
  expect(f.native.first.launch).not.toHaveBeenCalled();
});
it('concurrent V2 role requests resolve to the same original ordinary workspace and chat', async () => {
  const f = await fixture(),
    before = f.native.events.listSessions().length;
  const receipts = await Promise.all([
    f.owner.setup(f.actor, f.input, f.native.signal.signal),
    f.owner.setup(f.actor, f.input, f.native.signal.signal),
  ]);
  expect(receipts[1]).toEqual(receipts[0]);
  expect(f.native.events.listSessions()).toHaveLength(before + 1);
  expect(f.db.prepare('SELECT count(*) AS n FROM telos_work_role_setups').get()).toEqual({ n: 1 });
  expect(f.native.first.launch).not.toHaveBeenCalled();
  expect(f.native.forbidden).not.toHaveBeenCalled();
});

it.each(['unavailable', null])(
  'rejects unsupported thinking %s through real account authority before V2 role intent or ordinary allocation',
  async (thinking) => {
    const f = await fixture(),
      before = f.native.events.listSessions().length;
    f.input.settings.selection.thinking = thinking;
    const reserve = vi.spyOn(f.native.workspaces, 'reserveOrdinaryWorkspace');
    const outcome = await f.owner.setup(f.actor, f.input, f.native.signal.signal).then(
      () => 'accepted',
      () => 'rejected',
    );
    expect({
      outcome,
      roleIntents: f.db.prepare('SELECT count(*) AS n FROM telos_work_role_setups').get(),
      reservations: reserve.mock.calls.length,
      newSessions: f.native.events.listSessions().length - before,
      nativeLaunches: f.native.first.launch.mock.calls.length,
      originalCommand: f.native.events.getOrdinaryInitialCommandId(
        f.native.first.receipt.sessionId,
      ),
    }).toEqual({
      outcome: 'rejected',
      roleIntents: { n: 0 },
      reservations: 0,
      newSessions: 0,
      nativeLaunches: 0,
      originalCommand: undefined,
    });
  },
);

it.each(['unavailable', null])(
  'rejects unsupported thinking %s at direct ordinary reservation before allocation journal effects',
  async (thinking) => {
    const f = await fixture(),
      before = f.native.events.listSessions().length;
    const db = new Database(join(f.native.root, 'workspace-owner', 'workspaces.db'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const initial = db
        .prepare('SELECT count(*) AS n FROM ordinary_preparation_allocations')
        .get();
      const settings = {
        ...structuredClone(f.input.settings),
        selection: { ...f.input.settings.selection, thinking },
      };
      await expect(
        f.native.workspaces.reserveOrdinaryWorkspace({
          preparationId: settings.workspace.preparationId,
          allocationOperationId: randomUUID(),
          binding: f.native.binding,
          settings,
          agentProfile: f.native.first.reserved.agentProfile,
          taskRoot: f.native.taskRoot,
          signal: f.native.signal.signal,
        }),
      ).rejects.toThrow();
      expect(
        db.prepare('SELECT count(*) AS n FROM ordinary_preparation_allocations').get(),
      ).toEqual(initial);
      expect(f.native.events.listSessions()).toHaveLength(before);
      expect(f.db.prepare('SELECT count(*) AS n FROM telos_work_role_setups').get()).toEqual({
        n: 0,
      });
      expect(f.native.first.launch).not.toHaveBeenCalled();
      expect(f.native.forbidden).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  },
);

it.each([
  'claiming',
  'replaced-directory',
  'symlink-directory',
  'replaced-root',
  'symlink-root',
] as const)(
  'refuses committed role replay with %s while retaining original allocation',
  async (damage) => {
    const f = await fixture();
    const original = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
    const conversationId = original.work.links.find((link) => link.role === 'lead')!.conversation
      .conversationId;
    const record = f.native.workspaces.getOrdinaryWorkspaceForConversation(conversationId)!;
    const sessions = f.native.events.listSessions().length;
    if (damage === 'claiming') {
      const db = new Database(join(f.native.root, 'workspace-owner', 'workspaces.db'));
      try {
        db.prepare('UPDATE ordinary_workspaces SET record=? WHERE id=?').run(
          JSON.stringify({ ...record, state: 'claiming' }),
          record.id,
        );
      } finally {
        db.close();
      }
    } else if (damage.endsWith('directory')) {
      await f.native.workspaces.claimOrdinaryWorkspace({
        id: record.id,
        conversationId,
        binding: f.native.binding,
        taskRoot: f.native.taskRoot,
        signal: f.native.signal.signal,
      });
      renameSync(record.directory, record.directory + '-retained');
      if (damage === 'replaced-directory') mkdirSync(record.directory, { mode: 0o700 });
      else symlinkSync(record.directory + '-retained', record.directory);
    } else {
      renameSync(f.native.taskRoot, f.native.taskRoot + '-retained');
      if (damage === 'replaced-root') mkdirSync(f.native.taskRoot, { mode: 0o700 });
      else symlinkSync(f.native.taskRoot + '-retained', f.native.taskRoot);
    }
    await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow();
    expect(f.native.events.listSessions()).toHaveLength(sessions);
    expect(f.native.workspaces.getOrdinaryWorkspaceForConversation(conversationId)?.id).toBe(
      record.id,
    );
    expect(f.native.first.launch).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT count(*) AS n FROM telos_work_role_setups').get()).toEqual({
      n: 1,
    });
  },
);

it('replays the same claimed role workspace while preserving legitimate files', async () => {
  const f = await fixture();
  const original = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
  const conversationId = original.work.links.find((link) => link.role === 'lead')!.conversation
    .conversationId;
  const record = f.native.workspaces.getOrdinaryWorkspaceForConversation(conversationId)!;
  await f.native.workspaces.claimOrdinaryWorkspace({
    id: record.id,
    conversationId,
    binding: f.native.binding,
    taskRoot: f.native.taskRoot,
    signal: f.native.signal.signal,
  });
  const file = join(record.directory, 'retained-plan.txt');
  writeFileSync(file, 'Studio plan');
  const identity = statSync(record.directory).ino;
  expect(await f.owner.setup(f.actor, f.input, f.native.signal.signal)).toEqual(original);
  expect(statSync(record.directory).ino).toBe(identity);
  expect(readFileSync(file, 'utf8')).toBe('Studio plan');
});
it.each(['abort', 'revoke'] as const)(
  'rechecks role authority after custody readiness: %s',
  async (change) => {
    const f = await fixture();
    const original = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
    const conversationId = original.work.links.find((link) => link.role === 'lead')!.conversation
      .conversationId;
    const before = f.native.events.listSessions().length;
    const revalidate = f.native.workspaces.revalidateOrdinaryWorkspace.bind(f.native.workspaces);
    vi.spyOn(f.native.workspaces, 'revalidateOrdinaryWorkspace').mockImplementationOnce(
      async (input) => {
        const result = await revalidate(input);
        if (change === 'abort') f.native.signal.abort();
        else revokeAuthSession(f.native.auth);
        return result;
      },
    );
    await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow();
    expect(f.native.events.listSessions()).toHaveLength(before);
    expect(f.native.workspaces.getOrdinaryWorkspaceForConversation(conversationId)).toBeDefined();
  },
);

it.each(['unchanged', 'replaced-root'] as const)(
  'recovers a lost committed preparation response only with %s original custody',
  async (damage) => {
    const f = await fixture();
    const before = f.native.events.listSessions().length;
    const prepare = f.native.events.prepareOrdinaryWorkspaceSession.bind(f.native.events);
    vi.spyOn(f.native.events, 'prepareOrdinaryWorkspaceSession').mockImplementationOnce(
      (...args) => {
        prepare(...args);
        throw Error('Injected lost committed preparation response');
      },
    );
    await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow(
      'Injected lost committed preparation response',
    );
    const intent = f.work.prepareOrdinaryRoleSetup(f.input, f.actor);
    expect(intent.receipt).toBeNull();
    const preparation = f.native.events.getOrdinaryWorkspaceSessionPreparation(
      intent.setup.allocationOperationId,
    )!;
    expect(preparation).toBeTruthy();
    const original = f.native.workspaces.getOrdinaryWorkspaceForConversation(
      preparation.sessionId,
    )!;
    expect(f.native.events.listSessions()).toHaveLength(before + 1);
    if (damage === 'replaced-root') {
      renameSync(f.native.taskRoot, f.native.taskRoot + '-retained');
      mkdirSync(f.native.taskRoot, { mode: 0o700 });
    }
    f.restart();
    if (damage === 'replaced-root') {
      await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow();
      expect(f.work.prepareOrdinaryRoleSetup(f.input, f.actor).receipt).toBeNull();
      expect(
        f.native.events
          .getSessionEvents(preparation.sessionId)
          .filter((event) => event.type === 'telos_work_role_context'),
      ).toEqual([]);
    } else {
      const recovered = await f.owner.setup(f.actor, f.input, f.native.signal.signal);
      expect(
        recovered.work.links.find((link) => link.role === 'lead')?.conversation.conversationId,
      ).toBe(preparation.sessionId);
    }
    expect(f.native.events.listSessions()).toHaveLength(before + 1);
    expect(f.native.workspaces.getOrdinaryWorkspaceForConversation(preparation.sessionId)?.id).toBe(
      original.id,
    );
    expect(f.native.first.launch).not.toHaveBeenCalled();
    expect(f.native.forbidden).not.toHaveBeenCalled();
  },
);

it.each(['before-context', 'before-commit'] as const)(
  'refuses recovered role custody changed %s after the asynchronous retained check',
  async (phase) => {
    const f = await fixture();
    const prepare = f.native.events.prepareOrdinaryWorkspaceSession.bind(f.native.events);
    vi.spyOn(f.native.events, 'prepareOrdinaryWorkspaceSession').mockImplementationOnce(
      (...args) => {
        prepare(...args);
        throw Error('Injected lost committed preparation response');
      },
    );
    await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow(
      'Injected lost committed preparation response',
    );
    const intent = f.work.prepareOrdinaryRoleSetup(f.input, f.actor);
    const preparation = f.native.events.getOrdinaryWorkspaceSessionPreparation(
      intent.setup.allocationOperationId,
    )!;
    let replaced = false;
    const replaceAfterCheck = () => {
      queueMicrotask(() => {
        if (replaced) return;
        replaced = true;
        renameSync(f.native.taskRoot, f.native.taskRoot + '-retained');
        mkdirSync(f.native.taskRoot, { mode: 0o700 });
      });
    };
    if (phase === 'before-context') {
      const settings = f.native.events.getOrdinaryWorkspaceConversationSettings.bind(
        f.native.events,
      );
      vi.spyOn(f.native.events, 'getOrdinaryWorkspaceConversationSettings').mockImplementationOnce(
        (...args) => {
          const original = settings(...args);
          replaceAfterCheck();
          return original;
        },
      );
    } else {
      const append = f.native.events.append.bind(f.native.events);
      vi.spyOn(f.native.events, 'append').mockImplementation((...args) => {
        const result = append(...args);
        if (args[1] === 'telos_work_role_context') replaceAfterCheck();
        return result;
      });
    }
    f.restart();
    await expect(f.owner.setup(f.actor, f.input, f.native.signal.signal)).rejects.toThrow();
    expect(replaced).toBe(true);
    expect(f.work.prepareOrdinaryRoleSetup(f.input, f.actor).receipt).toBeNull();
    expect(
      f.native.events
        .getSessionEvents(preparation.sessionId)
        .filter((event) => event.type === 'telos_work_role_context'),
    ).toHaveLength(phase === 'before-context' ? 0 : 1);
    expect(f.native.first.launch).not.toHaveBeenCalled();
    expect(f.native.forbidden).not.toHaveBeenCalled();
  },
);
