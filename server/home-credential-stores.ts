import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

export type HomeCredentialStoreKind = 'directory' | 'file';

/**
 * Operator credential and private-history stores under $HOME that no chat
 * sandbox may read or list. Every chat route (Local Mac Claude SDK outer
 * sandbox, Local Mac Codex native profiles and TaskExecution runs) denies the
 * whole subtree of each entry, including the entry itself, so neither reading
 * a file nor listing a directory works.
 *
 * Deny-by-default: an entry stays denied for every chat unless the launching
 * controller re-allows the exact path its own provider process needs (the
 * selected account's config directory or credential file). A chat never needs
 * another account's store, the operator's SSH/GPG keys, cloud CLI logins or
 * shell histories; GitHub reaches it through the Mitzo broker and GH_TOKEN.
 *
 * Add new stores here rather than to a single route so the routes cannot drift.
 * The kind only shapes regression fixtures; enforcement is a subtree deny for
 * either kind. Missing entries are harmless.
 */
export const HOME_CREDENTIAL_STORES: ReadonlyArray<
  readonly [relativePath: string, kind: HomeCredentialStoreKind]
> = Object.freeze([
  // Keys, signing and password managers.
  ['.ssh', 'directory'],
  ['.gnupg', 'directory'],
  ['.password-store', 'directory'],
  ['.config/op', 'directory'],
  ['Library/Keychains', 'directory'],
  // Model accounts and Mitzo private state.
  ['.claude-mitzo-accounts', 'directory'],
  ['.claude', 'directory'],
  ['.claude.json', 'file'],
  ['.claude.json.backup', 'file'],
  ['.codex', 'directory'],
  ['.mitzo', 'directory'],
  ['.cursor/mcp.json', 'file'],
  // Source hosting and package registries.
  ['.config/gh', 'directory'],
  ['.config/hub', 'file'],
  ['.git-credentials', 'file'],
  ['.config/git/credentials', 'file'],
  ['.netrc', 'file'],
  ['.npmrc', 'file'],
  ['.yarnrc.yml', 'file'],
  ['.pypirc', 'file'],
  ['.gem/credentials', 'file'],
  ['.cargo/credentials', 'file'],
  ['.cargo/credentials.toml', 'file'],
  ['.m2/settings-security.xml', 'file'],
  // Cloud, cluster and infrastructure logins.
  ['.aws', 'directory'],
  ['.azure', 'directory'],
  ['.config/gcloud', 'directory'],
  ['.boto', 'file'],
  ['.oci', 'directory'],
  ['.kube', 'directory'],
  ['.docker', 'directory'],
  ['.vault-token', 'file'],
  ['.terraform.d', 'directory'],
  ['.config/openshell', 'directory'],
  ['.config/gws', 'directory'],
  // Browser sessions.
  ['Library/Cookies', 'directory'],
  ['Library/Application Support/Google/Chrome', 'directory'],
  ['Library/Application Support/Firefox', 'directory'],
  ['Library/Application Support/BraveSoftware', 'directory'],
  ['Library/Application Support/Microsoft Edge', 'directory'],
  ['Library/Application Support/Arc', 'directory'],
  // Shell and REPL histories routinely capture pasted tokens.
  ['.zsh_history', 'file'],
  ['.zsh_sessions', 'directory'],
  ['.bash_history', 'file'],
  ['.bash_sessions', 'directory'],
  ['.python_history', 'file'],
  ['.node_repl_history', 'file'],
  ['.psql_history', 'file'],
  ['.mysql_history', 'file'],
  ['.sqlite_history', 'file'],
  ['.lesshst', 'file'],
  ['.viminfo', 'file'],
]);

// The native root-list bound lives in sandbox-authority.ts, which is part of
// the exact compiled native worker closure; re-exported here for callers.
export { MAX_NATIVE_POLICY_ROOTS } from './sandbox-authority.js';

/**
 * `GH_CONFIG_DIR` for chat commands that receive the host login as GH_TOKEN.
 * gh refuses to run when its existing config file is unreadable (the sandbox
 * denies ~/.config/gh), but treats a missing directory as defaults. This path
 * never exists and cannot be created by the operator account, so gh uses
 * built-in defaults plus GH_TOKEN and never touches the denied store.
 */
export const CHAT_GH_CONFIG_DIRECTORY = '/var/empty/mitzo-chat-gh-config';

/** Absolute (not yet canonicalized) store paths for one home directory. */
export function homeCredentialStoreRoots(home: string = homedir()): string[] {
  if (!isAbsolute(home)) throw new Error('Home directory must be absolute');
  return HOME_CREDENTIAL_STORES.map(([entry]) => join(home, entry));
}

/** Claude account storage. Operators may relocate the whole root. */
export function claudeAccountsDirectory() {
  const root = process.env.MITZO_CLAUDE_ACCOUNTS_DIR || join(homedir(), '.claude-mitzo-accounts');
  if (!isAbsolute(root)) throw Error('Claude account storage must be absolute');
  return root;
}

