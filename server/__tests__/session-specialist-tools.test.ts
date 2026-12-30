import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SessionRegistry } from '@mitzo/harness';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import { bindAgentToolSelection } from '../agent-tool-selection.js';
import { sessionProfileTools, profileToolDefinitions } from '../session-profile-tools.js';
import { agentToolCatalog } from '../agent-tool-catalog.js';
import { revokeAuthSession } from '../auth.js';
import { callbackOutcome, TurnCallbacks } from '../turn-callbacks.js';
import {
  ConsultationHeadUnavailableError,
  SpecialistContextLimitError,
} from '../specialist-context-envelope.js';
import { EventStore } from '../event-store.js';

const fixture = vi.hoisted(() => ({
  omitUpdatedInput: false,
  approve: vi.fn(async (_display: unknown) => true),
  consult: vi.fn(async (_authority: unknown, _policyId: string, _input: unknown) => ({
    status: 'running',
    receipt: { requestId: 'retained' },
  })),
  read: vi.fn(() => ({ status: 'completed', contributions: [{ text: 'Plan', role: 'planner' }] })),
  catalog: vi.fn(async () => ({ profiles: [] })),
}));
vi.mock('../specialist-consultation-runtime.js', () => ({
  getSpecialistConsultations: () => ({
    consult: fixture.consult,
    read: fixture.read,
    catalog: fixture.catalog,
    authorize: async (
      _a: unknown,
      raw: Record<string, unknown>,
      approve: (value: unknown) => Promise<boolean>,
    ) => {
      const display = {
        ...raw,
        maxConsultations: 2,
        expiresAt: Date.now() + 60000,
        maxContextBytes: 32000,
        scope: 'Selected public context only.',
      };
      return { approved: await approve(display) };
    },
  }),
}));
vi.mock('../permission-handler.js', () => ({
  buildPermissionHandler: () => async (_name: string, display: unknown, options: unknown) => {
    expect(options).toMatchObject({
      forcePrompt: true,
      approvalScope: 'request',
      allowSessionGrant: false,
    });
    const approved = await fixture.approve(display);
    return approved
      ? { behavior: 'allow', ...(fixture.omitUpdatedInput ? {} : { updatedInput: display }) }
      : { behavior: 'deny' };
  },
}));
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close());
  vi.clearAllMocks();
  fixture.omitUpdatedInput = false;
});
function tools() {
  const registry = new SessionRegistry();
  cleanup.push(() => registry.dispose());
  const auth = { id: randomUUID(), expiresAt: Date.now() + 60000 };
  registry.register('viewer:lead', {
    sessionId: 'lead',
    mode: 'agent',
    ownerConnectionId: 'viewer',
    ownedLocalAuthSessionId: auth.id,
    transport: { send() {}, isOpen: () => true },
    abortController: new AbortController(),
    sessionAllowList: new Set(),
  });
  cleanup.push(bindAgentLibraryTransport('viewer', auth));
  const session = registry.get('viewer:lead')!;
  return {
    session,
    auth,
    tool: sessionProfileTools(
      'lead',
      session,
      registry,
      '',
      async () => {},
      () => {},
    ),
  };
}
const call = { turnId: 'turn', callId: 'call' };
const signal = () => new AbortController().signal;
it('delivers exact context-limit components as a settled no-start tool result', async () => {
  const { tool } = tools();
  const report = {
    version: 1 as const,
    encoding: 'utf8' as const,
    scope: 'specialist_selected_context' as const,
    limitBytes: 32000,
    totalBytes: 36001,
    excessBytes: 4001,
    components: {
      assignment: 36000,
      reviewContribution: 0,
      headSection: 0,
      sourceMetadata: 0,
      purpose: 0,
      joiningBrief: 0,
      messages: 0,
      artifacts: 0,
      framing: 1,
    },
    messages: [],
    artifacts: [],
  };
  fixture.consult.mockRejectedValueOnce(new SpecialistContextLimitError(report, true));
  const callbacks = new TurnCallbacks({ retainUnknownOutcomes: true });
  const result = await callbacks.track(() =>
    tool.execute(
      'SymposiumConsult',
      {
        operation: 'consult',
        requestId: randomUUID(),
        policyId: randomUUID(),
        role: 'planner',
        assignment: 'Plan',
      },
      signal(),
      call,
    ),
  );
  expect(result?.isError).toBe(true);
  expect(JSON.parse(result!.content)).toMatchObject({
    error: 'context_limit',
    outcome: 'not_started',
    stage: 'context_preflight',
    context: report,
  });
  expect(JSON.parse(result!.content).message).toContain('Narrow');
  expect(callbackOutcome(result)).toBe('settled');
  await expect(callbacks.settle(signal())).resolves.toBeUndefined();
});
it('delivers the reviewed-head refusal as a settled no-start tool result with the head passthrough', async () => {
  const { tool } = tools();
  const headOid = 'c'.repeat(40);
  fixture.consult.mockRejectedValueOnce(
    new ConsultationHeadUnavailableError(
      { headOid, reason: 'Commit is not available from GitHub' },
      true,
    ),
  );
  const callbacks = new TurnCallbacks({ retainUnknownOutcomes: true });
  const result = await callbacks.track(() =>
    tool.execute(
      'SymposiumConsult',
      {
        operation: 'consult',
        requestId: randomUUID(),
        policyId: randomUUID(),
        role: 'reviewer',
        assignment: 'Review',
        headOid,
        headRef: 'mitzo/lead-1',
      },
      signal(),
      call,
    ),
  );
  expect(result?.isError).toBe(true);
  expect(JSON.parse(result!.content)).toMatchObject({
    error: 'consultation_head_unavailable',
    outcome: 'not_started',
    stage: 'context_preflight',
    head: { headOid, reason: 'Commit is not available from GitHub' },
  });
  expect(JSON.parse(result!.content).message).toContain('pass headOid explicitly');
  expect(callbackOutcome(result)).toBe('settled');
  await expect(callbacks.settle(signal())).resolves.toBeUndefined();
  // The explicit head reached the service input unchanged.
  expect(fixture.consult.mock.calls[0][2]).toMatchObject({
    headOid,
    headRef: 'mitzo/lead-1',
  });
});
it('keeps an existing request unsettled when its reviewed head is unavailable', async () => {
  const { tool } = tools();
  fixture.consult.mockRejectedValueOnce(
    new ConsultationHeadUnavailableError({ reason: 'mirror lookup failed' }, false),
  );
  const callbacks = new TurnCallbacks({ retainUnknownOutcomes: true });
  const result = await callbacks.track(() =>
    tool.execute(
      'SymposiumConsult',
      {
        operation: 'consult',
        requestId: randomUUID(),
        policyId: randomUUID(),
        role: 'reviewer',
        assignment: 'Review',
      },
      signal(),
      call,
    ),
  );
  expect(result?.isError).toBe(true);
  const body = JSON.parse(result!.content);
  expect(body).toMatchObject({
    error: 'consultation_head_unavailable',
    outcome: 'existing_request',
    stage: 'context_preflight',
  });
  expect(body.message).toContain('The existing request is retained');
  expect(callbackOutcome(result)).not.toBe('settled');
});
it('returns the durable overlap diagnostic when consultation fails before reservation', async () => {
  const events = new EventStore(':memory:');
  cleanup.push(() => events.close());
  events.upsertSession({ sessionId: 'lead', conversationSource: 'mitzo' });
  events.append('lead', 'user_message', { messageId: 'command', text: 'Original' });
  events.append('lead', 'message_start', { messageId: 'answer' });
  events.append('lead', 'block_start', { messageId: 'answer', blockId: 'text', blockType: 'text' });
  events.append('lead', 'user_message', { messageId: 'overlap', text: 'PRIVATE' });
  events.append('lead', 'block_end', { messageId: 'answer', blockId: 'text' });
  events.append('lead', 'message_end', { messageId: 'answer' });
  fixture.consult.mockImplementationOnce(async () => {
    events.getDurableSessionTranscript('lead');
    throw Error('Unexpected reservation');
  });
  const result = await tools().tool.execute(
    'SymposiumConsult',
    {
      operation: 'consult',
      requestId: randomUUID(),
      policyId: randomUUID(),
      role: 'planner',
      assignment: 'Review',
    },
    signal(),
    call,
  );
  expect(result?.isError).toBe(true);
  expect(JSON.parse(result!.content)).toMatchObject({ error: 'source_history_overlap_invalid' });
  expect(result!.content).toContain('overlapping messages');
  expect(result!.content).not.toContain('PRIVATE');
});
it('exposes consultation on ordinary native, API and Claude lead routes', () => {
  expect(profileToolDefinitions.map((t) => t.name)).toContain('SymposiumConsult');
  expect(agentToolCatalog().find((t) => t.name === 'SymposiumConsult')?.routes).toEqual(
    expect.arrayContaining(['local-api', 'codex-owned-local', 'claude-sdk']),
  );
});
it.each([false, true])(
  'requires exact policy approval, then invokes consultation under the verified lead authority (omitted updatedInput: %s)',
  async (omitUpdatedInput) => {
    fixture.omitUpdatedInput = omitUpdatedInput;
    const { tool } = tools();
    expect(
      (
        await tool.execute(
          'SymposiumConsult',
          {
            operation: 'authorize',
            requestId: randomUUID(),
            repository: 'owner/repo',
            connectionId: 'connection',
            routes: [
              {
                role: 'planner',
                accountId: 'account',
                model: 'model',
                reasoningEffort: null,
                runOn: 'local',
                targetId: 'target',
              },
            ],
          },
          signal(),
          call,
        )
      )?.isError,
    ).toBe(false);
    expect(fixture.approve).toHaveBeenCalledOnce();
    expect(
      (
        await tool.execute(
          'SymposiumConsult',
          {
            operation: 'consult',
            requestId: randomUUID(),
            policyId: randomUUID(),
            role: 'planner',
            assignment: 'Plan',
          },
          signal(),
          call,
        )
      )?.isError,
    ).toBe(false);
    expect(fixture.consult.mock.calls[0][0]).toMatchObject({
      leadSessionId: 'lead',
      operatorConnectionId: 'viewer',
    });
  },
);

