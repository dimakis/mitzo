import { afterEach, expect, it, vi } from 'vitest';
import { workerTurnSettled } from '../seat-rotation.js';
import { observeSeatTerm } from '../seat-rotation-runtime.js';
import { EventStore } from '../event-store.js';
import type { OrdinaryLocalCommandAdmission } from '../../packages/protocol/src/ordinary-local-admission.js';
import { OrdinaryLocalVertexCommandOwner } from '../ordinary-local-vertex-command-owner.js';
import type { OrdinaryTurnLifecycle } from '../ordinary-turn-lifecycle.js';
import {
  OrdinarySdkTurnEvidence,
  readOrdinarySdkTurnDiagnostic,
} from '../ordinary-sdk-turn-evidence.js';
import { randomUUID } from 'node:crypto';
import { replayEventsToMessages } from '../conversation-transcript.js';
import type { OrdinarySdkCommandToolAuthority } from '../ordinary-local-vertex-sdk-query.js';
import { createSessionEventCache } from '../session-event-cache.js';
import {
  ordinarySdkRetryCommandId,
  readOwnedVertexQueue,
  readOwnedVertexQueueOverview,
  readOwnedVertexRetrySource,
} from '../ordinary-local-vertex-queue.js';
const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));
const binding = {
  version: 2 as const,
  account: {
    accountId: 'vertex',
    provider: 'anthropic-vertex' as const,
    profileRevision: 'exact-profile',
  },
  harness: { implementation: 'claude-sdk' as const },
  execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'exact-target' },
};
const meta = {
  sessionId: 'session',
  repositoryWorkspaceId: 'workspace',
  cwd: '/fixture',
  accountBinding: { ...binding.account, accountLabel: 'Vertex', model: 'first' },
};
const command = (id: string, model = 'first') => ({
  clientMsgId: id,
  requestFingerprint: `exact-${id}`,
  payload: { text: id },
  selection: {
    version: 1 as const,
    agent: { profileId: 'published', revision: 1 },
    context: { source: 'none' as const, revision: null },
    permission: { mode: 'ask' as const, revision: 0 },
    model,
    thinking: model === 'first' ? null : 'enabled',
  },
});
function setup(
  turnLifecycle?: OrdinaryTurnLifecycle,
  recordEvidence = false,
  publish?: (event: Record<string, unknown>) => void,
) {
  const store = new EventStore(':memory:');
  stores.push(store);
  store.admitOrdinaryLocalVertexCommand(meta, binding, command('first'));
  const calls: string[] = [];
  const assertCurrent = vi.fn();
  const assertCurrentSync = vi.fn();
  const query = {
    bindCommandToolAuthority: undefined as
      ((authority: OrdinarySdkCommandToolAuthority) => void) | undefined,
    applySettings: undefined as
      ((selection: OrdinaryLocalCommandAdmission['selection']) => Promise<void>) | undefined,
    setModel: vi.fn(async (model: string) => {
      calls.push(`model:${model}`);
    }),
    setMaxThinkingTokens: vi.fn(async (tokens: number | null) => {
      calls.push(`thinking:${tokens}`);
    }),
    push: vi.fn(
      async (
        id: string,
        _admission: Readonly<OrdinaryLocalCommandAdmission>,
        _payload: Readonly<Record<string, unknown>>,
      ) => {
        calls.push(`push:${id}`);
      },
    ),
    abort: vi.fn(),
  };
  const owners = {
    store,
    sessionId: 'session',
    assertCurrent,
    assertCurrentSync,
    turnLifecycle: () => turnLifecycle,
    turnEvidence: recordEvidence
      ? new OrdinarySdkTurnEvidence(store, 'session', 'sdk-thread')
      : undefined,
    publish,
    ownsClaim: (id: string) =>
      store.getOrdinaryLocalVertexCommandAdmission(id)?.state === 'consumed',
    query,
    settings: (selection: OrdinaryLocalCommandAdmission['selection']) => ({
      model: selection.model,
      thinkingTokens: selection.thinking === null ? null : 10000,
    }),
  };
  const owner = new OrdinaryLocalVertexCommandOwner(owners);
  return {
    store,
    owner,
    calls,
    query,
    assertCurrent,
    assertCurrentSync,
    restart: () => new OrdinaryLocalVertexCommandOwner(owners),
  };
}
it('binds an immutable ceiling to the released input and never lends it to a queued successor', async () => {
  const f = setup();
  f.store.admitWithOrdinarySkillContext(
    'session',
    'first',
    { text: 'first', prompt: 'Instructions', allowedTools: ['Read', 'Agent'] },
    () => {},
  );
  const authorities: OrdinarySdkCommandToolAuthority[] = [];
  f.query.bindCommandToolAuthority = (authority) => {
    authorities.push(authority);
  };
  await f.owner.enqueue('first');
  const first = authorities[0];
  expect(first?.commandId).toBe('first');
  expect(() => first.checkTool('Read')).toThrow(/input|command/);
  f.owner.assertInputCurrent('first');
  expect(first.checkTool('Read')).toBe('allow');
  expect(first.checkTool('Write')).toBe('deny');
  expect(first.checkTool('Agent')).toBe('deny');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  expect(authorities).toHaveLength(1);
  expect(first.checkTool('Write')).toBe('deny');
  f.owner.inputObserved('first-input');
  await f.owner.resultObserved('first-input');
  expect(authorities).toHaveLength(2);
  expect(() => first.checkTool('Read')).toThrow(/command/);
  f.owner.assertInputCurrent('second');
  expect(authorities[1].checkTool('Write')).toBe('allow');
});
it('holds concurrently enqueued work until the preceding completion is delivered', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.owner.inputObserved('first-input');
  await f.owner.resultObserved('first-input', false, { dispatchSuccessor: false });
  expect(f.store.getOrdinaryProviderTurnTerminal('session', 'first')).toBe('completed');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
  await f.owner.dispatchQueued();
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
});
it('refuses a restricted input before execution admission if its query cannot bind the ceiling', async () => {
  const f = setup();
  f.store.admitWithOrdinarySkillContext(
    'session',
    'first',
    { text: 'first', prompt: 'Instructions', allowedTools: [] },
    () => {},
  );
  await expect(f.owner.enqueue('first')).rejects.toThrow(/ceiling.*unavailable/);
  expect(f.store.getExecutionAdmission('session', 'first')).toBeUndefined();
  expect(f.query.push).not.toHaveBeenCalled();
});
it.each(['authority', 'stopping', 'context'] as const)(
  'rechecks %s revocation for the original command at every tool call',
  async (kind) => {
    const f = setup();
    const context = { text: 'first', prompt: 'Instructions', allowedTools: ['Read'] };
    f.store.admitWithOrdinarySkillContext('session', 'first', context, () => {});
    let authority!: OrdinarySdkCommandToolAuthority;
    f.query.bindCommandToolAuthority = (next) => {
      authority = next;
    };
    await f.owner.enqueue('first');
    f.owner.assertInputCurrent('first');
    expect(authority.checkTool('Read')).toBe('allow');
    if (kind === 'authority')
      f.assertCurrentSync.mockImplementation(() => {
        throw Error('Runtime revoked');
      });
    else if (kind === 'stopping')
      f.store.transitionExecution(
        f.store.getExecutionAdmission('session', 'first')!.token,
        'STOPPING',
      );
    else
      f.store.append('session', 'ordinary_skill_context', {
        messageId: 'first',
        ...context,
        allowedTools: ['Write'],
      });
    expect(() => authority.checkTool('Read')).toThrow();
    expect(() => authority.checkTool('Write')).toThrow();
  },
);
it('restores a never-started FIFO ceiling into a fresh owner without replaying a completed command', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  await f.owner.complete('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('recovered'));
  f.store.admitWithOrdinarySkillContext(
    'session',
    'recovered',
    { text: 'recovered', prompt: 'Instructions', allowedTools: [] },
    () => {},
  );
  let authority!: OrdinarySdkCommandToolAuthority;
  f.query.bindCommandToolAuthority = (next) => {
    authority = next;
  };
  const recovered = f.restart();
  await recovered.enqueue('recovered');
  recovered.assertInputCurrent('recovered');
  expect(authority.checkTool('Read')).toBe('deny');
  await recovered.complete('recovered');
  expect(() => authority.checkTool('Read')).toThrow(/command/);
  await expect(recovered.enqueue('first')).rejects.toThrow(/replay/);
});
it('retries a positively cancelled preparation as a new exact intent without resetting its failed receipt', async () => {
  const f = setup();
  const controller = new AbortController();
  let release!: () => void;
  f.query.setModel.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const pending = f.owner.enqueue('first', controller.signal);
  const refused = expect(pending).rejects.toThrow('Explicit preparation deadline');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  controller.abort(Error('Explicit preparation deadline'));
  release();
  await refused;
  expect(f.query.push).not.toHaveBeenCalled();
  expect(f.query.abort).not.toHaveBeenCalled();
  const original = f.store.getSendCommand('first');
  expect(original?.error).toBe('Cancelled before SDK dispatch');
  expect(readOwnedVertexRetrySource(f.store, 'session')).toMatchObject({
    sourceCommandId: 'first',
    requiresConfirmation: false,
  });
  expect(() => f.store.withOrdinaryDerivedCommandContext('session', 'first', () => {})).toThrow(
    /source admission failed/i,
  );
  const childId = ordinarySdkRetryCommandId('first');
  f.store.withOrdinaryUnsentSdkRetryContext('session', 'first', (current) => {
    current();
    f.store.admitOrdinaryLocalVertexContinuation(meta, binding, {
      ...command(childId),
      payload: original!.payload,
    });
  });
  await f.owner.enqueue(childId, undefined, 'first');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual([childId]);
  expect(f.store.getSendCommand('first')).toEqual(original);
  expect(f.store.getOrdinaryLocalVertexCommandAdmission('first')?.state).toBe('consumed');
  await f.owner.complete(childId);
});

