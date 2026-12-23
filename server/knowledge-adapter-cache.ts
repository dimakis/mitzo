/** Reuse only a physical, fully verified conversion of the exact accepted revision.
 * Verification runs on every command start, so it uses asynchronous file system
 * reads with bounded concurrency: hashing a bundle must never block the server's
 * event loop while other chats are starting or streaming. */
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { KnowledgeBundleSelection } from './knowledge-publication-bridge.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** Concurrent file reads per verification wave; bounds buffers and descriptors. */
const VERIFY_CONCURRENCY = 16;
const physicalFile = async (path: string) => {
  if (!(await lstat(path)).isFile() || (await realpath(path)) !== resolve(path))
    throw Error('Cached knowledge metadata is not a physical file');
  return readFile(path);
};
const absent = async (path: string) => {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return true;
    throw error;
  }
};

export async function cachedKnowledgeConversion(
  root: string,
  identity: { revision: string; builderCommit: string; sourceUrl: string; portablePolicy: boolean },
  signal: AbortSignal,
): Promise<KnowledgeBundleSelection | undefined> {
  signal.throwIfAborted();
  const statePath = join(root, 'state.json');
  if (await absent(statePath)) return undefined;
  const state = JSON.parse((await physicalFile(statePath)).toString());
  if (
    state.status !== 'current' ||
    state.publishedCommit !== identity.revision ||
    state.builderCommit !== identity.builderCommit ||
    state.publishedSourceUrl !== identity.sourceUrl ||
    (state.portablePolicy ?? false) !== identity.portablePolicy
  )
    return undefined;
  const publications = await realpath(join(root, 'publications'));
  const directory = state.publicationDirectory;
  if (
    typeof directory !== 'string' ||
    !isAbsolute(directory) ||
    !directory.startsWith(publications + sep) ||
    directory === join(publications, 'current') ||
    (await realpath(directory)) !== directory ||
    !(await lstat(directory)).isDirectory()
  )
    throw Error('Cached knowledge publication directory is unsafe');
  const raw = await physicalFile(join(directory, 'baseline.json'));
  const baseline = JSON.parse(raw.toString());
  const receipt = JSON.parse((await physicalFile(join(directory, 'publication.json'))).toString());
  if (
    receipt.sourceCommit !== identity.revision ||
    receipt.builderCommit !== identity.builderCommit ||
    receipt.baselineSha256 !== hash(raw) ||
    receipt.payloadSha256 !== baseline.payloadSha256 ||
    baseline.startingCommit !== identity.revision ||
    Boolean(baseline.spokePolicy) !== identity.portablePolicy ||
    !isDeepStrictEqual(receipt, state.receipt)
  )
    throw Error('Cached knowledge bundle provenance changed');
  const seed = await verifyKnowledgeBundleFiles(directory, baseline, signal);
  return { seed, sourceCommit: identity.revision, baselineSha256: hash(raw) };
}

/** A previously verified selection, re-verified completely before it is served again. */
export async function reverifiedKnowledgeBundle(
  selection: KnowledgeBundleSelection,
  enrollment: { builderCommit: string; portablePolicy: boolean },
  signal: AbortSignal,
): Promise<KnowledgeBundleSelection> {
  signal.throwIfAborted();
  if (!isAbsolute(selection.seed) || (await realpath(selection.seed)) !== selection.seed)
    throw Error('Retained knowledge bundle moved');
  const directory = join(selection.seed, '..');
  const raw = await physicalFile(join(directory, 'baseline.json'));
  const baseline = JSON.parse(raw.toString());
  // The same enrollment identity a cache hit requires: a bundle built under a
  // previous builder pin or policy mode is never served for the current one.
  const receipt = JSON.parse((await physicalFile(join(directory, 'publication.json'))).toString());
  if (
    hash(raw) !== selection.baselineSha256 ||
    baseline.startingCommit !== selection.sourceCommit ||
    Boolean(baseline.spokePolicy) !== enrollment.portablePolicy ||
    receipt.sourceCommit !== selection.sourceCommit ||
    receipt.builderCommit !== enrollment.builderCommit ||
    receipt.baselineSha256 !== selection.baselineSha256 ||
    receipt.payloadSha256 !== baseline.payloadSha256
  )
    throw Error('Retained knowledge bundle provenance changed');
  await verifyKnowledgeBundleFiles(directory, baseline, signal);
  return { ...selection };
}

/** Every file under `directory/mgmt` must match its baseline record exactly, with none extra. */
async function verifyKnowledgeBundleFiles(
  directory: string,
  baseline: { files?: unknown },
  signal: AbortSignal,
): Promise<string> {
  const records = baseline.files as Record<string, { sha256: string; mode: string }> | undefined;
  if (!records || typeof records !== 'object' || Array.isArray(records))
    throw Error('Cached knowledge file manifest is invalid');
  const remaining = new Set(Object.keys(records));
  const seed = join(directory, 'mgmt');
  const files: Array<{ path: string; relative: string }> = [];
  const walk = async (path: string, prefix = ''): Promise<void> => {
    signal.throwIfAborted();
    if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== resolve(path))
      throw Error('Cached knowledge contains an unsafe directory');
    for (const name of await readdir(path)) {
      signal.throwIfAborted();
      const file = join(path, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = await lstat(file);
      if (stat.isDirectory()) await walk(file, relative);
      else {
        const record = Object.hasOwn(records, relative) ? records[relative] : undefined;
        if (
          !stat.isFile() ||
          !record ||
          !/^[a-f0-9]{64}$/.test(record.sha256) ||
          !/^0[0-7]{3}$/.test(record.mode) ||
          (stat.mode & 0o7777).toString(8).padStart(4, '0') !== record.mode
        )
          throw Error('Cached knowledge file integrity changed');
        files.push({ path: file, relative });
      }
    }
  };
  await walk(seed);
  // Hash in bounded waves; settle each wave completely before reporting its
  // first failure so no read outlives verification.
  for (let offset = 0; offset < files.length; offset += VERIFY_CONCURRENCY) {
    signal.throwIfAborted();
    const reads = await Promise.allSettled(
      files.slice(offset, offset + VERIFY_CONCURRENCY).map(async (file) => {
        if (hash(await readFile(file.path)) !== records[file.relative].sha256)
          throw Error('Cached knowledge file integrity changed');
        remaining.delete(file.relative);
      }),
    );
    for (const read of reads) if (read.status === 'rejected') throw read.reason;
  }
  if (remaining.size) throw Error('Cached knowledge files are missing');
  return seed;
}
