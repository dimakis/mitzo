import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  hasExactGlobalSetting,
  loadProductionConfig,
  validateStaticConfig,
  verifyAccountBindings,
  verifyOpenAiHeaderAuthentication,
  verifyPreparedSeed,
  verifyRuntimeImageCodex,
  canonicalJsonPayload,
} from '../../scripts/verify-openshell-production.mjs';

describe('runtime image Codex preflight', () => {
  const lock = (codexVersion?: string) => ({
    runtime: { image: 'localhost/mitzo:release-2', ...(codexVersion ? { codexVersion } : {}) },
  });
  it('requires an image declared by the stack lock to contain exactly the pin', () => {
    expect(verifyRuntimeImageCodex(lock('0.171.0'), 'codex-cli 0.171.0\n', '0.171.0\n')).toBe(
      '0.171.0',
    );
    expect(() => verifyRuntimeImageCodex(lock('0.171.0'), 'codex-cli 0.160.0', '0.171.0')).toThrow(
      'runtime image Codex version does not match the stack lock',
    );
    expect(() => verifyRuntimeImageCodex(lock('0.160.0'), 'codex-cli 0.160.0', '0.171.0')).toThrow(
      'stack lock Codex version does not match the runtime pin',
    );
  });
  it('reports an image from a lock staged before codexVersion existed', () => {
    expect(verifyRuntimeImageCodex(lock(), 'codex-cli 0.160.0', '0.171.0')).toBe('0.160.0');
  });
  it('refuses unreadable version output', () => {
    expect(() => verifyRuntimeImageCodex(lock('0.171.0'), '', '0.171.0')).toThrow(
      'runtime image Codex version is unreadable',
    );
  });
});

const manifest = {
  runtime: { image: 'localhost/mitzo:release-1' },
  defaults: { workspace: 'default', webSearch: 'live' },
  serviceProviders: [{ name: 'google-workspace' }, { name: 'github' }],
  providerPolicy: { automatic: ['github'], grantable: ['google-workspace'] },
};

const config = {
  MITZO_OPENSHELL_ENABLED: '1',
  MITZO_OPENSHELL_IMAGE: 'localhost/mitzo:release-1',
  MITZO_OPENSHELL_SERVICE_PROVIDERS: 'github',
  MITZO_OPENSHELL_GRANTABLE_SERVICE_PROVIDERS: 'google-workspace',
  MITZO_OPENSHELL_WEB_SEARCH: 'live',
  OPENSHELL_WORKSPACE: 'default',
};

function createFixtureReleaseScript(root: string): string {
  const source = readFileSync(new URL('../../scripts/create-release.sh', import.meta.url), 'utf8');
  const productionLock = 'LOCK_FILE="/tmp/com.mitzo.server.$(id -u).deploy.lock"';
  if (source.split(productionLock).length !== 2) throw new Error('Unexpected release lock guard');
  const fixtureLock = join(root, 'deployment.lock').replaceAll("'", "'\\''");
  const script = join(root, 'create-release.sh');
  writeFileSync(script, source.replace(productionLock, `LOCK_FILE='${fixtureLock}'`));
  return script;
}

/** A one-commit fixture repository holding only `paths` from this checkout's
 * HEAD, with `remote` as origin. The release journeys exercise real git, but
 * cloning, pushing and checking out the whole Mitzo tree dominated their cost
 * (several seconds per copy). The scripts read only these paths, and each
 * journey still proves full verification passes on the reduced tree. */
