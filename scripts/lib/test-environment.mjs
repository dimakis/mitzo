// Tests and development processes started from a Mitzo agent shell inherit the
// live service environment: REPO_PATH, Telos paths, MITZO_* configuration,
// provider keys and LOKI_HOST. Policy: no credential or service variable
// reaches them by default. A test that needs one sets its own fake.

/**
 * Explicit allowlist: opt-in test harness switches, evidence outputs and test
 * fixture binaries that CI or a developer sets for a specific run. Production
 * code never reads these names (enforced by
 * tests/support/__tests__/isolated-test-environment.test.ts), so they cannot
 * carry service configuration or credentials. Do not add service variables.
 */
export const TEST_CONTROL_VARIABLES = Object.freeze([
  'MITZO_APPLICATION_PHYSICAL_CONTRACT',
  'MITZO_APPLICATION_ROUTE_CONTRACT',
  'MITZO_APPLICATION_SOURCE_API_ONLY',
  'MITZO_ARTIFACT_PHYSICAL_CONTRACT',
  'MITZO_CI_NODE_REPORT_DIR',
  'MITZO_CI_PREPARED_CONSUMERS',
  'MITZO_CLAUDE_PHYSICAL_CONTRACT',
  'MITZO_COMPLETION_REPORT',
  'MITZO_CONTRACT_PODMAN',
  'MITZO_CUSTODY_COST_BENCHMARK',
  'MITZO_EFFICIENCY_METRICS_FILE',
  'MITZO_KNOWLEDGE_PUBLISHER_REPO',
  'MITZO_MEASURE_COMPLETION',
  'MITZO_MEASURE_RECOVERY',
  'MITZO_MIGRATION_IMAGE_FIXTURE',
  'MITZO_NATIVE_READ_PROFILE',
  'MITZO_NATIVE_READ_TOOLS_INSPECT_ONLY',
  'MITZO_NATIVE_READ_TOOLS_REVOCATION_ONLY',
  'MITZO_NATIVE_READ_TOOLS_SOURCE_PATH',
  'MITZO_NATIVE_REPOSITORY_EVIDENCE_DIR',
  'MITZO_OFFLINE_LOAD_OUTPUT',
  'MITZO_OFFLINE_LOAD_SESSIONS',
  'MITZO_OFFLINE_NATIVE_BINARY',
  'MITZO_OFFLINE_TRACING',
  'MITZO_OPENSHELL_EFFICIENCY_METRICS_FILE',
  'MITZO_OWNED_SEAL_DRAIN_RESUME_PHYSICAL_CONTRACT',
  'MITZO_OWNED_SEAL_PHYSICAL_CONTRACT',
  'MITZO_OWNED_SEAL_RESUME_PHYSICAL_CONTRACT',
  'MITZO_PREPARATION_OWNER_PROFILE',
  'MITZO_PROMPT_DISPATCH_BUDGET_MS',
  'MITZO_PROMPT_TIMING_OUTPUT',
  'MITZO_READ_BATCH_COUNTS_PATH',
  'MITZO_REQUIRE_NATIVE_REPOSITORY_WORKFLOW',
  'MITZO_RUN_NATIVE_READ_TOOLS_MECHANICAL',
  'MITZO_RUN_NATIVE_READ_TOOLS_SOURCE_DIAGNOSTIC',
  'MITZO_SANDBOX_INTEGRATION',
  'MITZO_SOURCE_PHYSICAL_CONTRACT',
  'MITZO_STARTUP_CONTEXT_BENCHMARK',
  'MITZO_STORE_STATEMENT_BENCHMARK',
  'MITZO_SUCCESSOR_PHYSICAL_CONTRACT',
  'MITZO_TEST_CLAUDE_LOGIN_SANDBOX',
  'MITZO_TEST_OS_SANDBOX',
  'MITZO_TEST_RESTIC_BINARY',
  'MITZO_TEST_TASK_SANDBOX',
  'MITZO_WATCH_FOLLOWUP_FIXTURE_OUTPUT',
  'MITZO_WATCH_HISTORY_FIXTURE_OUTPUT',
  'MITZO_WATCH_STARTUP_FIXTURE_OUTPUT',
  'TELOS_CANONICAL_ROUNDTRIP_EXPORT',
]);

/** Mitzo service configuration and provider, notification and telemetry endpoints. */
const SERVICE_PREFIXES = Object.freeze([
  'MITZO_',
  'TELOS_',
  'LOKI_',
  'OTEL_',
  'ANTHROPIC_',
  'CLAUDE_CODE_',
  'OPENAI_',
  'GEMINI_',
  'GOOGLE_',
  'VERTEX_',
  'CLOUD_ML_',
  'AWS_',
  'AZURE_',
  'APNS_',
  'PUSHOVER_',
  'NTFY_',
  'RESTIC_',
  'CENTAUR_',
  'CONTEXGIN_',
  'YAPPER_',
]);

/** Credential-shaped names from any tool, such as GH_TOKEN or GITHUB_TOKEN. */
const CREDENTIAL_SUFFIXES = Object.freeze([
  '_TOKEN',
  '_API_KEY',
  '_SECRET',
  '_SECRET_KEY',
  '_PASSWORD',
  '_PASSPHRASE',
  '_CREDENTIALS',
]);

/** Service paths and HOME-derived configuration the isolated run replaces or derives. */
const SERVICE_NAMES = Object.freeze([
  'REPO_PATH',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GH_CONFIG_DIR',
  'SSH_AUTH_SOCK',
  'LOG_FILE_PATH',
  'MCP_CONFIG_PATH',
  'MGMT_MANUAL_ITEMS_PATH',
  'PORT',
  'BASE_URL',
  'CORS_ALLOWED_ORIGINS',
  'WORKTREE_ENABLED',
]);

/** True when an inherited variable must not reach a test or development process. */
export function isInheritedServiceVariable(name) {
  if (TEST_CONTROL_VARIABLES.includes(name)) return false;
  return (
    SERVICE_NAMES.includes(name) ||
    SERVICE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    CREDENTIAL_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

/**
 * A copy of `source` without inherited service or credential variables, with
 * REPO_PATH and HOME pointed at the supplied per-run directories. Telos and
 * other HOME-derived defaults then resolve inside those directories.
 */
export function isolatedEnvironment(source, { repoPath, home }) {
  const environment = {};
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && !isInheritedServiceVariable(name)) environment[name] = value;
  environment.REPO_PATH = repoPath;
  environment.HOME = home;
  return environment;
}
