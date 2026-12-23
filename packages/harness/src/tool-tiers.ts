import type { MitzoMode } from '@mitzo/protocol';

export type ToolTier = 'safe' | 'standard' | 'elevated' | 'unknown';

// Capability policy is independent of configurable approval risk tiers. Unknown
// tools fail closed in Ask, even when project settings label them "safe".
const READ_ONLY_TOOLS = new Set([
  'Read',
  'ReadKnowledge',
  'mcp__mitzo-connections__ReadKnowledge',
  'Glob',
  'Grep',
  // SDK built-in deferred-schema loader: returns tool definitions, no effects.
  'ToolSearch',
  'WebSearch',
  'WebFetch',
  'GitHubRead',
  'GoogleWorkspaceRead',
  // Shell gws reads approved by Mitzo's broker (server/gws-broker.ts).
  'GwsRead',
  'mcp__mitzo-connections__GoogleWorkspaceRead',
  'PrStatus',
  'mcp__mitzo-connections__PrStatus',
  'SessionAccounts',
  'mcp__mitzo-connections__SessionAccounts',
  'ListConnections',
  'RequestConnectionAccess',
  'mcp__mitzo-connections__ListConnections',
  'mcp__mitzo-connections__RequestConnectionAccess',
  'mcp__task-board__TaskStatus',
  'TelosGetItem',
  'mcp__telos__TelosGetItem',
  'TelosFindArtifacts',
  'TelosReadArtifact',
  'mcp__telos__TelosFindArtifacts',
  'mcp__telos__TelosReadArtifact',
]);

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(toolName);
}

const DEFAULT_TOOL_TIERS: Record<string, ToolTier> = {
  Read: 'safe',
  ReadKnowledge: 'safe',
  'mcp__mitzo-connections__ReadKnowledge': 'safe',
  SaveKnowledgeDraft: 'standard',
  SchedulePrompt: 'standard',
  SessionTimers: 'standard',
  SendSessionMessage: 'standard',
  'mcp__mitzo-connections__SchedulePrompt': 'standard',
  'mcp__mitzo-connections__SessionTimers': 'standard',
  'mcp__mitzo-connections__SendSessionMessage': 'standard',
  PrStatus: 'safe',
  'mcp__mitzo-connections__PrStatus': 'safe',
  SessionAccounts: 'safe',
  'mcp__mitzo-connections__SessionAccounts': 'safe',
  'mcp__mitzo-connections__SaveKnowledgeDraft': 'standard',
  Glob: 'safe',
  Grep: 'safe',
  ToolSearch: 'safe',
  WebSearch: 'safe',
  WebFetch: 'safe',
  GitHubRead: 'safe',
  ListConnections: 'safe',
  RequestConnectionAccess: 'unknown',
  'mcp__task-board__TaskStatus': 'safe',
  TelosGetItem: 'safe',
  mcp__telos__TelosGetItem: 'safe',
  TelosFindArtifacts: 'safe',
  TelosReadArtifact: 'safe',
  mcp__telos__TelosFindArtifacts: 'safe',
  mcp__telos__TelosReadArtifact: 'safe',

  TodoWrite: 'standard',

  Write: 'standard',
  Edit: 'standard',
  StrReplace: 'standard',
  EditNotebook: 'standard',
  NotebookEdit: 'standard',

  Bash: 'elevated',
  Shell: 'elevated',
  // Sub-agents add no authority of their own: every tool a sub-agent calls
  // passes this session's handler. Auto admits them; Agent still cards.
  // Monitor stays untiered: its command does not pass the Bash/Shell worktree
  // and sandbox-flag guards, so a person still reviews it.
  Agent: 'elevated',
  Task: 'elevated',
};

let activeTiers: Record<string, ToolTier> = { ...DEFAULT_TOOL_TIERS };

export function applyTierOverrides(overrides: Record<string, ToolTier>): void {
  activeTiers = { ...DEFAULT_TOOL_TIERS, ...overrides };
}

export function getToolTier(toolName: string): ToolTier {
  if (activeTiers[toolName]) return activeTiers[toolName];
  if (toolName.startsWith('mcp__')) return 'unknown';
  return 'unknown';
}

/**
 * Decision matrix:
 *   ask:   known read-only + safe=allow, mutating capabilities always denied
 *   agent: safe=allow, standard=allow, elevated=prompt, unknown=prompt
 *   auto:  safe=allow, standard=allow, elevated=allow,  unknown=prompt
 */
export function shouldAutoAllow(toolName: string, mode: MitzoMode): boolean {
  if (mode === 'ask' && !isReadOnlyTool(toolName)) return false;
  const tier = getToolTier(toolName);

  if (tier === 'safe') return true;
  if (tier === 'standard') return mode === 'agent' || mode === 'auto';
  if (tier === 'elevated') return mode === 'auto';
  return false;
}

export function getAllowedToolsForMode(mode: MitzoMode): string[] {
  const allowed: string[] = [];
  for (const [tool] of Object.entries(activeTiers)) {
    if (shouldAutoAllow(tool, mode)) {
      allowed.push(tool);
    }
  }
  return allowed;
}
