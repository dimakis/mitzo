// Summarizes V8 .cpuprofile files into a short hotspot table that agents without
// artifact or job-log access can read: printed as one notice annotation per
// profile (check-run annotations are readable through the API) and appended to
// the job summary.
//
//   node scripts/ci-cpu-profile-hotspots.mjs <profile-dir> [match]
//
// Only profiles whose frames include `match` (a source path substring) are
// summarized. This only reports; it never changes an exit status.
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import console from 'node:console';

export const TOP_FRAMES = 15;

const escapeData = (value) =>
  String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (value) => escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');

function frameKey(callFrame, root) {
  const name = callFrame.functionName || '(anonymous)';
  if (!callFrame.url) return name;
  const path = callFrame.url.replace(/^file:\/\//, '');
  const shown = path.startsWith(root) ? relative(root, path) : path;
  return `${name} ${shown}:${callFrame.lineNumber + 1}`;
}

/** Self and inclusive sampled time per frame (functionName + source line). */
export function hotspots(profile, { root = process.cwd(), top = TOP_FRAMES } = {}) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parent.set(child, node.id);
  const self = new Map();
  const inclusive = new Map();
  let totalUs = 0;
  profile.samples.forEach((id, index) => {
    const deltaUs = Math.max(0, profile.timeDeltas?.[index] ?? 0);
    totalUs += deltaUs;
    const leaf = nodes.get(id);
    if (!leaf) return;
    const leafKey = frameKey(leaf.callFrame, root);
    self.set(leafKey, (self.get(leafKey) ?? 0) + deltaUs);
    // Count each frame once per sample, even when it recurses.
    const seen = new Set();
    for (let current = id; current !== undefined; current = parent.get(current)) {
      const key = frameKey(nodes.get(current).callFrame, root);
      if (seen.has(key)) continue;
      seen.add(key);
      inclusive.set(key, (inclusive.get(key) ?? 0) + deltaUs);
    }
  });
  const rank = (map) =>
    [...map]
      .filter(([key]) => !['(root)', '(program)', '(idle)'].includes(key))
      .sort((a, b) => b[1] - a[1])
      .slice(0, top)
      .map(([frame, us]) => ({ frame, ms: Math.round(us / 1000) }));
  return {
    totalMs: Math.round(totalUs / 1000),
    idleMs: Math.round((self.get('(idle)') ?? 0) / 1000),
    self: rank(self),
    inclusive: rank(inclusive),
  };
}

export function renderHotspots(name, summary) {
  const lines = [
    `${name}: ${summary.totalMs} ms sampled, ${summary.idleMs} ms idle`,
    'Self time:',
    ...summary.self.map((entry) => `  ${entry.ms} ms  ${entry.frame}`),
    'Inclusive time:',
    ...summary.inclusive.map((entry) => `  ${entry.ms} ms  ${entry.frame}`),
  ];
  return lines.join('\n');
}

export function summarizeDirectory(directory, match, { root = process.cwd() } = {}) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => file.endsWith('.cpuprofile'))
    .sort()
    .flatMap((file) => {
      const text = readFileSync(join(directory, file), 'utf8');
      if (match && !text.includes(match)) return [];
      const profile = JSON.parse(text);
      return [{ file, text: renderHotspots(file, hotspots(profile, { root })) }];
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [directory, match] = process.argv.slice(2);
  try {
    const reports = summarizeDirectory(directory, match);
    if (reports.length === 0)
      console.log(
        `::notice title=CPU profile hotspots::${escapeData(`No matching profile in ${directory}`)}`,
      );
    for (const report of reports) {
      console.log(
        `::notice title=${escapeProperty(`CPU profile hotspots (${report.file})`)}::${escapeData(report.text)}`,
      );
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\`\`\`text\n${report.text}\n\`\`\`\n`);
    }
  } catch (error) {
    console.log(
      `::warning title=CPU profile hotspots unavailable::${escapeData(String(error?.stack ?? error))}`,
    );
  }
}
