import { expect, it } from 'vitest';
import { ApprovalExpiredError } from '@mitzo/harness';
import { executeAgentCommunicationTool } from '../agent-communication-tools.js';
import { AgentCommunicationError } from '../agent-message-runtime.js';
import { retainCallbackOutcome, retainedCallbackOutcome } from '../turn-callbacks.js';

it('preserves approval expiry and its settled receipt through the public tool consumer', async () => {
  const error = retainCallbackOutcome(new ApprovalExpiredError(), 'settled');
  const requestId = '00000000-0000-4000-8000-000000000002';
  const result = await executeAgentCommunicationTool(
    async () => {
      throw error;
    },
    { conversationId: 'sender', requestId, recipientConversationId: 'worker' },
  );
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({
    failure: {
      code: 'approval_expired',
      phase: 'approval',
      effectStatus: 'not_started',
      recovery: 'renew_approval',
    },
    message: expect.stringContaining('Approval timed out'),
    conversationId: 'sender',
    requestId,
    recipientConversationId: 'worker',
  });
  expect(retainedCallbackOutcome(result)).toBe('settled');
});

it('projects capability refusal through the tool consumer with stable identifiers and the original settlement classification', async () => {
  const error = retainCallbackOutcome(
    new AgentCommunicationError(
      'runtime_unsupported',
      'capability',
      'This runtime has no verified active-turn adapter.',
    ),
    'settled',
  );
  const requestId = '00000000-0000-4000-8000-000000000001';
  const result = await executeAgentCommunicationTool(
    async () => {
      throw error;
    },
    { conversationId: 'sender', requestId, recipientConversationId: 'worker' },
  );
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({
    code: 'runtime_unsupported',
    stage: 'capability',
    requestId,
    recipientConversationId: 'worker',
  });
  expect(retainedCallbackOutcome(result)).toBe('settled');
});

it('carries an approval refusal cause into the tool result', async () => {
  const result = await executeAgentCommunicationTool(
    async () => {
      throw new AgentCommunicationError(
        'approval_denied',
        'approval',
        'The exact peer message was not approved (ask_mode): Ask mode only allows read-only tools.',
        { reason: 'ask_mode' },
      );
    },
    { conversationId: 'sender' },
  );
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content)).toMatchObject({
    code: 'approval_denied',
    stage: 'approval',
    reason: 'ask_mode',
    message: expect.stringContaining('Ask mode only allows read-only tools'),
    conversationId: 'sender',
  });
});

it('sanitizes an unexpected failure and does not turn uncertainty into a settled result', async () => {
  const result = await executeAgentCommunicationTool(
    async () => {
      throw Error('private-provider-payload SECRET');
    },
    { conversationId: 'sender' },
  );
  expect(result.isError).toBe(true);
  expect(result.content).not.toMatch(/SECRET|private-provider-payload/);
  expect(JSON.parse(result.content)).toMatchObject({ code: 'agent_communication_unavailable' });
  expect(retainedCallbackOutcome(result)).toBeUndefined();
});
