#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { validateRuntimeMarkerEnvironment } from './verify-openshell-production.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

const knowledgeRuntimeFields = Object.freeze([
  'knowledgeSchemaVersion',
  'knowledgeCompilerCommit',
  'knowledgeCompilerSha256',
  'knowledgeRecipeSha256',
  'dependencyProjectionSha256',
  'jiraRuntimeInputsSha256',
  'runtimeInputsSha256',
  'targetPlatform',
  'targetMarkerEnvironmentB64',
]);

/** Every stack-lock field updateReleasePins may rewrite when an image is
 * restaged. Deployment adopts a changed lock only when all other fields equal
 * the prior release's lock. */
export const restagedLockFields = Object.freeze({
  runtime: Object.freeze([
    'image',
    'digest',
    'mitzoSourceCommit',
    'mgmtSourceCommit',
    'codexVersion',
    'seedPayloadSha256',
    ...knowledgeRuntimeFields,
  ]),
  policy: Object.freeze(['sha256']),
});

export function updateReleasePins({
  manifest,
  environment,
  image,
  digest,
  mitzoCommit,
  mgmtCommit,
  policyDigest,
  knowledgeContract,
  codexVersion,
}) {
  invariant(
    /^[^\s:]+(?:\/[^\s:]+)*:[^\s:]+$/.test(image) && !/:(?:latest|dev)$/.test(image),
    'runtime image must use an explicit immutable tag',
  );
  invariant(/^sha256:[0-9a-f]{64}$/.test(digest), 'runtime digest must be sha256');
  invariant(/^[0-9a-f]{40}$/.test(mitzoCommit), 'Mitzo source commit must be full SHA-1');
  invariant(/^[0-9a-f]{40}$/.test(mgmtCommit), 'MGMT source commit must be full SHA-1');
  invariant(/^[0-9a-f]{64}$/.test(policyDigest), 'policy digest must be SHA-256');
  invariant(
    manifest?.schemaVersion === 1 && manifest.runtime && manifest.policy,
    'invalid production stack lock',
  );

  const nextManifest = structuredClone(manifest);
  Object.assign(nextManifest.runtime, {
    image,
    digest,
    mitzoSourceCommit: mitzoCommit,
    mgmtSourceCommit: mgmtCommit,
  });
  // The image's own Codex, observed by the staging script. A new image never
  // inherits the previous image's declaration.
  if (codexVersion !== undefined) {
    invariant(/^\d+\.\d+\.\d+$/.test(codexVersion), 'runtime Codex version must be x.y.z');
    nextManifest.runtime.codexVersion = codexVersion;
  } else delete nextManifest.runtime.codexVersion;
  if (knowledgeContract !== undefined) {
    invariant(knowledgeContract.knowledgeSchemaVersion === 1, 'unsupported knowledge schema');
    invariant(
      /^[a-f0-9]{40}$/.test(knowledgeContract.knowledgeCompilerCommit),
      'compiler must be commit-pinned',
    );
    for (const field of [
      'knowledgeCompilerSha256',
      'knowledgeRecipeSha256',
      'dependencyProjectionSha256',
      'jiraRuntimeInputsSha256',
      'runtimeInputsSha256',
    ]) {
      invariant(
        /^[a-f0-9]{64}$/.test(knowledgeContract[field]),
        `missing runtime attestation: ${field}`,
      );
    }
    validateRuntimeMarkerEnvironment(
      knowledgeContract.targetMarkerEnvironmentB64,
      knowledgeContract.targetPlatform,
    );
    for (const field of knowledgeRuntimeFields) {
      nextManifest.runtime[field] = knowledgeContract[field];
    }
    delete nextManifest.runtime.seedPayloadSha256;
  }
  nextManifest.policy.sha256 = policyDigest;

  const imageLine = /^MITZO_OPENSHELL_IMAGE=.*$/m;
  invariant(imageLine.test(environment), 'production environment example has no image pin');
  const nextEnvironment = environment.replace(imageLine, `MITZO_OPENSHELL_IMAGE=${image}`);
  return { manifest: nextManifest, environment: nextEnvironment };
}

export function main(argv = process.argv.slice(2)) {
  const [image, digest, mitzoCommit, mgmtCommit, policyDigest, contractPath, codexVersion] = argv;
  invariant(
    image && digest && mitzoCommit && mgmtCommit && policyDigest,
    'usage: update-openshell-release-lock IMAGE DIGEST MITZO_COMMIT MGMT_COMMIT POLICY_SHA256 [CONTRACT_JSON [CODEX_VERSION]]',
  );
  const manifestPath = resolve(repoRoot, 'infra/openshell/production-stack.lock.json');
  const environmentPath = resolve(repoRoot, 'infra/openshell/production.env.example');
  const currentManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const currentEnvironment = readFileSync(environmentPath, 'utf8');
  const updated = updateReleasePins({
    manifest: currentManifest,
    environment: currentEnvironment,
    image,
    digest,
    mitzoCommit,
    mgmtCommit,
    policyDigest,
    knowledgeContract: contractPath ? JSON.parse(readFileSync(contractPath, 'utf8')) : undefined,
    codexVersion,
  });
  writeFileSync(manifestPath, `${JSON.stringify(updated.manifest, null, 2)}\n`);
  writeFileSync(environmentPath, updated.environment);
  console.log(`OPENSHELL_RELEASE_LOCK_UPDATED=${image}@${digest}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'unknown release-lock error');
    process.exitCode = 1;
  }
}
