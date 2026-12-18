import type { SymposiumProfileDefinition } from './symposium.js';

/**
 * A code-owned reviewer agent whose explicit tool selection is the read-only
 * enforcement for auto-started reviewers (Dimitri, 17 Dec 2026). The selection
 * is bound immutably to the chat at startup, so a later mode change cannot widen
 * it. It selects no Bash, Write, Edit or GitCommit, so the chat has no shell or
 * file write (on Codex, the native shell is off without them), no publication,
 * task execution, session creation, Ledger or Telos writes, and, without
 * RequestWebAccess, no web search. It keeps workspace reads, credential-free
 * GitHub repository reads (GitHubRead, GET only), PR Watch status and
 * AgentCommunication, so a reviewer can report its verdict (Ask mode would
 * refuse that send). ReadToolOutput and AskUserQuestion are always available.
 */
export const READONLY_REVIEWER_PROFILE_ID = 'mitzo-readonly-reviewer';
export const READONLY_REVIEWER_PROFILE_REVISION = 1;
export const READONLY_REVIEWER_TOOL_NAMES = [
  'Read',
  'GitHubRead',
  'PrStatus',
  'AgentCommunication',
  'ReadToolOutput',
  'AskUserQuestion',
] as const;
export const readonlyReviewerProfileDefinition: SymposiumProfileDefinition = {
  name: 'Read-only reviewer',
  descriptor: 'Reviews a pull request without changing anything',
  role: 'reviewer',
  instructions:
    'Review the named pull request and report findings to the chat that asked, with AgentCommunication. You can read files, read GitHub repository data with GitHubRead (access: public) and read PR status. You cannot write files, run commands, commit, push or change anything on GitHub; do not ask for those permissions.',
  expectedOutput:
    'One verdict message to the requesting chat: findings ranked by severity with file and line, or a clear statement that none were found.',
  acceptanceCriteria: [
    'Every finding names a file, a line and a concrete failure.',
    'The verdict reaches the requesting chat through AgentCommunication.',
  ],
  modelPolicyRole: 'reviewer',
  tools: READONLY_REVIEWER_TOOL_NAMES.map((name) => ({ id: `mitzo:${name}`, version: 1 })),
};
