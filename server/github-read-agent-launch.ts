import { isAbsolute, relative, sep } from 'node:path';

/** Launch facts for the shared agent GitHub read channel: a read-only `gh` front
 * directory, the owner-only socket and its per-server capability. Only launches
 * that already receive the host operator's GitHub login are given these, so the
 * channel grants no read authority a chat did not already hold. */
export interface GitHubReadAgentLaunch {
  readonly root: string;
  readonly binDirectory: string;
  readonly socketPath: string;
  environment(path: string | undefined): Record<string, string>;
}

let installed: GitHubReadAgentLaunch | undefined;
/** Application composition installs the started channel once. */
export function installGitHubReadAgentLaunch(launch: GitHubReadAgentLaunch | undefined) {
  installed = launch;
}
export function githubReadAgentLaunch(): GitHubReadAgentLaunch | undefined {
  return installed;
}

/** The shim must be readable and not writable by the chat: a shared writable
 * front would let one chat alter another chat's gh. */
export function githubReadShimAdmissible(
  binDirectory: string,
  policy: {
    readableRoots: readonly string[];
    deniedRoots: readonly string[];
    workspaceRoots: readonly string[];
    temporaryRoots?: readonly string[];
  },
) {
  const contains = (root: string, path: string) => {
    const child = relative(root, path);
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
  };
  return (
    policy.readableRoots.some((root) => contains(root, binDirectory)) &&
    !policy.deniedRoots.some(
      (root) => contains(root, binDirectory) || contains(binDirectory, root),
    ) &&
    ![...policy.workspaceRoots, ...(policy.temporaryRoots ?? [])].some((root) =>
      contains(root, binDirectory),
    )
  );
}
