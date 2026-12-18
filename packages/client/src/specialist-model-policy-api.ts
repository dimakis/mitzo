import type { ApiFetch } from './api-client.js';

/** Specialist model policy and standing grant routes. Route construction lives
 * here so frontend/src never builds `/api/...` paths directly; response
 * validation and error wording stay with the owning components. */
export class SpecialistModelPolicyApiClient {
  constructor(private fetch: ApiFetch) {}

  /** The policy view for one ordinary conversation session. */
  view(sessionId: string, signal?: AbortSignal): Promise<Response> {
    return this.fetch(`/api/specialist-model-policy/${encodeURIComponent(sessionId)}`, { signal });
  }

  /** Saves (creates) a standing grant; the body is the full save request. */
  saveStandingGrant(sessionId: string, save: unknown, signal?: AbortSignal): Promise<Response> {
    return this.fetch(
      `/api/specialist-model-policy/${encodeURIComponent(sessionId)}/standing-grants`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(save),
        signal,
      },
    );
  }

  /** Revokes a standing grant; the body carries requestId and expectedRevision. */
  revokeStandingGrant(
    sessionId: string,
    grantId: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.fetch(
      `/api/specialist-model-policy/${encodeURIComponent(sessionId)}/standing-grants/${encodeURIComponent(grantId)}/revoke`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      },
    );
  }
}
