import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

// Per-test duration budget for the Linux unit shards. See "Unit test duration
// budget" in CLAUDE.md for the rule, the threshold rationale and how to request
// a reviewed exemption.
//
// A test that spends a large share of its own timeout is a latent timeout flake:
// saturated runners routinely stretch execution 2-3x. A test may use at most
// BUDGET_SHARE of its resolved timeout (2000 ms at Vitest's 5 s default), so it
// can only trip the budget when it is already within 2.5x of timing out.
// tests/support/test-timeout-meta.ts records each test's timeout in the report.
export const BUDGET_SHARE = 0.4;
// Tests above this share are listed for visibility; they never fail the gate.
export const WATCH_SHARE = 0.2;
export const DEFAULT_TIMEOUT_MS = 5000;
export const SUMMARY_ROWS = 30;
const ANNOTATION_ROWS = 10;
const ANNOTATION_CHARS = 3500;
export const DEFAULT_EXEMPTIONS = fileURLToPath(
  new URL('./ci-unit-duration-exemptions.json', import.meta.url),
);

export function loadExemptions(path = DEFAULT_EXEMPTIONS) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const reasons = parsed?.reasons;
  const entries = parsed?.exemptions;
  if (!reasons || typeof reasons !== 'object' || Array.isArray(reasons) || !Array.isArray(entries))
    throw Error('Duration exemptions need a reasons object and an exemptions array');
  for (const [key, text] of Object.entries(reasons))
    if (typeof text !== 'string' || text.trim().length < 20)
      throw Error(`Duration exemption reason ${key} needs a written justification`);
  const seen = new Set();
  for (const entry of entries) {
    if (
      typeof entry?.file !== 'string' ||
      typeof entry?.test !== 'string' ||
      typeof entry?.reason !== 'string' ||
      !Object.hasOwn(reasons, entry.reason)
    )
      throw Error(`Invalid duration exemption: ${JSON.stringify(entry)}`);
    const key = identity(entry.file, entry.test);
    if (seen.has(key)) throw Error(`Duplicate duration exemption: ${entry.file} › ${entry.test}`);
    seen.add(key);
  }
  return { reasons, entries };
}

function identity(file, test) {
  return `${file}\u0000${test}`;
}

/** Longest common directory of every reported file, so names are checkout-independent. */
function commonRoot(files) {
  if (!files.length) return '';
  let root = files[0].slice(0, files[0].lastIndexOf('/') + 1);
  for (const file of files)
    while (root && !file.startsWith(root))
      root = root.slice(0, root.slice(0, -1).lastIndexOf('/') + 1);
  return root;
}

/**
 * The repository-relative files a pull request changes, or null outside a pull
 * request. CI checks out the PR merge commit, whose first parent is the base tip,
 * so the diff between them is exactly what this candidate changes.
 */
export function resolveChangedFiles(env, git) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return null;
  const head = git(['rev-parse', 'HEAD']);
  const parents = () => git(['rev-list', '--parents', '-n', '1', head]).split(' ').slice(1);
  // The default checkout is shallow; fetch the merge commit's parents if absent.
  if (parents().length === 0) git(['fetch', '--no-tags', '--depth=2', 'origin', head]);
  const [base, ...rest] = parents();
  if (!base || rest.length !== 1)
    throw Error(`Cannot scope the duration budget: ${head} is not a pull request merge commit`);
  return new Set(
    git(['diff', '--name-only', '--no-renames', base, head]).split('\n').filter(Boolean),
  );
}

/**
 * Evaluate every passed test in Vitest JSON shard reports against its budget.
 * A pull request is held to the budget for tests in the files it changes
 * (`enforced`); over-budget tests elsewhere are existing debt, reported but not
 * failed, so runner load on untouched heavy tests cannot fail unrelated work.
 * `enforced: null` (main pushes) reports only. Stale exemptions always fail.
 */
export function evaluateDurationBudget(reports, exemptions, { root, enforced = null } = {}) {
  const files = reports.flatMap((report) => report.testResults.map((result) => result.name));
  const base = root ?? commonRoot(files);
  const tests = new Map();
  for (const report of reports)
    for (const result of report.testResults) {
      if (!Array.isArray(result.assertionResults))
        throw Error(`Missing per-test results for ${result.name}`);
      const file = result.name.startsWith(base) ? result.name.slice(base.length) : result.name;
      for (const assertion of result.assertionResults) {
        const duration = Number.isFinite(assertion.duration) ? assertion.duration : 0;
        const declared = assertion.meta?.timeoutMs;
        if (assertion.status === 'passed' && !Number.isFinite(declared))
          throw Error(`Missing timeout evidence for ${file} › ${assertion.fullName}`);
        // A disabled timeout (0) is held to the default deadline.
        const timeoutMs = declared > 0 ? declared : DEFAULT_TIMEOUT_MS;
        const test = {
          file,
          test: assertion.fullName,
          duration,
          timeoutMs,
          share: duration / timeoutMs,
          status: assertion.status,
        };
        const key = identity(file, assertion.fullName);
        // Same-named tests in one file share an identity; budget the largest share.
        if (!tests.has(key) || test.share > tests.get(key).share) tests.set(key, test);
      }
    }
  const exempt = new Map(
    exemptions.entries.map((entry) => [identity(entry.file, entry.test), entry]),
  );
  const stale = exemptions.entries.filter((entry) => !tests.has(identity(entry.file, entry.test)));
  const passed = [...tests.values()]
    .filter((test) => test.status === 'passed')
    .map((test) => ({ ...test, exemption: exempt.get(identity(test.file, test.test)) }));
  const byShare = [...passed].sort((a, b) => b.share - a.share);
  const over = byShare.filter((test) => test.share > BUDGET_SHARE && !test.exemption);
  return {
    enforced,
    violations: over.filter((test) => enforced?.has(test.file)),
    debt: over.filter((test) => !enforced?.has(test.file)),
    stale,
    watch: byShare.filter(
      (test) => test.share > WATCH_SHARE && test.share <= BUDGET_SHARE && !test.exemption,
    ),
    exempted: byShare.filter((test) => test.exemption),
    slowest: [...passed].sort((a, b) => b.duration - a.duration).slice(0, SUMMARY_ROWS),
    measured: passed.length,
  };
}