/** Mitzo's retained Codex login homes. */
export function codexPrivateDirectory() {
  const path = process.env.MITZO_CODEX_PRIVATE_DIR || join(homedir(), '.mitzo', 'private', 'codex');
  if (!isAbsolute(path)) throw new Error('Codex private directory must be absolute');
  return path;
}

/** The host Codex home, which holds its login. */
export function codexHomeDirectory() {
  const path = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (!isAbsolute(path)) throw new Error('Codex home must be absolute');
  return path;
}

/** Every operator credential store for this host: the catalog under $HOME plus
 * the account and Codex stores at their configured (possibly relocated)
 * locations. Both chat routes use this so relocation cannot make them drift. */
export function operatorCredentialStoreRoots(home: string = homedir()): string[] {
  return [
    ...new Set([
      ...homeCredentialStoreRoots(home),
      claudeAccountsDirectory(),
      codexHomeDirectory(),
      codexPrivateDirectory(),
    ]),
  ];
}

/**
 * Deepest level below $HOME at which repository credential files are denied:
 * 3 covers `~/projects/centaur/.env`, `~/projects/centaur-releases/<id>/.env`
 * and `~/tools/mitzo/frontend/.env`. Task checkouts live deeper (for example
 * `~/<repo>/.claude/repository-tasks/<id>` or `~/.local/share/mitzo/ordinary-
 * tasks/<id>`), so their own files stay readable.
 */
export const REPOSITORY_CREDENTIAL_FILE_DEPTH = 3;

/**
 * Read-deny globs for `.env` and `.env.*` files in the operator's repositories
 * under $HOME (incident centaur-pat-readable-from-sandboxes: another
 * repository's .env held a GitHub token). Each `*` is one whole path segment,
 * so the patterns match `<home>/.env`, `<home>/a/.env`, ... down to
 * REPOSITORY_CREDENTIAL_FILE_DEPTH segments; `.envrc` and other names do not
 * match. They apply regardless of the chat's workspace: a chat rooted in a
 * repository cannot read that repository's credential file either. Templates
 * such as `.env.example` are denied too; a deny glob has no exceptions.
 * `home` must be canonical and free of glob characters.
 */
export function repositoryCredentialFilePatterns(home: string): string[] {
  if (!isAbsolute(home) || /[\\*?[\]{}]/.test(home))
    throw Error('Repository credential patterns need a literal absolute home');
  const patterns: string[] = [];
  for (let depth = 0; depth <= REPOSITORY_CREDENTIAL_FILE_DEPTH; depth++) {
    const base = join(home, ...Array<string>(depth).fill('*'));
    patterns.push(join(base, '.env'), join(base, '.env.*'));
  }
  return patterns;
}

/** Bounds for workspaceRepositoryCredentialFiles; exceeding either refuses. */
export const MAX_WORKSPACE_CREDENTIAL_FILES = 128;
const MAX_WORKSPACE_CREDENTIAL_DIRECTORIES = 4096;
const isRepositoryCredentialName = (name: string) => name === '.env' || name.startsWith('.env.');
const UNREADABLE_DIRECTORY = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

/**
 * Existing files matched by repositoryCredentialFilePatterns that lie inside
 * one of `roots` (canonical, writable for a launch). A glob deny only stops the
 * sandbox from renaming the pattern's static base (`home`) and its ancestors,
 * so inside a writable workspace an agent could otherwise rename a parent
 * (`mv frontend a/b/`) to move a file below the pattern depth and read it.
 * Denying these files as literal paths as well makes the sandbox protect their
 * parent directories (the vnodes only; sibling rm/mv keep working).
 * Only roots at most REPOSITORY_CREDENTIAL_FILE_DEPTH below `home` can hold
 * matches, so deep task checkouts cost nothing. Directories the host cannot
 * list are skipped; the scan refuses past its bounds rather than truncating.
 */
export function workspaceRepositoryCredentialFiles(
  home: string,
  roots: readonly string[],
): string[] {
  const files = new Set<string>();
  let directories = 0;
  const walk = (directory: string, depth: number) => {
    if (++directories > MAX_WORKSPACE_CREDENTIAL_DIRECTORIES)
      throw Error('Workspace credential file scan exceeds its directory bound');
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (UNREADABLE_DIRECTORY.has((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (isRepositoryCredentialName(entry.name)) {
        files.add(path);
        if (files.size > MAX_WORKSPACE_CREDENTIAL_FILES)
          throw Error('Workspace holds too many repository credential files');
      } else if (entry.isDirectory() && depth < REPOSITORY_CREDENTIAL_FILE_DEPTH)
        walk(path, depth + 1);
    }
  };
  for (const root of new Set(roots)) {
    const below = relative(home, root);
    if (below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) continue;
    const depth = below === '' ? 0 : below.split(sep).length;
    if (depth <= REPOSITORY_CREDENTIAL_FILE_DEPTH) walk(root, depth);
  }
  return [...files].sort();
}

/** True when `path` is one of `roots` or lies inside one. Callers pass
 * canonical paths for both sides. */
export function withinHomeCredentialStore(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const child = relative(root, path);
    return child === '' || (child !== '..' && !child.startsWith('../') && !isAbsolute(child));
  });
}
