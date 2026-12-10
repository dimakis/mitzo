import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hotspots, renderHotspots, summarizeDirectory } from '../ci-cpu-profile-hotspots.mjs';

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
  const reports = summarizeDirectory(dir, 'a.test.ts', { root });
  expect(reports.map((report) => report.file)).toEqual(['a.cpuprofile']);
  expect(summarizeDirectory(join(dir, 'missing'), 'a.test.ts')).toEqual([]);
});
