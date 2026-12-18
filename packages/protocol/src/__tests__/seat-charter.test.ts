import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_SEAT_CHARTERS,
  DEFAULT_WORKER_CHARTER,
  DEFAULT_SEAT_SEEDS,
  MERGE_QUEUE_PR_WATCH_FIELDS,
  SEAT_CHARTER_MAX_CHARS,
  SEAT_LEDGER_ENTRY_EXAMPLES,
  STORED_SEAT_LEDGERS,
  SeatUpdateInput,
  describeSeatLedgerEntry,
  resolveSeatCharter,
  resolveWorkerCharter,
  seatLedgerEntrySchemas,
  seatLedgerSchemaGuide,
} from '../index.js';

describe('Ledger entry schema guide (drift)', () => {
  it('every example is a valid entry of its ledger', () => {
    for (const ledger of STORED_SEAT_LEDGERS)
      expect(
        seatLedgerEntrySchemas[ledger].safeParse(SEAT_LEDGER_ENTRY_EXAMPLES[ledger].data).success,
      ).toBe(true);
  });

  it('names every field, its optionality and every enum value of every schema', () => {
    const guide = seatLedgerSchemaGuide();
    for (const ledger of STORED_SEAT_LEDGERS) {
      const described = describeSeatLedgerEntry(ledger);
      expect(guide).toContain(`${ledger} data ${described}`);
      const schema = z.toJSONSchema(seatLedgerEntrySchemas[ledger], { io: 'input' }) as {
        properties: Record<string, { enum?: string[] }>;
        required?: string[];
      };
      for (const [name, field] of Object.entries(schema.properties)) {
        const optional = !(schema.required ?? []).includes(name);
        expect(described).toContain(`${name}${optional ? '?' : ''}: `);
        for (const value of field.enum ?? []) expect(described).toContain(value);
      }
    }
  });

  it('marks PR Watch-owned merge queue fields and keeps them out of the example', () => {
    const merge = describeSeatLedgerEntry('merge_queue');
    for (const field of MERGE_QUEUE_PR_WATCH_FIELDS) {
      expect(merge).toMatch(new RegExp(`${field}\\?: [^,]* \\[PR Watch\\]`));
      expect(SEAT_LEDGER_ENTRY_EXAMPLES.merge_queue.data).not.toHaveProperty(field);
    }
    expect(merge).not.toMatch(/(order|deploy|note)\?: [^,]*\[PR Watch\]/);
    expect(seatLedgerSchemaGuide()).toContain('never write them');
    expect(describeSeatLedgerEntry('workers')).toContain('prs?: ["owner/repo#number"]');
  });

  it('spells out the shapes the first live term had to learn from source', () => {
    expect(describeSeatLedgerEntry('merge_queue')).toContain(
      'pr: {repo: "owner/repo", number: positive int}',
    );
    expect(describeSeatLedgerEntry('decisions')).toContain('at: ISO datetime with offset');
    expect(describeSeatLedgerEntry('decisions')).toContain('source: {chatId: ');
  });
});

