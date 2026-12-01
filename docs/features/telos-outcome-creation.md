# Outcome creation from chat

Agents first propose Telos for multi-slice work, as described in the
[shared planning workflow](telos-workflow.md): outcome → feature items → session-sized
slices. The outcome orchestrator coordinates features and integration; feature leads
coordinate their slices. Ordered milestone strings do not establish feature contracts
or session assignments. Inspect saved children before adding work. Ordinary one-session
work stays in chat unless the user explicitly requests Telos or an existing item applies.

On 5 November 2026, Dimitri reported that outcome creation and its button did not
work and that manually adding source messages was unusable. Source inspection
against main `79c334fa1e640372c1f5c54cf60b24bee50a1970` confirmed that saving
was disabled until the operator selected messages and separately compiled a
preview. The source picker opened on the oldest fifty anchors, making the current
exchange difficult to reach in a long chat. Initial read errors required denying
the request and invoking the tool again. This establishes those flow defects;
the screenshot alone does not establish the exact server error of the failed call.

Creation now requests the most recent bounded page and prepares the latest
eligible public exchange. It shows the outcome brief and exact compiled source
before one explicit **Create outcome** action. The optional **Change saved
context** disclosure retains earlier-message paging and material selection.
Unavailable messages are excluded from suggestions; no material is automatically
attached. The user can retry an initial read without creating another invocation.
Failure results remain visible outside collapsed activity. These changes use
PermissionBanner, native details, ToolResultContent and existing semantic styles,
spacing, type, control height and motion tokens; no palette or layout scale is added.

The existing host compiler, pending invocation, approval deadline, native authority,
canonical creation owner and retained receipt remain authoritative. Opening,
suggesting and previewing create nothing. Selection changes invalidate previews;
uncertain saves retain their original request for recovery. Existing explicit
source adoption and older forward-paging clients retain their contracts.

## Review and revision

Dimitri accepted the proposed Create / Request changes / Cancel loop in the
originating conversation on 5 November 2026 ("Yep. Better loop. Let’s do that").
Request changes opens an inline feedback form. Back to proposal retains unsent
feedback. Send changes binds feedback to the exact pending invocation and proposal,
retains the original draft and returns both to the waiting agent. No canonical
item, milestone, source capture or worker is created. The agent can propose a
revision in that same conversation; it requires fresh review and final approval.

The receipt retains the exact feedback request under the authenticated operator.
Exact retries recover it without delivering another revision request. Expiry,
invocation replacement, changed proposals and another native operator refuse new
delivery. A started or unconfirmed save cannot be revised; its original recovery
must finish first. Cancellation tells the native agent to abandon this proposal
instead of automatically trying creation again. The review metadata is retained
in the existing canonical database owner's revision table, separate from items.

If automatic source compilation fails, the loaded proposal and context picker
remain available so the operator can narrow the selection or request changes.
An exact feedback receipt also remains readable after its permission was consumed
and the delivery acknowledgement failed. Such recovery returns
`deliveryStatus: unconfirmed`: the UI confirms retained feedback without claiming
that the agent received it or automatically sending it again. Authentication,
operator ownership and exact request bytes remain required for receipt recovery.

Source preview and feedback correlation IDs use the shared browser ID helper,
including on supported HTTP and legacy hosts without `crypto.randomUUID`.
Native child Message/Stop controls use the same helper. Exact uncertain retries
retain their original ID; these IDs do not grant authority. Component regressions
disable `randomUUID`, and the outcome browser fixture exercises an HTTP origin.

Tests exercise the actual permission resolver, persistent owner restart, exact
feedback retry, HTTP authentication, malformed input, native revocation, fresh
approval of a revised proposal and UI feedback retention. Offline browser
fixtures include both direct creation and a complete simulated revision loop,
with no model calls. Browser layout acceptance still has the limitation below.

Focused regressions cover recent and earlier pages, one explicit save without
message picking, initial read retry, visible failure results and existing
approval/recovery/material fences. Shared packages compile with one worker and
a 1 GiB heap. The offline `telos-outcome-create` browser fixture uses real
temporary owners and intercepted requests for 320px phones and desktop, both
themes, Mint/System and Teal/Georgia, larger text, keyboard activation, reachable
44px actions, draft preservation and exactly one created item. It makes no model
calls and uses no production configuration.

