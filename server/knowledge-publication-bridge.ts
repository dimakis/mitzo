/** Host-side source verification and format adaptation. Repository agents never configure it. */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { SessionRuntimeError, findSessionRuntimeError } from './session-runtime-error.js';
import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';
import { createLogger } from './logger.js';
import { beginOperationObservation } from './operation-observation.js';
import {
  parsePortableSpokePolicy,
  parsePortableSpokePolicyText,
  portableSpokePaths,
  portableSpokePathSelected,
  portableSpokePathPermitted,
} from '../scripts/lib/portable-spoke-policy.mjs';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const safePath = (path: string) =>
  path.length > 0 &&
  !path.includes('\\') &&
  !path.includes('\0') &&
  !isAbsolute(path) &&
  !path.split('/').some((part) => !part || part === '.' || part === '..');
const policyPath = z
  .string()
  .refine((path) => safePath(path.endsWith('/') ? path.slice(0, -1) : path));
const policyFile = z
  .string()
  .max(200)
  .refine((path) => safePath(path) && path.endsWith('.json'));
const PolicyEnrollment = z
  .object({
    path: policyFile,
    requiredPrivateRoots: z.array(z.string()).max(512),
  })
  .strict();
const PolicyReceipt = z
  .object({ path: policyFile, sha256: sha, content: z.string().max(128 * 1024) })
  .strict();
const SourcePolicy = z.object({
  paths: z.array(policyPath).min(1),
  optionalPaths: z.array(policyPath).optional(),
  excludePaths: z.array(policyPath).optional(),
  excludePathSegments: z
    .array(z.string().refine((part) => !part.includes('/') && safePath(part)))
    .optional(),
  excludeHiddenPaths: z.boolean().optional(),
});
const Selection = z.object({ revision, directory: z.string(), manifestSha256: sha }).strict();
export type PublishedKnowledgeSelection = z.infer<typeof Selection>;
export interface KnowledgeBundleSelection {
  seed: string;
  sourceCommit: string;
  /** Exact baseline bytes whose Markdown entries passed publisher policy verification. */
  baselineSha256: string;
  /** Set by the host's last-known-good policy; absent from direct bridge selections. */
  freshness?: import('./knowledge-last-known-good.js').KnowledgeFreshness;
}
export interface PublishedKnowledgeSource {
  id: string;
  url: string;
  ref: string;
  githubRepository?: string;
  paths: string[];
  optionalPaths?: string[];
  excludePaths?: string[];
  excludePathSegments?: string[];
  excludeHiddenPaths?: boolean;
  spokePolicy?: z.infer<typeof PolicyEnrollment>;
}
export interface KnowledgePublicationBridgeConfig {
  publisherUrl: string;
  publisherRoot: string;
  /** Loaded from the same host configuration as ContexGin, preserving source identity encoding. */
  source: PublishedKnowledgeSource;
  token: string;
}
const hash = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex');
const Manifest = z
  .object({
    schema: z.literal('contexgin-portable-v1'),
    source: z.string(),
    acceptedRef: z.string(),
    sourceIdentity: sha,
    revision,
    ...SourcePolicy.shape,
    spokePolicy: PolicyReceipt.optional(),
    files: z
      .array(
        z
          .object({
            path: z.string().refine(safePath),
            sha256: sha,
            bytes: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(10000),
    contextSha256: sha,
  })
  .strict();

/** The original cause's system code (ECONNREFUSED, ENOENT, UND_ERR_*), or TIMEOUT.
 * Only an allowlisted code shape is kept: never messages, paths or addresses. */
function systemErrorCode(error: unknown): string | undefined {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    if (error.name === 'TimeoutError') return 'TIMEOUT';
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^(E[A-Z0-9]{2,20}|UND_ERR_[A-Z_]{1,30})$/.test(code))
      return code;
    error = error.cause;
  }
  return undefined;
}

type TransportFailure = 'publisher_unreachable' | 'publisher_status' | 'publisher_stream_failed';
/** A bounded admission failure; never retain transport bodies, URLs, or credentials. */
export class KnowledgePublicationUnavailableError extends Error {
  readonly errorCode?: string;
  constructor(
    readonly reason: TransportFailure = 'publisher_unreachable',
    readonly status?: number,
    cause?: unknown,
  ) {
    super('Fresh knowledge publication unavailable');
    this.name = 'KnowledgePublicationUnavailableError';
    this.errorCode = systemErrorCode(cause);
  }
}

type StageFailure = 'publisher_response_invalid' | 'publication_rejected' | 'adapter_failed';
// Tags the original error object with the stage it escaped, preserving its
// identity and message for callers; classification never reads the message.
const failedStages = new WeakMap<object, StageFailure>();
async function stage<T>(reason: StageFailure, signal: AbortSignal, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (!signal.aborted && typeof error === 'object' && error && !failedStages.has(error))
      failedStages.set(error, reason);
    throw error;
  }
}

