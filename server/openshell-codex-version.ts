/** Reviewed OpenShell Codex CLI pin upgrades, keyed by the current pin.
 *
 * Two consumers share this table:
 * - Deployment renewal may renew a declaration accepted under a listed earlier
 *   pin, with the same targetId and OpenShell CLI binary
 *   (scripts/lib/release-runtime-declarations.mjs). Image and stack-lock
 *   changes are a separate rule there: only a restage pinned by the accepted
 *   lock, which must declare the current pin.
 * - The app-server connection admits a sandbox that reports a listed earlier
 *   version, so owned sandboxes retained from an earlier image keep working
 *   until lifecycle cleanup removes them. The deployment preflight separately
 *   requires the pinned image itself to contain exactly the current version,
 *   so new sandboxes run the pin. Profile-path conversations instead migrate
 *   retained sandboxes to the locked image on resume; see
 *   docs/features/codex-runtime-0.171.0.md.
 *
 * Shaped like Local Codex's REVIEWED_V2_CLI_UPGRADES, but a separate review.
 * Dimitri accepted renewal across 0.160.0 -> 0.171.0 for Deploy 3 on 2026-11-30
 * (PR #1491) and chose to keep retained 0.160.0 sandboxes continuable after
 * the image rebuild. See docs/features/codex-runtime-0.171.0.md. The image
 * was never rebuilt on 0.171.0, so the deployed image still runs 0.160.0; the
 * 0.178.0 upgrade (docs/features/codex-runtime-0.178.0.md) keeps admitting
 * both earlier versions so OpenShell chats keep working until the image is
 * rebuilt on the pin. Unlisted versions stay refused; add an entry only with
 * a new review.
 */
const REVIEWED_OPENSHELL_CODEX_CLI_UPGRADES: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    '0.178.0': Object.freeze(['0.171.0', '0.160.0']),
  });

export function reviewedOpenShellCodexPriorVersions(current: string): readonly string[] {
  return REVIEWED_OPENSHELL_CODEX_CLI_UPGRADES[current] ?? [];
}

/** Codex reports `<originator>/<version> (...)` from app-server initialize. */
export function codexVersionFromUserAgent(userAgent: unknown): string | undefined {
  if (typeof userAgent !== 'string' || userAgent.length > 1024) return undefined;
  return /^[^\s/]+\/(\d+\.\d+\.\d+)(?:\s|$)/.exec(userAgent)?.[1];
}
