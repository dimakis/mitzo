// Summarizes V8 .cpuprofile files into a short hotspot table that agents without
// artifact or job-log access can read. Each matching profile prints at most two
// notice annotations (check-run annotations are readable through the API): its
// hotspots, and, when fences are given, one combined notice ranking the callers
// of every fence. Both are also appended to the job summary.
//
//   node scripts/ci-cpu-profile-hotspots.mjs <profile-dir> [match] [fence,fence,...]
//
// Only profiles whose frames include `match` (a source path substring) are
// summarized. Each optional fence is a source path substring whose outermost
// callers are ranked. This only reports; it never changes an exit status.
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

export const CALLER_DEPTH = 24;
// Bounds the combined fence notice: 3 fences x 4 paths x 24 frames stays well
// under GitHub's annotation message size.
export const TOP_CHAINS = 4;

function repositoryFrame(callFrame, root) {
  if (!callFrame.url) return false;
  const path = callFrame.url.replace(/^file:\/\//, '');
  return path.startsWith(root) && !relative(root, path).includes('node_modules');
}

/** For each fence (a source path substring), rank the repository call paths
 * above its OUTERMOST frame in every sample. Nested fences and recursion below
 * that frame are ignored, so the paths show which caller, typically a per-item
 * loop, multiplies the fence. Library and native frames are dropped and
 * consecutive duplicate frames (recursion) are collapsed. */
export function callerChains(
  profile,
  fences,
  { root = process.cwd(), depth = CALLER_DEPTH, top = TOP_CHAINS } = {},
) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parent.set(child, node.id);
  const results = fences.map((fence) => ({ fence, totalUs: 0, chains: new Map() }));
  profile.samples.forEach((id, index) => {
    const deltaUs = Math.max(0, profile.timeDeltas?.[index] ?? 0);
    const stack = [];
    for (let current = id; current !== undefined; current = parent.get(current)) {
      const node = nodes.get(current);
      if (node) stack.push(node);
    }
    for (const result of results) {
      let outermost = -1;
      stack.forEach((node, position) => {
        if (frameKey(node.callFrame, root).includes(result.fence)) outermost = position;
      });
      if (outermost < 0) continue;
      const frames = [];
      for (const node of stack.slice(outermost + 1)) {
        if (!repositoryFrame(node.callFrame, root)) continue;
        const key = frameKey(node.callFrame, root);
        if (frames.at(-1) === key) continue;
        frames.push(key);
        if (frames.length === depth) break;
      }
      const chain = frames.join('\n');
      result.totalUs += deltaUs;
      result.chains.set(chain, (result.chains.get(chain) ?? 0) + deltaUs);
    }
  });
  return results.map((result) => ({
    fence: result.fence,
    totalMs: Math.round(result.totalUs / 1000),
    chains: [...result.chains]
      .sort((a, b) => b[1] - a[1])
      .slice(0, top)
      .map(([chain, us]) => ({
        ms: Math.round(us / 1000),
        frames: chain ? chain.split('\n') : [],
      })),
  }));
}

export function renderCallerChains(result) {
  if (result.chains.length === 0) return `Callers of ${result.fence}: not sampled`;
  return [
    `Callers of ${result.fence} (${result.totalMs} ms):`,
    ...result.chains.flatMap((chain) => [
      `  ${chain.ms} ms`,
      ...(chain.frames.length ? chain.frames : ['(no repository caller)']).map(
        (frame) => `    ${frame}`,
      ),
    ]),
  ].join('\n');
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

export function summarizeDirectory(directory, match, { root = process.cwd(), fences = [] } = {}) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => file.endsWith('.cpuprofile'))
    .sort()
    .flatMap((file) => {
      const text = readFileSync(join(directory, file), 'utf8');
      if (match && !text.includes(match)) return [];
      const profile = JSON.parse(text);
      // At most two notices per profile: GitHub keeps a limited number of notices
      // per step and silently drops the rest, so all fences share one notice.
      const sections = [
        {
          title: `CPU profile hotspots (${file})`,
          text: renderHotspots(file, hotspots(profile, { root })),
        },
      ];
      if (fences.length)
        sections.push({
          title: `CPU fence callers (${file})`,
          text: callerChains(profile, fences, { root }).map(renderCallerChains).join('\n'),
        });
      return [{ file, sections }];
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Optional third argument: comma-separated fence source paths whose callers to rank.
  const [directory, match, fenceList] = process.argv.slice(2);
  try {
    const fences = (fenceList ?? '').split(',').filter(Boolean);
    const reports = summarizeDirectory(directory, match, { fences });
    if (reports.length === 0)
      console.log(
        `::notice title=CPU profile hotspots::${escapeData(`No matching profile in ${directory}`)}`,
      );
    for (const report of reports)
      for (const section of report.sections) {
        console.log(`::notice title=${escapeProperty(section.title)}::${escapeData(section.text)}`);
        if (process.env.GITHUB_STEP_SUMMARY)
          appendFileSync(
            process.env.GITHUB_STEP_SUMMARY,
            `\n\`\`\`text\n${section.text}\n\`\`\`\n`,
          );
      }
  } catch (error) {
    console.log(
      `::warning title=CPU profile hotspots unavailable::${escapeData(String(error?.stack ?? error))}`,
    );
  }
}
