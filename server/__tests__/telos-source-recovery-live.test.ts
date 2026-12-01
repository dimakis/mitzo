import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { ConnectionRegistry, getPendingSessionId } from '@mitzo/harness';
import { createTelosSourceApprovalData } from './fixtures/telos-source-approval-data.js';
import { createTelosSourcePermissionRecovery } from '../telos-source-recovery.js';
import {
  configureTelosSourcePermissionRecovery,
  dismissTelosSourcePermissionRecovery,
  getPendingRequestsBySession,
} from '../permissions.js';
import { handlePermissionResponseV2 } from '../ws-handler-v2.js';
import { NativeCommandRegistry } from '../native-commands.js';
import { formatTelosPermissionDenial } from '../telos-tool.js';
import { TelosSourceSaveUncertainError } from '../telos-source-approval.js';
import { TelosWorkStore } from '../telos-work-store.js';
import {
  claimTransportConnection,
  releaseTransportConnection,
} from '../transport-auth-ownership.js';

// Exclude unrelated application/provider bootstrap. Permission dispatch, auth
// ownership, registries and all retained/canonical fixture owners remain real.
vi.mock('../app.js', () => ({
  buildSkillRegistry: vi.fn().mockReturnValue(new Map()),
  isAllowedPath: vi.fn().mockReturnValue(true),
  NATIVE_COMMAND_NAMES: new Set(),
}));
vi.mock('../chat.js', () => ({
  startChat: vi.fn(),
  sendToChat: vi.fn(),
  interruptChat: vi.fn(),
  preflightChatCommand: vi.fn(),
  preflightStartupProviderCommand: vi.fn(),
  nativeStartupSessionId: vi.fn(),
  stopChat: vi.fn(),
  isActive: vi.fn(),
  reattachChat: vi.fn(),
  rekeyChat: vi.fn(),
  importSdkConversation: vi.fn(),
  BASE_REPO: '/tmp/offline-reviewed-save',
}));

const cleanup: Array<() => void> = [];
afterEach(() => {
  configureTelosSourcePermissionRecovery(undefined);
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close());
});

type Fixture = ReturnType<typeof createTelosSourceApprovalData>;
function fixture() {
  const f = createTelosSourceApprovalData();
  cleanup.push(() => f.close());
  return f;
}

/** Review, preview and approve one native outcome proposal through the real owner. */
async function reviewedSave(
  f: Fixture,
  arrange: () => void = () => {},
  kind: 'create' | 'adopt' = 'create',
) {
  const permission = await f.request({ kind, marker: 'native' });
  const permId = String(permission.permId);
  const review = await f.service.review(permId, 'planning', f.actor);
  const message = review.messages[1];
  const input = {
    sessionId: 'planning',
    requestId: randomUUID(),
    proposalSha256: review.proposalSha256,
    selection: {
      mode: 'selected' as const,
      boundary: { sequence: message.sequence, messageId: message.messageId },
      messageIds: [message.messageId],
      artifacts: [],
    },
  };
  const preview = await f.service.preview(permId, input, f.actor);
  const approval = { ...input, previewSha256: preview.preview.sha256 };
  arrange();
  const failure = await f.service.approve(permId, approval, f.actor).then(
    () => null,
    (error: unknown) => error,
  );
  return { permId, approval, preview, failure };
}

/** Dismiss a retained recovery card through the actual WebSocket permission dispatch. */
function transportDismissal(f: Fixture) {
  configureTelosSourcePermissionRecovery(createTelosSourcePermissionRecovery(() => f.dbPath));
  const connRegistry = new ConnectionRegistry();
  const connectionId = randomUUID();
  const sent: Record<string, unknown>[] = [];
  connRegistry.register(connectionId, { send: (data) => sent.push(data), isOpen: () => true });
  connRegistry.watch(connectionId, 'planning');
  claimTransportConnection(connectionId, f.actor.id);
  cleanup.push(() => releaseTransportConnection(connectionId, f.actor.id));
  const context = {
    connRegistry,
    sessionRegistry: f.registry,
    eventStore: f.events,
    nativeCommands: new NativeCommandRegistry(),
  };
  return {
    sent,
    dismiss: (permId: string, operator = f.actor.id) =>
      handlePermissionResponseV2(
        connectionId,
        { type: 'permission_response', permId, sessionId: 'planning', decision: 'deny' },
        context,
        operator,
      ),
  };
}

