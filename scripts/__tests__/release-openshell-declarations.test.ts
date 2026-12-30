import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as codex from '../../server/ordinary-local-codex-host-runtime.js';
import * as responses from '../../server/ordinary-local-responses-capabilities.js';
import * as vertex from '../../server/ordinary-local-vertex-capabilities.js';
import * as openshell from '../../server/ordinary-openshell-codex-entry-owner.js';
import * as shell from '../../server/openshell-runtime.js';
import * as native from '../../server/frozen-host-codex-executable.js';
import { ordinaryOpenShellCodexTarget } from '../../server/ordinary-openshell-codex-route.js';
import * as shellRoute from '../../server/ordinary-openshell-codex-route.js';
import { SUPPORTED_CODEX_CLI_VERSION } from '../../server/codex-app-server-client.js';
import {
  reviewedConnectionsRuntimeImplementationRevision,
  reviewedHandlerSourceArtifacts,
} from '../../server/connections/reviewed-handler-artifacts.js';
import {
  prepareRuntimeDeclarations,
  checkRuntimeDeclarations,
  readPrivateEnvironment,
} from '../lib/release-runtime-declarations.mjs';
import { readAcceptedOpenShellSource } from '../lib/release-openshell-source.mjs';
import { parse } from 'dotenv';
const runtime = { codex, responses, vertex, openshell, shell, shellRoute, native };
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fixture(
  wrappedRevision = false,
  currentSource = false,
  acceptedCodexVersion = SUPPORTED_CODEX_CLI_VERSION,
  /** Extra prior-release stack-lock fields, e.g. a pinned supervisor. */
  stackExtra: Record<string, unknown> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'release-shell-')));
  roots.push(root);
  const previous = join(root, 'previous'),
    candidate = join(root, 'candidate');
  for (const p of [previous, candidate, join(previous, '.runtime-targets')])
    mkdirSync(p, { mode: 0o700 });
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', candidate, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { encoding: 'utf8' },
    ).trim();
  git('init', '--quiet');
  mkdirSync(join(candidate, 'server/connections'), { recursive: true });
  mkdirSync(join(candidate, 'docs/spikes/openshell-codex'), { recursive: true });
  const revision = currentSource
      ? reviewedConnectionsRuntimeImplementationRevision
      : 'previous-reviewed-release',
    artifacts = currentSource
      ? reviewedHandlerSourceArtifacts
      : { '../offline.ts': 'a'.repeat(64) };
  const manifest =
    'export const reviewedConnectionsRuntimeImplementationRevision =' +
    (wrappedRevision ? '\n  ' : ' ') +
    "'" +
    revision +
    "';\nexport const reviewedHandlerSourceArtifacts = Object.freeze({\n" +
    Object.entries(artifacts)
      .map(([name, digest]) => `  '${name}': '${digest}',`)
      .join('\n') +
    '\n});\n';
  writeFileSync(join(candidate, 'server/connections/reviewed-handler-artifacts.ts'), manifest);
  const pin = join(candidate, 'docs/spikes/openshell-codex/runtime-codex-version');
  writeFileSync(pin, acceptedCodexVersion);
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--quiet',
    '-m',
    'accepted previous source',
  );
  const commit = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', commit);
  // The candidate checkout carries the current pin. The accepted prior
  // release's pin is read only from its Git blob.
  writeFileSync(pin, SUPPORTED_CODEX_CLI_VERSION + '\n');
  writeFileSync(
    join(previous, 'release.txt'),
    `source_commit=${commit}\nsource_tree=${git('rev-parse', 'HEAD^{tree}')}\n`,
  );
  const cli = join(previous, 'openshell'),
    policy = join(previous, 'policy.yaml'),
    stack = join(previous, 'stack.json');
  const bytes = Buffer.concat([
    Buffer.from('cffaedfe', 'hex'),
    Buffer.from('synthetic CLI, never executed'),
  ]);
  writeFileSync(cli, bytes, { mode: 0o700 });
  writeFileSync(policy, 'version: 1\n', { mode: 0o600 });
  const seedStackManifest = {
    ...stackExtra,
    policy: { sha256: createHash('sha256').update(readFileSync(policy)).digest('hex') },
  };
  writeFileSync(stack, JSON.stringify(seedStackManifest));
  const env = {
    MITZO_ORDINARY_OPENSHELL_CODEX_ENABLED: '1',
    MITZO_OPENSHELL_ENABLED: '1',
    MITZO_OPENSHELL_CLI: cli,
    MITZO_OPENSHELL_IMAGE: 'fixture-image',
    MITZO_OPENSHELL_POLICY: policy,
    MITZO_OPENSHELL_SEED: join(previous, 'seed'),
    MITZO_OPENSHELL_STACK_MANIFEST: stack,
    MITZO_OPENSHELL_WEB_SEARCH: 'disabled',
    OPENSHELL_GATEWAY: 'original-gateway',
    OPENSHELL_WORKSPACE: 'original-workspace',
    MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE: join(previous, '.runtime-targets/openshell.json'),
  };
  const cliSha256 = createHash('sha256').update(bytes).digest('hex');
  const declaration = {
    version: 1,
    targetId: 'original-shell',
    openaiApi: 'disabled' as const,
    runtimeContractRevision: hash([
      'ordinary-openshell-codex-owner-v1',
      revision,
      Object.entries(artifacts).sort(([a], [b]) => a.localeCompare(b)),
      acceptedCodexVersion,
      cliSha256,
      env.MITZO_OPENSHELL_IMAGE,
      seedStackManifest,
    ]),
  };
  writeFileSync(env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, JSON.stringify(declaration), {
    mode: 0o600,
  });
  const source =
    Object.entries(env)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join('\n') + '\nSECRET=synthetic-only\n';
  writeFileSync(join(candidate, '.env'), source, { mode: 0o600 });
  writeFileSync(join(previous, '.env'), source, { mode: 0o600 });
  return {
    candidate,
    previous,
    env,
    source,
    declaration,
    cli,
    cliSha256,
    policy,
    stack,
    seedStackManifest,
    commit,
    git,
  };
}
it('renews an OpenShell-only release after proving its original accepted CLI contract and preserves its target identity', () => {
  const f = fixture();
  expect(() => openshell.loadOrdinaryOpenShellCodexTarget(f.env)).toThrow();
  expect(() => checkRuntimeDeclarations(f.env, runtime)).toThrow();
  const target = ordinaryOpenShellCodexTarget({
    ...f.declaration,
    config: shell.openShellRuntimeConfig(f.env)!,
  });
  const result = prepareRuntimeDeclarations(f.candidate, f.source, runtime);
  expect(result.changed).toBe(true);
  expect(result.targets).toEqual([target]);
  const renewed = parse(readPrivateEnvironment(join(f.candidate, '.env')));
  expect(openshell.loadOrdinaryOpenShellCodexTarget(renewed)?.target).toEqual(target);
  expect(
    renewed.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE.startsWith(
      join(f.candidate, '.runtime-targets') + '/',
    ),
  ).toBe(true);
  expect({
    ...renewed,
    MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE: f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE,
  }).toEqual({ ...f.env, SECRET: 'synthetic-only' });
  expect(
    JSON.parse(readFileSync(f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
  ).toEqual(f.declaration);
  const unchanged = readPrivateEnvironment(join(f.candidate, '.env'));
  expect(prepareRuntimeDeclarations(f.candidate, unchanged, runtime).changed).toBe(false);
});
it.each([
  'binary',
  'policy',
  'stack',
  'unaccepted',
  'missing-release',
  'unsafe-selector',
  'changed-source',
])('refuses %s drift without rewriting the environment', (kind) => {
  const f = fixture();
  if (kind === 'binary')
    writeFileSync(
      f.cli,
      Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.from('changed CLI')]),
    );
  if (kind === 'policy') writeFileSync(f.policy, 'version: 2\n');
  if (kind === 'stack')
    writeFileSync(f.stack, JSON.stringify({ policy: { sha256: 'b'.repeat(64) } }));
  if (kind === 'unaccepted') f.git('update-ref', '-d', 'refs/remotes/origin/main');
  if (kind === 'missing-release') rmSync(join(f.previous, 'release.txt'));
  if (kind === 'unsafe-selector')
    chmodSync(f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 0o644);
  if (kind === 'changed-source')
    writeFileSync(join(f.previous, 'release.txt'), 'source_commit=' + 'b'.repeat(40) + '\n');
  expect(() => prepareRuntimeDeclarations(f.candidate, f.source, runtime)).toThrow();
  expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(f.source);
});
it('reads prior source only from accepted Git objects, never from executable release files', () => {
  const f = fixture();
  mkdirSync(join(f.previous, 'server/connections'), { recursive: true });
  writeFileSync(
    join(f.previous, 'server/connections/reviewed-handler-artifacts.ts'),
    'throw new Error("do not execute or trust me")',
  );
  expect(
    readAcceptedOpenShellSource(f.candidate, f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE)
      .revision,
  ).toBe('previous-reviewed-release');
});
it.each(['OPENSHELL_WORKSPACE', 'OPENSHELL_GATEWAY', 'MITZO_OPENSHELL_CLI'])(
  'refuses source renewal that would change the retained %s target identity',
  (name) => {
    const f = fixture();
    let next = 'another-namespace';
    if (name === 'MITZO_OPENSHELL_CLI') {
      next = join(f.previous, 'copied-cli');
      writeFileSync(next, readFileSync(f.cli), { mode: 0o700 });
    }
    const source = f.source + `${name}=${JSON.stringify(next)}\n`;
    writeFileSync(join(f.candidate, '.env'), source, { mode: 0o600 });
    expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
    expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
  },
);
it('accepts the wrapped revision literal used by previous accepted releases', () => {
  const f = fixture(true);
  expect(
    readAcceptedOpenShellSource(f.candidate, f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE)
      .revision,
  ).toBe('previous-reviewed-release');
});
it.each(['0.171.0', '0.160.0'])(
  'renews the OpenShell declaration across the reviewed %s to 0.178.0 Codex CLI upgrade',
  (accepted) => {
    // Deploy 3 regression: the accepted prior release pinned an earlier CLI and
    // the candidate pins 0.178.0. Update this case with the reviewed upgrade table.
    expect(SUPPORTED_CODEX_CLI_VERSION).toBe('0.178.0');
    const f = fixture(false, false, accepted);
    const config = shell.openShellRuntimeConfig(f.env)!;
    const target = ordinaryOpenShellCodexTarget({ ...f.declaration, config });
    const result = prepareRuntimeDeclarations(f.candidate, f.source, runtime);
    expect(result).toEqual({ changed: true, targets: [target] });
    const renewed = parse(readPrivateEnvironment(join(f.candidate, '.env')));
    expect(
      JSON.parse(readFileSync(renewed.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
    ).toEqual({
      ...f.declaration,
      runtimeContractRevision: openshell.ordinaryOpenShellCodexContractRevision(
        config,
        f.cliSha256,
      ),
    });
    // start.sh's check and the server's target loader both accept the renewed
    // declaration, with the original target id, namespace and API route.
    expect(checkRuntimeDeclarations(renewed, runtime)).toEqual([target]);
    expect(openshell.loadOrdinaryOpenShellCodexTarget(renewed)?.target).toEqual(target);
    expect({
      ...renewed,
      MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE: f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE,
    }).toEqual({ ...f.env, SECRET: 'synthetic-only' });
    // The prior release's selected declaration is never rewritten.
    expect(
      JSON.parse(readFileSync(f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
    ).toEqual(f.declaration);
    const unchanged = readPrivateEnvironment(join(f.candidate, '.env'));
    expect(prepareRuntimeDeclarations(f.candidate, unchanged, runtime).changed).toBe(false);
  },
);
it('admits only the exact reviewed (accepted, current) Codex pin pair', () => {
  expect(openshell.isReviewedOpenShellCodexCliUpgrade('0.171.0', '0.178.0')).toBe(true);
  expect(openshell.isReviewedOpenShellCodexCliUpgrade('0.160.0', '0.178.0')).toBe(true);
  expect(openshell.isReviewedOpenShellCodexCliUpgrade('0.178.0', '0.171.0')).toBe(false);
  expect(openshell.isReviewedOpenShellCodexCliUpgrade('0.171.0', '0.179.0')).toBe(false);
  expect(openshell.isReviewedOpenShellCodexCliUpgrade('0.172.0', '0.178.0')).toBe(false);
  expect(openshell.isReviewedOpenShellCodexCliUpgrade('0.159.0', '0.178.0')).toBe(false);
});
it.each(['0.159.0', '0.170.0', '0.172.0', '0.177.0'])(
  'refuses an unreviewed Codex CLI change from %s without rewriting the environment',
  (accepted) => {
    const f = fixture(false, false, accepted);
    expect(() => prepareRuntimeDeclarations(f.candidate, f.source, runtime)).toThrow();
    expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(f.source);
  },
);
it.each(['binary', 'policy', 'stack', 'namespace', 'image'])(
  'still refuses %s drift across the reviewed Codex CLI upgrade',
  (kind) => {
    const f = fixture(false, false, '0.160.0');
    let source = f.source;
    if (kind === 'binary')
      writeFileSync(
        f.cli,
        Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.from('changed CLI')]),
      );
    if (kind === 'policy') writeFileSync(f.policy, 'version: 2\n');
    if (kind === 'stack')
      writeFileSync(f.stack, JSON.stringify({ policy: { sha256: 'b'.repeat(64) } }));
    if (kind === 'namespace') source += 'OPENSHELL_WORKSPACE="another-namespace"\n';
    // A rebuilt image is adopted only through the candidate's accepted stack
    // lock (see the adoption tests below); an image selected without one fails.
    if (kind === 'image') source += 'MITZO_OPENSHELL_IMAGE="rebuilt-image"\n';
    writeFileSync(join(f.candidate, '.env'), source, { mode: 0o600 });
    expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
    expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
  },
);
/** Simulates create-release.sh selecting a rebuilt image from the candidate's
 * accepted stack lock while the prior release keeps the old image. */
function adoptImage(
  f: ReturnType<typeof fixture>,
  options: {
    codexVersion?: string;
    image?: string;
    lockImage?: string;
    commit?: boolean;
    dirtyAfterCommit?: boolean;
    outsideCandidate?: boolean;
    /** Extra top-level lock fields, outside what image staging rewrites. */
    lockExtra?: Record<string, unknown>;
    runtimeExtra?: Record<string, unknown>;
  } = {},
) {
  const lock = {
    ...options.lockExtra,
    policy: { sha256: createHash('sha256').update(readFileSync(f.policy)).digest('hex') },
    runtime: {
      ...options.runtimeExtra,
      image: options.lockImage ?? 'rebuilt-image',
      ...('codexVersion' in options
        ? options.codexVersion === undefined
          ? {}
          : { codexVersion: options.codexVersion }
        : { codexVersion: SUPPORTED_CODEX_CLI_VERSION }),
    },
  };
  return selectAcceptedLock(f, lock, { ...options, image: options.image ?? 'rebuilt-image' });
}
/** Commits the candidate's stack lock as accepted main and selects it (and an
 * optional image) in the candidate's .env, as create-release.sh does. */
function selectAcceptedLock(
  f: ReturnType<typeof fixture>,
  lock: Record<string, unknown>,
  options: {
    image?: string;
    commit?: boolean;
    dirtyAfterCommit?: boolean;
    outsideCandidate?: boolean;
  } = {},
) {
  const lockPath = join(f.candidate, 'infra/openshell/production-stack.lock.json');
  mkdirSync(join(f.candidate, 'infra/openshell'), { recursive: true });
  writeFileSync(lockPath, JSON.stringify(lock));
  if (options.commit !== false) {
    f.git('add', '.');
    f.git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--quiet',
      '-m',
      'accepted stack lock',
    );
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
  }
  if (options.dirtyAfterCommit)
    writeFileSync(
      lockPath,
      JSON.stringify({ ...lock, runtime: { ...(lock.runtime as object), extra: 1 } }),
    );
  let manifest = lockPath;
  if (options.outsideCandidate) {
    manifest = join(f.previous, 'copied-lock.json');
    writeFileSync(manifest, readFileSync(lockPath));
  }
  const source =
    f.source +
    (options.image === undefined
      ? ''
      : `MITZO_OPENSHELL_IMAGE=${JSON.stringify(options.image)}\n`) +
    `MITZO_OPENSHELL_STACK_MANIFEST=${JSON.stringify(manifest)}\n`;
  writeFileSync(join(f.candidate, '.env'), source, { mode: 0o600 });
  return source;
}
it('adopts a rebuilt image pinned by the accepted stack lock and keeps the target identity', () => {
  const f = fixture();
  const original = ordinaryOpenShellCodexTarget({
    ...f.declaration,
    config: shell.openShellRuntimeConfig(f.env)!,
  });
  // Fields image staging rewrites may change together with the image.
  const source = adoptImage(f, {
    runtimeExtra: {
      digest: `sha256:${'c'.repeat(64)}`,
      mitzoSourceCommit: 'd'.repeat(40),
      knowledgeRecipeSha256: 'e'.repeat(64),
    },
  });
  const result = prepareRuntimeDeclarations(f.candidate, source, runtime);
  expect(result).toEqual({ changed: true, targets: [original] });
  const renewed = parse(readPrivateEnvironment(join(f.candidate, '.env')));
  const config = shell.openShellRuntimeConfig(renewed)!;
  expect(config.image).toBe('rebuilt-image');
  expect(
    JSON.parse(readFileSync(renewed.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
  ).toEqual({
    ...f.declaration,
    runtimeContractRevision: openshell.ordinaryOpenShellCodexContractRevision(config, f.cliSha256),
  });
  expect(checkRuntimeDeclarations(renewed, runtime)).toEqual([original]);
  expect(
    JSON.parse(readFileSync(f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
  ).toEqual(f.declaration);
});
it.each([
  ['an undeclared image Codex version', { codexVersion: undefined }],
  ['an image Codex version other than the pin', { codexVersion: '0.160.0' }],
  ['an image the lock does not pin', { lockImage: 'other-image' }],
  ['an unaccepted lock', { commit: false }],
  ['a lock edited after acceptance', { dirtyAfterCommit: true }],
  ['a lock outside the candidate checkout', { outsideCandidate: true }],
  ['a lock that also changes the supervisor', { lockExtra: { supervisor: { image: 'other' } } }],
  ['a lock that also changes the base image', { runtimeExtra: { baseImage: 'other-base' } }],
] as const)('refuses image adoption from %s', (_, options) => {
  const f = fixture();
  const source = adoptImage(f, options);
  expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
  expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
});
it('does not let a still-current contract bypass namespace preservation on a new release', () => {
  const f = fixture(false, true);
  expect(openshell.loadOrdinaryOpenShellCodexTarget(f.env)?.target.targetId).toBe('original-shell');
  const source = f.source + 'OPENSHELL_WORKSPACE=another-namespace\n';
  writeFileSync(join(f.candidate, '.env'), source, { mode: 0o600 });
  expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
  expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
});

/** A prior release whose lock pins a supervisor built from one commit; its
 * runtime entry predates image Codex attestation, as production's does. */
const priorSupervisor = {
  image: 'supervisor:6ed9a64-old',
  digest: `sha256:${'1'.repeat(64)}`,
  sourceCommit: '6'.repeat(40),
};
const priorRuntime = { image: 'fixture-image', digest: `sha256:${'2'.repeat(64)}` };
function supervisorFixture() {
  return fixture(false, false, SUPPORTED_CODEX_CLI_VERSION, {
    runtime: priorRuntime,
    supervisor: priorSupervisor,
  });
}
const rebuiltSupervisor = {
  ...priorSupervisor,
  image: 'supervisor:6ed9a64-rebuilt',
  digest: `sha256:${'3'.repeat(64)}`,
};
it('adopts a supervisor rebuilt from the same source commit and keeps the target identity', () => {
  const f = supervisorFixture();
  const original = ordinaryOpenShellCodexTarget({
    ...f.declaration,
    config: shell.openShellRuntimeConfig(f.env)!,
  });
  // The runtime image is unchanged, so its prior acceptance still covers it.
  const source = selectAcceptedLock(f, { ...f.seedStackManifest, supervisor: rebuiltSupervisor });
  const result = prepareRuntimeDeclarations(f.candidate, source, runtime);
  expect(result).toEqual({ changed: true, targets: [original] });
  const renewed = parse(readPrivateEnvironment(join(f.candidate, '.env')));
  const config = shell.openShellRuntimeConfig(renewed)!;
  expect(config.seedStackManifest?.supervisor).toEqual(rebuiltSupervisor);
  expect(
    JSON.parse(readFileSync(renewed.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
  ).toEqual({
    ...f.declaration,
    runtimeContractRevision: openshell.ordinaryOpenShellCodexContractRevision(config, f.cliSha256),
  });
  expect(checkRuntimeDeclarations(renewed, runtime)).toEqual([original]);
  expect(
    JSON.parse(readFileSync(f.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE, 'utf8')),
  ).toEqual(f.declaration);
});
it.each([
  [
    'a different source commit',
    { supervisor: { ...rebuiltSupervisor, sourceCommit: '7'.repeat(40) } },
  ],
  [
    'a supervisor without a source commit',
    { supervisor: { image: 'x', digest: `sha256:${'3'.repeat(64)}` } },
  ],
  ['another supervisor field', { supervisor: { ...rebuiltSupervisor, platform: 'linux/amd64' } }],
  [
    'a runtime change without Codex attestation',
    {
      supervisor: rebuiltSupervisor,
      runtime: { ...priorRuntime, digest: `sha256:${'4'.repeat(64)}` },
    },
  ],
  [
    'a gateway change alongside the rebuild',
    { supervisor: rebuiltSupervisor, gateway: { version: 'other' } },
  ],
] as const)('refuses a supervisor rebuild with %s', (_, change) => {
  const f = supervisorFixture();
  const source = selectAcceptedLock(f, { ...f.seedStackManifest, ...change });
  expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
  expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
});
it.each([
  ['missing', undefined],
  ['malformed', 'not-a-commit'],
])('refuses a supervisor rebuild whose shared source commit is %s', (_, sourceCommit) => {
  // Prior and candidate agree on the source commit, so only the source-commit
  // check, not the unchanged-fields comparison, can refuse the rebuild.
  const prior = {
    image: priorSupervisor.image,
    digest: priorSupervisor.digest,
    ...(sourceCommit === undefined ? {} : { sourceCommit }),
  };
  const f = fixture(false, false, SUPPORTED_CODEX_CLI_VERSION, {
    runtime: priorRuntime,
    supervisor: prior,
  });
  const source = selectAcceptedLock(f, {
    ...f.seedStackManifest,
    supervisor: { ...prior, image: rebuiltSupervisor.image, digest: rebuiltSupervisor.digest },
  });
  expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
  expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
});
it('refuses an unaccepted supervisor rebuild', () => {
  const f = supervisorFixture();
  const source = selectAcceptedLock(
    f,
    { ...f.seedStackManifest, supervisor: rebuiltSupervisor },
    { commit: false },
  );
  expect(() => prepareRuntimeDeclarations(f.candidate, source, runtime)).toThrow();
  expect(readPrivateEnvironment(join(f.candidate, '.env'))).toBe(source);
});
