/** Select expensive jobs conservatively; unknown paths and incomplete diffs run every owner.
 * A confirmed draft PR runs only the cheap owners; marking it ready runs the full suite.
 *
 * macOS runner capacity is the merge-train bottleneck, so the macOS owners
 * (Native Swift, native repository workflows and the joined acceptance shards)
 * run only for a landing candidate: a push to main, or a PR head that contains
 * the current default branch (its landing turn after update-branch) or carries
 * the `landing` label. The merge gate refuses a head that does not contain its
 * base, so every merged head is a landing candidate and ran them. Only a strict
 * `landing: false` defers; Linux owners keep their diff-based selection. */
export function selectCiJobs({ eventName, files, complete = true, draft = false, landing = true }) {
  const selected = selectByDiff({ eventName, files, complete, draft });
  const deferMacos = eventName === 'pull_request' && landing === false;
  return {
    ...selected,
    native: selected.native && !deferMacos,
    // The Linux iOS-mode web build keeps the diff-based native selection, so
    // its build errors surface before landing.
    native_build: selected.native,
    ordinary_macos: selected.ordinary && !deferMacos,
  };
}

/** Whether this run validates a head that can land now. Any doubt (labels that
 * could not be read, or a failed or malformed comparison) counts as landing, so
 * macOS coverage is never lost. */
export function isLandingCandidate({ eventName, labels, behindBy }) {
  if (eventName !== 'pull_request') return true;
  if (!Array.isArray(labels)) return true;
  if (labels.some((label) => label === 'landing')) return true;
  if (Number.isInteger(behindBy) && behindBy >= 0) return behindBy === 0;
  return true;
}

function selectByDiff({ eventName, files, complete, draft }) {
  const all = () => ({ browser: true, native: true, prepared: true, ordinary: true });
  if (eventName === 'pull_request' && draft === true) {
    return { browser: false, native: false, prepared: false, ordinary: false };
  }
  const validPath = (path) =>
    typeof path === 'string' &&
    !path.includes('\\') &&
    path.split('/').every((part) => part && part !== '.' && part !== '..');
  if (
    eventName !== 'pull_request' ||
    complete !== true ||
    !Array.isArray(files) ||
    !files.length ||
    files.some(
      (file) =>
        !file ||
        !validPath(file.filename) ||
        (file.previous_filename !== undefined && !validPath(file.previous_filename)),
    )
  ) {
    return all();
  }
  const selected = { browser: false, native: false, prepared: false, ordinary: false };
  for (const file of files) {
    for (const path of [file.filename, file.previous_filename].filter(Boolean)) {
      if (path.startsWith('frontend/ios/')) {
        // The Swift/Capacitor bridge belongs to the native build; ordinary
        // server/browser journeys compile TS packages and do not consume it.
        selected.native = true;
      } else if (
        path.startsWith('frontend/') ||
        path.startsWith('server/') ||
        path.startsWith('tests/browser/')
      ) {
        selected.browser = true;
        selected.prepared = true;
        selected.ordinary = true;
      } else if (
        ['AGENTS.md', 'CLAUDE.md'].includes(path) ||
        /^skills\/[^/]+\/SKILL\.md$/.test(path) ||
        /^\.cursor\/rules\/[^/]+\.mdc$/.test(path)
      ) {
        // These instructions affect admission/review even without a UI/Swift change.
        selected.prepared = true;
        selected.ordinary = true;
      } else if (
        path === 'README.md' ||
        (/^docs\/.*\.md$/.test(path) &&
          !path.startsWith('docs/spikes/') &&
          !path.startsWith('docs/evidence/'))
      ) {
        // Ordinary prose retains core/unit coverage. Runtime spikes and proof
        // records are executable dependencies, even when their extension is .md.
      } else {
        Object.assign(selected, all());
      }
    }
  }
  return selected;
}