describe('seat charters', () => {
  it('has a built-in charter for every default seat and falls back to a generic one', () => {
    for (const seat of DEFAULT_SEAT_SEEDS) {
      const resolved = resolveSeatCharter({ ...seat, charter: null });
      expect(resolved).toEqual({ text: DEFAULT_SEAT_CHARTERS[seat.id], source: 'default' });
      expect(resolved.text).toContain('The ledgers ARE the seat');
      // Dimitri's wording verbatim (decision reply-length, 7 Dec 2026); no fixed limit.
      expect(resolved.text).toContain(
        'No fixed reply-length limit. Lead with what changed or what Dimitri must decide; be as short as the content allows.',
      );
      expect(resolved.text).not.toMatch(/\b5 lines|five lines/i);
    }
    const generic = resolveSeatCharter({ id: 'health-cos', title: 'Health CoS', scope: 'health' });
    expect(generic.source).toBe('default');
    expect(generic.text).toContain('Health CoS');
    expect(resolveSeatCharter({ id: 'mitzo', title: 'Mitzo', scope: '', charter: 'Mine' })).toEqual(
      {
        text: 'Mine',
        source: 'seat',
      },
    );
    expect(resolveWorkerCharter({ workerCharter: null }).text).toBe(DEFAULT_WORKER_CHARTER);
  });

  it('tells every built-in charter how to write a structured handoff', () => {
    // A charter rewritten for one seat must not drop these (the Mitzo charter
    // once lost them when it stopped including the shared loop).
    const charters = [
      ...Object.entries(DEFAULT_SEAT_CHARTERS),
      ['generic', resolveSeatCharter({ id: 'garden', title: 'Garden', scope: 'garden' }).text],
    ];
    for (const [seat, text] of charters)
      for (const rule of [
        'set why to the reason he stated, or "unknown"',
        'never',
        'outcome: rejected',
        'nextStep {who, what}',
        'reverify',
      ])
        expect(text.toLowerCase(), `${seat}: ${rule}`).toContain(rule.toLowerCase());
    // The Mitzo examples show the fields, not just the rules.
    expect(DEFAULT_SEAT_CHARTERS.mitzo).toContain('"nextStep":{"who":');
    expect(DEFAULT_SEAT_CHARTERS.mitzo).toContain('"why":"');
    expect(DEFAULT_SEAT_CHARTERS.mitzo).toContain('"outcome":"rejected"');
  });

  it('falls back to the generic charter when a default seat no longer matches its seed', () => {
    const generic = (seat: {
      id: string;
      title: string;
      scope: string;
      seatClass: 'work' | 'personal';
    }) => resolveSeatCharter(seat).text;
    expect(
      generic({ id: 'personal-cos', title: 'Personal CoS', scope: 'x', seatClass: 'work' }),
    ).not.toBe(DEFAULT_SEAT_CHARTERS['personal-cos']);
    const renamed = generic({ id: 'work-cos', title: 'Ops CoS', scope: 'ops', seatClass: 'work' });
    expect(renamed).not.toContain('You are the Work Chief of Staff');
    expect(renamed).toContain('Ops CoS');
  });

  it('never promises features this base lacks and tells agents to verify follow-ups themselves', () => {
    for (const text of [...Object.values(DEFAULT_SEAT_CHARTERS), DEFAULT_WORKER_CHARTER]) {
      expect(text).not.toContain('seat:<');
      expect(text).not.toContain('moves with rotation');
    }
    expect(DEFAULT_SEAT_CHARTERS.mitzo).toContain('Do not assume the gate checks every part');
    expect(DEFAULT_WORKER_CHARTER).toContain('do not assume the gate checks it');
  });

  it('tells workers to keep the handover fields a successor resumes from', () => {
    for (const part of [
      'landing',
      'updateBranchHead',
      'rerunsUsed',
      'branches',
      'openFindings',
      'a successor resumes from this row alone',
    ])
      expect(DEFAULT_WORKER_CHARTER).toContain(part);
  });

  it('tells the Mitzo term its job, loop and what effective ledger rows look like', () => {
    const mitzo = DEFAULT_SEAT_CHARTERS.mitzo;
    for (const part of [
      'Own the current deploy',
      'never implement code in this chat',
      'Read the ledgers first',
      'PR Watch fills head, ci, centaurOnHead and gate',
      'if the owner is offline, merge it yourself under the merge rule',
      'the same job red twice on one head',
      'base is not current main: never merge',
      'turns go one PR at a time',
      "Mitzo's landing train calls each turn when PR Watch sees the last merge",
      'You set order and steer with Ledger landing (pause, resume, call, release)',
      "close only rows it doesn't own (a close carries no data)",
      'Main red: open an incident',
      'One append per touched ledger per check-in',
      "relay Dimitri's authority",
      'Effective ledger rows name who acts next',
      'Bad rows: no owner or next action',
      // Retention: merged rows stay until their deploy; the term never closes them early.
      'Merged rows stay open with gate merged and their merge sha until the deploy that ships them',
      'An open row with gate merged is not a mistake: it waits for its deploy',
      'ledger_row_cap',
      'ask Dimitri to promote it to the charter',
    ])
      expect(mitzo).toContain(part);
    // The store refuses a close that carries data; never ask for a note on close.
    expect(mitzo).not.toMatch(/close[^.]*\bnote\b/i);
    expect(mitzo).not.toContain('merged PRs left open');
    expect(mitzo).not.toMatch(/PR Watch closes[^.]*\bmerged\b/);
    // Every default fits the editor, so an edited copy of it can be saved.
    for (const text of [...Object.values(DEFAULT_SEAT_CHARTERS), DEFAULT_WORKER_CHARTER])
      expect(text.length).toBeLessThanOrEqual(SEAT_CHARTER_MAX_CHARS);
  });

  it('carries the Mitzo seat merge rules', () => {
    const mitzo = DEFAULT_SEAT_CHARTERS.mitzo;
    for (const rule of [
      'ALL CI checks pass AND Centaur says "LGTM — no issues found" on the exact head',
      'non-blocking follow-ups included',
      '0 unresolved review threads',
      'Never admin-merge, force-push or deploy',
      'centaur:rereview',
      'StartSession proposals',
      '25 GB',
      '[title](/chat/<uuid>)',
    ])
      expect(mitzo).toContain(rule);
  });

  // Dimitri, 10 Dec 2026: "Every CoS should start every agent in auto mode."
  it('tells every term and worker to propose agents in Auto with scope in the brief', () => {
    const charters = [
      ...Object.entries(DEFAULT_SEAT_CHARTERS),
      ['generic', resolveSeatCharter({ id: 'garden', title: 'Garden', scope: 'garden' }).text],
      ['worker', DEFAULT_WORKER_CHARTER],
    ];
    for (const [seat, text] of charters) {
      expect(text, seat).toContain('mode "auto"');
      expect(text, seat).toContain('reviewers included');
      expect(text, seat).toContain('scope limits');
      expect(text, seat).toContain('in the brief, not the mode');
    }
  });

  // Dimitri, 11 Dec 2026: "make sure that ... any chief of staff is not a switchboard going forward".
  it('tells every term and worker that the seat is not a switchboard', () => {
    const terms = [
      ...Object.entries(DEFAULT_SEAT_CHARTERS),
      ['generic', resolveSeatCharter({ id: 'garden', title: 'Garden', scope: 'garden' }).text],
    ];
    for (const [seat, text] of [...terms, ['worker', DEFAULT_WORKER_CHARTER]]) {
      expect(text, seat).toContain('Not a switchboard');
      expect(text, seat).toContain('directly with AgentCommunication');
      expect(text, seat).toContain('only verdicts, results, blockers and decisions');
    }
    for (const [seat, text] of terms) {
      expect(text, seat).toContain('never restate or relay findings between chats');
      expect(text, seat).toContain('Report to Dimitri in batches, not per event');
      expect(text, seat).toContain('the chat IDs of the peers it needs');
    }
    for (const text of [...Object.values(DEFAULT_SEAT_CHARTERS), DEFAULT_WORKER_CHARTER])
      expect(text.length).toBeLessThanOrEqual(SEAT_CHARTER_MAX_CHARS);
  });

  it('accepts a replacement or null and refuses empty or oversized text', () => {
    expect(SeatUpdateInput.parse({ charter: ' x ', workerCharter: null })).toEqual({
      charter: 'x',
      workerCharter: null,
    });
    expect(SeatUpdateInput.safeParse({ charter: '   ' }).success).toBe(false);
    expect(SeatUpdateInput.safeParse({ charter: 'x'.repeat(8001) }).success).toBe(false);
    expect(SeatUpdateInput.safeParse({ other: 1 }).success).toBe(false);
  });
});