it('refuses generic failed pre-input evidence without the original cancellation or settled SDK result', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  const token = f.store.getExecutionAdmission('session', 'first')!.token;
  f.store.transitionExecution(token, 'TERMINAL', 'failed');
  f.store.failSendCommand('first', 'Unknown provider or tool outcome');
  expect(readOwnedVertexRetrySource(f.store, 'session')).toBeUndefined();
  expect(() => f.store.withOrdinaryUnsentSdkRetryContext('session', 'first', () => {})).toThrow(
    /proof unavailable/i,
  );
  expect(f.query.push).toHaveBeenCalledOnce();
});

it('renews only the exact active, not-yet-acknowledged SDK input at its final yield', async () => {
  const lifecycle = { beforeDispatch: vi.fn(), accepted: vi.fn(), terminal: vi.fn() };
  const f = setup(lifecycle, true);
  expect(() => f.owner.assertInputCurrent('first')).toThrow('input command identity');
  await f.owner.enqueue('first');
  expect(() => f.owner.assertInputCurrent('another')).toThrow('input command identity');
  f.owner.assertInputCurrent('first');
  expect(f.assertCurrentSync).toHaveBeenCalledOnce();
  expect(lifecycle.beforeDispatch).toHaveBeenCalledExactlyOnceWith('first');
  f.owner.inputObserved('exact-sdk-input');
  expect(() => f.owner.assertInputCurrent('first')).toThrow('input command identity');
});
it('refuses a source fence after queue insertion without yielding another command', async () => {
  const lifecycle = {
    beforeDispatch: vi.fn(() => {
      throw Error('Shared source revoked');
    }),
    accepted: vi.fn(),
    terminal: vi.fn(),
  };
  const f = setup(lifecycle);
  await f.owner.enqueue('first');
  expect(() => f.owner.assertInputCurrent('first')).toThrow('Shared source revoked');
  expect(f.owner.activeCommandId()).toBe('first');
  expect(f.query.push).toHaveBeenCalledOnce();
  expect(f.store.getOrdinaryProviderTurnTerminal('session', 'first')).toBeUndefined();
});
it('offers a peer steering target only after the original SDK input is acknowledged', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  expect(f.owner.peerTurnTarget()).toBeUndefined();
  f.owner.inputObserved('original-input');
  expect(f.owner.peerTurnTarget()).toBe('first');
  await f.owner.resultObserved('original-input');
  expect(f.owner.peerTurnTarget()).toBeUndefined();
});
it('coalesces concurrent Continue requests without aborting the newly running command', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  f.store.transitionExecution(f.store.getExecutionAdmission('session', 'first')!.token, 'STOPPING');
  await f.owner.complete('first');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
  await expect(Promise.all([f.owner.resumeQueue(), f.owner.resumeQueue()])).resolves.toEqual([
    undefined,
    undefined,
  ]);
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  expect(f.query.abort).not.toHaveBeenCalled();
});
it('cancels a stopped input before its final SDK yield and keeps successors paused', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  await f.owner.stop(randomUUID());
  expect(f.owner.assertInputCurrent('first')).toBe(false);
  expect(f.store.getSession('session')).toMatchObject({
    executionPhase: 'TERMINAL',
    executionTerminalReason: 'stopped',
  });
  expect(f.store.getOrdinarySdkTurnEvents('session', 'first')).toEqual([]);
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
  expect(f.store.hasOnlyCancelledOrdinarySdkInputs('session')).toBe(true);
  await f.owner.resumeQueue();
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  expect(f.store.hasOnlyCancelledOrdinarySdkInputs('session')).toBe(false);
  await f.owner.stop(randomUUID());
  expect(f.owner.assertInputCurrent('second')).toBe(false);
  expect(f.store.hasOnlyCancelledOrdinarySdkInputs('session')).toBe(true);
  // A generation without a correlated cancellation receipt invalidates the proof.
  const uncorrelated = f.store.beginExecution('session').token;
  f.store.transitionExecution(uncorrelated, 'TERMINAL', 'stopped');
  expect(f.store.hasOnlyCancelledOrdinarySdkInputs('session')).toBe(false);
  expect(f.query.abort).not.toHaveBeenCalled();
});
it('cancels Stop during settings preparation without pushing input or dispatching successors', async () => {
  const f = setup(undefined, true);
  let release!: () => void;
  f.query.setModel.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const first = f.owner.enqueue('first');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await f.owner.stop(randomUUID());
  release();
  await first;
  expect(f.query.push).not.toHaveBeenCalled();
  expect(f.query.abort).not.toHaveBeenCalled();
  expect(f.store.getSession('session')).toMatchObject({
    executionPhase: 'TERMINAL',
    executionTerminalReason: 'stopped',
  });
});
it.each(['push', 'post-push-fence'] as const)(
  'preserves every FIFO successor when a stopped pre-input command is cancelled during %s',
  async (phase) => {
    const f = setup(undefined, true);
    await f.owner.enqueue('first');
    f.owner.assertInputCurrent('first');
    f.owner.inputObserved('first-input');
    for (const id of ['second', 'third', 'fourth']) {
      f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command(id));
      await f.owner.enqueue(id);
      f.store.claimOrdinaryLocalVertexCommandDispatch(id);
      f.store.completeOrdinaryLocalVertexCommand(id);
    }
    let release!: () => void;
    let waiting = false;
    const pendingFence = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wait = () => {
      waiting = true;
      return pendingFence;
    };
    f.query.push.mockImplementationOnce(async (id) => {
      f.calls.push(`push:${id}`);
      if (phase === 'push') await wait();
      else f.assertCurrent.mockImplementationOnce(wait);
    });
    const completed = f.owner.resultObserved('first-input');
    await vi.waitFor(() => expect(waiting).toBe(true));
    expect(f.owner.activeCommandId()).toBe('second');
    await f.owner.stop(randomUUID());
    expect(f.owner.assertInputCurrent('second')).toBe(false);
    expect(f.store.getSendCommand('second')?.error).toBe('Cancelled before SDK dispatch');
    expect(f.store.getOrdinarySdkTurnEvents('session', 'second')).toEqual([]);
    const continuing = f.owner.resumeQueue();
    release();
    await completed;
    await continuing;
    expect(f.store.getSendCommand('second')?.error).toBe('Cancelled before SDK dispatch');
    expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'third']);
    f.owner.assertInputCurrent('third');
    f.owner.inputObserved('third-input');
    await f.owner.resultObserved('third-input');
    expect(f.query.push.mock.calls.map(([id]) => id)).toEqual([
      'first',
      'second',
      'third',
      'fourth',
    ]);
    f.owner.assertInputCurrent('fourth');
    f.owner.inputObserved('fourth-input');
    await f.owner.resultObserved('fourth-input');
    expect(f.owner.activeCommandId()).toBeUndefined();
    expect(f.query.abort).not.toHaveBeenCalled();
  },
);
it('retains Stop while a result is settling even without a native interrupt target', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.owner.assertInputCurrent('first');
  f.owner.inputObserved('input');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  let release!: () => void;
  f.assertCurrent.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const result = f.owner.resultObserved('input');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await f.owner.stop(randomUUID());
  expect(f.store.getSession('session')?.executionPhase).toBe('STOPPING');
  // A repeated Stop (or the bound) while this result settles must not close
  // the query: the in-flight settlement already ends the turn as stopped.
  expect(f.owner.escalateStop()).toBeUndefined();
  expect(f.query.abort).not.toHaveBeenCalled();
  release();
  await result;
  expect(f.store.getSession('session')).toMatchObject({
    executionPhase: 'TERMINAL',
    executionTerminalReason: 'stopped',
  });
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
  await f.owner.resumeQueue();
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
});
it('projects a positively cancelled queued peer message into both retained transcripts before any provider input', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  f.store.upsertSession({ sessionId: 'sender' });
  const message = f.store.agentCommunication.reserve(
    'sender',
    'operator',
    { turnId: 'turn', callId: 'call' },
    { requestId: randomUUID(), recipientConversationId: 'session', text: 'Queued peer input' },
  );
  f.store.agentCommunication.claim(message.messageId);
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command(message.commandId));
  await f.owner.enqueue(message.commandId);
  f.store.claimOrdinaryLocalVertexCommandDispatch(message.commandId);
  f.store.completeOrdinaryLocalVertexCommand(message.commandId);
  f.store.agentCommunication.recordForHost(message.messageId, 'queued');
  expect(f.store.cancelOrdinaryLocalVertexQueuedCommand('session', message.commandId)).toBe(
    'cancelled',
  );
  expect(f.store.agentCommunication.read('sender', message.messageId)).toMatchObject({
    status: 'failed',
    reason: 'cancelled',
  });
  expect(f.store.agentCommunication.read('session', message.messageId)).toMatchObject({
    status: 'failed',
    reason: 'cancelled',
  });
  for (const id of ['sender', 'session'])
    expect(
      replayEventsToMessages(f.store.getSessionEvents(id)).find(
        (row) => row.agentMessage?.message.messageId === message.messageId,
      )?.agentMessage?.message,
    ).toMatchObject({ status: 'failed', reason: 'cancelled' });
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
});
it('refuses a recovered shared queue entry without its original source observer before dispatch', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  await f.owner.complete('first');
  f.query.push.mockClear();
  const id = `collaboration:${randomUUID()}`;
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command(id));
  await expect(f.owner.enqueue(id)).rejects.toThrow('shared SDK source authority');
  expect(f.query.push).not.toHaveBeenCalled();
  expect(f.store.getExecutionAdmission('session', id)).toBeUndefined();
  expect(f.query.abort).toHaveBeenCalledOnce();
});
it('changes SDK settings only between terminal commands and preserves queued snapshots', async () => {
  const { store, owner, calls, query } = setup();
  await owner.enqueue('first');
  store.admitOrdinaryLocalVertexContinuation(
    { ...meta, accountBinding: { ...meta.accountBinding, model: 'second' } },
    binding,
    command('second', 'second'),
  );
  await owner.enqueue('second');
  expect(calls).toEqual(['model:first', 'thinking:null', 'push:first']);
  expect(store.getOrdinaryLocalVertexCommandAdmission('second')?.state).toBe('reserved');
  expect(store.getExecutionAdmission('session', 'second')).toBeUndefined();
  await owner.complete('first');
  expect(calls).toEqual([
    'model:first',
    'thinking:null',
    'push:first',
    'model:second',
    'thinking:10000',
    'push:second',
  ]);
  expect(query.push.mock.calls[1][1].selection.model).toBe('second');
  expect(store.getOrdinaryLocalVertexCommandAdmission('first')?.selection.model).toBe('first');
  expect(store.getOrdinaryLocalVertexCommandAdmission('second')?.state).toBe('consumed');
});
it('refuses revoked authority between SDK control acknowledgements without yielding or retrying input', async () => {
  const { store, owner, query, assertCurrent } = setup();
  query.setModel.mockImplementation(async () => {
    assertCurrent.mockImplementation(() => {
      throw Error('revoked');
    });
  });
  await expect(owner.enqueue('first')).rejects.toThrow('revoked');
  expect(query.setMaxThinkingTokens).not.toHaveBeenCalled();
  expect(query.push).not.toHaveBeenCalled();
  expect(query.abort).toHaveBeenCalled();
  expect(store.getOrdinaryLocalVertexCommandAdmission('first')?.state).toBe('uncertain');
  await expect(owner.enqueue('first')).rejects.toThrow();
  expect(query.setModel).toHaveBeenCalledTimes(1);
});
it('rejects foreign result identity before changing running settings', async () => {
  const { owner, query } = setup();
  await owner.enqueue('first');
  await expect(owner.complete('foreign')).rejects.toThrow(
    'SDK result does not match active command',
  );
  expect(query.setModel).toHaveBeenCalledTimes(1);
  expect(query.abort).toHaveBeenCalled();
});

