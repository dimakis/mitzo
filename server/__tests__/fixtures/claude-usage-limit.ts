/**
 * Claude Agent SDK events for a subscription usage-limit refusal.
 *
 * Provenance: shaped from the @anthropic-ai/claude-agent-sdk 0.3.322 type
 * contracts (SDKRateLimitEvent/SDKRateLimitInfo, SDKAssistantMessage.error,
 * SDKAPIRetryMessage, SDKResultMessage) and the limit wording in its bundled
 * CLI. They are not captured from a live session: the 9 Dec 2026 incident left
 * no native payload in Mitzo's logs or store. Text fields hold sentinel strings
 * that tests assert never reach published output.
 */
export const LIMIT_SESSION = 'sess-usage-limit';
/** Thu 10 Dec 2026 04:00:00 UTC, in the SDK's epoch seconds. */
export const LIMIT_RESETS_AT_SECONDS = 1_796_875_200;
export const LIMIT_RESETS_AT_MS = LIMIT_RESETS_AT_SECONDS * 1000;
export const LIMIT_NOW_MS = LIMIT_RESETS_AT_MS - 3 * 60 * 60 * 1000;

export function rateLimitEvent(
  status: 'allowed' | 'allowed_warning' | 'rejected',
  overrides: Record<string, unknown> = {},
  sessionId = LIMIT_SESSION,
) {
  return {
    type: 'rate_limit_event',
    session_id: sessionId,
    uuid: '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d',
    rate_limit_info: {
      status,
      resetsAt: LIMIT_RESETS_AT_SECONDS,
      rateLimitType: 'five_hour',
      utilization: 1,
      overageStatus: 'rejected',
      overageDisabledReason: 'out_of_credits',
      isUsingOverage: false,
      ...overrides,
    },
  };
}

/** The CLI's synthetic API-error reply; Mitzo never replays its text. */
export function syntheticLimitReply(
  error = 'rate_limit',
  sessionId = LIMIT_SESSION,
): Record<string, unknown> {
  return {
    type: 'assistant',
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: '1c2d3e4f-5061-4b7c-8d9e-0f1a2b3c4d5e',
    error,
    isApiErrorMessage: true,
    message: {
      id: 'msg_synthetic_limit',
      type: 'message',
      role: 'assistant',
      model: '<synthetic>',
      content: [{ type: 'text', text: "You've hit your limit · resets 4am (PRIVATE_NATIVE_TEXT)" }],
      stop_reason: 'stop_sequence',
      stop_sequence: '',
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };
}

export function limitResult(sessionId = LIMIT_SESSION): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    is_error: true,
    result: "You've hit your limit · resets 4am (PRIVATE_NATIVE_TEXT)",
    num_turns: 1,
    duration_ms: 812,
    duration_api_ms: 640,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

export function toolUseReply(sessionId = LIMIT_SESSION): Record<string, unknown> {
  return {
    type: 'assistant',
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: '2d3e4f50-6172-4c8d-9e0f-1a2b3c4d5e6f',
    message: {
      id: 'msg_tool',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{ type: 'tool_use', id: 'toolu_limit', name: 'Bash', input: { command: 'ls' } }],
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  };
}
