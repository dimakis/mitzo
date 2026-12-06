import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';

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

/**
 * Upper bound on any native policy root list (denied, readable, writable,
 * workspace, write-protected) in persisted snapshots, native helper plans and
 * composition. Denied roots are this fixed catalog (always present, so the
 * profile is stable within a turn), configured relocations and the
 * process-lifetime registry of retained private roots, which only grows until
 * restart. Production policies hold under 100 roots; 512 leaves headroom while
 * each consumer's existing byte budget (64 KiB) still bounds the payload.
 * Composition refuses an oversized policy explicitly; nothing is trimmed.
 */
export const MAX_NATIVE_POLICY_ROOTS = 512;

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

/** True when `path` is one of `roots` or lies inside one. Callers pass
 * canonical paths for both sides. */
export function withinHomeCredentialStore(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const child = relative(root, path);
    return child === '' || (child !== '..' && !child.startsWith('../') && !isAbsolute(child));
  });
}
