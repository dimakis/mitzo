import { configuredKnowledgeLibraryPrivatePaths } from './knowledge-library-private-paths.js';
import { workspaceRuntimePrivateFiles } from './workspace-runtime-private-paths.js';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { telosPrivateStorageRoots } from './telos-private-paths.js';
import { claudeAccountsDirectory } from './claude-account-store.js';
export function codexPrivateDirectory() {
  const path = process.env.MITZO_CODEX_PRIVATE_DIR || join(homedir(), '.mitzo', 'private', 'codex');
  if (!isAbsolute(path)) throw new Error('Codex private directory must be absolute');
  return path;
}
function canonical(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(full);
    return parent === full ? full : join(canonical(parent), basename(full));
  }
}
// Process-lifetime registry shared by profile consumers and all path guards.
// Removing a configured account must not make its credential storage public.
const observedProfileRoots = new Set<string>();
export function protectCodexProfileRoots(roots: string[]) {
  const resolved = roots.map(canonical);
  // This directory is always denied, including before the first login capture.
  // Retain the ancestor itself so a later configuration change cannot expose
  // homes that were reopened without registering a redundant child.
  observedProfileRoots.add(canonical(codexPrivateDirectory()));
  for (const root of resolved) {
    // Reopening a retained login registers its private home. An existing
    // ancestor already denies that whole subtree; adding a redundant child
    // would change other live conversations' native permission fingerprints.
    const covered = [...observedProfileRoots].some((parent) => {
      const rel = relative(parent, root);
      return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'));
    });
    if (!covered) observedProfileRoots.add(root);
  }
}

type PrivatePathOptions = { allowHostGithubCredentials?: boolean };

export function privateCodexRoots(
  extraRoots: string[] = [],
  options: PrivatePathOptions = {},
): string[] {
  protectCodexProfileRoots(configuredKnowledgeLibraryPrivatePaths());
  protectCodexProfileRoots(workspaceRuntimePrivateFiles());
  protectCodexProfileRoots(telosPrivateStorageRoots());
  protectCodexProfileRoots([claudeAccountsDirectory()]);
  return [
    codexPrivateDirectory(),
    process.env.CODEX_HOME || join(homedir(), '.codex'),
    ...observedProfileRoots,
    ...extraRoots,
    ...[
      '.mitzo',
      '.claude',
      '.claude.json',
      '.aws',
      '.ssh',
      '.config/gcloud',
      '.config/openshell',
      '.config/gws',
      '.cursor/mcp.json',
      'Library/Keychains',
    ].map((p) => join(homedir(), p)),
    // Owned Local Mac native execution uses the ordinary host gh login. Omit
    // only this default entry; explicit/runtime protections still win after
    // canonicalization, including when gh's directory aliases private storage.
    ...(!options.allowHostGithubCredentials ? [join(homedir(), '.config', 'gh')] : []),
    join(process.cwd(), '.env'),
    ...(process.env.MITZO_KEYCHAIN_HELPER ? [process.env.MITZO_KEYCHAIN_HELPER] : []),
    ...(process.env.MITZO_KEYCHAIN_CONNECTIONS_DIR
      ? [process.env.MITZO_KEYCHAIN_CONNECTIONS_DIR]
      : []),
    ...(process.env.MITZO_ACCOUNT_PROFILES_FILE ? [process.env.MITZO_ACCOUNT_PROFILES_FILE] : []),
    ...(process.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE
      ? [process.env.MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE]
      : []),
    ...(process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB
      ? [dirname(process.env.MITZO_OPENAI_ACCOUNT_ENROLLMENT_DB)]
      : []),
  ].map(canonical);
}

export function isPrivateCodexPath(path: string, extraRoots: string[] = []) {
  const target = canonical(path);
  return privateCodexRoots(extraRoots).some((root) => {
    const rel = relative(canonical(root), target);
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'));
  });
}

/** Freeze known private roots for one delivery/query, retaining canonical alias checks. */
export function privateCodexPathSnapshot(
  extraRoots: string[] = [],
  options: PrivatePathOptions = {},
) {
  const roots = privateCodexRoots(extraRoots, options);
  // Compare canonical targets with both the configured and canonical form of
  // each root, so a symlinked home or temp directory cannot hide a private root.
  const aliases = (root: string) => {
    try {
      return [resolve(root), canonical(root)];
    } catch {
      // An unresolvable root still protects its configured path.
      return [resolve(root)];
    }
  };
  const prefixes = [...new Set(roots.flatMap(aliases))].map((root) =>
    root.endsWith(sep) ? root : root + sep,
  );
  // One snapshot serves one scan or query. Reuse each parent directory's
  // resolution, but still inspect every file so a symlinked entry resolves
  // exactly as an uncached realpath would.
  const directories = new Map<string, string>();
  const resolvedTarget = (path: string) => {
    const full = resolve(path);
    const parent = dirname(full);
    if (parent === full) return canonical(full);
    let directory = directories.get(parent);
    if (directory === undefined) {
      directory = canonical(parent);
      directories.set(parent, directory);
    }
    try {
      if (lstatSync(full).isSymbolicLink()) return canonical(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return join(directory, basename(full));
  };
  return {
    roots,
    isPrivate: (path: string) => {
      const target = resolvedTarget(path);
      const withSeparator = target.endsWith(sep) ? target : target + sep;
      return prefixes.some((prefix) => withSeparator.startsWith(prefix));
    },
  };
}

/** Snapshot once per request. Keep all previously known login roots protected even
 * when an account is removed or its configuration becomes temporarily unreadable.
 * Before the first valid snapshot, unknown private roots require fail-closed access.
 */
export function createCodexPathProtection(loadRoots: () => string[]) {
  let knownRoots: Set<string> | undefined;
  return () => {
    // A newly malformed Library enrollment may contain an unknown state root.
    // Fail closed even when account-profile roots were observed previously.
    try {
      protectCodexProfileRoots(configuredKnowledgeLibraryPrivatePaths());
      protectCodexProfileRoots(workspaceRuntimePrivateFiles());
    } catch {
      return () => true;
    }
    try {
      const roots = loadRoots().map(canonical);
      knownRoots ??= new Set<string>();
      roots.forEach((root) => knownRoots!.add(root));
    } catch {
      if (!knownRoots) return () => true;
    }
    const roots = [...knownRoots!];
    return (path: string) => isPrivateCodexPath(path, roots);
  };
}
