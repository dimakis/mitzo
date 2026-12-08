import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
  chmodSync,
  symlinkSync,
  existsSync,
  unlinkSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerWorkspaceRuntimeAuthorityNamespace,
  registerWorkspaceRuntimeAuthorityPaths,
  workspaceRuntimeNativeAuthorityPaths,
  isWorkspaceRuntimeAuthorityWritePath,
} from '../workspace-runtime-private-paths.js';
import {
  codexNativeExecutionPolicy,
  assertNativeExecutionCurrent,
} from '../codex-native-execution-policy.js';
import { cachedKnowledgeConversion } from '../knowledge-adapter-cache.js';
import {
  KnowledgeAdapterError,
  knowledgeAdapterDiagnostic,
  knowledgePrewarmDiagnostic,
  knowledgeStoreFromEnvironment,
  mgmtKnowledgeAdapter,
} from '../knowledge-store-config.js';
import { SessionRuntimeError } from '../session-runtime-error.js';
import { KnowledgePublicationUnavailableError } from '../knowledge-publication-bridge.js';
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-knowledge-config-')));
  roots.push(root);
  const publisherConfig = join(root, 'publisher.json');
  const adapterConfig = join(root, 'adapter.json');
  const configPath = join(root, 'stores.json');
  const source = {
    id: 'other-store',
    url: 'https://example.com/other.git',
    ref: 'refs/tags/accepted',
    paths: ['AGENTS.md'],
  };
  writeFileSync(
    publisherConfig,
    JSON.stringify({
      root: join(root, 'publisher'),
      readTokenEnv: 'TEST_PUBLICATION_TOKEN',
      sources: [source],
    }),
  );
  writeFileSync(
    adapterConfig,
    JSON.stringify({
      root: join(root, 'adapter'),
      sourceUrl: source.url,
      mitzoRepo: join(root, 'mitzo'),
      builderCommit: 'a'.repeat(40),
    }),
  );
  mkdirSync(join(root, 'adapter'), { mode: 0o700 });
  const config = {
    defaultStore: source.id,
    stores: [
      {
        id: source.id,
        publisherUrl: 'http://127.0.0.1:8643',
        publisherConfig,
        adapter: {
          kind: 'mgmt-v1' as const,
          release: join(root, 'adapter-release'),
          releaseCommit: 'b'.repeat(40),
          python: '/usr/bin/python3',
          config: adapterConfig,
        },
      },
    ],
  };
  writeFileSync(configPath, JSON.stringify(config));
  return { root, configPath, config, publisherConfig, adapterConfig };
}
it('is opt-in and loads a different store and accepted ref from the publisher configuration', () => {
  expect(knowledgeStoreFromEnvironment({})).toBeUndefined();
  const f = fixture();
  const store = knowledgeStoreFromEnvironment({
    MITZO_KNOWLEDGE_STORE_CONFIG: f.configPath,
    TEST_PUBLICATION_TOKEN: 'secret',
  });
  expect(store?.id).toBe('other-store');
  // The configured state namespace is protected before discovering any seed.
  const state = join(f.root, 'adapter');
  const policy = () =>
    codexNativeExecutionPolicy({
      bindingRevision: 'fixture',
      mode: 'agent',
      cwd: join(f.root, 'task'),
      writableRoots: [join(f.root, 'task')],
      readableRoots: ['/'],
      deniedRoots: [join(f.root, 'credentials')],
      writeProtectedRoots: workspaceRuntimeNativeAuthorityPaths(),
    });
  const initial = policy();
  expect(initial.writeProtectedRoots).toContain(state);
  const current = join(state, 'current');
  for (const revision of ['first', 'second']) {
    const publication = join(state, 'publications', revision);
    mkdirSync(join(publication, 'mgmt'), { recursive: true });
    if (existsSync(current)) unlinkSync(current);
    symlinkSync(publication, current);
    registerWorkspaceRuntimeAuthorityPaths([join(current, 'mgmt')]);
    const next = policy();
    expect(next).toEqual(initial);
    expect(() => assertNativeExecutionCurrent(initial, next)).not.toThrow();
    expect(isWorkspaceRuntimeAuthorityWritePath(join(publication, 'future.txt'))).toBe(true);
  }
  const escaped = join(f.root, 'outside');
  mkdirSync(join(escaped, 'mgmt'), { recursive: true });
  unlinkSync(current);
  symlinkSync(escaped, current);
  expect(policy).toThrow(/namespace/);
  unlinkSync(current);
  symlinkSync(join(state, 'publications', 'first'), join(escaped, 'bridge'));
  symlinkSync(join(escaped, 'bridge'), current);
  expect(policy).toThrow(/namespace/);
  unlinkSync(current);
  symlinkSync(join(escaped, 'not-created'), current);
  expect(policy).toThrow(/namespace/);
  unlinkSync(current);
  const moved = join(f.root, 'moved-state');
  renameSync(state, moved);
  symlinkSync(moved, state);
  expect(policy).toThrow(/namespace/);
  unlinkSync(state);
  renameSync(moved, state);
  expect(policy).not.toThrow();
  for (const scratch of [realpathSync(tmpdir()), realpathSync('/tmp'), '/'])
    expect(() => registerWorkspaceRuntimeAuthorityNamespace(scratch)).toThrow(/namespace/);
});
it.each(['secret', 'source', 'default', 'adapter'])(
  'rejects incomplete %s configuration before enrollment',
  (kind) => {
    const f = fixture();
    if (kind === 'source')
      writeFileSync(
        f.adapterConfig,
        JSON.stringify({ sourceUrl: 'https://wrong.example/notes.git' }),
      );
    if (kind === 'default') f.config.defaultStore = 'missing';
    if (kind === 'adapter') (f.config.stores[0].adapter as { kind: string }).kind = 'unsupported';
    writeFileSync(f.configPath, JSON.stringify(f.config));
    expect(() =>
      knowledgeStoreFromEnvironment({
        MITZO_KNOWLEDGE_STORE_CONFIG: f.configPath,
        ...(kind !== 'secret' ? { TEST_PUBLICATION_TOKEN: 'secret' } : {}),
      }),
    ).toThrow();
  },
);

