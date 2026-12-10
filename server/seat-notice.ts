import type { SeatBindingRequest, SeatRecord } from '@mitzo/protocol';
import type { ChatRepositoryEvidence, SeatLedgerRuntime } from './session-ledger-tools.js';

/**
 * Seat notice for chats that hold no seat role (Dimitri, 8 Dec 2026: worker
 * chats and chats he starts himself did not know a Chief of Staff seat exists,
 * which chat holds it, or its rules).
 *
 * A chat with no current term or worker role in any active seat, whose
 * host-observed work (repository workspace, PR Watch subscription, pushed
 * branch) touches a repository a seat owns, is told which seat owns it, who
 * holds it, the merge rule, to ask for its landing turn, and how to join. It is
 * information only: it grants no membership, ledger access or authority, and
 * carries no ledger data or charter. Chats working elsewhere get nothing.
 *
 * Label boundary: a chat that has joined seats of one class (work or personal)
 * is never told about seats of the other class (the same rule as joining and as
 * the Ledger tool's seat list). The notice holds only host text, operator-set
 * seat fields, owner/name repositories that match the seat's own list, PR
 * numbers and chat ids: nothing an agent wrote.
 */

/** Hard ceiling for the whole notice (about 600 tokens). */
export const SEAT_NOTICE_CHARS = 2400;
/** Seats named in one notice; repositories and PR numbers per seat. */
const MAX_SEATS = 2;
const MAX_REPOS = 4;
const MAX_PRS = 5;
const MAX_PATHS = 3;
const REPO = /^[\w.-]+\/[\w.-]+$/;

export interface SeatNotice {
  text: string;
  /** Seat ids named, in order. */
  seats: string[];
}

type MergeOrderOwner = NonNullable<
  ReturnType<ReturnType<SeatLedgerRuntime['seats']['mergeOrderOwners']>['get']>
>;

const chatLink = (title: string, chatId: string) =>
  `[${title}](/chat/${encodeURIComponent(chatId)})`;

function describe(evidence: ChatRepositoryEvidence[]) {
  const prs = [...new Set(evidence.flatMap((e) => (e.via === 'pr' && e.pr ? [e.pr] : [])))].sort(
    (a, b) => a - b,
  );
  const parts: string[] = [];
  if (prs.length)
    parts.push(
      `PR ${prs
        .slice(0, MAX_PRS)
        .map((pr) => `#${pr}`)
        .join(', ')}${prs.length > MAX_PRS ? ` and ${prs.length - MAX_PRS} more` : ''}`,
    );
  if (evidence.some((e) => e.via === 'branch')) parts.push('a pushed branch');
  if (evidence.some((e) => e.via === 'workspace')) parts.push('its repository workspace');
  return parts.join(', ');
}

function seatSection(
  runtime: SeatLedgerRuntime,
  seat: SeatRecord,
  touched: Array<{ repo: string; paths?: readonly string[]; evidence: ChatRepositoryEvidence[] }>,
  ownerOf: (repo: string) => MergeOrderOwner | 'other_class' | undefined,
  pending: SeatBindingRequest[],
) {
  const address = runtime.capabilities?.seatAddress;
  const term = seat.currentTerm;
  const reach = (seatId: string, termChatId: string | null) =>
    address ? `seat:${seatId}` : termChatId ? `chat ${termChatId}` : 'Dimitri';
  const shown = touched.slice(0, MAX_REPOS);
  const lines = [
    `# Seat notice: ${seat.title} (seat id ${seat.id})`,
    `This chat holds no role in the ${seat.title} seat, but works in ${shown.length === 1 ? 'a repository' : 'repositories'} it owns: ${shown
      .map(
        (entry) =>
          `${entry.repo}${entry.paths?.length ? ` (seat paths: ${entry.paths.slice(0, MAX_PATHS).join(', ')}${entry.paths.length > MAX_PATHS ? ', …' : ''})` : ''} via ${describe(entry.evidence)}`,
      )
      .join(
        '; ',
      )}${touched.length > shown.length ? `; and ${touched.length - shown.length} more` : ''}. This notice is information only: it grants no authority, seat membership, ledger access, merge or deploy right, and the seat's charter does not apply to this chat.`,
    term
      ? `- Current term: ${chatLink(`${seat.title} term ${term.term}`, term.chatId)} (chat id ${term.chatId}). Report your PR numbers, results and blockers to ${address ? `seat:${seat.id} (AgentCommunication), which reaches whichever chat holds the term` : 'that chat'}.`
      : `- The seat has no current term. Ask Dimitri before merging in ${shown.length === 1 ? 'this repository' : 'these repositories'}.`,
  ];
  for (const entry of shown) {
    const owner = ownerOf(entry.repo);
    lines.push(
      owner === 'other_class'
        ? // Sequenced by a seat of the class this chat cannot join: never named.
          `- Landing turns in ${entry.repo}: they are sequenced, but not by a seat this chat can join. Ask Dimitri for your landing turn before merging. Never merge out of order.`
        : owner
          ? `- Landing turns in ${entry.repo}: the ${owner.title} seat sequences them. When your PR is otherwise ready, ask ${reach(owner.seat, owner.termChatId)} for your landing turn; at your turn run gh pr update-branch once, wait for CI and a clean LGTM on the new head, then merge. Never merge out of order.`
          : `- Landing turns in ${entry.repo}: no seat sequences them; still update your branch to current main before merging.`,
    );
  }
  const workerRequests = pending.filter((request) => request.role === 'worker');
  const termRequests = pending.filter((request) => request.role === 'term');
  lines.push(
    `- Merge rule (Dimitri, 5 Dec 2026): merge only when ALL CI checks pass and Centaur says "LGTM — no issues found" on the exact head, with every finding fixed (non-blocking follow-ups included) and 0 unresolved review threads, on a base that is current main; only through the merge gate (python3 -m mgmt_lib.pr_merge_gate OWNER/REPO N --merge). Never admin-merge, force-push to protected branches or deploy.`,
    workerRequests.length
      ? `- Your request to join as a worker (${workerRequests.map((request) => request.id).join(', ')}) is pending: the current term can register you, or the operator approves it in Mitzo. Retry the same Ledger request_binding call to check; do not act as the seat until then.`
      : `- To join as a worker: Ledger request_binding {seatId: "${seat.id}", role: "worker", workerRole, reason, requestId}. The current term can register you directly, or the operator approves it in Mitzo; once joined, the seat context replaces this notice.`,
    ...(termRequests.length
      ? [
          `- Your request to become the term (${termRequests.map((request) => request.id).join(', ')}) is pending with the operator; only the operator decides term requests. Do not act as the seat until it is approved.`,
        ]
      : []),
  );
  return lines.join('\n');
}

