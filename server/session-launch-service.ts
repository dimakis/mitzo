import { diskFloorTitle, type SessionLaunchConfig } from '@mitzo/protocol';
import { DiskSpaceFloorError } from './disk-guard.js';
import {
  SessionLaunchStore,
  SessionLaunchError,
  SessionLaunchPreflightError,
  type RetainedSessionLaunch,
  type SessionLaunchEdits,
  type SessionLaunchApprovalEffect,
} from './session-launch-store.js';
import { recordSessionLaunchFailure } from './session-launch-diagnostics.js';
import { findReportableRuntimeFailure } from './session-runtime-error.js';

/** "Not enough disk: 19 GB free, need 20 GB" when free space refused this launch. */
function diskRefusal(cause: unknown): string | undefined {
  const failure = findReportableRuntimeFailure(cause);
  if (failure?.code !== 'disk_space_below_floor') return;
  return failure.cause instanceof DiskSpaceFloorError
    ? diskFloorTitle(failure.cause)
    : 'Not enough disk space';
}

/** Supplied only by authenticated controller composition. */
export interface SessionLaunchAuthority {
  operatorConnectionId: string;
  authSessionId: string;
  signal: AbortSignal;
  assertCurrent(): void;
}
export interface SessionLaunchPort {
  validate(configuration: SessionLaunchConfig, authority: SessionLaunchAuthority): Promise<void>;
  /** Throws when free space would refuse the workspace this launch allocates, so
   * the refusal comes before anything is reserved. The allocation checks again. */
  assertSpace(configuration: SessionLaunchConfig): Promise<void>;
  start(
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
    prepared: (childSessionId: string, preparationId: string) => void,
  ): Promise<void>;
  canResume?(record: RetainedSessionLaunch, authority: SessionLaunchAuthority): Promise<void>;
  resume?(
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
    prepared: (childSessionId: string, preparationId: string) => void,
  ): Promise<void>;
  inspect(
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
  ): Promise<{
    accepted: boolean;
    uncertain?: boolean;
    childSessionId?: string;
    preparationId?: string;
  }>;
  /** True only when retained records prove nothing ran and that this request
   * cannot be resumed, so asking again cannot run the work twice. */
  stoppedBeforeWork?(record: RetainedSessionLaunch): Promise<boolean>;
}
export interface TelosSessionAssignmentReceipt {
  state: 'assigned';
  childSessionId: string;
  preparationId: string;
  itemId: string;
  role: 'lead' | 'worker';
  /** Revision at creation; this historical receipt does not assert current ownership. */
  assignmentRevision: number;
  /** This operation admits no command. The child may execute separately later. */
  creationExecution: 'not_started';
}
/** Composes the canonical reviewed role owner. No provider dispatch method. */
export interface TelosSessionLaunchPort {
  validate(
    record: RetainedSessionLaunch,
    edits: SessionLaunchEdits,
    authority: SessionLaunchAuthority,
  ): Promise<void>;
  create(
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
  ): Promise<TelosSessionAssignmentReceipt>;
  inspect(
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
  ): Promise<TelosSessionAssignmentReceipt | { state: 'uncertain' | 'released' }>;
  release?(record: RetainedSessionLaunch, authority: SessionLaunchAuthority): Promise<void>;
}
/** A request-only user approval owns the frozen config. The runtime still owns
 * actual admission, revocation, provider startup and command deduplication. */