it('requires host enrollment agreement and never reuses a bundle from another policy mode', async () => {
  const f = fixture();
  const identity = {
    revision: 'c'.repeat(40),
    builderCommit: 'a'.repeat(40),
    sourceUrl: 'https://example.com/other.git',
    portablePolicy: true,
  };
  const state = {
    status: 'current',
    publishedCommit: identity.revision,
    builderCommit: identity.builderCommit,
    publishedSourceUrl: identity.sourceUrl,
  };
  writeFileSync(join(f.root, 'adapter/state.json'), JSON.stringify(state));
  expect(
    await cachedKnowledgeConversion(
      join(f.root, 'adapter'),
      identity,
      new AbortController().signal,
    ),
  ).toBeUndefined();
  const adapter = JSON.parse(readFileSync(f.adapterConfig, 'utf8'));
  for (const value of [true, '1']) {
    writeFileSync(f.adapterConfig, JSON.stringify({ ...adapter, portablePolicy: value }));
    expect(() => mgmtKnowledgeAdapter(f.config.stores[0].adapter, identity.sourceUrl)).toThrow();
  }
  writeFileSync(f.adapterConfig, JSON.stringify({ ...adapter, portablePolicy: true }));
  expect(() =>
    mgmtKnowledgeAdapter(f.config.stores[0].adapter, identity.sourceUrl, true),
  ).not.toThrow();
  writeFileSync(
    join(f.root, 'adapter/state.json'),
    JSON.stringify({ ...state, portablePolicy: true }),
  );
  expect(
    await cachedKnowledgeConversion(
      join(f.root, 'adapter'),
      { ...identity, portablePolicy: false },
      new AbortController().signal,
    ),
  ).toBeUndefined();
});

it('revalidates private adapter state before each execution', async () => {
  const f = fixture();
  const adapter = mgmtKnowledgeAdapter(f.config.stores[0].adapter, 'https://example.com/other.git');
  chmodSync(join(f.root, 'adapter'), 0o777);
  await expect(adapter({ revision: 'c'.repeat(40) }, new AbortController().signal)).rejects.toThrow(
    'Knowledge adapter state must be private and physical',
  );
});

