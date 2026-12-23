import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { rebuiltSupervisorFields, restagedLockFields } from './openshell-stack-lock-fields.mjs';
import {
  checkReviewedHandlerRegistration,
  parseReviewedHandlerRegistration,
} from './reviewed-handler-registration.mjs';

/** Read data from accepted Git blobs, never import or execute a previous release.
 * The private selector identifies its declaring release; its receipt identifies
 * an accepted ancestor. The old contract must still match the measured binary,
 * image and stack before any source-only renewal is permitted.
 */
export function readAcceptedOpenShellSource(root, selector) {
  assert.equal(realpathSync(selector), selector);
  let directory = dirname(selector);
  while (basename(directory) !== '.runtime-targets') {
    const parent = dirname(directory);
    assert.notEqual(parent, directory);
    directory = parent;
  }
  const receipt = join(dirname(directory), 'release.txt');
  const stat = lstatSync(receipt);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid());
  assert(stat.size <= 65536);
  const contents = readFileSync(receipt, 'utf8');
  const commits = [...contents.matchAll(/^source_commit=([a-f0-9]{40})$/gm)];
  const trees = [...contents.matchAll(/^source_tree=([a-f0-9]{40})$/gm)];
  assert.equal(commits.length, 1);
  assert.equal(trees.length, 1);
  const commit = commits[0][1];
  const git = (...args) =>
    execFileSync('git', ['--no-replace-objects', '-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main');
  assert.equal(git('rev-parse', `${commit}^{tree}`), trees[0][1]);
  const source = git('show', `${commit}:${reviewedHandlerManifestPath}`);
  const revision = source.match(
    /export const reviewedConnectionsRuntimeImplementationRevision\s*=\s*'([^'\r\n]+)';/,
  );
  assert(revision);
  const artifacts = readAcceptedReviewedHandlerArtifacts(root, commit, source);
  const codexVersion = git('show', `${commit}:docs/spikes/openshell-codex/runtime-codex-version`);
  assert(/^\d+\.\d+\.\d+$/.test(codexVersion));
  return { revision: revision[1], artifacts, codexVersion, releaseRoot: dirname(directory) };
}

export const reviewedHandlerManifestPath = 'server/connections/reviewed-handler-artifacts.ts';
const committedArtifacts =
  /export const reviewedHandlerSourceArtifacts = Object\.freeze\(\{([\s\S]*?)\}\);/;

/** Fingerprints committed as a literal by manifests before they were derived. */
export function committedReviewedHandlerArtifacts(source) {
  const entries = source.match(committedArtifacts);
  assert(entries);
  const pair = /'([^'\r\n]+)'\s*:\s*'([a-f0-9]{64})'/g;
  const artifacts = [...entries[1].matchAll(pair)].map((match) => [match[1], match[2]]);
  assert(artifacts.length > 0 && artifacts.length <= 10000);
  assert.equal(new Set(artifacts.map(([name]) => name)).size, artifacts.length);
  assert.equal(entries[1].replace(pair, '').replace(/[\s,]/g, ''), '');
  return artifacts;
}

/** Hash registered sources (paths relative to server/connections) from one
 * commit's Git blobs, exactly as reviewedHandlerSourceFingerprint hashes the
 * checked-out files. Missing or non-blob entries fail closed. */
