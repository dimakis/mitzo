// Failing CI jobs publish their failing tests where agents without job-log access
// can read them: the job summary, prioritized check annotations and (through the
// isolated `failure-reports` job) the job's own check-run output.
//
//   report  — runs inside a failed test job. Reads vitest JSON reports, Playwright
//             failure records and the captured test log; writes the job summary,
//             prints annotations and saves report.json for the publisher.
//   publish — runs in a separate job holding `checks: write`, without test code.
//
// This only reports. Every exit status and every test outcome is unchanged.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import console from 'node:console';

/** GitHub keeps at most ten error annotations per step. Leave room for the overflow line. */
export const MAX_FAILURE_ANNOTATIONS = 8;
const CHECK_OUTPUT_LIMIT = 65000;
const MESSAGE_LINES = 14;
const MESSAGE_CHARS = 1800;

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[A-Za-z]', 'g');
const STACK_LINE = /^\s*(at\s|❯\s)/;
const FRAME = /((?:[A-Za-z]:)?[^\s()'"`]*?[\w.-]+\.(?:[cm]?[jt]sx?|vue|svelte)):(\d+):(\d+)/g;

const escapeData = (value) =>
  String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (value) => escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
const clean = (value) =>
  String(value ?? '')
    .replace(ANSI, '')
    .replace(/\r\n?/g, '\n');

function toRepoPath(path, root) {
  if (!path) return undefined;
  let value = String(path).replace(/^file:\/\//, '');
  if (isAbsolute(value)) {
    const local = relative(root, value);
    if (local.startsWith('..') || isAbsolute(local)) return value;
    value = local;
  }
  return value.split('\\').join('/');
}

/** The first frame in the failing test file, else the first repository frame. */
export function locate(message, testFile, root) {
  const frames = [];
  for (const match of clean(message).matchAll(FRAME)) {
    const file = toRepoPath(match[1], root);
    if (!file || file.includes('node_modules/') || isAbsolute(file)) continue;
    frames.push({ file, line: Number(match[2]), column: Number(match[3]) });
  }
  return frames.find((frame) => frame.file === testFile) ?? frames[0];
}

/** The error text an engineer reads first: message and diff, without the stack. */
export function headline(message) {
  const lines = clean(message)
    .split('\n')
    .filter((line) => !STACK_LINE.test(line));
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  let text = lines.slice(0, MESSAGE_LINES).join('\n');
  if (lines.length > MESSAGE_LINES) text += '\n…';
  return text.length > MESSAGE_CHARS ? text.slice(0, MESSAGE_CHARS) + '…' : text;
}

function isVitestReport(value) {
  return (
    value &&
    typeof value === 'object' &&
    Array.isArray(value.testResults) &&
    typeof value.numTotalTests === 'number'
  );
}

/** Failing tests, failing files and run-level failures from one vitest JSON report. */
export function collectVitestFailures(report, { root = process.cwd(), source = 'vitest' } = {}) {
  const failures = [];
  for (const suite of report.testResults ?? []) {
    const file = toRepoPath(suite.name, root);
    for (const test of suite.assertionResults ?? []) {
      if (test.status !== 'failed') continue;
      const raw =
        (test.failureMessages ?? []).map(clean).join('\n\n') || 'Test failed without a message';
      const at =
        locate(raw, file, root) ??
        (test.location
          ? { file, line: test.location.line, column: test.location.column }
          : undefined);
      failures.push({
        kind: 'test',
        file,
        titlePath: [...(test.ancestorTitles ?? []), test.title],
        name: test.fullName || [...(test.ancestorTitles ?? []), test.title].join(' › '),
        location: at ?? (file ? { file, line: 1 } : undefined),
        message: headline(raw),
        detail: raw,
      });
    }
    // A file-level error (import, syntax, hook) has no failed test of its own.
    if (
      suite.status === 'failed' &&
      !(suite.assertionResults ?? []).some((t) => t.status === 'failed')
    ) {
      const raw = clean(suite.message) || 'Test file failed without a message';
      failures.push({
        kind: 'file',
        file,
        name: 'test file failed to run',
        location: locate(raw, file, root) ?? (file ? { file, line: 1 } : undefined),
        message: headline(raw),
        detail: raw,
      });
    }
  }
  if (report.success === false && failures.length === 0) {
    failures.push({
      kind: 'run',
      name: `${source}: run failed with no failing test`,
      message:
        'Vitest reported failure without a failing test or file (an unhandled error, a ' +
        'failed global setup or a teardown error). Any captured "Unhandled errors" section follows.',
      detail: '',
    });
  }
  return failures;
}

/** Failure records appended by scripts/ci-browser-failure-reporter.mjs. */
export function collectPlaywrightFailures(text, { root = process.cwd() } = {}) {
  const failures = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      failures.push({
        kind: 'run',
        name: 'unreadable Playwright failure record',
        message: line.slice(0, 400),
        detail: '',
      });
      continue;
    }
    const file = toRepoPath(record.file, root);
    const raw = clean(record.message) + (record.stack ? '\n' + clean(record.stack) : '');
    const errorFile = toRepoPath(record.errorFile, root);
    failures.push({
      kind: record.kind === 'error' ? 'run' : 'test',
      file,
      name:
        [record.project, ...(record.titlePath ?? [record.title])].filter(Boolean).join(' › ') ||
        'Browser suite error',
      location:
        errorFile && record.errorLine
          ? { file: errorFile, line: record.errorLine, column: record.errorColumn }
          : file
            ? { file, line: record.line ?? 1, column: record.column }
            : undefined,
      message: headline(raw || record.status || 'failed'),
      detail: raw,
    });
  }
  return failures;
}

/**
 * Workflow commands printed by test output while the test step suppressed command
 * processing. They are not results: real failures come from the reports above.
 */
export function collectStrayCommands(text) {
  const groups = new Map();
  let count = 0;
  for (const line of clean(text).split('\n')) {
    const match = /^::(error|warning|notice)((?:\s[^:]*)?)::(.*)$/.exec(line);
    if (!match) continue;
    count++;
    const file = /file=([^,]*)/.exec(match[2])?.[1];
    const message = match[3]
      .replace(/%0A/gi, '\n')
      .replace(/%0D/gi, '\r')
      .replace(/%25/g, '%')
      .split(/\r?\n/)[0]
      .slice(0, 140);
    const key = `${file ?? '(no file)'}: ${message}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return { count, groups: [...groups].map(([text, times]) => ({ text, times })) };
}

/** Unhandled-error sections that vitest prints but does not put in its JSON report. */
export function collectUnhandledErrors(text) {
  const lines = clean(text).split('\n');
  const sections = [];
  for (let index = 0; index < lines.length; index++) {
    if (!/Unhandled (Errors?|Rejection)/.test(lines[index]) || !/⎯/.test(lines[index])) continue;
    const body = [];
    for (let next = index + 1; next < lines.length && body.length < 40; next++) {
      if (/^⎯{6,}/.test(lines[next].trim()) && body.length) break;
      body.push(lines[next]);
    }
    sections.push(body.join('\n').trim());
  }
  return sections.filter(Boolean).slice(0, 3);
}

/**
 * The error vitest printed for one failed test, from its " FAIL  file > a > b" block.
 * The JSON report keeps only `error.stack`, which loses the diff and, for a timeout,
 * the message itself (it shows vitest's declaration-site `STACK_TRACE_ERROR`).
 */
export function printedFailure(text, file, titlePath) {
  if (!text || !file || !titlePath?.length) return undefined;
  const lines = clean(text).split('\n');
  const heading = `${file} > ${titlePath.join(' > ')}`;
  const start = lines.findIndex(
    (line) => /^\s*FAIL\s/.test(line) && line.trimEnd().endsWith(heading),
  );
  if (start < 0) return undefined;
  let index = start + 1;
  // Tests sharing one error are listed together before it.
  while (index < lines.length && /^\s*FAIL\s/.test(lines[index])) index++;
  const body = [];
  for (; index < lines.length && body.length < 60; index++) {
    const line = lines[index];
    if (/^\s*⎯{3,}/.test(line) || /^\s*FAIL\s/.test(line) || STACK_LINE.test(line)) break;
    body.push(line);
  }
  const message = headline(body.join('\n'));
  return message.trim() ? message : undefined;
}

function fence(text) {
  const longest = Math.max(2, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
  const marks = '`'.repeat(longest + 1);
  return `${marks}text\n${text}\n${marks}`;
}

const where = (failure) =>
  failure.location
    ? `${failure.location.file}:${failure.location.line}${failure.location.column ? ':' + failure.location.column : ''}`
    : undefined;
const label = (failure) => (failure.file ? `${failure.file} › ${failure.name}` : failure.name);

/** Real failures first, in report order; the collapsed test-output commands last. */
export function renderSummary({ job, failures, stray, unhandled = [], missing = [] }) {
  const parts = [
    `## ${failures.length ? '❌' : '⚠️'} ${job}: ${failures.length} failing test${failures.length === 1 ? '' : 's'}`,
  ];
  if (missing.length)
    parts.push(
      `Expected test report${missing.length === 1 ? ' was' : 's were'} not produced (the run crashed, timed out or was killed before reporting): ${missing.map((p) => '`' + p + '`').join(', ')}`,
    );
  if (!failures.length && !missing.length)
    parts.push(
      'No failing test was reported. The failure is outside the test reports (setup, a gate script or an unhandled error); check the failed step name.',
    );
  failures.forEach((failure, index) => {
    const at = where(failure);
    parts.push(
      `### ${index + 1}. ${label(failure)}${at ? `\n\`${at}\`` : ''}\n\n${fence(failure.message)}`,
    );
  });
  if (unhandled.length) parts.push(`### Unhandled errors\n\n${unhandled.map(fence).join('\n\n')}`);
  if (stray?.count)
    parts.push(
      `<details><summary>${stray.count} workflow command${stray.count === 1 ? '' : 's'} printed by test output (collapsed, not test results)</summary>\n\n` +
        stray.groups.map((g) => `- ${g.times}× ${g.text.replace(/[<>]/g, '')}`).join('\n') +
        '\n\n</details>',
    );
  parts.push(
    '_Generated by `scripts/ci-failure-report.mjs`; see docs/operations/ci-delivery.md#reading-ci-failures-without-logs._',
  );
  return parts.join('\n\n') + '\n';
}

export function renderAnnotations({
  failures,
  stray,
  missing = [],
  limit = MAX_FAILURE_ANNOTATIONS,
}) {
  const lines = [];
  for (const failure of failures.slice(0, limit)) {
    const properties = [];
    if (failure.location?.file) {
      properties.push(`file=${escapeProperty(failure.location.file)}`);
      properties.push(`line=${failure.location.line}`);
      if (failure.location.column) properties.push(`col=${failure.location.column}`);
    }
    properties.push(`title=${escapeProperty(label(failure).slice(0, 240))}`);
    lines.push(`::error ${properties.join(',')}::${escapeData(failure.message.slice(0, 4000))}`);
  }
  const rest = failures.slice(limit);
  if (rest.length)
    lines.push(
      `::error title=${escapeProperty(`${rest.length} more failing test${rest.length === 1 ? '' : 's'} (see job summary)`)}::${escapeData(
        rest
          .map((f) => `${label(f)}${where(f) ? ' (' + where(f) + ')' : ''}`)
          .join('\n')
          .slice(0, 4000),
      )}`,
    );
  if (missing.length)
    lines.push(
      `::error title=Test report missing::${escapeData('Not produced: ' + missing.join(', '))}`,
    );
  if (stray?.count)
    lines.push(
      `::notice title=${escapeProperty(`Collapsed ${stray.count} workflow commands printed by test output`)}::${escapeData(
        'These lines came from test output, not test results; real failures are listed above.\n' +
          stray.groups
            .slice(0, 12)
            .map((g) => `${g.times}× ${g.text}`)
            .join('\n'),
      ).slice(0, 4000)}`,
    );
  return lines;
}

/** Named files, plus the direct `extension` children of named directories. */
function expand(paths, extension) {
  const files = [];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    if (statSync(path).isDirectory())
      for (const entry of readdirSync(path).sort()) {
        const child = join(path, entry);
        if ((!extension || entry.endsWith(extension)) && statSync(child).isFile())
          files.push(child);
      }
    else files.push(path);
  }
  return [...new Set(files.map((file) => resolve(file)))];
}

function parseArguments(argv) {
  const options = { vitest: [], playwright: [], log: [], require: [], annotate: true };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw Error(`${flag} requires a value`);
      return next;
    };
    if (flag === '--job') options.job = value();
    else if (flag === '--out') options.out = value();
    else if (flag === '--vitest') options.vitest.push(value());
    else if (flag === '--require') options.require.push(value());
    else if (flag === '--playwright') options.playwright.push(value());
    else if (flag === '--log') options.log.push(value());
    else if (flag === '--no-annotations') options.annotate = false;
    else throw Error(`Unknown argument ${flag}`);
  }
  if (!options.job) throw Error('--job is required');
  return options;
}

export function buildReport(options, root = process.cwd()) {
  const failures = [];
  const missing = options.require
    .filter((path) => !existsSync(path))
    .map((path) => toRepoPath(resolve(path), root));
  for (const path of expand(options.vitest, '.json')) {
    const source = toRepoPath(path, root);
    let report;
    try {
      report = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      // A truncated report usually means the run was killed; say so, never guess.
      missing.push(`${source} (unreadable)`);
      continue;
    }
    if (isVitestReport(report)) failures.push(...collectVitestFailures(report, { root, source }));
  }
  for (const path of expand(options.playwright))
    failures.push(...collectPlaywrightFailures(readFileSync(path, 'utf8'), { root }));
  const log = expand(options.log)
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');
  // File-level and test failures first; run-level conclusions only add context.
  const order = { file: 0, test: 0, run: 1 };
  failures.sort((a, b) => order[a.kind] - order[b.kind]);
  // Prefer what vitest printed (message and diff) over the JSON stack, keeping both.
  for (const failure of failures) {
    if (failure.kind !== 'test') continue;
    const printed = printedFailure(log, failure.file, failure.titlePath);
    if (!printed || printed === failure.message) continue;
    failure.detail = `${printed}\n\n${failure.detail}`;
    failure.message = printed;
  }
  const stray = collectStrayCommands(log);
  const unhandled = collectUnhandledErrors(log);
  const summary = renderSummary({ job: options.job, failures, stray, unhandled, missing });
  const text = failures
    .map(
      (f, i) =>
        `${i + 1}. ${label(f)}${where(f) ? ` (${where(f)})` : ''}\n\n${fence(f.detail || f.message)}`,
    )
    .join('\n\n');
  return { failures, stray, missing, summary, text };
}

function truncate(text, limit = CHECK_OUTPUT_LIMIT) {
  return text.length > limit
    ? text.slice(0, limit - 60) + '\n\n… truncated; see the job summary.\n'
    : text;
}

function report(argv) {
  const options = parseArguments(argv);
  const result = buildReport(options);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
  else process.stdout.write(result.summary);
  if (options.annotate) for (const line of renderAnnotations(result)) console.log(line);
  if (options.out) {
    mkdirSync(options.out, { recursive: true });
    writeFileSync(
      join(options.out, 'report.json'),
      JSON.stringify(
        {
          job: options.job,
          checkRunId: process.env.CI_CHECK_RUN_ID || null,
          runnerName: process.env.RUNNER_NAME || null,
          title:
            `${result.failures.length} failing test${result.failures.length === 1 ? '' : 's'}: ${options.job}`.slice(
              0,
              240,
            ),
          summary: truncate(result.summary),
          text: truncate(result.text),
        },
        null,
        2,
      ) + '\n',
    );
  }
}

async function github(path, init = {}) {
  const response = await globalThis.fetch(
    `${process.env.GITHUB_API_URL ?? 'https://api.github.com'}${path}`,
    {
      ...init,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        'x-github-api-version': '2022-11-28',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    },
  );
  if (!response.ok)
    throw Error(
      `${init.method ?? 'GET'} ${path} -> ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
  return response.status === 204 ? null : response.json();
}

/** Copy each job's summary into its own check-run output so `gh api` can read it. */
export async function publish(
  directory,
  { request = github, env = process.env, log = console } = {},
) {
  const repository = env.GITHUB_REPOSITORY;
  let jobs;
  const reports = [];
  const walk = (path) => {
    for (const entry of readdirSync(path)) {
      const child = join(path, entry);
      if (statSync(child).isDirectory()) walk(child);
      else if (entry === 'report.json') reports.push(child);
    }
  };
  if (existsSync(directory)) walk(directory);
  let failed = 0;
  for (const path of reports.sort()) {
    // Each report fails on its own; one malformed file must not hide the others.
    let entry = { job: relative(directory, path) };
    try {
      entry = JSON.parse(readFileSync(path, 'utf8'));
      let id = /^[0-9]+$/.test(String(entry.checkRunId ?? ''))
        ? String(entry.checkRunId)
        : undefined;
      if (!id) {
        jobs ??= [];
        if (!jobs.length)
          for (let page = 1; page < 10; page++) {
            const batch = await request(
              `/repos/${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100&page=${page}`,
            );
            jobs.push(...batch.jobs);
            if (batch.jobs.length < 100) break;
          }
        const match = jobs.filter(
          (job) => entry.runnerName && job.runner_name === entry.runnerName,
        );
        if (match.length !== 1) throw Error(`no unique job for runner ${entry.runnerName}`);
        id = String(match[0].id);
      }
      await request(`/repos/${repository}/check-runs/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          output: { title: entry.title, summary: entry.summary, text: entry.text || undefined },
        }),
      });
      log.log(`Published failure report for ${entry.job} to check run ${id}`);
    } catch (error) {
      failed++;
      // Annotations and the job summary still carry the report.
      log.log(
        `::warning title=${escapeProperty('Failure report not copied to check run')}::${escapeData(`${entry.job}: ${error.message}`)}`,
      );
    }
  }
  if (!reports.length) log.log('No failure reports to publish');
  return { published: reports.length - failed, failed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'report') report(rest);
    else if (command === 'publish') await publish(rest[0] ?? 'failure-reports');
    else throw Error('Usage: ci-failure-report.mjs report|publish …');
  } catch (error) {
    // Reporting never changes a job result; surface its own failure instead.
    console.log(
      `::warning title=CI failure report unavailable::${escapeData(String(error?.stack ?? error))}`,
    );
  }
}