function createFixtureSource(source: string, remote: string, paths: string[]): string {
  const repoRoot = new URL('../..', import.meta.url).pathname;
  execFileSync('git', ['init', '-q', source]);
  const archive = execFileSync(
    'git',
    ['-C', repoRoot, 'archive', '--format=tar', 'HEAD', ...paths],
    {
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  execFileSync('tar', ['-x', '-C', source], { input: archive });
  execFileSync('git', ['-C', source, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', source, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', source, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', source, 'add', '-A']);
  execFileSync('git', [
    '-C',
    source,
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'fixture',
  ]);
  return repoRoot;
}

it('isolates the release fixture lock without changing the executable guard semantics', () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-release-lock-fixture-'));
  try {
    const script = createFixtureReleaseScript(root);
    const fixtureSource = readFileSync(script, 'utf8');
    const canonicalSource = readFileSync(
      new URL('../../scripts/create-release.sh', import.meta.url),
      'utf8',
    );
    const fixtureLock = `LOCK_FILE='${join(root, 'deployment.lock').replaceAll("'", "'\\''")}'`;
    expect(fixtureSource).toContain(fixtureLock);
    expect(fixtureSource).not.toContain('LOCK_FILE="/tmp/com.mitzo.server.');
    expect(
      fixtureSource.replace(fixtureLock, 'LOCK_FILE="/tmp/com.mitzo.server.$(id -u).deploy.lock"'),
    ).toBe(canonicalSource);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('OpenShell production bundle validation', () => {
  const headerProfile = {
    credentials: [
      { env_vars: ['OPENAI_API_KEY'], auth_style: 'bearer', header_name: 'authorization' },
    ],
    endpoints: [
      {
        host: 'api.openai.com',
        port: 443,
        protocol: 'rest',
        enforcement: 'enforce',
        request_body_credential_rewrite: false,
        allow_uninspected_credentials: false,
      },
    ],
  };

  it('accepts inspected OpenAI header authentication without body substitution', () => {
    expect(() => verifyOpenAiHeaderAuthentication(headerProfile)).not.toThrow();
  });

  it.each(['request_body_credential_rewrite', 'allow_uninspected_credentials'])(
    'rejects live OpenAI profile drift enabling %s',
    (flag) => {
      const profile = {
        ...headerProfile,
        endpoints: [{ ...headerProfile.endpoints[0], [flag]: true }],
      };
      expect(() => verifyOpenAiHeaderAuthentication(profile)).toThrow(/OpenAI/);
    },
  );

  it('keeps the checked-in policy and provider profile explicitly inspected', () => {
    const policy = load(
      readFileSync(
        new URL(
          '../../docs/spikes/openshell-codex/openshell-openai-api-policy.yaml',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      network_policies: { openai_api: { endpoints: Array<Record<string, unknown>> } };
    };
    const profile = load(
      readFileSync(
        new URL(
          '../../docs/spikes/openshell-codex/openai-keychain-spike-profile.yaml',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;

    expect(policy.network_policies.openai_api.endpoints[0]).toMatchObject({
      request_body_credential_rewrite: false,
      allow_uninspected_credentials: false,
    });
    expect(() => verifyOpenAiHeaderAuthentication(profile)).not.toThrow();
  });

  it('accepts omitted false-default flags from the gateway protobuf export', () => {
    const endpoint: Record<string, unknown> = { ...headerProfile.endpoints[0] };
    delete endpoint.request_body_credential_rewrite;
    delete endpoint.allow_uninspected_credentials;
    expect(() =>
      verifyOpenAiHeaderAuthentication({ ...headerProfile, endpoints: [endpoint] }),
    ).not.toThrow();
  });

  it.each(['request_body_credential_rewrite', 'allow_uninspected_credentials'])(
    'rejects live OpenAI profile drift enabling %s',
    (flag) => {
      const endpoint: Record<string, unknown> = { ...headerProfile.endpoints[0], [flag]: true };
      expect(() =>
        verifyOpenAiHeaderAuthentication({ ...headerProfile, endpoints: [endpoint] }),
      ).toThrow(/OpenAI/);
    },
  );

  it('rejects missing bearer-header metadata and non-inspected endpoints', () => {
    expect(() => verifyOpenAiHeaderAuthentication({ ...headerProfile, credentials: [] })).toThrow(
      /OpenAI/,
    );
    expect(() => verifyOpenAiHeaderAuthentication({ ...headerProfile, endpoints: [] })).toThrow(
      /OpenAI/,
    );
    expect(() =>
      verifyOpenAiHeaderAuthentication({
        ...headerProfile,
        endpoints: [{ ...headerProfile.endpoints[0], protocol: 'tcp' }],
      }),
    ).toThrow(/OpenAI/);
  });

  it('matches only active global settings with exact values', () => {
    expect(hasExactGlobalSetting('providers_v2_enabled = true', 'providers_v2_enabled', true)).toBe(
      true,
    );
    expect(
      hasExactGlobalSetting('# providers_v2_enabled = true', 'providers_v2_enabled', true),
    ).toBe(false);
    expect(
      hasExactGlobalSetting('providers_v2_enabled = trueish', 'providers_v2_enabled', true),
    ).toBe(false);
    expect(
      hasExactGlobalSetting(
        '# providers_v2_enabled = true\nproviders_v2_enabled = false',
        'providers_v2_enabled',
        true,
      ),
    ).toBe(false);
  });

  it('makes the release env authoritative over inherited deploy variables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mitzo-release-env-'));
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'MITZO_OPENSHELL_IMAGE=release-image\n');

    expect(
      loadProductionConfig(envPath, { MITZO_OPENSHELL_IMAGE: 'stale-shell-image' })
        .MITZO_OPENSHELL_IMAGE,
    ).toBe('release-image');
  });

  it('accepts only a prepared seed matching the enabled stack lock', () => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-enabled-seed-'));
    const seed = join(root, 'mgmt');
    mkdirSync(seed);
    writeFileSync(join(root, 'baseline.json'), '{"startingCommit":"mgmt-commit"}\n');

    expect(config.MITZO_OPENSHELL_ENABLED).toBe('1');
    expect(() => verifyPreparedSeed(seed, 'mgmt-commit')).not.toThrow();
    expect(() => verifyPreparedSeed(seed, 'different-commit')).toThrow(
      'prepared seed commit does not match the stack lock',
    );
  });

  it('accepts a pinned image and exact provider ordering', () => {
    expect(validateStaticConfig(config, manifest)).toEqual({
      enabled: true,
      image: 'localhost/mitzo:release-1',
      configuredProviders: ['github'],
      grantableProviders: ['google-workspace'],
    });
  });

  it('rejects overlapping automatic and grantable provider policies', () => {
    const overlapping = {
      ...manifest,
      providerPolicy: { automatic: ['github'], grantable: ['github'] },
    };
    expect(() =>
      validateStaticConfig(
        {
          ...config,
          MITZO_OPENSHELL_GRANTABLE_SERVICE_PROVIDERS: 'github',
        },
        overlapping,
      ),
    ).toThrow('overlap');
  });

  it('pins the production service-provider contract for GWS and GitHub CLI', () => {
    const lock = JSON.parse(
      readFileSync(
        new URL('../../infra/openshell/production-stack.lock.json', import.meta.url),
        'utf8',
      ),
    );
    expect(lock.runtime.requiredBinaries).toEqual([
      '/usr/bin/codex',
      '/usr/bin/gws',
      '/usr/bin/gh',
    ]);
    expect(lock.serviceProviders).toEqual([
      {
        name: 'google-workspace',
        type: 'mitzo-google-workspace-spike',
        credentialKeys: ['GOOGLE_WORKSPACE_CLI_TOKEN'],
      },
      { name: 'github', type: 'github', credentialKeys: ['GITHUB_TOKEN'] },
    ]);
    expect(lock.providerPolicy).toEqual({
      automatic: ['github'],
      grantable: ['google-workspace'],
    });
    const example = loadProductionConfig(
      new URL('../../infra/openshell/production.env.example', import.meta.url).pathname,
      {},
    );
    expect(example.MITZO_OPENSHELL_IMAGE).toBe(lock.runtime.image);
  });

  it.each(['localhost/mitzo', 'localhost/mitzo:latest', 'localhost/mitzo:dev'])(
    'rejects mutable image reference %s',
    (image) => {
      expect(() =>
        validateStaticConfig({ ...config, MITZO_OPENSHELL_IMAGE: image }, manifest),
      ).toThrow();
    },
  );

  it('requires brokered subscription fields to match the gateway provider', () => {
    const provider = { name: 'personal-chatgpt', id: 'provider-1' };
    const account = {
      id: 'personal',
      provider: 'openai-codex',
      sandboxProvider: provider.name,
      sandboxProviderType: 'openai-codex-oauth',
      sandboxProviderId: provider.id,
      sandboxGrantId: 'grant-1',
    };
    expect(() => verifyAccountBindings([account], [provider])).not.toThrow();
    expect(() =>
      verifyAccountBindings([{ ...account, credentialRef: '/host/login' }], [provider]),
    ).toThrow(/mixes host/);
    expect(() =>
      verifyAccountBindings([{ ...account, sandboxGrantId: undefined }], [provider]),
    ).toThrow(/incomplete/);
  });

  const hostLogin = {
    id: 'host-personal',
    provider: 'openai-codex',
    credentialRef: '/private/mitzo/chatgpt-login',
    email: 'operator@example.test',
    planType: 'pro',
  };

  it('accepts a separately enabled host login alongside existing sandbox accounts', () => {
    const provider = { name: 'personal-chatgpt', id: 'provider-1' };
    const broker = {
      id: 'sandbox-personal',
      provider: 'openai-codex',
      sandboxProvider: provider.name,
      sandboxProviderType: 'openai-codex-oauth',
      sandboxProviderId: provider.id,
      sandboxGrantId: 'grant-1',
    };
    const api = { id: 'work', provider: 'openai', sandboxProvider: 'work-api' };
    const providers = [provider, { name: 'work-api', id: 'provider-2' }];
    expect(() =>
      verifyAccountBindings([hostLogin, broker, api], providers, { hostCodexEnabled: true }),
    ).not.toThrow();
    expect(() => verifyAccountBindings([hostLogin], [])).toThrow(/sandboxProvider/);
    expect(() => verifyAccountBindings([hostLogin], [], { hostCodexEnabled: false })).toThrow(
      /sandboxProvider/,
    );
    expect(() =>
      verifyAccountBindings([hostLogin, { ...broker, sandboxGrantId: undefined }], providers, {
        hostCodexEnabled: true,
      }),
    ).toThrow(/incomplete/);
    expect(() =>
      verifyAccountBindings([hostLogin, { ...api, sandboxProvider: 'missing' }], providers, {
        hostCodexEnabled: true,
      }),
    ).toThrow(/missing sandbox provider/);
  });

  it.each([
    { credentialRef: 'relative/login' },
    { credentialRef: undefined },
    { email: '' },
    { email: undefined },
    { planType: ' API ' },
    { planType: '' },
    { workspaceId: 'workspace-1' },
    { nativeAuth: 'sandbox-chatgpt' },
    { sandboxProvider: 'partial-broker' },
    { sandboxProviderType: 'openai-codex-oauth' },
    { sandboxProviderId: 'provider-1' },
    { sandboxGrantId: 'grant-1' },
    { sandboxGrantId: null },
    { provider: 'openai' },
  ])('does not exempt unsupported or mixed host profiles: %j', (override) => {
    expect(() =>
      verifyAccountBindings([{ ...hostLogin, ...override }], [], { hostCodexEnabled: true }),
    ).toThrow();
  });

  it('keeps the OpenAI API-key profile on REST without a conflicting websocket endpoint', () => {
    const profile = readFileSync(
      new URL(
        '../../docs/spikes/openshell-codex/openai-keychain-spike-profile.yaml',
        import.meta.url,
      ),
      'utf8',
    );
    expect(profile).toContain('protocol: rest');
    expect(profile).not.toContain('protocol: websocket');
  });

  it('permits Docs and Slides authoring while keeping other Google endpoints read-only', () => {
    const profile = load(
      readFileSync(
        new URL(
          '../../docs/spikes/openshell-codex/google-workspace-spike-profile.yaml',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      credentials: Array<{ refresh: { scopes: string[] } }>;
      endpoints: Array<{
        host: string;
        access?: string;
        protocol: string;
        tls: string;
        enforcement: string;
        rules?: Array<{ allow: { method: string; path: string } }>;
      }>;
    };
    expect(profile.credentials[0].refresh.scopes).toEqual([
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/documents',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/spreadsheets.readonly',
      'https://www.googleapis.com/auth/presentations',
    ]);
    for (const host of ['www.googleapis.com', 'gmail.googleapis.com', 'sheets.googleapis.com'])
      expect(profile.endpoints.find((endpoint) => endpoint.host === host)).toMatchObject({
        access: 'read-only',
        protocol: 'rest',
        tls: 'terminate',
        enforcement: 'enforce',
      });
    expect(profile.endpoints.find((endpoint) => endpoint.host === 'docs.googleapis.com')).toEqual({
      host: 'docs.googleapis.com',
      port: 443,
      protocol: 'rest',
      tls: 'terminate',
      enforcement: 'enforce',
      rules: [
        { allow: { method: 'GET', path: '/v1/documents/**' } },
        { allow: { method: 'POST', path: '/v1/documents' } },
        { allow: { method: 'POST', path: '/v1/documents/*:batchUpdate' } },
      ],
    });
    expect(profile.endpoints.find((endpoint) => endpoint.host === 'slides.googleapis.com')).toEqual(
      {
        host: 'slides.googleapis.com',
        port: 443,
        protocol: 'rest',
        tls: 'terminate',
        enforcement: 'enforce',
        rules: [
          { allow: { method: 'GET', path: '/v1/presentations/**' } },
          { allow: { method: 'POST', path: '/v1/presentations' } },
          { allow: { method: 'POST', path: '/v1/presentations/*:batchUpdate' } },
        ],
      },
    );
  });

  it('starts the Podman machine before OpenShell production preflight', () => {
    const deploy = readFileSync(new URL('../../scripts/deploy.sh', import.meta.url), 'utf8');
    const readiness = deploy.indexOf("podman machine inspect --format '{{.State}}'");
    const preflight = deploy.indexOf('node scripts/verify-openshell-production.mjs');
    expect(readiness).toBeGreaterThan(-1);
    expect(preflight).toBeGreaterThan(readiness);
  });

  it('keeps release creation serialized, remote-complete, and atomic', () => {
    const release = readFileSync(
      new URL('../../scripts/create-release.sh', import.meta.url),
      'utf8',
    );
    expect(release).toContain('+refs/heads/main:refs/remotes/origin/main');
    expect(release).not.toContain('+refs/heads/*:refs/remotes/origin/*');
    expect(release).toContain('is not current origin/main');
    expect(release).toContain('canonical runtime .env is missing');
    expect(release).toContain('MITZO_RELEASE_SEED is not a directory');
    expect(release).toContain('MITZO_RELEASE_SEED has no sibling baseline.json');
    expect(release).toContain('rewrite_env_value MITZO_OPENSHELL_SEED "$RELEASE_SEED"');
    expect(release).toContain(
      'bash "$RELEASE_DIR/scripts/link-release-certs.sh" "$RUNTIME_ROOT" "$RELEASE_ROOT" "$RELEASE_DIR"',
    );
    expect(release).not.toContain('ln -s "$RUNTIME_ROOT/certs"');
    expect(release).toContain('shlock -f "$LOCK_FILE" -p "$$"');
    expect(release).toContain('LOCK_FILE="/tmp/com.mitzo.server.$(id -u).deploy.lock"');
    expect(release).not.toContain('LOCK_FILE="$RELEASE_ROOT');
    expect(release).toContain('mktemp -d "$RELEASE_ROOT/.build.XXXXXX"');
    expect(release).toContain(
      'MITZO_OPENSHELL_STACK_MANIFEST "$FINAL_RELEASE_DIR/infra/openshell/production-stack.lock.json"',
    );
    expect(release.indexOf('node scripts/verify-openshell-production.mjs .env')).toBeLessThan(
      release.indexOf(
        'MITZO_OPENSHELL_STACK_MANIFEST "$FINAL_RELEASE_DIR/infra/openshell/production-stack.lock.json"',
      ),
    );
    expect(release.indexOf('mv "$RELEASE_DIR" "$FINAL_RELEASE_DIR"')).toBeGreaterThan(
      release.indexOf('node scripts/verify-openshell-production.mjs .env'),
    );
    // The canonical selects the live release's declarations only after a
    // successful deploy, and before retention decides what to keep.
    const deploy = release.indexOf('MITZO_RELEASE_DEPLOY_LOCK_PID="$$" ./scripts/deploy.sh');
    const select = release.indexOf(
      'scripts/select-release-declarations.mjs" --release "$RELEASE_DIR"',
    );
    const prune = release.indexOf('scripts/prune-releases.mjs" --root');
    expect(deploy).toBeGreaterThan(-1);
    expect(select).toBeGreaterThan(deploy);
    expect(prune).toBeGreaterThan(select);
    expect(release).toContain('--runtime-env "$RUNTIME_ROOT/.env"');
    const guard = readFileSync(
      new URL('../../scripts/assert-deployable.sh', import.meta.url),
      'utf8',
    );
    expect(guard).toContain('fetch --prune "$DEPLOY_REMOTE"');
    expect(guard).toContain('"refs/remotes/$DEPLOY_REMOTE"');
  });

  it('stages image, seed, lock, and verification as one reviewed operation', () => {
    const stage = readFileSync(
      new URL('../../scripts/stage-openshell-release.sh', import.meta.url),
      'utf8',
    );
    expect(stage).toContain('status --porcelain');
    expect(stage).toContain('+refs/heads/main:refs/remotes/origin/main');
    expect(stage).toContain('HEAD $head is not current origin/main $main');
    expect(stage).toContain('build-mgmt-runtime.sh');
    expect(stage).toContain('prepare-mgmt-seed.sh');
    expect(stage).toContain('podman run --rm --network none');
    expect(stage).toContain('/usr/libexec/mitzo/attest-knowledge-runtime.py');
    expect(stage).toContain('runtime-resolution-contract.py');
    expect(stage).toContain('export MGMT_DYNAMIC_SEED=1');
    expect(stage.indexOf('export MGMT_DYNAMIC_SEED=1')).toBeLessThan(
      stage.indexOf('"$repo_root/docs/spikes/openshell-codex/prepare-mgmt-seed.sh"'),
    );

    expect(stage).toContain('legacy todo skill survived in prepared seed');
    expect(stage).toContain('policy_digest=');
    expect(stage).toContain('update-openshell-release-lock.mjs');
    expect(stage).toContain('server/__tests__/openshell-production-config.test.ts');
    expect(stage).toContain('npm run build:server');
  });

  it('refreshes publication and main ancestry before accepting a release', () => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-deploy-guard-'));
    const remote = join(root, 'origin.git');
    const source = join(root, 'source');
    const release = join(root, 'release');

    execFileSync('git', ['init', '--bare', remote]);
    // The guard reads only git state and its own script.
    const repoRoot = createFixtureSource(source, remote, ['scripts/assert-deployable.sh']);
    cpSync(
      join(repoRoot, 'scripts/assert-deployable.sh'),
      join(source, 'scripts/assert-deployable.sh'),
    );
    execFileSync('git', ['-C', source, 'add', 'scripts/assert-deployable.sh']);
    execFileSync('git', [
      '-C',
      source,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'deploy guard fixture',
    ]);
    execFileSync('git', ['-C', source, 'push', 'origin', 'HEAD:refs/heads/main']);
    const main = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    execFileSync('git', [
      '-C',
      source,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'published feature',
    ]);
    const feature = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', source, 'push', 'origin', 'HEAD:refs/heads/review-fixture']);
    execFileSync('git', ['clone', '--no-local', remote, release]);
    execFileSync('git', ['-C', release, 'checkout', '--detach', feature]);
    const tree = execFileSync('git', ['-C', release, 'rev-parse', 'HEAD^{tree}'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(
      join(release, 'release.txt'),
      `source_commit=${feature}\nbase_main=${main}\nsource_tree=${tree}\n`,
    );

    let result = spawnSync('bash', [join(release, 'scripts/assert-deployable.sh')], {
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);

    execFileSync('git', ['-C', source, 'push', 'origin', '--delete', 'review-fixture']);
    result = spawnSync('bash', [join(release, 'scripts/assert-deployable.sh')], {
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is not published on a remote branch');

    execFileSync('git', ['-C', source, 'push', 'origin', `${feature}:refs/heads/review-fixture`]);
    execFileSync('git', ['-C', source, 'checkout', '--detach', main]);
    execFileSync('git', [
      '-C',
      source,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'new main',
    ]);
    execFileSync('git', ['-C', source, 'push', 'origin', 'HEAD:refs/heads/main']);
    result = spawnSync('bash', [join(release, 'scripts/assert-deployable.sh')], {
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not contain current origin/main');
  }, 15_000);

  it('releases only current origin/main from a detached checkout', () => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-detached-release-'));
    const releaseScript = createFixtureReleaseScript(root);
    const remote = join(root, 'origin.git');
    const source = join(root, 'source');
    const releases = join(root, 'releases');
    const bin = join(root, 'bin');
    const marker = join(root, 'publication-verified');
    const preparedSeed = join(root, 'prepared-seed');
    const seed = join(preparedSeed, 'mgmt');
    const accounts = join(root, 'accounts.json');

    execFileSync('git', ['init', '--bare', remote]);
    // Everything the release script and its production verification read from
    // the release checkout; the successful run below proves this is sufficient.
    const repoRoot = createFixtureSource(source, remote, [
      'scripts/link-release-certs.sh',
      'scripts/verify-openshell-production.mjs',
      'scripts/lib',
      'infra/openshell',
      'docs/spikes/openshell-codex/runtime-codex-version',
      'docs/spikes/openshell-codex/openshell-openai-api-policy.yaml',
      'com.mitzo.server.plist',
    ]);
    const stack = JSON.parse(
      readFileSync(join(source, 'infra/openshell/production-stack.lock.json'), 'utf8'),
    );
    writeFileSync(join(source, 'scripts/deploy.sh'), '#!/bin/sh\nexit 73\n');
    chmodSync(join(source, 'scripts/deploy.sh'), 0o755);
    execFileSync('git', ['-C', source, 'add', 'scripts/deploy.sh']);
    execFileSync('git', [
      '-C',
      source,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'fixture main',
    ]);
    execFileSync('git', ['-C', source, 'push', 'origin', 'HEAD:refs/heads/main']);
    execFileSync('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    execFileSync('git', ['-C', source, 'remote', 'set-head', 'origin', '-a']);
    const mainRevision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', source, 'checkout', '--detach', mainRevision]);
    mkdirSync(seed, { recursive: true });
    const sha = (value: string) => createHash('sha256').update(value).digest('hex');
    const files: Record<string, { sha256: string; mode: string }> = {};
    mkdirSync(join(seed, 'memory/manifest'), { recursive: true });
    for (const name of ['index.json', 'wikilinks.json', 'by_type.json', 'by_tag.json']) {
      const content = JSON.stringify({ sourceCommit: stack.runtime.mgmtSourceCommit });
      const path = `memory/manifest/${name}`;
      writeFileSync(join(seed, path), content);
      chmodSync(join(seed, path), 0o644);
      files[path] = { sha256: sha(content), mode: '0644' };
    }
    const payload = {
      startingCommit: stack.runtime.mgmtSourceCommit,
      runtimeBaseCommit: stack.runtime.mgmtSourceCommit,
      runtimeDependencyProjectionSha256: stack.runtime.dependencyProjectionSha256,
      knowledgeSchemaVersion: stack.runtime.knowledgeSchemaVersion,
      knowledgeCompilerSha256: stack.runtime.knowledgeCompilerSha256,
      knowledgeRecipeSha256: stack.runtime.knowledgeRecipeSha256,
      runtimeJiraInputsSha256: stack.runtime.jiraRuntimeInputsSha256,
      files,
    };
    const baseline = { ...payload, payloadSha256: sha(canonicalJsonPayload(payload)) };
    const baselineBytes = JSON.stringify(baseline);
    writeFileSync(join(preparedSeed, 'baseline.json'), baselineBytes);
    const record = {
      schemaVersion: 1,
      builderCommit: mainRevision,
      sourceCommit: baseline.startingCommit,
      payloadSha256: baseline.payloadSha256,
      baselineSha256: sha(baselineBytes),
      runtimeImage: stack.runtime.image,
      runtimeDigest: stack.runtime.digest,
      ...Object.fromEntries(
        Object.entries(baseline).filter(
          ([key]) => !['files', 'startingCommit', 'payloadSha256'].includes(key),
        ),
      ),
      validation: { pinnedBuilder: true, runtimeContract: true, manifestProvenance: true },
    };
    writeFileSync(join(preparedSeed, 'publication.json'), JSON.stringify(record));
    const current = join(root, 'current');
    symlinkSync(preparedSeed, current, 'dir');
    const logicalSeed = join(current, 'mgmt');
    writeFileSync(accounts, '[]\n');
    mkdirSync(bin);
    const openshell = join(bin, 'openshell');
    const podman = join(bin, 'podman');
    writeFileSync(
      join(source, '.env'),
      [
        'MITZO_OPENSHELL_ENABLED=1',
        'MITZO_OPENSHELL_SEED=/unchanged/canonical/seed',
        // A path into a release retention already pruned; the release selects its own.
        'MITZO_CONNECTIONS_GITHUB_PROBE_POLICY=/pruned-release/mitzo-github-probe-policy.yaml',
        `MITZO_ACCOUNT_PROFILES_FILE=${accounts}`,
        `MITZO_OPENSHELL_CLI=${openshell}`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(bin, 'shlock'),
      '#!/bin/sh\nlock=""\nwhile [ "$#" -gt 0 ]; do case "$1" in -f) lock="$2"; shift 2;; *) shift;; esac; done\n( set -C; : > "$lock" ) 2>/dev/null || exit 1\n',
    );
    writeFileSync(
      join(bin, 'npm'),
      '#!/bin/sh\nref="refs/remotes/origin/$EXPECTED_BRANCH"\ngit show-ref --verify "$ref" >/dev/null || exit 71\ngit merge-base --is-ancestor "$EXPECTED_REVISION" "$ref" || exit 72\nif [ -n "${EXPECTED_SEED-}" ]; then grep -Fx "MITZO_OPENSHELL_SEED=$EXPECTED_SEED" .env >/dev/null || exit 74; fi\nprintf ok > "$MARKER"\nif [ "${VERIFY_RELEASE-}" = 1 ]; then ln -s "$TEST_NODE_MODULES" node_modules; exit 0; fi\nexit 73\n',
    );
    writeFileSync(
      openshell,
      '#!/bin/sh\ncase "$*" in\n  "gateway info -o json") printf \'{"version":"%s","compute_drivers":[{"name":"podman","capabilities":{"driver_version":"%s"}}]}\\n\' "$EXPECTED_GATEWAY" "$EXPECTED_DRIVER" ;;\n  "settings get --global") printf \'providers_v2_enabled = true\\n\' ;;\n  "provider list -o json") printf \'[{"name":"google-workspace","type":"mitzo-google-workspace-spike","credential_keys":["GOOGLE_WORKSPACE_CLI_TOKEN"]},{"name":"github","type":"github","credential_keys":["GITHUB_TOKEN"]}]\\n\' ;;\n  *) exit 75 ;;\nesac\n',
    );
    writeFileSync(
      podman,
      '#!/bin/sh\nif [ "$1" = run ]; then case "$*" in *" --version") printf \'codex-cli %s\\n\' "$EXPECTED_IMAGE_CODEX" ;; esac; exit 0; fi\n[ "$1 $2" = "image inspect" ] || exit 76\ncase "$3|$5" in\n  "$EXPECTED_IMAGE|{{.Digest}}") printf \'%s\\n\' "$EXPECTED_IMAGE_DIGEST" ;;\n  "$EXPECTED_IMAGE|{{json .Labels}}") printf \'{"io.mitzo.source-commit":"%s","io.mitzo.mgmt-source-commit":"%s","io.mitzo.openshell.base-image":"%s"}\\n\' "$EXPECTED_MITZO_COMMIT" "$EXPECTED_MGMT_COMMIT" "$EXPECTED_BASE_IMAGE" ;;\n  "$EXPECTED_SUPERVISOR|{{.Digest}}"|"localhost/openshell/supervisor:dev|{{.Digest}}") printf \'%s\\n\' "$EXPECTED_SUPERVISOR_DIGEST" ;;\n  "$EXPECTED_SUPERVISOR|{{ index .Labels \\"org.opencontainers.image.revision\\" }}") printf \'%s\\n\' "$EXPECTED_SUPERVISOR_COMMIT" ;;\n  *) exit 77 ;;\nesac\n',
    );
    writeFileSync(
      join(bin, 'npx'),
      '#!/bin/sh\n[ "$*" = "--yes --package=npm@11.18.0 npm ci" ] || exit 78\nexec npm ci\n',
    );
    chmodSync(join(bin, 'npx'), 0o755);
    chmodSync(join(bin, 'shlock'), 0o755);
    chmodSync(join(bin, 'npm'), 0o755);
    chmodSync(openshell, 0o755);
    chmodSync(podman, 0o755);

    const verificationEnv = {
      VERIFY_RELEASE: '1',
      TEST_NODE_MODULES: join(repoRoot, 'node_modules'),
      PODMAN: podman,
      EXPECTED_GATEWAY: stack.gateway.version,
      EXPECTED_DRIVER: stack.gateway.driverVersion,
      EXPECTED_IMAGE: stack.runtime.image,
      EXPECTED_IMAGE_DIGEST: stack.runtime.digest,
      EXPECTED_MITZO_COMMIT: stack.runtime.mitzoSourceCommit,
      EXPECTED_MGMT_COMMIT: stack.runtime.mgmtSourceCommit,
      EXPECTED_BASE_IMAGE: stack.runtime.baseImage,
      EXPECTED_SUPERVISOR: stack.supervisor.image,
      EXPECTED_SUPERVISOR_DIGEST: stack.supervisor.digest,
      EXPECTED_SUPERVISOR_COMMIT: stack.supervisor.sourceCommit,
      EXPECTED_IMAGE_CODEX: stack.runtime.codexVersion ?? '0.160.0',
    };

    const result = spawnSync('bash', [releaseScript, mainRevision], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        MITZO_SOURCE_ROOT: source,
        MITZO_RUNTIME_ROOT: source,
        MITZO_RELEASE_ROOT: releases,
        EXPECTED_REVISION: mainRevision,
        EXPECTED_BRANCH: 'main',
        EXPECTED_SEED: logicalSeed,
        MARKER: marker,
        MITZO_RELEASE_SEED: logicalSeed,
        ...verificationEnv,
      },
      encoding: 'utf8',
    });

    expect(result.status, result.stderr).toBe(73);
    expect(readFileSync(marker, 'utf8')).toBe('ok');
    expect(readFileSync(join(source, '.env'), 'utf8')).toContain(
      'MITZO_OPENSHELL_SEED=/unchanged/canonical/seed',
    );
    const released = join(releases, `main-${mainRevision.slice(0, 12)}`);
    expect(readFileSync(join(released, '.env'), 'utf8')).toContain(
      `MITZO_CONNECTIONS_GITHUB_PROBE_POLICY=${released}/infra/openshell/providers/mitzo-github-probe-policy.yaml`,
    );

    unlinkSync(join(preparedSeed, 'publication.json'));
    const missingRecord = spawnSync('bash', [releaseScript, mainRevision], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        MITZO_SOURCE_ROOT: source,
        MITZO_RUNTIME_ROOT: source,
        MITZO_RELEASE_ROOT: join(root, 'missing-record-releases'),
        MITZO_RELEASE_SEED: logicalSeed,
      },
      encoding: 'utf8',
    });
    expect(missingRecord.status).not.toBe(0);
    expect(missingRecord.stderr).toContain('dynamic seed has no publisher record');
    writeFileSync(join(preparedSeed, 'publication.json'), JSON.stringify(record));
    writeFileSync(
      join(preparedSeed, 'baseline.json'),
      JSON.stringify({ ...baseline, runtimeBaseCommit: '0'.repeat(40) }),
    );
    const mismatchResult = spawnSync('bash', [releaseScript, mainRevision], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        MITZO_SOURCE_ROOT: source,
        MITZO_RUNTIME_ROOT: source,
        MITZO_RELEASE_ROOT: join(root, 'mismatch-releases'),
        EXPECTED_REVISION: mainRevision,
        EXPECTED_BRANCH: 'main',
        EXPECTED_SEED: seed,
        MARKER: join(root, 'mismatch-publication-verified'),
        MITZO_RELEASE_SEED: seed,
        ...verificationEnv,
      },
      encoding: 'utf8',
    });
    expect(mismatchResult.status).not.toBe(0);
    expect(mismatchResult.stderr).toContain(
      'prepared seed runtime base does not match the stack lock',
    );

    execFileSync('git', [
      '-C',
      source,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'published feature',
    ]);
    const featureRevision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', source, 'push', 'origin', 'HEAD:refs/heads/review-fixture']);
    const featureResult = spawnSync('bash', [releaseScript, featureRevision], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        MITZO_SOURCE_ROOT: source,
        MITZO_RUNTIME_ROOT: source,
        MITZO_RELEASE_ROOT: join(root, 'feature-releases'),
      },
      encoding: 'utf8',
    });
    expect(featureResult.status).not.toBe(0);
    expect(featureResult.stderr).toContain('is not current origin/main');
  }, 15_000);
});
