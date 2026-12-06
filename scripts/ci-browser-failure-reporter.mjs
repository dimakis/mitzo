import console from 'node:console';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import process from 'node:process';

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
const escapeData = (value) =>
  value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (value) => escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** GitHub annotations stay readable through the checks API when job logs are not. */
function annotate(test, result) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const error = result.errors?.[0] ?? result.error;
  const message = String(error?.message ?? error?.value ?? result.status)
    .replace(ANSI, '')
    .slice(0, 4000);
  const title = [test.parent?.project?.()?.name, test.title].filter(Boolean).join(' › ');
  const location = test.location
    ? `file=${escapeProperty(relative(process.cwd(), test.location.file))},line=${test.location.line},`
    : '';
  console.log(
    `::error ${location}title=${escapeProperty(title || 'Browser test failure')}::${escapeData(message)}`,
  );
}

/** One JSON line per failure for scripts/ci-failure-report.mjs (job summary and check output).
 * Only the CI browser jobs opt in, through MITZO_CI_FAILURE_RECORDS. */
export function recordFailure(record, env = process.env) {
  if (!env.MITZO_CI_FAILURE_RECORDS) return;
  const path = resolve(env.MITZO_CI_FAILURE_RECORDS);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(record) + '\n');
  } catch (error) {
    console.log(`CI_BROWSER_FAILURE_RECORD_UNAVAILABLE ${String(error?.message ?? error)}`);
  }
}
const firstLines = (text, count) =>
  String(text ?? '')
    .replace(ANSI, '')
    .split('\n')
    .slice(0, count)
    .join('\n');

// Emit unexpected completed outcomes immediately, before a host shutdown can prevent
// Playwright's final summary. Expected failures and interruption are distinct.
export default class BrowserFailureReporter {
  onTestEnd(test, result) {
    if (
      !['skipped', 'interrupted'].includes(result.status) &&
      result.status !== test.expectedStatus
    ) {
      console.log(
        'CI_BROWSER_TEST_FAILURE ' + JSON.stringify({ status: result.status, testId: test.id }),
      );
      annotate(test, result);
      const error = result.errors?.[0] ?? result.error;
      recordFailure({
        kind: 'test',
        status: result.status,
        project: test.parent?.project?.()?.name,
        titlePath: test.titlePath?.().filter(Boolean).slice(-3) ?? [test.title],
        title: test.title,
        file: test.location?.file,
        line: test.location?.line,
        column: test.location?.column,
        errorFile: error?.location?.file,
        errorLine: error?.location?.line,
        errorColumn: error?.location?.column,
        message: String(error?.message ?? error?.value ?? result.status)
          .replace(ANSI, '')
          .slice(0, 8000),
        stack: firstLines(error?.stack, 12),
      });
    }
  }
  onError(error) {
    console.log('CI_BROWSER_TEST_FAILURE {"status":"error"}');
    recordFailure({
      kind: 'error',
      title: 'Browser suite error',
      message: String(error?.message ?? 'unknown')
        .replace(ANSI, '')
        .slice(0, 8000),
      stack: firstLines(error?.stack, 12),
      errorFile: error?.location?.file,
      errorLine: error?.location?.line,
      errorColumn: error?.location?.column,
    });
    if (process.env.GITHUB_ACTIONS === 'true')
      console.log(
        `::error title=Browser suite error::${escapeData(
          String(error?.message ?? 'unknown')
            .replace(ANSI, '')
            .slice(0, 4000),
        )}`,
      );
  }
}
