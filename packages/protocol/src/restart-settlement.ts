/** A Claude SDK command a server restart left unconfirmed, and its settled outcome. */
export interface RestartedOrdinarySdkCommand {
  sessionId: string;
  commandId: string;
  outcome: 'delivered' | 'not_delivered' | 'unknown';
}

/** Why an owned Claude SDK turn ended without its result.
 * - server_restart: the previous server process stopped (startup recovery).
 * - runtime_ended: the runtime ended while this server kept running, for
 *   example the CLI exited or the owner aborted on an identity/store failure.
 * - startup_failed: owned startup failed before any SDK query existed.
 * - operator_login_expired / operator_signed_out: the runtime ended because the
 *   operator login that admitted it expired or was signed out. Mitzo revokes
 *   every runtime that login admitted, so several chats stop together. */
export type OrdinarySdkInterruptionCause =
  | 'server_restart'
  | 'runtime_ended'
  | 'startup_failed'
  | 'operator_login_expired'
  | 'operator_signed_out';

/** Execution terminal reason recorded for each interruption cause. */
export const ORDINARY_SDK_INTERRUPTION_TERMINAL_REASONS = {
  server_restart: 'server_restart',
  runtime_ended: 'interrupted',
  startup_failed: 'interrupted',
  operator_login_expired: 'interrupted',
  operator_signed_out: 'interrupted',
} as const satisfies Record<OrdinarySdkInterruptionCause, string>;

/** The only host-authored notices restart settlement writes. Replay authorizes
 * exactly these strings for a command whose input may never have been echoed. */
export const RESTARTED_SDK_COMMAND_ERRORS: Record<
  RestartedOrdinarySdkCommand['outcome'],
  string | null
> = {
  delivered: null,
  not_delivered:
    'Mitzo restarted before this message reached the agent. Nothing was sent; send it again if you still need it.',
  unknown:
    'Mitzo restarted while this message was being delivered, so the agent may not have received it. Check its reply before sending it again.',
};

/** Sanctioned command notices for every interruption cause. Settlement,
 * evidence and replay share these exact strings. */
export const INTERRUPTED_SDK_COMMAND_ERRORS: Record<
  OrdinarySdkInterruptionCause,
  Record<RestartedOrdinarySdkCommand['outcome'], string | null>
> = {
  server_restart: RESTARTED_SDK_COMMAND_ERRORS,
  runtime_ended: {
    delivered: null,
    not_delivered:
      'The agent stopped before this message reached it. Nothing was sent; send it again if you still need it.',
    unknown:
      'The agent stopped while this message was being delivered, so it may not have received it. Check its reply before sending it again.',
  },
  startup_failed: {
    delivered: null,
    not_delivered:
      'Claude could not start, so this message never reached the agent. Nothing was sent; send it again when you are ready.',
    unknown:
      'Claude stopped while starting, so the agent may not have received this message. Check its reply before sending it again.',
  },
  operator_login_expired: {
    delivered: null,
    not_delivered:
      'Your Mitzo sign-in expired before this message reached the agent. Nothing was sent; send it again if you still need it.',
    unknown:
      'Your Mitzo sign-in expired while this message was being delivered, so the agent may not have received it. Check its reply before sending it again.',
  },
  operator_signed_out: {
    delivered: null,
    not_delivered:
      'You signed out of Mitzo before this message reached the agent. Nothing was sent; send it again if you still need it.',
    unknown:
      'You signed out of Mitzo while this message was being delivered, so the agent may not have received it. Check its reply before sending it again.',
  },
};

/** The interruption cause whose sanctioned notice for this outcome is exactly `error`. */
export function sdkInterruptionCauseForNotice(
  outcome: RestartedOrdinarySdkCommand['outcome'],
  error: unknown,
): OrdinarySdkInterruptionCause | undefined {
  if (typeof error !== 'string') return;
  return (Object.keys(INTERRUPTED_SDK_COMMAND_ERRORS) as OrdinarySdkInterruptionCause[]).find(
    (cause) => INTERRUPTED_SDK_COMMAND_ERRORS[cause][outcome] === error,
  );
}