it('never marks a legacy request with existing effects as settled no-start', async () => {
  const { tool } = tools();
  const {
    buildSpecialistContextEnvelope,
    measureSpecialistContextEnvelope,
    specialistContextSelection,
  } = await import('../specialist-context-envelope.js');
  const input = {
    requestId: randomUUID(),
    role: 'planner',
    assignment: 'Plan',
    messageIds: [],
    artifacts: [],
  };
  const selection = specialistContextSelection(input, 'lead', { sequence: 0, messageId: null }, 1);
  const envelope = buildSpecialistContextEnvelope(
    {
      ...selection,
      messages: [],
      artifacts: [],
      summary: null,
      capacity: { status: 'unverified', reason: 'unverified' },
    },
    input,
  );
  fixture.consult.mockRejectedValueOnce(
    new SpecialistContextLimitError(measureSpecialistContextEnvelope(envelope, 1), false),
  );
  const result = await tool.execute(
    'SymposiumConsult',
    { ...input, operation: 'consult', policyId: randomUUID() },
    signal(),
    call,
  );
  expect(JSON.parse(result!.content)).toMatchObject({
    error: 'context_limit',
    outcome: 'existing_request',
  });
  expect(callbackOutcome(result)).not.toBe('settled');
});
it('returns actionable missing authorization inputs without poisoning subsequent SDK turns', async () => {
  const { tool } = tools();
  const callbacks = new TurnCallbacks({ retainUnknownOutcomes: true });
  const result = await callbacks.track(() =>
    tool.execute(
      'SymposiumConsult',
      {
        operation: 'authorize',
        requestId: randomUUID(),
      },
      signal(),
      call,
    ),
  );
  expect(result?.isError).toBe(true);
  expect(JSON.parse(result!.content)).toMatchObject({
    error: 'invalid_input',
    outcome: 'not_started',
    missingFields: ['repository', 'connectionId', 'routes'],
  });
  expect(callbackOutcome(result)).toBe('settled');
  await expect(callbacks.settle(signal())).resolves.toBeUndefined();
  expect(fixture.approve).not.toHaveBeenCalled();
  expect(
    (await tool.execute('SymposiumConsult', { operation: 'catalog' }, signal(), call))?.isError,
  ).toBe(false);
});
it('preserves Ask, explicit tool selection, current login and cancellation fences', async () => {
  const { tool, session, auth } = tools();
  const input = {
    operation: 'consult',
    requestId: randomUUID(),
    policyId: randomUUID(),
    role: 'planner',
    assignment: 'Plan',
  };
  session.mode = 'ask';
  expect((await tool.execute('SymposiumConsult', input, signal(), call))?.isError).toBe(true);
  session.mode = 'agent';
  expect((await tool.execute('SymposiumConsult', input, signal()))?.isError).toBe(true);
  bindAgentToolSelection(session, { tools: [] } as never, 'codex-owned-local');
  expect(
    (await tool.execute('SymposiumConsult', { operation: 'catalog' }, signal(), call))?.isError,
  ).toBe(true);
  revokeAuthSession(auth);
  expect(
    (
      await tool.execute(
        'SymposiumConsult',
        { operation: 'read', requestId: randomUUID() },
        signal(),
        call,
      )
    )?.isError,
  ).toBe(true);
  const cancelled = new AbortController();
  cancelled.abort();
  expect((await tool.execute('SymposiumConsult', input, cancelled.signal, call))?.isError).toBe(
    true,
  );
  expect(fixture.consult).not.toHaveBeenCalled();
});

