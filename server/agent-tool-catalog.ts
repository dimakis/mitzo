import { builtinToolBehavior } from './builtin-tool-behavior.js';
import { localEfficiencyToolDefinitions } from './local-agent-efficiency.js';
import { telosSdkToolNames } from './telos-sdk-definitions.js';
import { googleWorkspaceReadDefinition } from './google-workspace-read.js';
import { localRepositoryPreparationDefinition } from './local-repository-preparation-tool.js';
import { localRepositoryToolDefinitions } from './session-local-repository-tools.js';
import { taskMcpToolCatalog } from './task-mcp-selection.js';
import { githubMainPublicationTool } from './telos-main-publication.js';
import { agentTaskToolDefinitions } from './session-agent-task-tools.js';
import { agentCommunicationDefinitions } from './agent-communication-tools.js';
import { sessionLaunchDefinitions } from './session-launch-tools.js';
import { sessionPromptDefinitions } from './session-prompt-definitions.js';
import type { AgentToolCatalogEntry } from '@mitzo/protocol';
import { nativeToolDefinitions } from './native-tool-executor.js';
import {
  credentialConnectionToolDefinitions,
  nativeConnectionToolNames,
} from './credential-connection-tools.js';
import { repositoryChatToolDefinitions } from './repository-chat-tools.js';
import { repositoryCheckoutDefinition } from './repository-checkout-tool.js';
import { profileToolDefinitions } from './session-profile-tools.js';
import { webAccessDefinition } from './request-web-access.js';
import { githubPublishingDefinition } from './github-publishing-tool.js';
import { knowledgeToolDefinitions } from './session-knowledge-tools.js';
import { learningToolDefinitions } from './session-learning-tools.js';
import { ledgerToolDefinitions } from './session-ledger-tools.js';
import { telosCreateOutcomeDefinition, telosAdoptSourceDefinition } from './telos-tool.js';
import { telosItemDefinitions } from './telos-item-tools.js';
import { telosBacklogDefinitions, isTelosBacklogTool } from './telos-backlog-tools.js';
import { telosArtifactDefinitions } from './telos-artifact-tools.js';
import { telosWorkControlDefinitions } from './telos-work-control-tools.js';
import { telosWorkDefinitions } from './telos-work-tools.js';
import { sessionHistoryToolDefinitions } from './session-history-tools.js';