/** Stable failure category for logs: the stage that failed, never bodies, paths
 * or credentials. Errors the bridge did not raise at a known stage stay
 * `unexpected_failure`, so a defect is never reported as a verification result. */
export function knowledgePublicationFailure(error: unknown): {
  reason: string;
  status?: number;
  errorCode?: string;
} {
  const result = (reason: string, status?: number, errorCode = systemErrorCode(error)) => ({
    reason,
    ...(status === undefined ? {} : { status }),
    ...(errorCode === undefined ? {} : { errorCode }),
  });
  if (error instanceof KnowledgePublicationUnavailableError)
    return result(error.reason, error.status, error.errorCode);
  const runtime = findSessionRuntimeError(error);
  if (runtime?.code === 'knowledge_unavailable')
    return result('adapter_failed', undefined, systemErrorCode(runtime.cause));
  const failed = typeof error === 'object' && error ? failedStages.get(error) : undefined;
  if (failed === 'publication_rejected' && systemErrorCode(error))
    return result('publication_file_unavailable');
  if (failed) return result(failed);
  if (error instanceof Error && error.name === 'AbortError') return { reason: 'aborted' };
  return result('unexpected_failure');
}

const timingLog = createLogger('knowledge-publication');
type SelectionStage = 'publisher_request' | 'publication_verify' | 'adapter' | 'bundle_check';
/** One `knowledge.<stage>` span per selection stage, and a log line naming the
 * stage when it is slow or fails. Fixed labels only; never paths or bodies. */
async function timed<T>(stage: SelectionStage, fresh: boolean, work: () => Promise<T>) {
  const observation = beginOperationObservation(`knowledge.${stage}`, {
    'knowledge.fresh': fresh,
  });
  const started = performance.now();
  let failed = false;
  try {
    return await observation.run(work);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const elapsedMs = Math.round(performance.now() - started);
    observation.annotate({ 'phase.elapsed_ms': elapsedMs });
    observation.end(failed);
    if (failed || elapsedMs >= 500)
      timingLog.info('Knowledge selection stage completed', {
        stage,
        fresh,
        elapsedMs,
        outcome: failed ? 'failed' : 'success',
      });
  }
}

