/** Host-owned admission handed to the shared permission handler (`hostPolicy`). */
export interface ModeHostPolicy {
  readonly scope: string;
  isCurrent(): boolean;
}

/**
 * Decide one call, admitting it without a card while `admits()` holds.
 *
 * `decide` must call the shared permission handler with its ordinary options
 * plus the given `hostPolicy` when present. The handler applies the policy only
 * after Ask, skill, workspace and authority checks, re-observes `admits()` at
 * admission and records a `policy` audit row naming `scope`. If the session
 * stops qualifying while those checks await, the handler refuses without a card
 * and this re-decides exactly once through the ordinary grant or card, so one
 * call never fails spuriously or shows two cards.
 */
export async function decideWithModeAdmission<R>(
  admits: () => boolean,
  scope: string,
  decide: (hostPolicy?: ModeHostPolicy) => Promise<R>,
): Promise<{ decision: R; admittedByMode: boolean }> {
  if (!admits()) return { decision: await decide(), admittedByMode: false };
  let admitted = false;
  let lapsed = false;
  const decision = await decide({
    scope,
    isCurrent: () => {
      admitted = admits();
      lapsed = !admitted;
      return admitted;
    },
  });
  if (lapsed) return { decision: await decide(), admittedByMode: false };
  return { decision, admittedByMode: admitted };
}
