/** Trusted host enrollment. Documents and provider messages cannot select stores or adapter programs. */
import { registerWorkspaceRuntimeAuthorityNamespace } from './workspace-runtime-private-paths.js';
import { cachedKnowledgeConversion } from './knowledge-adapter-cache.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, dirname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  KnowledgePublicationBridge,
  KnowledgePublicationUnavailableError,
  knowledgePublicationFailure,
  type KnowledgeBundleSelection,
  type PublishedKnowledgeSource,
} from './knowledge-publication-bridge.js';
import {
  KnowledgeRefreshPendingError,
  lastKnownGoodKnowledgeStore,
} from './knowledge-last-known-good.js';
import { codexPrivateDirectory } from './codex-private-path.js';
import { createLogger } from './logger.js';
const execute = promisify(execFile);
const log = createLogger('knowledge-store');
const absolute = z.string().refine(isAbsolute);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const Adapter = z
  .object({
    kind: z.literal('mgmt-v1'),
    release: absolute,
    releaseCommit: commit,
    python: absolute,
    config: absolute,
  })
  .strict();
type AdapterConfig = z.infer<typeof Adapter>;
const Configuration = z
  .object({
    defaultStore: id,
    stores: z
      .array(
        z
          .object({
            id,
            publisherUrl: z.string(),
            publisherConfig: absolute,
            adapter: Adapter,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
const MgmtConfig = z.object({
  root: absolute,
  sourceUrl: z.string().min(1),
  mitzoRepo: absolute,
  builderCommit: commit,
  portablePolicy: z.boolean().default(false),
  // When set, the MGMT adapter restores a missing builder itself and reports
  // `stage=builder`; Mitzo's preflight would otherwise prevent that recovery.
  builderSourceUrl: z.string().min(1).optional(),
});
/** Bounded adapter failure categories. Adapter output, paths and credentials stay private. */
export type KnowledgeAdapterFailureReason = 'builder_unavailable' | 'conversion_failed';
export class KnowledgeAdapterError extends Error {
  constructor(
    readonly reason: KnowledgeAdapterFailureReason,
    readonly failure: { stage?: string; exitStatus?: number } = {},
  ) {
    super(
      reason === 'builder_unavailable'
        ? 'Pinned knowledge builder commit is unavailable; restore the builder repository'
        : 'Knowledge bundle conversion failed; inspect adapter status',
    );
    this.name = 'KnowledgeAdapterError';
  }
}

// MGMT's PublicationFailure message is fixed and refreshed on every blocked run;
// its stored lastFailure can be stale and other lastError text may carry paths.
const publicationFailure =
  /^publication failed: stage=([a-z][a-z-]{0,31}) exit_status=(-?[0-9]{1,3})$/;
function adapterPublicationFailure(error: unknown): { stage?: string; exitStatus?: number } {
  const stdout = (error as { stdout?: unknown } | undefined)?.stdout;
  if (typeof stdout !== 'string') return {};
  let state: unknown;
  try {
    state = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    // Optional detail: a crashed adapter prints no state, so keep the bounded reason only.
    return {};
  }
  const match =
    state && typeof state === 'object'
      ? publicationFailure.exec(String((state as { lastError?: unknown }).lastError))
      : null;
  return match ? { stage: match[1], exitStatus: Number(match[2]) } : {};
}

/** Log fields for an adapter failure anywhere in a wrapped admission error's causes. */
export function knowledgeAdapterDiagnostic(error: unknown): {
  adapterReason?: KnowledgeAdapterFailureReason;
  adapterStage?: string;
  adapterExitStatus?: number;
} {
  for (let depth = 0; depth < 16 && error instanceof Error; depth++) {
    if (error instanceof KnowledgeAdapterError)
      return {
        adapterReason: error.reason,
        ...(error.failure.stage === undefined ? {} : { adapterStage: error.failure.stage }),
        ...(error.failure.exitStatus === undefined
          ? {}
          : { adapterExitStatus: error.failure.exitStatus }),
      };
    error = error.cause;
  }
  return {};
}

/**
 * Bounded prewarm failure fields: the publication stage classification and, when an
 * adapter failed, its reason/stage/exit status. Neither contributes `stage` or `code`,
 * so the caller's own log fields are never overridden.
 */
export function knowledgePrewarmDiagnostic(
  error: unknown,
): ReturnType<typeof knowledgePublicationFailure> & ReturnType<typeof knowledgeAdapterDiagnostic> {
  return { ...knowledgePublicationFailure(error), ...knowledgeAdapterDiagnostic(error) };
}

export interface KnowledgeReconcileRequest {
  /** Longest this caller waits for the fresh publication. Past it a last-known-good
   * store serves its retained bundle as stale (`refresh_in_progress`) while the
   * shared refresh continues; a plain store ignores the budget. */
  budgetMs?: number;
}
export interface KnowledgeStore {
  id: string;
  reconcile(
    signal: AbortSignal,
    request?: KnowledgeReconcileRequest,
  ): Promise<KnowledgeBundleSelection>;
  prewarm?(signal: AbortSignal): Promise<unknown>;
  /** Latest host observation for operators and agents (last-known-good policy). */
  freshness?(): import('./knowledge-last-known-good.js').KnowledgeFreshness | undefined;
}
function json(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function privateState(path: string, workspaces: string[]): void {
  const physical = realpathSync(path);
  const stat = lstatSync(path);
  if (
    physical !== resolve(path) ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error('Knowledge adapter state must be private and physical');
  for (const workspace of workspaces) {
    if (!existsSync(workspace)) continue;
    const root = realpathSync(workspace);
    if (root === physical || root.startsWith(physical + sep) || physical.startsWith(root + sep))
      throw new Error('Knowledge adapter state overlaps a workspace');
  }
  for (let ancestor = physical; ; ancestor = dirname(ancestor)) {
    if (existsSync(join(ancestor, '.git')))
      throw new Error('Knowledge adapter state is inside a checkout');
    if (dirname(ancestor) === ancestor) break;
  }
}
export function mgmtKnowledgeAdapter(
  config: AdapterConfig,
  sourceUrl: string,
  portablePolicy = false,
) {
  const adapterBytes = readFileSync(config.config, 'utf8');
  const adapter = MgmtConfig.parse(JSON.parse(adapterBytes));
  if (adapter.portablePolicy !== portablePolicy)
    throw new Error('Knowledge policy enrollment differs from publisher');
  if (adapter.sourceUrl !== sourceUrl)
    throw new Error('Knowledge adapter source differs from publisher');
  const workspaces = [
    config.release,
    adapter.mitzoRepo,
    ...(isAbsolute(sourceUrl) ? [sourceUrl] : []),
  ];
  privateState(adapter.root, workspaces);
  // Protect all publication revisions and mutable pointers before admitting a
  // native chat. Selecting another publication must not retire unrelated turns.
  registerWorkspaceRuntimeAuthorityNamespace(adapter.root);
  const publicationsPath = join(adapter.root, 'publications');
  const verifyPublications = () => {
    const stat = lstatSync(publicationsPath, { throwIfNoEntry: false });
    if (
      stat &&
      (!stat.isDirectory() || realpathSync(publicationsPath) !== resolve(publicationsPath))
    )
      throw new Error('Knowledge bundle escaped adapter state');
  };
  return async (
    selection: { revision: string },
    signal: AbortSignal,
  ): Promise<KnowledgeBundleSelection> => {
    signal.throwIfAborted();
    if (readFileSync(config.config, 'utf8') !== adapterBytes)
      throw Error('Knowledge adapter configuration changed; reload enrollment');
    privateState(adapter.root, workspaces);
    verifyPublications();
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('GIT_') && !['PYTHONPATH', 'PYTHONHOME'].includes(key),
      ),
    );
    const git = async (...args: string[]) =>
      (
        await execute('git', ['-c', 'core.hooksPath=/dev/null', '-C', config.release, ...args], {
          env,
          signal,
          timeout: 30000,
          maxBuffer: 1024 * 1024,
        })
      ).stdout.trim();
    // Porcelain v2 reports the oid, detached head and dirty entries together.
    // Revalidate on every admission, including cache hits, with one fewer fork.
    const releaseStatus = (await git('status', '--porcelain=v2', '--branch')).split('\n');
    if (
      releaseStatus.length !== 2 ||
      !releaseStatus.includes(`# branch.oid ${config.releaseCommit}`) ||
      !releaseStatus.includes('# branch.head (detached)') ||
      // An attached branch can literally be named '(detached)'. Preserve the
      // independent symbolic-branch check instead of trusting that status label.
      (await git('branch', '--show-current'))
    )
      throw new Error('Knowledge adapter requires its clean pinned detached release');
    const cached = await cachedKnowledgeConversion(
      adapter.root,
      {
        revision: selection.revision,
        builderCommit: adapter.builderCommit,
        sourceUrl,
        portablePolicy,
      },
      signal,
    );
    if (cached) return cached;
    // The MGMT seed builder runs this exact probe before converting. Its host
    // directory lives outside adapter state, so report its loss specifically
    // instead of as an anonymous conversion failure. A self-provisioning
    // adapter owns that recovery and reports its own bounded builder stage.
    if (!adapter.builderSourceUrl)
      try {
        await execute(
          'git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-C',
            adapter.mitzoRepo,
            'cat-file',
            '-e',
            `${adapter.builderCommit}^{commit}`,
          ],
          { env, signal, timeout: 30000, maxBuffer: 1024 * 1024 },
        );
      } catch {
        signal.throwIfAborted();
        throw new KnowledgeAdapterError('builder_unavailable');
      }
    let output: {
      status?: string;
      publishedCommit?: string;
      publicationDirectory?: string;
      receipt?: Record<string, unknown>;
    };
    try {
      const result = await execute(
        config.python,
        [
          '-m',
          'mgmt_lib.knowledge_publication',
          '--config',
          config.config,
          '--once',
          '--published-revision',
          selection.revision,
        ],
        { cwd: config.release, env, signal, timeout: 1100000, maxBuffer: 1024 * 1024 },
      );
      output = JSON.parse(result.stdout);
    } catch (error) {
      signal.throwIfAborted();
      throw new KnowledgeAdapterError('conversion_failed', adapterPublicationFailure(error));
    }
    if (
      output.status !== 'current' ||
      output.publishedCommit !== selection.revision ||
      output.receipt?.sourceCommit !== selection.revision ||
      output.receipt?.builderCommit !== adapter.builderCommit
    )
      throw new Error('Knowledge adapter returned another publication');
    privateState(adapter.root, workspaces);
    verifyPublications();
    const publications = realpathSync(publicationsPath);
    // The adapter captures this immutable selection while holding its publication lock.
    // Following current here would race another reconciliation's promotion.
    const directory = output.publicationDirectory;
    try {
      if (
        typeof directory !== 'string' ||
        !isAbsolute(directory) ||
        !directory.startsWith(publications + sep) ||
        directory === join(publications, 'current') ||
        realpathSync(directory) !== directory ||
        !lstatSync(directory).isDirectory()
      )
        throw new Error('Unsafe immutable selection');
    } catch {
      throw new Error('Knowledge adapter returned unsafe publication directory');
    }
    for (const name of ['baseline.json', 'publication.json']) {
      if (!lstatSync(join(directory, name)).isFile())
        throw new Error('Unsafe knowledge bundle metadata');
    }
    const bytes = readFileSync(join(directory, 'baseline.json'));
    const baseline = JSON.parse(bytes.toString());
    const receipt = json(join(directory, 'publication.json')) as Record<string, unknown>;
    if (
      createHash('sha256').update(bytes).digest('hex') !== output.receipt.baselineSha256 ||
      receipt.baselineSha256 !== output.receipt.baselineSha256 ||
      receipt.sourceCommit !== selection.revision ||
      baseline.startingCommit !== selection.revision ||
      Boolean(baseline.spokePolicy) !== portablePolicy ||
      receipt.builderCommit !== adapter.builderCommit ||
      receipt.payloadSha256 !== baseline.payloadSha256
    )
      throw new Error('Knowledge bundle provenance changed');
    return {
      seed: join(directory, 'mgmt'),
      sourceCommit: selection.revision,
      baselineSha256: createHash('sha256').update(bytes).digest('hex'),
    };
  };
}
export function knowledgeStoreFromEnvironment(env: NodeJS.ProcessEnv): KnowledgeStore | undefined {
  if (!env.MITZO_KNOWLEDGE_STORE_CONFIG) return undefined;
  const config = Configuration.parse(json(absolute.parse(env.MITZO_KNOWLEDGE_STORE_CONFIG)));
  if (new Set(config.stores.map((store) => store.id)).size !== config.stores.length)
    throw new Error('Duplicate knowledge store');
  const selected = config.stores.find((store) => store.id === config.defaultStore);
  if (!selected) throw new Error('Default knowledge store unavailable');
  const publisher = json(selected.publisherConfig) as {
    root: string;
    readTokenEnv: string;
    sources: PublishedKnowledgeSource[];
  };
  const source = publisher.sources.find((source) => source.id === selected.id);
  if (!source) throw new Error('Knowledge publisher source unavailable');
  const token = env[publisher.readTokenEnv];
  if (!token) throw new Error('Knowledge publisher read token unavailable');
  const bridge = new KnowledgePublicationBridge(
    {
      publisherUrl: selected.publisherUrl,
      publisherRoot: publisher.root,
      source,
      token,
    },
    mgmtKnowledgeAdapter(selected.adapter, source.url, Boolean(source.spokePolicy)),
  );
  const adapter = MgmtConfig.parse(json(selected.adapter.config));
  return lastKnownGoodKnowledgeStore(
    {
      id: selected.id,
      reconcile: (signal) => bridge.reconcile(signal),
      prewarm: (signal) => bridge.prewarm(signal),
    },
    {
      recordPath: join(codexPrivateDirectory(), 'knowledge', `${selected.id}-last-verified.json`),
      bundleRoot: join(adapter.root, 'publications'),
      // mgmtKnowledgeAdapter already requires adapter and publisher policy to agree.
      enrollment: {
        builderCommit: adapter.builderCommit,
        sourceUrl: adapter.sourceUrl,
        portablePolicy: adapter.portablePolicy,
      },
      classify: knowledgeFailureReason,
      log,
    },
  );
}

/** Local Mac routes (Claude SDK, Codex, Symposium seats) use the enrolled host store by
 * default. `MITZO_LOCAL_KNOWLEDGE_ENABLED=0` opts out; `1` requires a store. */
export function localKnowledgeStore(
  env: NodeJS.ProcessEnv,
  openShellStore?: KnowledgeStore,
): KnowledgeStore | undefined {
  const setting = env.MITZO_LOCAL_KNOWLEDGE_ENABLED;
  if (setting === '0') return undefined;
  const store = openShellStore ?? knowledgeStoreFromEnvironment(env);
  if (!store && setting === '1')
    throw Error('Local knowledge refresh requires an enrolled knowledge store');
  return store;
}

/** Bounded category for staleness notices and logs. */
export function knowledgeFailureReason(error: unknown): string {
  const adapter = knowledgeAdapterDiagnostic(error).adapterReason;
  if (adapter) return adapter;
  for (let depth = 0; depth < 16 && error instanceof Error; depth++) {
    if (error instanceof KnowledgeRefreshPendingError) return 'refresh_in_progress';
    if (error instanceof KnowledgePublicationUnavailableError) return 'publisher_unavailable';
    error = error.cause;
  }
  return 'publication_unverified';
}
