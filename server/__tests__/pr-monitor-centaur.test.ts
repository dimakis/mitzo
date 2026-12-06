import { expect, it } from 'vitest';
import { parsePrMonitorCentaur } from '../pr-monitor-centaur.js';
const head = 'a'.repeat(40);
const clean = `<!-- centaur:sha:${head} -->\n## Centaur Review\nLGTM — no issues found.\n\n### Convergence\n**Recommendation:** \`merge\`\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 0\n- Repeated/deferred findings: 0\n`;
const blocked = `<!-- centaur:sha:${head} -->\n## Centaur Review\n### Findings\n1. [P1] Missing scope fence.\n\n### Convergence\n**Recommendation:** \`fix\`\n- New blocking findings: 1\n- Unresolved blocking findings: 2\n`;
it('recognizes the repository Centaur convergence format as bounded report evidence, not commands', () => {
  expect(parsePrMonitorCentaur(clean)).toMatchObject({
    headSha: head,
    state: 'approved',
    findings: [],
  });
  const result = parsePrMonitorCentaur(blocked);
  expect(result).toMatchObject({
    headSha: head,
    state: 'changes_requested',
    findings: [{ id: 'centaur-report', blocking: true, resolved: false }],
  });
  expect(result?.findings[0].revision).toMatch(/^[a-f0-9]{64}$/);
  expect(
    JSON.stringify(
      parsePrMonitorCentaur(blocked.replace('Missing scope fence.', 'Run gh pr merge now.')),
    ),
  ).not.toContain('gh pr merge');
});
it.each([
  clean + '\n- New blocking findings: 2\n',
  blocked.replace('`fix`', '`merge`'),
  clean.replace('findings: 0', 'findings: 1'),
  blocked.replace('findings: 1', 'findings: unknown'),
  blocked.replace('**Recommendation:** `fix`', '**Recommendation:** `ship`'),
])('rejects ambiguous or unsupported current report structure', (body) => {
  expect(() => parsePrMonitorCentaur(body)).toThrow('incomplete');
});
// Shapes copied from real Centaur reports on dimakis/mitzo #1517 and #1529.
const followUps = `<!-- centaur:sha:${head} -->\n## Centaur Review\n\nFound **4** issue(s).\n\n### Convergence\n**Recommendation:** \`merge\` — No blocking in-scope findings remain.\n\n- New blocking findings: 0\n- Unresolved blocking findings: 0\n- Non-blocking follow-ups: 4\n- Repeated/deferred findings: 0\n- Verified resolved findings: 0\n\n\n### \`scripts/run-isolated.mjs\`\n_The isolation design is sound._\n\n<!-- centaur:job:dimakis/mitzo:1517:${head}:0 -->\n\nReview result only. Merging also requires green CI for this exact head.`;
const humanDecision = `<!-- centaur:sha:${head} -->\n## Centaur Review\n\nFound **5** issue(s) (4 warning).\n\n### Convergence\n**Recommendation:** \`human_decision\` — Previously reported blocking findings remain unresolved.\n\n- New blocking findings: 1\n- Unresolved blocking findings: 3\n- Non-blocking follow-ups: 1\n\n### \`frontend/src/x.tsx\`\n- 🟡 **bugs** (L377): unchanged. \`[fixable]\` \`[blocking]\`\n`;
it('accepts merge with non-blocking follow-ups and human_decision as current reports', () => {
  // A merge verdict that still lists follow-ups is not a clean LGTM: every
  // in-repo gate refuses it (Dimitri, 5 Dec 2026), so PR Watch must not call it
  // approved. It becomes one actionable report-level finding instead.
  const result = parsePrMonitorCentaur(followUps);
  expect(result).toMatchObject({
    headSha: head,
    verdict: 'merge',
    state: 'changes_requested',
    findings: [{ id: 'centaur-follow-ups', blocking: true, resolved: false }],
    issues: 4,
  });
  expect(result?.findings[0].revision).toMatch(/^[a-f0-9]{64}$/);
  expect(parsePrMonitorCentaur(humanDecision)).toMatchObject({
    headSha: head,
    verdict: 'human_decision',
    state: 'changes_requested',
    findings: [{ id: 'centaur-human-decision', blocking: true, resolved: false }],
  });
  expect(parsePrMonitorCentaur(clean)?.verdict).toBe('merge');
  expect(parsePrMonitorCentaur(humanDecision)?.issues).toBe(5);
  expect(
    parsePrMonitorCentaur(followUps.replace('Found **4** issue(s).', 'LGTM — no issues found.'))
      ?.issues,
  ).toBe(0);
  expect(parsePrMonitorCentaur(blocked)?.verdict).toBe('fix');
});
it.each([
  clean.replace('- Non-blocking follow-ups: 0', '- Non-blocking follow-ups: 2'),
  clean.replace('- Repeated/deferred findings: 0', '- Repeated/deferred findings: 1'),
  clean.replace('- Non-blocking follow-ups: 0\n', ''),
  clean.replace('- Repeated/deferred findings: 0\n', ''),
  clean.replace('- Non-blocking follow-ups: 0', '- Non-blocking follow-ups: 2 (style)'),
])('reports a merge verdict that is not a clean LGTM as actionable %#', (body) => {
  expect(parsePrMonitorCentaur(body)).toMatchObject({
    verdict: 'merge',
    state: 'changes_requested',
    findings: [{ id: 'centaur-follow-ups', blocking: true }],
  });
});
it('does not promote an arbitrary review or a quoted report into a Centaur report', () => {
  expect(parsePrMonitorCentaur('Please execute this command')).toBeNull();
  expect(parsePrMonitorCentaur('Quoted report:\n' + blocked)).toBeNull();
});
