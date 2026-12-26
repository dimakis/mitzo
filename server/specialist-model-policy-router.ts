import { Router } from 'express';
import { z } from 'zod';
import {
  SpecialistModelPolicySaveSchema,
  SpecialistAllowanceEditSchema,
  SpecialistStandingGrantSaveSchema,
  SpecialistStandingGrantRevokeSchema,
} from '@mitzo/protocol';
import type { SpecialistPolicy } from './specialist-consultation-contract.js';
import { recentAuthorizationSession, requireSameOriginJson } from './connections-router.js';
import { isAuthSessionCurrent } from './auth.js';
import { getSpecialistConsultations } from './specialist-consultation-runtime.js';
import {
  specialistGrantSourcesDegraded,
  specialistRuntimeFacts,
} from './specialist-consultations.js';
import { loadAccountProfiles } from './account-profiles.js';
import type { EventStore } from './event-store.js';
import { createLogger } from './logger.js';

const log = createLogger('specialist-model-policy');
const inputSchema = SpecialistModelPolicySaveSchema.extend({
  scope: z.enum(['workspace', 'conversation']),
});
const allowanceSummary = (policy: SpecialistPolicy) => ({
  policyId: policy.policyId,
  revision: policy.allowanceRevision ?? 0,
  maxConsultations: policy.maxConsultations,
  roles: [...new Set(policy.routes.map((route) => route.role))],
  expiresAt: policy.expiresAt,
});
export function createSpecialistModelPolicyRouter(events: EventStore) {
  const router = Router();
  router.use('/:sessionId', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    if (!isAuthSessionCurrent(auth))
      return res.status(403).json({ error: 'Operator authorization expired or revoked' });
    const session = events.getSession(req.params.sessionId);
    if (
      !session ||
      session.isHidden ||
      session.sessionType === 'symposium' ||
      session.symposiumConfig ||
      req.params.sessionId === 'workspace'
    )
      return res.status(404).json({ error: 'Ordinary conversation unavailable' });
    next();
  });
  const failure = (error: unknown, res: import('express').Response) => {
    if (
      error instanceof Error &&
      /(?:Model policy|Consultation allowance|Standing grant) (revision|request) conflict/.test(
        error.message,
      )
    )
      return res.status(409).json({ error: error.message + '. Refresh before editing again.' });
    if (
      error instanceof Error &&
      /Consultation policy expired or revoked|Original consultation authorization/.test(
        error.message,
      )
    )
      return res.status(403).json({
        error: 'The original consultation authorization is no longer current. Review a new policy.',
      });
    // Permanent refusals must not look retryable: editors keep 5xx requests.
    if (error instanceof Error && error.message === 'Consultation policy not found')
      return res.status(404).json({
        error: 'This consultation policy is not in this conversation. Refresh Model policy.',
      });
    if (error instanceof Error && error.message === 'Standing grant not found')
      return res.status(404).json({
        error: 'This standing grant no longer exists. Refresh standing grants.',
      });
    // A stale expiry is a client error that retrying cannot fix.
    if (error instanceof Error && error.message === 'Standing grant expiry must be in the future')
      return res.status(400).json({ error: 'Standing grant expiry must be in the future.' });
    if (error instanceof z.ZodError)
      return res.status(400).json({
        error: 'Invalid model policy. Use one rule per account/model and positive allowances.',
      });
    log.error('Model policy operation failed', {
      err: error,
      stage: 'model_policy',
      sessionId: res.req.params.sessionId,
    });
    return res
      .status(503)
      .json({ error: 'Model policy could not be confirmed. Retry the original save or refresh.' });
  };
  router.get('/:sessionId', async (req, res) => {
    try {
      const consultations = getSpecialistConsultations();
      // Repository sources are one panel section; a runtime gap must not take
      // the whole model policy view down. The facts owner catches per-harness
      // failures itself, so degradation also has to be read from its
      // unavailable/sourceFacts result, not only from a throw.
      let grantSources: Awaited<ReturnType<typeof specialistRuntimeFacts>>['repositories'] = [];
      let grantSourcesUnavailable = false;
      try {
        const facts = await specialistRuntimeFacts({ sessionId: req.params.sessionId });
        grantSources = facts.repositories;
        grantSourcesUnavailable = specialistGrantSourcesDegraded(facts);
      } catch (cause) {
        grantSourcesUnavailable = true;
        log.warn('Standing grant repository sources unavailable', {
          stage: 'model_policy',
          code: 'grant_sources_unavailable',
          sessionId: req.params.sessionId,
          err: cause,
        });
      }
      return res.json({
        ...consultations.receipts.modelPolicies.view(req.params.sessionId),
        allowances: consultations.receipts
          .activePolicies(req.params.sessionId, recentAuthorizationSession(res)!.id)
          .map(allowanceSummary),
        accounts: loadAccountProfiles()
          .catalog()
          .map(({ id, label, models }) => ({
            id,
            label,
            models: models.map(({ id, label }) => ({ id, label })),
          })),
        standingGrants: consultations.receipts.grants.summaries(),
        grantSources,
        ...(grantSourcesUnavailable ? { grantSourcesUnavailable: true } : {}),
      });
    } catch (error) {
      return failure(error, res);
    }
  });
  router.put<{ sessionId: string }>('/:sessionId', requireSameOriginJson, (req, res) => {
    const input = inputSchema.safeParse(req.body);
    if (!input.success)
      return res.status(400).json({
        error:
          'Invalid model policy. Use one rule per account/model and positive allowances or unlimited.',
      });
    const { scope, ...save } = input.data;
    try {
      return res.json(
        getSpecialistConsultations().receipts.modelPolicies.save(
          scope === 'workspace' ? 'workspace' : req.params.sessionId,
          save,
        ),
      );
    } catch (error) {
      return failure(error, res);
    }
  });
  router.put<{ sessionId: string; policyId: string }>(
    '/:sessionId/allowances/:policyId',
    requireSameOriginJson,
    (req, res) => {
      const input = SpecialistAllowanceEditSchema.safeParse(req.body);
      if (!input.success || !z.uuid().safeParse(req.params.policyId).success)
        return res
          .status(400)
          .json({ error: 'Use a positive consultation allowance or unlimited.' });
      try {
        return res.json(
          allowanceSummary(
            getSpecialistConsultations().receipts.editAllowance(
              req.params.sessionId,
              recentAuthorizationSession(res)!.id,
              req.params.policyId,
              input.data,
            ),
          ),
        );
      } catch (error) {
        return failure(error, res);
      }
    },
  );
  // Standing grants are workspace-scoped operator configuration, so one
  // ordinary conversation's operator panel manages all of them. The session
  // middleware above still proves a current operator authorization.
  router.put<{ sessionId: string }>(
    '/:sessionId/standing-grants',
    requireSameOriginJson,
    (req, res) => {
      const input = SpecialistStandingGrantSaveSchema.safeParse(req.body);
      if (!input.success)
        return res.status(400).json({
          error:
            'Invalid standing grant. Use unique routes with an autonomy mode, one to twenty repositories and positive bounds.',
        });
      try {
        return res.json(getSpecialistConsultations().receipts.grants.save(input.data));
      } catch (error) {
        return failure(error, res);
      }
    },
  );
  router.put<{ sessionId: string; grantId: string }>(
    '/:sessionId/standing-grants/:grantId/revoke',
    requireSameOriginJson,
    (req, res) => {
      const input = SpecialistStandingGrantRevokeSchema.safeParse(req.body);
      if (!input.success || !z.uuid().safeParse(req.params.grantId).success)
        return res.status(400).json({ error: 'Use the current grant revision to revoke it.' });
      try {
        return res.json(
          getSpecialistConsultations().receipts.grants.revoke(req.params.grantId, input.data),
        );
      } catch (error) {
        return failure(error, res);
      }
    },
  );
  return router;
}