/** Read-only projection of executable registrations. No server discovery or credential reads. */
export function agentToolCatalog(): AgentToolCatalogEntry[] {
  const groups = [
    { source: 'Workspace', definitions: nativeToolDefinitions },
    { source: 'Google Workspace', definitions: [googleWorkspaceReadDefinition] },
    { source: 'Connections', definitions: credentialConnectionToolDefinitions },
    { source: 'Repositories', definitions: repositoryChatToolDefinitions },
    { source: 'Repository checkouts', definitions: [repositoryCheckoutDefinition] },
    {
      source: 'Local repositories',
      definitions: [...localRepositoryToolDefinitions, localRepositoryPreparationDefinition],
    },
    {
      source: 'Agent Library',
      definitions: [...profileToolDefinitions, ...agentTaskToolDefinitions],
    },
    { source: 'Web', definitions: [webAccessDefinition] },
    { source: 'GitHub publishing', definitions: [githubPublishingDefinition] },
    { source: 'Knowledge', definitions: knowledgeToolDefinitions },
    { source: 'Session learning', definitions: learningToolDefinitions },
    { source: 'Chief of Staff seat', definitions: ledgerToolDefinitions },
    { source: 'Agent communication', definitions: agentCommunicationDefinitions },
    { source: 'Session creation', definitions: sessionLaunchDefinitions },
    { source: 'Session automation', definitions: sessionPromptDefinitions },
    { source: 'History', definitions: sessionHistoryToolDefinitions },
    {
      source: 'Tool output',
      definitions: localEfficiencyToolDefinitions.filter((tool) => tool.name === 'ReadToolOutput'),
    },
    {
      source: 'Telos',
      definitions: [
        githubMainPublicationTool,
        telosCreateOutcomeDefinition,
        telosAdoptSourceDefinition,
        ...telosItemDefinitions,
        ...telosBacklogDefinitions,
        ...telosArtifactDefinitions,
        ...telosWorkDefinitions,
        ...telosWorkControlDefinitions,
      ],
    },
  ];
  const builtin = groups.flatMap(({ source, definitions }) =>
    definitions.map((tool) => ({
      id: `mitzo:${tool.name}`,
      version: 1,
      name: tool.name,
      description: tool.description,
      source,
      // Paging is transport for already authorized results. Its handler still
      // rechecks the original source; it cannot make an excluded source callable.
      required: tool.name === 'AskUserQuestion' || tool.name === 'ReadToolOutput',
      behavior: builtinToolBehavior(tool.name),
      routes: ['SymposiumConsult', 'SymposiumReadProfiles', 'SymposiumProposeProfile'].includes(
        tool.name,
      )
        ? ['local-api', 'codex-owned-local', 'claude-sdk']
        : source === 'Session learning' ||
            source === 'Chief of Staff seat' ||
            source === 'Repository checkouts'
          ? ['local-api', 'codex', 'codex-owned-local', 'claude-sdk']
          : tool.name === 'TelosCreateSession'
            ? ['local-api', 'codex', 'codex-owned-local', 'claude-sdk']
            : source === 'Agent communication' || source === 'History' || source === 'Tool output'
              ? ['codex-owned-local', 'claude-sdk']
              : source === 'Session automation'
                ? ['local-api', 'codex', 'codex-owned-local', 'claude-sdk']
                : source === 'Google Workspace'
                  ? ['codex-owned-local', 'claude-sdk']
                  : source === 'Session creation' || source === 'Local repositories'
                    ? ['codex-owned-local', 'claude-sdk']
                    : source === 'Telos'
                      ? [
                          githubMainPublicationTool.name,
                          'TelosStartSlice',
                          'TelosWorkControl',
                          'TelosCreateOutcome',
                          'TelosAdoptSource',
                          'TelosSaveArtifact',
                          'TelosReadArtifact',
                          'TelosGetItem',
                          'TelosUpdateItem',
                          ...telosBacklogDefinitions.map((tool) => tool.name),
                        ].includes(tool.name)
                        ? [
                            'codex-owned-local',
                            ...(telosSdkToolNames.includes(tool.name) ? ['claude-sdk'] : []),
                          ]
                        : telosSdkToolNames.includes(tool.name)
                          ? ['claude-sdk']
                          : []
                      : source === 'Agent Library' || source === 'Knowledge'
                        ? [
                            'local-api',
                            'codex-owned-local',
                            ...(source === 'Knowledge' ||
                            agentTaskToolDefinitions.some((entry) => entry.name === tool.name)
                              ? ['claude-sdk']
                              : []),
                          ]
                        : source === 'GitHub publishing'
                          ? ['local-api', 'codex', 'codex-owned-local', 'claude-sdk']
                          : source === 'Workspace'
                            ? [
                                'local-api',
                                'codex',
                                'codex-owned-local',
                                ...(['AskUserQuestion', 'Bash', 'Read', 'Write', 'Edit'].includes(
                                  tool.name,
                                )
                                  ? ['claude-sdk']
                                  : []),
                              ]
                            : source === 'Connections' || source === 'Web'
                              ? [
                                  'local-api',
                                  'codex',
                                  ...(source === 'Web' || nativeConnectionToolNames.has(tool.name)
                                    ? ['claude-sdk']
                                    : []),
                                  ...(source === 'Web' || nativeConnectionToolNames.has(tool.name)
                                    ? ['codex-owned-local']
                                    : []),
                                ]
                              : ['local-api'],
      requirement:
        tool.name === 'GoogleWorkspaceRead'
          ? 'Requires the configured controller Google sign-in and current Local Mac owner. Auto reads freely; other modes require account-scoped consent. Credentials remain private; selection grants no service access.'
          : tool.name === githubMainPublicationTool.name
            ? 'Requires a current Telos lead or worker role, an explicitly selected native tool, separately configured account-bound merge capability and one-use operator approval.'
            : tool.name === 'TelosWorkControl'
              ? 'Available to ordinary Local Mac Claude and selected native profiles. Requires a current retained role and original request-only approval. Existing coordinator and scope checks control every operation; selection grants no role or hold authority.'
              : tool.name === 'TelosStartSlice'
                ? 'Available to ordinary Local Mac Claude and selected native profiles. Requires this conversation’s current retained lead role and original tool approval. Allocates only the exact reviewed child. Explicit execute requests use one-use approval and the original worker’s ordinary command owner; child startup currently requires Local Mac Codex.'
                : [
                      'TelosCreateOutcome',
                      'TelosAdoptSource',
                      'TelosSaveArtifact',
                      'TelosReadArtifact',
                      'TelosFindArtifacts',
                    ].includes(tool.name)
                  ? ['TelosCreateOutcome', 'TelosAdoptSource'].includes(tool.name)
                    ? 'Available to default native and ordinary Local Mac Claude chats; explicit profiles must select the tool. Requires a current signed operator and exact one-use reviewed source approval; writes use the canonical Telos store.'
                    : 'Requires current tool selection, signed operator and exact one-use approval. Ordinary Local Mac Claude reuses canonical artifact save/read/find; native reads retain their exact revision requirement. Source captures remain accessible only through reviewed source operations.'
                  : isTelosBacklogTool(tool.name)
                    ? 'Requires the current authenticated operator and original tool selection; brief and lifecycle mutations use exact request approval. Browsing and maintenance require no lead assignment.'
                    : source === 'Telos'
                      ? ['TelosGetItem', 'TelosUpdateItem'].includes(tool.name)
                        ? 'Requires current tool selection, a retained lead and its current canonical assignment for this item or exact direct child, plus request-only approval. Writes retain fresh revision, evidence and original receipt checks; selection grants no completion authority.'
                        : 'Explicit profile selection is not supported on this native OpenShell route.'
                      : [
                            'ConnectionRequest',
                            'ConnectionWebSocket',
                            'HomeAssistantDashboard',
                            'RequestConnectionAccess',
                          ].includes(tool.name)
                        ? 'Requires a configured connection and current session approval. Missing connections must be set up in Connections; selection grants no access.'
                        : source === 'Local repositories'
                          ? tool.name === localRepositoryPreparationDefinition.name
                            ? 'Requires a qualified Local Mac Codex or Claude SDK chat. Codex adopts the prepared primary after the turn; Claude attaches an existing local source as an isolated secondary task and preserves its SDK cwd/history. Claude clone/new use native Git setup. Approve the exact repository/task changes; selection grants no access.'
                            : 'Requires the current signed native call and qualified original base read scope, with current account, tool and skill gates. Reads do not prepare a task or grant filesystem access.'
                          : source === 'Repositories'
                            ? 'Requires an authorized repository connection for the selected account.'
                            : source === 'Repository checkouts'
                              ? 'Requires Agent or Auto mode and a host workspace. Public repositories only: the host fetches the shared repository mirror without any GitHub credentials, and the checkout is created only inside this chat workspace. OpenShell chats receive a named refusal because the mirror is not visible there.'
                              : tool.name === 'GitHubRead'
                                ? 'Public reads use no credentials and follow current tool policy. Authenticated reads require approved repository access.'
                                : source === 'GitHub publishing'
                                  ? 'Requires existing GitHub access and the usual action approval.'
                                  : tool.name === 'Bash'
                                    ? 'Requires an available OS sandbox and existing workspace permissions; no network or credentials.'
                                    : source === 'Web'
                                      ? 'Requires supported provider web search and current approval.'
                                      : source === 'Knowledge'
                                        ? 'Requires host Knowledge Library enrollment and current interactive operator authorization. Draft saves do not submit review or change accepted knowledge.'
                                        : source === 'History'
                                          ? 'Requires the current signed operator and original owned-local native or guarded SDK call. Reads only registered visible durable history within current tool and skill scope; no provider transcript or credential discovery.'
                                          : 'Existing session permissions, cancellation and runtime admission apply.',
    })),
  );
  return [...taskMcpToolCatalog(), ...builtin];
}