it.each([false, true])(
  'preserves old active and queued SDK work on request cancellation unless original authority is lost (%s)',
  async (revoked) => {
    const { store, owner, query, calls, assertCurrent } = setup();
    await owner.enqueue('first');
    store.admitOrdinaryLocalVertexContinuation(
      { ...meta, accountBinding: { ...meta.accountBinding, model: 'second' } },
      binding,
      command('accepted', 'second'),
    );
    await owner.enqueue('accepted');
    store.admitOrdinaryLocalVertexContinuation(meta, binding, command('expired'));
    let release!: () => void,
      waiting = false;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    assertCurrent.mockImplementationOnce(async () => {
      waiting = true;
      await deferred;
    });
    const controller = new AbortController();
    const pending = owner.enqueue('expired', controller.signal);
    const observed = pending.then(
      () => 'accepted',
      () => 'refused',
    );
    await vi.waitFor(() => expect(waiting).toBe(true));
    controller.abort(new Error('Incoming admission deadline'));
    if (revoked)
      assertCurrent.mockImplementation(() => {
        throw Error('Original ADC authority revoked');
      });
    release();
    expect(await observed).toBe('refused');
    expect(store.getExecutionAdmission('session', 'expired')).toBeUndefined();
    expect(store.getOrdinaryLocalVertexCommandAdmission('expired')?.state).toBe('reserved');
    expect(calls).toEqual(['model:first', 'thinking:null', 'push:first']);
    if (revoked) {
      expect(query.abort).toHaveBeenCalledOnce();
      await expect(owner.complete('first')).rejects.toThrow();
    } else {
      expect(query.abort).not.toHaveBeenCalled();
      await owner.complete('first');
      expect(query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'accepted']);
      await owner.complete('accepted');
      expect(query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'accepted']);
    }
  },
);