const ms = (value) => `${Math.round(value)} ms`;
const pct = (share) => `${Math.round(share * 100)}%`;
const cell = (text) => text.replaceAll('|', '\\|').replaceAll('\n', ' ');
const describe = (test) => `${ms(test.duration)} (${pct(test.share)} of ${ms(test.timeoutMs)})`;

/** One bounded check annotation naming the failures, readable without job logs. */
export function formatDurationAnnotation(result) {
  const rows = [
    ...result.violations.map((test) => `${describe(test)}: ${test.file} › ${test.test}`),
    ...result.stale.map((entry) => `stale exemption: ${entry.file} › ${entry.test}`),
  ];
  if (!rows.length) return null;
  const shown = [];
  for (const row of rows.slice(0, ANNOTATION_ROWS)) {
    const line = row.length > 300 ? row.slice(0, 299) + '…' : row;
    if (shown.join('\n').length + line.length > ANNOTATION_CHARS) break;
    shown.push(line);
  }
  if (rows.length > shown.length)
    shown.push(`… and ${rows.length - shown.length} more in the job summary`);
  const text = shown.join('\n').replaceAll('%', '%25').replaceAll('\r', '%0D');
  return `::error title=Unit test duration budget::${text.replaceAll('\n', '%0A')}`;
}

const scopeLine = (result) =>
  result.enforced === null
    ? 'Report only: outside a pull request nothing is enforced (each change was gated as its PR).'
    : `Enforced on the ${result.enforced.size} files this pull request changes; over-budget tests elsewhere are existing debt and do not fail it.`;

export function formatDurationSummary(result) {
  const lines = [
    `### Unit test duration budget`,
    '',
    `${result.measured} passed tests measured. Each may use at most ${pct(BUDGET_SHARE)} of its own timeout (${ms(BUDGET_SHARE * DEFAULT_TIMEOUT_MS)} at the ${ms(DEFAULT_TIMEOUT_MS)} default) unless exempted in \`scripts/ci-unit-duration-exemptions.json\`.`,
    scopeLine(result),
    `${result.violations.length} over budget in this change, ${result.stale.length} stale exemptions, ${result.debt.length} existing over-budget tests elsewhere, ${result.watch.length} unexempted tests above ${pct(WATCH_SHARE)} of their timeout, ${result.exempted.length} exempted tests ran.`,
    '',
  ];
  if (result.violations.length) {
    lines.push('**Over budget in this change (fix the test, or add a reviewed exemption):**', '');
    for (const test of result.violations)
      lines.push(`- ${describe(test)} \`${test.file}\` › ${cell(test.test)}`);
    lines.push('');
  }
  if (result.stale.length) {
    lines.push('**Stale exemptions (no such test was reported; remove or rename the entry):**', '');
    for (const entry of result.stale) lines.push(`- \`${entry.file}\` › ${cell(entry.test)}`);
    lines.push('');
  }
  lines.push(
    `**Slowest ${result.slowest.length} tests:**`,
    '',
    `| # | Duration | Timeout | Share | Test | Exemption |`,
    `|---:|---:|---:|---:|---|---|`,
  );
  result.slowest.forEach((test, index) =>
    lines.push(
      `| ${index + 1} | ${ms(test.duration)} | ${ms(test.timeoutMs)} | ${pct(test.share)} | \`${test.file}\` › ${cell(test.test)} | ${test.exemption?.reason ?? (test.share > BUDGET_SHARE ? '**over budget**' : '')} |`,
    ),
  );
  const details = (title, tests) => {
    if (!tests.length) return;
    lines.push('', `<details><summary>${title}</summary>`, '');
    for (const test of tests)
      lines.push(`- ${describe(test)} \`${test.file}\` › ${cell(test.test)}`);
    lines.push('', '</details>');
  };
  details(
    `${result.debt.length} existing over-budget tests outside this change (debt)`,
    result.debt,
  );
  details(
    `${result.watch.length} unexempted tests between ${pct(WATCH_SHARE)} and ${pct(BUDGET_SHARE)} of their timeout`,
    result.watch,
  );
  return lines.join('\n') + '\n';
}