export class KnowledgePublicationBridge {
  private readonly config: KnowledgePublicationBridgeConfig;
  private readonly url: string;
  constructor(
    config: KnowledgePublicationBridgeConfig,
    private readonly adapt: (
      selection: PublishedKnowledgeSelection,
      signal: AbortSignal,
    ) => Promise<Omit<KnowledgeBundleSelection, 'baselineSha256'>>,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    // Validate without reconstructing source: property order belongs to publisher identity.
    SourcePolicy.parse(config.source);
    if (config.source.spokePolicy !== undefined) {
      const enrollment = PolicyEnrollment.parse(config.source.spokePolicy);
      parsePortableSpokePolicy(
        { version: 1, portableRoots: [], privateRoots: enrollment.requiredPrivateRoots },
        enrollment.requiredPrivateRoots,
      );
    }
    this.config = structuredClone(config);
    const url = new URL(config.publisherUrl);
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !isAbsolute(config.publisherRoot) ||
      !config.token ||
      !/^[a-zA-Z0-9_-]+$/.test(config.source.id)
    )
      throw new Error('Invalid local knowledge publisher configuration');
    this.url = url.origin;
  }

  reconcile(signal: AbortSignal): Promise<KnowledgeBundleSelection> {
    return this.select(signal, true);
  }

  /** Conversion warmup observes only the publisher's existing snapshot. A command
   * still performs its own freshness barrier and complete verification. */
  prewarm(signal: AbortSignal): Promise<KnowledgeBundleSelection> {
    return this.select(signal, false);
  }

  /** The publisher selection whose conversion this bridge last completed. */
  private prepared?: { selection: PublishedKnowledgeSelection; bundle: KnowledgeBundleSelection };

  private async select(signal: AbortSignal, fresh: boolean): Promise<KnowledgeBundleSelection> {
    signal.throwIfAborted();
    const selection = await timed('publisher_request', fresh, async () => {
      let response: Response;
      try {
        response = await this.fetcher(
          this.url + '/api/publications/' + this.config.source.id + (fresh ? '/reconcile' : ''),
          {
            method: fresh ? 'POST' : 'GET',
            redirect: 'error',
            headers: { authorization: 'Bearer ' + this.config.token },
            signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
          },
        );
      } catch (error) {
        signal.throwIfAborted();
        throw new KnowledgePublicationUnavailableError('publisher_unreachable', undefined, error);
      }
      if (!response.ok)
        throw new KnowledgePublicationUnavailableError('publisher_status', response.status);
      return stage('publisher_response_invalid', signal, () =>
        this.readSelection(response, signal),
      );
    });
    // Warmup prepares conversions ahead of commands and grants nothing. When the
    // publisher still names the snapshot whose conversion this bridge already
    // completed, re-hashing it every 30 s only competes with commands for disk
    // (deploy-11: 2.7-10.9 s per warmup verification after the restart). Each
    // command's own selection still verifies the publication completely.
    // Consequence for operators: damage to an unchanged snapshot is no longer
    // reported by warmup (prewarm failure, freshness stale) within 30 s; the
    // next command detects it, refuses that snapshot and marks freshness stale.
    if (!fresh && this.prepared && isDeepStrictEqual(this.prepared.selection, selection))
      return { ...this.prepared.bundle };
    const manifest = await timed('publication_verify', fresh, () =>
      stage('publication_rejected', signal, () => this.verify(selection, signal)),
    );
    signal.throwIfAborted();
    const bundle = await timed('adapter', fresh, async () => {
      try {
        return await this.adapt(selection, signal);
      } catch (error) {
        signal.throwIfAborted();
        // Retain the cause privately; wrappers can preserve a reviewed diagnosis
        // without copying adapter output or granting permission to resend.
        throw new SessionRuntimeError('knowledge_unavailable', { cause: error });
      }
    });
    const checked = await timed('bundle_check', fresh, () =>
      stage('adapter_failed', signal, () => this.checkBundle(bundle, selection, manifest, signal)),
    );
    this.prepared = { selection: { ...selection }, bundle: { ...checked } };
    return checked;
  }

  private async readSelection(response: Response, signal: AbortSignal) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Publication response missing');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await reader.read().catch((error: unknown) => {
          signal.throwIfAborted();
          throw new KnowledgePublicationUnavailableError(
            'publisher_stream_failed',
            undefined,
            error,
          );
        });
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1024 * 1024) throw new Error('Publication response too large');
        chunks.push(value);
      }
    } finally {
      // An errored stream also rejects cancel(); cleanup must not replace the
      // bounded transport diagnostic or the caller's original abort reason.
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return Selection.parse(JSON.parse(raw).current);
  }

  /** The adapter's bundle must reproduce the verified publication exactly. */
  private async checkBundle(
    bundle: Omit<KnowledgeBundleSelection, 'baselineSha256'>,
    selection: PublishedKnowledgeSelection,
    manifest: z.infer<typeof Manifest>,
    signal: AbortSignal,
  ): Promise<KnowledgeBundleSelection> {
    if (bundle.sourceCommit !== selection.revision)
      throw new Error('Bundle revision differs from publication');
    if (!isAbsolute(bundle.seed)) throw new Error('Bundle seed must be absolute');
    const baselineBytes = await readFile(join(bundle.seed, '..', 'baseline.json'));
    const baseline = z
      .object({
        files: z.record(z.string(), z.object({ sha256: sha })),
        spokePolicy: PolicyReceipt.optional(),
      })
      .parse(JSON.parse(baselineBytes.toString('utf8')));
    if (!isDeepStrictEqual(baseline.spokePolicy, manifest.spokePolicy))
      throw new Error('Bundle portable policy differs from published source');
    const published = new Map(manifest.files.map((file) => [file.path, file.sha256]));
    for (const [path, file] of Object.entries(baseline.files)) {
      if (path.endsWith('.md') && (!safePath(path) || published.get(path) !== file.sha256))
        throw new Error('Bundle Markdown differs from published source policy');
    }
    for (const [path, sha256] of published) {
      if (baseline.files[path]?.sha256 !== sha256)
        throw new Error('Bundle Markdown differs from published source policy');
    }
    signal.throwIfAborted();
    return { ...bundle, baselineSha256: hash(baselineBytes) };
  }

  private async verify(
    selection: PublishedKnowledgeSelection,
    signal: AbortSignal,
  ): Promise<z.infer<typeof Manifest>> {
    const root = await realpath(this.config.publisherRoot);
    const directory = resolve(selection.directory);
    const sourceRoot = join(root, this.config.source.id);
    if (!directory.startsWith(sourceRoot + sep) || (await realpath(directory)) !== directory)
      throw new Error('Publication escaped the configured source');
    const files = new Set<string>();
    let total = 0;
    const walk = async (path: string): Promise<void> => {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new Error('Symlink in publication');
      if (stat.isDirectory()) {
        for (const child of await readdir(path)) await walk(join(path, child));
      } else if (stat.isFile() && stat.nlink === 1) {
        total += stat.size;
        files.add(relative(directory, path).split(sep).join('/'));
        if (total > 64 * 1024 * 1024 || files.size > 10002)
          throw new Error('Publication exceeds limits');
      } else throw new Error('Unsafe publication file');
    };
    await walk(directory);
    const raw = await readFile(join(directory, 'manifest.json'));
    if (hash(raw) !== selection.manifestSha256) throw new Error('Publication manifest changed');
    const manifest = Manifest.parse(JSON.parse(raw.toString()));
    const source = this.config.source;
    let spokes: ReturnType<typeof parsePortableSpokePolicy> | undefined;
    if (source.spokePolicy) {
      if (
        !manifest.spokePolicy ||
        manifest.spokePolicy.path !== source.spokePolicy.path ||
        hash(manifest.spokePolicy.content) !== manifest.spokePolicy.sha256
      )
        throw new Error('Publication portable policy differs from enrolled source');
      spokes = parsePortableSpokePolicyText(
        manifest.spokePolicy.content,
        source.spokePolicy.requiredPrivateRoots,
      );
    } else if (manifest.spokePolicy) {
      throw new Error('Publication portable policy is not enrolled');
    }
    const optionalPaths = spokes
      ? [...(source.optionalPaths ?? []), ...portableSpokePaths(spokes)]
      : source.optionalPaths;
    if (
      manifest.revision !== selection.revision ||
      manifest.source !== source.id ||
      manifest.acceptedRef !== source.ref ||
      manifest.sourceIdentity !== hash(JSON.stringify(source)) ||
      JSON.stringify(manifest.paths) !== JSON.stringify(source.paths) ||
      JSON.stringify(manifest.optionalPaths) !== JSON.stringify(optionalPaths) ||
      JSON.stringify(manifest.excludePaths) !== JSON.stringify(source.excludePaths) ||
      JSON.stringify(manifest.excludePathSegments) !== JSON.stringify(source.excludePathSegments) ||
      manifest.excludeHiddenPaths !== source.excludeHiddenPaths
    )
      throw new Error('Publication provenance differs from configured source');
    const selected = (path: string, policy: string) =>
      policy.endsWith('/') ? path.startsWith(policy) : path === policy;
    if (
      !manifest.files.length ||
      manifest.files.some(
        (file) =>
          !file.path.endsWith('.md') ||
          (![...source.paths, ...(source.optionalPaths ?? [])].some((policy) =>
            selected(file.path, policy),
          ) &&
            !(spokes && portableSpokePathSelected(spokes, file.path))) ||
          (spokes && !portableSpokePathPermitted(spokes, file.path)) ||
          source.excludePaths?.some((policy) => selected(file.path, policy)) ||
          file.path.split('/').some((part) => source.excludePathSegments?.includes(part)) ||
          (source.excludeHiddenPaths && file.path.split('/').some((part) => part.startsWith('.'))),
      ) ||
      source.paths.some((policy) => !manifest.files.some((file) => selected(file.path, policy)))
    )
      throw new Error('Publication files differ from configured source paths');
    const expected = new Set([
      'manifest.json',
      'context.json',
      ...manifest.files.map((file) => 'source/' + file.path),
    ]);
    if (
      expected.size !== manifest.files.length + 2 ||
      files.size !== expected.size ||
      [...files].some((file) => !expected.has(file))
    )
      throw new Error('Publication file set changed');
    // Independent source reads share the already-verified manifest and file-set
    // budget. Bound buffers and settle the entire wave before admission exits,
    // including failure/cancellation; report the first error in manifest order.
    for (let offset = 0; offset < manifest.files.length; offset += 8) {
      signal.throwIfAborted();
      const reads = await Promise.allSettled(
        manifest.files.slice(offset, offset + 8).map(async (file) => {
          const raw = await readFile(join(directory, 'source', file.path));
          if (raw.length !== file.bytes || hash(raw) !== file.sha256)
            throw new Error('Publication content changed');
        }),
      );
      for (const read of reads) if (read.status === 'rejected') throw read.reason;
      signal.throwIfAborted();
    }
    if (hash(await readFile(join(directory, 'context.json'))) !== manifest.contextSha256)
      throw new Error('Publication context changed');
    return manifest;
  }
}
