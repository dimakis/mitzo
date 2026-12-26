// Shared by server/git-workspace-retirement.ts and host scripts that run Git in
// directories a task could write.

/** Repository-local config keys that cannot make our Git commands execute a
 * program. Anything else (filter.*, diff.*.textconv, include*, credential.*,
 * core.sshCommand, ...) is refused. */
export const ALLOWED_GIT_CONFIG = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|quotepath|checkstat|trustctime|longpaths|sharedrepository|commentchar|commentstring|abbrev|compression|loosecompression|bigfilethreshold|splitindex|untrackedcache|preloadindex|fsyncmethod|sparsecheckout|sparsecheckoutcone|worktree)$/,
  // Overridden on every invocation by SAFE_GIT_OPTIONS (hooks off, fsmonitor off).
  /^core\.(hookspath|fsmonitor)$/,
  /^extensions\.(worktreeconfig|objectformat|partialclone|preciousobjects|refstorage)$/,
  /^remote\..+\.(url|pushurl|fetch|push|tagopt|prune|prunetags|promisor|partialclonefilter|gh-resolved|mirror|skipdefaultupdate|skipfetchall)$/,
  /^branch\..+\.[a-z0-9-]+$/,
  /^(user\.(name|email)|init\.defaultbranch|commit\.gpgsign|tag\.gpgsign|rerere\.enabled)$/,
  /^(pull|push|fetch|merge|rebase|status|log|index|feature|pack|advice|color|lfs|maintenance|gc|worktree|gui|column|help|blame|grep|clean|rerere)\.[a-z0-9-]+$/,
  /^diff\.(algorithm|renames|colormoved|mnemonicprefix|noprefix|renamelimit|submodule)$/,
];

/** Options that override the repository's config on every invocation. */
export const SAFE_GIT_OPTIONS = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '--no-pager',
];

/** A network remote. A local path (such as the host mirror) is not published. */
export function isPublishedRemoteUrl(url) {
  return /^(https?|ssh|git):\/\/[^/]/i.test(url) || /^[\w.-]+@[\w.-]+:[^/]/.test(url);
}
