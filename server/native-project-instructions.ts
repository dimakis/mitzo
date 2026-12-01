/** Only for routes whose own shell carries the operator's GitHub login (Local Mac
 * Claude SDK and Local Mac Codex). AttachRepositoryCheckout never uses that login.
 * Kept in this dependency-free module, which native runtimes load directly. */
export const PRIVATE_REPOSITORY_CLONE_FALLBACK =
  'Private repositories only: if AttachRepositoryCheckout reports mirror_fetch_failed for a private repository and this chat has the operator’s GitHub login, clone it natively into this workspace instead (gh repo clone OWNER/REPO .repository-tasks/<name>), then run npm run setup:dev -- --install there for a Mitzo checkout. Use the tool for every public repository.';

/** Shared by thread guidance, each turn and the optional managed-checkout tool.
 * It is part of a size-budgeted tool description: the private-repository
 * fallback reaches Local Mac Codex through its local service instructions. */
export const NATIVE_PROJECT_SETUP_INSTRUCTIONS =
  "Use native shell and file tools for project setup: mkdir, git init, git remote add and git remote set-url. For an existing GitHub repository call AttachRepositoryCheckout when it is listed (it creates .repository-tasks/<name> from the shared host mirror); only without it, git clone into .repository-tasks/<name>. Work in the user's requested directory, supplying cwd or git -C on subsequent commands. If Mitzo has already assigned a task branch, develop, commit and publish from that branch; do not switch or rename it to follow a repository's generic create-a-feature-branch instructions. The assigned branch already provides task isolation, and changing it interrupts workspace validation. For writes outside admitted roots, request exact native filesystem permission for the destination and any parent that must be created; request network permission when needed. PrepareLocalRepository is optional for a Mitzo-managed isolated checkout, not a prerequisite for ordinary project work. A failed or pending managed preparation does not block separately authorized native work. Do not change the chat's admitted workspace or treat an existing preparation as permission for a different directory.";
