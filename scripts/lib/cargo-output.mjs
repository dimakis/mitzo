/**
 * Tells Cargo's own build output from anything else kept in a `target/`.
 *
 * Git ignores `target/`, so notes, scratch crates or stubs placed there show up
 * neither as uncommitted nor as unpushed work. A caller that removes the
 * directory has to look inside. Only names Cargo and rustc write are known;
 * everything else counts as foreign, other tools' output included.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT_FILES = new Set([
  'CACHEDIR.TAG',
  '.rustc_info.json',
  '.rustdoc_fingerprint.json',
  '.future-incompat-report.json',
  '.DS_Store',
]);
const PROFILE_FILES = /^\.(cargo-lock|cargo-build-lock|cargo-artifact-lock|DS_Store)$/;
const HASHED = /-[0-9a-f]{16}(\.|$)/;
const ARTIFACT = /\.(d|rlib|rmeta|a|o|so|dylib|dll|lib|exp|exe|pdb|wasm|dwp|dSYM)$/;
/** `target/<triple>/<profile>`, itself possibly below a nested target directory. */
const ROOT_DEPTH = 3;

const list = (directory) => readdir(directory, { withFileTypes: true });
const has = (entries, name) => entries.some((entry) => entry.name === name);

/** A final artifact or rustc intermediate, directly in a profile, deps or examples. */
async function isArtifact(directory, entry) {
  if (entry.isDirectory()) return entry.name.endsWith('.dSYM');
  if (HASHED.test(entry.name) || ARTIFACT.test(entry.name)) return true;
  if (entry.name.includes('.') || !entry.isFile()) return false;
  return ((await lstat(join(directory, entry.name))).mode & 0o111) !== 0; // a binary
}

async function foreignInProfile(directory, entries) {
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && ['deps', 'examples'].includes(entry.name)) {
      for (const child of await list(path))
        if (child.name !== '.DS_Store' && !(await isArtifact(path, child)))
          return join(path, child.name);
    } else if (
      entry.isDirectory() &&
      ['.fingerprint', 'build', 'incremental'].includes(entry.name)
    ) {
      // One directory per unit; a build script may write any file inside its own.
      const unit = entry.name === 'incremental' ? /-[0-9a-z]+$/ : HASHED;
      for (const child of await list(path))
        if (child.name !== '.DS_Store' && !(child.isDirectory() && unit.test(child.name)))
          return join(path, child.name);
    } else if (!PROFILE_FILES.test(entry.name) && !(await isArtifact(directory, entry)))
      return path;
  }
  return null;
}

/** Path of the first entry in a target directory that Cargo did not write, or null. */
export async function findForeignEntry(directory, depth = 0) {
  for (const entry of await list(directory)) {
    const path = join(directory, entry.name);
    if (!entry.isDirectory()) {
      if (!ROOT_FILES.has(entry.name)) return path;
      continue;
    }
    const entries = await list(path);
    if (entry.name === 'doc' && has(entries, 'static.files')) continue; // rustdoc
    const foreign = has(entries, '.fingerprint')
      ? await foreignInProfile(path, entries)
      : depth < ROOT_DEPTH
        ? await findForeignEntry(path, depth + 1)
        : path;
    if (foreign) return foreign;
  }
  return null;
}
