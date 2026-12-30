import process from 'node:process';
import console from 'node:console';
const needs = JSON.parse(process.env.CI_REQUIRED_NEEDS ?? '{}');
for (const name of [
  'changes',
  'preflight',
  'frontend-build',
  'core',
  'unit-validation',
  'joined-validation',
  'browser-validation',
]) {
  if (needs[name]?.result !== 'success') {
    console.error('Required CI owner incomplete: ' + name);
    process.exit(1);
  }
}
// Draft runs deselect every expensive owner; anything else is an inconsistent selection.
const draft = needs.changes.outputs?.draft;
if (
  !['true', 'false'].includes(draft) ||
  (draft === 'true' &&
    ['browser', 'native', 'prepared', 'ordinary', 'ordinary_macos'].some(
      (owner) => needs.changes.outputs?.[owner] !== 'false',
    ))
) {
  console.error('Draft selection unavailable or inconsistent with selected owners');
  process.exit(1);
}

const selectedNative = needs.changes.outputs?.native;
if (
  !['true', 'false'].includes(selectedNative) ||
  needs.native?.result !== (selectedNative === 'true' ? 'success' : 'skipped')
) {
  console.error('Selected native CI owner incomplete or selection unavailable');
  process.exit(1);
}

const selectedPrepared = needs.changes.outputs?.prepared;
if (
  !['true', 'false'].includes(selectedPrepared) ||
  needs['prepared-consumer-validation']?.result !== 'success'
) {
  console.error('Selected composed prepared consumer owner incomplete or selection unavailable');
  process.exit(1);
}

// The Linux supplemental journeys follow the diff. The macOS native journeys
// additionally wait for a landing candidate (see scripts/ci-selection.mjs), and
// are never selected without the ordinary owner.
const selectedOrdinary = needs.changes.outputs?.ordinary;
const selectedOrdinaryMacos = needs.changes.outputs?.ordinary_macos;
const expected = (selected) => (selected === 'true' ? 'success' : 'skipped');
if (
  !['true', 'false'].includes(selectedOrdinary) ||
  !['true', 'false'].includes(selectedOrdinaryMacos) ||
  (selectedOrdinaryMacos === 'true' && selectedOrdinary !== 'true') ||
  needs['ordinary-supplemental']?.result !== expected(selectedOrdinary) ||
  needs['ordinary-journey']?.result !== expected(selectedOrdinaryMacos)
) {
  console.error('Selected ordinary CI owners incomplete or selection unavailable');
  process.exit(1);
}

// A draft verdict must never be mergeable: once a PR is marked ready, GitHub
// would otherwise accept this run's green ci until the full run's aggregate
// appears. GitHub refuses to merge drafts, so failing here costs nothing.
if (draft === 'true') {
  console.error(
    'Draft PR: cheap checks passed. ci stays red by design until the PR is marked ready and its full run passes.',
  );
  process.exit(1);
}