it('settles an idle incoming deadline after settings allocation without stranding future commands', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  await f.owner.complete('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('expired'));
  let release!: () => void;
  let waiting = false;
  const deferred = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.query.applySettings = vi.fn(async () => {
    waiting = true;
    await deferred;
  });
  const controller = new AbortController();
  const pending = f.owner.enqueue('expired', controller.signal);
  const observed = pending.then(
    () => 'accepted',
    () => 'refused',
  );
  await vi.waitFor(() => expect(waiting).toBe(true));
  expect(f.owner.activeCommandId()).toBe('expired');
  controller.abort(new Error('Incoming admission deadline'));
  release();
  expect(await observed).toBe('refused');
  expect(f.owner.activeCommandId()).toBeUndefined();
  expect(f.store.getSession('session')?.executionPhase).toBe('TERMINAL');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
  expect(f.query.abort).not.toHaveBeenCalled();
  expect(f.store.getSendCommand('expired')?.error).toBe('Cancelled before SDK dispatch');
  expect(f.store.getOrdinaryLocalVertexCommandAdmission('expired')?.state).toBe('consumed');
  expect(
    f.store.getExecutionTerminalReason(f.store.getExecutionAdmission('session', 'expired')!.token),
  ).toBe('abandoned');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('future'));
  await f.owner.enqueue('future');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'future']);
  await f.owner.complete('future');
});

