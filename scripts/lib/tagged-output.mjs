/**
 * Tells what a build tool wrote into a directory it tagged (CACHEDIR.TAG) from
 * anything else kept there.
 *
 * Git ignores `target/`, so notes, scratch crates or stubs placed there show up
 * neither as uncommitted nor as unpushed work. A caller that removes the
 * directory has to look inside. Known are the names Cargo and rustc write into a
 * target directory, Cargo's registry cache and a Python virtual environment;
 * everything else counts as foreign, other tools' output included. So does
 * rustdoc's `doc/`: any page in it could be somebody's own.
 *
 * This finds files that were added. It cannot tell that a file the tool wrote was
 * edited or replaced afterwards: a dependency's source in the registry or the
 * environment, or a file in a build unit's own directory, is regenerable like
 * node_modules.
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
/** Other tagged directories, by the names their tool writes at the top. */
const OTHER_LAYOUTS = [
  { marker: 'index', names: new Set(['CACHEDIR.TAG', 'index', 'cache', 'src', '.DS_Store']) },
  {
    marker: 'pyvenv.cfg',
    names: new Set(
      'CACHEDIR.TAG .gitignore .lock .DS_Store pyvenv.cfg bin include lib lib64 share'.split(' '),
    ),
  },
];
const PROFILE_FILES = /^\.(cargo-lock|cargo-build-lock|cargo-artifact-lock|DS_Store)$/;
const HASHED = /-[0-9a-f]{16}(\.|$)/;
const ARTIFACT = /\.(d|rlib|rmeta|a|o|so|dylib|dll|lib|exp|exe|pdb|wasm|dwp|dSYM)$/;
/** `target/<triple>/<profile>`, itself possibly below a nested target directory. */
const ROOT_DEPTH = 3;

/** Removed during the scan (a build cleaning up): nothing left to protect. */
const unlessGone = (value) => (cause) => {
  if (cause.code === 'ENOENT') return value;
  throw cause;
};
const list = (directory) => readdir(directory, { withFileTypes: true }).catch(unlessGone([]));
const has = (entries, name) => entries.some((entry) => entry.name === name);

/** Packages and crates built in this profile, from the hashed names Cargo and rustc
 * give them: `.fingerprint/app-x-<hash>`, `deps/app_x-<hash>.d`. */
async function builtCrates(profile) {
  const crates = new Set();
  for (const name of ['.fingerprint', 'deps', 'examples'])
    for (const { name: file } of await list(join(profile, name)))
      if (HASHED.test(file)) crates.add(crateOf(file.replace(HASHED, '.')));
  return crates;
}
const crateOf = (file) => file.replace(/\..*$/, '').replace(/^lib/, '').replaceAll('-', '_');

/** An output of rustc, directly in a profile, deps or examples. One without a
 * hash (`app`, `libapp.dylib`) counts only when that crate was built here: any
 * other executable or library is somebody's own. */
async function isArtifact(directory, entry, crates) {
  const { name } = entry;
  if (HASHED.test(name))
    return entry.isDirectory()
      ? name.endsWith('.dSYM')
      : ARTIFACT.test(name) || /-[0-9a-f]{16}$/.test(name);
  if (!crates.has(crateOf(name))) return false;
  if (ARTIFACT.test(name)) return !entry.isDirectory() || name.endsWith('.dSYM');
  if (name.includes('.') || !entry.isFile()) return false;
  const info = await lstat(join(directory, name)).catch(unlessGone(null));
  return !info || (info.mode & 0o111) !== 0; // a binary
}

async function* foreignInProfile(directory, entries) {
  const crates = await builtCrates(directory);
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && ['deps', 'examples'].includes(entry.name)) {
      for (const child of await list(path))
        if (child.name !== '.DS_Store' && !(await isArtifact(path, child, crates)))
          yield join(path, child.name);
    } else if (
      entry.isDirectory() &&
      ['.fingerprint', 'build', 'incremental'].includes(entry.name)
    ) {
      // One directory per unit; a build script may write any file inside its own.
      const unit = entry.name === 'incremental' ? /-[0-9a-z]+$/ : HASHED;
      for (const child of await list(path))
        if (child.name !== '.DS_Store' && !(child.isDirectory() && unit.test(child.name)))
          yield join(path, child.name);
    } else if (!PROFILE_FILES.test(entry.name) && !(await isArtifact(directory, entry, crates)))
      yield path;
  }
}

async function* foreignInTarget(directory, entries, depth) {
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (!entry.isDirectory()) {
      if (!ROOT_FILES.has(entry.name)) yield path;
      continue;
    }
    const children = await list(path);
    if (has(children, '.fingerprint')) yield* foreignInProfile(path, children);
    else if (depth < ROOT_DEPTH) yield* foreignInTarget(path, children, depth + 1);
    else yield path;
  }
}

/** Paths in a tagged directory that its tool did not write: files, and
 * directories not looked into further. A directory that cannot be read throws:
 * nothing is proven then. */
export async function* foreignEntries(directory) {
  const entries = await list(directory);
  const layout = OTHER_LAYOUTS.find(({ marker }) => has(entries, marker));
  if (!layout) return yield* foreignInTarget(directory, entries, 0);
  for (const entry of entries) if (!layout.names.has(entry.name)) yield join(directory, entry.name);
}

/** The first of them, or null. */
export async function findForeignEntry(directory) {
  for await (const path of foreignEntries(directory)) return path;
  return null;
}
