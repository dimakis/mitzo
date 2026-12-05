import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

// Per-test wall-clock budget for the Linux unit shards. See "Unit test duration
// budget" in CLAUDE.md for the rule, the threshold rationale and how to request
// a reviewed exemption.
//
// A unit test that needs seconds of CPU is a latent timeout flake: the default
// Vitest timeout is 5 s and saturated runners routinely stretch execution 2-3x.
// BUDGET_MS is 40% of that timeout, so a test can only trip the budget when it
// is already within 2.5x of timing out. Exempted tests keep their own timeouts.
export const BUDGET_MS = 2000;
// Tests above this are listed for visibility; they never fail the gate.
export const WATCH_MS = 1000;
export const SUMMARY_ROWS = 30;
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
 * Evaluate every per-test duration in Vitest JSON shard reports.
 * Returns violations (over budget without exemption) and stale exemptions,
 * both of which fail the gate, plus the slowest tests for the job summary.
 */
export function evaluateDurationBudget(reports, exemptions, { root } = {}) {
  const files = reports.flatMap((report) => report.testResults.map((result) => result.name));
  const base = root ?? commonRoot(files);
  const tests = new Map();
  for (const report of reports)
    for (const result of report.testResults) {
      if (!Array.isArray(result.assertionResults))
        throw Error(`Missing per-test results for ${result.name}`);
      const file = result.name.startsWith(base) ? result.name.slice(base.length) : result.name;
      for (const assertion of result.assertionResults) {
        const key = identity(file, assertion.fullName);
        const duration = Number.isFinite(assertion.duration) ? assertion.duration : 0;
        const previous = tests.get(key);
        // Same-named tests in one file share an identity; budget the slowest.
        if (!previous || duration > previous.duration)
          tests.set(key, { file, test: assertion.fullName, duration, status: assertion.status });
      }
    }
  const exempt = new Map(
    exemptions.entries.map((entry) => [identity(entry.file, entry.test), entry]),
  );
  const stale = exemptions.entries.filter((entry) => !tests.has(identity(entry.file, entry.test)));
  const ranked = [...tests.values()]
    .filter((test) => test.status === 'passed')
    .map((test) => ({ ...test, exemption: exempt.get(identity(test.file, test.test)) }))
    .sort((a, b) => b.duration - a.duration);
  return {
    budgetMs: BUDGET_MS,
    violations: ranked.filter((test) => test.duration > BUDGET_MS && !test.exemption),
    stale,
    watch: ranked.filter((test) => test.duration > WATCH_MS && !test.exemption),
    exempted: ranked.filter((test) => test.exemption),
    slowest: ranked.slice(0, SUMMARY_ROWS),
    measured: ranked.length,
  };
}

const ms = (value) => `${Math.round(value)} ms`;
const ANNOTATION_ROWS = 40;
const command = (text) =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

/** One check annotation naming every failure, so it is readable without job logs. */
export function formatDurationAnnotation(result) {
  const rows = [
    ...result.violations.map(
      (test) => `${ms(test.duration)} over budget: ${test.file} › ${test.test}`,
    ),
    ...result.stale.map((entry) => `stale exemption: ${entry.file} › ${entry.test}`),
  ];
  if (!rows.length) return null;
  const shown = rows.slice(0, ANNOTATION_ROWS);
  if (rows.length > shown.length) shown.push(`… and ${rows.length - shown.length} more`);
  return `::error title=Unit test duration budget::${command(shown.join('\n'))}`;
}
const cell = (text) => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

export function formatDurationSummary(result) {
  const lines = [
    `### Unit test duration budget`,
    '',
    `${result.measured} passed tests measured; budget ${ms(result.budgetMs)} per test unless exempted in \`scripts/ci-unit-duration-exemptions.json\`.`,
    `${result.violations.length} over budget, ${result.stale.length} stale exemptions, ${result.watch.length} unexempted tests over ${ms(WATCH_MS)}, ${result.exempted.length} exempted tests ran.`,
    '',
  ];
  if (result.violations.length) {
    lines.push('**Over budget (fix the test, or add a reviewed exemption):**', '');
    for (const test of result.violations)
      lines.push(`- ${ms(test.duration)} \`${test.file}\` › ${cell(test.test)}`);
    lines.push('');
  }
  if (result.stale.length) {
    lines.push('**Stale exemptions (no such test was reported; remove or rename the entry):**', '');
    for (const entry of result.stale) lines.push(`- \`${entry.file}\` › ${cell(entry.test)}`);
    lines.push('');
  }
  lines.push(`| # | Duration | Test | Exemption |`, `|---:|---:|---|---|`);
  result.slowest.forEach((test, index) =>
    lines.push(
      `| ${index + 1} | ${ms(test.duration)} | \`${test.file}\` › ${cell(test.test)} | ${test.exemption?.reason ?? (test.duration > result.budgetMs ? '**over budget**' : '')} |`,
    ),
  );
  const approaching = result.watch.filter((test) => test.duration <= result.budgetMs);
  if (approaching.length) {
    lines.push(
      '',
      `<details><summary>${approaching.length} unexempted tests between ${ms(WATCH_MS)} and the budget</summary>`,
      '',
    );
    for (const test of approaching)
      lines.push(`- ${ms(test.duration)} \`${test.file}\` › ${cell(test.test)}`);
    lines.push('', '</details>');
  }
  return lines.join('\n') + '\n';
}
