/** Reviewed built-in identities only. Configured MCP annotations and display names
 * cannot declare a call free of mutation. Keep catalog and recovery in agreement. */
const reads = new Set([
  'ReadToolOutput',
  'DiscoverLocalRepository',
  'InspectLocalRepository',
  'Read',
  'GitHubRead',
  'GoogleWorkspaceRead',
  'ListConnections',
  'GetConnectionGuide',
  'GetConnectionSetup',
  'GetSecretRelay',
  'ListRepositories',
  'GetRepositoryChatPreparation',
  'SymposiumReadProfiles',
  'AgentReadTasks',
  'TelosGetItem',
  'TelosListItems',
  'TelosSearchItems',
  'TelosFindArtifacts',
  'TelosReadArtifact',
  'ReadKnowledge',
  'SearchPastSessions',
  'ReadPastSession',
  'PrStatus',
  'SessionAccounts',
]);
const mixed = new Set([
  'SymposiumConsult',
  'TaskExecution',
  'TelosManageItem',
  'TelosManageTeam',
  'Bash',
  'ConnectionRequest',
  'HomeAssistantDashboard',
  'AgentCommunication',
  'SessionTimers',
  'Ledger',
]);
export function builtinToolBehavior(name: string) {
  return name === 'AskUserQuestion'
    ? ('interaction' as const)
    : reads.has(name)
      ? ('read' as const)
      : mixed.has(name)
        ? ('mixed' as const)
        : ('write' as const);
}

/** Operation-qualified reads only; a mixed tool's other operations stay unknown.
 * This also qualifies old read receipts which predate durable callback outcomes. */
export function isReadOnlyBuiltinToolCall(name: string, input: Record<string, unknown>): boolean {
  if (reads.has(name)) return true;
  if (
    ['SearchSkills', 'ReadToolOutput', 'ListIntegrationTools', 'DescribeIntegrationTool'].includes(
      name,
    )
  )
    return true;
  if (name === 'RequestWebAccess') return input.operation === 'fetch';
  if (name === 'SymposiumConsult') return ['catalog', 'read'].includes(String(input.operation));
  if (name === 'SessionTimers')
    return ['list', 'sessions', 'read', 'delivery'].includes(String(input.operation));
  if (name === 'TaskExecution')
    return input.operation === 'status' || input.operation === 'github_read';
  if (name === 'ConnectionRequest') return input.method === 'GET' || input.method === 'HEAD';
  if (name === 'TelosManageItem' || name === 'TelosManageTeam') return input.operation === 'read';
  if (name === 'Ledger')
    return (
      input.action === 'read' ||
      (input.action === 'landing' &&
        (input.landing as { op?: unknown } | undefined)?.op === 'status')
    );
  return false;
}

/** Historical unknown results need a stronger contract than HTTP GET/HEAD.
 * Generic web/connection requests may target side-effecting endpoints. These
 * reviewed built-ins only inspect repository metadata, files, tool definitions
 * or bounded public conversation history. Search remains outside this contract. */
export function isIntrinsicRecoveryRead(name: string, input?: Record<string, unknown>): boolean {
  // TaskExecution preserves the underlying GitHubRead contract. Require the
  // exact operation from fresh native history; a wrapper name/hash alone does
  // not qualify run, commit, or an unavailable historical request.
  // Generic HTTP reads can target side-effecting endpoints. Configured MCP
  // annotations are not authority either. All reviewed built-in reads share
  // the same default; mixed tools require their actual operation arguments.
  if (name === 'ConnectionRequest' || name === 'RequestWebAccess') return false;
  return isReadOnlyBuiltinToolCall(name, input ?? {});
}
