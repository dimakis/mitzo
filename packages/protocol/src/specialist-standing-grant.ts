import { z } from 'zod';
import { SpecialistAllowanceSchema } from './specialist-model-policy.js';

const id = z.string().trim().min(1).max(200);

/** A route a standing grant covers. Coverage matches role, account and model;
 * profile pins stay per-chat policy decisions resolved at authorization. The
 * mode is the approved autonomy ceiling: a covered authorization may run its
 * route at this mode or any narrower one, never wider. Grants saved before
 * the field existed covered Auto routes, so the default preserves that. */
export const SpecialistStandingGrantRouteSchema = z.strictObject({
  role: id,
  accountId: id,
  model: id,
  permissionMode: z.enum(['ask', 'agent', 'auto']).default('auto'),
});
export const SPECIALIST_GRANT_MODE_RANK = { ask: 0, agent: 1, auto: 2 } as const;
export type SpecialistGrantMode = keyof typeof SPECIALIST_GRANT_MODE_RANK;
/** True when a requested autonomy level is within the approved ceiling. */
export function specialistGrantModeAdmits(
  approved: SpecialistGrantMode,
  requested: SpecialistGrantMode,
) {
  return SPECIALIST_GRANT_MODE_RANK[requested] <= SPECIALIST_GRANT_MODE_RANK[approved];
}

/** Which chats may use a grant: chats launched with one of the pinned Agent
 * Library profiles, plus explicitly named session IDs (seat chats). */
export const SpecialistStandingGrantEligibilitySchema = z.strictObject({
  profileIds: z.array(id).max(64).default([]),
  sessionIds: z.array(id).max(64).default([]),
});

/** Per-chat policy bounds a grant may cover. A request within these caps is
 * authorized without a per-chat approval card. */
export const SpecialistStandingGrantPerChatSchema = z.strictObject({
  durationMinutes: z.number().int().min(1).max(120),
  maxConsultations: SpecialistAllowanceSchema,
  maxContextBytes: z.number().int().min(1).max(128000),
});

const SpecialistStandingGrantBaseSchema = z.strictObject({
  grantId: z.uuid(),
  revision: z.number().int().nonnegative(),
  label: z.string().trim().min(1).max(200),
  expiresAt: z.number().int().positive(),
  revokedAt: z.number().int().positive().nullable(),
  routes: z.array(SpecialistStandingGrantRouteSchema).min(1).max(8),
  repositories: z
    .array(z.strictObject({ connectionId: id, repository: id }))
    .min(1)
    .max(20),
  perChat: SpecialistStandingGrantPerChatSchema,
  dailyConsultations: z.number().int().positive(),
  eligible: SpecialistStandingGrantEligibilitySchema,
});
const uniqueGrantRoutes = (routes: readonly { role: string; accountId: string; model: string }[]) =>
  new Set(routes.map((route) => JSON.stringify([route.role, route.accountId, route.model])))
    .size === routes.length;
export const SpecialistStandingGrantSchema = SpecialistStandingGrantBaseSchema.refine(
  ({ routes }) => uniqueGrantRoutes(routes),
  'Each grant route must be unique',
);
export type SpecialistStandingGrant = z.infer<typeof SpecialistStandingGrantSchema>;

/** Operator create/edit request. A new grant uses expectedRevision 0 and
 * grantId equal to requestId; an edit reuses the grantId with its revision. */
export const SpecialistStandingGrantSaveSchema = z
  .strictObject({
    requestId: z.uuid(),
    grantId: z.uuid(),
    expectedRevision: z.number().int().nonnegative(),
    grant: SpecialistStandingGrantBaseSchema.omit({
      grantId: true,
      revision: true,
      revokedAt: true,
    }),
  })
  .refine(({ grant }) => uniqueGrantRoutes(grant.routes), 'Each grant route must be unique')
  // The 400 message promises a future expiry; refuse a stale one at save so
  // the message and the schema agree. Stored grants are parsed by the read
  // schema above, so an expired grant still reads as expired, not invalid.
  .refine(
    ({ grant }) => grant.expiresAt > Date.now(),
    'Standing grant expiry must be in the future',
  );
export type SpecialistStandingGrantSave = z.infer<typeof SpecialistStandingGrantSaveSchema>;

export const SpecialistStandingGrantRevokeSchema = z.strictObject({
  requestId: z.uuid(),
  expectedRevision: z.number().int().nonnegative(),
});

/** Read model for operators and leads: the grant plus today's UTC usage. */
export const SpecialistStandingGrantSummarySchema = SpecialistStandingGrantSchema.extend({
  dailyUsed: z.number().int().nonnegative(),
  dailyDay: z.number().int().nonnegative(),
});
export type SpecialistStandingGrantSummary = z.infer<typeof SpecialistStandingGrantSummarySchema>;

/** The per-policy pin retained when a standing grant covered its
 * authorization. Consult admission re-checks the grant against this pin. */
export const SpecialistStandingGrantPinSchema = z.strictObject({
  grantId: z.uuid(),
  revision: z.number().int().nonnegative(),
});
export type SpecialistStandingGrantPin = z.infer<typeof SpecialistStandingGrantPinSchema>;
