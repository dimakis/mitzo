/**
 * Reviewed handler source registration: the committed, sorted list of source
 * paths whose fingerprints bind runtime contracts. Which paths are registered is
 * a reviewed, manual decision; the fingerprints themselves are derived.
 *
 * Parsing reads the manifest as text so release tooling can use an accepted
 * commit's blob without importing or executing it.
 */
const block =
  /export const reviewedHandlerSourceFiles = Object\.freeze\(\[([\s\S]*?)\n\] as const\);/;
const item = /'([^'\r\n]+)'/g;

/** Code-unit order: deterministic across locales and Node versions. */
export const compareRegistration = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function parseReviewedHandlerRegistration(source) {
  const match = block.exec(source);
  if (!match) throw Error('Reviewed handler registration block not found');
  const files = [...match[1].matchAll(item)].map((entry) => entry[1]);
  if (match[1].replace(item, '').replace(/[\s,]/g, '') !== '')
    throw Error('Reviewed handler registration contains unrecognized text');
  return { files, match };
}

export function checkReviewedHandlerRegistration(files) {
  if (files.length === 0 || files.length > 10000)
    throw Error(`Unexpected reviewed handler registration size: ${files.length}`);
  const seen = new Set();
  for (const [index, file] of files.entries()) {
    if (seen.has(file)) throw Error(`Duplicate reviewed handler registration: ${file}`);
    seen.add(file);
    if (index > 0 && compareRegistration(files[index - 1], file) > 0)
      throw Error(
        `Reviewed handler registrations are not sorted at ${file}. Run npm run fix:reviewed-handler-artifacts.`,
      );
  }
  return files;
}

/** Sort the registration list in manifest source; duplicates are refused, not merged. */
export function sortReviewedHandlerRegistration(source) {
  const { files, match } = parseReviewedHandlerRegistration(source);
  if (new Set(files).size !== files.length) {
    const duplicate = files.find((file, index) => files.indexOf(file) !== index);
    throw Error(`Duplicate reviewed handler registration: ${duplicate}`);
  }
  const sorted = [...files].sort(compareRegistration);
  const moved = sorted.filter((file, index) => files[index] !== file).length;
  const start = match.index + match[0].indexOf('[') + 1;
  const body = `\n${sorted.map((file) => `  '${file}',`).join('\n')}`;
  return {
    source: source.slice(0, start) + body + source.slice(start + match[1].length),
    moved,
  };
}
