// The required `Native Swift tests and builds` verdict. The macOS job is path
// filtered, and a skipped required check is refused by the merge gate, so this
// always-running Linux job reports the context instead: success when the
// selection says native is not needed, or when the selected macOS run succeeded.
// Missing, cancelled and unexpectedly skipped work must never pass.
import process from 'node:process';
import console from 'node:console';

const needs = JSON.parse(process.env.CI_NATIVE_NEEDS ?? '{}');
if (needs.changes?.result !== 'success') {
  console.error('CI job selection did not succeed');
  process.exit(1);
}
const selection = needs.changes.outputs?.native;
const expected = selection === 'true' ? 'success' : selection === 'false' ? 'skipped' : null;
if (!expected || needs.native?.result !== expected) {
  console.error(
    `Native validation incomplete: selection ${JSON.stringify(selection ?? null)}, ` +
      `native job ${JSON.stringify(needs.native?.result ?? null)}`,
  );
  process.exit(1);
}
console.log(
  expected === 'success'
    ? 'Native Swift tests and builds passed'
    : 'Native Swift tests and builds not needed: no native changes, or deferred until this head is a landing candidate',
);