it('skips a consumed queued head cancelled during awaited authority and preserves its accepted tail', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  for (const id of ['cancelled-head', 'accepted-tail']) {
    const model = id === 'cancelled-head' ? 'second' : 'third';
    f.store.admitOrdinaryLocalVertexContinuation(
      { ...meta, accountBinding: { ...meta.accountBinding, model } },
      binding,
      command(id, model),
    );
    await f.owner.enqueue(id);
    f.store.claimOrdinaryLocalVertexCommandDispatch(id);
    f.store.completeOrdinaryLocalVertexCommand(id);
  }
  let release!: () => void;
  let waiting = false;
  const deferred = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.assertCurrent.mockImplementationOnce(() => {});
  f.assertCurrent.mockImplementationOnce(async () => {
    waiting = true;
    await deferred;
  });
  const pending = f.owner.complete('first');
  const observed = pending.then(
    () => 'completed',
    () => 'refused',
  );
  await vi.waitFor(() => expect(waiting).toBe(true));
  expect(f.store.cancelOrdinaryLocalVertexQueuedCommand('session', 'cancelled-head')).toBe(
    'cancelled',
  );
  release();
  expect(await observed).toBe('completed');
  expect(f.store.getExecutionAdmission('session', 'cancelled-head')).toBeUndefined();
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'accepted-tail']);
  expect(f.query.push.mock.calls[1][1].selection).toEqual(
    command('accepted-tail', 'third').selection,
  );
  expect(f.store.getSendCommand('cancelled-head')?.error).toBe('Cancelled before SDK dispatch');
  expect(f.store.getOrdinaryLocalVertexCommandAdmission('cancelled-head')?.state).toBe('consumed');
  expect(f.query.abort).not.toHaveBeenCalled();
  await f.owner.complete('accepted-tail');
});

it.each([
  ['push', false],
  ['settings', true],
] as const)(
  'retains uncertainty after %s when input may be yielded or original authority is lost (%s)',
  async (phase, revoked) => {
    const f = setup();
    await f.owner.enqueue('first');
    await f.owner.complete('first');
    f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('expired'));
    let release!: () => void;
    let waiting = false;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (phase === 'settings')
      f.query.applySettings = vi.fn(async () => {
        waiting = true;
        await deferred;
      });
    else
      f.query.push.mockImplementationOnce(async () => {
        waiting = true;
        await deferred;
      });
    const controller = new AbortController();
    const pending = f.owner.enqueue('expired', controller.signal);
    const observed = pending.then(
      () => 'accepted',
      () => 'refused',
    );
    await vi.waitFor(() => expect(waiting).toBe(true));
    controller.abort(new Error('Incoming deadline'));
    if (revoked)
      f.assertCurrent.mockImplementation(() => {
        throw Error('Original ADC revoked');
      });
    release();
    expect(await observed).toBe('refused');
    expect(f.owner.activeCommandId()).toBe('expired');
    expect(f.store.getSession('session')?.executionPhase).toBe('RUNNING');
    expect(f.store.getOrdinaryLocalVertexCommandAdmission('expired')?.state).toBe('uncertain');
    expect(f.store.getSendCommand('expired')?.error).toBeNull();
    if (revoked) expect(f.query.abort).toHaveBeenCalledOnce();
    else expect(f.query.abort).not.toHaveBeenCalled();
  },
);
it.each([undefined, 'foreign-input'])(
  'settles a result after Stop as stopped when its input identity is unconfirmed (%s)',
  async (resultInput) => {
    // Chat f925c6a7: the interrupt landed and the result 108 ms later carried no
    // correlated input identity; the session then ended as runtime_unavailable.
    const f = setup(undefined, true);
    await f.owner.enqueue('first');
    f.owner.assertInputCurrent('first');
    f.owner.inputObserved('input');
    f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
    await f.owner.enqueue('second');
    f.store.transitionExecution(
      f.store.getExecutionAdmission('session', 'first')!.token,
      'STOPPING',
    );
    await f.owner.resultObserved(resultInput, true);
    expect(f.query.abort).not.toHaveBeenCalled();
    expect(f.store.getSession('session')).toMatchObject({
      executionPhase: 'TERMINAL',
      executionTerminalReason: 'stopped',
    });
    // The accepted identity settles the turn; the foreign one is never recorded.
    expect(f.store.getOrdinarySdkTurnEvents('session', 'first').map((event) => event.type)).toEqual(
      ['ordinary_sdk_turn_accepted', 'ordinary_sdk_turn_settled'],
    );
    expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
    await f.owner.resumeQueue();
    expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  },
);
it.each([
  [undefined, true, undefined],
  [
    { category: 'usage_exhausted', toolsStarted: true, resetsAt: 1_796_875_200_000 },
    true,
    'usage_limit',
  ],
  [
    { category: 'usage_exhausted', toolsStarted: false, resetsAt: 1_796_875_200_000 },
    false,
    'usage_limit',
  ],
  [{ category: 'usage_exhausted', toolsStarted: false }, false, 'usage_limit'],
] as const)(
  'retains a settled usage refusal for retry confirmation and reset timing (%j)',
  async (refusal, requiresConfirmation, retryReason) => {
    const f = setup(undefined, true);
    await f.owner.enqueue('first');
    f.owner.assertInputCurrent('first');
    f.owner.inputObserved('input');
    await f.owner.resultObserved('input', true, { dispatchSuccessor: false, refusal });
    expect(readOrdinarySdkTurnDiagnostic(f.store, 'session', 'first')).toMatchObject({
      sdkOutcome: 'failed',
      ...(refusal ? { refusal } : {}),
    });
    // A settled failure keeps the derived (not unsent) retry context either way.
    expect(readOwnedVertexRetrySource(f.store, 'session')).toMatchObject({
      sourceCommandId: 'first',
      settledFailure: true,
      requiresConfirmation,
    });
    const queue = readOwnedVertexQueue(f.store, 'session', true);
    expect(queue).toMatchObject({
      failed: 1,
      retryable: true,
      requiresRetryConfirmation: requiresConfirmation,
    });
    expect(queue.retryReason).toBe(retryReason);
    expect(queue.retryAvailableAt).toBe(
      refusal && 'resetsAt' in refusal ? refusal.resetsAt : undefined,
    );
  },
);
it('never records a refusal for a result settled by Stop', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.owner.assertInputCurrent('first');
  f.owner.inputObserved('input');
  f.store.transitionExecution(f.store.getExecutionAdmission('session', 'first')!.token, 'STOPPING');
  await f.owner.resultObserved('input', true, {
    refusal: { category: 'usage_exhausted', toolsStarted: false },
  });
  expect(readOrdinarySdkTurnDiagnostic(f.store, 'session', 'first')).not.toHaveProperty('refusal');
});
it('still fails a foreign result identity when no Stop is in progress', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.owner.assertInputCurrent('first');
  f.owner.inputObserved('input');
  await expect(f.owner.resultObserved('foreign-input')).rejects.toThrow(
    'Original SDK result identity unavailable',
  );
  expect(f.query.abort).toHaveBeenCalledOnce();
});
it('settles a never-yielded input as cancelled when Stop escalates during settings preparation', async () => {
  const f = setup();
  let release!: () => void;
  let preparing = false;
  const settings = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.query.applySettings = vi.fn(async () => {
    preparing = true;
    await settings;
  });
  const observed = f.owner.enqueue('first').then(
    () => 'accepted',
    () => 'refused',
  );
  await vi.waitFor(() => expect(preparing).toBe(true));
  expect(f.store.getOrdinaryLocalVertexCommandAdmission('first')?.state).toBe('uncertain');
  f.store.transitionExecution(f.store.getExecutionAdmission('session', 'first')!.token, 'STOPPING');
  // Repeated Stop and the bounded timeout both escalate through this owner call.
  expect(f.owner.escalateStop()).toEqual({ commandId: 'first', inputAcknowledged: false });
  // The input was proven never yielded, so it settles cancelled instead of
  // leaving an unconfirmed dispatch that blocks continuation and cold resume.
  expect(f.store.hasUncertainOrdinaryCommand('session')).toBe(false);
  expect(f.store.getOrdinaryLocalVertexCommandAdmission('first')?.state).toBe('consumed');
  expect(f.store.getSendCommand('first')?.error).toBe('Cancelled before SDK dispatch');
  expect(f.store.getSession('session')).toMatchObject({
    executionPhase: 'TERMINAL',
    executionTerminalReason: 'stopped',
  });
  release();
  await observed;
  expect(f.query.push).not.toHaveBeenCalled();
  expect(f.store.hasUncertainOrdinaryCommand('session')).toBe(false);
  expect(f.owner.escalateStop()).toBeUndefined();
});
it('escalates a turn still STOPPING by closing its query and settling it stopped', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.owner.assertInputCurrent('first');
  f.owner.inputObserved('input');
  expect(f.owner.escalateStop()).toBeUndefined();
  expect(f.query.abort).not.toHaveBeenCalled();
  f.store.transitionExecution(f.store.getExecutionAdmission('session', 'first')!.token, 'STOPPING');
  expect(f.owner.escalateStop()).toEqual({ commandId: 'first', inputAcknowledged: true });
  expect(f.query.abort).toHaveBeenCalledOnce();
  expect(f.store.getSession('session')).toMatchObject({
    executionPhase: 'TERMINAL',
    executionTerminalReason: 'stopped',
  });
  // No native result was observed, so no provider outcome is invented.
  expect(f.store.getOrdinarySdkTurnEvents('session', 'first').map((event) => event.type)).toEqual([
    'ordinary_sdk_turn_accepted',
  ]);
  // The closed owner refuses late native results and further escalation.
  expect(f.owner.escalateStop()).toBeUndefined();
  await expect(f.owner.resultObserved('input')).rejects.toThrow();
});