async function agentResult(f: Fixture) {
  await f.settled();
  const result = formatTelosPermissionDenial(f.denialMessage()!);
  expect(result.isError).toBe(false);
  return JSON.parse(result.content) as Record<string, unknown>;
}

it('dismisses authenticated uncertain recovery before restart without replaying or timing out its original live provider request', async () => {
  const f = fixture();
  const { permId, preview, failure } = await reviewedSave(f, () => f.loseNextSaveResponse());
  expect(failure).toBeInstanceOf(TelosSourceSaveUncertainError);
  const transport = transportDismissal(f);
  expect(getPendingSessionId(permId)).toBe('planning');
  expect(getPendingRequestsBySession('planning', f.actor.id)).toMatchObject([
    { permId, recoveryOnly: true },
  ]);
  const retained = () => {
    const db = new Database(f.dbPath, { readonly: true });
    try {
      return {
        approvals: db
          .prepare(
            'SELECT id,data,data_sha256,receipt,canonical_receipt FROM telos_work_source_approvals ORDER BY id',
          )
          .all(),
        items: db.prepare('SELECT * FROM items ORDER BY id').all(),
        sources: db.prepare('SELECT * FROM telos_work_sources ORDER BY seq').all(),
        artifacts: db.prepare('SELECT * FROM telos_artifact_revisions ORDER BY id,revision').all(),
        creations: db
          .prepare('SELECT * FROM telos_work_source_creations ORDER BY request_id')
          .all(),
      };
    } finally {
      db.close();
    }
  };
  const before = retained();
  expect(transport.dismiss(permId, 'another-operator')).toBe(false);
  expect(getPendingSessionId(permId)).toBe('planning');
  let settled = false;
  void f.settled().then(() => {
    settled = true;
  });
  expect(transport.dismiss(permId)).toBe(true);
  expect.soft(getPendingSessionId(permId)).toBeUndefined();
  expect.soft(getPendingRequestsBySession('planning', f.actor.id)).toEqual([]);
  await vi.waitFor(() => expect(settled).toBe(true), { timeout: 100, interval: 5 }).catch(() => {});
  expect.soft(settled).toBe(true);
  // The source save completed before its response was lost: reconciliation
  // reports the completed item rather than an unusable unconfirmed status.
  expect(await agentResult(f)).toMatchObject({
    kind: 'telos_save_recovery_dismissed',
    permId,
    sessionId: 'planning',
    saveStatus: 'completed',
    itemId: 'created-1',
    canonicalCreation: { created: true, item: { id: 'created-1' } },
    nextAction: expect.stringContaining('Do not create another outcome'),
  });
  expect.soft(f.drainEvents().filter((event) => event.type === 'permission_timeout')).toEqual([]);
  expect(transport.sent).toContainEqual({
    type: 'permission_resolved',
    permId,
    sessionId: 'planning',
  });
  expect(retained()).toEqual(before);
  expect((await f.service.review(permId, 'planning', f.actor)).recovery?.preview).toEqual(
    preview.preview,
  );
  expect(f.counts()).toMatchObject({ canonicalCreates: 1, sources: { total: 1 } });
});