/**
 * The notice for one chat, or undefined when it holds a seat role, works in no
 * seat-owned repository, or the host provides no repository evidence.
 */
export function observeSeatNotice(
  chatId: string,
  runtime: SeatLedgerRuntime,
): SeatNotice | undefined {
  if (!runtime.chatRepositories) return undefined;
  const seats = runtime.seats;
  const candidates = seats
    .seats()
    .filter((seat) => seat.archivedAt === null && seat.repositories.length);
  if (!candidates.length) return undefined;
  // A current term or worker gets its own seat's context instead.
  if (
    seats
      .memberships(chatId)
      .some((entry) => entry.role !== 'former_term' && seats.seat(entry.seat).archivedAt === null)
  )
    return undefined;
  // One class for life: never name a seat of the class this chat cannot join.
  const classes = new Set(seats.joinedSeats(chatId).map((id) => seats.seat(id).seatClass));
  const evidence = new Map<string, ChatRepositoryEvidence[]>();
  for (const entry of runtime.chatRepositories(chatId)) {
    if (!REPO.test(entry.repo)) continue;
    const key = entry.repo.toLowerCase();
    evidence.set(key, [...(evidence.get(key) ?? []), entry]);
  }
  if (!evidence.size) return undefined;
  const owners = seats.mergeOrderOwners();
  // The owner of a repository's landing turns, unless it is a seat of the
  // class this chat cannot join (then it is never named).
  const ownerOf = (repo: string) => {
    const owner = owners.get(repo.toLowerCase());
    if (!owner) return undefined;
    return classes.size && !classes.has(seats.seat(owner.seat).seatClass)
      ? ('other_class' as const)
      : owner;
  };
  const sequences = (seat: SeatRecord, touched: Array<{ repo: string }>) =>
    touched.some((entry) => owners.get(entry.repo.toLowerCase())?.seat === seat.id);
  const matched = candidates
    .filter((seat) => !classes.size || classes.has(seat.seatClass))
    .map((seat) => ({
      seat,
      touched: seat.repositories
        .filter((entry) => evidence.has(entry.repo.toLowerCase()))
        .map((entry) => ({
          repo: entry.repo,
          paths: entry.paths,
          evidence: evidence.get(entry.repo.toLowerCase())!,
        }))
        .sort((a, b) => a.repo.localeCompare(b.repo)),
    }))
    .filter((match) => match.touched.length)
    // The seat that sequences landing turns in a touched repository leads.
    .sort((a, b) => Number(sequences(b.seat, b.touched)) - Number(sequences(a.seat, a.touched)))
    .slice(0, MAX_SEATS);
  if (!matched.length) return undefined;
  const pending = seats.bindingRequests({ chatId, pending: true });
  const text = matched
    .map(({ seat, touched }) =>
      seatSection(
        runtime,
        seat,
        touched,
        ownerOf,
        pending.filter((request) => request.seat === seat.id),
      ),
    )
    .join('\n\n');
  return {
    text:
      text.length > SEAT_NOTICE_CHARS
        ? `${text.slice(0, SEAT_NOTICE_CHARS - 80)}…\n(Seat notice shortened to its size limit.)`
        : text,
    seats: matched.map((match) => match.seat.id),
  };
}