it('reports a running turn only once its execution began, never during dispatch preparation', async () => {
  const f = setup();
  // A preparing command has no execution: a runtime failure now keeps the
  // visible startup failure path instead of waiting for a turn settlement.
  let proceed!: () => void;
  f.assertCurrent
    .mockImplementationOnce(() => {}) // admission fence
    .mockImplementationOnce(() => new Promise<void>((resolve) => (proceed = resolve)));
  const dispatching = f.owner.enqueue('first');
  await vi.waitFor(() => expect(proceed).toBeTypeOf('function'));
  expect(f.owner.turnRunning()).toBe(false);
  proceed();
  await dispatching;
  expect(f.owner.turnRunning()).toBe(true);
});
it('never claims or begins a dispatch that resumes after its runtime ended', async () => {
  const f = setup();
  // Dispatch is suspended in its authority fence when the runtime ends.
  let proceed!: () => void;
  f.assertCurrent
    .mockImplementationOnce(() => {}) // admission fence
    .mockImplementationOnce(() => new Promise<void>((resolve) => (proceed = resolve)));
  const dispatching = f.owner.enqueue('first');
  await vi.waitFor(() => expect(proceed).toBeTypeOf('function'));
  expect(f.owner.runtimeEnded()).toEqual({
    sessionId: 'session',
    commandId: 'first',
    inputYielded: false,
  });
  proceed();
  await expect(dispatching).rejects.toThrow('Original SDK owner unavailable');
  // Nothing that cleanup settlement already ran past was created.
  expect(f.store.getOrdinaryLocalVertexCommandAdmission('first')?.state).toBe('reserved');
  expect(f.store.getExecutionAdmission('session', 'first')).toBeUndefined();
  expect(f.query.push).not.toHaveBeenCalled();
});
const commandStates = (store: EventStore) =>
  store
    .getSessionEvents('session')
    .filter((event) => event.type === 'ordinary_command_state')
    .map((event) => {
      const payload = event.payload as { messageId: string; commandState: string };
      return `${payload.messageId}:${payload.commandState}`;
    });