it('reconciles a dismissed save whose canonical write committed but whose acknowledgement was lost', async () => {
  const f = fixture();
  const { permId, approval, failure } = await reviewedSave(f, () => f.loseNextCanonicalResponse());
  expect(failure).toBeInstanceOf(TelosSourceSaveUncertainError);
  expect((failure as TelosSourceSaveUncertainError).stage).toBe('canonical_create');
  expect((failure as Error).message).not.toContain('Offline fixture');
  // Before dismissal the retained save can still continue, so it is not yet proven.
  const before = await f.service.review(permId, 'planning', f.actor);
  expect(before.recovery).toMatchObject({
    dismissed: false,
    reconciliation: { saveStatus: 'outcome_created', itemId: 'created-1' },
  });
  const transport = transportDismissal(f);
  expect(transport.dismiss(permId)).toBe(true);
  // Original incident shape: previously saveStatus unconfirmed and no itemId.
  const result = await agentResult(f);
  expect(result).toMatchObject({
    kind: 'telos_save_recovery_dismissed',
    permId,
    saveStatus: 'outcome_created',
    itemId: 'created-1',
    nextAction: expect.stringContaining('read itemId'),
  });
  // The permId stays a queryable, content-free recovery identity after dismissal.
  expect(f.service.saveStatus(permId, 'planning', f.actor)).toEqual({
    permId,
    sessionId: 'planning',
    toolUseId: expect.any(String),
    operation: 'create',
    dismissed: true,
    reconciliation: { saveStatus: 'outcome_created', itemId: 'created-1' },
  });
  expect(() => f.service.saveStatus(permId, 'planning', { kind: 'operator', id: 'other' })).toThrow(
    /another operator/,
  );
  await expect(f.service.approve(permId, approval, f.actor)).rejects.toThrow(/dismissed/);
  expect(f.retainedOwnerCounts()).toMatchObject({
    canonicalCalls: 1,
    canonicalCreates: 1,
    sources: 0,
  });
});

it('proves a dismissed save that never wrote was not created and fences any later write', async () => {
  const f = fixture();
  const { permId, approval, failure } = await reviewedSave(f, () =>
    f.failNextCanonicalBeforeWrite(),
  );
  expect(failure).toBeInstanceOf(TelosSourceSaveUncertainError);
  const itemsBefore = f.retainedOwnerCounts().items;
  // Not yet dismissed: a retry could still create, so the result is unconfirmed.
  expect((await f.service.review(permId, 'planning', f.actor)).recovery?.reconciliation).toEqual({
    saveStatus: 'unconfirmed',
  });
  expect(transportDismissal(f).dismiss(permId)).toBe(true);
  const result = await agentResult(f);
  expect(result).toMatchObject({ saveStatus: 'not_created', permId });
  expect(result).not.toHaveProperty('itemId');
  expect(result.nextAction).toContain('No outcome was created');
  await expect(f.service.approve(permId, approval, f.actor)).rejects.toThrow(/dismissed/);
  expect(f.service.saveStatus(permId, 'planning', f.actor).reconciliation).toEqual({
    saveStatus: 'not_created',
  });
  expect(f.retainedOwnerCounts()).toMatchObject({
    canonicalCalls: 1,
    canonicalCreates: 0,
    items: itemsBefore,
  });
});

it('fences a canonical write that races its dismissal inside the creator authority check', async () => {
  const f = fixture();
  let accepted: boolean | undefined;
  const { permId, failure } = await reviewedSave(f, () =>
    f.beforeNextCanonicalWrite(() => {
      accepted = transportDismissal(f).dismiss(permIdOf(f));
    }),
  );
  expect(accepted).toBe(true);
  // The fence is an explicit refusal, not an uncertain save.
  expect(failure).not.toBeInstanceOf(TelosSourceSaveUncertainError);
  expect(String(failure)).toMatch(/dismissed/);
  expect(await agentResult(f)).toMatchObject({ permId, saveStatus: 'not_created' });
  expect(f.retainedOwnerCounts()).toMatchObject({ canonicalCreates: 0 });
});