export class SessionLaunchService {
  private readonly inFlight = new Set<string>();
  constructor(
    readonly store: SessionLaunchStore,
    readonly port: SessionLaunchPort,
    readonly work?: TelosSessionLaunchPort,
  ) {}
  private workPort() {
    if (!this.work)
      throw new SessionLaunchError(
        'Telos session creation is unavailable. Preserve this work-bound request; ordinary StartSession cannot replace it.',
      );
    return this.work;
  }
  private assigned(record: RetainedSessionLaunch, receipt: TelosSessionAssignmentReceipt) {
    if (
      !record.telos ||
      receipt.itemId !== record.telos.itemId ||
      receipt.role !== record.telos.role ||
      !receipt.childSessionId ||
      (receipt.childSessionId === record.sourceSessionId && !record.telos.replacement) ||
      (record.telos.adoption && receipt.childSessionId !== record.telos.adoption.conversationId) ||
      (record.telos.replacement &&
        receipt.assignmentRevision !== record.telos.replacement.assignmentRevision + 1) ||
      !receipt.preparationId ||
      receipt.creationExecution !== 'not_started' ||
      !Number.isSafeInteger(receipt.assignmentRevision) ||
      receipt.assignmentRevision < 1
    )
      throw new SessionLaunchError(
        'The retained assignment receipt does not match this work-bound request. Recover the original role setup.',
      );
    return this.store.markAssigned(
      record.proposalId,
      receipt.childSessionId,
      receipt.preparationId,
    );
  }
  /** A read that learns nothing new keeps the reason the launch already gave. */
  private unconfirmed(id: string, owner: string, reason: string) {
    const record = this.store.get(id, owner);
    if (record.state === 'uncertain' && record.error) return record;
    return this.store.fail(id, reason, true);
  }
  async refresh(id: string, owner: string, authority: SessionLaunchAuthority) {
    authority.assertCurrent();
    authority.signal.throwIfAborted();
    const record = this.store.get(id, owner);
    if (this.inFlight.has(id)) return record;
    if (!['starting', 'created', 'uncertain'].includes(record.state)) return record;
    if (record.telos) {
      try {
        const observed = await this.workPort().inspect(record, authority);
        authority.assertCurrent();
        authority.signal.throwIfAborted();
        if (observed.state === 'assigned') return this.assigned(record, observed);
        if (observed.state === 'released') return this.store.markReleased(id);
      } catch (cause) {
        // Stale work authority keeps the retained intent uncertain. Revoked
        // authentication/cancellation still denies the read and any mutation.
        authority.assertCurrent();
        authority.signal.throwIfAborted();
        recordSessionLaunchFailure(record, 'create_assignment', cause);
      }
      authority.assertCurrent();
      authority.signal.throwIfAborted();
      return this.unconfirmed(
        id,
        owner,
        `Work assignment is unconfirmed. Recover the original request ${record.requestId} (role operation ${record.proposalId}); do not create a replacement session.`,
      );
    }
    const observed = await this.port.inspect(record, authority);
    authority.assertCurrent();
    authority.signal.throwIfAborted();
    if (observed.childSessionId && observed.preparationId && !record.childSessionId)
      this.store.markPrepared(id, observed.childSessionId, observed.preparationId);
    if (observed.accepted) return this.store.markRunning(id);
    if (observed.uncertain)
      return this.unconfirmed(
        id,
        owner,
        'Startup has no confirmed ordinary command receipt. Its retained allocation must be reconciled before another launch.',
      );
    return this.store.get(id, owner);
  }
  async release(
    id: string,
    owner: string,
    expectedRevision: number,
    authority: SessionLaunchAuthority,
  ) {
    authority.assertCurrent();
    authority.signal.throwIfAborted();
    const record = this.store.get(id, owner);
    if (
      this.inFlight.has(id) ||
      record.state !== 'uncertain' ||
      record.revision !== expectedRevision ||
      !record.telos
    )
      throw new SessionLaunchError('Review the exact unfinished work request before release.');
    const port = this.workPort();
    if (!port.release) throw new SessionLaunchError('Reviewed reservation release is unavailable.');
    this.inFlight.add(id);
    try {
      await port.release(record, authority);
      authority.assertCurrent();
      authority.signal.throwIfAborted();
      return this.store.markReleased(id);
    } catch (cause) {
      recordSessionLaunchFailure(record, 'release_reservation', cause);
      throw new SessionLaunchError(
        'Release is unconfirmed or refused. Check the original request; an existing allocation must be recovered.',
        409,
        { cause },
      );
    } finally {
      this.inFlight.delete(id);
    }
  }
  async approve(
    id: string,
    owner: string,
    edits: SessionLaunchEdits,
    expectedRevision: number,
    authority: SessionLaunchAuthority,
    beforeApply?: SessionLaunchApprovalEffect,
  ) {
    authority.assertCurrent();
    authority.signal.throwIfAborted();
    // Validation may discover unavailable configuration, but cannot allocate.
    const existing = this.store.get(id, owner);
    if (existing.state === 'pending') {
      try {
        if (existing.telos) await this.workPort().validate(existing, edits, authority);
        else await this.port.validate(edits.configuration, authority);
        // Adopting an existing chat allocates no workspace.
        if (!existing.telos?.adoption) await this.port.assertSpace(edits.configuration);
      } catch (cause) {
        authority.assertCurrent();
        authority.signal.throwIfAborted();
        const current = this.store.get(id, owner);
        if (
          current.state !== 'pending' ||
          current.revision !== expectedRevision ||
          current.allocationId
        )
          throw new SessionLaunchError(
            'Request changed. Check the retained request before editing.',
          );
        // An expected refusal: the caller logs it once, naming the disk.
        const noSpace = diskRefusal(cause);
        if (noSpace)
          throw new SessionLaunchPreflightError(
            `${noSpace}. Nothing was started. Free space (see the Disk page), then approve again.`,
            507,
            {
              cause,
              reason: `${noSpace}. Nothing was started. Free space (see the Disk page) first`,
            },
          );
        const known = cause instanceof SessionLaunchError;
        if (!known) recordSessionLaunchFailure(current, 'preflight', cause);
        throw new SessionLaunchPreflightError(
          known
            ? cause.message
            : 'Session configuration could not be checked. Try again after checking the selected account and host.',
          known ? cause.status : 503,
          { cause },
        );
      }
      authority.assertCurrent();
      authority.signal.throwIfAborted();
    }
    const approved = this.store.approve(id, owner, edits, expectedRevision, beforeApply);
    if (!this.store.claimStart(id)) {
      return this.refresh(id, owner, authority);
    }
    return this.run(id, owner, approved, authority, false);
  }
  async resume(
    id: string,
    owner: string,
    expectedRevision: number,
    authority: SessionLaunchAuthority,
  ) {
    authority.assertCurrent();
    authority.signal.throwIfAborted();
    if (this.inFlight.has(id))
      throw new SessionLaunchError('Startup is still active. Wait for its receipt.');
    const record = this.store.get(id, owner);
    if (record.state !== 'uncertain' || record.revision !== expectedRevision)
      throw new SessionLaunchError('Startup changed. Reload its current receipt before resuming.');
    if (record.telos) {
      await this.workPort().validate(record, record, authority);
      authority.assertCurrent();
      authority.signal.throwIfAborted();
      if (this.inFlight.has(id)) throw new SessionLaunchError('Creation is still active.');
      const retained = this.store.claimResume(id, owner, expectedRevision);
      return this.run(id, owner, retained, authority, true);
    }
    if (!this.port.canResume || !this.port.resume)
      throw new SessionLaunchError('Safe startup recovery is unavailable.');
    await this.port.validate(record.configuration, authority);
    await this.port.canResume(record, authority);
    authority.assertCurrent();
    authority.signal.throwIfAborted();
    if (this.inFlight.has(id)) throw new SessionLaunchError('Startup is still active.');
    const retained = this.store.claimResume(id, owner, expectedRevision);
    return this.run(id, owner, retained, authority, true);
  }
  /** Unproven is not proof: the launch then stays unconfirmed. */
  private async stoppedBeforeWork(record: RetainedSessionLaunch) {
    try {
      return (await this.port.stoppedBeforeWork?.(record)) === true;
    } catch (cause) {
      recordSessionLaunchFailure(record, 'prove_not_started', cause);
      return false;
    }
  }
  private async run(
    id: string,
    owner: string,
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
    resume: boolean,
  ) {
    this.inFlight.add(id);
    try {
      if (record.telos) {
        const receipt = await this.workPort().create(record, authority);
        authority.assertCurrent();
        authority.signal.throwIfAborted();
        return this.assigned(record, receipt);
      }
      const dispatch = resume ? this.port.resume!.bind(this.port) : this.port.start.bind(this.port);
      await dispatch(record, authority, (childSessionId, preparationId) => {
        authority.assertCurrent();
        authority.signal.throwIfAborted();
        this.store.markPrepared(id, childSessionId, preparationId);
      });
      authority.assertCurrent();
    } catch (cause) {
      const record = this.store.get(id, owner);
      recordSessionLaunchFailure(
        record,
        record.telos ? 'create_assignment' : resume ? 'resume' : 'start',
        cause,
      );
      // Startup can fail after workspace/provider effects. Never infer absence
      // from an exception or allocate a replacement on the next approval. A disk
      // refusal names its remedy; only retained records can prove nothing ran.
      const noSpace = diskRefusal(cause);
      if (noSpace && !record.telos && (await this.stoppedBeforeWork(record)))
        return this.store.fail(
          id,
          `${noSpace}. Nothing ran, and this request cannot be resumed. Free space (see the Disk page), then start it again as a new request.`,
        );
      const outcome = record.telos
        ? `Work assignment is unconfirmed. Recover the original request ${record.requestId} (role operation ${record.proposalId}); do not create a replacement session.`
        : noSpace
          ? 'Startup did not finish. Free space (see the Disk page), then resume this request; do not start a replacement.'
          : 'Launch acknowledgement is unavailable. The retained session and command must be reconciled before another launch.';
      return this.store.fail(id, noSpace ? `${noSpace}. ${outcome}` : outcome, true);
    } finally {
      this.inFlight.delete(id);
    }
    return this.refresh(id, owner, authority);
  }
}