it('shows a prompt sent mid-turn as queued, then running when the turn ends and it starts', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  // Started at once on an idle query: never shown as waiting.
  expect(commandStates(f.store)).toEqual([]);
  f.owner.inputObserved('first-input');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first']);
  expect(commandStates(f.store)).toEqual(['second:queued']);
  // Stored with it, so a reload or another device also knows it waits for a turn.
  expect(
    f.store.getSessionEvents('session').find(({ type }) => type === 'ordinary_command_state')
      ?.payload,
  ).toMatchObject({ messageId: 'second', behindTurn: true });
  // A repeated enqueue of the same durable command is not shown twice.
  await f.owner.enqueue('second');
  expect(commandStates(f.store)).toEqual(['second:queued']);
  await f.owner.resultObserved('first-input');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  expect(commandStates(f.store)).toEqual(['second:queued', 'second:running']);
  const replayed = () =>
    replayEventsToMessages([
      {
        seq: 0,
        type: 'user_message',
        payload: { v: 2, type: 'user_message', messageId: 'second', text: 'second', ts: 0 },
      } as never,
      ...f.store.getSessionEvents('session'),
    ]).find((row) => row.messageId === 'second')?.commandState;
  // A reload rebuilds the same state: the started prompt no longer reads "queued".
  expect(replayed()).toBe('running');
  // Its turn ends with a durable final state, so no view keeps it "answering".
  f.owner.inputObserved('second-input');
  await f.owner.resultObserved('second-input');
  expect(commandStates(f.store)).toEqual(['second:queued', 'second:running', 'second:completed']);
  expect(replayed()).toBe('completed');
});
it('settles a cancel against the turn starting: once started it is refused and runs exactly once', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  f.store.claimOrdinaryLocalVertexCommandDispatch('second');
  f.store.completeOrdinaryLocalVertexCommand('second');
  const cancels: string[] = [];
  const begin = f.store.beginOrdinaryLocalVertexCommandExecution.bind(f.store);
  vi.spyOn(f.store, 'beginOrdinaryLocalVertexCommandExecution').mockImplementation(
    (id, commandId) => {
      const execution = begin(id, commandId);
      // The operator's cancel lands in the same instant the turn starts.
      cancels.push(f.store.cancelOrdinaryLocalVertexQueuedCommand(id, commandId));
      return execution;
    },
  );
  await f.owner.complete('first');
  expect(cancels).toEqual(['not_queued']);
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  expect(f.store.getSendCommand('second')?.error).toBeFalsy();
  expect(commandStates(f.store)).toEqual(['second:queued', 'second:running']);
});
it('shows a waiting command restored by a new owner after a restart as running, then final', async () => {
  const f = setup();
  await f.owner.enqueue('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  expect(commandStates(f.store)).toEqual(['second:queued']);
  // The first turn ends, then the server restarts before the second starts.
  await f.owner.complete('first', false, undefined, { dispatchSuccessor: false });
  const recovered = f.restart();
  await recovered.enqueue('second');
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  // The new owner continues the durable "queued" state rather than leaving it.
  expect(commandStates(f.store)).toEqual(['second:queued', 'second:running']);
  await recovered.complete('second', true);
  expect(commandStates(f.store)).toEqual(['second:queued', 'second:running', 'second:failed']);
});
it('delivers each display state live, in sequence, as it is stored; a turn that never waited adds none', async () => {
  // Stored-only events reached watchers only on the 5 s re-delivery, after later
  // events (parity reconnect scenario saw seq 127 before 126).
  const published: Record<string, unknown>[] = [];
  const f = setup(undefined, true, (event) => published.push(event));
  await f.owner.enqueue('first');
  f.owner.inputObserved('first-input');
  await f.owner.resultObserved('first-input');
  expect(commandStates(f.store)).toEqual([]);
  expect(published).toEqual([]);
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  await f.owner.enqueue('second');
  expect(commandStates(f.store)).toEqual([]);
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('third'));
  await f.owner.enqueue('third');
  expect(published).toHaveLength(1);
  f.owner.inputObserved('second-input');
  await f.owner.resultObserved('second-input');
  f.owner.inputObserved('third-input');
  await f.owner.resultObserved('third-input');
  const stored = f.store
    .getSessionEvents('session')
    .filter((event) => event.type === 'ordinary_command_state');
  expect(published.map((event) => `${event.messageId}:${event.commandState}`)).toEqual([
    'third:queued',
    'third:running',
    'third:completed',
  ]);
  expect(published.map((event) => event.seq)).toEqual(stored.map((event) => event.seq));
  for (const event of published)
    expect(event).toMatchObject({
      v: 2,
      type: 'ordinary_command_state',
      sessionId: 'session',
      prevSessionSeq: expect.any(Number),
    });
});
it('reads a command display state through an index on every dispatch, never a history scan', () => {
  // #dispatch consults this for each command, so it must not walk the chat's events.
  const f = setup();
  const db = (f.store as unknown as { db: import('better-sqlite3').Database }).db;
  const prepare = vi.spyOn(db, 'prepare');
  expect(f.store.getLatestCommandDisplayState('session', 'first')).toBeUndefined();
  const [sql] = prepare.mock.calls.at(-1)!;
  prepare.mockRestore();
  const plan = (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('session', 'first') as {
      detail: string;
    }[]
  ).map((row) => row.detail);
  expect(plan.join('; ')).toMatch(/SEARCH events USING INDEX idx_events_user_msg_dedup/);
  expect(plan.join('; ')).not.toMatch(/SCAN events/);
  f.store.append('session', 'ordinary_command_state', {
    messageId: 'first',
    commandState: 'queued',
  });
  f.store.append('session', 'ordinary_command_state', {
    messageId: 'first',
    commandState: 'running',
  });
  expect(f.store.getLatestCommandDisplayState('session', 'first')).toBe('running');
});
it('keeps admission and dispatch when the queued display state cannot be saved', async () => {
  const f = setup(undefined, true);
  await f.owner.enqueue('first');
  f.owner.inputObserved('first-input');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  const original = f.store.append.bind(f.store);
  const append = vi.spyOn(f.store, 'append').mockImplementation((id, type, payload) => {
    if (type === 'ordinary_command_state') throw Error('disk full');
    return original(id, type, payload);
  });
  await f.owner.enqueue('second');
  await f.owner.resultObserved('first-input');
  append.mockRestore();
  expect(f.query.push.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
  expect(commandStates(f.store)).toEqual([]);
});

/** "first" runs; "second" waits behind it with its message stored, as a send does. */
async function waitingSecond(recordEvidence = false, text = 'second') {
  const f = setup(undefined, recordEvidence);
  await f.owner.enqueue('first');
  f.store.admitOrdinaryLocalVertexContinuation(meta, binding, {
    ...command('second'),
    payload: { text, images: ['kept'] },
  });
  f.store.append('session', 'user_message', { v: 2, messageId: 'second', text });
  await f.owner.enqueue('second');
  f.store.claimOrdinaryLocalVertexCommandDispatch('second');
  f.store.completeOrdinaryLocalVertexCommand('second');
  const edit = (text: string, from = 'second') =>
    f.store.editOrdinaryLocalVertexQueuedCommand({
      sessionId: 'session',
      commandId: 'second',
      from,
      text,
    });
  const shown = () =>
    replayEventsToMessages(f.store.getSessionEvents('session'))
      .find((row) => row.messageId === 'second')
      ?.blocks.map(({ content }) => content);
  const ran = () =>
    f.query.push.mock.calls.map(([id, , payload]) => [id, (payload as { text: string }).text]);
  return { ...f, edit, shown, ran };
}
it('runs an edited waiting prompt once, in its new wording, with everything else it was sent with', async () => {
  const f = await waitingSecond();
  expect(f.edit('second, reworded')).toEqual({ status: 'edited', seq: expect.any(Number) });
  // Saving again after a lost reply is already done and changes nothing.
  expect(f.edit('second, reworded')).toEqual({ status: 'edited' });
  expect(readOwnedVertexQueueOverview(f.store, 'session').queued).toEqual([
    { id: 'second', preview: 'second, reworded', editable: true },
  ]);
  expect(f.shown()).toEqual(['second, reworded']);
  await f.owner.complete('first');
  expect(f.ran()).toEqual([
    ['first', 'first'],
    ['second', 'second, reworded'],
  ]);
  expect(f.query.push.mock.calls[1]![2]).toMatchObject({ images: ['kept'] });
  // The admission a late resend is compared with is untouched.
  expect(f.store.getSendCommand('second')?.payload.text).toBe('second');
});
it('settles an edit against the turn starting: once started it is refused and the old wording runs once', async () => {
  const f = await waitingSecond();
  const edits: unknown[] = [];
  const begin = f.store.beginOrdinaryLocalVertexCommandExecution.bind(f.store);
  vi.spyOn(f.store, 'beginOrdinaryLocalVertexCommandExecution').mockImplementation(
    (id, commandId) => {
      const execution = begin(id, commandId);
      // The operator's save lands in the same instant the turn starts.
      edits.push(f.edit('too late'));
      return execution;
    },
  );
  await f.owner.complete('first');
  expect(edits).toEqual([{ status: 'not_queued' }]);
  expect(f.ran().slice(1)).toEqual([['second', 'second']]);
  expect(f.shown()).toEqual(['second']);
});
it('runs the new wording when the edit lands during the last authority check before the start', async () => {
  const f = await waitingSecond();
  const edits: unknown[] = [];
  let checks = 0;
  // Every await before the start gives an edit a chance to land. Whichever one
  // it uses, the prompt runs exactly once in the wording the edit reported.
  f.assertCurrent.mockImplementation(async () => {
    checks += 1;
    if (!f.store.getExecutionAdmission('session', 'second'))
      edits.push(f.edit(`attempt ${checks}`, checks === 1 ? 'second' : `attempt ${checks - 1}`));
  });
  await f.owner.complete('first');
  expect(edits.length).toBeGreaterThan(0);
  expect(edits).toEqual(edits.map(() => ({ status: 'edited', seq: expect.any(Number) })));
  expect(f.ran().slice(1)).toEqual([['second', `attempt ${edits.length}`]]);
  expect(f.shown()).toEqual([`attempt ${edits.length}`]);
});
it('keeps an edit through a server restart, and never overwrites another device', async () => {
  const f = await waitingSecond();
  f.edit('second, from the phone');
  expect(f.edit('second, from the laptop')).toEqual({ status: 'changed' });
  await f.owner.complete('first', false, undefined, { dispatchSuccessor: false });
  await f.restart().enqueue('second');
  expect(f.ran().slice(1)).toEqual([['second', 'second, from the phone']]);
});
it('repeats the edited wording when the failed turn is tried again', async () => {
  const f = await waitingSecond(true);
  f.edit('second, reworded');
  f.owner.inputObserved('first-input');
  await f.owner.resultObserved('first-input');
  f.owner.inputObserved('second-input');
  await f.owner.resultObserved('second-input', true);
  expect(readOwnedVertexRetrySource(f.store, 'session')?.command.payload.text).toBe(
    'second, reworded',
  );
});
it('shows the new wording from a transcript read that began before the edit', async () => {
  const f = await waitingSecond();
  const cache = createSessionEventCache(f.store);
  const read = async () =>
    replayEventsToMessages(await cache.read('session')).find((row) => row.messageId === 'second');
  expect((await read())?.blocks[0]?.content).toBe('second');
  const { seq } = f.edit('second, reworded') as { seq: number };
  expect(await read()).toMatchObject({
    editedSeq: seq,
    blocks: [{ content: 'second, reworded' }],
  });
});
it.each([
  ['a command', '/review', 'second'],
  ['nothing', '   ', 'second'],
])('never turns a waiting prompt into %s', async (_case, text) => {
  const f = await waitingSecond();
  expect(f.edit(text)).toEqual({ status: 'not_editable' });
  await f.owner.complete('first');
  expect(f.ran().slice(1)).toEqual([['second', 'second']]);
});
it('leaves skill commands, peer messages, timers and attached context as they were sent', async () => {
  const skill = await waitingSecond(false, '/review');
  expect(skill.edit('something else', '/review')).toEqual({ status: 'not_editable' });
  const envelope =
    'The user has attached the following reference files for this message.\n' +
    'Use them to inform your response.\n\n' +
    '<context name="a" source="a">\nA\n</context>\n\n---CONTEXT_END---\nsecond';
  const attached = await waitingSecond(false, envelope);
  const automated = setup();
  await automated.owner.enqueue('first');
  automated.store.admitOrdinaryLocalVertexContinuation(meta, binding, command('session-prompt:1'));
  for (const [store, id, editable] of [
    [skill.store, 'second', false],
    [automated.store, 'session-prompt:1', false],
    [attached.store, 'second', false],
  ] as const)
    expect(store.isQueuedCommandEditable('session', id)).toBe(editable);
  expect(skill.store.isQueuedCommandEditable('another-session', 'second')).toBe(false);
  expect(skill.edit('x', 'y')).toEqual({ status: 'not_editable' });
});

it('is no settled worker turn while an accepted command waits to begin its execution', () => {
  const { store } = setup();
  const live = { findBySessionId: () => ({}) } as never;
  const read = () => observeSeatTerm(store, live, 'session', 0);
  store.claimOrdinaryLocalVertexCommandDispatch('first');
  expect(workerTurnSettled(read())).toBe(false);
  // Consumed: a prompt delivery reads accepted, but no turn has begun.
  store.completeOrdinaryLocalVertexCommand('first');
  expect(store.hasUncertainOrdinaryCommand('session')).toBe(false);
  expect(read()).toMatchObject({ busy: false, stuckSince: null, commandPending: true });
  expect(store.getPendingOrdinaryLocalVertexCommandIds('session')).toEqual(['first']);
  expect(workerTurnSettled(read())).toBe(false);
  const { token } = store.beginOrdinaryLocalVertexCommandExecution('session', 'first');
  expect(store.hasPendingOrdinaryLocalVertexCommand('session')).toBe(false);
  expect(read()).toMatchObject({ busy: true, commandPending: false });
  store.transitionExecution(token, 'TERMINAL', 'completed');
  expect(workerTurnSettled(read())).toBe(true);
  // A command that failed before it began never starts one.
  store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
  store.claimOrdinaryLocalVertexCommandDispatch('second');
  store.completeOrdinaryLocalVertexCommand('second');
  expect(workerTurnSettled(read())).toBe(false);
  store.failSendCommand('second', 'Cancelled before SDK dispatch');
  expect(workerTurnSettled(read())).toBe(true);
});