it('reports unconfirmed with the known item when reconciliation is unavailable after the fence', async () => {
  const f = fixture();
  const { permId, approval } = await reviewedSave(f, () => f.loseNextSaveResponse());
  const outcome = vi
    .spyOn(TelosWorkStore.prototype, 'sourceCreationOutcome')
    .mockImplementationOnce(() => {
      throw Error('Offline fixture reconciliation read failed');
    });
  cleanup.push(() => outcome.mockRestore());
  expect(transportDismissal(f).dismiss(permId)).toBe(true);
  expect(outcome).toHaveBeenCalledTimes(1);
  // A known canonical item alone does not prove its source was attached.
  const result = await agentResult(f);
  expect(result).toMatchObject({ permId, saveStatus: 'unconfirmed', itemId: 'created-1' });
  expect(result.nextAction).toContain('Dismissal does not prove the save failed');
  // The fence still committed. This save had in fact completed, so a later
  // read only reconciles its existing receipt; it performs no new write.
  const before = f.retainedOwnerCounts();
  await expect(f.service.approve(permId, approval, f.actor)).resolves.toMatchObject({
    receipt: { work: { itemId: 'created-1' } },
  });
  expect(f.retainedOwnerCounts()).toEqual(before);
  expect(f.retainedOwnerCounts()).toMatchObject({ canonicalCalls: 1, canonicalCreates: 1 });
});

it('labels an uncertain adoption as attaching to the existing item and keeps its target on dismissal', async () => {
  const f = fixture();
  const { permId, failure } = await reviewedSave(
    f,
    () => {
      f.service.capture.adopt = async () => {
        throw Error('Offline fixture lost the adoption response');
      };
    },
    'adopt',
  );
  expect(failure).toBeInstanceOf(TelosSourceSaveUncertainError);
  expect((failure as TelosSourceSaveUncertainError).stage).toBe('source_attach');
  expect((failure as Error).message).toContain(
    'attaching the reviewed source to the existing item',
  );
  expect((failure as Error).message).not.toMatch(/created/);
  expect(transportDismissal(f).dismiss(permId)).toBe(true);
  expect(await agentResult(f)).toMatchObject({
    permId,
    saveStatus: 'unconfirmed',
    itemId: 'studio',
  });
  expect(f.service.saveStatus(permId, 'planning', f.actor)).toMatchObject({
    operation: 'adopt',
    dismissed: true,
    reconciliation: { saveStatus: 'unconfirmed', itemId: 'studio' },
  });
  expect(f.retainedOwnerCounts()).toMatchObject({ canonicalCalls: 0 });
});

it('keeps pre-save cancellation distinct from dismissing a started save', async () => {
  const f = fixture();
  const permission = await f.request({ kind: 'create', marker: 'native' });
  const permId = String(permission.permId);
  configureTelosSourcePermissionRecovery(createTelosSourcePermissionRecovery(() => f.dbPath));
  // No save started: there is nothing retained to dismiss or reconcile.
  expect(getPendingRequestsBySession('planning', f.actor.id)).not.toContainEqual(
    expect.objectContaining({ permId, recoveryOnly: true }),
  );
  expect(dismissTelosSourcePermissionRecovery(permId, 'planning', f.actor.id)).toBe(false);
  await f.respond({ permId, decision: 'deny', sessionId: 'planning' });
  const result = formatTelosPermissionDenial(f.denialMessage()!, true);
  expect(JSON.parse(result.content)).toEqual({
    kind: 'telos_proposal_cancelled',
    message:
      'The operator cancelled this proposal. Do not retry or create work unless they ask again.',
  });
  expect(f.retainedOwnerCounts()).toMatchObject({
    approvalAttempts: 0,
    creationAttempts: 0,
    canonicalCalls: 0,
  });
});

/** The single live permission in a fixture, read through its real pending owner. */
function permIdOf(f: Fixture) {
  const [request] = getPendingRequestsBySession('planning', f.actor.id);
  if (!request) throw Error('Original reviewed permission unavailable');
  return request.permId;
}
