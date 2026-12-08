import process from 'node:process';
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { preparedConsumerCases } from './ci-prepared-consumers.mjs';
import {
  DEFAULT_EXEMPTIONS,
  evaluateDurationBudget,
  formatDurationAnnotation,
  formatDurationSummary,
  loadExemptions,
  resolveChangedFiles,
} from './ci-unit-duration-budget.mjs';

// Final `ci` requires this validation: matrix success alone cannot prove every shard ran.
try {
  const needs = JSON.parse(process.env.CI_CORE_NEEDS ?? '{}');
  for (const job of ['core', 'unit']) {
    if (needs[job]?.result !== 'success') throw Error(`Required ${job} job did not succeed`);
  }
  const directory = process.argv[2];
  if (!directory) throw Error('Unit evidence directory is required');
  const exemptions = loadExemptions(process.argv[3] ?? DEFAULT_EXEMPTIONS);
  const reports = [];
  const read = (name) => JSON.parse(readFileSync(join(directory, name), 'utf8'));
  let expected;
  let discovery;
  let passed = 0;
  const seen = new Set();
  for (let shard = 1; shard <= 4; shard++) {
    const manifest = read(`files-${shard}.json`);
    if (!Array.isArray(manifest) || !manifest.length) throw Error('Empty test discovery');
    const files = manifest.map((entry) => entry.file).sort();
    if (files.some((file) => typeof file !== 'string') || new Set(files).size !== files.length)
      throw Error('Invalid test discovery');
    if (discovery && JSON.stringify(discovery) !== JSON.stringify(files))
      throw Error('Shards discovered different full test suites');
    discovery = files;
    for (const selected of preparedConsumerCases)
      if (files.filter((file) => file.endsWith('/' + selected.file)).length !== 1)
        throw Error('Full discovery must retain each transferred prepared consumer file');
    expected = files.filter(
      (file) => !preparedConsumerCases.some((selected) => file.endsWith('/' + selected.file)),
    );
    const report = read(`report-${shard}.json`);
    if (
      report.success !== true ||
      report.numFailedTests !== 0 ||
      report.numFailedTestSuites !== 0 ||
      !Number.isSafeInteger(report.numPassedTests) ||
      report.numPassedTests < 0 ||
      !Array.isArray(report.testResults) ||
      !report.testResults.length
    )
      throw Error(`Shard ${shard} has incomplete or unsuccessful test evidence`);
    passed += report.numPassedTests;
    reports.push(report);
    for (const result of report.testResults) {
      if (
        !expected.includes(result.name) ||
        seen.has(result.name) ||
        !['passed', 'pending', 'skipped'].includes(result.status)
      )
        throw Error(`Missing, duplicate or unsuccessful test coverage: ${result.name}`);
      seen.add(result.name);
    }
  }
  if (seen.size !== expected.length)
    throw Error('Unit shards did not cover every Linux-owned file');
  if (passed < 250) throw Error(`Test count dropped below 250 (got ${passed})`);
  const summary = `${passed} passed tests across ${seen.size} files; all 4 shards and core checks passed; 2 composed files require their separate owner`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Unit tests\n\n${summary}\n`);
  // Coverage is complete; now hold the tests this change touches to their budget.
  const git = (args) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const enforced = resolveChangedFiles(process.env, git);
  const budget = evaluateDurationBudget(reports, exemptions, { enforced });
  const budgetSummary = formatDurationSummary(budget);
  console.log(budgetSummary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, budgetSummary);
  const annotation = formatDurationAnnotation(budget);
  if (annotation) console.log(annotation);
  if (budget.violations.length || budget.stale.length)
    throw Error(
      `${budget.violations.length} unit tests in this change exceeded their duration budget and ${budget.stale.length} exemptions are stale; see "Unit test duration budget" in CLAUDE.md`,
    );
} catch (error) {
  const reason = `Core CI incomplete: ${error.message}`;
  console.error(reason);
  // The job log is not always readable by reviewers or agents; the check
  // annotation and step summary are. Name the failed check in both.
  const escaped = reason.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::error title=Unit gate::${escaped}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Unit gate failed\n\n${reason}\n`);
    } catch (summaryError) {
      // The annotation above already carries the reason; keep the original exit.
      console.error(`Unit gate summary unavailable: ${summaryError.message}`);
    }
  }
  process.exit(1);
}