export function fingerprintAcceptedSources(root, commit, files) {
  const paths = files.map((file) => {
    const path = posix.normalize(posix.join('server/connections', file));
    assert(!path.startsWith('../') && !posix.isAbsolute(path), `outside repository: ${file}`);
    return path;
  });
  const output = execFileSync('git', ['--no-replace-objects', '-C', root, 'cat-file', '--batch'], {
    input: paths.map((path) => `${commit}:${path}\n`).join(''),
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let offset = 0;
  return files.map((file) => {
    const end = output.indexOf(10, offset);
    assert(end >= 0, `no Git object for ${file}`);
    const header = output.subarray(offset, end).toString('utf8').split(' ');
    assert(header.length === 3 && header[1] === 'blob', `accepted source is not a blob: ${file}`);
    const size = Number(header[2]);
    const content = output.subarray(end + 1, end + 1 + size);
    assert.equal(content.length, size);
    offset = end + 1 + size + 1;
    const normalized = content.toString('utf8').replace(/\r\n/g, '\n');
    return [file, createHash('sha256').update(normalized).digest('hex')];
  });
}

/** Reviewed handler fingerprints of an accepted commit: the committed literal
 * for manifests that still carry one, otherwise the registered sources hashed
 * from that commit's blobs. Never imports or executes the manifest. */
export function readAcceptedReviewedHandlerArtifacts(root, commit, source) {
  if (committedArtifacts.test(source)) return committedReviewedHandlerArtifacts(source);
  const { files } = parseReviewedHandlerRegistration(source);
  checkReviewedHandlerRegistration(files);
  return fingerprintAcceptedSources(root, commit, files);
}

export const stackLockPath = 'infra/openshell/production-stack.lock.json';

/** Remove the fields an image restage or supervisor rebuild may rewrite; what
 * remains must not move. A supervisor section is never added or removed. */
function unchangedByRestage(lock) {
  const omit = (value, fields) =>
    Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !fields.includes(key)));
  return {
    ...lock,
    runtime: omit(lock?.runtime, restagedLockFields.runtime),
    policy: omit(lock?.policy, restagedLockFields.policy),
    ...(lock?.supervisor === undefined
      ? {}
      : { supervisor: omit(lock.supervisor, rebuiltSupervisorFields) }),
  };
}

/** A candidate may adopt a restaged OpenShell image, or a supervisor rebuilt
 * from its pinned source commit, only through its accepted stack lock: the
 * selected manifest must be the candidate checkout's own lock file, equal to
 * the Git blob of an accepted main commit; that lock must pin the configured
 * image; a changed runtime entry must declare the candidate's Codex pin; a
 * changed supervisor must keep its sourceCommit; and the lock may differ from
 * the prior release's only in fields image staging or that rebuild rewrites.
 * Any other stack change (gateway, supervisor source, providers, defaults, base
 * image) is still refused. The deployment preflight separately proves the local
 * runtime and supervisor digests, the supervisor's revision label and the
 * image's Codex version.
 */
export function assertAcceptedOpenShellImageAdoption(root, env, config, priorConfig, codexVersion) {
  assert.equal(realpathSync(env.MITZO_OPENSHELL_STACK_MANIFEST), join(root, stackLockPath));
  const git = (...args) =>
    execFileSync('git', ['--no-replace-objects', '-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main');
  const accepted = JSON.parse(git('show', `HEAD:${stackLockPath}`));
  assert.deepEqual(config.seedStackManifest, accepted);
  assert.equal(accepted.runtime?.image, config.image);
  const prior = priorConfig.seedStackManifest;
  // An unchanged runtime entry was accepted with the prior release's contract;
  // a restaged one must attest the candidate's Codex pin.
  if (!isDeepStrictEqual(accepted.runtime, prior?.runtime))
    assert.equal(accepted.runtime?.codexVersion, codexVersion);
  // A rebuilt supervisor names the commit the preflight checks its label against.
  if (!isDeepStrictEqual(accepted.supervisor, prior?.supervisor))
    assert.match(String(accepted.supervisor?.sourceCommit), /^[a-f0-9]{40}$/);
  assert.deepEqual(unchangedByRestage(accepted), unchangedByRestage(prior));
}

export function previousOpenShellContract(config, cliSha256, source) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ordinary-openshell-codex-owner-v1',
        source.revision,
        [...source.artifacts].sort(([a], [b]) => a.localeCompare(b)),
        source.codexVersion,
        cliSha256,
        config.image,
        config.seedStackManifest,
      ]),
    )
    .digest('hex');
}
