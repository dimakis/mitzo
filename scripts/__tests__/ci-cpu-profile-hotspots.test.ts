import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  callerChains,
  hotspots,
  renderCallerChains,
  renderHotspots,
  summarizeDirectory,
} from '../ci-cpu-profile-hotspots.mjs';

const root = '/repo';
const frame = (functionName: string, url = '', lineNumber = 0) => ({
  functionName,
  url,
  lineNumber,
  columnNumber: 0,
  scriptId: '0',
});
// root -> test -> parse (leaf) ; test -> recurse -> recurse (leaf) ; root -> (idle)
const profile = {
  nodes: [
    { id: 1, callFrame: frame('(root)'), children: [2, 6] },
    { id: 2, callFrame: frame('test', 'file:///repo/server/a.test.ts', 9), children: [3, 4] },
    { id: 3, callFrame: frame('parse', 'file:///repo/server/schema.ts', 4) },
    { id: 4, callFrame: frame('recurse', 'file:///repo/server/walk.ts', 0), children: [5] },
    { id: 5, callFrame: frame('recurse', 'file:///repo/server/walk.ts', 0) },
    { id: 6, callFrame: frame('(idle)') },
  ],
  samples: [3, 3, 5, 6],
  timeDeltas: [10_000, 10_000, 5_000, 20_000],
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('attributes self and inclusive time per frame, counting recursion once', () => {
  const summary = hotspots(profile, { root });
  expect(summary.totalMs).toBe(45);
  expect(summary.idleMs).toBe(20);
  expect(summary.self).toEqual([
    { frame: 'parse server/schema.ts:5', ms: 20 },
    { frame: 'recurse server/walk.ts:1', ms: 5 },
  ]);
  expect(summary.inclusive).toEqual([
    { frame: 'test server/a.test.ts:10', ms: 25 },
    { frame: 'parse server/schema.ts:5', ms: 20 },
    { frame: 'recurse server/walk.ts:1', ms: 5 },
  ]);
  expect(renderHotspots('p.cpuprofile', summary)).toContain('20 ms  parse server/schema.ts:5');
});

it('summarizes only profiles that contain the requested source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cpu-hotspots-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'a.cpuprofile'), JSON.stringify(profile));
  writeFileSync(
    join(dir, 'b.cpuprofile'),
    JSON.stringify({
      ...profile,
      nodes: profile.nodes.map((n) => ({ ...n, callFrame: frame('x') })),
    }),
  );
  writeFileSync(join(dir, 'notes.txt'), 'a.test.ts');
  const reports = summarizeDirectory(dir, 'a.test.ts', {
    root,
    fences: ['server/walk.ts', 'server/schema.ts'],
  });
  expect(reports.map((report) => report.file)).toEqual(['a.cpuprofile']);
  // At most two notices per profile: every fence shares one combined notice.
  expect(reports[0].sections.map((section) => section.title)).toEqual([
    'CPU profile hotspots (a.cpuprofile)',
    'CPU fence callers (a.cpuprofile)',
  ]);
  expect(reports[0].sections[1].text).toContain(
    'Callers of server/walk.ts (5 ms):\n  5 ms\n    test server/a.test.ts:10',
  );
  expect(reports[0].sections[1].text).toContain('Callers of server/schema.ts (20 ms):');
  expect(
    summarizeDirectory(dir, 'a.test.ts', { root })[0].sections.map((section) => section.title),
  ).toEqual(['CPU profile hotspots (a.cpuprofile)']);
  expect(summarizeDirectory(join(dir, 'missing'), 'a.test.ts')).toEqual([]);
});

// test -> loop -> loop (recursion) -> perItem -> barrierCheck -> library -> fence -> fence -> lstat
// test -> other -> fence -> lstat ; test -> work (no fence)
const fenced = {
  nodes: [
    { id: 1, callFrame: frame('(root)'), children: [2] },
    { id: 2, callFrame: frame('test', 'file:///repo/server/x.test.ts'), children: [3, 10, 13] },
    { id: 3, callFrame: frame('loop', 'file:///repo/server/objects.ts', 40), children: [14] },
    { id: 14, callFrame: frame('loop', 'file:///repo/server/objects.ts', 40), children: [4] },
    { id: 4, callFrame: frame('perItem', 'file:///repo/server/objects.ts', 60), children: [5] },
    { id: 5, callFrame: frame('barrierCheck', 'file:///repo/server/barrier.ts'), children: [6] },
    {
      id: 6,
      callFrame: frame('wrap', 'file:///repo/node_modules/lib/index.js'),
      children: [7],
    },
    { id: 7, callFrame: frame('assertSync', 'file:///repo/server/fence.ts', 9), children: [8] },
    { id: 8, callFrame: frame('inner', 'file:///repo/server/fence.ts', 20), children: [9] },
    { id: 9, callFrame: frame('lstat') },
    { id: 10, callFrame: frame('other', 'file:///repo/server/other.ts'), children: [11] },
    { id: 11, callFrame: frame('assertSync', 'file:///repo/server/fence.ts', 9), children: [12] },
    { id: 12, callFrame: frame('lstat') },
    { id: 13, callFrame: frame('work', 'file:///repo/server/work.ts') },
  ],
  samples: [9, 9, 9, 12, 13],
  timeDeltas: [10_000, 10_000, 10_000, 10_000, 10_000],
};

it('ranks the repository call paths above the outermost matching fence frame', () => {
  const [chains] = callerChains(fenced, ['server/fence.ts'], { root });
  expect(chains.fence).toBe('server/fence.ts');
  expect(chains.totalMs).toBe(40);
  // Library frames are dropped and the recursive loop collapses to one entry.
  expect(chains.chains).toEqual([
    {
      ms: 30,
      frames: [
        'barrierCheck server/barrier.ts:1',
        'perItem server/objects.ts:61',
        'loop server/objects.ts:41',
        'test server/x.test.ts:1',
      ],
    },
    { ms: 10, frames: ['other server/other.ts:1', 'test server/x.test.ts:1'] },
  ]);
  const text = renderCallerChains(chains);
  expect(text).toContain('Callers of server/fence.ts (40 ms):');
  expect(text).toContain('  30 ms\n    barrierCheck server/barrier.ts:1\n    perItem');
});

it('bounds caller depth and reports a fence that never ran', () => {
  const [deep, absent] = callerChains(fenced, ['server/fence.ts', 'server/missing.ts'], {
    root,
    depth: 2,
  });
  expect(deep.chains[0].frames).toEqual([
    'barrierCheck server/barrier.ts:1',
    'perItem server/objects.ts:61',
  ]);
  expect(absent).toEqual({ fence: 'server/missing.ts', totalMs: 0, chains: [] });
  expect(renderCallerChains(absent)).toBe('Callers of server/missing.ts: not sampled');
});
