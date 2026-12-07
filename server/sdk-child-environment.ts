/** The Claude SDK session environment is an allowlist of what Claude Code and
 * its tools need, never a copy of the controller's environment. Controller
 * configuration and secrets (service tokens, database and policy paths, push
 * and telemetry credentials, MITZO_* settings) stay in the controller.
 *
 * Model routing keeps its existing prefixes: account profiles replace these
 * variables for account-bound chats, and chats without an account still take
 * their Vertex or Anthropic routing and credential from the controller.
 * Mitzo adds session identity, repository paths and transfers after this base.
 */
const NAMES = new Set([
  // Process basics expected by the CLI, Bash and common developer tools.
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TZ',
  'LANG',
  'TERM',
  'COLORTERM',
  'NODE_OPTIONS',
  'SSH_AUTH_SOCK',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  // Network reachability through an operator proxy or private certificate authority.
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  // Model routing and the account's own history location.
  'CLAUDE_CONFIG_DIR',
  'CLOUD_ML_REGION',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GCLOUD_PROJECT',
  // Documented Claude Code tuning.
  'MAX_THINKING_TOKENS',
  'MAX_MCP_OUTPUT_TOKENS',
  'MCP_TIMEOUT',
  'MCP_TOOL_TIMEOUT',
  'BASH_DEFAULT_TIMEOUT_MS',
  'BASH_MAX_TIMEOUT_MS',
  'BASH_MAX_OUTPUT_LENGTH',
]);
const PREFIXES = ['LC_', 'ANTHROPIC_', 'CLAUDE_CODE_', 'VERTEX_REGION_', 'DISABLE_'];

export function sdkChildEnvironmentAllowed(name: string): boolean {
  return NAMES.has(name) || PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function selectSdkChildEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && sdkChildEnvironmentAllowed(name)) env[name] = value;
  return env;
}
