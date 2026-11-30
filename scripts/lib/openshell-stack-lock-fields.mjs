// Dependency-free: imported by deployment prepare and by the release-lock writer.

export const knowledgeRuntimeFields = Object.freeze([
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
