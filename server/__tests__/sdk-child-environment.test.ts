import './fixtures/offline-user-home.js';
import { afterEach, expect, it, vi } from 'vitest';
import { buildSdkChildEnvironment } from '../chat.js';
afterEach(() => vi.unstubAllEnvs());
it('keeps controller publishing credentials available to the controller and out of legacy SDK children', async () => {
  vi.stubEnv('GH_TOKEN', 'controller-publisher');
  vi.stubEnv('GITHUB_TOKEN', 'controller-fallback');
  vi.stubEnv('MITZO_TELOS_IMPORT_TOKEN', 'controller-source-import-only');
  const child = await buildSdkChildEnvironment();
  expect(child.GH_TOKEN).toBeUndefined();
  expect(child.GITHUB_TOKEN).toBeUndefined();
  expect(child.MITZO_TELOS_IMPORT_TOKEN).toBeUndefined();
  expect(child.PATH).toBeTruthy();
  expect(process.env.GH_TOKEN).toBe('controller-publisher');
  expect(process.env.GITHUB_TOKEN).toBe('controller-fallback');
  expect(process.env.MITZO_TELOS_IMPORT_TOKEN).toBe('controller-source-import-only');
});

it('passes only allowlisted variables: controller configuration and secrets stay in the controller', async () => {
  const controllerOnly = {
    CONTEXGIN_PUBLICATION_READ_TOKEN: 'synthetic-publication-token',
    APNS_KEY_PATH: '/synthetic/apns.p8',
    TELOS_DB_PATH: '/synthetic/telos.db',
    LOKI_HOST: 'http://synthetic-loki',
    JIRA_API_TOKEN: 'synthetic-jira-token',
    PUSHOVER_TOKEN: 'synthetic-pushover',
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=synthetic',
    MITZO_KNOWLEDGE_STORE_CONFIG: '/synthetic/knowledge.json',
    MITZO_GITHUB_READ_CAPABILITY: 'synthetic-capability',
    REPO_PATH: '/synthetic/repo',
    BASH_ENV: '/synthetic/injected.sh',
    AUTH_SECRET: 'synthetic-auth-secret',
  };
  const sessionNeeds = {
    HOME: '/synthetic/home',
    LANG: 'en_IE.UTF-8',
    LC_ALL: 'en_IE.UTF-8',
    HTTPS_PROXY: 'http://synthetic-proxy:3128',
    NODE_EXTRA_CA_CERTS: '/synthetic/ca.pem',
    CLAUDE_CONFIG_DIR: '/synthetic/claude',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
    ANTHROPIC_VERTEX_PROJECT_ID: 'synthetic-project',
    VERTEX_REGION_CLAUDE_HAIKU: 'europe-west1',
    GOOGLE_APPLICATION_CREDENTIALS: '/synthetic/adc.json',
    DISABLE_TELEMETRY: '1',
    BASH_DEFAULT_TIMEOUT_MS: '120000',
  };
  for (const [name, value] of Object.entries({ ...controllerOnly, ...sessionNeeds }))
    vi.stubEnv(name, value);
  const child = await buildSdkChildEnvironment();
  for (const name of Object.keys(controllerOnly)) expect(child).not.toHaveProperty(name);
  expect(child).toMatchObject(sessionNeeds);
  // Vertex routing defaults and the IPv4 preload are still applied.
  expect(child.CLAUDE_CODE_USE_VERTEX).toBeDefined();
  expect(child.CLOUD_ML_REGION).toBeDefined();
  expect(child.NODE_OPTIONS).toContain('ipv4-preload');
  for (const name of Object.keys(child))
    expect(name).not.toMatch(/^(MITZO_|CONTEXGIN_|APNS_|TELOS_|LOKI_|OTEL_|JIRA_|PUSHOVER_)/);
});