it.each([
  'physical',
  'symlink',
  'advanced-current',
  'missing-directory',
  'foreign-directory',
  'aliased-directory',
  'cached',
  'cached-file-tamper',
  'cached-extra-file',
  'cached-mode-tamper',
  'cached-metadata-tamper',
  'cached-new-revision',
  'cached-config-change',
  'combined-probe',
  'wrong-commit',
  'attached',
  'detached-named-branch',
  'linked-worktree',
  'tracked-dirty',
  'staged-dirty',
  'untracked-directory',
  'missing-release',
  'missing-builder',
  'unpinned-builder',
  'adapter-failure',
  'adapter-unclassified-failure',
])('requires a %s publications directory while running the pinned adapter', async (kind) => {
  const f = fixture();
  let release = join(f.root, 'release');
  mkdirSync(join(release, 'mgmt_lib'), { recursive: true });
  writeFileSync(join(release, '.gitignore'), '__pycache__/\n');
  writeFileSync(join(release, 'mgmt_lib/__init__.py'), '');
  writeFileSync(
    join(release, 'mgmt_lib/knowledge_publication.py'),
    `
import argparse, hashlib, json, pathlib
p=argparse.ArgumentParser()
p.add_argument('--config')
p.add_argument('--once', action='store_true')
p.add_argument('--published-revision')
a=p.parse_args()
c=json.loads(pathlib.Path(a.config).read_text())
state_root=pathlib.Path(c['root'])
counter=state_root/'adapter-calls'
counter.write_text(str(int(counter.read_text())+1 if counter.exists() else 1))
if c.get('fixtureMode') in ('adapter-failure','adapter-unclassified-failure'):
 # The real adapter prints its blocked state and exits 1. Only its fixed
 # PublicationFailure message is classified; other errors may carry paths.
 error='publication failed: stage=publisher exit_status=2' if c['fixtureMode']=='adapter-failure' else 'Git fetch failed for /private/source token=secret'
 print(json.dumps({'status':'blocked','lastError':error,'lastFailure':{'stage':'seed-build','exitStatus':9}}))
 raise SystemExit(1)
root=state_root/'publications'
bundle=root/('release-'+a.published_revision)
(bundle/'mgmt').mkdir(parents=True, exist_ok=True)
(bundle/'mgmt/AGENTS.md').write_text('accepted instructions')
(bundle/'mgmt/AGENTS.md').chmod(0o600)
baseline={'startingCommit':a.published_revision,'payloadSha256':'f'*64,'files':{'AGENTS.md':{'sha256':hashlib.sha256(b'accepted instructions').hexdigest(),'mode':'0600'}}}
raw=json.dumps(baseline)
(bundle/'baseline.json').write_text(raw)
receipt={'sourceCommit':a.published_revision,'builderCommit':c['builderCommit'],'payloadSha256':'f'*64,'baselineSha256':hashlib.sha256(raw.encode()).hexdigest()}
(bundle/'publication.json').write_text(json.dumps(receipt))
current=bundle
if c.get('fixtureMode')=='advanced-current':
 current=root/'later-release'
 current.mkdir()
if (root/'current').is_symlink(): (root/'current').unlink()
(root/'current').symlink_to(current)
output={'status':'current','publishedCommit':a.published_revision,'receipt':receipt,'publicationDirectory':str(bundle)}
if c.get('fixtureMode')=='missing-directory': del output['publicationDirectory']
if c.get('fixtureMode')=='foreign-directory': output['publicationDirectory']=str(root.parent/'outside')
if c.get('fixtureMode')=='aliased-directory':
 (root/'alias').symlink_to(bundle)
 output['publicationDirectory']=str(root/'alias')
output.update(builderCommit=c['builderCommit'],publishedSourceUrl=c['sourceUrl'])
(state_root/'state.json').write_text(json.dumps(output, sort_keys=True))
print(json.dumps(output))
`,
  );
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', release, ...args],
      { encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'test: adapter fixture');
  const releaseCommit = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach');
  if (kind === 'linked-worktree') {
    const linked = join(f.root, 'linked-release');
    git('worktree', 'add', '-q', '--detach', linked, releaseCommit);
    release = linked;
  }
  // The MGMT seed builder reads Git objects for the pinned Mitzo commit only, so a
  // bare repository is a complete builder.
  const builder = join(f.root, 'mitzo');
  execFileSync('git', ['init', '-q', '--bare', builder]);
  const tree = execFileSync('git', ['-C', builder, 'mktree'], { input: '', encoding: 'utf8' });
  const builderCommit = execFileSync('git', ['-C', builder, 'commit-tree', tree.trim()], {
    input: 'builder\n',
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
  if (kind === 'missing-builder') rmSync(builder, { recursive: true });
  const adapterConfiguration = {
    ...JSON.parse(readFileSync(f.adapterConfig, 'utf8')),
    builderCommit: kind === 'unpinned-builder' ? 'e'.repeat(40) : builderCommit,
  };
  writeFileSync(f.adapterConfig, JSON.stringify({ ...adapterConfiguration, fixtureMode: kind }));
  const adapter = mgmtKnowledgeAdapter(
    {
      kind: 'mgmt-v1',
      release,
      releaseCommit: kind === 'wrong-commit' ? '0'.repeat(40) : releaseCommit,
      python: '/usr/bin/python3',
      config: f.adapterConfig,
    },
    f.config.stores[0] ? 'https://example.com/other.git' : '',
  );
  const revision = 'c'.repeat(40);
  const probeCases = [
    'combined-probe',
    'wrong-commit',
    'attached',
    'detached-named-branch',
    'linked-worktree',
    'tracked-dirty',
    'staged-dirty',
    'untracked-directory',
    'missing-release',
  ];
  const gitCalls = join(f.root, 'git-calls');
  if (probeCases.includes(kind)) {
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$MITZO_TEST_ADAPTER_GIT_CALLS"\nexec /usr/bin/git "$@"\n`,
      { mode: 0o700 },
    );
    // Observe the real subprocess boundary without replacing Git's parser/output.
    vi.stubEnv('PATH', bin + ':' + process.env.PATH);
    vi.stubEnv('MITZO_TEST_ADAPTER_GIT_CALLS', gitCalls);
    if (kind === 'attached') git('checkout', '-q', 'main');
    if (kind === 'detached-named-branch') git('checkout', '-q', '-b', '(detached)');
    if (kind === 'tracked-dirty')
      writeFileSync(join(release, '.gitignore'), '# unaccepted change\n');
    if (kind === 'staged-dirty') {
      writeFileSync(join(release, '.gitignore'), '# staged change\n');
      git('add', '.gitignore');
    }
    if (kind === 'untracked-directory') {
      mkdirSync(join(release, 'untracked'));
      writeFileSync(join(release, 'untracked/file.md'), 'not accepted');
    }
    if (kind === 'missing-release') rmSync(release, { recursive: true });
    // Fixture setup uses execFileSync; count only adapter admission subprocesses.
    writeFileSync(gitCalls, '');
    if (!['combined-probe', 'linked-worktree'].includes(kind)) {
      const result = expect(adapter({ revision }, AbortSignal.timeout(5000))).rejects;
      if (kind === 'missing-release') await result.toThrow();
      else await result.toThrow('clean pinned detached release');
      expect(readFileSync(gitCalls, 'utf8').trim().split('\n')).toHaveLength(
        kind === 'detached-named-branch' ? 2 : 1,
      );
      expect(existsSync(join(f.root, 'adapter/adapter-calls'))).toBe(false);
      return;
    }
  }
  if (kind.endsWith('builder') || kind.startsWith('adapter-')) {
    const error = await adapter({ revision }, AbortSignal.timeout(5000)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KnowledgeAdapterError);
    // A wrapping admission error still yields only the bounded diagnosis.
    const wrapped = new SessionRuntimeError('knowledge_unavailable', { cause: error });
    const diagnostic = knowledgeAdapterDiagnostic(wrapped);
    expect(JSON.stringify(diagnostic)).not.toMatch(/secret|private|token/);
    if (kind.endsWith('builder')) {
      expect(diagnostic).toEqual({ adapterReason: 'builder_unavailable' });
      // A builder that cannot run the pinned commit fails before conversion.
      expect(existsSync(join(f.root, 'adapter/adapter-calls'))).toBe(false);
    } else {
      expect(diagnostic).toEqual({
        adapterReason: 'conversion_failed',
        ...(kind === 'adapter-failure' ? { adapterStage: 'publisher', adapterExitStatus: 2 } : {}),
      });
      expect(readFileSync(join(f.root, 'adapter/adapter-calls'), 'utf8')).toBe('1');
    }
    return;
  }
  if (kind === 'symlink') {
    mkdirSync(join(f.root, 'outside'));
    symlinkSync(join(f.root, 'outside'), join(f.root, 'adapter/publications'));
    await expect(adapter({ revision }, AbortSignal.timeout(5000))).rejects.toThrow(
      'Knowledge bundle escaped adapter state',
    );
    return;
  }
  if (['missing-directory', 'foreign-directory', 'aliased-directory'].includes(kind)) {
    await expect(adapter({ revision }, AbortSignal.timeout(5000))).rejects.toThrow(
      'Knowledge adapter returned unsafe publication directory',
    );
    return;
  }
  const result = await adapter({ revision }, AbortSignal.timeout(5000));
  expect(result).toEqual({
    sourceCommit: revision,
    seed: join(f.root, 'adapter/publications/release-' + revision, 'mgmt'),
    baselineSha256: JSON.parse(readFileSync(join(result.seed, '..', 'publication.json'), 'utf8'))
      .baselineSha256,
  });
  if (['combined-probe', 'linked-worktree'].includes(kind)) {
    // Release status and branch probes, then the builder probe before conversion.
    expect(readFileSync(gitCalls, 'utf8').trim().split('\n')).toHaveLength(3);
    // A cache hit needs no builder, so only the release is revalidated.
    expect(await adapter({ revision }, AbortSignal.timeout(5000))).toEqual(result);
    expect(readFileSync(gitCalls, 'utf8').trim().split('\n')).toHaveLength(5);
    expect(readFileSync(join(f.root, 'adapter/adapter-calls'), 'utf8')).toBe('1');
  }
  if (kind.startsWith('cached')) {
    const file = join(result.seed, 'AGENTS.md');
    if (kind === 'cached-file-tamper') writeFileSync(file, 'unaccepted instructions');
    if (kind === 'cached-extra-file') writeFileSync(join(result.seed, 'extra.md'), 'extra');
    if (kind === 'cached-mode-tamper') chmodSync(file, 0o777);
    if (kind === 'cached-metadata-tamper')
      writeFileSync(join(result.seed, '..', 'baseline.json'), '{}');
    if (kind === 'cached-config-change')
      writeFileSync(
        f.adapterConfig,
        JSON.stringify({ ...adapterConfiguration, builderCommit: 'd'.repeat(40) }),
      );
    if (
      kind.includes('tamper') ||
      kind === 'cached-extra-file' ||
      kind === 'cached-config-change'
    ) {
      await expect(adapter({ revision }, AbortSignal.timeout(5000))).rejects.toThrow();
      expect(readFileSync(join(f.root, 'adapter/adapter-calls'), 'utf8')).toBe('1');
      return;
    }
    const nextRevision = kind === 'cached-new-revision' ? 'd'.repeat(40) : revision;
    const next = await adapter({ revision: nextRevision }, AbortSignal.timeout(5000));
    expect(next.sourceCommit).toBe(nextRevision);
    expect(readFileSync(join(f.root, 'adapter/adapter-calls'), 'utf8')).toBe(
      kind === 'cached-new-revision' ? '2' : '1',
    );
  }
  writeFileSync(join(release, 'dirty.md'), 'unreviewed adapter code');
  await expect(adapter({ revision }, AbortSignal.timeout(5000))).rejects.toThrow(
    'clean pinned detached release',
  );
});

it('reports publication classification and adapter fields together in one prewarm diagnostic', () => {
  const adapterFailure = new SessionRuntimeError('knowledge_unavailable', {
    cause: new KnowledgeAdapterError('conversion_failed', { stage: 'publisher', exitStatus: 2 }),
  });
  expect(knowledgePrewarmDiagnostic(adapterFailure)).toEqual({
    reason: 'adapter_failed',
    adapterReason: 'conversion_failed',
    adapterStage: 'publisher',
    adapterExitStatus: 2,
  });
  expect(
    knowledgePrewarmDiagnostic(
      new SessionRuntimeError('knowledge_unavailable', {
        cause: new KnowledgeAdapterError('builder_unavailable'),
      }),
    ),
  ).toEqual({ reason: 'adapter_failed', adapterReason: 'builder_unavailable' });
  // Transport failures carry no adapter fields.
  expect(
    knowledgePrewarmDiagnostic(new KnowledgePublicationUnavailableError('publisher_status', 503)),
  ).toEqual({ reason: 'publisher_status', status: 503 });
  // The diagnostic never overrides the log line's own stage/code or leaks messages.
  for (const error of [adapterFailure, new Error('/private/var/mitzo secret-token')]) {
    const fields = knowledgePrewarmDiagnostic(error);
    expect(Object.keys(fields)).not.toContain('stage');
    expect(Object.keys(fields)).not.toContain('code');
    expect(JSON.stringify(fields)).not.toMatch(/private|secret|token/);
  }
});