Local browser execution remains unverified: the approved escalated launcher still
reported the macOS Seatbelt marker, so the repository guard refused before launch.
CI browser execution and visual inspection are required before UI acceptance.
No production deployment or live-incident recovery is established by these tests.

## Save reconciliation after a lost acknowledgement

On 7 November 2026, another creation report included the recovery dismissal
message. Source inspection and offline regressions reproduced two gaps: a save
completed by the capture owner could remain unconfirmed by the approval owner,
and retirement of the original native call then blocked reading that completed
result; dismissal also reached the native agent as a generic tool error.
These reproductions establish code defects, not the exact cause of the live report.

Recovery now checks the exact completed creation command before requiring
authority for fresh writes. It repairs only the approval receipt from the existing
source command and canonical creation acknowledgement. Current operator authority,
original input hashes and receipt identities remain required. Incomplete saves
still require the original live native authority for any new creation, artifact
or source mutation. A regression loses the acknowledgement after source completion,
retires the native call, restarts the owners, and recovers the same item without
additional canonical calls, source captures, artifacts or allocations.
When the original invocation is still current, reconciliation also releases its
waiting agent with the existing approval receipt. It does not require another
save click or dismissal to acknowledge an already completed creation.

Dismissal returns a structured `telos_save_recovery_dismissed` result, including
the retained canonical item identity when known, the source save status, and an
instruction against another creation attempt. A known canonical item does not
prove its source capture completed. Dismissal retains the original records and
does not undo a save. Native agents receive this result as an operator disposition
instead of a retryable tool error.

Uncertain saves retain their internal cause for the existing bounded diagnostic
classifier. Logs include only fixed safe classifications and an unconfirmed save
status; responses do not expose SQL, paths, source text or exception messages.
Focused temporary-owner, transport, permission and HTTP regressions pass locally.
No rendered UI changes, model calls or production activation are part of this fix.

## Dismissal fence and reconciled save status

On 20 November 2026 an audit chat received `telos_save_recovery_dismissed` with
`saveStatus: unconfirmed`, no item ID and a no-replay instruction; exact-title
searches then found no item. The agent had no way to tell a lost acknowledgement
from a save that never wrote. An offline regression reproduces that shape: the
canonical write commits, its acknowledgement is lost before the approval owner
observes it, and dismissal then reported only `unconfirmed`. This reproduces the
code defect; the live incident's own outcome is reconciled separately.

Dismissal is now a durable fence on the retained approval. Every fresh write of
that save, including the canonical creator's in-transaction authority check,
refuses a dismissed approval. After the fence commits, dismissal reconciles the
original save through its owners: the approval receipt, the observed canonical
receipt, and the capture command's canonical item found by its idempotency key.
The agent receives one of these statuses:

| `saveStatus`      | Meaning                                                    | `itemId`   |
| ----------------- | ---------------------------------------------------------- | ---------- |
| `completed`       | Item and reviewed source were saved                        | yes        |
| `outcome_created` | Canonical item exists; source attachment did not finish    | yes        |
| `not_created`     | The fence preceded any canonical write; none can follow    | no         |
| `unconfirmed`     | Reconciliation was unavailable (logged with a stable code) | when known |

An unfinished adoption is also `unconfirmed` with its existing target `itemId`;
adoption never creates an item. Without the owner's reconciliation, a known
canonical item alone is reported as `unconfirmed`, not `outcome_created`.

Each status has a fixed `nextAction`. Before dismissal, a retained save that has
not written is reported as `unconfirmed`, because a retry could still create it.
The original `permId` and conversation remain the recovery identity.
`GET /api/telos/work/source/permissions/:permId/status?sessionId=…` returns the
content-free reconciled status to the owning operator, including after dismissal
and after the original invocation's authority ended. The content-bearing retained
review keeps its original native-invocation and material-scope checks. A stale
card that retries a dismissed save receives a fixed conflict and is blocked.
Reconciliation reads the work store read-only after the fence commits.
Pre-save cancellation still returns `telos_proposal_cancelled` and retains no
approval, so it cannot be confused with a started save.

Uncertain save responses now carry a fixed stage and a stage-specific sanitized
message, which the review card shows with the operation: `prepare` (no item yet),
`canonical_create`, `source_capture` (the item exists, including one created by
an earlier attempt whose acknowledgement was lost) or `source_attach`
(adoption). A recovery card whose outcome exists but whose source attachment did
not finish names the created item. Recovery listing and dismissal failures are
now logged with stable codes instead of being discarded.