it('returns a useful independence refusal without exposing arbitrary upstream diagnostics', async () => {
  const { tool } = tools();
  const input = {
    operation: 'consult',
    requestId: randomUUID(),
    policyId: randomUUID(),
    role: 'reviewer',
    assignment: 'Review independently',
  };
  fixture.consult.mockRejectedValueOnce(
    Error('No eligible independent specialist route is authorized for this role'),
  );
  const refused = await tool.execute('SymposiumConsult', input, signal(), call);
  expect(refused?.isError).toBe(true);
  expect(JSON.parse(refused!.content)).toMatchObject({
    error: 'independent_route_unavailable',
    stage: 'consult',
  });
  fixture.consult.mockRejectedValueOnce(
    Error('Upstream private credential payload must stay internal'),
  );
  const failed = await tool.execute('SymposiumConsult', input, signal(), call);
  expect(failed?.content).not.toContain('private credential payload');
});

it.each([
  [
    'Repository source is not configured for this specialist account',
    'repository_source_unassigned',
    /accountId in catalog.*Connections/,
  ],
  [
    'Repository source is not configured for this specialist account (repository_scope_not_assigned)',
    'repository_source_unassigned',
    /accountId in catalog.*Connections/,
  ],
  ['Specialist runtime is unavailable', 'specialist_runtime_unavailable', /Inspect catalog/],
  ['Specialist consultation policy was not approved', 'policy_not_approved', /did not approve/],
])('names the %s refusal with its next action', async (cause, code, next) => {
  const { tool } = tools();
  fixture.consult.mockRejectedValueOnce(Error(cause));
  const refused = await tool.execute(
    'SymposiumConsult',
    {
      operation: 'consult',
      requestId: randomUUID(),
      policyId: randomUUID(),
      role: 'reviewer',
      assignment: 'Review',
    },
    signal(),
    call,
  );
  expect(refused?.isError).toBe(true);
  const body = JSON.parse(refused!.content);
  expect(body).toMatchObject({ error: code });
  expect(JSON.stringify(body)).toMatch(next);
});

it('renews the original login after an awaited owner response', async () => {
  const { tool, auth } = tools();
  fixture.catalog.mockImplementationOnce(async () => {
    revokeAuthSession(auth);
    return { profiles: ['withheld-after-revocation'] } as never;
  });
  const result = await tool.execute('SymposiumConsult', { operation: 'catalog' }, signal(), call);
  expect(result?.isError).toBe(true);
  expect(result?.content).not.toContain('withheld-after-revocation');
});
